import 'reflect-metadata';
import assert from 'node:assert/strict';
import { AddressInfo } from 'node:net';
import test from 'node:test';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { Pool } from 'pg';
import { API_PREFIX, Purpose, Role } from '@yunling/contracts';
import { AppModule } from '../app.module';
import { validateRuntimeConfig } from '../config';
import { AuditService } from './audit';
import { CryptoEnvelopeService } from './crypto-envelope';
import { DirectoryRepository } from './directory';
import { NotificationService } from './notifications';
import { PassportStampService } from './passport-stamp';
import { ProblemFilter } from './problem';
import { RefreshTokenFamily } from './refresh-token-family';
import { RuntimeService } from '../infra/runtime';
import { CheckInRepository } from '../modules/check-in/check-in.repository';
import { CheckInService } from '../modules/check-in/check-in.service';
import { IdentityDailyRepository, IdentityDailyService } from '../modules/identity-daily/identity-daily.service';
import { AssessmentRepository } from '../modules/assessment/assessment.repository';
import { AssessmentService } from '../modules/assessment/assessment.service';
import { SafetyAlertsRepository } from '../modules/safety-alerts/safety-alerts.repository';
import { SafetyAlertsService } from '../modules/safety-alerts/safety-alerts.service';

// [底座一 + P0-05] CryptoEnvelopeService：HKDF 域分离 + 强制 AAD 防跨记录/跨字段/跨租户移植 + HMAC 检索
test('[Foundation-1 & P0-05] CryptoEnvelopeService rejects cross-record, cross-subject, cross-field, and cross-domain ciphertext transplant', () => {
  const crypto = new CryptoEnvelopeService('redteam-master-key-with-sufficient-32b-entropy!');
  const env = crypto.encrypt('assessment', JSON.stringify({ raw_score: 18 }), {
    tenantId: 'tenant-a',
    table: 'app_runtime.assessment_sessions',
    recordId: 'as-victim',
    subjectId: 's3',
    field: 'report',
  });
  assert.equal(env.keyVersion, 1);

  const okPlain = crypto.decrypt('assessment', env, {
    tenantId: 'tenant-a',
    table: 'app_runtime.assessment_sessions',
    recordId: 'as-victim',
    subjectId: 's3',
    field: 'report',
  });
  assert.deepEqual(JSON.parse(okPlain), { raw_score: 18 });

  // 跨记录 ID 移植解密必须抛错
  assert.throws(() =>
    crypto.decrypt('assessment', env, {
      tenantId: 'tenant-a',
      table: 'app_runtime.assessment_sessions',
      recordId: 'as-attacker',
      subjectId: 's3',
      field: 'report',
    }),
  );
  // 跨学生 subjectId 移植解密必须抛错
  assert.throws(() =>
    crypto.decrypt('assessment', env, {
      tenantId: 'tenant-a',
      table: 'app_runtime.assessment_sessions',
      recordId: 'as-victim',
      subjectId: 's1',
      field: 'report',
    }),
  );
  // 跨字段 field 移植解密必须抛错
  assert.throws(() =>
    crypto.decrypt('assessment', env, {
      tenantId: 'tenant-a',
      table: 'app_runtime.assessment_sessions',
      recordId: 'as-victim',
      subjectId: 's3',
      field: 'answers',
    }),
  );
  // 跨模块域 domain 移植解密必须抛错
  assert.throws(() =>
    crypto.decrypt('check_in', env, {
      tenantId: 'tenant-a',
      table: 'app_runtime.assessment_sessions',
      recordId: 'as-victim',
      subjectId: 's3',
      field: 'report',
    }),
  );

  // HMAC 跨租户不同值、同租户确定性一致
  const h1 = crypto.hmacLookup('tenant-a', 'guardian_phone', '13800000000');
  const h2 = crypto.hmacLookup('tenant-a', 'guardian_phone', ' 13800000000 ');
  const hOtherTenant = crypto.hmacLookup('tenant-b', 'guardian_phone', '13800000000');
  assert.equal(h1, h2);
  assert.notEqual(h1, hOtherTenant);
});

// [P0-01] 生产/远端数据库高熵密钥校验与 dev-login 开关关闭 404
test('[P0-01] config rejects weak/missing secrets in production or remote DB, and authDevLogin returns 404 when disabled', async () => {
  assert.throws(() =>
    validateRuntimeConfig({
      NODE_ENV: 'production',
      DATABASE_URL: 'postgresql://u:p@127.0.0.1:5432/yunling',
      JWT_SECRET: 'short',
      DATA_ENCRYPTION_KEY: 'short',
    }),
  );
  assert.throws(() =>
    validateRuntimeConfig({
      NODE_ENV: 'development',
      DATABASE_URL: 'postgresql://u:p@db.prod.example.com:5432/yunling',
    }),
  );

  const service = new IdentityDailyService(new IdentityDailyRepository(null));
  const prevEnable = process.env.ENABLE_DEV_LOGIN;
  process.env.ENABLE_DEV_LOGIN = 'false';
  try {
    const res = await service.handle('authDevLogin', { params: {}, query: {}, body: { account: 'psy01' } });
    assert.equal(res.status, 404);
    assert.equal((res.body as any).code, 'NOT_FOUND');
  } finally {
    if (prevEnable === undefined) delete process.env.ENABLE_DEV_LOGIN;
    else process.env.ENABLE_DEV_LOGIN = prevEnable;
  }
});

// [P0-05 + P0-06] 测评安全回归：伪造 ent-ins2 绕过返 404、越界分值返 422、全跳过不误判 low、去重人数 <10 抑制
test('[P0-05 & P0-06] assessment blocks ent-ins2 consent bypass, rejects out-of-range answers, normalizes all-skipped, and deduplicates K-anonymity by student', async () => {
  const crypto = new CryptoEnvelopeService('assessment-redteam-key-32-bytes-long!!');
  const repo = new AssessmentRepository(null, crypto);
  const audit = new AuditService(null, crypto);
  let consentGranted = false;
  const service = new AssessmentService(repo, audit, async () => consentGranted);

  // 1. 撤回同意后正常开始 ins2 被 403 CONSENT_REQUIRED 拦截并记 deny 审计；伪造 ent-ins2-* 直接提交返 404
  const startDenied = await service.handle('assessmentStart', { purpose: 'PUR-01', params: {}, query: {}, body: { instrument_id: 'ins2' } }, 'student01');
  assert.equal(startDenied.status, 403);
  assert.equal((startDenied.body as any).code, 'CONSENT_REQUIRED');
  assert.ok(audit.list().some((e) => e.result === 'deny' && e.actor_id === 's1'));

  const entBypass = await service.handle(
    'assessmentSubmit',
    { purpose: 'PUR-01', params: { id: 'ent-ins2-bypass' }, query: {}, body: { answers: [3, 3, 3, 3, 3, 3] } },
    'student01',
  );
  assert.equal(entBypass.status, 404);

  // 2. 开启同意后校验越界分值与题数长度 -> 422
  consentGranted = true;
  const started = await service.handle('assessmentStart', { purpose: 'PUR-01', params: {}, query: {}, body: { instrument_id: 'ins1' } }, 'student01');
  assert.equal(started.status, 201);
  const sid1 = (started.body as any).id;

  const wrongLen = await service.handle('assessmentSubmit', { purpose: 'PUR-01', params: { id: sid1 }, query: {}, body: { answers: [1, 2] } }, 'student01');
  assert.equal(wrongLen.status, 422);

  const outOfBounds = await service.handle(
    'assessmentSubmit',
    { purpose: 'PUR-01', params: { id: sid1 }, query: {}, body: { answers: [999, 0, 0, 0, 0, 0, 0, 0] } },
    'student01',
  );
  assert.equal(outOfBounds.status, 422);

  // 3. 全跳过提交正向问卷 ins1 绝不误判为 suggest_talk=true
  const allSkipped = await service.handle(
    'assessmentSubmit',
    { purpose: 'PUR-01', params: { id: sid1 }, query: {}, body: { answers: [null, null, null, null, null, null, null, null] } },
    'student01',
  );
  assert.equal(allSkipped.status, 200);
  assert.equal((allSkipped.body as any).suggest_talk, false);

  // 4. 同一名学生重复提交 12 次 ins2，去重人数仍为 1 < 10，low_count 必须被抑制为 null
  for (let i = 0; i < 12; i += 1) {
    const s = await service.handle('assessmentStart', { purpose: 'PUR-01', params: {}, query: {}, body: { instrument_id: 'ins2' } }, 'student01');
    await service.handle('assessmentSubmit', { purpose: 'PUR-01', params: { id: (s.body as any).id }, query: {}, body: { answers: [3, 3, 3, 3, 3, 3] } }, 'student01');
  }
  const overviewUnder10 = await service.handle('assessmentOverview', { purpose: 'PUR-01', params: {}, query: {} }, 'psy01');
  const ins2Stat = (overviewUnder10.body as any).instruments.find((x: any) => x.instrument_id === 'ins2');
  assert.equal(ins2Stat.done_count, 1);
  assert.equal(ins2Stat.low_count, null);

  // 满 10 名不同学生提交后，done_count = 10，low_count 正常展示数值
  for (let idx = 2; idx <= 10; idx += 1) {
    const row = await repo.insertSession({ tenantId: 'tenant-demo', studentId: `s${idx}` }, `s${idx}`, 'ins2');
    await repo.submit(
      { tenantId: 'tenant-demo', studentId: `s${idx}` },
      row,
      [3, 3, 3, 3, 3, 3],
      18,
      { session_id: row.id, instrument_name: '睡眠与压力小问卷', kind: 'screening', headline: '最近有些不容易', suggest_talk: true, created_at: new Date().toISOString() },
    );
  }
  const overviewAt10 = await service.handle('assessmentOverview', { purpose: 'PUR-01', params: {}, query: {} }, 'psy01');
  const ins2Stat10 = (overviewAt10.body as any).instruments.find((x: any) => x.instrument_id === 'ins2');
  assert.equal(ins2Stat10.done_count, 10);
  assert.equal(typeof ins2Stat10.low_count, 'number');
});

// [P0-04] 家长精准绑定、未绑 409、禁止家长篡改 guardian_trend、学生激活校验 sno_last4、跨租户同意基线隔离
test('[P0-04] guardian bind matches exact student, unbound summary returns 409, guardian cannot grant guardian_trend, and consents isolate across tenants', async () => {
  const crypto = new CryptoEnvelopeService('identity-redteam-key-32-bytes-long!!');
  const repo = new IdentityDailyRepository(null, crypto);
  const audit = new AuditService(null, crypto);
  const service = new IdentityDailyService(repo, audit);

  // 1. 学生激活错传他人 sno_last4 返回 422
  const badActivate = await service.handle(
    'authActivate',
    { params: {}, query: {}, body: { school_code: 'YL2026', sno_last4: '0001' } },
    'student02',
  );
  assert.equal(badActivate.status, 422);

  // 2. 未绑定家长 parent02 调 guardianSummary 返 409 CONFLICT（绝不回退 s1）
  const unboundSummary = await service.handle('guardianSummary', { purpose: 'PUR-01', params: {}, query: {} }, 'parent02');
  assert.equal(unboundSummary.status, 409);
  assert.equal((unboundSummary.body as any).code, 'CONFLICT');

  // 3. 家长绑定手机号与学籍号错配返 422；精准匹配 0002 + 13800000001 绑定到 s2（云舟）
  const wrongPhone = await service.handle(
    'authGuardianBind',
    { params: {}, query: {}, body: { school_code: 'YL2026', sno_last4: '0002', phone: '13800000000', sms_code: '123456' } },
    'parent02',
  );
  assert.equal(wrongPhone.status, 422);

  const exactS2 = await service.handle(
    'authGuardianBind',
    { params: {}, query: {}, body: { school_code: 'YL2026', sno_last4: '0002', phone: '13800000001', sms_code: '123456' } },
    'parent02',
  );
  assert.equal(exactS2.status, 200);
  assert.equal((exactS2.body as any).children[0].id, 's2');

  // 4. 家长试图开启或撤回 guardian_trend 均返 403 FORBIDDEN
  const tamperTrend = await service.handle(
    'consentGrant',
    { params: {}, query: {}, body: { purpose: 'guardian_trend' } },
    'parent01',
  );
  assert.equal(tamperTrend.status, 403);

  // 5. tenant-demo 修改 s1 同意状态绝不污染 tenant-other 的默认同意基线
  await repo.saveConsent({ tenantId: 'tenant-demo' }, 's1', 'community', false);
  const otherConsents = await repo.consents({ tenantId: 'tenant-other' }, 's1');
  assert.equal(otherConsents.find((x) => x.purpose === 'community')?.granted, true);
});

// [P1-01 + P1-02] 班主任跨班 403、终态 409 + dismissed_30d、rr3 连续 5 次偏低触发 L1、L1 不被 30m 误升级、并发 ack 防覆盖、督办幂等
test('[P1-01 & P1-02] cross-class ABAC 403, terminal state 409, rr3 5x low trigger, L3-only timeout without overwriting teacher ack, and idempotent supervisions', async () => {
  const crypto = new CryptoEnvelopeService('safety-redteam-key-32-bytes-long!!!!');
  const directory = new DirectoryRepository(null, crypto);
  const notifications = new NotificationService(null);
  const checkInRepo = new CheckInRepository(null);
  const audit = new AuditService(null, crypto);
  const safetyRepo = new SafetyAlertsRepository(null, crypto);
  const safetyService = new SafetyAlertsService(
    safetyRepo,
    audit,
    { escalationAfterMs: 30, supervisionAfterMs: 40, intervalMs: 60_000 },
    { directory, notifications, checkInRepo },
  );
  const checkInService = new CheckInService(
    null,
    crypto,
    audit,
    async (ctx, sid) => {
      await safetyService.triggerSystemRule(ctx, sid, 'rr3', '最近 5 次心情记录都偏低');
    },
    checkInRepo,
  );

  try {
    // 1. 学生伪造 teacher_observation 信号 -> 403
    const forged = await safetyService.handle(
      'signalCreate',
      { purpose: 'PUR-02', params: {}, query: {}, body: { source: 'teacher_observation', student_id: 's1', message: '伪造' } },
      'student01',
    );
    assert.equal(forged.status, 403);

    // 2. 创建 c1 学生 s1 的预警，验证 c2 班主任 teacher02 跨班列表不可见，且 ack/escalate/dismiss/observation/studentCard/classBoard 全部 403
    const sig = await safetyService.handle(
      'signalCreate',
      { purpose: 'PUR-02', params: {}, query: {}, body: { source: 'teacher_observation', student_id: 's1', message: '本班观察' } },
      'teacher01',
    );
    assert.equal(sig.status, 201);
    const alertId = (sig.body as any).alert_id;

    const crossList = await safetyService.handle('alertList', { purpose: 'PUR-02', params: {}, query: {} }, 'teacher02');
    assert.equal((crossList.body as any).items.length, 0);
    assert.equal((await safetyService.handle('alertAck', { purpose: 'PUR-02', params: { id: alertId }, query: {} }, 'teacher02')).status, 403);
    assert.equal((await safetyService.handle('alertEscalate', { purpose: 'PUR-02', params: { id: alertId }, query: {} }, 'teacher02')).status, 403);
    assert.equal((await safetyService.handle('alertDismiss', { purpose: 'PUR-02', params: { id: alertId }, query: {}, body: { reason: '越权关闭' } }, 'teacher02')).status, 403);
    assert.equal(
      (await safetyService.handle('observationCreate', { purpose: 'PUR-01', params: {}, query: {}, body: { student_id: 's1', scene: 'break', dimensions: ['emotion'], note: '越权' } }, 'teacher02')).status,
      403,
    );
    assert.equal((await safetyService.handle('studentCard', { purpose: 'PUR-01', params: { id: alertId }, query: {} }, 'teacher02')).status, 404);
    assert.equal((await safetyService.handle('studentCard', { purpose: 'PUR-01', params: { id: 's1' }, query: {} }, 'teacher02')).status, 403);
    assert.equal((await safetyService.handle('classBoard', { purpose: 'PUR-01', params: { id: 'c1' }, query: {} }, 'teacher02')).status, 403);

    // 3. 终态工单（dismissed）不可重复流转（409），且 dismissed_30d +1
    const rulesBefore = (await safetyService.handle('riskRuleList', { params: {}, query: {} }, 'leader01')).body as any[];
    const rr6Before = rulesBefore.find((r) => r.id === 'rr6').dismissed_30d;
    assert.equal((await safetyService.handle('alertDismiss', { purpose: 'PUR-02', params: { id: alertId }, query: {}, body: { reason: '已核实正常' } }, 'teacher01')).status, 200);
    const rulesAfter = (await safetyService.handle('riskRuleList', { params: {}, query: {} }, 'leader01')).body as any[];
    assert.equal(rulesAfter.find((r) => r.id === 'rr6').dismissed_30d, rr6Before + 1);
    assert.equal((await safetyService.handle('alertEscalate', { purpose: 'PUR-02', params: { id: alertId }, query: {} }, 'teacher01')).status, 409);
    assert.equal((await safetyService.handle('alertAck', { purpose: 'PUR-02', params: { id: alertId }, query: {} }, 'teacher01')).status, 409);

    // 4. CheckInService 连续 5 次 low/hard 触发 rr3 L1 预警，第 6 次在 7 天去重窗口内不重复触发
    const actor = { account: 'student01', tenantId: 'tenant-demo', userId: 's1', studentId: 's1', roles: [Role.student], purposes: [Purpose.growth] };
    for (let i = 0; i < 5; i += 1) {
      await checkInService.create(actor, { mood: i % 2 === 0 ? 'low' : 'hard' });
    }
    let checkInAlerts = (await safetyRepo.listAlerts({ tenantId: 'tenant-demo' }, ['s1'])).filter((a) => a.source === 'check_in_rule');
    assert.equal(checkInAlerts.length, 1);
    assert.equal(checkInAlerts[0].level, 'L1');
    await checkInService.create(actor, { mood: 'low' });
    checkInAlerts = (await safetyRepo.listAlerts({ tenantId: 'tenant-demo' }, ['s1'])).filter((a) => a.source === 'check_in_rule');
    assert.equal(checkInAlerts.length, 1);

    // 5. 超时任务：已确认的 L3 绝不被倒退覆盖；L1 绝不被 30m 升级；未确认的 L3 自动升级且多次 processTimeouts 督办不重复插入
    const ackedHelp = await safetyService.handle('signalCreate', { purpose: 'PUR-02', params: {}, query: {}, body: { source: 'one_click_help' } }, 'student01');
    const ackedAlertId = (ackedHelp.body as any).alert_id;
    await safetyService.handle('alertAck', { purpose: 'PUR-02', params: { id: ackedAlertId }, query: {} }, 'teacher01');

    const unackedHelp = await safetyService.handle('signalCreate', { purpose: 'PUR-02', params: {}, query: {}, body: { source: 'one_click_help' } }, 'student02');
    const unackedAlertId = (unackedHelp.body as any).alert_id;

    await new Promise((r) => setTimeout(r, 55));
    await safetyService.processTimeouts();
    await safetyService.processTimeouts(); // 连续重跑验证督办幂等不重插

    const afterAcked = await safetyRepo.findAlert({ tenantId: 'tenant-demo' }, ackedAlertId);
    assert.equal(afterAcked?.status, 'acked');
    assert.equal(afterAcked?.acked_by, 't1');

    const afterL1 = await safetyRepo.findAlert({ tenantId: 'tenant-demo' }, checkInAlerts[0].id);
    assert.equal(afterL1?.status, 'open');
    assert.equal(afterL1?.level, 'L1');

    const afterUnacked = await safetyRepo.findAlert({ tenantId: 'tenant-demo' }, unackedAlertId);
    assert.equal(afterUnacked?.status, 'escalated');

    const supRes = await safetyService.handle('supervisionList', { purpose: Purpose.stats, params: {}, query: {} }, 'edu01');
    assert.equal(supRes.status, 200);
    const matchingSups = (await safetyRepo.listSupervisions({ tenantId: 'tenant-demo' })).filter((s) => s.alert_id === unackedAlertId);
    assert.equal(matchingSups.length, 1);
  } finally {
    safetyService.stop();
  }
});

// [P2-01] import-content.cjs 盲 SSRF 与重定向前置校验回归
test('[P2-01] import-content blocks private/loopback IPs and cross-origin redirect before issuing request', async () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const importer = require('../../scripts/import-content.cjs');
  assert.equal(importer.isPrivateIp('127.0.0.1'), true);
  assert.equal(importer.isPrivateIp('169.254.169.254'), true);
  assert.equal(importer.isPrivateIp('10.0.0.8'), true);
  assert.equal(importer.isPrivateIp('192.168.1.1'), true);
  assert.equal(importer.isPrivateIp('::1'), true);
  await assert.rejects(() => importer.assertPublicTarget(new URL('http://127.0.0.1:3000/secret')));
  await assert.rejects(() => importer.assertPublicTarget(new URL('http://169.254.169.254/latest/meta-data')));
  await assert.rejects(() => importer.fetchTextSafe(new URL('https://evil.example.com/a'), new URL('https://www.gov.cn/')));
});

// [全链路真库 HTTP 回归] P0-01 mock. 绕过 401、P0-06 caseList/caseGet 隐私日志、P1-03 并发审计哈希链无分叉、底座三 RefreshToken 重放连坐吊销、P1-04 500 异常脱敏、P1-05 health postgres
test(
  '[Real-PG HTTP End-to-End] blocks unsigned mock Bearer, isolates caseList/caseGet privacy logs, keeps concurrent audit hash-chain fork-free, revokes replayed refresh family, and sanitizes 500 errors',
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
    const dbClient = await pool.connect();

    const callHttp = async (method: string, path: string, opts: { token?: string; purpose?: string; body?: unknown } = {}) => {
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      if (opts.token) headers.authorization = `Bearer ${opts.token}`;
      if (opts.purpose) headers['x-purpose-code'] = opts.purpose;
      const res = await fetch(`${base}${path}`, {
        method,
        headers,
        body: method === 'GET' ? undefined : JSON.stringify(opts.body ?? {}),
      });
      return {
        status: res.status,
        contentType: res.headers.get('content-type') ?? '',
        body: (await res.json()) as any,
      };
    };

    try {
      // 1. P1-05：真库 health 返回 data: 'postgres'
      const health = await callHttp('GET', '/health');
      assert.equal(health.status, 200);
      assert.equal(health.body.data, 'postgres');

      // 2. P0-01：携带无签名 Bearer mock.psy01 / mock.audit01 / mock.ops01 必须全部返回 401 UNAUTHENTICATED
      for (const forged of ['mock.psy01', 'mock.audit01', 'mock.ops01', 'mock.student01']) {
        const res = await callHttp('GET', '/me', { token: forged });
        assert.equal(res.status, 401);
        assert.equal(res.body.code, 'UNAUTHENTICATED');
        assert.equal(res.body.type, 'https://errors.yunling.local/unauthenticated');
      }

      // 真实登录获取签名 JWT（校验 JwtClaims 对齐含 tid / purpose / account / roles / sub / jti）
      const psyLogin = await callHttp('POST', '/auth/dev-login', { body: { account: 'psy01' } });
      assert.equal(psyLogin.status, 200);
      const psyToken = psyLogin.body.access_token as string;
      const studentLogin = await callHttp('POST', '/auth/dev-login', { body: { account: 'student01' } });
      const studentToken = studentLogin.body.access_token as string;

      // 3. 底座三：RefreshTokenFamily 原子轮换 + 重放旧令牌立即 401 并吊销整族最新令牌
      const refresh1 = psyLogin.body.refresh_token as string;
      const rotated = await callHttp('POST', '/auth/refresh', { body: { refresh_token: refresh1 } });
      assert.equal(rotated.status, 200);
      const refresh2 = rotated.body.refresh_token as string;
      assert.notEqual(refresh2, refresh1);

      // 攻击者重放已被轮换的旧令牌 refresh1 -> 401，且连坐吊销同族合法新令牌 refresh2！
      const replayAttempt = await callHttp('POST', '/auth/refresh', { body: { refresh_token: refresh1 } });
      assert.equal(replayAttempt.status, 401);
      const victimNextRefresh = await callHttp('POST', '/auth/refresh', { body: { refresh_token: refresh2 } });
      assert.equal(victimNextRefresh.status, 401);

      // 4. P0-06：心理教师调 GET /cases 列表绝不向 s1 写被查日志；调 GET /cases/ca1 准确记在 s5 名下（绝不记给 ca1 或 s1）
      const s1PrivacyBefore = (await callHttp('GET', '/me/privacy', { token: studentToken })).body.access_logs.length;
      const caseListRes = await callHttp('GET', '/cases', { token: psyToken, purpose: 'PUR-02' });
      assert.equal(caseListRes.status, 200);
      const s1PrivacyAfterList = (await callHttp('GET', '/me/privacy', { token: studentToken })).body.access_logs.length;
      assert.equal(s1PrivacyAfterList, s1PrivacyBefore);

      const caseGetRes = await callHttp('GET', '/cases/ca1', { token: psyToken, purpose: 'PUR-02' });
      assert.equal(caseGetRes.status, 200);
      const s1PrivacyAfterCaseGet = (await callHttp('GET', '/me/privacy', { token: studentToken })).body.access_logs.length;
      assert.equal(s1PrivacyAfterCaseGet, s1PrivacyBefore);

      await dbClient.query(`SELECT set_config('app.tenant_id', 'tenant-demo', false)`);
      const s5Logs = await dbClient.query(
        `SELECT viewer_role, data_domain FROM app_runtime.privacy_access_logs WHERE tenant_id = 'tenant-demo' AND student_id = 's5' ORDER BY id DESC LIMIT 1`,
      );
      assert.equal(s5Logs.rowCount, 1);
      assert.equal(s5Logs.rows[0].viewer_role, '心理老师');
      assert.equal(s5Logs.rows[0].data_domain, '个案记录目录');

      // 5. P0-05：数据库底层核验安全信号与预警表中零明文危机留言/原因
      const helpCreated = await callHttp('POST', '/signals', {
        token: studentToken,
        purpose: 'PUR-02',
        body: { source: 'one_click_help', message: '红队机密危机原文不得明文落库', contact_preference: ['psychologist'] },
      });
      assert.equal(helpCreated.status, 201);
      const rawAlertRow = await dbClient.query(
        `SELECT * FROM app_runtime.safety_alerts WHERE tenant_id = 'tenant-demo' AND id = $1`,
        [helpCreated.body.alert_id],
      );
      assert.equal(rawAlertRow.rowCount, 1);
      assert.equal(JSON.stringify(rawAlertRow.rows[0]).includes('红队机密危机原文不得明文落库'), false);
      assert.equal(JSON.stringify(rawAlertRow.rows[0]).includes('学生主动求助'), false);

      const rawSignalRow = await dbClient.query(
        `SELECT * FROM app_runtime.safety_signals WHERE tenant_id = 'tenant-demo' AND id = $1`,
        [helpCreated.body.signal_id],
      );
      assert.equal(rawSignalRow.rowCount, 1);
      assert.equal(JSON.stringify(rawSignalRow.rows[0]).includes('红队机密危机原文不得明文落库'), false);

      // 6. P1-03：12 并发真库请求（含写操作、敏感读、403 拒绝）后，审计哈希链严格线性无分叉且字段完整
      await Promise.all([
        ...Array.from({ length: 6 }, (_, i) =>
          callHttp('POST', '/check-ins', { token: studentToken, purpose: 'PUR-01', body: { mood: 'good', note: `并发打卡-${i}` } }),
        ),
        ...Array.from({ length: 3 }, () => callHttp('GET', '/alerts', { token: psyToken, purpose: 'PUR-02' })),
        ...Array.from({ length: 3 }, () => callHttp('GET', '/alerts', { token: studentToken, purpose: 'PUR-02' })),
      ]);

      const chainCheck = await runtime.audit.verifyChain({ tenantId: 'tenant-demo' });
      assert.equal(chainCheck.valid, true, `审计哈希链在索引 ${chainCheck.brokenAtIndex} 处断裂`);
      assert.ok(chainCheck.count >= 15);

      const auditLogin = await callHttp('POST', '/auth/dev-login', { body: { account: 'audit01' } });
      const auditEventsRes = await callHttp('GET', '/audit/events?limit=50', {
        token: auditLogin.body.access_token,
        purpose: 'PUR-05',
      });
      assert.equal(auditEventsRes.status, 200);
      const items = auditEventsRes.body.items as any[];
      assert.ok(items.some((e) => e.result === 'deny' && e.actor_id === 's1' && e.actor_role === 'student'));
      assert.ok(items.some((e) => e.purpose === 'PUR-02' && e.actor_id === 't2'));
      for (let i = 0; i < items.length - 1; i += 1) {
        assert.equal(items[i].prev_hash, items[i + 1].hash);
      }

      // 7. P1-04：篡改数据库密文 tag 触发底层解密异常，HTTP 必须经 ProblemFilter 脱敏返回 500 INTERNAL，零泄露内部细节
      const started = await callHttp('POST', '/assessment-sessions', {
        token: studentToken,
        purpose: 'PUR-01',
        body: { instrument_id: 'ins1' },
      });
      const tamperSessionId = started.body.id as string;
      await callHttp('POST', `/assessment-sessions/${tamperSessionId}/submit`, {
        token: studentToken,
        purpose: 'PUR-01',
        body: { answers: [2, 2, 2, 2, 2, 2, 2, 2] },
      });
      await dbClient.query(
        `UPDATE app_runtime.assessment_sessions SET report_tag = 'AAAAAAAAAAAAAAAAAAAAAA==' WHERE tenant_id = 'tenant-demo' AND id = $1`,
        [tamperSessionId],
      );
      const prevNodeEnv = process.env.NODE_ENV;
      process.env.NODE_ENV = 'test';
      try {
        const tamperedRes = await callHttp('GET', `/assessment-sessions/${tamperSessionId}/report`, {
          token: studentToken,
          purpose: 'PUR-01',
        });
        assert.equal(tamperedRes.status, 500);
        assert.ok(tamperedRes.contentType.includes('application/problem+json'));
        assert.equal(tamperedRes.body.code, 'INTERNAL');
        assert.equal(tamperedRes.body.type, 'https://errors.yunling.local/internal');
        assert.equal(tamperedRes.body.title, 'Internal error');
        assert.equal(/authenticate|cipher|openssl|sql|assessment_sessions/i.test(JSON.stringify(tamperedRes.body)), false);
      } finally {
        if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
        else process.env.NODE_ENV = prevNodeEnv;
      }
    } finally {
      dbClient.release();
      await pool.end();
      await app.close();
    }
  },
);
