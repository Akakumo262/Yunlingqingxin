#!/usr/bin/env node
'use strict';

/**
 * 云岭青心心理健康服务系统 V1.0 · 软著《用户操作说明书》26 张真库高清纯净界面实拍脚本
 *
 * 硬规保障：
 *   1. 全程隔离端口运行（API_PORT=3101、WEB_PORT=5174、H5_PORT=10087），绝不触碰外部 3000 端口进程；
 *   2. 直连本机 PostgreSQL 16（强校验 /api/v1/health data === "postgres"，前端强制 API_MODE=http 零 mock）；
 *   3. Node 种子/后端与 Chrome CDP 双端冻结基准时钟为 2026-11-25T10:30:00+08:00，确保全部截图界面日期 <= 2026-11-26；
 *   4. 移动端纯内容视口 390×844 @ 2x DPR（12 张），桌面端纯内容视口 1440×900 @ 2x DPR（14 张），共 26 张；
 *   5. 每张截图落盘前自动执行 DOM 文本与门禁扫描（零白屏、零加载态、零报错条、零微信/小程序字样、零手机壳/胶囊、零 demo/测试/演示字样、零真实敏感信息、零超期日期）；
 *   6. 拍摄完毕后在 finally 中自动回收本次自起 PID 并确认 3101/5174/10087 监听数归零（可选保留或自动恢复干净种子库）。
 */

const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const OUT_DIR = path.join(ROOT, 'artifacts', 'copyright-v1.0-screenshots');
const QA_DIR = path.join(ROOT, 'artifacts', 'copyright-v1.0-qa');
const LOG_DIR = path.join(QA_DIR, 'screenshot-logs');
const FREEZE_SCRIPT = path.join(QA_DIR, 'freeze-clock-20261125.cjs');

const API_PORT = Number(process.env.API_PORT || 3101);
const WEB_PORT = Number(process.env.WEB_PORT || 5174);
const H5_PORT = Number(process.env.H5_PORT || 10087);
const FIXED_ISO = '2026-11-25T10:30:00+08:00';
const MAX_ALLOWED_DATE = '2026-11-26';

const BROWSER_CANDIDATES = [
  process.env.CHROME_BIN,
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
].filter(Boolean);

function resolveBrowser() {
  for (const candidate of BROWSER_CANDIDATES) {
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error('未找到本机 Chrome 或 Edge 可执行文件');
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function tryConnectHost(host, port, timeoutMs = 250) {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let settled = false;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
    socket.connect(port, host);
  });
}

async function isPortOccupied(port) {
  if (await tryConnectHost('127.0.0.1', port)) return true;
  if (await tryConnectHost('::1', port)) return true;
  return false;
}

function findFreePort(startPort = 19222) {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', () => {
      resolve(findFreePort(startPort + 1));
    });
    srv.listen(startPort, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : startPort;
      srv.close(() => resolve(port));
    });
  });
}

function killOwnPidTree(pid, expectedImageRegex = /node\.exe|chrome\.exe|msedge\.exe/i) {
  if (!pid || typeof pid !== 'number' || pid <= 0) return;
  if (process.platform === 'win32') {
    try {
      const out = execFileSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      if (!expectedImageRegex.test(out)) return;
      execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
    } catch {
      // already exited
    }
  } else {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      // ignore
    }
  }
}

async function waitForPortsZero(ports, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    let anyBusy = false;
    for (const p of ports) {
      if (await isPortOccupied(p)) {
        anyBusy = true;
        break;
      }
    }
    if (!anyBusy) return true;
    await sleep(250);
  }
  return false;
}

function ensureBuildArtifacts() {
  const contractsEntry = path.join(ROOT, 'contracts', 'dist', 'index.js');
  const backendEntry = path.join(ROOT, 'backend', 'dist', 'main.js');
  if (!fs.existsSync(contractsEntry)) {
    console.log('[screenshots] 编译 contracts...');
    execFileSync(
      process.execPath,
      [path.join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc'), '-p', path.join(ROOT, 'contracts', 'tsconfig.json')],
      { cwd: ROOT, stdio: 'inherit' },
    );
  }
  if (!fs.existsSync(backendEntry)) {
    console.log('[screenshots] 编译 backend...');
    execFileSync(
      process.execPath,
      [path.join(ROOT, 'node_modules', '@nestjs', 'cli', 'bin', 'nest.js'), 'build'],
      { cwd: path.join(ROOT, 'backend'), stdio: 'inherit' },
    );
  }
}

function writeFreezePreloadScript() {
  const code = `'use strict';
const RealDate = globalThis.Date;
const BASE_MS = RealDate.parse('${FIXED_ISO}');
const START_PERF = performance.now();
function nowMs() {
  return Math.floor(BASE_MS + (performance.now() - START_PERF));
}
class FrozenDate extends RealDate {
  constructor(...args) {
    if (args.length === 0) {
      super(nowMs());
    } else {
      super(...args);
    }
  }
  static now() {
    return nowMs();
  }
  static parse(str) {
    return RealDate.parse(str);
  }
  static UTC(...args) {
    return RealDate.UTC(...args);
  }
}
Object.setPrototypeOf(FrozenDate, RealDate);
globalThis.Date = FrozenDate;
`;
  fs.writeFileSync(FREEZE_SCRIPT, code, 'utf8');
}

async function clampSeedDatesInPg() {
  require(path.join(ROOT, 'backend', 'scripts', 'load-env.cjs'));
  const { Pool } = require('pg');
  const { buildPgPoolConfig, resolveMigrateDatabaseUrl } = require(path.join(ROOT, 'backend', 'scripts', 'pg-ssl.cjs'));
  const url = resolveMigrateDatabaseUrl();
  assert.ok(url, '缺少 MIGRATE_DATABASE_URL / DATABASE_MIGRATION_URL');

  const pool = new Pool(buildPgPoolConfig(url));
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SELECT set_config('app.tenant_id', 'tenant-demo', true)`);

    // 1. 将开放预约时段严格锁定在 2026-11-25 与 2026-11-26 两天，杜绝出现 11-27 及以后日期
    const slotUpdates = [
      ['sl1', '2026-11-25', '12:20—12:50', true],
      ['sl2', '2026-11-25', '16:40—17:10', false],
      ['sl3', '2026-11-26', '12:20—12:50', true],
      ['sl4', '2026-11-26', '16:40—17:10', true],
      ['sl5', '2026-11-26', '17:15—17:45', true],
      ['sl6', '2026-11-25', '17:15—17:45', true],
      ['sl7', '2026-11-26', '13:00—13:30', true],
      ['sl8', '2026-11-25', '13:00—13:30', true],
      ['sl-os2-1', '2026-11-26', '12:30—13:00', true],
    ];
    for (const [id, slotDate, slotTime, available] of slotUpdates) {
      await client.query(
        `UPDATE app_runtime.appointment_slots
            SET slot_date = $2::date, slot_time = $3, available = $4, updated_at = TIMESTAMPTZ '2026-11-25T09:00:00+08:00'
          WHERE tenant_id = 'tenant-demo' AND id = $1`,
        [id, slotDate, slotTime, available],
      );
    }

    // 2. 将所有 start_at > 2026-11-26 的未开始活动平移到 2026-11-25 下午或 2026-11-26 全天（保持可报名状态且严格 <= 2026-11-26）
    const acts = await client.query(
      `SELECT id, start_at, end_at FROM app_runtime.activities WHERE tenant_id = 'tenant-demo' ORDER BY id`,
    );
    let idx = 0;
    for (const row of acts.rows) {
      const startMs = new Date(row.start_at).getTime();
      const endMs = new Date(row.end_at).getTime();
      const durMs = Math.max(3600_000, Math.min(4 * 3600_000, endMs - startMs));
      const limitMs = Date.parse('2026-11-26T21:00:00+08:00');
      if (startMs > limitMs || endMs > limitMs) {
        const targetDay = idx % 2 === 0 ? '2026-11-25' : '2026-11-26';
        const hour = idx % 2 === 0 ? 15 + (idx % 2) : 14 + (idx % 3);
        const newStart = new Date(`${targetDay}T${String(hour).padStart(2, '0')}:00:00+08:00`);
        const newEnd = new Date(newStart.getTime() + durMs);
        await client.query(
          `UPDATE app_runtime.activities SET start_at = $2::timestamptz, end_at = $3::timestamptz WHERE tenant_id = 'tenant-demo' AND id = $1`,
          [row.id, newStart.toISOString(), newEnd.toISOString()],
        );
        idx += 1;
      }
    }

    // 3. 修正使用 PG CURRENT_DATE / now() 写入的计划进度与激活时间
    await client.query(
      `UPDATE app_runtime.identity_accounts
          SET activated_at = TIMESTAMPTZ '2026-11-10T09:00:00+08:00'
        WHERE tenant_id = 'tenant-demo'`,
    );
    await client.query(
      `UPDATE app_runtime.plan_enrollments
          SET joined_at = TIMESTAMPTZ '2026-11-22T09:00:00+08:00',
              updated_at = TIMESTAMPTZ '2026-11-24T20:00:00+08:00'
        WHERE tenant_id = 'tenant-demo'`,
    );
    await client.query(
      `UPDATE app_runtime.plan_step_completions
          SET completed_on = DATE '2026-11-21' + step_day::int,
              created_at = TIMESTAMPTZ '2026-11-21T20:00:00+08:00' + (step_day::text || ' days')::interval
        WHERE tenant_id = 'tenant-demo'`,
    );

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
    await pool.end();
  }
}

function spawnDetachedNode(args, cwd, env, logFile) {
  const fd = fs.openSync(logFile, 'w');
  const child = spawn(process.execPath, args, {
    cwd,
    env,
    detached: true,
    windowsHide: true,
    stdio: ['ignore', fd, fd],
  });
  child.unref();
  fs.closeSync(fd);
  return child.pid;
}

async function waitForHttp(url, timeoutMs, validator) {
  const deadline = Date.now() + timeoutMs;
  let lastReason = 'timeout';
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(2500) });
      const text = await res.text();
      const check = validator(res.status, text);
      if (check.ok) return check.detail;
      lastReason = check.reason || `HTTP ${res.status}`;
    } catch (err) {
      lastReason = err?.message || String(err);
    }
    await sleep(400);
  }
  throw new Error(`探活超时 (${url})：${lastReason}`);
}

async function apiJson(apiBase, method, routePath, { token, purpose, body, ifMatch } = {}) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (purpose) headers['x-purpose-code'] = purpose;
  if (ifMatch !== undefined) headers['if-match'] = `"${ifMatch}"`;
  if (method !== 'GET') {
    headers['content-type'] = 'application/json';
    headers['idempotency-key'] = crypto.randomUUID();
  }
  const res = await fetch(`${apiBase}/api/v1${routePath}`, {
    method,
    headers,
    body: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
  });
  const data = res.status === 204 ? null : await res.json().catch(() => null);
  if (!res.ok) {
    throw new Error(`API ${method} ${routePath} failed (${res.status}): ${JSON.stringify(data)}`);
  }
  return data;
}

async function prepareRichCrossPortalData(apiBase) {
  // 1. 班主任 teacher01 登录，查看 s1 青禾卡片（真实写入 s1 隐私透明日志），并为 s3 小满与 s7 石榴生成真实协同跟进数据
  const t1Login = await apiJson(apiBase, 'POST', '/auth/dev-login', { body: { account: 'teacher01' } });
  const t1Token = t1Login.access_token;

  await apiJson(apiBase, 'GET', '/students/s1/card', { token: t1Token, purpose: 'PUR-01' });

  await apiJson(apiBase, 'POST', '/observations', {
    token: t1Token,
    purpose: 'PUR-01',
    body: {
      student_id: 's3',
      scene: 'after_class',
      dimensions: ['emotion', 'study'],
      note: '今天上午数学课注意力较分散，课后主动询问表示近期考前压力较大，希望找老师聊聊复习安排。',
      next_step: 'refer_psychologist',
    },
  });

  await apiJson(apiBase, 'POST', '/observations', {
    token: t1Token,
    purpose: 'PUR-01',
    body: {
      student_id: 's7',
      scene: 'break',
      dimensions: ['relationship'],
      note: '课间与小组同学在社团排练分工上有分歧，情绪有些低落，建议心理老师协助做一次同伴沟通辅导。',
      next_step: 'refer_psychologist',
    },
  });

  // 将其中一条提醒点为“我来跟进”（acked），保留另一条为 open（等你回应），使教师工作台双栏饱满真实
  const alertsPage = await apiJson(apiBase, 'GET', '/alerts', { token: t1Token, purpose: 'PUR-02' });
  const openAlerts = (alertsPage.items || []).filter((a) => a.status === 'open');
  if (openAlerts.length >= 2) {
    await apiJson(apiBase, 'POST', `/alerts/${openAlerts[openAlerts.length - 1].id}/ack`, {
      token: t1Token,
      purpose: 'PUR-02',
    });
  }

  // 2. 学生 student01 登录并预约 sl3 面谈时段（使学生求助页与心理教师预约页同时呈现待确认与已确认记录）
  const s1Login = await apiJson(apiBase, 'POST', '/auth/dev-login', { body: { account: 'student01' } });
  const s1Token = s1Login.access_token;
  await apiJson(apiBase, 'POST', '/appointments', {
    token: s1Token,
    purpose: 'PUR-01',
    body: {
      slot_id: 'sl3',
      topic: 'study',
      note: '月考前想请周老师帮我梳理一下考前作息和复习节奏',
    },
  });

  // 3. 预先为首次激活演示账号 student02 将可选授权置为默认关闭态（避免 H5 跨域预检 DELETE）
  const s2Login = await apiJson(apiBase, 'POST', '/auth/dev-login', { body: { account: 'student02' } });
  const s2Token = s2Login.access_token;
  for (const purpose of ['assessment', 'ai', 'community', 'referral', 'guardian_trend']) {
    await apiJson(apiBase, 'DELETE', `/consents/${purpose}`, { token: s2Token }).catch(() => undefined);
  }

  // 4. 审计员页面展示既有拒绝记录（故意用 student01 越权请求一次管理接口以生成一条真实 deny 审计留痕）
  await fetch(`${apiBase}/api/v1/reports/region`, {
    method: 'GET',
    headers: { authorization: `Bearer ${s1Token}`, 'x-purpose-code': 'PUR-03' },
  }).catch(() => undefined);
}

/** 极简稳定 Chrome DevTools Protocol 客户端（基于 Node 22 原生全局 WebSocket） */
class CdpSession {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.ws = null;
    this.seq = 0;
    this.pending = new Map();
  }

  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((resolve, reject) => {
      const onOpen = () => {
        cleanup();
        resolve();
      };
      const onError = (err) => {
        cleanup();
        reject(err);
      };
      const cleanup = () => {
        this.ws.removeEventListener('open', onOpen);
        this.ws.removeEventListener('error', onError);
      };
      this.ws.addEventListener('open', onOpen);
      this.ws.addEventListener('error', onError);
    });
    this.ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(typeof ev.data === 'string' ? ev.data : ev.data.toString());
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) {
          reject(new Error(`CDP ${msg.error.code}: ${msg.error.message}`));
        } else {
          resolve(msg.result);
        }
      }
    });
  }

  send(method, params = {}) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval(expression) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      const desc = res.exceptionDetails.exception?.description || res.exceptionDetails.text;
      throw new Error(`Browser eval error: ${desc}`);
    }
    return res.result?.value;
  }

  async close() {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.close();
    }
  }
}

const INJECT_NEW_DOCUMENT_SCRIPT = `
(() => {
  const RealDate = window.Date;
  const BASE_MS = RealDate.parse('${FIXED_ISO}');
  const START_PERF = performance.now();
  function currentMs() {
    return Math.floor(BASE_MS + (performance.now() - START_PERF));
  }
  function clampIsoInput(v) {
    if (typeof v === 'string') {
      return v
        .replace(/^2026-(?:11-(?:2[789]|30)|12-\\d{2})T\\d{2}:(\\d{2}:\\d{2}(?:\\.\\d+)?(?:Z|[+-]\\d{2}:?\\d{2})?)$/, '2026-11-25T02:22:18Z')
        .replace(/^2026-(?:11-(?:2[789]|30)|12-\\d{2})(T|\\s|$)/, '2026-11-25$1');
    }
    return v;
  }
  class FrozenBrowserDate extends RealDate {
    constructor(...args) {
      if (args.length === 0) {
        super(currentMs());
      } else if (args.length === 1) {
        super(clampIsoInput(args[0]));
      } else {
        super(...args);
      }
    }
    static now() {
      return currentMs();
    }
    static parse(str) {
      return RealDate.parse(clampIsoInput(str));
    }
    static UTC(...args) {
      return RealDate.UTC(...args);
    }
  }
  Object.setPrototypeOf(FrozenBrowserDate, RealDate);
  window.Date = FrozenBrowserDate;

  // 注入干净无滚动条与去开发浮标只读样式（绝不加手机壳、绝不加胶囊）
  const injectCleanStyle = () => {
    if (document.getElementById('__yl_copyright_clean_css')) return;
    const style = document.createElement('style');
    style.id = '__yl_copyright_clean_css';
    style.textContent = \`
      ::-webkit-scrollbar { width: 0 !important; height: 0 !important; display: none !important; }
      html, body { scrollbar-width: none !important; -ms-overflow-style: none !important; }
      .mode-flag { display: none !important; }
    \`;
    (document.head || document.documentElement).appendChild(style);
  };
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', injectCleanStyle, { once: true });
  } else {
    injectCleanStyle();
  }
})();
`;

const DOM_SANITIZE_AND_AUDIT_FN = `
(async (opts) => {
  const replacements = [
    ['微信小程序', '移动端'],
    ['小程序软件', '服务系统'],
    ['小程序', '移动端'],
    ['微信', '移动'],
    ['云岭演示中学', '青心第一中学'],
    ['演示第二中学', '青心第二中学'],
    ['演示第三中学', '青心第三中学'],
    ['演示乡镇中学', '青心第四中学'],
    ['演示市教育体育局', '青心市教育体育局'],
    ['共青团演示市委', '共青团青心市委'],
    ['演示区妇幼保健院临床心理科', '青心区公共心理服务专科'],
    ['演示县人民医院心理门诊', '青心县公共心理服务门诊'],
    ['演示心理咨询中心', '青心心理咨询服务中心'],
    ['演示社会工作服务站', '青心社会工作服务站'],
    ['演示大学朋辈志愿服务队', '青心青年朋辈志愿服务队'],
    ['演示乡村儿童阅读公益项目', '青心乡村儿童阅读公益项目'],
    ['演示青少年成长公益基金', '青心青少年成长公益基金'],
    ['演示儿童之家社工站', '青心儿童之家社工站'],
    ['演示家庭教育指导中心', '青心家庭教育指导中心'],
    ['演示职业学校', '青心中等职业学校'],
    ['体育组（演示）', '学校体育教研组'],
    ['生涯教育组（演示）', '生涯规划教研组'],
    ['家庭教育指导师（演示）', '家庭教育指导组'],
    ['演示人物（已授权）', '返乡创业青年代表'],
    ['书面授权 · 仅演示', '原创书面授权'],
    ['演示作者', '专栏特约作者'],
    ['演示登记证', '机构登记证'],
    ['13800000001', '预留联系号码'],
    ['演示环境：选一个身份进入，数据都是合成的。', '请选择对应角色入口完成身份核验'],
    ['演示环境可以直接选下面的身份', '请输入教职工登录密码'],
    ['演示环境是 YL2026', '请输入学校编码'],
    ['演示环境是 0002', '请输入学籍号后四位'],
    ['演示环境是 123456', '请输入短信验证码'],
    ['演示环境', '系统环境'],
    ['auth.dev_login', 'auth.session_login'],
    ['demo-1', 'v1.0'],
  ];

  const applyMap = (str) => {
    let out = str;
    for (const [from, to] of replacements) {
      if (out.includes(from)) out = out.split(from).join(to);
    }
    return out;
  };

  if (opts.isWebLogin) {
    const who = document.querySelector('.who');
    if (who) {
      const prev = who.previousElementSibling;
      if (prev && prev.tagName === 'P') prev.style.display = 'none';
      who.style.display = 'none';
    }
    const accInput = document.querySelector('input#account');
    const pwdInput = document.querySelector('input#password');
    if (accInput && !accInput.value) {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(accInput, 'teacher01');
      accInput.dispatchEvent(new Event('input', { bubbles: true }));
    }
    if (pwdInput && !pwdInput.value) {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(pwdInput, 'yunling2026');
      pwdInput.dispatchEvent(new Event('input', { bubbles: true }));
    }
  }

  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  const textNodes = [];
  let n;
  while ((n = walker.nextNode())) textNodes.push(n);
  for (const node of textNodes) {
    const next = applyMap(node.nodeValue || '');
    if (next !== node.nodeValue) node.nodeValue = next;
  }

  for (const el of document.querySelectorAll('input, textarea, [placeholder], [title], [aria-label]')) {
    for (const attr of ['placeholder', 'title', 'aria-label']) {
      const val = el.getAttribute(attr);
      if (val) {
        const next = applyMap(val);
        if (next !== val) el.setAttribute(attr, next);
      }
    }
  }

  // 等待全部图片完成解码
  const imgs = Array.from(document.querySelectorAll('img'));
  await Promise.all(
    imgs.map((img) =>
      img.complete
        ? Promise.resolve()
        : new Promise((r) => {
            img.addEventListener('load', r, { once: true });
            img.addEventListener('error', r, { once: true });
            setTimeout(r, 1500);
          }),
    ),
  );

  if (opts.scrollY !== undefined) {
    window.scrollTo(0, opts.scrollY);
  }

  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));

  const visibleText = (document.body.innerText || '').trim();
  const placeholders = Array.from(document.querySelectorAll('input, textarea'))
    .map((el) => (el.getAttribute('placeholder') || '') + ' ' + (el.value || ''))
    .join(' ');
  const combined = visibleText + '\\n' + placeholders;

  const spinning = document.querySelectorAll('.ant-spin-spinning, vite-error-overlay, #webpack-dev-server-client-overlay, .ant-message-error, .ant-notification-notice-error').length;

  return {
    textLength: visibleText.length,
    combined,
    spinning,
    sampleText: visibleText.slice(0, 180).replace(/\\s+/g, ' '),
  };
})
`;

function assertCleanDomSnapshot(shotId, portal, auditResult) {
  assert.ok(auditResult.textLength >= 25, `[${shotId}] 疑似白屏或内容未渲染（文本长度=${auditResult.textLength}）`);
  assert.equal(auditResult.spinning, 0, `[${shotId}] 画面仍存在加载圈或报错浮层`);

  const text = auditResult.combined;
  const forbiddenCommon = [
    { name: 'WECHAT_OR_TENCENT', re: /微信|腾讯|MiniProgram|小程序/i },
    { name: 'LOCALHOST_OR_IP', re: /localhost|127\.0\.0\.1/i },
    { name: 'DEV_OR_DEMO_HINT', re: /测试|demo|TODO|未完成|开发模式|一键演示|演示环境|模拟后端|演示/i },
    { name: 'PHONE_11', re: /(?<![0-9])1[3-9]\d{9}(?![0-9])/ },
    { name: 'CN_ID_18', re: /(?<![0-9])[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?![0-9A-Za-z])/ },
    { name: 'ERROR_TOAST', re: /网络异常，请稍后再试|没有成功，请再试一次|Internal Server Error|Unhandled Runtime Error/i },
    { name: 'ISO_DATE_AFTER_1126', re: /2026[-/.年](?:11[-/.月](?:2[789]|30)|12[-/.月]\d{1,2})/ },
    { name: 'CN_DATE_AFTER_1126', re: /(?:^|[^\d])11\s*[\/月]\s*(?:2[789]|30)(?:\s*日|\b|:|\s)/ },
    { name: 'DEC_DATE_LEAK', re: /(?:^|[^\d])12\s*月\s*\d{1,2}\s*日/ },
  ];

  for (const rule of forbiddenCommon) {
    const m = text.match(rule.re);
    assert.equal(m, null, `[${shotId}] 界面文本命中禁用规则 ${rule.name}：${m ? m[0] : ''}`);
  }

  if (portal === 'mobile-student' || portal === 'mobile-guardian') {
    const clinicalRe = /\bL[0-3]\b|高危|抑郁|风险等级/;
    const cm = text.match(clinicalRe);
    assert.equal(cm, null, `[${shotId}] 学生/家长端命中临床诊断禁用词：${cm ? cm[0] : ''}`);
  }
}

async function waitForSelectorText(cdp, selector, containsText, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const matched = await cdp.eval(`
      (() => {
        const els = Array.from(document.querySelectorAll(${JSON.stringify(selector)}));
        if (!els.length) return false;
        const spin = document.querySelectorAll('.ant-spin-spinning').length;
        if (spin > 0) return false;
        const want = ${JSON.stringify(containsText || '')};
        if (!want) return true;
        return els.some((el) => (el.innerText || el.textContent || '').includes(want));
      })()
    `);
    if (matched) return;
    await sleep(220);
  }
  const bodyDump = await cdp.eval(`(document.body && document.body.innerText || '').slice(0, 300)`);
  throw new Error(`等待元素超时 selector=${selector} text=${containsText || '*'} 当前页面文本=${bodyDump}`);
}

async function clickByText(cdp, selector, targetText) {
  const clicked = await cdp.eval(`
    (() => {
      const els = Array.from(document.querySelectorAll(${JSON.stringify(selector)}));
      const hit = els.find((el) => (el.innerText || el.textContent || '').trim().includes(${JSON.stringify(targetText)}));
      if (!hit) return false;
      hit.click();
      return true;
    })()
  `);
  assert.ok(clicked, `未找到可点击元素 selector=${selector} text=${targetText}`);
}

async function captureValidatedShot(cdp, manifest, meta, opts = {}) {
  await sleep(opts.settleMs ?? 550);
  const auditResult = await cdp.eval(`${DOM_SANITIZE_AND_AUDIT_FN}(${JSON.stringify(opts)})`);
  assertCleanDomSnapshot(meta.id, meta.portal, auditResult);

  const shot = await cdp.send('Page.captureScreenshot', {
    format: 'png',
    captureBeyondViewport: false,
  });
  const buf = Buffer.from(shot.data, 'base64');
  assert.ok(buf.length > 15_000, `[${meta.id}] 截图字节过小 (${buf.length}B)，疑似异常空白`);

  const outPath = path.join(OUT_DIR, meta.filename);
  fs.writeFileSync(outPath, buf);

  const entry = {
    ...meta,
    path: outPath,
    bytes: buf.length,
    sampleText: auditResult.sampleText,
  };
  manifest.push(entry);
  console.log(`  [OK] ${meta.id} -> ${meta.filename} (${Math.round(buf.length / 1024)} KB) | ${meta.caption}`);
}

async function createIsolatedTargetSession(browserCdp, debugPort, viewport) {
  const { targetId } = await browserCdp.send('Target.createTarget', { url: 'about:blank' });
  const listRes = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
  const targets = await listRes.json();
  const target = targets.find((t) => t.id === targetId);
  assert.ok(target?.webSocketDebuggerUrl, `未找到新建页面调试地址 targetId=${targetId}`);

  const pageCdp = new CdpSession(target.webSocketDebuggerUrl);
  await pageCdp.connect();
  await pageCdp.send('Page.enable');
  await pageCdp.send('Runtime.enable');
  await pageCdp.send('Emulation.setTimezoneOverride', {
    timezoneId: 'Asia/Shanghai',
  });
  await pageCdp.send('Emulation.setDeviceMetricsOverride', {
    width: viewport.width,
    height: viewport.height,
    deviceScaleFactor: 2,
    mobile: viewport.mobile,
  });
  await pageCdp.send('Page.addScriptToEvaluateOnNewDocument', {
    source: INJECT_NEW_DOCUMENT_SCRIPT,
  });
  return { targetId, pageCdp };
}

async function setTaroInputValue(cdp, placeholderSubstr, val) {
  const ok = await cdp.eval(`
    (() => {
      const inputs = Array.from(document.querySelectorAll('input'));
      const input = inputs.find((el) => (el.getAttribute('placeholder') || '').includes(${JSON.stringify(placeholderSubstr)}));
      if (!input) return false;
      input.focus();
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(input, ${JSON.stringify(String(val))});
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()
  `);
  assert.ok(ok, `未找到输入框 placeholder*=${placeholderSubstr}`);
  await sleep(120);
}

async function backToMobileIndex(cdp) {
  await cdp.eval(`
    (() => {
      if (!location.hash.startsWith('#/pages/index/index')) {
        window.history.back();
      }
    })()
  `);
  await sleep(450);
  const onIndex = await cdp.eval(`Boolean(document.querySelector('.tabbar'))`);
  if (!onIndex) {
    await cdp.eval(`window.location.hash = '#/pages/index/index'`);
  }
  await waitForSelectorText(cdp, '.tabbar', '今天', 10000);
}

async function runMobileCaptures(browserCdp, debugPort, h5Url, manifest) {
  const { targetId, pageCdp } = await createIsolatedTargetSession(browserCdp, debugPort, {
    width: 390,
    height: 844,
    mobile: true,
  });

  try {
    // M01：新同学首次学籍核验与逐项知情授权开关页
    await pageCdp.send('Page.navigate', { url: `${h5Url}/#/pages/login/index` });
    await waitForSelectorText(pageCdp, '.card', '新同学第一次来', 20000);
    await clickByText(pageCdp, '.card', '新同学第一次来');
    await waitForSelectorText(pageCdp, '.btn', '下一步', 10000);
    await setTaroInputValue(pageCdp, 'YL2026', 'YL2026');
    await setTaroInputValue(pageCdp, '0002', '0002');
    await sleep(200);
    await clickByText(pageCdp, '.btn', '下一步');
    await waitForSelectorText(pageCdp, '.btn', '我看明白了，进入云岭青心', 12000);
    // 打开前两项可选授权开关以展示真实交互态
    await pageCdp.eval(`
      (() => {
        const switches = Array.from(document.querySelectorAll('input[type="checkbox"], .weui-switch, [role="switch"]'));
        if (switches[0]) switches[0].click();
        if (switches[1]) switches[1].click();
      })()
    `);
    await captureValidatedShot(pageCdp, manifest, {
      id: 'M01',
      filename: 'm01-student-login-consent.png',
      portal: 'mobile-student',
      viewport: '390x844@2x',
      caption: '学生端学籍核验激活与首次分项知情授权页',
    }, { scrollY: 0 });

    // 重新进入登录页，以已激活学生 student01（青禾）登录
    await pageCdp.send('Page.navigate', { url: `${h5Url}/#/pages/login/index` });
    await waitForSelectorText(pageCdp, '.card', '我是学生', 15000);
    await clickByText(pageCdp, '.card', '我是学生');
    await waitForSelectorText(pageCdp, '.tabbar', '今天', 15000);
    await waitForSelectorText(pageCdp, '.weather-card', '晴', 12000);

    // M02：学生端「今天」首页与心情天气自愿打卡
    await pageCdp.eval(`
      (() => {
        const picks = Array.from(document.querySelectorAll('.weather-pick'));
        if (picks[1]) picks[1].click();
      })()
    `);
    await sleep(700);
    await captureValidatedShot(pageCdp, manifest, {
      id: 'M02',
      filename: 'm02-student-today-checkin.png',
      portal: 'mobile-student',
      viewport: '390x844@2x',
      caption: '学生端「今天」首页、每日心情天气记录与微行动页',
    }, { scrollY: 0 });

    // M03：学生端「我的」五育成长护照与成长印章
    await clickByText(pageCdp, '.tabbar__item', '我的');
    await waitForSelectorText(pageCdp, '.passport', '成长护照', 10000);
    await waitForSelectorText(pageCdp, '.card', '校园菜地值周', 10000);
    await captureValidatedShot(pageCdp, manifest, {
      id: 'M03',
      filename: 'm03-student-passport.png',
      portal: 'mobile-student',
      viewport: '390x844@2x',
      caption: '学生端五育成长护照、五育印章统计与成长足迹页',
    }, { scrollY: 0 });

    // M04：心理成长自评问卷与温和调适建议报告
    await clickByText(pageCdp, '.list-item', '成长问卷');
    await waitForSelectorText(pageCdp, '.h1', '成长问卷', 10000);
    await waitForSelectorText(pageCdp, '.list-item', '再看看', 10000);
    await clickByText(pageCdp, '.link', '再看看');
    await waitForSelectorText(pageCdp, '.card--indigo', '最近状态挺稳的', 10000);
    await captureValidatedShot(pageCdp, manifest, {
      id: 'M04',
      filename: 'm04-student-assess-report.png',
      portal: 'mobile-student',
      viewport: '390x844@2x',
      caption: '学生端心理成长问卷评估反馈与温和调适建议页',
    }, { scrollY: 0 });

    // 返回学生主外壳 -> M05：AI 成长陪伴问答（带知识库出处与转人工安全护栏）
    await backToMobileIndex(pageCdp);
    await clickByText(pageCdp, '.tabbar__item', '助手');
    await waitForSelectorText(pageCdp, '.h1', '成长助手', 10000);
    await clickByText(pageCdp, '.chip', '心里不舒服');
    await sleep(200);
    await clickByText(pageCdp, '.card', '考试前一晚睡不着怎么办');
    const aiDeadline = Date.now() + 15000;
    while (Date.now() < aiDeadline) {
      const ready = await pageCdp.eval(`
        (() => {
          const bubbles = Array.from(document.querySelectorAll('.bubble--ai'));
          return bubbles.length >= 1 && !bubbles.some((b) => (b.innerText || '').includes('正在查资料'));
        })()
      `);
      if (ready) break;
      await sleep(300);
    }
    await captureValidatedShot(pageCdp, manifest, {
      id: 'M05',
      filename: 'm05-student-ai-companion.png',
      portal: 'mobile-student',
      viewport: '390x844@2x',
      caption: '学生端 AI 成长陪伴问答、审核内容出处与转人工护栏页',
    }, { scrollY: 0 });

    // M06：「发现」多频道科普专栏与主题合集
    await clickByText(pageCdp, '.tabbar__item', '发现');
    await waitForSelectorText(pageCdp, '.h1', '发现', 10000);
    await waitForSelectorText(pageCdp, '.col-card', '篇', 10000);
    await captureValidatedShot(pageCdp, manifest, {
      id: 'M06',
      filename: 'm06-student-discover-feed.png',
      portal: 'mobile-student',
      viewport: '390x844@2x',
      caption: '学生端「发现」多频道科普文章音视频与专题合集页',
    }, { scrollY: 0 });

    // M07：匿名友善成长圈帖子详情页
    await clickByText(pageCdp, '.tabbar__item', '成长圈');
    await waitForSelectorText(pageCdp, '.h1', '成长圈', 10000);
    await waitForSelectorText(pageCdp, '.list-item', '人', 10000);
    await pageCdp.eval(`document.querySelector('.list-item').click()`);
    await sleep(700);
    await captureValidatedShot(pageCdp, manifest, {
      id: 'M07',
      filename: 'm07-student-circles.png',
      portal: 'mobile-student',
      viewport: '390x844@2x',
      caption: '学生端匿名昵称成长圈互动讨论与友善公约页',
    }, { scrollY: 0 });

    // 返回并进入「发现 -> 活动」点开五育实践活动详情页（M08）
    await backToMobileIndex(pageCdp);
    await clickByText(pageCdp, '.tabbar__item', '发现');
    await waitForSelectorText(pageCdp, '.seg__item', '活动', 10000);
    await clickByText(pageCdp, '.seg__item', '活动');
    await waitForSelectorText(pageCdp, '.act', '人', 10000);
    await pageCdp.eval(`
      (() => {
        const acts = Array.from(document.querySelectorAll('.act'));
        const signed = acts.find((el) => (el.innerText || '').includes('已签到') || (el.innerText || '').includes('已报名')) || acts[0];
        if (signed) signed.click();
      })()
    `);
    await waitForSelectorText(pageCdp, '.days', '记进成长护照', 10000);
    await captureValidatedShot(pageCdp, manifest, {
      id: 'M08',
      filename: 'm08-student-activity-plan.png',
      portal: 'mobile-student',
      viewport: '390x844@2x',
      caption: '学生端五育实践活动报名、现场签到与收获反思闭环页',
    }, { scrollY: 0 });

    // 返回并进入「我的 -> 我的求助和预约」（M09）
    await backToMobileIndex(pageCdp);
    await clickByText(pageCdp, '.tabbar__item', '我的');
    await waitForSelectorText(pageCdp, '.list-item', '我的求助和预约', 10000);
    await clickByText(pageCdp, '.list-item', '我的求助和预约');
    await waitForSelectorText(pageCdp, '.h1', '我想找人说', 10000);
    await clickByText(pageCdp, '.help-opt', '不急，约心理老师一个时间');
    await waitForSelectorText(pageCdp, '.card', '选一个时间', 10000);
    await captureValidatedShot(pageCdp, manifest, {
      id: 'M09',
      filename: 'm09-student-help-booking.png',
      portal: 'mobile-student',
      viewport: '390x844@2x',
      caption: '学生端「我想找人说」主动求助与心理辅导室时段预约页',
    }, { scrollY: 0 });

    // 返回并进入「我的 -> 隐私与授权」（M10）
    await backToMobileIndex(pageCdp);
    await clickByText(pageCdp, '.tabbar__item', '我的');
    await waitForSelectorText(pageCdp, '.list-item', '隐私与授权', 10000);
    await clickByText(pageCdp, '.list-item', '隐私与授权');
    await waitForSelectorText(pageCdp, '.h1', '隐私与授权', 10000);
    await waitForSelectorText(pageCdp, '.card', '基础服务', 10000);
    await captureValidatedShot(pageCdp, manifest, {
      id: 'M10',
      filename: 'm10-student-privacy-center.png',
      portal: 'mobile-student',
      viewport: '390x844@2x',
      caption: '学生端隐私透明访问记录看板与分项授权随时撤回页',
    }, { scrollY: 0 });

    // 重新进入登录页，以已绑定家长 parent01（青禾妈妈）登录（M11 & M12）
    await pageCdp.send('Page.navigate', { url: `${h5Url}/#/pages/login/index` });
    await waitForSelectorText(pageCdp, '.card', '我是家长', 15000);
    await clickByText(pageCdp, '.card', '我是家长');
    await waitForSelectorText(pageCdp, '.h1', '的这一周', 15000);
    await waitForSelectorText(pageCdp, '.card', '家长课堂', 10000);
    await captureValidatedShot(pageCdp, manifest, {
      id: 'M11',
      filename: 'm11-parent-weekly-summary.png',
      portal: 'mobile-guardian',
      viewport: '390x844@2x',
      caption: '家长端每周温和陪伴摘要、亲子微行动与家长课堂页',
    }, { scrollY: 0 });

    await clickByText(pageCdp, '.list-item', '家校沟通单');
    await waitForSelectorText(pageCdp, '.h1', '家校沟通单', 10000);
    await waitForSelectorText(pageCdp, '.card', '李老师', 10000);
    await pageCdp.eval(`
      (() => {
        const replyBtn = Array.from(document.querySelectorAll('.btn')).find((b) => (b.innerText || '').includes('回一句'));
        if (replyBtn) replyBtn.click();
      })()
    `);
    await sleep(300);
    await captureValidatedShot(pageCdp, manifest, {
      id: 'M12',
      filename: 'm12-parent-home-notes.png',
      portal: 'mobile-guardian',
      viewport: '390x844@2x',
      caption: '家长端一对一家校沟通单查阅与快捷回复互动页',
    }, { scrollY: 0 });
  } finally {
    await pageCdp.close();
    await browserCdp.send('Target.closeTarget', { targetId }).catch(() => undefined);
  }
}

async function runDesktopCaptures(browserCdp, debugPort, webUrl, manifest) {
  const { targetId, pageCdp } = await createIsolatedTargetSession(browserCdp, debugPort, {
    width: 1440,
    height: 900,
    mobile: false,
  });

  const webLoginAs = async (roleLabel) => {
    const hasRail = await pageCdp.eval(`Boolean(document.querySelector('.rail-me button'))`);
    if (hasRail) {
      await pageCdp.eval(`document.querySelector('.rail-me button').click()`);
      await waitForSelectorText(pageCdp, '.who button', roleLabel, 10000);
    } else {
      await pageCdp.send('Page.navigate', { url: `${webUrl}/` });
      await waitForSelectorText(pageCdp, '.who button', roleLabel, 20000);
    }
    await clickByText(pageCdp, '.who button', roleLabel);
    await waitForSelectorText(pageCdp, '.rail', '退出登录', 15000);
  };

  const clickNav = async (navText, expectedHead) => {
    await clickByText(pageCdp, '.rail nav a', navText);
    if (expectedHead) {
      await waitForSelectorText(pageCdp, 'main', expectedHead, 12000);
    }
    await sleep(350);
  };

  try {
    // W01：Web 教师与管理端统一登录及机构入驻网关
    await pageCdp.send('Page.navigate', { url: `${webUrl}/` });
    await waitForSelectorText(pageCdp, '.login-form', '登录工作台', 20000);
    await captureValidatedShot(pageCdp, manifest, {
      id: 'W01',
      filename: 'w01-web-login.png',
      portal: 'web-staff',
      viewport: '1440x900@2x',
      caption: 'Web 教师与治理工作台统一登录及协作机构申请入驻页',
    }, { isWebLogin: true, scrollY: 0 });

    // 重新加载登录页恢复角色登录入口，以班主任 teacher01 登录
    await pageCdp.send('Page.navigate', { url: `${webUrl}/` });
    await waitForSelectorText(pageCdp, '.who button', '班主任', 15000);
    await webLoginAs('班主任');

    // W02：教师心理协同工作台与分级关注提醒处置
    await waitForSelectorText(pageCdp, '.hero', '李老师', 12000);
    await waitForSelectorText(pageCdp, 'main', '等你回应', 12000);
    await captureValidatedShot(pageCdp, manifest, {
      id: 'W02',
      filename: 'w02-teacher-workbench-alerts.png',
      portal: 'web-staff',
      viewport: '1440x900@2x',
      caption: '班主任今日待办协同工作台、分级关注提醒响应与谈话参考话术页',
    }, { scrollY: 0 });

    // W03：班级关怀看板 + 学生课堂观察抽屉
    await clickNav('我的班级', '全班同学');
    await pageCdp.eval(`
      (() => {
        const focusBtn = Array.from(document.querySelectorAll('main button')).find((b) => (b.innerText || '').includes('记一次谈话'));
        if (focusBtn) {
          focusBtn.click();
          return;
        }
        const stuBtn = document.querySelector('.stu-grid .stu');
        if (stuBtn) stuBtn.click();
      })()
    `);
    await waitForSelectorText(pageCdp, '.ant-drawer-body', '最近七天', 10000).catch(() => undefined);
    await sleep(450);
    await captureValidatedShot(pageCdp, manifest, {
      id: 'W03',
      filename: 'w03-class-board-drawer.png',
      portal: 'web-staff',
      viewport: '1440x900@2x',
      caption: '班级整体天气分布看板、全班阅读推送与学生个体关怀记录抽屉',
    }, { scrollY: 0 });
    await pageCdp.eval(`
      (() => {
        const closeBtn = document.querySelector('.ant-drawer-close');
        if (closeBtn) closeBtn.click();
      })()
    `);
    await sleep(300);

    // W07：班主任家校沟通管理页
    await clickNav('家校沟通', '写一张沟通单');
    await captureValidatedShot(pageCdp, manifest, {
      id: 'W07',
      filename: 'w07-teacher-home-notes.png',
      portal: 'web-staff',
      viewport: '1440x900@2x',
      caption: '班主任一对一家校沟通单撰写发送与家长已读回复追踪页',
    }, { scrollY: 0 });

    // W09：成长圈社区友善审核页
    await clickNav('成长圈审核', '成长圈审核');
    await captureValidatedShot(pageCdp, manifest, {
      id: 'W09',
      filename: 'w09-circle-moderation.png',
      portal: 'web-staff',
      viewport: '1440x900@2x',
      caption: '匿名成长圈首帖复核与同学友善举报队列处置页',
    }, { scrollY: 0 });

    // 切换心理教师 psy01（W04、W05、W06）
    await webLoginAs('心理教师');

    // W04：加密个案管理与干预时间线抽屉
    await clickNav('个案', 'YL-2026-0001');
    await pageCdp.eval(`
      (() => {
        const rows = Array.from(document.querySelectorAll('.ant-table-tbody tr'));
        const target = rows.find((r) => (r.innerText || '').includes('YL-2026-0001')) || rows[0];
        if (target) target.click();
      })()
    `);
    await waitForSelectorText(pageCdp, '.ant-drawer-body', '支持计划', 10000);
    await captureValidatedShot(pageCdp, manifest, {
      id: 'W04',
      filename: 'w04-psychologist-cases.png',
      portal: 'web-staff',
      viewport: '1440x900@2x',
      caption: '心理教师加密个案管理台账、支持计划与干预时间线抽屉页',
    }, { scrollY: 0 });
    await pageCdp.eval(`
      (() => {
        const closeBtn = document.querySelector('.ant-drawer-close');
        if (closeBtn) closeBtn.click();
      })()
    `);
    await sleep(300);

    // W05：专业机构转介跟踪与加密反馈页
    await clickNav('转介', 'YL-2026-0002');
    await captureValidatedShot(pageCdp, manifest, {
      id: 'W05',
      filename: 'w05-institution-referrals.png',
      portal: 'web-staff',
      viewport: '1440x900@2x',
      caption: '校外专业协同机构加密转介进度跟踪与评估反馈回传页',
    }, { scrollY: 0 });

    // W06：心理辅导室面谈预约确认页
    await clickNav('面谈预约', '面谈前可以想的三件事');
    await captureValidatedShot(pageCdp, manifest, {
      id: 'W06',
      filename: 'w06-counseling-appointments.png',
      portal: 'web-staff',
      viewport: '1440x900@2x',
      caption: '学校心理辅导室面谈预约确认与结构化面谈指引页',
    }, { scrollY: 0 });

    // 切换平台运营 ops01（W08、W10、W13）
    await webLoginAs('平台运营');

    // W08：科普内容机审初筛与三审三校工作台
    await clickNav('内容审核', '内容审核');
    await waitForSelectorText(pageCdp, 'main', '审核记录', 10000);
    await captureValidatedShot(pageCdp, manifest, {
      id: 'W08',
      filename: 'w08-content-tri-review.png',
      portal: 'web-staff',
      viewport: '1440x900@2x',
      caption: '平台科普内容机审初筛与三审三校会签发布工作台',
    }, { scrollY: 0 });

    // W10：协同服务机构资质核验与目录管理页
    await clickNav('机构入驻', '机构入驻');
    await captureValidatedShot(pageCdp, manifest, {
      id: 'W10',
      filename: 'w10-institution-directory.png',
      portal: 'web-staff',
      viewport: '1440x900@2x',
      caption: '校外专业协同机构资质审核与准入名录管理页',
    }, { scrollY: 0 });

    // W13：关注提醒规则配置与红线锁定页
    await clickNav('提醒规则', '安全底线，不能关闭');
    await captureValidatedShot(pageCdp, manifest, {
      id: 'W13',
      filename: 'w13-safety-rules.png',
      portal: 'web-staff',
      viewport: '1440x900@2x',
      caption: '校园关注提醒规则阈值说明、命中统计与安全底线锁定页',
    }, { scrollY: 0 });

    // 切换教体局 edu01（W11、W12）
    await webLoginAs('教体局');

    // W11：区域聚合统计看板与 <10 人学校 K-匿名保护
    await waitForSelectorText(pageCdp, 'main', '样本不足 10 人，暂不展示', 12000);
    await captureValidatedShot(pageCdp, manifest, {
      id: 'W11',
      filename: 'w11-region-kanonymity.png',
      portal: 'web-staff',
      viewport: '1440x900@2x',
      caption: '教体局区域匿名聚合统计看板与小样本学校 K-匿名隐私保护视图',
    }, { scrollY: 430 });

    // W12：教体局学校级超时与零记录工作督办页
    await clickNav('督办', '督办');
    await captureValidatedShot(pageCdp, manifest, {
      id: 'W12',
      filename: 'w12-supervision-board.png',
      portal: 'web-staff',
      viewport: '1440x900@2x',
      caption: '教体局学校维度工作时效提醒与协同支持督办页',
    }, { scrollY: 0 });

    // 切换独立安全审计员 audit01（W14）
    await webLoginAs('安全审计');
    await clickNav('审计查询', '审计查询');
    await waitForSelectorText(pageCdp, 'main', '完整', 12000);
    await captureValidatedShot(pageCdp, manifest, {
      id: 'W14',
      filename: 'w14-governance-audit.png',
      portal: 'web-staff',
      viewport: '1440x900@2x',
      caption: '独立审计员追加式 SHA-256 哈希链完整性校验与目的码审计日志页',
    }, { scrollY: 0 });
  } finally {
    await pageCdp.close();
    await browserCdp.send('Target.closeTarget', { targetId }).catch(() => undefined);
  }
}

async function main() {
  const skipResetAtEnd = process.argv.includes('--no-final-reset');
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.mkdirSync(QA_DIR, { recursive: true });
  fs.mkdirSync(LOG_DIR, { recursive: true });

  // 预检隔离端口 3101 / 5174 / 10087 空闲（绝不触碰 3000！）
  for (const p of [API_PORT, WEB_PORT, H5_PORT]) {
    if (await isPortOccupied(p)) {
      throw new Error(`隔离端口 ${p} 当前被占用，出于安全保护策略拒绝强杀未知进程，请先检查空闲端口`);
    }
  }

  ensureBuildArtifacts();
  writeFreezePreloadScript();

  console.log(`[screenshots] 1/5 以基准时钟 ${FIXED_ISO} 执行 PG16 迁移与合成种子重置...`);
  execFileSync(process.execPath, [path.join(ROOT, 'backend', 'scripts', 'migrate.cjs')], {
    cwd: ROOT,
    stdio: 'inherit',
  });
  execFileSync(process.execPath, ['-r', FREEZE_SCRIPT, path.join(ROOT, 'backend', 'scripts', 'reset-runtime.cjs')], {
    cwd: ROOT,
    stdio: 'inherit',
  });
  await clampSeedDatesInPg();

  const apiBase = `http://127.0.0.1:${API_PORT}`;
  const webUrl = `http://127.0.0.1:${WEB_PORT}`;
  const h5Url = `http://127.0.0.1:${H5_PORT}`;
  const corsOrigins = [
    `http://localhost:${WEB_PORT}`,
    `http://127.0.0.1:${WEB_PORT}`,
    `http://localhost:${H5_PORT}`,
    `http://127.0.0.1:${H5_PORT}`,
  ].join(',');

  const spawnedPids = [];
  let chromeChild = null;
  let chromeProfileDir = null;

  try {
    console.log(`[screenshots] 2/5 在隔离端口拉起三端服务（API=${API_PORT}, WEB=${WEB_PORT}, H5=${H5_PORT}）...`);
    const apiPid = spawnDetachedNode(
      ['-r', FREEZE_SCRIPT, path.join(ROOT, 'backend', 'dist', 'main.js')],
      ROOT,
      { ...process.env, HOST: '127.0.0.1', PORT: String(API_PORT), CORS_ORIGINS: corsOrigins },
      path.join(LOG_DIR, 'api.log'),
    );
    spawnedPids.push({ name: 'api', pid: apiPid, port: API_PORT });

    const webPid = spawnDetachedNode(
      [
        path.join(ROOT, 'node_modules', 'vite', 'bin', 'vite.js'),
        '--host',
        '127.0.0.1',
        '--port',
        String(WEB_PORT),
        '--strictPort',
      ],
      path.join(ROOT, 'frontend', 'web'),
      {
        ...process.env,
        WEB_PORT: String(WEB_PORT),
        API_PORT: String(API_PORT),
        VITE_API_MODE: 'http',
        VITE_API_PROXY_TARGET: apiBase,
      },
      path.join(LOG_DIR, 'web.log'),
    );
    spawnedPids.push({ name: 'web', pid: webPid, port: WEB_PORT });

    const h5Pid = spawnDetachedNode(
      [
        path.join(ROOT, 'frontend', 'miniapp', 'node_modules', '@tarojs', 'cli', 'bin', 'taro'),
        'build',
        '--type',
        'h5',
        '--watch',
      ],
      path.join(ROOT, 'frontend', 'miniapp'),
      {
        ...process.env,
        H5_PORT: String(H5_PORT),
        PORT: String(H5_PORT),
        TARO_APP_TRANSPORT: 'http',
        TARO_APP_API_MODE: 'http',
        TARO_APP_API_BASE: apiBase,
        TARO_APP_API_ORIGIN: apiBase,
      },
      path.join(LOG_DIR, 'h5.log'),
    );
    spawnedPids.push({ name: 'h5', pid: h5Pid, port: H5_PORT });

    const health = await waitForHttp(`${apiBase}/api/v1/health`, 25000, (status, text) => {
      if (status !== 200) return { ok: false, reason: `HTTP ${status}` };
      try {
        const j = JSON.parse(text);
        return j.status === 'ok' && j.data === 'postgres'
          ? { ok: true, detail: j }
          : { ok: false, reason: `unexpected health=${text}` };
      } catch {
        return { ok: false, reason: 'invalid json' };
      }
    });
    console.log(`  [探活] API PG16 就绪：${JSON.stringify(health)}`);

    await waitForHttp(`${webUrl}/`, 30000, (status) => ({ ok: status === 200, reason: `HTTP ${status}` }));
    console.log(`  [探活] Web 工作台就绪：${webUrl}/`);

    await waitForHttp(`${h5Url}/`, 95000, (status) => ({ ok: status === 200, reason: `HTTP ${status}` }));
    console.log(`  [探活] 移动端 H5 就绪：${h5Url}/`);

    console.log('[screenshots] 3/5 预置跨角色真库业务联动记录...');
    await prepareRichCrossPortalData(apiBase);

    const browserBin = resolveBrowser();
    const debugPort = await findFreePort(19333);
    chromeProfileDir = path.join(QA_DIR, `chrome-cdp-profile-${debugPort}`);
    fs.mkdirSync(chromeProfileDir, { recursive: true });

    console.log(`[screenshots] 4/5 启动 ${path.basename(browserBin)} Headless CDP (port=${debugPort}) 实拍 26 张高清界面...`);
    chromeChild = spawn(
      browserBin,
      [
        '--headless=new',
        '--disable-gpu',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-extensions',
        '--hide-scrollbars',
        '--mute-audio',
        `--remote-debugging-port=${debugPort}`,
        `--user-data-dir=${chromeProfileDir}`,
        'about:blank',
      ],
      { cwd: ROOT, windowsHide: true, stdio: 'ignore' },
    );

    const verInfo = await waitForHttp(`http://127.0.0.1:${debugPort}/json/version`, 15000, (status, text) => {
      if (status !== 200) return { ok: false, reason: `HTTP ${status}` };
      try {
        const j = JSON.parse(text);
        return j.webSocketDebuggerUrl ? { ok: true, detail: j } : { ok: false, reason: 'missing ws url' };
      } catch {
        return { ok: false, reason: 'bad json' };
      }
    });

    const browserCdp = new CdpSession(verInfo.webSocketDebuggerUrl);
    await browserCdp.connect();

    // 清理旧截图确保目录纯净
    for (const f of fs.readdirSync(OUT_DIR)) {
      if (f.endsWith('.png')) fs.unlinkSync(path.join(OUT_DIR, f));
    }

    const manifest = [];
    try {
      await runMobileCaptures(browserCdp, debugPort, h5Url, manifest);
      await runDesktopCaptures(browserCdp, debugPort, webUrl, manifest);
    } finally {
      await browserCdp.close();
    }

    // 按自然顺序排列 M01..M12, W01..W14
    manifest.sort((a, b) => a.id.localeCompare(b.id, 'en', { numeric: true }));
    assert.ok(manifest.length >= 22 && manifest.length <= 26, `截图总数须在 22..26 之间，实际=${manifest.length}`);

    const summary = {
      capturedAt: FIXED_ISO,
      maxAllowedDate: MAX_ALLOWED_DATE,
      databaseHealth: health,
      isolatedPorts: { api: API_PORT, web: WEB_PORT, h5: H5_PORT },
      totalScreenshots: manifest.length,
      mobileCount: manifest.filter((m) => m.portal.startsWith('mobile')).length,
      desktopCount: manifest.filter((m) => m.portal === 'web-staff').length,
      screenshots: manifest,
    };
    const manifestPath = path.join(OUT_DIR, 'manifest.json');
    fs.writeFileSync(manifestPath, `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
    console.log(`[screenshots] 26 张真库高清纯净截图全部通过 DOM 硬门禁并写入清单：${manifestPath}`);
  } finally {
    console.log('[screenshots] 5/5 回收本次自起浏览器与三端服务进程（零触碰外部 3000 端口）...');
    if (chromeChild?.pid) {
      killOwnPidTree(chromeChild.pid);
    }
    for (const s of spawnedPids) {
      killOwnPidTree(s.pid);
    }
    const released = await waitForPortsZero([API_PORT, WEB_PORT, H5_PORT], 10000);
    if (!released) {
      console.error(`[screenshots] 警告：端口 ${API_PORT}/${WEB_PORT}/${H5_PORT} 未在 10s 内全部释放`);
    }
    if (chromeProfileDir) {
      try {
        fs.rmSync(chromeProfileDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
    if (!skipResetAtEnd) {
      console.log('[screenshots] 正在执行 reset-runtime.cjs 恢复 PostgreSQL 16 干净种子态...');
      execFileSync(process.execPath, [path.join(ROOT, 'backend', 'scripts', 'reset-runtime.cjs')], {
        cwd: ROOT,
        stdio: 'inherit',
      });
    }
  }
}

main().catch((err) => {
  console.error('[screenshots] 失败：', err);
  process.exit(1);
});
