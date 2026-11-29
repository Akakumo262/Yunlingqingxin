import assert from 'node:assert/strict';
import test from 'node:test';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { Pool } from 'pg';
import { API_PREFIX, HeaderNames, Purpose, Role, Routes } from '@yunling/contracts';
import { AppModule } from '../../app.module';
import { AuditService } from '../../common/audit';
import { CryptoEnvelopeService } from '../../common/crypto-envelope';
import { DirectoryRepository } from '../../common/directory';
import { NotificationService } from '../../common/notifications';
import { ProblemFilter } from '../../common/problem';
import { RuntimeService } from '../../infra/runtime';
import { CasesReferralsRepository } from '../cases-referrals/cases-referrals.repository';
import { CasesReferralsService } from '../cases-referrals/cases-referrals.service';
import { GovOrgRegionRepository } from '../gov-org-region/gov-org-region.repository';
import { GovOrgRegionService } from '../gov-org-region/gov-org-region.service';
import { IdentityDailyRepository } from '../identity-daily/identity-daily.service';
import { PassportStampService } from '../../common/passport-stamp';
import { OPS_GOVERNANCE_CRYPTO_DOMAIN, OpsGovernanceRepository } from './ops-governance.repository';
import { OpsGovernanceService } from './ops-governance.service';

function createOfflineHarness() {
  const crypto = new CryptoEnvelopeService('unit-test-ops-governance-master-key-32b!');
  const audit = new AuditService(null, crypto);
  const directory = new DirectoryRepository(null, crypto);
  const notifications = new NotificationService(null);
  const passportStamp = new PassportStampService(null, crypto);
  const identityRepo = new IdentityDailyRepository(null, crypto, directory, passportStamp, notifications);
  const casesRepo = new CasesReferralsRepository(null, crypto);
  const govRepo = new GovOrgRegionRepository(
    null,
    crypto,
    directory,
    (tid, acc, pwd) => identityRepo.credential({ tenantId: tid }, acc, pwd),
  );
  const opsRepo = new OpsGovernanceRepository(null, crypto);

  let guardianLookupCalls = 0;
  const govService = new GovOrgRegionService(govRepo, audit, {
    directory,
    notifications,
    getGuardianChildren: (ctx, acc) => identityRepo.getGuardianChildren(ctx, acc),
    guardianUserIdsFor: async (ctx, sid) => {
      guardianLookupCalls += 1;
      return identityRepo.guardianUserIdsForStudent(ctx, sid);
    },
  });

  const opsService = new OpsGovernanceService(opsRepo, audit, {
    directory,
    notifications,
    findCaseForBreakGlass: async (ctx, caseId) => {
      const row = await casesRepo.findCase(ctx, caseId);
      if (!row) return null;
      return {
        id: row.id,
        case_no: row.case_no,
        student_id: row.student_id,
        school_id: row.school_id,
        level: row.level,
      };
    },
  });

  const casesService = new CasesReferralsService(casesRepo, audit, {
    directory,
    notifications,
    guardianUserIdsFor: (ctx, sid) => identityRepo.guardianUserIdsForStudent(ctx, sid),
    resolveApprovedInstitution: (ctx, instId) => govService.findApprovedInstitution(ctx, instId),
    hasBreakGlass: (ctx, caseId, userId) => opsService.hasActiveBreakGlass(ctx, caseId, userId),
  });

  return {
    crypto,
    audit,
    directory,
    notifications,
    casesRepo,
    casesService,
    govRepo,
    govService,
    opsRepo,
    opsService,
    getGuardianLookupCalls: () => guardianLookupCalls,
    resetGuardianLookupCalls: () => {
      guardianLookupCalls = 0;
    },
  };
}

test(
  'Stage 11 [Offline Memory]: Dual-person export approval, 4-tuple breakGlass + revocation, systemHealth RBAC, helpFaqs/feedback encryption & Stage 10 R1 3 suggestions',
  async () => {
    const h = createOfflineHarness();

    // ── 1) 双人审批导出（#108–#110）：角色门禁 + 201 + 严禁自审自批 403+deny + 双渠道乐观锁 422/409/终态 409 ──
    assert.equal(
      (await h.opsService.handle('exportCreate', { params: {}, query: {}, body: { scope: 'class_report', reason: '学生越权申请导出' } }, 'student01')).status,
      403,
    );
    assert.equal(
      (await h.opsService.handle('exportList', { params: {}, query: {} }, 'student01')).status,
      403,
    );

    const createJobRes = await h.opsService.handle(
      'exportCreate',
      { params: {}, query: {}, body: { scope: 'case_summary', reason: '离线单测：季度联席研判会议归档材料' } },
      'leader01',
    );
    assert.equal(createJobRes.status, 201);
    const createdJob = createJobRes.body as any;
    assert.equal(createdJob.status, 'pending');
    assert.ok(createdJob.watermark.includes('杨校长'));

    // 班主任仅可见本人申请（ex1），不可见杨校长新建申请；教体局/审计员可见全量
    const teacherList = (await h.opsService.handle('exportList', { params: {}, query: {} }, 'teacher01')).body as any[];
    assert.equal(teacherList.some((j) => j.id === createdJob.id), false);
    assert.equal(teacherList.some((j) => j.id === 'ex1'), true);
    const auditorList = (await h.opsService.handle('exportList', { params: {}, query: {} }, 'audit01')).body as any[];
    assert.equal(auditorList.some((j) => j.id === createdJob.id), true);

    // 自审自批（leader01 批自己发起的申请）-> 403 FORBIDDEN + deny 审计
    const selfApprove = await h.opsService.handle(
      'exportApprove',
      { params: { id: createdJob.id }, query: {}, body: { approve: true } },
      'leader01',
    );
    assert.equal(selfApprove.status, 403);
    assert.equal((selfApprove.body as any).code, 'FORBIDDEN');
    assert.ok(
      h.audit
        .list(20, 'tenant-demo')
        .some((e) => e.action === 'POST /exports/:id/approve' && e.resource_id === createdJob.id && e.result === 'deny'),
      '自审自批必须记录 deny 审计',
    );

    // 班主任越权审批 -> 403 FORBIDDEN
    assert.equal(
      (await h.opsService.handle('exportApprove', { params: { id: createdJob.id }, query: {}, body: { approve: true } }, 'teacher01')).status,
      403,
    );

    // 双渠道乐观锁：无条件先验 If-Match 语法及与 body.version 一致性 -> 422 VALIDATION_FAILED
    assert.equal(
      (
        await h.opsService.handle(
          'exportApprove',
          { params: { id: createdJob.id }, query: {}, headers: { 'if-match': '"invalid-etag"' }, body: { approve: true } },
          'edu01',
        )
      ).status,
      422,
    );
    assert.equal(
      (
        await h.opsService.handle(
          'exportApprove',
          { params: { id: createdJob.id }, query: {}, headers: { 'if-match': '"1"' }, body: { approve: true, version: 2 } },
          'edu01',
        )
      ).status,
      422,
    );

    // 过期/错误版本号 -> 409 CONFLICT
    const wrongVerApprove = await h.opsService.handle(
      'exportApprove',
      { params: { id: createdJob.id }, query: {}, headers: { 'if-match': '"5"' }, body: { approve: true } },
      'edu01',
    );
    assert.equal(wrongVerApprove.status, 409);
    assert.equal((wrongVerApprove.body as any).code, 'CONFLICT');

    // 异人审批（edu01 批 leader01 的申请，带合法 If-Match: "1"）-> 200 OK + 只追加日志
    const okApprove = await h.opsService.handle(
      'exportApprove',
      { params: { id: createdJob.id }, query: {}, headers: { 'if-match': '"1"' }, body: { approve: true, version: 1 } },
      'edu01',
    );
    assert.equal(okApprove.status, 200);
    const approvedJob = okApprove.body as any;
    assert.equal(approvedJob.status, 'approved');
    assert.equal(approvedJob.downloads_left, 3);
    assert.ok(approvedJob.expires_at);
    assert.ok(approvedJob.watermark.includes('杨校长') && approvedJob.watermark.includes('经教体局德育科批准'));
    const exportLogs = await h.opsRepo.listExportApprovalLogs({ tenantId: 'tenant-demo' }, createdJob.id);
    assert.equal(exportLogs.length, 1);
    assert.equal(exportLogs[0].prev_version, 1);
    assert.equal(exportLogs[0].new_version, 2);

    // 旧版重审（version: 1）-> 409 CONFLICT；无版本重复批准（accept.cjs 契约兼容）-> 409 CONFLICT；持最新版重审终态（version: 2）-> 409 ILLEGAL_TRANSITION
    const staleReapprove = await h.opsService.handle(
      'exportApprove',
      { params: { id: createdJob.id }, query: {}, headers: { 'if-match': '"1"' }, body: { approve: true } },
      'edu01',
    );
    assert.equal(staleReapprove.status, 409);
    assert.equal((staleReapprove.body as any).code, 'CONFLICT');

    const unversionedRepeat = await h.opsService.handle(
      'exportApprove',
      { params: { id: createdJob.id }, query: {}, body: { approve: true } },
      'edu01',
    );
    assert.equal(unversionedRepeat.status, 409);
    assert.equal((unversionedRepeat.body as any).code, 'CONFLICT');

    const terminalReapprove = await h.opsService.handle(
      'exportApprove',
      { params: { id: createdJob.id }, query: {}, headers: { 'if-match': '"2"' }, body: { approve: false, version: 2 } },
      'edu01',
    );
    assert.equal(terminalReapprove.status, 409);
    assert.equal((terminalReapprove.body as any).code, 'ILLEGAL_TRANSITION');

    // ── 2) 破窗与紧急授权（#111–#113）：跨校 403 / 不存在 404 / 四元组隔离 / 自审 403 / 异人吊销立即失效 ──
    assert.equal(
      (
        await h.opsService.handle(
          'breakGlass',
          { purpose: Purpose.crisis, params: { id: 'ca-not-exist' }, query: {}, body: { reason: '理由超过二十个字：核验不存在个案应当返回四零四错误。', minutes: 30 } },
          'psy01',
        )
      ).status,
      404,
    );

    // 二中心理老师 psy02（o-s2）对一中个案 ca1（o-s1）发起破窗 -> 403 FORBIDDEN + deny 审计
    const crossSchoolBg = await h.opsService.handle(
      'breakGlass',
      { purpose: Purpose.crisis, params: { id: 'ca1' }, query: {}, body: { reason: '跨校越权测试：外校心理教师尝试对一中个案发起紧急访问。', minutes: 30 } },
      'psy02',
    );
    assert.equal(crossSchoolBg.status, 403);
    assert.equal((crossSchoolBg.body as any).code, 'FORBIDDEN');

    // 破窗前 leader01 调 caseGet(ca1) 返 403；psy01 写私密面谈笔记
    assert.equal(
      (await h.casesService.handle('caseGet', { purpose: Purpose.crisis, params: { id: 'ca1' }, query: {} }, 'leader01')).status,
      403,
    );
    const secretNote = '离线破窗测试私密面谈笔记：仅心理老师或有效破窗持有人可见';
    assert.equal(
      (
        await h.casesService.handle(
          'caseIntervention',
          { purpose: Purpose.crisis, params: { id: 'ca1' }, query: {}, body: { type: 'counseling', note: secretNote } },
          'psy01',
        )
      ).status,
      201,
    );

    // leader01 发起破窗（201）-> leader01 可读 ca1 私密笔记，但班主任 teacher01 依然被脱敏隔离
    const bgRes = await h.opsService.handle(
      'breakGlass',
      { purpose: Purpose.crisis, params: { id: 'ca1' }, query: {}, body: { reason: '深夜收到紧急安全情况通报，需立即查阅既往支持记录协同处置。', minutes: 60 } },
      'leader01',
    );
    assert.equal(bgRes.status, 201);
    const bgGrant = bgRes.body as any;
    assert.equal(bgGrant.reviewed, false);

    const leaderCaseOk = await h.casesService.handle('caseGet', { purpose: Purpose.crisis, params: { id: 'ca1' }, query: {} }, 'leader01');
    assert.equal(leaderCaseOk.status, 200);
    assert.equal(JSON.stringify(leaderCaseOk.body).includes(secretNote), true);

    const teacherCaseRedacted = await h.casesService.handle('caseGet', { purpose: Purpose.crisis, params: { id: 'ca1' }, query: {} }, 'teacher01');
    assert.equal(teacherCaseRedacted.status, 200);
    assert.equal(JSON.stringify(teacherCaseRedacted.body).includes(secretNote), false);

    // 职责分离测试：兼具 [school_leader, auditor] 的账号不可自审自批本人发起的破窗申请
    h.directory.syncImportedRosterInMemory('tenant-demo', {
      newOrgs: [],
      upsertedStudents: [],
      upsertedUsers: [
        {
          tenant_id: 'tenant-demo',
          id: 'u-dual-role-offline',
          account: 'dual_sl_aud',
          name: '双兼职测试员',
          roles: [Role.schoolLeader, Role.auditor],
          purposes: [Purpose.crisis, Purpose.audit],
          school_id: 'o-s1',
          school_name: '云岭演示中学',
          status: 'active',
        },
      ],
      schoolId: 'o-s1',
      newlyInsertedByClass: new Map(),
    });
    const dualBg = await h.opsService.handle(
      'breakGlass',
      { purpose: Purpose.crisis, params: { id: 'ca1' }, query: {}, body: { reason: '双角色职责分离单测：本人发起紧急访问后尝试自行审计复核。', minutes: 30 } },
      'dual_sl_aud',
    );
    assert.equal(dualBg.status, 201);
    const selfReviewRes = await h.opsService.handle(
      'accessGrantReview',
      { purpose: Purpose.audit, params: { id: (dualBg.body as any).id }, query: {}, body: { decision: 'approve' } },
      'dual_sl_aud',
    );
    assert.equal(selfReviewRes.status, 403);
    assert.equal((selfReviewRes.body as any).code, 'FORBIDDEN');

    // accessGrantReview 双渠道乐观锁（422 / 409 CONFLICT）+ 异人审计吊销（revoke）后 leader01 调 caseGet 立即返 403！
    assert.equal(
      (
        await h.opsService.handle(
          'accessGrantReview',
          { purpose: Purpose.audit, params: { id: bgGrant.id }, query: {}, headers: { 'if-match': '"bad"' }, body: {} },
          'audit01',
        )
      ).status,
      422,
    );
    assert.equal(
      (
        await h.opsService.handle(
          'accessGrantReview',
          { purpose: Purpose.audit, params: { id: bgGrant.id }, query: {}, headers: { 'if-match': '"9"' }, body: { decision: 'revoke' } },
          'audit01',
        )
      ).status,
      409,
    );

    const revokeRes = await h.opsService.handle(
      'accessGrantReview',
      {
        purpose: Purpose.audit,
        params: { id: bgGrant.id },
        query: {},
        headers: { 'if-match': '"1"' },
        body: { decision: 'revoke', version: 1, note: '危机已解除，提前收回临时紧急访问权限' },
      },
      'audit01',
    );
    assert.equal(revokeRes.status, 200);
    assert.equal((revokeRes.body as any).reviewed, true);
    assert.equal((revokeRes.body as any).reviewed_by, '审计员');

    // 吊销后原持有人 leader01 再调 caseGet 立即返 403！且终态重审返 409 ILLEGAL_TRANSITION
    assert.equal(await h.opsService.hasActiveBreakGlass({ tenantId: 'tenant-demo', userId: 't3' }, 'ca1', 't3'), false);
    assert.equal(
      (await h.casesService.handle('caseGet', { purpose: Purpose.crisis, params: { id: 'ca1' }, query: {} }, 'leader01')).status,
      403,
    );
    const reReviewTerminal = await h.opsService.handle(
      'accessGrantReview',
      { purpose: Purpose.audit, params: { id: bgGrant.id }, query: {}, headers: { 'if-match': '"2"' }, body: { decision: 'approve', version: 2 } },
      'audit01',
    );
    assert.equal(reReviewTerminal.status, 409);
    assert.equal((reReviewTerminal.body as any).code, 'ILLEGAL_TRANSITION');

    // ── 3) systemHealth / helpFaqs / feedbackCreate & 阶段十 3 项建议回归 ──
    assert.equal((await h.opsService.handle('systemHealth', { params: {}, query: {} }, 'student01')).status, 403);
    assert.equal((await h.opsService.handle('systemHealth', { params: {}, query: {} }, 'teacher01')).status, 403);
    const healthOps = await h.opsService.handle('systemHealth', { params: {}, query: {} }, 'ops01');
    const healthAud = await h.opsService.handle('systemHealth', { params: {}, query: {} }, 'audit01');
    assert.equal(healthOps.status, 200);
    assert.equal(healthAud.status, 200);
    assert.equal((healthOps.body as any).summary.audit_chain_valid, true);
    assert.equal(JSON.stringify(healthOps.body).includes('unit-test-ops-governance-master-key'), false);

    const stuFaqs = (await h.opsService.handle('helpFaqs', { params: {}, query: {} }, 'student01')).body as any[];
    const parFaqs = (await h.opsService.handle('helpFaqs', { params: {}, query: {} }, 'parent01')).body as any[];
    const tchFaqs = (await h.opsService.handle('helpFaqs', { params: {}, query: {} }, 'teacher01')).body as any[];
    assert.ok(stuFaqs.length >= 8 && parFaqs.length >= 8 && tchFaqs.length >= 8);
    assert.notEqual(stuFaqs[0].q, tchFaqs[0].q);

    const fbRes = await h.opsService.handle(
      'feedbackCreate',
      { params: {}, query: {}, body: { kind: 'idea', text: '离线单测私密意见反馈：希望活动增加周末艺术工坊' } },
      'student01',
    );
    assert.equal(fbRes.status, 201);
    assert.deepEqual(fbRes.body, { ok: true });

    // 阶段十 R1 建议回归：校内公告预聚合监护人 ID Set（36 名本校学生仅查询 36 次而非 2 家长 * 36 = 72 次）且返 201
    h.resetGuardianLookupCalls();
    const schoolAnn = await h.govService.handle(
      'announcementCreate',
      { params: {}, query: {}, body: { title: '阶段十一回归校内家长公告', body: '预聚合监护人集合验证', audience: 'guardians' } },
      'leader01',
    );
    assert.equal(schoolAnn.status, 201);
    assert.equal(h.getGuardianLookupCalls(), 36, '校内家长公告应仅按本校学生数单遍预聚合监护人 ID Set，消除 O(G*S) 重复查询');
  },
);

test(
  'Stage 11 [Real PostgreSQL 16 + Fastify HTTP + Zero Mock + BreakGlass Restart/Expiry/Revoke + AAD Transplant 500 + FORCE RLS + 42501]',
  async (t) => {
    const appUrl = process.env.DATABASE_URL;
    const ownerUrl = process.env.MIGRATE_DATABASE_URL || appUrl;
    if (!appUrl || !ownerUrl) {
      t.skip('DATABASE_URL not configured');
      return;
    }

    // 校验全 118 个路由均已被 RuntimeService 独立模块全覆盖
    assert.equal(Object.keys(Routes).length, 118, '契约路由总数必须为 118');

    const appPool = new Pool({ connectionString: appUrl });
    const ownerPool = new Pool({ connectionString: ownerUrl });
    let app: NestFastifyApplication | null = null;
    let secondaryRuntime: RuntimeService | null = null;

    const suffix = Date.now().toString(36);
    const tempTenantA = `tn-m11-a-${suffix}`;
    const tempTenantB = `tn-m11-b-${suffix}`;
    const dualRoleUserId = `u-dual-m11-${suffix}`;
    const dualRoleAccount = `dual_m11_${suffix}`;
    const createdExportIds: string[] = [];
    const createdGrantIds: string[] = [];
    const createdFeedbackIds: string[] = [];
    let createdInstId: string | null = null;
    let createdAnnId: string | null = null;
    let createdM11CaseId: string | null = null;

    try {
      let initialEventsCount = 0;
      {
        const c = await ownerPool.connect();
        try {
          await c.query('BEGIN');
          await c.query(`SELECT set_config('app.tenant_id', 'tenant-demo', true)`);
          initialEventsCount = (await c.query<{ n: number }>(`SELECT count(*)::int AS n FROM app_runtime.events`)).rows[0].n;
          await c.query(
            `INSERT INTO app_runtime.directory_users
               (tenant_id, id, account, name, roles, purposes, school_id, school_name)
             VALUES ('tenant-demo', $1, $2, '双职责回归账号', ARRAY['school_leader','auditor'], ARRAY['PUR-02','PUR-05'], 'o-s1', '云岭演示中学')`,
            [dualRoleUserId, dualRoleAccount],
          );
          await c.query('COMMIT');
        } finally {
          c.release();
        }
      }

      app = await NestFactory.create<NestFastifyApplication>(AppModule, new FastifyAdapter(), { logger: false });
      app.useGlobalFilters(new ProblemFilter());
      await app.init();

      const runtime = app.get(RuntimeService);
      // 断言 RuntimeService 已彻底移除 mock 回退与内存 breakGlassGrants 过渡桥
      assert.equal('mock' in (runtime as unknown as Record<string, unknown>), false, 'RuntimeService 严禁残留 this.mock 实例');
      assert.equal(
        'breakGlassGrants' in (runtime as unknown as Record<string, unknown>),
        false,
        'RuntimeService 严禁残留内存 breakGlassGrants Map',
      );

      const api = async (
        method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
        path: string,
        opts: { token?: string; purpose?: string; headers?: Record<string, string>; body?: unknown } = {},
      ) => {
        const headers: Record<string, string> = { ...(opts.headers ?? {}) };
        if (opts.token) headers.authorization = `Bearer ${opts.token}`;
        if (opts.purpose) headers[HeaderNames.purpose] = opts.purpose;
        if (opts.body !== undefined) headers['content-type'] = 'application/json';
        const res = await app!.inject({
          method,
          url: `${API_PREFIX}${path}`,
          headers,
          payload: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
        });
        const parsed = res.payload ? JSON.parse(res.payload) : null;
        return { status: res.statusCode, body: parsed };
      };

      const login = async (account: string) => {
        const r = await api('POST', '/auth/dev-login', { body: { account } });
        assert.equal(r.status, 200, `dev-login failed for ${account}: ${JSON.stringify(r.body)}`);
        return r.body.access_token as string;
      };

      const stuToken = await login('student01');
      const parToken = await login('parent01');
      const teacherToken = await login('teacher01');
      const psyToken = await login('psy01');
      const psy2Token = await login('psy02');
      const leaderToken = await login('leader01');
      const eduToken = await login('edu01');
      const opsToken = await login('ops01');
      const auditToken = await login('audit01');
      const dualToken = await login(dualRoleAccount);

      // ── 1) 真库双人审批导出（#108–#110）：201 + 零明文 reason + 自审 403+deny + 双渠道乐观锁 422/409/终态 409 ──
      const secretExportReason = `真库机密导出理由-${suffix}：跨部门联席研判归档`;
      const exCreate = await api('POST', '/exports', {
        token: leaderToken,
        body: { scope: 'case_summary', reason: secretExportReason },
      });
      assert.equal(exCreate.status, 201);
      const exId = exCreate.body.id as string;
      createdExportIds.push(exId);

      // 核验 DB 零明文存导出原因
      {
        const c = await ownerPool.connect();
        try {
          await c.query('BEGIN');
          await c.query(`SELECT set_config('app.tenant_id', 'tenant-demo', true)`);
          const rawEx = (await c.query(`SELECT * FROM app_runtime.export_requests WHERE tenant_id = 'tenant-demo' AND id = $1`, [exId])).rows[0];
          await c.query('COMMIT');
          assert.ok(rawEx.reason_ciphertext && rawEx.reason_iv && rawEx.reason_tag);
          assert.equal(JSON.stringify(rawEx).includes(secretExportReason), false, 'export_requests 严禁存储明文 reason');
        } finally {
          c.release();
        }
      }

      const exListAud = await api('GET', '/exports', { token: auditToken });
      assert.equal(exListAud.status, 200);
      assert.ok(exListAud.body.some((j: any) => j.id === exId && j.reason === secretExportReason));

      // 自审自批 403 + deny 审计
      const selfApproveHttp = await api('POST', `/exports/${exId}/approve`, {
        token: leaderToken,
        body: { approve: true },
      });
      assert.equal(selfApproveHttp.status, 403);
      assert.equal(selfApproveHttp.body.code, 'FORBIDDEN');

      // 双渠道乐观锁：畸形 If-Match -> 422；冲突版本 -> 422；旧版 -> 409 CONFLICT
      assert.equal(
        (await api('POST', `/exports/${exId}/approve`, {
          token: eduToken,
          headers: { 'if-match': '"v0"' },
          body: { approve: true },
        })).status,
        422,
      );
      assert.equal(
        (await api('POST', `/exports/${exId}/approve`, {
          token: eduToken,
          headers: { 'if-match': '"1"' },
          body: { approve: true, version: 3 },
        })).status,
        422,
      );
      const conflictEx = await api('POST', `/exports/${exId}/approve`, {
        token: eduToken,
        headers: { 'if-match': '"8"' },
        body: { approve: true },
      });
      assert.equal(conflictEx.status, 409);
      assert.equal(conflictEx.body.code, 'CONFLICT');

      // 异人批准 200 -> 只追加日志落库 -> 终态重批返 409 ILLEGAL_TRANSITION
      const okEx = await api('POST', `/exports/${exId}/approve`, {
        token: eduToken,
        headers: { 'if-match': '"1"' },
        body: { approve: true, version: 1 },
      });
      assert.equal(okEx.status, 200);
      assert.equal(okEx.body.status, 'approved');
      assert.equal(okEx.body.downloads_left, 3);

      const terminalEx = await api('POST', `/exports/${exId}/approve`, {
        token: eduToken,
        headers: { 'if-match': '"2"' },
        body: { approve: false, version: 2 },
      });
      assert.equal(terminalEx.status, 409);
      assert.equal(terminalEx.body.code, 'ILLEGAL_TRANSITION');

      // ── 2) 真库破窗与紧急授权全链路（#111–#113）：跨重启持久化 + 过期自动失效 + 自审 403 + 异人吊销后立即返 403 ──
      const m11CaseCreate = await api('POST', '/cases', {
        token: psyToken,
        purpose: Purpose.crisis,
        body: { student_id: 's15', level: 'L2', reason: `阶段十一独立破窗验证个案-${suffix}` },
      });
      assert.equal(m11CaseCreate.status, 201);
      const targetCaseId = m11CaseCreate.body.id as string;
      createdM11CaseId = targetCaseId;

      assert.equal(
        (await api('POST', '/cases/ca-nonexistent/break-glass', {
          token: psyToken,
          purpose: Purpose.crisis,
          body: { reason: '真库验证：目标个案不存在时必须返回四零四状态码。', minutes: 30 },
        })).status,
        404,
      );
      assert.equal(
        (await api('POST', `/cases/${targetCaseId}/break-glass`, {
          token: psy2Token,
          purpose: Purpose.crisis,
          body: { reason: '真库验证：演示二中心理老师尝试跨校破窗访问一中个案。', minutes: 30 },
        })).status,
        403,
      );

      // 破窗前 leader01 调 GET /cases/:id 必返 403
      assert.equal((await api('GET', `/cases/${targetCaseId}`, { token: leaderToken, purpose: Purpose.crisis })).status, 403);

      const secretCaseNote = `真库M11面谈机密-${suffix}`;
      assert.equal(
        (await api('POST', `/cases/${targetCaseId}/interventions`, {
          token: psyToken,
          purpose: Purpose.crisis,
          body: { type: 'counseling', note: secretCaseNote },
        })).status,
        201,
      );

      const secretBgReason = `真库破窗密文事由-${suffix}：深夜紧急危机联动处置需查阅完整干预记录。`;
      const bgLeader = await api('POST', `/cases/${targetCaseId}/break-glass`, {
        token: leaderToken,
        purpose: Purpose.crisis,
        body: { reason: secretBgReason, minutes: 60 },
      });
      assert.equal(bgLeader.status, 201);
      const grantId = bgLeader.body.id as string;
      createdGrantIds.push(grantId);

      // 核验 DB access_grants 零明文存破窗理由
      {
        const c = await ownerPool.connect();
        try {
          await c.query('BEGIN');
          await c.query(`SELECT set_config('app.tenant_id', 'tenant-demo', true)`);
          const rawGrant = (await c.query(`SELECT * FROM app_runtime.access_grants WHERE tenant_id = 'tenant-demo' AND id = $1`, [grantId])).rows[0];
          await c.query('COMMIT');
          assert.ok(rawGrant.reason_ciphertext && rawGrant.reason_iv && rawGrant.reason_tag);
          assert.equal(JSON.stringify(rawGrant).includes(secretBgReason), false, 'access_grants 严禁存明文 reason');
        } finally {
          c.release();
        }
      }

      // 生效期间 leader01 可读 targetCaseId 面谈笔记，而班主任 teacher01 仍被脱敏隔离
      const leaderCaseDuringBg = await api('GET', `/cases/${targetCaseId}`, { token: leaderToken, purpose: Purpose.crisis });
      assert.equal(leaderCaseDuringBg.status, 200);
      assert.equal(JSON.stringify(leaderCaseDuringBg.body).includes(secretCaseNote), true);

      const teacherCaseDuringBg = await api('GET', `/cases/${targetCaseId}`, { token: teacherToken, purpose: Purpose.crisis });
      assert.equal(teacherCaseDuringBg.status, 200);
      assert.equal(JSON.stringify(teacherCaseDuringBg.body).includes(secretCaseNote), false);

      // 跨重启持久化验证：全新实例化第二个 RuntimeService（零内存热态），直查 PG 仍准确识别 leader01 有效破窗且隔离 teacher01
      secondaryRuntime = new RuntimeService();
      assert.equal(await secondaryRuntime.hasActiveBreakGlass({ tenantId: 'tenant-demo', userId: 't3' }, targetCaseId, 't3'), true);
      assert.equal(await secondaryRuntime.hasActiveBreakGlass({ tenantId: 'tenant-demo', userId: 't1' }, targetCaseId, 't1'), false);
      await secondaryRuntime.onModuleDestroy();
      secondaryRuntime = null;

      // 职责分离与过期自动失效验证：双角色账号发起破窗 -> 自审返 403 + deny；在 DB 将 expires_at 调至过去 -> 自动失效
      const dualBgHttp = await api('POST', `/cases/${targetCaseId}/break-glass`, {
        token: dualToken,
        purpose: Purpose.crisis,
        body: { reason: '真库双角色职责分离与到期自动失效验证记录，不少于二十字。', minutes: 30 },
      });
      assert.equal(dualBgHttp.status, 201);
      const dualGrantId = dualBgHttp.body.id as string;
      createdGrantIds.push(dualGrantId);

      const selfRevHttp = await api('POST', `/access-grants/${dualGrantId}/review`, {
        token: dualToken,
        purpose: Purpose.audit,
        body: { decision: 'approve' },
      });
      assert.equal(selfRevHttp.status, 403);
      assert.equal(selfRevHttp.body.code, 'FORBIDDEN');

      assert.equal((await api('GET', `/cases/${targetCaseId}`, { token: dualToken, purpose: Purpose.crisis })).status, 200);
      {
        const c = await ownerPool.connect();
        try {
          await c.query('BEGIN');
          await c.query(`SELECT set_config('app.tenant_id', 'tenant-demo', true)`);
          await c.query(
            `UPDATE app_runtime.access_grants SET expires_at = now() - interval '2 minutes' WHERE tenant_id = 'tenant-demo' AND id = $1`,
            [dualGrantId],
          );
          await c.query('COMMIT');
        } finally {
          c.release();
        }
      }
      assert.equal(
        (await api('GET', `/cases/${targetCaseId}`, { token: dualToken, purpose: Purpose.crisis })).status,
        403,
        '破窗授权到期后无需人工干预应立即自动失效',
      );

      // 审计员复核吊销（revoke）leader01 的有效破窗授权 + 双渠道乐观锁（422/409）
      assert.equal(
        (await api('POST', `/access-grants/${grantId}/review`, {
          token: auditToken,
          purpose: Purpose.audit,
          headers: { 'if-match': '"bad"' },
          body: {},
        })).status,
        422,
      );
      assert.equal(
        (await api('POST', `/access-grants/${grantId}/review`, {
          token: auditToken,
          purpose: Purpose.audit,
          headers: { 'if-match': '"6"' },
          body: { decision: 'revoke' },
        })).status,
        409,
      );

      const secretReviewNote = `审计复核密文备注-${suffix}`;
      const revokeHttp = await api('POST', `/access-grants/${grantId}/review`, {
        token: auditToken,
        purpose: Purpose.audit,
        headers: { 'if-match': '"1"' },
        body: { decision: 'revoke', version: 1, note: secretReviewNote },
      });
      assert.equal(revokeHttp.status, 200);
      assert.equal(revokeHttp.body.reviewed, true);
      assert.equal(revokeHttp.body.reviewed_by, '审计员');

      // 复核吊销后 leader01 再次调 GET /cases/:id 立即返 403 FORBIDDEN！且终态重审返 409 ILLEGAL_TRANSITION
      assert.equal((await api('GET', `/cases/${targetCaseId}`, { token: leaderToken, purpose: Purpose.crisis })).status, 403);
      const repeatReviewHttp = await api('POST', `/access-grants/${grantId}/review`, {
        token: auditToken,
        purpose: Purpose.audit,
        headers: { 'if-match': '"2"' },
        body: { decision: 'approve', version: 2 },
      });
      assert.equal(repeatReviewHttp.status, 409);
      assert.equal(repeatReviewHttp.body.code, 'ILLEGAL_TRANSITION');

      // ── 3) systemHealth 角色拦截 403 与零密钥泄露 ──
      assert.equal((await api('GET', '/admin/health', { token: stuToken })).status, 403);
      assert.equal((await api('GET', '/admin/health', { token: teacherToken })).status, 403);
      assert.equal((await api('GET', '/admin/health', { token: eduToken })).status, 403);

      const healthRes = await api('GET', '/admin/health', { token: opsToken });
      assert.equal(healthRes.status, 200);
      assert.equal(healthRes.body.summary.db_alive, true);
      assert.ok(healthRes.body.summary.applied_migrations >= 18, `应至少应用 18 个迁移，实际 ${healthRes.body.summary.applied_migrations}`);
      assert.equal(healthRes.body.summary.audit_chain_valid, true);
      const healthRaw = JSON.stringify(healthRes.body);
      assert.equal(/postgresql:\/\/|postgres:\/\/|yunling_app|JWT_SECRET|DATA_ENCRYPTION_KEY|DATABASE_URL/i.test(healthRaw), false, 'systemHealth 严禁泄露任何连接串或密钥标识');
      assert.equal((await api('GET', '/admin/health', { token: auditToken })).status, 200);

      // ── 4) helpFaqs 与 feedbackCreate 全密文 + 跨记录 AAD 移植 500 脱敏 ──
      const stuFaqHttp = await api('GET', '/help/faqs', { token: stuToken });
      const parFaqHttp = await api('GET', '/help/faqs', { token: parToken });
      const tchFaqHttp = await api('GET', '/help/faqs', { token: teacherToken });
      assert.equal(stuFaqHttp.status, 200);
      assert.equal(parFaqHttp.status, 200);
      assert.equal(tchFaqHttp.status, 200);
      assert.ok(stuFaqHttp.body.length >= 8 && parFaqHttp.body.length >= 8 && tchFaqHttp.body.length >= 8);
      assert.notEqual(stuFaqHttp.body[0].q, tchFaqHttp.body[0].q);

      const secretFbA = `真库反馈密文A-${suffix}：希望周末开放校园心理阅读角`;
      const secretFbB = `真库反馈密文B-${suffix}：希望成长护照支持按学期筛选`;
      const fbResA = await api('POST', '/feedback', { token: stuToken, body: { kind: 'idea', text: secretFbA } });
      const fbResB = await api('POST', '/feedback', { token: parToken, body: { kind: 'other', text: secretFbB } });
      assert.equal(fbResA.status, 201);
      assert.equal(fbResB.status, 201);

      let fbIdA = '';
      let fbIdB = '';
      {
        const c = await ownerPool.connect();
        try {
          await c.query('BEGIN');
          await c.query(`SELECT set_config('app.tenant_id', 'tenant-demo', true)`);
          const fbRows = (
            await c.query(
              `SELECT * FROM app_runtime.user_feedbacks WHERE tenant_id = 'tenant-demo' ORDER BY seq DESC LIMIT 2`,
            )
          ).rows;
          await c.query('COMMIT');
          assert.equal(fbRows.length, 2);
          fbIdB = String(fbRows[0].id);
          fbIdA = String(fbRows[1].id);
          createdFeedbackIds.push(fbIdA, fbIdB);
          const dumpedFb = JSON.stringify(fbRows);
          assert.equal(dumpedFb.includes(secretFbA), false, 'user_feedbacks 严禁含明文反馈 A');
          assert.equal(dumpedFb.includes(secretFbB), false, 'user_feedbacks 严禁含明文反馈 B');
        } finally {
          c.release();
        }
      }

      const decA = await runtime.opsGovernanceService.repo.readFeedbackDecrypted({ tenantId: 'tenant-demo' }, fbIdA);
      assert.equal(decA?.text, secretFbA);

      // 跨记录 AAD 移植测试：
      // (a) 将 fbIdA 的密文三元组移植到 fbIdB（不同 recordId & userId）-> 解密必因 AAD 不匹配抛错拒绝
      // (b) 将 ex1 的密文三元组移植到新建导出记录 exTamper -> GET /exports 经 ProblemFilter 必返脱敏 500 INTERNAL（零 SQL/OpenSSL 泄漏）
      const exTamperCreate = await api('POST', '/exports', {
        token: psyToken,
        body: { scope: 'class_report', reason: `待移植目标导出记录-${suffix}` },
      });
      assert.equal(exTamperCreate.status, 201);
      const exTamperId = exTamperCreate.body.id as string;
      createdExportIds.push(exTamperId);

      {
        const c = await ownerPool.connect();
        try {
          await c.query('BEGIN');
          await c.query(`SELECT set_config('app.tenant_id', 'tenant-demo', true)`);
          await c.query(
            `UPDATE app_runtime.user_feedbacks dst
                SET content_ciphertext = src.content_ciphertext,
                    content_iv = src.content_iv,
                    content_tag = src.content_tag
               FROM app_runtime.user_feedbacks src
              WHERE dst.tenant_id = 'tenant-demo' AND dst.id = $1
                AND src.tenant_id = 'tenant-demo' AND src.id = $2`,
            [fbIdB, fbIdA],
          );
          await c.query(
            `UPDATE app_runtime.export_requests dst
                SET reason_ciphertext = src.reason_ciphertext,
                    reason_iv = src.reason_iv,
                    reason_tag = src.reason_tag
               FROM app_runtime.export_requests src
              WHERE dst.tenant_id = 'tenant-demo' AND dst.id = $1
                AND src.tenant_id = 'tenant-demo' AND src.id = $2`,
            [exTamperId, exId],
          );
          await c.query('COMMIT');
        } finally {
          c.release();
        }
      }

      await assert.rejects(
        () => runtime.opsGovernanceService.repo.readFeedbackDecrypted({ tenantId: 'tenant-demo' }, fbIdB),
        '跨记录/跨用户移植 user_feedbacks 密文必须触发 AEAD AAD 验签失败',
      );

      const tamperedHttp = await api('GET', '/exports', { token: auditToken });
      assert.equal(tamperedHttp.status, 500, '跨记录密文移植触发 GCM 失败必须经 ProblemFilter 返回 500');
      assert.equal(tamperedHttp.body.code, 'INTERNAL');
      assert.equal(tamperedHttp.body.title, 'Internal error');
      assert.equal(/cipher|gcm|openssl|export_requests|select/i.test(JSON.stringify(tamperedHttp.body)), false, '500 响应严禁泄露加密/表名细节');

      // 立即清理被篡改的测试导出行以恢复正常列表查询
      {
        const c = await ownerPool.connect();
        try {
          await c.query('BEGIN');
          await c.query(`SELECT set_config('app.tenant_id', 'tenant-demo', true)`);
          await c.query(`DELETE FROM app_runtime.export_requests WHERE tenant_id = 'tenant-demo' AND id = $1`, [exTamperId]);
          await c.query('COMMIT');
        } finally {
          c.release();
        }
      }

      // ── 5) 阶段十 R1 3 项建议真库回归（201 状态码 + ctx.detail 第 2 参数加密落库） ──
      const instApplyRes = await api('POST', '/institutions/applications', {
        body: {
          name: `M11回归协同中心-${suffix}`,
          type: 'counseling',
          district: '红塔区',
          intro: '验证 institutionApply 201 与审计 ctx.detail 落库',
          services: ['心理评估'],
          license_no: `M11LIC-${suffix}`,
          contact_name: '周督导',
          contact_phone: '13866554433',
        },
      });
      assert.equal(instApplyRes.status, 201, 'institutionApply 必须返回 201 CREATED');
      createdInstId = instApplyRes.body.id as string;

      const annCreateRes = await api('POST', '/announcements', {
        token: leaderToken,
        body: {
          title: `M11回归校内通知-${suffix}`,
          body: '验证 announcementCreate 201、监护人预聚合与审计 ctx.detail',
          audience: 'guardians',
        },
      });
      assert.equal(annCreateRes.status, 201, 'announcementCreate 必须返回 201 CREATED');
      createdAnnId = annCreateRes.body.id as string;

      // 解密核验 gov-org-region 与 ops-governance 写入的 audit_events.detail_ciphertext 非空且零明文敏感词
      {
        const c = await ownerPool.connect();
        try {
          await c.query('BEGIN');
          await c.query(`SELECT set_config('app.tenant_id', 'tenant-demo', true)`);
          const auditRows = (
            await c.query(
              `SELECT id, actor_id, actor_account, resource_id, detail_ciphertext, detail_iv, detail_tag, key_version
                 FROM app_runtime.audit_events
                WHERE tenant_id = 'tenant-demo'
                  AND resource_id = ANY($1::text[])`,
              [[createdInstId, createdAnnId, exId, targetCaseId, grantId]],
            )
          ).rows;
          await c.query('COMMIT');
          assert.ok(auditRows.length >= 4);
          for (const ar of auditRows) {
            const plainDetail = runtime.crypto.decrypt(
              'audit',
              {
                ciphertext: ar.detail_ciphertext,
                iv: ar.detail_iv,
                tag: ar.detail_tag,
                keyVersion: Number(ar.key_version || 1),
              },
              {
                tenantId: 'tenant-demo',
                table: 'app_runtime.audit_events',
                recordId: ar.id,
                subjectId: ar.actor_id ?? ar.actor_account ?? 'anonymous',
                field: 'detail',
              },
            );
            const parsedDetail = JSON.parse(plainDetail);
            assert.ok(Object.keys(parsedDetail).length > 0, `resource_id=${ar.resource_id} 的审计 ctx.detail 必须非空落库`);
            assert.equal(plainDetail.includes(secretExportReason), false);
            assert.equal(plainDetail.includes(secretBgReason), false);
            assert.equal(plainDetail.includes(secretFbA), false);
          }
        } finally {
          c.release();
        }
      }

      // ── 6) 非属主 yunling_app 跨租户 FORCE RLS 0 行 + 追加只读表 42501 + app_runtime.events 零新增 ──
      {
        const rlsClient = await appPool.connect();
        try {
          await rlsClient.query('BEGIN');
          await rlsClient.query(`SELECT set_config('app.tenant_id', $1, true)`, [tempTenantA]);
          await rlsClient.query(
            `INSERT INTO app_runtime.export_requests
               (tenant_id, id, scope, school_id, requester_id, requester_account, requester_name, requester_role, reason_ciphertext, reason_iv, reason_tag, status, watermark)
             VALUES ($1, 'ex-rls-1', 'class_report', 'o-s1', 't1', 'teacher01', '李老师', 'head_teacher', 'c', 'i', 't', 'pending', 'w')`,
            [tempTenantA],
          );
          await rlsClient.query(
            `INSERT INTO app_runtime.export_approval_logs
               (tenant_id, id, export_id, requester_id, approver_id, approver_role, approver_name, approve, from_status, to_status, prev_version, new_version)
             VALUES ($1, 'eal-rls-1', 'ex-rls-1', 't1', 't3', 'school_leader', '杨校长', true, 'pending', 'approved', 1, 2)`,
            [tempTenantA],
          );
          await rlsClient.query(
            `INSERT INTO app_runtime.access_grants
               (tenant_id, id, case_id, case_no, student_id, school_id, grantee_user_id, grantee_account, grantee_name, grantee_role, purpose, reason_ciphertext, reason_iv, reason_tag, status, expires_at)
             VALUES ($1, 'ag-rls-1', 'ca1', 'YL-1', 's5', 'o-s1', 't2', 'psy01', '周老师', 'psychologist', 'PUR-02', 'c', 'i', 't', 'active', now() + interval '1 hour')`,
            [tempTenantA],
          );
          await rlsClient.query(
            `INSERT INTO app_runtime.access_grant_review_logs
               (tenant_id, id, grant_id, case_id, grantee_user_id, reviewer_id, reviewer_role, reviewer_name, decision, from_status, to_status, prev_version, new_version)
             VALUES ($1, 'agrl-rls-1', 'ag-rls-1', 'ca1', 't2', 'a1', 'auditor', '审计员', 'approve', 'active', 'approved', 1, 2)`,
            [tempTenantA],
          );
          await rlsClient.query(
            `INSERT INTO app_runtime.help_faqs
               (tenant_id, id, display_id, audience, group_name, question, answer, sort_order)
             VALUES ($1, 'faq-rls-1', 'faq1', 'student', '分组', 'Q', 'A', 1)`,
            [tempTenantA],
          );
          await rlsClient.query(
            `INSERT INTO app_runtime.user_feedbacks
               (tenant_id, id, user_id, user_role, kind, content_ciphertext, content_iv, content_tag)
             VALUES ($1, 'fb-rls-1', 's1', 'student', 'idea', 'c', 'i', 't')`,
            [tempTenantA],
          );

          await rlsClient.query(`SELECT set_config('app.tenant_id', $1, true)`, [tempTenantB]);
          assert.equal((await rlsClient.query(`SELECT 1 FROM app_runtime.export_requests WHERE tenant_id = $1`, [tempTenantA])).rowCount, 0);
          assert.equal((await rlsClient.query(`SELECT 1 FROM app_runtime.export_approval_logs WHERE tenant_id = $1`, [tempTenantA])).rowCount, 0);
          assert.equal((await rlsClient.query(`SELECT 1 FROM app_runtime.access_grants WHERE tenant_id = $1`, [tempTenantA])).rowCount, 0);
          assert.equal((await rlsClient.query(`SELECT 1 FROM app_runtime.access_grant_review_logs WHERE tenant_id = $1`, [tempTenantA])).rowCount, 0);
          assert.equal((await rlsClient.query(`SELECT 1 FROM app_runtime.help_faqs WHERE tenant_id = $1`, [tempTenantA])).rowCount, 0);
          assert.equal((await rlsClient.query(`SELECT 1 FROM app_runtime.user_feedbacks WHERE tenant_id = $1`, [tempTenantA])).rowCount, 0);
          await rlsClient.query('ROLLBACK');
        } finally {
          rlsClient.release();
        }
      }

      // 追加只读表对 yunling_app 强制返 42501
      for (const sql of [
        `UPDATE app_runtime.export_approval_logs SET approve = false`,
        `DELETE FROM app_runtime.export_approval_logs`,
        `UPDATE app_runtime.access_grant_review_logs SET decision = 'revoke'`,
        `DELETE FROM app_runtime.access_grant_review_logs`,
        `UPDATE app_runtime.user_feedbacks SET kind = 'bug'`,
        `DELETE FROM app_runtime.user_feedbacks`,
        `DELETE FROM app_runtime.export_requests`,
        `DELETE FROM app_runtime.access_grants`,
      ]) {
        await assert.rejects(
          () => appPool.query(sql),
          (err: any) => err?.code === '42501',
          `SQL 必须以 42501 拒绝：${sql}`,
        );
      }

      // 核验 app_runtime.events 零新增行数，且审计哈希链完整连续
      {
        const c = await ownerPool.connect();
        try {
          await c.query('BEGIN');
          await c.query(`SELECT set_config('app.tenant_id', 'tenant-demo', true)`);
          const afterEventsCount = (await c.query<{ n: number }>(`SELECT count(*)::int AS n FROM app_runtime.events`)).rows[0].n;
          await c.query('COMMIT');
          assert.equal(afterEventsCount, initialEventsCount, '全 118 路由零 mock 退役后 app_runtime.events 新增行数必须为 0');
        } finally {
          c.release();
        }
      }
      const chainRes = await runtime.audit.verifyChain({ tenantId: 'tenant-demo' });
      assert.equal(chainRes.valid, true, 'tenant-demo 审计哈希链必须完整连续无分叉');
    } finally {
      if (secondaryRuntime) {
        await secondaryRuntime.onModuleDestroy().catch(() => undefined);
      }
      if (app) {
        await app.close().catch(() => undefined);
      }
      const clean = await ownerPool.connect();
      try {
        await clean.query('BEGIN');
        await clean.query(`SELECT set_config('app.tenant_id', 'tenant-demo', true)`);
        await clean.query(`DELETE FROM app_runtime.directory_users WHERE tenant_id = 'tenant-demo' AND id = $1`, [dualRoleUserId]);
        if (createdExportIds.length > 0) {
          await clean.query(`DELETE FROM app_runtime.export_approval_logs WHERE tenant_id = 'tenant-demo' AND export_id = ANY($1::text[])`, [createdExportIds]);
          await clean.query(`DELETE FROM app_runtime.export_requests WHERE tenant_id = 'tenant-demo' AND id = ANY($1::text[])`, [createdExportIds]);
        }
        if (createdGrantIds.length > 0) {
          await clean.query(`DELETE FROM app_runtime.access_grant_review_logs WHERE tenant_id = 'tenant-demo' AND grant_id = ANY($1::text[])`, [createdGrantIds]);
          await clean.query(`DELETE FROM app_runtime.access_grants WHERE tenant_id = 'tenant-demo' AND id = ANY($1::text[])`, [createdGrantIds]);
        }
        if (createdFeedbackIds.length > 0) {
          await clean.query(`DELETE FROM app_runtime.user_feedbacks WHERE tenant_id = 'tenant-demo' AND id = ANY($1::text[])`, [createdFeedbackIds]);
        }
        if (createdInstId) {
          await clean.query(`DELETE FROM app_runtime.institutions WHERE tenant_id = 'tenant-demo' AND id = $1`, [createdInstId]);
        }
        if (createdAnnId) {
          await clean.query(`DELETE FROM app_runtime.announcements WHERE tenant_id = 'tenant-demo' AND id = $1`, [createdAnnId]);
        }
        if (createdM11CaseId) {
          await clean.query(`DELETE FROM app_runtime.case_interventions WHERE tenant_id = 'tenant-demo' AND case_id = $1`, [createdM11CaseId]);
          await clean.query(`DELETE FROM app_runtime.cases WHERE tenant_id = 'tenant-demo' AND id = $1`, [createdM11CaseId]);
        }
        await clean.query('COMMIT');
      } catch {
        await clean.query('ROLLBACK').catch(() => undefined);
      } finally {
        clean.release();
      }
      await appPool.end().catch(() => undefined);
      await ownerPool.end().catch(() => undefined);
    }
  },
);
