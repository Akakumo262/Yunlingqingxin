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

  const activeGrants: Array<{ tenantId: string; caseId: string; granteeUserId: string; expiresAtMs: number }> = [];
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
    findAlert: (ctx, alertId) => safetyService.findAlert(ctx, alertId),
    markAlertConverted: (ctx, alertId, studentId, caseId) =>
      safetyService.markAlertConverted(ctx, alertId, studentId, caseId),
    guardianUserIdsFor: (ctx, sid) => identityRepo.guardianUserIdsForStudent(ctx, sid),
    recordSensitiveAccess: (acc, sid, opts) => identityService.recordSensitive(acc, 'caseGet', sid, opts),
    hasBreakGlass: async (ctx, caseId, userId) => {
      const now = Date.now();
      return activeGrants.some(
        (g) =>
          g.tenantId === ctx.tenantId &&
          g.caseId === caseId &&
          g.granteeUserId === userId &&
          g.expiresAtMs > now,
      );
    },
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
    grantBreakGlass: (tenantId: string, caseId: string, granteeUserId: string, ttlMs = 60_000) => {
      activeGrants.push({ tenantId, caseId, granteeUserId, expiresAtMs: Date.now() + ttlMs });
    },
    clearBreakGlass: () => {
      activeGrants.length = 0;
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

    // 校领导 leader01（t3）未发起 breakGlass 时无权看 ca1（403）；发起四元组授权后 leader01 可看，但班主任 teacher01（t1）依然绝不可见心理教师面谈 note
    assert.equal((await h.casesService.handle('caseGet', { purpose: Purpose.crisis, params: { id: 'ca1' }, query: {} }, 'leader01')).status, 403);
    h.grantBreakGlass('tenant-demo', 'ca1', 't3');
    const leaderBgView = await h.casesService.handle('caseGet', { purpose: Purpose.crisis, params: { id: 'ca1' }, query: {} }, 'leader01');
    assert.equal(leaderBgView.status, 200);
    assert.equal(JSON.stringify(leaderBgView.body).includes(psyNote), true);

    const htDuringLeaderBg = await h.casesService.handle('caseGet', { purpose: Purpose.crisis, params: { id: 'ca1' }, query: {} }, 'teacher01');
    assert.equal(htDuringLeaderBg.status, 200);
    assert.equal(JSON.stringify(htDuringLeaderBg.body).includes(psyNote), false);
    h.clearBreakGlass();
    assert.equal((await h.casesService.handle('caseGet', { purpose: Purpose.crisis, params: { id: 'ca1' }, query: {} }, 'leader01')).status, 403);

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
      // breakGlass 已于阶段十一迁入独立 PG 仓储（ops-governance），全链路向 app_runtime.events 零双写
      const eventsTotalAfter = (await client.query(`SELECT count(*)::int AS n FROM app_runtime.events WHERE tenant_id = 'tenant-demo'`)).rows[0].n;
      assert.equal(eventsTotalAfter - eventsBefore, 0);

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

// 7. R1 盲审防回归（真实 RuntimeService + PostgreSQL 16 真库端到端）：
//    - Blocker-01：leader01/psy01 发起 breakGlass 期间，leader01 自己可看受控详情，teacher01 调 GET /cases/ca1 依然绝不可见心理教师面谈 note，且跨租户 grant 互不生效；
//    - Blocker-02：caseCreate 携带外校 o-s4 或同校跨生 s2 的 L3 alert_id 被拒（外校 403 + deny 审计、跨生 422），不建垃圾个案、受害学生预警仍 open 且 /me/help-requests 仍 followed=false；dismissed/converted 预警返 409；
//    - Suggestion-01/02：终态（closed/dismissed）个案调 caseIntervention 返 409 ILLEGAL_TRANSITION；畸形 If-Match 返 422 VALIDATION_FAILED。
test(
  'R1 regression on real RuntimeService + PostgreSQL: strict 4-tuple breakGlass isolation, alert_id scope/student/status guards, terminal intervention 409 & malformed If-Match 422',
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

    const callHttp = async (
      method: string,
      path: string,
      opts: { token?: string; purpose?: string; headers?: Record<string, string>; body?: unknown } = {},
    ) => {
      const headers: Record<string, string> = { 'content-type': 'application/json', ...(opts.headers ?? {}) };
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
      await client.query(`SELECT set_config('app.tenant_id', 'tenant-demo', false)`);
      // 为外校 o-s4 学生 s-os4-1 注入临时测试登录账号，以覆盖真实 HTTP 一键求助与 /me/help-requests 断言
      await client.query(
        `INSERT INTO app_runtime.directory_users
           (tenant_id, id, account, name, roles, purposes, school_id, school_name, class_id, class_name, student_id, nickname, status)
         VALUES ('tenant-demo', 'u-os4-r1', 'student_os4_r1', '乡镇生1', ARRAY['student'], ARRAY['PUR-01', 'PUR-02'], 'o-s4', '演示乡镇中学', 'c-os4-1', '八年级（1）班', 's-os4-1', '山风1', 'active')
         ON CONFLICT (tenant_id, id) DO NOTHING`,
      );

      const psyToken = (await callHttp('POST', '/auth/dev-login', { body: { account: 'psy01' } })).body.access_token as string;
      const leaderToken = (await callHttp('POST', '/auth/dev-login', { body: { account: 'leader01' } })).body.access_token as string;
      const teacherToken = (await callHttp('POST', '/auth/dev-login', { body: { account: 'teacher01' } })).body.access_token as string;
      const stu2Token = (await callHttp('POST', '/auth/dev-login', { body: { account: 'student02' } })).body.access_token as string;
      const stuOs4Token = (await callHttp('POST', '/auth/dev-login', { body: { account: 'student_os4_r1' } })).body.access_token as string;

      // ── Part A: Blocker-01 真实 RuntimeService 四元组破窗隔离 ──
      const secretCounseling = 'R1真库机密：周老师私密面谈原文绝不可因校领导破窗而泄露给班主任';
      const addIv = await callHttp('POST', '/cases/ca1/interventions', {
        token: psyToken,
        purpose: 'PUR-02',
        body: { type: 'counseling', note: secretCounseling },
      });
      assert.equal(addIv.status, 201);

      // 未发起 breakGlass 前，校领导访问 GET /cases/ca1 必返 403 FORBIDDEN
      const leaderBeforeBg = await callHttp('GET', '/cases/ca1', { token: leaderToken, purpose: 'PUR-02' });
      assert.equal(leaderBeforeBg.status, 403);
      assert.equal(leaderBeforeBg.body.code, 'FORBIDDEN');

      // 校领导 leader01 对 ca1 发起合法紧急访问
      const leaderBg = await callHttp('POST', '/cases/ca1/break-glass', {
        token: leaderToken,
        purpose: 'PUR-02',
        body: { reason: 'R1回归验证：学生紧急情况需校领导临时查看既往支持安排以便协调家长。', minutes: 30 },
      });
      assert.equal(leaderBg.status, 201);
      assert.equal(leaderBg.body.case_id, 'ca1');

      // 破窗有效期内，leader01 本人带 PUR-02 查看 ca1 正常可见受控详情（错误目的码仍返 403 PURPOSE_DENIED）
      const leaderWrongPurpose = await callHttp('GET', '/cases/ca1', { token: leaderToken, purpose: 'PUR-03' });
      assert.equal(leaderWrongPurpose.status, 403);
      assert.equal(leaderWrongPurpose.body.code, 'PURPOSE_DENIED');

      const leaderAfterBg = await callHttp('GET', '/cases/ca1', { token: leaderToken, purpose: 'PUR-02' });
      assert.equal(leaderAfterBg.status, 200);
      assert.equal(leaderAfterBg.body.id, 'ca1');
      assert.equal(JSON.stringify(leaderAfterBg.body).includes(secretCounseling), true);

      // 核心安全断言：在同一破窗有效期内，本班班主任 teacher01 调 GET /cases/ca1 或 POST /cases/ca1/interventions 绝不可见心理教师面谈 note！
      const htViewDuringBg = await callHttp('GET', '/cases/ca1', { token: teacherToken, purpose: 'PUR-02' });
      assert.equal(htViewDuringBg.status, 200);
      assert.equal(JSON.stringify(htViewDuringBg.body).includes(secretCounseling), false);
      assert.equal(JSON.stringify(htViewDuringBg.body).includes('愿意表达，主要困扰是睡眠和同伴关系'), false);

      const htPostDuringBg = await callHttp('POST', '/cases/ca1/interventions', {
        token: teacherToken,
        purpose: 'PUR-02',
        body: { type: 'talk', note: '班主任课间观察：情绪平稳' },
      });
      assert.equal(htPostDuringBg.status, 201);
      assert.equal(JSON.stringify(htPostDuringBg.body).includes('班主任课间观察：情绪平稳'), true);
      assert.equal(JSON.stringify(htPostDuringBg.body).includes(secretCounseling), false);

      // psy01 对另一新建 L2 个案发起 breakGlass 时，teacher01 仍不可见 note，且未自己破窗的 leader01 仍返 403；跨租户 grant 互不生效
      const createdL2 = await callHttp('POST', '/cases', {
        token: psyToken,
        purpose: 'PUR-02',
        body: { student_id: 's10', level: 'L2' },
      });
      assert.equal(createdL2.status, 201);
      const l2CaseId = createdL2.body.id as string;
      const secretL2Note = 'R1真库机密2：s10私密面谈记录';
      await callHttp('POST', `/cases/${l2CaseId}/interventions`, {
        token: psyToken,
        purpose: 'PUR-02',
        body: { type: 'counseling', note: secretL2Note },
      });
      assert.equal(
        (
          await callHttp('POST', `/cases/${l2CaseId}/break-glass`, {
            token: psyToken,
            purpose: 'PUR-02',
            body: { reason: 'R1回归验证：心理教师深夜复盘紧急情况发起破窗记录。', minutes: 30 },
          })
        ).status,
        201,
      );
      const htOnL2 = await callHttp('GET', `/cases/${l2CaseId}`, { token: teacherToken, purpose: 'PUR-02' });
      assert.equal(htOnL2.status, 200);
      assert.equal(JSON.stringify(htOnL2.body).includes(secretL2Note), false);
      assert.equal((await callHttp('GET', `/cases/${l2CaseId}`, { token: leaderToken, purpose: 'PUR-02' })).status, 403);

      // 跨租户 grant 互不生效验证（正向与反向：直写 PG access_grants 验证多租户物理隔离）
      assert.equal(await runtime.hasActiveBreakGlass({ tenantId: 'tenant-demo', userId: 't3' }, 'ca1', 't3'), true);
      assert.equal(await runtime.hasActiveBreakGlass({ tenantId: 'tenant-demo', userId: 't1' }, 'ca1', 't1'), false);
      assert.equal(await runtime.hasActiveBreakGlass({ tenantId: 'tenant-other-bg', userId: 't3' }, 'ca1', 't3'), false);
      const crossGrant = await runtime.opsGovernanceService.repo.createAccessGrant(
        { tenantId: 'tenant-other-bg', userId: 't3' },
        {
          caseId: l2CaseId,
          caseNo: 'YL-2026-CROSS',
          studentId: 's10',
          schoolId: 'o-s1',
          granteeUserId: 't3',
          granteeAccount: 'leader01',
          granteeName: '杨校长',
          granteeRole: Role.schoolLeader,
          purpose: 'PUR-02',
          reason: '跨租户隔离回归：异租户破窗授权绝不可在当前租户生效。',
          minutes: 10,
        },
      );
      assert.ok(crossGrant.id);
      assert.equal((await callHttp('GET', `/cases/${l2CaseId}`, { token: leaderToken, purpose: 'PUR-02' })).status, 403);

      // ── Part B: Blocker-02 跨校 / 跨生 / 终态 alert_id 立案前置拦截与 SQL 锁定 ──
      const os4Help = await callHttp('POST', '/signals', {
        token: stuOs4Token,
        purpose: 'PUR-02',
        body: { source: 'one_click_help', contact_preference: ['teacher'] },
      });
      assert.equal(os4Help.status, 201);
      const alOs4 = os4Help.body.alert_id as string;

      const s2Help = await callHttp('POST', '/signals', {
        token: stu2Token,
        purpose: 'PUR-02',
        body: { source: 'one_click_help', contact_preference: ['psychologist'] },
      });
      assert.equal(s2Help.status, 201);
      const alS2 = s2Help.body.alert_id as string;

      const casesCountBefore = (
        await client.query(`SELECT count(*)::int AS n FROM app_runtime.cases WHERE tenant_id = 'tenant-demo'`)
      ).rows[0].n as number;

      // 1) 携带外校 o-s4 学生的 L3 alert_id 立案 -> 403 FORBIDDEN + 持久化 deny 审计 + 不建案 + 预警保持 open + 受害生 followed=false
      const crossSchoolCreate = await callHttp('POST', '/cases', {
        token: psyToken,
        purpose: 'PUR-02',
        body: { student_id: 's1', alert_id: alOs4, level: 'L1' },
      });
      assert.equal(crossSchoolCreate.status, 403);
      assert.equal(crossSchoolCreate.body.code, 'FORBIDDEN');

      const denyAuditHit = await client.query(
        `SELECT 1 FROM app_runtime.audit_events
          WHERE tenant_id = 'tenant-demo' AND actor_id = 't2' AND action = 'POST /cases' AND resource_id = $1 AND result = 'deny'`,
        [alOs4],
      );
      assert.equal(denyAuditHit.rowCount, 1);

      const os4AlertRow = (
        await client.query(`SELECT status, case_id FROM app_runtime.safety_alerts WHERE tenant_id = 'tenant-demo' AND id = $1`, [alOs4])
      ).rows[0];
      assert.equal(os4AlertRow.status, 'open');
      assert.equal(os4AlertRow.case_id, null);

      const os4HelpProgress = await callHttp('GET', '/me/help-requests', { token: stuOs4Token, purpose: 'PUR-02' });
      assert.equal(os4HelpProgress.status, 200);
      const os4ReqItem = (os4HelpProgress.body as any[]).find((x) => x.id === alOs4);
      assert.ok(os4ReqItem);
      assert.equal(os4ReqItem.steps[1].done, false);
      assert.equal(os4ReqItem.steps[2].done, false);
      assert.equal(String(os4ReqItem.status_text).includes('聊过了'), false);

      // 2) 携带同校不同学生 s2 的 L3 alert_id 为 s1 立案 -> 422 VALIDATION_FAILED + 不建案 + 预警保持 open + 受害生 followed=false
      const crossStudentCreate = await callHttp('POST', '/cases', {
        token: psyToken,
        purpose: 'PUR-02',
        body: { student_id: 's1', alert_id: alS2, level: 'L1' },
      });
      assert.equal(crossStudentCreate.status, 422);
      assert.equal(crossStudentCreate.body.code, 'VALIDATION_FAILED');

      const s2AlertRow = (
        await client.query(`SELECT status, case_id FROM app_runtime.safety_alerts WHERE tenant_id = 'tenant-demo' AND id = $1`, [alS2])
      ).rows[0];
      assert.equal(s2AlertRow.status, 'open');
      assert.equal(s2AlertRow.case_id, null);

      const s2HelpProgress = await callHttp('GET', '/me/help-requests', { token: stu2Token, purpose: 'PUR-02' });
      assert.equal(s2HelpProgress.status, 200);
      const s2ReqItem = (s2HelpProgress.body as any[]).find((x) => x.id === alS2);
      assert.ok(s2ReqItem);
      assert.equal(s2ReqItem.steps[1].done, false);
      assert.equal(s2ReqItem.steps[2].done, false);
      assert.equal(String(s2ReqItem.status_text).includes('聊过了'), false);

      // 3) 携带不存在的 alert_id -> 404 NOT_FOUND
      const missingAlertCreate = await callHttp('POST', '/cases', {
        token: psyToken,
        purpose: 'PUR-02',
        body: { student_id: 's1', alert_id: 'al-not-found-999', level: 'L1' },
      });
      assert.equal(missingAlertCreate.status, 404);
      assert.equal(missingAlertCreate.body.code, 'NOT_FOUND');

      // 确认以上全部拒绝路径均未在 app_runtime.cases 产生任何垃圾个案
      const casesAfterRejects = (
        await client.query(`SELECT count(*)::int AS n FROM app_runtime.cases WHERE tenant_id = 'tenant-demo'`)
      ).rows[0].n as number;
      assert.equal(casesAfterRejects, casesCountBefore);

      // 4) 携带已 dismissed 或已 converted 的同生预警 -> 409 ILLEGAL_TRANSITION（不重复建案）
      const sigDismiss = await callHttp('POST', '/signals', {
        token: teacherToken,
        purpose: 'PUR-02',
        body: { student_id: 's11', source: 'teacher_observation', message: '课堂走神观察1' },
      });
      const alDismissed = sigDismiss.body.alert_id as string;
      assert.equal(
        (await callHttp('POST', `/alerts/${alDismissed}/dismiss`, { token: teacherToken, purpose: 'PUR-02', body: { reason: '已当面了解无需关注' } }))
          .status,
        200,
      );
      const fromDismissed = await callHttp('POST', '/cases', {
        token: psyToken,
        purpose: 'PUR-02',
        body: { student_id: 's11', alert_id: alDismissed, level: 'L1' },
      });
      assert.equal(fromDismissed.status, 409);
      assert.equal(fromDismissed.body.code, 'ILLEGAL_TRANSITION');

      const sigConvert = await callHttp('POST', '/signals', {
        token: teacherToken,
        purpose: 'PUR-02',
        body: { student_id: 's11', source: 'teacher_observation', message: '课堂走神观察2' },
      });
      const alConvert = sigConvert.body.alert_id as string;
      const validConvertedCase = await callHttp('POST', '/cases', {
        token: psyToken,
        purpose: 'PUR-02',
        body: { student_id: 's11', alert_id: alConvert, level: 'L1' },
      });
      assert.equal(validConvertedCase.status, 201);
      const s11CaseId = validConvertedCase.body.id as string;

      const duplicateConvert = await callHttp('POST', '/cases', {
        token: psyToken,
        purpose: 'PUR-02',
        body: { student_id: 's11', alert_id: alConvert, level: 'L1' },
      });
      assert.equal(duplicateConvert.status, 409);
      assert.equal(duplicateConvert.body.code, 'ILLEGAL_TRANSITION');

      const casesAfterOneValid = (
        await client.query(`SELECT count(*)::int AS n FROM app_runtime.cases WHERE tenant_id = 'tenant-demo'`)
      ).rows[0].n as number;
      assert.equal(casesAfterOneValid, casesCountBefore + 1);

      // 底层 SQL 双重锁验证：即便直调 SafetyAlertsRepository.convertAlertForCase 传错 student_id 也绝不改写
      const directRepo = new SafetyAlertsRepository(pool, runtime.crypto);
      const mismatchSql = await directRepo.convertAlertForCase({ tenantId: 'tenant-demo' }, alS2, 's1', 'ca1');
      assert.equal(mismatchSql, null);
      const s2StillOpen = (
        await client.query(`SELECT status, case_id FROM app_runtime.safety_alerts WHERE tenant_id = 'tenant-demo' AND id = $1`, [alS2])
      ).rows[0];
      assert.equal(s2StillOpen.status, 'open');
      assert.equal(s2StillOpen.case_id, null);

      // ── Part C: Suggestion-01（终态个案禁追加干预 409）& Suggestion-02（畸形 If-Match 返 422） ──
      for (const badHeader of ['"abc"', '"0"', '"-2"', '""', '*']) {
        const badRes = await callHttp('PATCH', `/cases/${s11CaseId}`, {
          token: psyToken,
          purpose: 'PUR-02',
          headers: { 'if-match': badHeader },
          body: { status: 'dismissed' },
        });
        assert.equal(badRes.status, 422, `Expected 422 for If-Match=${badHeader}, got ${badRes.status}`);
        assert.equal(badRes.body.code, 'VALIDATION_FAILED');
      }
      const mismatchBoth = await callHttp('PATCH', `/cases/${s11CaseId}`, {
        token: psyToken,
        purpose: 'PUR-02',
        headers: { 'if-match': '"1"' },
        body: { version: 2, status: 'dismissed' },
      });
      assert.equal(mismatchBoth.status, 422);
      assert.equal(mismatchBoth.body.code, 'VALIDATION_FAILED');

      // 合法 If-Match: "1" 将 s11CaseId 置为终态 dismissed -> 此后调 caseIntervention 必返 409 ILLEGAL_TRANSITION
      const dismissS11 = await callHttp('PATCH', `/cases/${s11CaseId}`, {
        token: psyToken,
        purpose: 'PUR-02',
        headers: { 'if-match': '"1"' },
        body: { status: 'dismissed' },
      });
      assert.equal(dismissS11.status, 200);
      assert.equal(dismissS11.body.status, 'dismissed');

      const ivOnDismissed = await callHttp('POST', `/cases/${s11CaseId}/interventions`, {
        token: psyToken,
        purpose: 'PUR-02',
        body: { type: 'talk', note: '已关闭个案不可追加干预' },
      });
      assert.equal(ivOnDismissed.status, 409);
      assert.equal(ivOnDismissed.body.code, 'ILLEGAL_TRANSITION');

      // 将 l2CaseId 正常结案 closed -> 此后调 caseIntervention 同样必返 409 ILLEGAL_TRANSITION
      await callHttp('PATCH', `/cases/${l2CaseId}`, {
        token: psyToken,
        purpose: 'PUR-02',
        body: {
          status: 'following',
          plan: { goal: '恢复规律作息', owner: '周老师', frequency: '每周一次', review_at: '2026-12-20' },
        },
      });
      const closeL2 = await callHttp('PATCH', `/cases/${l2CaseId}`, {
        token: psyToken,
        purpose: 'PUR-02',
        body: { status: 'closed', close_summary: 'R1回归验证结案摘要' },
      });
      assert.equal(closeL2.status, 200);
      assert.equal(closeL2.body.status, 'closed');

      const ivOnClosed = await callHttp('POST', `/cases/${l2CaseId}/interventions`, {
        token: psyToken,
        purpose: 'PUR-02',
        body: { type: 'counseling', note: '已结案个案不可追加干预' },
      });
      assert.equal(ivOnClosed.status, 409);
      assert.equal(ivOnClosed.body.code, 'ILLEGAL_TRANSITION');
    } finally {
      await client
        .query(`DELETE FROM app_runtime.directory_users WHERE tenant_id = 'tenant-demo' AND id = 'u-os4-r1'`)
        .catch(() => undefined);
      await client.query(`SELECT set_config('app.tenant_id', 'tenant-other-bg', false)`).catch(() => undefined);
      await client
        .query(`DELETE FROM app_runtime.access_grants WHERE tenant_id = 'tenant-other-bg'`)
        .catch(() => undefined);
      client.release();
      await pool.end();
      await app.close();
    }
  },
);
