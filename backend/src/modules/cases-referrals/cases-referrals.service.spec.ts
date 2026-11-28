import 'reflect-metadata';
import assert from 'node:assert/strict';
import { AddressInfo } from 'node:net';
import test from 'node:test';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { Pool } from 'pg';
import { API_PREFIX, Purpose, Role } from '@yunling/contracts';
import { AppModule } from '../../app.module';
import { AuditService } from '../../common/audit';
import { CryptoEnvelopeService } from '../../common/crypto-envelope';
import { DirectoryRepository } from '../../common/directory';
import { NotificationService } from '../../common/notifications';
import { ProblemFilter } from '../../common/problem';
import { RefreshTokenFamily } from '../../common/refresh-token-family';
import { RuntimeService } from '../../infra/runtime';
import { IdentityDailyRepository, IdentityDailyService } from '../identity-daily/identity-daily.service';
import { SafetyAlertsRepository } from '../safety-alerts/safety-alerts.repository';
import { SafetyAlertsService } from '../safety-alerts/safety-alerts.service';
import { maskName } from './cases-referrals.projector';
import { CasesReferralsRepository } from './cases-referrals.repository';
import { CasesReferralsService } from './cases-referrals.service';

const MASTER_KEY = 'cases-referrals-unit-key-with-32b-entropy!';

function buildHarness() {
  const crypto = new CryptoEnvelopeService(MASTER_KEY);
  const directory = new DirectoryRepository(null, crypto);
  const notifications = new NotificationService(null);
  const audit = new AuditService(null, crypto);
  const identityRepo = new IdentityDailyRepository(null, crypto, directory, undefined, notifications);
  const identityService = new IdentityDailyService(identityRepo, audit);
  const safetyRepo = new SafetyAlertsRepository(null, crypto);
  const casesRepo = new CasesReferralsRepository(null, crypto);

  let breakGlassAllowed = false;
  let casesService!: CasesReferralsService;
  const safetyService: SafetyAlertsService = new SafetyAlertsService(
    safetyRepo,
    audit,
    { intervalMs: 60_000 },
    {
      directory,
      notifications,
      guardianUserIdsFor: (ctx, sid) => identityRepo.guardianUserIdsForStudent(ctx, sid),
      activeCaseForStudent: (ctx, sid) => casesService.activeCaseForStudent(ctx, sid),
    },
  );
  casesService = new CasesReferralsService(casesRepo, audit, {
    directory,
    notifications,
    markAlertConverted: (ctx, alertId, caseId) => safetyService.markAlertConverted(ctx, alertId, caseId),
    guardianUserIdsFor: (ctx, sid) => identityRepo.guardianUserIdsForStudent(ctx, sid),
    recordSensitiveAccess: (acc, sid, opts) => identityService.recordSensitive(acc, 'caseGet', sid, opts),
    hasBreakGlass: async () => breakGlassAllowed,
  });

  return {
    crypto,
    directory,
    notifications,
    audit,
    identityRepo,
    identityService,
    safetyRepo,
    safetyService,
    casesRepo,
    casesService,
    setBreakGlass: (on: boolean) => {
      breakGlassAllowed = on;
    },
    stop: () => safetyService.stop(),
  };
}

// 1. 全字段密文无明文 + 跨记录/跨学生/跨字段/跨租户 AAD 移植拒绝
test('CryptoEnvelope encrypts summary, close_summary, intervention note, referral package & feedback with strict AAD binding', async () => {
  const h = buildHarness();
  try {
    const planSecret = '机密支持目标：规律睡眠与情绪稳定跟进';
    const noteSecret = '机密面谈原文：学生诉说考前失眠细节，严禁明文落库';
    const reasonSecret = '机密转介原因：建议临床睡眠门诊评估';
    const adviceSecret = '机密机构反馈：已完成首次睡眠卫生访谈';
    const closeSecret = '机密结案摘要：状态已平稳恢复日常观察';

    const created = await h.casesService.handle(
      'caseCreate',
      {
        purpose: Purpose.crisis,
        params: {},
        query: {},
        body: {
          student_id: 's4',
          level: 'L2',
          plan: { goal: planSecret, owner: '周老师', frequency: '每周一次', review_at: '2026-12-15' },
        },
      },
      'psy01',
    );
    assert.equal(created.status, 201);
    const caseId = (created.body as any).id as string;

    const ivRes = await h.casesService.handle(
      'caseIntervention',
      { purpose: Purpose.crisis, params: { id: caseId }, query: {}, body: { type: 'counseling', note: noteSecret } },
      'psy01',
    );
    assert.equal(ivRes.status, 201);

    const refRes = await h.casesService.handle(
      'caseRefer',
      { purpose: Purpose.crisis, params: { id: caseId }, query: {}, body: { institution_id: 'in1', reason: reasonSecret, include_assessment_summary: true } },
      'psy01',
    );
    assert.equal(refRes.status, 201);
    const refId = (refRes.body as any).id as string;

    const fbRes = await h.casesService.handle(
      'referralFeedback',
      { purpose: Purpose.crisis, params: { id: refId }, query: {}, body: { visited: true, advice: adviceSecret } },
      'inst01',
    );
    assert.equal(fbRes.status, 200);

    const closed = await h.casesService.handle(
      'caseUpdate',
      { purpose: Purpose.crisis, params: { id: caseId }, query: {}, body: { status: 'closed', close_summary: closeSecret } },
      'psy01',
    );
    assert.equal(closed.status, 200);

    const rawCase = await h.casesRepo.findCase({ tenantId: 'tenant-demo' }, caseId);
    const rawTimeline = await h.casesRepo.listInterventions({ tenantId: 'tenant-demo' }, caseId);
    const rawRef = await h.casesRepo.findReferral({ tenantId: 'tenant-demo' }, refId);
    assert.ok(rawCase && rawRef && rawTimeline.length >= 4);

    // 验证底层存储零明文且可正常解密还原
    for (const secret of [planSecret, closeSecret]) {
      assert.equal(JSON.stringify(rawCase).includes(secret), false);
    }
    assert.equal(h.casesRepo.decryptCaseSummary(rawCase).plan?.goal, planSecret);
    assert.equal(h.casesRepo.decryptCloseSummary(rawCase), closeSecret);

    const rawCounseling = rawTimeline.find((e) => e.intervention_type === 'counseling')!;
    assert.notEqual(rawCounseling.note_ciphertext, noteSecret);
    assert.equal(JSON.stringify(rawCounseling).includes(noteSecret), false);
    assert.equal(h.casesRepo.decryptInterventionNote(rawCounseling), noteSecret);

    assert.equal(JSON.stringify(rawRef).includes(reasonSecret), false);
    assert.equal(JSON.stringify(rawRef).includes(adviceSecret), false);
    assert.equal(JSON.stringify(rawRef).includes(noteSecret), false);
    assert.equal(h.casesRepo.decryptReferralPackage(rawRef).reason, reasonSecret);
    assert.equal(h.casesRepo.decryptReferralFeedback(rawRef)?.advice, adviceSecret);

    // 跨记录 ID / 跨学生 / 跨租户移植密文必须抛错拒绝解密
    assert.throws(() => h.casesRepo.decryptCaseSummary({ ...rawCase, id: 'ca1' }));
    assert.throws(() => h.casesRepo.decryptCaseSummary({ ...rawCase, student_id: 's1' }));
    assert.throws(() => h.casesRepo.decryptCloseSummary({ ...rawCase, tenant_id: 'tenant-other' }));
    assert.throws(() => h.casesRepo.decryptInterventionNote({ ...rawCounseling, id: 'ev-other' }));
    assert.throws(() => h.casesRepo.decryptReferralPackage({ ...rawRef, id: 'rf-other' }));
    assert.throws(() => h.casesRepo.decryptReferralFeedback({ ...rawRef, student_id: 's1' }));
  } finally {
    h.stop();
  }
});

// 2. caseCreate 联动 alert converted + NotificationService 通知 + caseGet 真实学生隐私日志（caseList 零误刷）
test('caseCreate converts linked alert, notifies head teacher, and caseGet logs privacy access on real student without polluting s1 on caseList', async () => {
  const h = buildHarness();
  try {
    const sig = await h.safetyService.handle(
      'signalCreate',
      { purpose: Purpose.crisis, params: {}, query: {}, body: { source: 'teacher_observation', student_id: 's1', message: '课堂情绪低落' } },
      'teacher01',
    );
    assert.equal(sig.status, 201);
    const alertId = (sig.body as any).alert_id as string;

    const unreadBefore = await h.notifications.unreadCount({ tenantId: 'tenant-demo' }, 't1');
    const created = await h.casesService.handle(
      'caseCreate',
      { purpose: Purpose.crisis, params: {}, query: {}, body: { student_id: 's1', alert_id: alertId, level: 'L2' } },
      'psy01',
    );
    assert.equal(created.status, 201);
    const caseId = (created.body as any).id as string;

    // 预警原子变为 converted 且写回 case_id
    const updatedAlert = await h.safetyRepo.findAlert({ tenantId: 'tenant-demo' }, alertId);
    assert.equal(updatedAlert?.status, 'converted');
    assert.equal(updatedAlert?.case_id, caseId);

    // 班主任收到立案通知
    const unreadAfter = await h.notifications.unreadCount({ tenantId: 'tenant-demo' }, 't1');
    assert.equal(unreadAfter, unreadBefore + 1);

    // 学生卡片关联出当前未结案 case_id
    const card = await h.safetyService.handle('studentCard', { purpose: Purpose.growth, params: { id: 's5' }, query: {} }, 'psy01');
    assert.equal(card.status, 200);
    assert.equal((card.body as any).case_id, 'ca1');

    // caseList 不刷任何单生隐私日志；caseGet(ca1) 准确记在 s5 名下，s1 日志不变
    const s1LogsBefore = await h.identityRepo.privacy({ tenantId: 'tenant-demo' }, 's1');
    const s5LogsBefore = await h.identityRepo.privacy({ tenantId: 'tenant-demo' }, 's5');

    const listRes = await h.casesService.handle('caseList', { purpose: Purpose.crisis, params: {}, query: {} }, 'psy01');
    assert.equal(listRes.status, 200);
    assert.equal((await h.identityRepo.privacy({ tenantId: 'tenant-demo' }, 's1')).length, s1LogsBefore.length);
    assert.equal((await h.identityRepo.privacy({ tenantId: 'tenant-demo' }, 's5')).length, s5LogsBefore.length);

    const getRes = await h.casesService.handle('caseGet', { purpose: Purpose.crisis, params: { id: 'ca1' }, query: {} }, 'psy01');
    assert.equal(getRes.status, 200);
    assert.equal((await h.identityRepo.privacy({ tenantId: 'tenant-demo' }, 's1')).length, s1LogsBefore.length);
    const s5LogsAfter = await h.identityRepo.privacy({ tenantId: 'tenant-demo' }, 's5');
    assert.equal(s5LogsAfter.length, s5LogsBefore.length + 1);
    assert.equal(s5LogsAfter[0].viewer, '心理老师');
    assert.equal(s5LogsAfter[0].what, '个案记录目录');
  } finally {
    h.stop();
  }
});

// 3. 乐观锁 409 CONFLICT 与状态机非法流转 409 ILLEGAL_TRANSITION / 422 校验
test('caseUpdate enforces optimistic locking (version & If-Match -> 409 CONFLICT) and CASE_TRANSITIONS state machine', async () => {
  const h = buildHarness();
  try {
    const created = await h.casesService.handle(
      'caseCreate',
      { purpose: Purpose.crisis, params: {}, query: {}, body: { student_id: 's6', level: 'L1' } },
      'psy01',
    );
    assert.equal(created.status, 201);
    const cid = (created.body as any).id as string;
    assert.equal((created.body as any).version, 1);

    // 缺少支持计划进入 following -> 422
    const noPlan = await h.casesService.handle(
      'caseUpdate',
      { purpose: Purpose.crisis, params: { id: cid }, query: {}, body: { status: 'following' } },
      'psy01',
    );
    assert.equal(noPlan.status, 422);

    // 带 version=1 正常流转至 following -> version 递增为 2
    const plan = { goal: '恢复课堂专注', owner: '周老师', frequency: '每周一次', review_at: '2026-12-20' };
    const toFollowing = await h.casesService.handle(
      'caseUpdate',
      { purpose: Purpose.crisis, params: { id: cid }, query: {}, body: { status: 'following', plan, version: 1 } },
      'psy01',
    );
    assert.equal(toFollowing.status, 200);
    assert.equal((toFollowing.body as any).version, 2);

    // 传过期旧版本 version=1（或 If-Match: "1"）必须返回 409 CONFLICT
    const staleBodyVer = await h.casesService.handle(
      'caseUpdate',
      { purpose: Purpose.crisis, params: { id: cid }, query: {}, body: { plan: { ...plan, goal: '覆盖失败' }, version: 1 } },
      'psy01',
    );
    assert.equal(staleBodyVer.status, 409);
    assert.equal((staleBodyVer.body as any).code, 'CONFLICT');

    const staleEtag = await h.casesService.handle(
      'caseUpdate',
      { purpose: Purpose.crisis, params: { id: cid }, query: {}, headers: { 'if-match': '"1"' }, body: { plan } },
      'psy01',
    );
    assert.equal(staleEtag.status, 409);
    assert.equal((staleEtag.body as any).code, 'CONFLICT');

    // 非法倒退流转 following -> pending_confirm -> 409 ILLEGAL_TRANSITION
    const illegalBack = await h.casesService.handle(
      'caseUpdate',
      { purpose: Purpose.crisis, params: { id: cid }, query: {}, body: { status: 'pending_confirm' } },
      'psy01',
    );
    assert.equal(illegalBack.status, 409);
    assert.equal((illegalBack.body as any).code, 'ILLEGAL_TRANSITION');

    // 缺少结案摘要进入 closed -> 422
    const noSummaryClose = await h.casesService.handle(
      'caseUpdate',
      { purpose: Purpose.crisis, params: { id: cid }, query: {}, body: { status: 'closed' } },
      'psy01',
    );
    assert.equal(noSummaryClose.status, 422);

    // 正常结案后再次变更 -> 409 ILLEGAL_TRANSITION
    const closed = await h.casesService.handle(
      'caseUpdate',
      { purpose: Purpose.crisis, params: { id: cid }, query: {}, body: { status: 'closed', close_summary: '已恢复平稳' } },
      'psy01',
    );
    assert.equal(closed.status, 200);
    assert.equal((closed.body as any).version, 3);

    const reopenAttempt = await h.casesService.handle(
      'caseUpdate',
      { purpose: Purpose.crisis, params: { id: cid }, query: {}, body: { status: 'following' } },
      'psy01',
    );
    assert.equal(reopenAttempt.status, 409);
    assert.equal((reopenAttempt.body as any).code, 'ILLEGAL_TRANSITION');
  } finally {
    h.stop();
  }
});

// 4. RoleProjector 白名单脱敏（班主任不可见心理教师面谈 note + hasBreakGlass 钩子）、跨班 403 与跨校心理教师 403
test('RoleProjector redacts psychologist counseling notes for head_teacher (with breakGlass hook) and blocks cross-class / cross-school 403', async () => {
  const h = buildHarness();
  try {
    const psyNote = '心理咨询师私密面谈记录：家庭沟通压力细节';
    const htNote = '班主任日常课后谈心记录：情绪缓和';

    await h.casesService.handle(
      'caseIntervention',
      { purpose: Purpose.crisis, params: { id: 'ca1' }, query: {}, body: { type: 'counseling', note: psyNote } },
      'psy01',
    );
    await h.casesService.handle(
      'caseIntervention',
      { purpose: Purpose.crisis, params: { id: 'ca1' }, query: {}, body: { type: 'talk', note: htNote } },
      'teacher01',
    );

    // 本班班主任 teacher01 可看 ca1，但看不到心理教师的面谈 note，能看到自己写的日常谈话记录
    const htView = await h.casesService.handle('caseGet', { purpose: Purpose.crisis, params: { id: 'ca1' }, query: {} }, 'teacher01');
    assert.equal(htView.status, 200);
    assert.equal(JSON.stringify(htView.body).includes(psyNote), false);
    assert.equal(JSON.stringify(htView.body).includes(htNote), true);

    // 开启预留 hasBreakGlass 钩子后可见
    h.setBreakGlass(true);
    const bgView = await h.casesService.handle('caseGet', { purpose: Purpose.crisis, params: { id: 'ca1' }, query: {} }, 'teacher01');
    assert.equal(bgView.status, 200);
    assert.equal(JSON.stringify(bgView.body).includes(psyNote), true);
    h.setBreakGlass(false);

    // 跨班班主任 teacher02（c2）访问 c1 个案列表为空，直调 caseGet / caseIntervention 返 403 FORBIDDEN
    const crossClassList = await h.casesService.handle('caseList', { purpose: Purpose.crisis, params: {}, query: {} }, 'teacher02');
    assert.equal((crossClassList.body as any).items.length, 0);
    assert.equal((await h.casesService.handle('caseGet', { purpose: Purpose.crisis, params: { id: 'ca1' }, query: {} }, 'teacher02')).status, 403);
    assert.equal(
      (await h.casesService.handle('caseIntervention', { purpose: Purpose.crisis, params: { id: 'ca1' }, query: {}, body: { type: 'talk', note: '越权' } }, 'teacher02')).status,
      403,
    );

    // R1 建议 #3：跨校心理教师 psy02（o-s2）操作 o-s1 学生或 ca1 均返 403 FORBIDDEN；o-s1 心理教师 psy01 访问 o-s4 学生也返 403
    assert.equal((await h.casesService.handle('caseGet', { purpose: Purpose.crisis, params: { id: 'ca1' }, query: {} }, 'psy02')).status, 403);
    assert.equal(
      (await h.casesService.handle('caseCreate', { purpose: Purpose.crisis, params: {}, query: {}, body: { student_id: 's-os4-1', level: 'L1' } }, 'psy01')).status,
      403,
    );
  } finally {
    h.stop();
  }
});

// 5. 协作机构隔离 403 + 姓名脱敏 姓+* + 7 天过期拦截 + 审计链与 R1 刷新令牌加固
test('institution isolation 403, student name masking (姓+*), 7-day referral expiry block, and audit actor/purpose/redaction', async () => {
  const h = buildHarness();
  try {
    assert.equal(maskName('星回'), '星*');
    assert.equal(maskName('松果'), '松*');

    const refRes = await h.casesService.handle(
      'caseRefer',
      { purpose: Purpose.crisis, params: { id: 'ca1' }, query: {}, body: { institution_id: 'in1', reason: '机密转介评估原因' } },
      'psy01',
    );
    assert.equal(refRes.status, 201);
    const refId = (refRes.body as any).id as string;
    // 心理教师本人返回未脱敏学生姓名，但绝不含 ca1 的面谈 note
    assert.equal((refRes.body as any).student.name, '星回');
    assert.equal(JSON.stringify(refRes.body).includes('愿意表达'), false);

    // 本机构 inst01 列表可见且姓名为 '星*'；其他机构 inst02（in2）列表不可见，且调 accept/feedback 返 403 FORBIDDEN
    const inst1List = await h.casesService.handle('referralList', { purpose: Purpose.crisis, params: {}, query: {} }, 'inst01');
    const hit = (inst1List.body as any).items.find((x: any) => x.id === refId);
    assert.ok(hit);
    assert.equal(hit.student.name, '星*');

    const inst2List = await h.casesService.handle('referralList', { purpose: Purpose.crisis, params: {}, query: {} }, 'inst02');
    assert.equal((inst2List.body as any).items.length, 0);
    assert.equal((await h.casesService.handle('referralAccept', { purpose: Purpose.crisis, params: { id: refId }, query: {} }, 'inst02')).status, 403);
    assert.equal(
      (await h.casesService.handle('referralFeedback', { purpose: Purpose.crisis, params: { id: refId }, query: {}, body: { visited: true, advice: '越权反馈' } }, 'inst02')).status,
      403,
    );

    // 构造一条已超过 7 天有效期的转介单，验证 inst01 调 referralAccept / referralFeedback 均被 409 CONFLICT 拦截
    const c2 = await h.casesService.handle(
      'caseCreate',
      {
        purpose: Purpose.crisis,
        params: {},
        query: {},
        body: {
          student_id: 's7',
          level: 'L2',
          plan: { goal: '情绪支持', owner: '周老师', frequency: '每周一次', review_at: '2026-12-10' },
        },
      },
      'psy01',
    );
    const c2Row = (await h.casesRepo.findCase({ tenantId: 'tenant-demo' }, (c2.body as any).id))!;
    const expiredCreated = await h.casesRepo.createReferralAndTransitionCase(
      { tenantId: 'tenant-demo' },
      {
        caseRow: c2Row,
        institutionId: 'in1',
        institutionName: '演示区妇幼保健院临床心理科',
        pkg: { reason: '过期测试原因', done_interventions: [] },
        expiresAt: new Date(Date.now() - 60_000).toISOString(),
        actorId: 't2',
        actorRole: 'psychologist',
        actorName: '周老师',
      },
    );
    assert.ok(expiredCreated);
    const expiredAccept = await h.casesService.handle(
      'referralAccept',
      { purpose: Purpose.crisis, params: { id: expiredCreated.referralRow.id }, query: {} },
      'inst01',
    );
    assert.equal(expiredAccept.status, 409);
    assert.equal((expiredAccept.body as any).code, 'CONFLICT');

    const expiredFeedback = await h.casesService.handle(
      'referralFeedback',
      { purpose: Purpose.crisis, params: { id: expiredCreated.referralRow.id }, query: {}, body: { visited: false, advice: '已过期不可反馈' } },
      'inst01',
    );
    assert.equal(expiredFeedback.status, 409);
    assert.equal((expiredFeedback.body as any).code, 'CONFLICT');

    // R1 建议 #2：RefreshTokenFamily 重放检测审计完整填充 actor_id 与 actor_role
    const rtFamily = new RefreshTokenFamily(null, h.audit, h.directory);
    const issued = await rtFamily.issue({ tenantId: 'tenant-demo' }, 'psy01', 600);
    await rtFamily.rotate({ tenantId: 'tenant-demo' }, issued.refreshToken, 600);
    await assert.rejects(() => rtFamily.rotate({ tenantId: 'tenant-demo' }, issued.refreshToken, 600));
    const replayAudit = h.audit.list(50, 'tenant-demo').find((e) => e.action === 'auth.refresh_replay_detected');
    assert.ok(replayAudit);
    assert.equal(replayAudit.actor_id, 't2');
    assert.equal(replayAudit.actor_role, 'psychologist');
    assert.equal(replayAudit.result, 'deny');

    // 审计事件全量核验：具备 actor_id/actor_role/purpose/deny，且绝不含明文原因/笔记/计划
    const allAudits = h.audit.list(100, 'tenant-demo');
    assert.ok(allAudits.some((e) => e.result === 'deny' && e.actor_id === 'i2' && e.actor_role === 'institution'));
    assert.ok(allAudits.some((e) => e.result === 'allow' && e.actor_id === 't2' && e.purpose === 'PUR-02'));
    assert.equal(JSON.stringify(allAudits).includes('机密转介评估原因'), false);
    assert.equal(JSON.stringify(allAudits).includes('过期测试原因'), false);
  } finally {
    h.stop();
  }
});

// 6. 真库 PostgreSQL 16：非属主 yunling_app 跨租户 FORCE RLS 0 行、case_interventions 追加保护、零 events 双写与 /auth/refresh 动态 activated
test(
  'PostgreSQL non-owner FORCE RLS isolates cases/interventions/referrals across tenants, enforces append-only interventions, and stops events double-write',
  { skip: !process.env.DATABASE_URL },
  async () => {
    const app = await NestFactory.create<NestFastifyApplication>(AppModule, new FastifyAdapter(), { logger: false });
    app.setGlobalPrefix(API_PREFIX);
    app.useGlobalFilters(new ProblemFilter());
    await app.listen(0, '127.0.0.1');

    const address = app.getHttpServer().address() as AddressInfo;
    const base = `http://127.0.0.1:${address.port}${API_PREFIX}`;
    const runtime = app.get(RuntimeService);
    const pool = new Pool({ connectionString: process.env.DATABASE_URL });
    const client = await pool.connect();

    const callHttp = async (method: string, path: string, opts: { token?: string; purpose?: string; body?: unknown } = {}) => {
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      if (opts.token) headers.authorization = `Bearer ${opts.token}`;
      if (opts.purpose) headers['x-purpose-code'] = opts.purpose;
      const res = await fetch(`${base}${path}`, {
        method,
        headers,
        body: method === 'GET' ? undefined : JSON.stringify(opts.body ?? {}),
      });
      return { status: res.status, body: (await res.json()) as any };
    };

    try {
      const roleInfo = await client.query(`SELECT current_user, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user`);
      assert.equal(roleInfo.rows[0].current_user, 'yunling_app');
      assert.equal(roleInfo.rows[0].rolsuper, false);
      assert.equal(roleInfo.rows[0].rolbypassrls, false);

      // R1 建议 #1：未激活 student02 调用 /auth/refresh 动态返回 activated: false
      const s2Login = await callHttp('POST', '/auth/dev-login', { body: { account: 'student02' } });
      assert.equal(s2Login.status, 200);
      const s2Refresh = await callHttp('POST', '/auth/refresh', { body: { refresh_token: s2Login.body.refresh_token } });
      assert.equal(s2Refresh.status, 200);
      assert.equal(s2Refresh.body.activated, s2Login.body.activated);

      // 真库 HTTP 全链路建案 -> 干预 -> 转介 -> 确认 -> 反馈 -> 结案，验证 app_runtime.events 零新增双写且数据库全密文
      await client.query(`SELECT set_config('app.tenant_id', 'tenant-demo', false)`);
      const eventsBefore = (await client.query(`SELECT count(*)::int AS n FROM app_runtime.events WHERE tenant_id = 'tenant-demo'`)).rows[0].n;

      const psyLogin = await callHttp('POST', '/auth/dev-login', { body: { account: 'psy01' } });
      const instLogin = await callHttp('POST', '/auth/dev-login', { body: { account: 'inst01' } });
      const psyToken = psyLogin.body.access_token as string;
      const instToken = instLogin.body.access_token as string;

      const created = await callHttp('POST', '/cases', {
        token: psyToken,
        purpose: 'PUR-02',
        body: {
          student_id: 's9',
          level: 'L2',
          plan: { goal: '真库全密文支持计划验证', owner: '周老师', frequency: '每周一次', review_at: '2026-12-25' },
        },
      });
      assert.equal(created.status, 201);
      const caseId = created.body.id as string;

      // 过渡桥 breakGlass 对新建真库 L2 个案同样生效
      const bg = await callHttp('POST', `/cases/${caseId}/break-glass`, {
        token: psyToken,
        purpose: 'PUR-02',
        body: { reason: '真库联动测试：学生紧急情况需调阅完整支持记录做研判。', minutes: 30 },
      });
      assert.equal(bg.status, 201);
      assert.equal(bg.body.case_id, caseId);

      const iv = await callHttp('POST', `/cases/${caseId}/interventions`, {
        token: psyToken,
        purpose: 'PUR-02',
        body: { type: 'counseling', note: '真库私密面谈笔记零明文落库' },
      });
      assert.equal(iv.status, 201);

      const ref = await callHttp('POST', `/cases/${caseId}/referrals`, {
        token: psyToken,
        purpose: 'PUR-02',
        body: { institution_id: 'in1', reason: '真库转介包加密测试' },
      });
      assert.equal(ref.status, 201);
      const refId = ref.body.id as string;

      assert.equal((await callHttp('POST', `/referrals/${refId}/accept`, { token: instToken, purpose: 'PUR-02' })).status, 200);
      assert.equal(
        (await callHttp('POST', `/referrals/${refId}/feedback`, { token: instToken, purpose: 'PUR-02', body: { visited: true, advice: '真库反馈加密测试' } })).status,
        200,
      );

      const eventsAfterCases = (
        await client.query(
          `SELECT count(*)::int AS n FROM app_runtime.events WHERE tenant_id = 'tenant-demo' AND route_name = ANY($1::text[])`,
          [['caseCreate', 'caseList', 'caseGet', 'caseUpdate', 'caseIntervention', 'caseRefer', 'referralList', 'referralAccept', 'referralFeedback']],
        )
      ).rows[0].n;
      assert.equal(eventsAfterCases, 0);
      // 仅 breakGlass 1 条未迁移路由写 events，9 个已迁移个案/转介接口零双写
      const eventsTotalAfter = (await client.query(`SELECT count(*)::int AS n FROM app_runtime.events WHERE tenant_id = 'tenant-demo'`)).rows[0].n;
      assert.equal(eventsTotalAfter - eventsBefore, 1);

      // 真库密文检查
      const dbCase = (await client.query(`SELECT * FROM app_runtime.cases WHERE tenant_id = 'tenant-demo' AND id = $1`, [caseId])).rows[0];
      assert.equal(JSON.stringify(dbCase).includes('真库全密文支持计划验证'), false);
      const dbRef = (await client.query(`SELECT * FROM app_runtime.case_referrals WHERE tenant_id = 'tenant-demo' AND id = $1`, [refId])).rows[0];
      assert.equal(JSON.stringify(dbRef).includes('真库转介包加密测试'), false);
      assert.equal(JSON.stringify(dbRef).includes('真库反馈加密测试'), false);

      // 追加式保护：yunling_app 执行 UPDATE/DELETE case_interventions 必须被拒绝
      await assert.rejects(() => client.query(`UPDATE app_runtime.case_interventions SET title = 'x' WHERE case_id = $1`, [caseId]));
      await assert.rejects(() => client.query(`DELETE FROM app_runtime.case_interventions WHERE case_id = $1`, [caseId]));

      // 跨租户 FORCE RLS 0 行实测
      await client.query('BEGIN');
      try {
        await client.query(`SELECT set_config('app.tenant_id', 'tenant-rls-m5-a', true)`);
        await client.query(
          `INSERT INTO app_runtime.cases
             (id, tenant_id, case_no, student_id, school_id, class_id, level, status, owner_id, owner_name, summary_ciphertext, summary_iv, summary_tag)
           VALUES ('ca-rls-1', 'tenant-rls-m5-a', 'YL-2026-8801', 's1', 'o-s1', 'c1', 'L1', 'pending_confirm', 't2', '周老师', 'c', 'i', 't')`,
        );
        await client.query(
          `INSERT INTO app_runtime.case_interventions
             (id, tenant_id, case_id, student_id, entry_type, title, actor_name, note_ciphertext, note_iv, note_tag)
           VALUES ('ev-rls-1', 'tenant-rls-m5-a', 'ca-rls-1', 's1', 'intervention', '面谈辅导', '周老师', 'c', 'i', 't')`,
        );
        await client.query(
          `INSERT INTO app_runtime.case_referrals
             (id, tenant_id, case_id, case_no, student_id, level, institution_id, institution_name, status, expires_at, package_ciphertext, package_iv, package_tag)
           VALUES ('rf-rls-1', 'tenant-rls-m5-a', 'ca-rls-1', 'YL-2026-8801', 's1', 'L1', 'in1', '机构', 'sent', now() + interval '7 days', 'c', 'i', 't')`,
        );

        await client.query(`SELECT set_config('app.tenant_id', 'tenant-rls-m5-b', true)`);
        assert.equal((await client.query(`SELECT 1 FROM app_runtime.cases WHERE tenant_id = 'tenant-rls-m5-a'`)).rowCount, 0);
        assert.equal((await client.query(`SELECT 1 FROM app_runtime.case_interventions WHERE tenant_id = 'tenant-rls-m5-a'`)).rowCount, 0);
        assert.equal((await client.query(`SELECT 1 FROM app_runtime.case_referrals WHERE tenant_id = 'tenant-rls-m5-a'`)).rowCount, 0);
        assert.equal((await client.query(`UPDATE app_runtime.cases SET status = 'dismissed' WHERE id = 'ca-rls-1'`)).rowCount, 0);
        assert.equal((await client.query(`UPDATE app_runtime.case_referrals SET status = 'accepted' WHERE id = 'rf-rls-1'`)).rowCount, 0);
      } finally {
        await client.query('ROLLBACK');
      }

      const chainCheck = await runtime.audit.verifyChain({ tenantId: 'tenant-demo' });
      assert.equal(chainCheck.valid, true);
    } finally {
      client.release();
      await pool.end();
      await app.close();
    }
  },
);
