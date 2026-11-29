/**
 * 三端（学生端小程序 / 家长端小程序 / 教师与管理端 Web）真库 PG16 联调冒烟测试：
 * - 自动重置干净种子库 -> 拉起本地真实 PG16 NestJS/Fastify 后端 -> 校验 /health 返回 data:'postgres'；
 * - 直接加载 frontend/miniapp 双模传输层（http 模式 + cloudrun 模拟云托管网关转发模式）与 Web 调用范式；
 * - 全覆盖学生端 18 页、家长端核心页、教师与管理端 26 页全部核心链路、If-Match 乐观锁、401 refresh_token 续期、CORS 预检与 0 events 落表校验；
 * - finally 中通过 taskkill /PID <pid> /T /F 彻底释放后台进程。
 */
require('./load-env.cjs');
const assert = require('node:assert/strict');
const { spawn, execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const path = require('node:path');
const { Pool } = require('pg');
const { API_PREFIX, HeaderNames, Routes, buildPath, fixtures } = require('@yunling/contracts');
const { ApiError, createMiniappClient } = require('../../frontend/miniapp/dist/test/src/services/transport');

const REPO_ROOT = path.resolve(__dirname, '../..');
const PORT = Number(process.env.SMOKE_PORT || 3000);
const BASE_URL = `http://127.0.0.1:${PORT}`;

function killTree(pid) {
  if (!pid) return;
  if (process.platform === 'win32') {
    try {
      execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
    } catch {
      // 进程可能已退出
    }
  } else {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // ignore
    }
  }
}

async function waitForHealth(baseUrl, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}${API_PREFIX}/health`);
      if (res.ok) {
        const body = await res.json();
        return body;
      }
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`后端未能在 ${timeoutMs}ms 内就绪：${lastErr?.message || 'timeout'}`);
}

/** 构造桥接到真实本地 PG16 后端的小程序客户端（支持 http 与 cloudrun 两种传输模式） */
function makeMiniappSessionClient(transportMode) {
  const cloudLog = [];
  const client = createMiniappClient({
    transport: transportMode,
    apiMode: 'auto',
    apiBase: BASE_URL,
    cloudEnv: 'prod-yunling-01',
    cloudService: 'yunling-api',
    httpRequest: async (req) => {
      const res = await fetch(req.url, {
        method: req.method,
        headers: req.header,
        body: req.method === 'GET' ? undefined : JSON.stringify(req.data ?? {}),
        signal: AbortSignal.timeout(req.timeout),
      });
      const text = await res.text();
      let parsed = text;
      try {
        parsed = text ? JSON.parse(text) : undefined;
      } catch {
        // keep raw text
      }
      return {
        statusCode: res.status,
        data: parsed,
        header: Object.fromEntries(res.headers.entries()),
      };
    },
    getWx: () => ({
      cloud: {
        init: (opts) => cloudLog.push({ type: 'init', opts }),
        callContainer: async (opts) => {
          cloudLog.push({ type: 'callContainer', opts });
          const res = await fetch(`${BASE_URL}${opts.path}`, {
            method: opts.method,
            headers: opts.header,
            body: opts.method === 'GET' ? undefined : JSON.stringify(opts.data ?? {}),
            signal: AbortSignal.timeout(opts.timeout),
          });
          const text = await res.text();
          return {
            statusCode: res.status,
            data: text,
            header: Object.fromEntries(res.headers.entries()),
          };
        },
      },
    }),
  });
  return { client, cloudLog };
}

/** 构造模拟 Web 端 client.ts 的会话调用器（含 If-Match 与 401 refresh_token 续期） */
function makeWebClient() {
  const state = { token: null, refreshToken: null, me: null };

  async function call(routeName, opts = {}) {
    const route = Routes[routeName];
    const cleanQuery = Object.fromEntries(
      Object.entries(opts.query ?? {}).filter(([, v]) => v !== undefined && v !== ''),
    );
    const qs = new URLSearchParams(cleanQuery).toString();
    const url = `${BASE_URL}${buildPath(route, opts.params)}${qs ? `?${qs}` : ''}`;
    const idempotency = route.method !== 'GET' ? crypto.randomUUID() : undefined;
    const ifMatch =
      opts.ifMatch === undefined
        ? undefined
        : typeof opts.ifMatch === 'number'
          ? `"${opts.ifMatch}"`
          : opts.ifMatch;

    const sendOnce = async () => {
      const headers = { ...(opts.headers ?? {}) };
      if (state.token) headers[HeaderNames.auth] = `Bearer ${state.token}`;
      const p = opts.purpose === undefined ? route.purpose : opts.purpose;
      if (p) headers[HeaderNames.purpose] = p;
      if (ifMatch !== undefined) headers['if-match'] = ifMatch;
      if (route.method !== 'GET') {
        headers['content-type'] = 'application/json';
        headers[HeaderNames.idempotency] = idempotency;
      }
      const res = await fetch(url, {
        method: route.method,
        headers,
        body: route.method === 'GET' ? undefined : JSON.stringify(opts.body ?? {}),
      });
      const text = await res.text();
      let data = null;
      try {
        data = text ? JSON.parse(text) : null;
      } catch {
        data = text;
      }
      return { status: res.status, body: data, contentType: res.headers.get('content-type') || '' };
    };

    let out = await sendOnce();
    if (out.status === 401 && state.refreshToken && !route.path.startsWith('/auth/')) {
      const refRes = await fetch(`${BASE_URL}${API_PREFIX}/auth/refresh`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          [HeaderNames.idempotency]: crypto.randomUUID(),
        },
        body: JSON.stringify({ refresh_token: state.refreshToken }),
      });
      if (refRes.ok) {
        const pair = await refRes.json();
        state.token = pair.access_token;
        state.refreshToken = pair.refresh_token;
        out = await sendOnce();
      }
    }
    return out;
  }

  async function loginDev(account) {
    const r = await call('authDevLogin', { body: { account } });
    assert.equal(r.status, 200, `登录 ${account} 失败: ${JSON.stringify(r.body)}`);
    state.token = r.body.access_token;
    state.refreshToken = r.body.refresh_token;
    const me = await call('me');
    assert.equal(me.status, 200);
    state.me = me.body;
    return me.body;
  }

  async function loginPassword(account, password) {
    const r = await call('authPasswordLogin', { body: { account, password } });
    assert.equal(r.status, 200, `密码登录 ${account} 失败`);
    state.token = r.body.access_token;
    state.refreshToken = r.body.refresh_token;
    const me = await call('me');
    assert.equal(me.status, 200);
    state.me = me.body;
    return me.body;
  }

  return { state, call, loginDev, loginPassword };
}

(async () => {
  console.log('[smoke] 1/5 重置 PostgreSQL 16 干净种子态...');
  execFileSync(process.execPath, [path.resolve(__dirname, 'reset-runtime.cjs')], {
    cwd: path.resolve(__dirname, '..'),
    stdio: 'inherit',
  });

  console.log(`[smoke] 2/5 拉起真实后端 backend/dist/main.js (PORT=${PORT})...`);
  const server = spawn(process.execPath, [path.resolve(__dirname, '../dist/main.js')], {
    cwd: REPO_ROOT,
    env: { ...process.env, PORT: String(PORT) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let serverLogs = '';
  server.stdout.on('data', (d) => { serverLogs += d.toString(); });
  server.stderr.on('data', (d) => { serverLogs += d.toString(); });

  const checks = [];
  const step = async (title, fn) => {
    await fn();
    checks.push(title);
    console.log(`  ✓ ${title}`);
  };

  try {
    const health = await waitForHealth(BASE_URL);
    assert.equal(health.status, 'ok');
    assert.equal(health.data, 'postgres', `期望真实 PostgreSQL，实际返回 data=${health.data}\n${serverLogs}`);
    console.log('  ✓ /api/v1/health 返回 data:"postgres"');

    await step('CORS 预检放行 If-Match / X-WX-SERVICE / Authorization / X-Purpose-Code / Idempotency-Key', async () => {
      const preflight = await fetch(`${BASE_URL}${API_PREFIX}/cases/ca1`, {
        method: 'OPTIONS',
        headers: {
          Origin: 'http://localhost:5173',
          'Access-Control-Request-Method': 'PATCH',
          'Access-Control-Request-Headers': 'content-type, authorization, x-purpose-code, if-match, idempotency-key, x-wx-service',
        },
      });
      assert.ok(preflight.status === 204 || preflight.status === 200, `CORS 预检失败: ${preflight.status}`);
      const allowHeaders = (preflight.headers.get('access-control-allow-headers') || '').toLowerCase();
      for (const h of ['if-match', 'authorization', 'x-purpose-code', 'idempotency-key']) {
        assert.ok(allowHeaders.includes(h), `CORS allowHeaders 缺少 ${h}: ${allowHeaders}`);
      }
    });

    // ─────────────────────── 学生端（18 页全链路：http + cloudrun 双模真连） ───────────────────────
    console.log('[smoke] 3/5 学生端小程序真接口联调（含 http / cloudrun 双模与严格激活/授权门禁）...');
    const stu2Http = makeMiniappSessionClient('http').client;
    await step('新同学激活与逐项授权闭环（严格 sno_last4 校验 + CONSENT_REQUIRED 拦截 + 危机熔断优先）', async () => {
      const pair = await stu2Http.api(Routes.authDevLogin, { body: { account: 'student02' } });
      assert.equal(pair.activated, false);
      stu2Http.session.token = pair.access_token;
      stu2Http.session.refreshToken = pair.refresh_token;
      stu2Http.session.activated = pair.activated;
      stu2Http.session.me = await stu2Http.api(Routes.me);

      // 错传他人 sno_last4 必须 422
      await assert.rejects(
        () => stu2Http.api(Routes.authActivate, { body: { school_code: fixtures.DEMO_SCHOOL_CODE, sno_last4: '0001' } }),
        (e) => e instanceof ApiError && e.problem.status === 422,
      );
      const activatedMe = await stu2Http.api(Routes.authActivate, {
        body: { school_code: fixtures.DEMO_SCHOOL_CODE, sno_last4: '0002' },
      });
      assert.equal(activatedMe.student_id, 's2');

      // 模拟 Login.tsx 首次进入将非必需同意全部关闭
      const priv = await stu2Http.api(Routes.mePrivacy);
      for (const c of priv.consents) {
        if (!c.required && c.granted) {
          await stu2Http.api(Routes.consentRevoke, { params: { purpose: c.purpose } });
        }
      }

      // 关闭授权后：AI 普通提问 -> 403 CONSENT_REQUIRED；成长问卷 -> 403 CONSENT_REQUIRED；成长圈列表 -> []
      await assert.rejects(
        () => stu2Http.api(Routes.aiChat, { body: { message: '背了就忘怎么办' } }),
        (e) => e instanceof ApiError && e.problem.status === 403 && e.problem.code === 'CONSENT_REQUIRED',
      );
      await assert.rejects(
        () => stu2Http.api(Routes.assessmentStart, { body: { instrument_id: 'ins2' } }),
        (e) => e instanceof ApiError && e.problem.status === 403 && e.problem.code === 'CONSENT_REQUIRED',
      );
      const emptyCircles = await stu2Http.api(Routes.circleList);
      assert.deepEqual(emptyCircles, []);

      // 危机表达在未开 AI 授权下依然触发安全底线熔断
      const crisis = await stu2Http.api(Routes.aiChat, { body: { message: '活着没意思，不想活了' } });
      assert.equal(crisis.kind, 'crisis');

      // 重新打开授权后恢复正常访问
      for (const p of ['assessment', 'ai', 'community']) {
        const g = await stu2Http.api(Routes.consentGrant, { body: { purpose: p } });
        assert.equal(g.granted, true);
      }
    });

    const { client: stu1Cloud, cloudLog } = makeMiniappSessionClient('cloudrun');
    let sharedSignalAlertId = '';
    let sharedAssessmentSessionId = '';
    let sharedPostId = '';
    let sharedAppointmentId = '';

    await step('学生端 cloudrun 模式全页面闭环（首页/打卡/微行动/发现/护照/问卷/AI<=12s/圈子/求助/预约/401自动续期）', async () => {
      assert.equal(stu1Cloud.ensureCloudInitialized(), true);
      const pair = await stu1Cloud.api(Routes.authDevLogin, { body: { account: 'student01' } });
      stu1Cloud.session.token = pair.access_token;
      stu1Cloud.session.refreshToken = pair.refresh_token;
      stu1Cloud.session.me = await stu1Cloud.api(Routes.me);

      // 确认走 cloudrun 通道且带 X-WX-SERVICE 与 14000ms 超时
      const firstContainerCall = cloudLog.find((x) => x.type === 'callContainer');
      assert.ok(firstContainerCall);
      assert.equal(firstContainerCall.opts.header['X-WX-SERVICE'], 'yunling-api');
      assert.equal(firstContainerCall.opts.timeout, 14000);

      // 模拟 access_token 过期触发真库 /api/v1/auth/refresh 自动轮换续期
      const oldRefresh = stu1Cloud.session.refreshToken;
      stu1Cloud.session.token = 'expired.invalid.jwt';
      const home = await stu1Cloud.api(Routes.homeGet);
      assert.equal(home.week.length, 7);
      assert.notEqual(stu1Cloud.session.refreshToken, oldRefresh, '应通过真库 /auth/refresh 完成令牌轮换');

      // 心情打卡（201 + 幂等）+ 今日小行动 + 成长护照
      const cid = crypto.randomUUID();
      const ci1 = await stu1Cloud.api(Routes.checkInCreate, { body: { mood: 'good', note: '联调晴朗的一天', client_id: cid } });
      const ci2 = await stu1Cloud.api(Routes.checkInCreate, { body: { mood: 'good', note: '联调晴朗的一天', client_id: cid } });
      assert.equal(ci1.id, ci2.id);
      await stu1Cloud.api(Routes.microActionDone, { params: { id: home.micro_action.id } });
      const passportAfterAdd = await stu1Cloud.api(Routes.passportAddRecord, {
        body: { edu: 'labor', title: '周末整理书桌与房间', reflection: '收拾完心里清爽多了' },
      });
      assert.ok(passportAfterAdd.records.length >= 1);
      const passportUpdated = await stu1Cloud.api(Routes.passportUpdate, { body: { strengths: ['有耐心', '守时'] } });
      assert.deepEqual(passportUpdated.strengths, ['有耐心', '守时']);

      // 发现页：带空串与 undefined 查询参数（复现 Discover.tsx 真实传参）
      const feedPage1 = await stu1Cloud.api(Routes.contentFeed, { query: { channel: '', limit: 10, cursor: undefined } });
      assert.ok(feedPage1.items.length > 0);
      if (feedPage1.next_cursor) {
        const feedPage2 = await stu1Cloud.api(Routes.contentFeed, { query: { channel: '', limit: 10, cursor: feedPage1.next_cursor } });
        assert.ok(Array.isArray(feedPage2.items));
      }
      const collections = await stu1Cloud.api(Routes.collectionList);
      assert.ok(collections.length >= 1);
      const colDetail = await stu1Cloud.api(Routes.collectionGet, { params: { id: collections[0].id } });
      assert.ok(colDetail.items.length >= 1);

      const careers = await stu1Cloud.api(Routes.careerCards, { query: { type: '', region: '' } });
      assert.ok(careers.length >= 4);
      const searchEmpty = await stu1Cloud.api(Routes.searchAll, { query: { q: '' } });
      assert.ok(searchEmpty.hot.length >= 3);
      const searchHit = await stu1Cloud.api(Routes.searchAll, { query: { q: '护士' } });
      assert.ok(searchHit.careers.length >= 1);

      // 内容详情、收藏、看完、反馈、我的收藏
      const contentId = feedPage1.items[0].id;
      await stu1Cloud.api(Routes.contentGet, { params: { id: contentId } });
      await stu1Cloud.api(Routes.contentFavorite, { params: { id: contentId }, body: { on: true } });
      await stu1Cloud.api(Routes.contentComplete, { params: { id: contentId } });
      await stu1Cloud.api(Routes.contentFeedback, { params: { id: contentId }, body: { useful: true } });
      const favs = await stu1Cloud.api(Routes.favoriteList);
      assert.ok(favs.some((c) => c.id === contentId));

      // 学习计划 & 五育活动（空串过滤）
      const plans = await stu1Cloud.api(Routes.planList);
      const targetPlan = plans[0];
      await stu1Cloud.api(Routes.planJoin, { params: { id: targetPlan.id } });
      await stu1Cloud.api(Routes.planStepDone, { params: { id: targetPlan.id, day: '1' } });
      await stu1Cloud.api(Routes.planQuit, { params: { id: targetPlan.id } });

      const actsAll = await stu1Cloud.api(Routes.activityList, { query: { edu: '' } });
      assert.ok(actsAll.length >= 5);
      await stu1Cloud.api(Routes.activitySignup, { params: { id: 'a01' } });
      const actsMine = await stu1Cloud.api(Routes.activityList, { query: { mine: 1 } });
      assert.ok(actsMine.some((a) => a.id === 'a01'));

      // 成长问卷（筛查 + 娱乐不落库）
      const instruments = await stu1Cloud.api(Routes.instrumentList);
      assert.ok(instruments.some((x) => x.kind === 'entertainment'));
      const started = await stu1Cloud.api(Routes.assessmentStart, { body: { instrument_id: 'ins2' } });
      const maxVal = Math.max(...started.options.map((o) => o.value));
      const report = await stu1Cloud.api(Routes.assessmentSubmit, {
        params: { id: started.id },
        body: { answers: started.items.map((_, idx) => (idx === 0 ? null : maxVal)) },
      });
      assert.equal(report.suggest_talk, true);
      sharedAssessmentSessionId = started.id;
      const history = await stu1Cloud.api(Routes.assessmentHistory);
      assert.ok(history.some((h) => h.session_id === started.id));

      // AI 助手（计时 <= 12s）
      const t0 = Date.now();
      const aiRes = await stu1Cloud.api(Routes.aiChat, { body: { message: '背了就忘怎么办' } });
      const aiElapsed = Date.now() - t0;
      assert.ok(aiElapsed <= 12_000, `AI 响应耗时 ${aiElapsed}ms 超过 12s 阈值`);
      assert.equal(aiRes.kind, 'answer');

      // 成长圈（发帖 201 + 点赞 + 举报）
      const circles = await stu1Cloud.api(Routes.circleList);
      assert.ok(circles.length >= 2);
      const newPost = await stu1Cloud.api(Routes.postCreate, {
        params: { id: 'cr2' },
        body: { content: '联调测试：每天睡前把第二天要穿的衣服准备好，早上不慌。' },
      });
      sharedPostId = newPost.id;
      const postsPage = await stu1Cloud.api(Routes.postList, { params: { id: 'cr2' }, query: { limit: 50 } });
      assert.ok(postsPage.items.some((p) => p.id === sharedPostId));
      await stu1Cloud.api(Routes.postLike, { params: { id: 'p2' } });
      await stu2Http.api(Routes.postReport, { params: { id: 'p5' }, body: { reason: 'other' } });

      // 求助与心理预约（201）
      const sig = await stu1Cloud.api(Routes.signalCreate, {
        body: { source: 'one_click_help', contact_preference: ['teacher'] },
      });
      sharedSignalAlertId = sig.alert_id;
      const reqs = await stu1Cloud.api(Routes.helpRequests);
      assert.ok(reqs.some((r) => r.id === sharedSignalAlertId));

      const slots = await stu1Cloud.api(Routes.appointmentSlots);
      const freeSlot = slots.find((s) => s.available);
      assert.ok(freeSlot);
      const appt = await stu1Cloud.api(Routes.appointmentCreate, {
        body: { slot_id: freeSlot.id, topic: 'study', note: '联调：想聊聊考前紧张' },
      });
      sharedAppointmentId = appt.id;

      // 通知、机构目录、帮助与反馈
      const notices = await stu1Cloud.api(Routes.noticeList);
      if (notices.items[0] && !notices.items[0].read) {
        await stu1Cloud.api(Routes.noticeRead, { params: { id: notices.items[0].id } });
      }
      await stu1Cloud.api(Routes.noticeReadAll);
      await stu1Cloud.api(Routes.announcementList);
      await stu1Cloud.api(Routes.institutionList);
      await stu1Cloud.api(Routes.helpFaqs);
      await stu1Cloud.api(Routes.feedbackCreate, { body: { kind: 'idea', text: '联调反馈：页面很清爽好用' } });
    });

    // ─────────────────────── 家长端（绑定 / 摘要 / 沟通单 / 同意管理） ───────────────────────
    console.log('[smoke] 4/5 家长端小程序真接口联调...');
    const par2Cloud = makeMiniappSessionClient('cloudrun').client;
    const par1Cloud = makeMiniappSessionClient('cloudrun').client;

    await step('新家长绑定校验（未绑 409 -> 错误手机号/后四位 422 -> 精准绑定 s2 + 同意管理）', async () => {
      const pair = await par2Cloud.api(Routes.authDevLogin, { body: { account: 'parent02' } });
      assert.equal(pair.activated, false);
      par2Cloud.session.token = pair.access_token;
      par2Cloud.session.refreshToken = pair.refresh_token;
      par2Cloud.session.activated = pair.activated;
      par2Cloud.session.me = await par2Cloud.api(Routes.me);

      await assert.rejects(
        () => par2Cloud.api(Routes.guardianSummary),
        (e) => e instanceof ApiError && e.problem.status === 409,
      );
      await assert.rejects(
        () =>
          par2Cloud.api(Routes.authGuardianBind, {
            body: { school_code: 'YL2026', sno_last4: '0002', phone: '13899999999', sms_code: '123456' },
          }),
        (e) => e instanceof ApiError && e.problem.status === 422,
      );
      const boundMe = await par2Cloud.api(Routes.authGuardianBind, {
        body: { school_code: 'YL2026', sno_last4: '0002', phone: '13800000001', sms_code: '123456' },
      });
      assert.ok(boundMe.children?.some((c) => c.id === 's2'));
      const priv = await par2Cloud.api(Routes.mePrivacy);
      assert.ok(priv.consents.length >= 6);
    });

    // ─────────────────────── 教师与管理端 Web（26 页全角色闭环） ───────────────────────
    console.log('[smoke] 5/5 教师与管理端 Web 26 页全角色真接口联调（含 If-Match、破窗看案与 Orgs SAMPLE 导入）...');
    const teacherWeb = makeWebClient();
    const psyWeb = makeWebClient();
    const leaderWeb = makeWebClient();
    const sadminWeb = makeWebClient();
    const eduWeb = makeWebClient();
    const cmtWeb = makeWebClient();
    const instWeb = makeWebClient();
    const opsWeb = makeWebClient();
    const auditWeb = makeWebClient();

    await step('班主任（teacher01）：密码登录 + refresh 续期 + 待办确认 + 班级看板/学生卡片/谈话 + 沟通单与家校闭环 + 活动见证 + 圈子审核', async () => {
      await teacherWeb.loginPassword('teacher01', fixtures.DEMO_PASSWORD);
      // 验证 Web 端 401 自动 refresh_token 续期
      teacherWeb.state.token = 'invalid-web-jwt';
      const alertsRes = await teacherWeb.call('alertList');
      assert.equal(alertsRes.status, 200);

      const ackRes = await teacherWeb.call('alertAck', { params: { id: sharedSignalAlertId } });
      assert.equal(ackRes.status, 200);
      assert.equal(ackRes.body.status, 'acked');

      const boardRes = await teacherWeb.call('classBoard', { params: { id: fixtures.CLASS_ID } });
      assert.equal(boardRes.status, 200);
      const cardRes = await teacherWeb.call('studentCard', { params: { id: 's1' } });
      assert.equal(cardRes.status, 200);
      const obsRes = await teacherWeb.call('observationCreate', {
        body: { student_id: 's1', scene: 'after_class', dimensions: ['emotion', 'study'], note: '联调：放学后聊了十分钟，情绪平稳。', next_step: 'talk_again' },
      });
      assert.equal(obsRes.status, 201);

      const pushRes = await teacherWeb.call('classPush', {
        params: { id: fixtures.CLASS_ID },
        body: { content_id: 'psy04', message: '联调：考前深呼吸练习' },
      });
      assert.equal(pushRes.status, 201);
      assert.equal((await teacherWeb.call('classPushList', { params: { id: fixtures.CLASS_ID } })).status, 200);
      assert.equal((await teacherWeb.call('talkScripts')).status, 200);
      assert.equal((await teacherWeb.call('followUps')).status, 200);

      // 家校沟通单：班主任发送 (201) -> 家长摘要危机提示/三分钟小事 -> 家长带 If-Match 回复
      const noteCreated = await teacherWeb.call('noteCreate', {
        body: { student_id: 's1', kind: 'praise', text: '联调：今天主动帮同学解答数学题。' },
      });
      assert.equal(noteCreated.status, 201);

      const p1Pair = await par1Cloud.api(Routes.authDevLogin, { body: { account: 'parent01' } });
      par1Cloud.session.token = p1Pair.access_token;
      par1Cloud.session.refreshToken = p1Pair.refresh_token;
      par1Cloud.session.me = await par1Cloud.api(Routes.me);
      const gSum = await par1Cloud.api(Routes.guardianSummary);
      assert.ok(gSum.crisis_notice, '学生求助后家长首页应显示三步支持指引');
      await par1Cloud.api(Routes.guardianTaskDone);
      const p1Notes = await par1Cloud.api(Routes.noteList);
      const targetNote = p1Notes.find((n) => n.id === noteCreated.body.id);
      assert.ok(targetNote);
      const repliedNote = await par1Cloud.api(Routes.noteReply, {
        params: { id: targetNote.id },
        ifMatch: targetNote.version,
        body: { text: '收到，谢谢李老师关心！' },
      });
      assert.equal(repliedNote.reply.text, '收到，谢谢李老师关心！');

      // 活动签到 -> 学生反思 -> 班主任名单与见证
      const actDetailTeacher = await teacherWeb.call('activityGet', { params: { id: 'a01' } });
      assert.ok(actDetailTeacher.body.check_in_code);
      await stu1Cloud.api(Routes.activityCheckIn, { params: { id: 'a01' }, body: { code: actDetailTeacher.body.check_in_code } });
      await stu1Cloud.api(Routes.activityReflect, { params: { id: 'a01' }, body: { text: '联调反思：和同学一起翻地很有成就感。' } });
      const roster = await teacherWeb.call('activityRoster', { params: { id: 'a01' } });
      assert.equal(roster.status, 200);
      assert.equal((await teacherWeb.call('activityWitness', { params: { id: 'a01' }, body: { student_id: 's1' } })).status, 200);

      // 成长圈审核（带 If-Match）
      const modQueue = await teacherWeb.call('moderationQueue');
      const modTarget = modQueue.body.items.find((i) => i.post.id === sharedPostId);
      assert.ok(modTarget);
      const modRes = await teacherWeb.call('postModerate', {
        params: { id: sharedPostId },
        ifMatch: modTarget.post.version,
        body: { action: 'approve' },
      });
      assert.equal(modRes.status, 200);
      assert.equal(modRes.body.status, 'published');
    });

    let sharedCaseId = '';
    await step('心理教师（psy01）与协作机构（inst01）：个案 If-Match 乐观锁 + 转介闭环 + 预约确认 + 问卷概览', async () => {
      await psyWeb.loginDev('psy01');
      await instWeb.loginDev('inst01');

      const createdCase = await psyWeb.call('caseCreate', {
        body: { student_id: 's1', alert_id: sharedSignalAlertId, level: 'L3' },
      });
      assert.equal(createdCase.status, 201);
      sharedCaseId = createdCase.body.id;
      assert.equal(createdCase.body.version, 1);

      const plan = { goal: '两周内缓解考前睡眠紧张', owner: '周老师主责、李老师配合', frequency: '每周一次', review_at: '2026-12-15' };
      const updatedCase = await psyWeb.call('caseUpdate', {
        params: { id: sharedCaseId },
        ifMatch: createdCase.body.version,
        body: { status: 'following', plan },
      });
      assert.equal(updatedCase.status, 200);
      assert.equal(updatedCase.body.version, 2);

      // 过期 If-Match: "1" 必须返回 409 CONFLICT
      const staleCase = await psyWeb.call('caseUpdate', {
        params: { id: sharedCaseId },
        ifMatch: 1,
        body: { plan },
      });
      assert.equal(staleCase.status, 409);
      assert.equal(staleCase.body.code, 'CONFLICT');

      const interv = await psyWeb.call('caseIntervention', {
        params: { id: sharedCaseId },
        body: { type: 'counseling', note: '联调机密记录：个体面谈45分钟' },
      });
      assert.equal(interv.status, 201);

      const refCreated = await psyWeb.call('caseRefer', {
        params: { id: sharedCaseId },
        body: { institution_id: 'in1', reason: '联调：建议睡眠专科评估', include_assessment_summary: true },
      });
      assert.equal(refCreated.status, 201);

      const instRefs = await instWeb.call('referralList');
      const instRef = instRefs.body.items.find((r) => r.id === refCreated.body.id);
      assert.ok(instRef && instRef.student.name.includes('*'));
      const acceptedRef = await instWeb.call('referralAccept', { params: { id: instRef.id }, ifMatch: instRef.version });
      assert.equal(acceptedRef.status, 200);
      const fbRef = await instWeb.call('referralFeedback', {
        params: { id: instRef.id },
        ifMatch: acceptedRef.body.version,
        body: { visited: true, advice: '联调反馈：建议规律作息，两周后复查', next_at: '2026-12-20' },
      });
      assert.equal(fbRef.status, 200);

      // 面谈预约确认（带 If-Match）
      const psyAppts = await psyWeb.call('appointmentList');
      const targetAppt = psyAppts.body.find((a) => a.id === sharedAppointmentId);
      assert.ok(targetAppt);
      const confirmedAppt = await psyWeb.call('appointmentConfirm', {
        params: { id: targetAppt.id },
        ifMatch: targetAppt.version,
      });
      assert.equal(confirmedAppt.status, 200);
      assert.equal(confirmedAppt.body.status, 'confirmed');

      // 问卷概览与报告原始分
      assert.equal((await psyWeb.call('assessmentOverview')).status, 200);
      const psyRep = await psyWeb.call('assessmentReport', { params: { id: sharedAssessmentSessionId } });
      assert.equal(psyRep.status, 200);
      assert.equal(typeof psyRep.body.raw_score, 'number');
    });

    await step('校领导/教体局/信息员/运营/团委/审计：破窗查看个案闭环、区域看板、名册 SAMPLE 导入、内容三审、导出双人审批、审计链与系统健康', async () => {
      await leaderWeb.loginDev('leader01');
      await eduWeb.loginDev('edu01');
      await sadminWeb.loginDev('schooladmin01');
      await cmtWeb.loginDev('cmt01');
      await opsWeb.loginDev('ops01');
      await auditWeb.loginDev('audit01');

      // 1) 校领导破窗前读 caseGet 返回 403 -> breakGlass (201) -> 破窗有效期内读 caseGet 返回 200（对应 Cases.tsx 修复） -> 审计员复核
      assert.equal((await leaderWeb.call('caseGet', { params: { id: sharedCaseId } })).status, 403);
      const bgRes = await leaderWeb.call('breakGlass', {
        params: { id: sharedCaseId },
        body: { reason: '联调紧急访问：学生夜间未归宿，需立即核实既往支持安排以便协同监护人', minutes: 60 },
      });
      assert.equal(bgRes.status, 201);
      const leaderCaseView = await leaderWeb.call('caseGet', { params: { id: sharedCaseId } });
      assert.equal(leaderCaseView.status, 200);
      assert.equal(leaderCaseView.body.id, sharedCaseId);

      const grantsList = await auditWeb.call('accessGrantList');
      const targetGrant = grantsList.body.find((g) => g.id === bgRes.body.id);
      assert.ok(targetGrant);
      const reviewedGrant = await auditWeb.call('accessGrantReview', {
        params: { id: targetGrant.id },
        ifMatch: targetGrant.version,
      });
      assert.equal(reviewedGrant.status, 200);
      assert.equal(reviewedGrant.body.reviewed, true);

      // 2) 导出双人审批（自批 403 -> 异人带 If-Match 批准 200）
      const expJob = await leaderWeb.call('exportCreate', {
        body: { scope: 'case_summary', reason: '联调：期末学生关爱工作联席会汇报材料' },
      });
      assert.equal(expJob.status, 201);
      assert.equal((await leaderWeb.call('exportApprove', { params: { id: expJob.body.id }, body: { approve: true } })).status, 403);
      const approvedExp = await eduWeb.call('exportApprove', {
        params: { id: expJob.body.id },
        ifMatch: expJob.body.version,
        body: { approve: true },
      });
      assert.equal(approvedExp.status, 200);
      assert.equal(approvedExp.body.status, 'approved');

      // 3) 区域看板 + 月度报告 + 督办 + 提醒规则
      const regRep = await eduWeb.call('regionReport');
      assert.equal(regRep.status, 200);
      assert.ok(regRep.body.schools.some((s) => s.suppressed === true && s.student_active_rate === null));
      assert.equal((await eduWeb.call('regionDocument')).status, 200);
      assert.equal((await eduWeb.call('supervisionList')).status, 200);
      const rules = await leaderWeb.call('riskRuleList');
      assert.equal(rules.status, 200);
      const softRule = rules.body.find((r) => r.level === 'L1');
      assert.equal((await leaderWeb.call('riskRuleUpdate', { params: { id: softRule.id }, body: { enabled: false } })).status, 200);
      assert.equal((await leaderWeb.call('riskRuleUpdate', { params: { id: softRule.id }, body: { enabled: true } })).status, 200);

      // 4) 学校信息员 Orgs.tsx 完全一致的 8 行 SAMPLE 预检与导入
      assert.equal((await sadminWeb.call('orgTree')).status, 200);
      const sampleRows = [
        { name: '和顺', sno: 'G53040220120301', class_name: '八年级（3）班', guardian_phone: '13800000001' },
        { name: '普晴', sno: 'G53040220120302', class_name: '八年级（3）班', guardian_phone: '13800000002' },
        { name: '字明亮', sno: 'G53040220120303', class_name: '八年级（3）班' },
        { name: '', sno: 'G53040220120304', class_name: '八年级（3）班', guardian_phone: '13800000004' },
        { name: '段小满', sno: '2012', class_name: '八年级（3）班', guardian_phone: '13800000005' },
        { name: '罗一苇', sno: 'G53040220120302', class_name: '八年级3班', guardian_phone: '1380000' },
        { name: '者海生', sno: 'G53040220120307', class_name: '八年级（4）班', guardian_phone: '13800000007' },
        { name: '施云朵', sno: 'G53040220120308', class_name: '八年级（4）班', guardian_phone: '13800000008' },
      ];
      const preview = await sadminWeb.call('rosterPreview', { body: { rows: sampleRows } });
      assert.equal(preview.status, 200);
      assert.equal(preview.body.total, 8);
      assert.equal(preview.body.valid, 5);
      const commit = await sadminWeb.call('rosterCommit', { body: { rows: sampleRows } });
      assert.equal(commit.status, 200);
      assert.equal(commit.body.imported, 5);

      // 5) 运营/团委：内容三审（带 If-Match）+ 内容总账分页游标 + 机构入驻审核 + 租户 + 公告 + 系统状态 + 审计哈希链
      const createdCnt = await opsWeb.call('contentCreate', {
        body: {
          channel: 'learning',
          type: 'article',
          title: '联调：考前复习节奏指南',
          summary: '三步规划复习清单',
          body: '第一步：先整理目录。\n第二步：做十道基础题。',
          source: '云岭青心内容组',
          author: '联调编辑',
          license: '自有内容',
          age_label: '初中—高中',
        },
      });
      assert.equal(createdCnt.status, 201);
      const rev1 = await opsWeb.call('contentReview', {
        params: { id: createdCnt.body.id },
        ifMatch: createdCnt.body.version,
        body: { result: 'pass' },
      });
      assert.equal(rev1.status, 200);
      assert.equal(rev1.body.status, 'tri_party_review');
      const rev2 = await opsWeb.call('contentReview', {
        params: { id: createdCnt.body.id },
        ifMatch: rev1.body.version,
        body: { result: 'pass' },
      });
      assert.equal(rev2.status, 200);
      assert.equal(rev2.body.status, 'published');

      // 模拟 Library.tsx 游标遍历整本内容库
      let libCount = 0;
      for (let cursor = undefined; cursor !== null;) {
        const page = await opsWeb.call('contentAdminList', { query: { limit: 100, cursor } });
        assert.equal(page.status, 200);
        libCount += page.body.items.length;
        cursor = page.body.next_cursor;
      }
      assert.ok(libCount >= 100);

      const instApp = await fetch(`${BASE_URL}${API_PREFIX}/institutions/applications`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', [HeaderNames.idempotency]: crypto.randomUUID() },
        body: JSON.stringify({
          name: '联调青少年社工站',
          type: 'social_work',
          district: '红塔区',
          intro: '提供周末陪伴与家庭沟通辅导',
          services: ['家庭沟通', '周末小组'],
          license_no: 'SW-2026-09',
          contact_name: '陈社工',
          contact_phone: '13900001234',
        }),
      }).then(async (r) => ({ status: r.status, body: await r.json() }));
      assert.equal(instApp.status, 201);
      const instRev = await cmtWeb.call('institutionReview', {
        params: { id: instApp.body.id },
        ifMatch: instApp.body.version,
        body: { approve: true },
      });
      assert.equal(instRev.status, 200);
      assert.equal(instRev.body.status, 'approved');

      assert.equal((await opsWeb.call('tenantList')).status, 200);
      assert.equal(
        (await opsWeb.call('announcementCreate', { body: { audience: 'all', title: '联调公告', body: '欢迎使用云岭青心平台' } })).status,
        201,
      );
      const sysHealth = await opsWeb.call('systemHealth');
      assert.equal(sysHealth.status, 200);
      assert.ok(sysHealth.body.services.length >= 4);

      const auditPage = await auditWeb.call('auditEvents', { query: { limit: 100 } });
      assert.equal(auditPage.status, 200);
      const evs = auditPage.body.items;
      assert.ok(evs.length >= 25);
      for (let i = 0; i < evs.length - 1; i += 1) {
        assert.equal(evs[i].prev_hash, evs[i + 1].hash, `审计链在第 ${i} 条断裂`);
      }
    });

    await step('验证全量联调后 app_runtime.events 仍为 0（100% 独立 PG16 仓储，零过渡桥写入）', async () => {
      const pool = new Pool({ connectionString: process.env.MIGRATE_DATABASE_URL || process.env.DATABASE_URL });
      try {
        const res = await pool.query('SELECT count(*)::int AS n FROM app_runtime.events');
        assert.equal(res.rows[0].n, 0, `app_runtime.events 不为 0：${res.rows[0].n}`);
      } finally {
        await pool.end();
      }
    });

    console.log(`\n[smoke] 三端真库联调冒烟全部通过（${checks.length}/${checks.length} 组检查清零）！`);
  } finally {
    killTree(server.pid);
    await new Promise((r) => setTimeout(r, 400));
  }
})().catch((err) => {
  console.error('\n[smoke] 联调冒烟失败：', err);
  process.exit(1);
});
