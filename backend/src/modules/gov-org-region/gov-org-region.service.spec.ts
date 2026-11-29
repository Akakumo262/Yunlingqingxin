import 'reflect-metadata';
import assert from 'node:assert/strict';
import { AddressInfo } from 'node:net';
import test from 'node:test';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { Pool } from 'pg';
import { API_PREFIX, Purpose, Role } from '@yunling/contracts';
import { fixtures } from '@yunling/contracts/dist/mock';
import { AppModule } from '../../app.module';
import { AuditService } from '../../common/audit';
import { CryptoEnvelopeService } from '../../common/crypto-envelope';
import { DirectoryRepository } from '../../common/directory';
import { NotificationService } from '../../common/notifications';
import { PassportStampService } from '../../common/passport-stamp';
import { ProblemFilter } from '../../common/problem';
import { CasesReferralsRepository } from '../cases-referrals/cases-referrals.repository';
import { CasesReferralsService } from '../cases-referrals/cases-referrals.service';
import { CollabFollowupRepository } from '../collab-followup/collab-followup.repository';
import { CollabFollowupService } from '../collab-followup/collab-followup.service';
import { ContentCareerRepository } from '../content-career/content-career.repository';
import { ContentCareerService } from '../content-career/content-career.service';
import { IdentityDailyRepository, IdentityDailyService } from '../identity-daily/identity-daily.service';
import { GovOrgRegionRepository } from './gov-org-region.repository';
import { GovOrgRegionService } from './gov-org-region.service';

const MASTER_KEY = 'gov-org-region-unit-key-32b-ok!!';

function buildOfflineHarness() {
  const crypto = new CryptoEnvelopeService(MASTER_KEY);
  const directory = new DirectoryRepository(null, crypto);
  const notifications = new NotificationService(null);
  const passportStamp = new PassportStampService(null, crypto);
  const audit = new AuditService(null, crypto);

  const identityRepo = new IdentityDailyRepository(null, crypto, directory, passportStamp, notifications);
  const contentRepo = new ContentCareerRepository(null);
  const casesRepo = new CasesReferralsRepository(null, crypto);
  const collabRepo = new CollabFollowupRepository(null, crypto);
  const repo = new GovOrgRegionRepository(
    null,
    crypto,
    directory,
    (tid, acc, pwd) => identityRepo.credential({ tenantId: tid }, acc, pwd),
  );

  const contentService = new ContentCareerService(contentRepo, audit, {
    directory,
    passportStamp,
  });

  const service = new GovOrgRegionService(repo, audit, {
    directory,
    notifications,
    getGuardianChildren: (ctx, acc) => identityRepo.getGuardianChildren(ctx, acc),
    guardianUserIdsFor: (ctx, sid) => identityRepo.guardianUserIdsForStudent(ctx, sid),
  });

  const casesService = new CasesReferralsService(casesRepo, audit, {
    directory,
    notifications,
    guardianUserIdsFor: (ctx, sid) => identityRepo.guardianUserIdsForStudent(ctx, sid),
    resolveApprovedInstitution: (ctx, instId) => service.findApprovedInstitution(ctx, instId),
  });

  const collabService = new CollabFollowupService(collabRepo, audit, {
    directory,
    notifications,
    getGuardianChildren: (ctx, acc) => identityRepo.getGuardianChildren(ctx, acc),
    guardianUserIdsFor: (ctx, sid) => identityRepo.guardianUserIdsForStudent(ctx, sid),
    resolveContentForClassPush: (ctx, cid) => contentService.resolveContentForClassPush(ctx, cid),
    getPublishedClassPushCard: (ctx, cid, viewer) => contentService.getPublishedClassPushCard(ctx, cid, viewer),
    countCompletedByUsers: (ctx, cid, uids) => contentService.countCompletedByUsers(ctx, cid, uids),
  });

  const identityService = new IdentityDailyService(identityRepo, audit, {
    listClassPushesForHome: (ctx, user) => collabService.listClassPushesForHome(ctx, user),
  });

  return {
    crypto,
    directory,
    notifications,
    audit,
    identityRepo,
    identityService,
    contentService,
    casesService,
    collabRepo,
    collabService,
    repo,
    service,
  };
}

test('Stage 10 [Institutions #51-#54 + CasesReferrals]: apply -> review queue RBAC -> dual-channel optimistic lock 422/409/terminal 409 -> referral approval gate', async () => {
  const h = buildOfflineHarness();

  // 1) institutionList 仅返回已核准（approved）机构，绝不暴露 license_no / contact_name / contact_phone
  const initialListRes = await h.service.handle('institutionList', { params: {}, query: {} }, 'student01');
  assert.equal(initialListRes.status, 200);
  const initialList = initialListRes.body as any[];
  assert.ok(initialList.length >= 7);
  assert.ok(initialList.every((i) => i.status === 'approved' && i.license_no === undefined && i.contact_name === undefined));
  assert.equal(initialList.some((i) => i.id === 'in5' || i.id === 'in9'), false, '待审机构不得出现在公开目录');

  // 2) institutionApply（免登录公开入驻申请）：字段校验 + 落库 applied + 剥离手机号 + 通知运营与团委
  const badApply = await h.service.handle(
    'institutionApply',
    {
      params: {},
      query: {},
      body: {
        name: 'A',
        type: 'counseling',
        district: '红塔区',
        intro: '过短机构名与非法手机号',
        services: [],
        license_no: 'YS01',
        contact_name: '陈',
        contact_phone: '12345',
      },
    },
    undefined,
  );
  assert.equal(badApply.status, 422);

  const applyRes = await h.service.handle(
    'institutionApply',
    {
      params: {},
      query: {},
      body: {
        name: '红塔青少年心理协同中心',
        type: 'counseling',
        district: '红塔区',
        intro: '提供专业心理评估与家庭支持转介服务',
        services: ['心理评估', '转介接收'],
        license_no: 'YN-LIC-202688',
        contact_name: '张督导',
        contact_phone: '13912345678',
      },
    },
    undefined,
  );
  assert.equal(applyRes.status, 201);
  const applied = applyRes.body as any;
  assert.equal(applied.status, 'applied');
  assert.equal(applied.license_no, 'YN-LIC-202688');
  assert.equal(applied.contact_name, '张督导');
  assert.equal(applied.contact_phone, undefined, '响应绝不可回显联系人手机号');
  assert.equal(JSON.stringify(applied).includes('13912345678'), false);

  // 未审核前不进公开目录，且心理老师不可向其发起转介
  const afterApplyPublic = (await h.service.handle('institutionList', { params: {}, query: {} }, 'student01')).body as any[];
  assert.equal(afterApplyPublic.some((i) => i.id === applied.id), false);

  const caseCreated = await h.casesService.handle(
    'caseCreate',
    { purpose: Purpose.crisis, params: {}, query: {}, body: { student_id: 's6', level: 'L2', reason: '单测：核验转介机构门禁' } },
    'psy01',
  );
  assert.equal(caseCreated.status, 201);
  const caseId = (caseCreated.body as any).id;
  await h.casesService.handle(
    'caseUpdate',
    {
      purpose: Purpose.crisis,
      params: { id: caseId },
      query: {},
      body: {
        status: 'following',
        guardian_informed: true,
        plan: { goal: '睡眠支持', owner: '周老师', frequency: '每周一次', review_at: '2026-12-15' },
      },
    },
    'psy01',
  );

  const referUnapproved = await h.casesService.handle(
    'caseRefer',
    { purpose: Purpose.crisis, params: { id: caseId }, query: {}, body: { institution_id: applied.id, reason: '尝试转介未审核机构' } },
    'psy01',
  );
  assert.equal(referUnapproved.status, 404, '未审核机构严禁转介');

  // 3) institutionApplications 角色门禁：非 operator/committee 返 403 + deny 审计
  for (const unauth of ['student01', 'teacher01', 'psy01', 'leader01', 'edu01']) {
    const res = await h.service.handle('institutionApplications', { params: {}, query: {} }, unauth);
    assert.equal(res.status, 403, `${unauth} 访问入驻审核队列必须 403`);
  }
  const denyQueue = h.audit.list().filter((e) => e.action === 'GET /institutions/applications' && e.result === 'deny');
  assert.equal(denyQueue.length, 5);

  const appsOps = await h.service.handle('institutionApplications', { params: {}, query: {} }, 'ops01');
  assert.equal(appsOps.status, 200);
  const foundInQueue = (appsOps.body as any[]).find((i) => i.id === applied.id);
  assert.ok(foundInQueue);
  assert.equal(foundInQueue.license_no, 'YN-LIC-202688');
  assert.equal(foundInQueue.contact_phone, undefined);

  // 4) institutionReview：角色校验 + 无条件先验 If-Match (422) + 旧版本冲突 (409 CONFLICT) + 终态重审 (409 ILLEGAL_TRANSITION)
  const unauthReview = await h.service.handle(
    'institutionReview',
    { params: { id: applied.id }, query: {}, body: { approve: true } },
    'edu01',
  );
  assert.equal(unauthReview.status, 403);

  const badIfMatch = await h.service.handle(
    'institutionReview',
    { params: { id: applied.id }, query: {}, headers: { 'if-match': '"invalid-ver"' }, body: { approve: true } },
    'ops01',
  );
  assert.equal(badIfMatch.status, 422);

  const mismatchVer = await h.service.handle(
    'institutionReview',
    { params: { id: applied.id }, query: {}, headers: { 'if-match': '"2"' }, body: { approve: true, version: 1 } },
    'ops01',
  );
  assert.equal(mismatchVer.status, 422);

  const staleVerBefore = await h.service.handle(
    'institutionReview',
    { params: { id: applied.id }, query: {}, headers: { 'if-match': '"9"' }, body: { approve: true } },
    'ops01',
  );
  assert.equal(staleVerBefore.status, 409);
  assert.equal((staleVerBefore.body as any).code, 'CONFLICT');

  const approveRes = await h.service.handle(
    'institutionReview',
    { params: { id: applied.id }, query: {}, headers: { 'if-match': '"1"' }, body: { approve: true, version: 1, reason: '资质齐备，准予入驻' } },
    'ops01',
  );
  assert.equal(approveRes.status, 200);
  assert.equal((approveRes.body as any).status, 'approved');

  // 旧版 If-Match: "1" 并发重放 -> 409 CONFLICT
  const staleAfter = await h.service.handle(
    'institutionReview',
    { params: { id: applied.id }, query: {}, headers: { 'if-match': '"1"' }, body: { approve: false } },
    'cmt01',
  );
  assert.equal(staleAfter.status, 409);
  assert.equal((staleAfter.body as any).code, 'CONFLICT');

  // 最新版本或无版本号对已终态（approved）重审 -> 409 ILLEGAL_TRANSITION
  const terminalReview = await h.service.handle(
    'institutionReview',
    { params: { id: applied.id }, query: {}, headers: { 'if-match': '"2"' }, body: { approve: false } },
    'cmt01',
  );
  assert.equal(terminalReview.status, 409);
  assert.equal((terminalReview.body as any).code, 'ILLEGAL_TRANSITION');

  // 只追加审核日志记录完整
  const logs = await h.repo.listReviewLogs({ tenantId: 'tenant-demo' }, applied.id);
  assert.equal(logs.length, 1);
  assert.equal(logs[0].prev_version, 1);
  assert.equal(logs[0].new_version, 2);
  assert.equal(logs[0].to_status, 'approved');

  // 审核通过后进入公开目录，且心理老师可成功向其转介！而被拒绝机构（in9 拒绝后）仍不可转介
  const approvedList = (await h.service.handle('institutionList', { params: {}, query: {} }, 'student01')).body as any[];
  const publicHit = approvedList.find((i) => i.id === applied.id);
  assert.ok(publicHit, '核准后应进入公开目录');
  assert.equal(publicHit.license_no, undefined, '公开目录严禁暴露资质证号');
  assert.equal(publicHit.contact_name, undefined, '公开目录严禁暴露联系人姓名');

  const rejectIn9 = await h.service.handle(
    'institutionReview',
    { params: { id: 'in9' }, query: {}, body: { approve: false, reason: '材料待补充' } },
    'cmt01',
  );
  assert.equal(rejectIn9.status, 200);
  assert.equal((rejectIn9.body as any).status, 'rejected');

  const referRejected = await h.casesService.handle(
    'caseRefer',
    { purpose: Purpose.crisis, params: { id: caseId }, query: {}, body: { institution_id: 'in9', reason: '尝试转介已拒绝机构' } },
    'psy01',
  );
  assert.equal(referRejected.status, 404, '已拒绝机构不可转介');

  const referApproved = await h.casesService.handle(
    'caseRefer',
    { purpose: Purpose.crisis, params: { id: caseId }, query: {}, body: { institution_id: applied.id, reason: '转介新核准机构做睡眠评估' } },
    'psy01',
  );
  assert.equal(referApproved.status, 201, 'PG 已核准机构应可正常发起转介');
  assert.equal((referApproved.body as any).institution_id, applied.id);
});

test('Stage 10 [RegionReport/Document #56/#114 + TenantList #58]: K-anonymity <10 suppression, zero PII, RBAC + purpose deny', async () => {
  const h = buildOfflineHarness();

  // 1) regionReport / regionDocument 越权角色与缺失目的码 403 + deny
  for (const unauth of ['teacher01', 'psy01', 'student01', 'ops01']) {
    const r1 = await h.service.handle('regionReport', { purpose: Purpose.stats, params: {}, query: {} }, unauth);
    assert.equal(r1.status, 403);
    const r2 = await h.service.handle('regionDocument', { purpose: Purpose.stats, params: {}, query: {} }, unauth);
    assert.equal(r2.status, 403);
  }
  const missingPurpose = await h.service.handle('regionReport', { params: {}, query: {} }, 'edu01');
  assert.equal(missingPurpose.status, 403);
  assert.equal((missingPurpose.body as any).code, 'PURPOSE_DENIED');

  // 2) edu01 与 leader01 携带 PUR-03 正常读取，验证 o-s4（8 人 < 10）被抑制且无任何学生姓名或排名词汇
  const reportRes = await h.service.handle('regionReport', { purpose: Purpose.stats, params: {}, query: {} }, 'edu01');
  assert.equal(reportRes.status, 200);
  const report = reportRes.body as any;
  const os4 = report.schools.find((s: any) => s.school_name === '演示乡镇中学');
  assert.ok(os4, '必须包含演示乡镇中学行');
  assert.equal(os4.suppressed, true);
  assert.equal(os4.student_active_rate, null);
  assert.equal(os4.teacher_active_rate, null);
  assert.equal(os4.closure_rate, null);

  const nonSuppressed = report.schools.filter((s: any) => !s.suppressed);
  assert.equal(nonSuppressed.length, 3, 'o-s1/o-s2/o-s3 均 >=10 人应正常展示聚合率');
  const rawReport = JSON.stringify(report);
  assert.equal(fixtures.STUDENT_NAMES.some((n) => rawReport.includes(`"${n}"`)), false);
  assert.equal(/rank|排名/.test(rawReport), false);

  const docRes = await h.service.handle('regionDocument', { purpose: Purpose.stats, params: {}, query: {} }, 'leader01');
  assert.equal(docRes.status, 200);
  const doc = docRes.body as any;
  assert.ok(doc.watermark.includes('杨校长'));
  assert.ok(JSON.stringify(doc).includes('演示乡镇中学：样本不足，暂不展示'));
  assert.equal(fixtures.STUDENT_NAMES.some((n) => JSON.stringify(doc).includes(n)), false);

  // 3) tenantList 严格限 operator（越权 403 + deny）
  for (const unauth of ['edu01', 'leader01', 'teacher01', 'student01', 'audit01']) {
    const tRes = await h.service.handle('tenantList', { params: {}, query: {} }, unauth);
    assert.equal(tRes.status, 403, `${unauth} 访问租户列表必须 403`);
  }
  const tenantsRes = await h.service.handle('tenantList', { params: {}, query: {} }, 'ops01');
  assert.equal(tenantsRes.status, 200);
  const tenants = tenantsRes.body as any[];
  assert.equal(tenants.length, 5);
  assert.ok(tenants.some((t) => t.id === 'tn5' && t.status === 'pending'));
});

test('Stage 10 [Roster #104-#105 + Announcements #106-#107 + Stage 9 R1 S1 & S2]: zero-write preview, HMAC commit, user.id===student_id, school isolation & expired slot 409', async () => {
  const h = buildOfflineHarness();

  // 1) rosterPreview 越权与跨校拦截（403 + deny）
  assert.equal(
    (await h.service.handle('rosterPreview', { params: {}, query: {}, body: { rows: [{ name: '甲', sno: 'G5304029001', class_name: '八年级（3）班' }] } }, 'teacher01')).status,
    403,
  );
  const crossSchoolLeader = await h.service.handle(
    'rosterCommit',
    {
      params: {},
      query: {},
      body: {
        school_id: 'o-s2',
        rows: [{ name: '跨校生', sno: 'G5304029002', class_name: '八年级（4）班', guardian_phone: '13911112222' }],
      },
    },
    'leader01',
  );
  assert.equal(crossSchoolLeader.status, 403, 'school_leader 跨校导入必须 403');
  const crossSchoolSno = await h.service.handle(
    'rosterCommit',
    {
      params: {},
      query: {},
      body: {
        rows: [{ name: '篡改乡镇生', sno: 'G5304991001', class_name: '八年级（3）班' }],
      },
    },
    'schooladmin01',
  );
  assert.equal(crossSchoolSno.status, 403, '覆盖外校已存在学籍号必须 403');

  // 2) rosterPreview 纯校验零副作用
  const beforeStudents = (await h.directory.listStudents({ tenantId: 'tenant-demo' }, { schoolId: 'o-s1' })).length;
  const rows = [
    { name: '新苗同学', sno: 'G5304028801', class_name: '八年级（3）班', guardian_phone: '13966668801' },
    { name: '重复学籍', sno: 'G5304028801', class_name: '八年级（3）班' },
    { name: '', sno: 'bad', class_name: '初二三班', guardian_phone: '999' },
  ];
  const previewRes = await h.service.handle('rosterPreview', { params: {}, query: {}, body: { rows } }, 'schooladmin01');
  assert.equal(previewRes.status, 200);
  const preview = previewRes.body as any;
  assert.equal(preview.total, 3);
  assert.equal(preview.valid, 1);
  assert.equal(preview.errors.length, 5);
  assert.equal(
    (await h.directory.listStudents({ tenantId: 'tenant-demo' }, { schoolId: 'o-s1' })).length,
    beforeStudents,
    'rosterPreview 严禁产生写库副作用',
  );
  assert.equal((await h.repo.listRosterImportBatches({ tenantId: 'tenant-demo' })).length, 0);

  // 3) rosterCommit 真写入 directory_*：user.id === student_id、零明文手机/学籍、立即可激活并与 classPush + content_completions 兼容
  const commitRes = await h.service.handle('rosterCommit', { params: {}, query: {}, body: { rows } }, 'leader01');
  assert.equal(commitRes.status, 200);
  assert.equal((commitRes.body as any).imported, 1);

  const snoHmac = h.crypto.hmacLookup('tenant-demo', 'sno', 'G5304028801');
  const importedStu = await h.directory.findStudentBySnoHmac({ tenantId: 'tenant-demo' }, snoHmac);
  assert.ok(importedStu, '新学生必须落入 directory_students');
  assert.equal(importedStu.sno_last4, '8801');
  assert.equal(importedStu.guardian_phone_hmac, h.crypto.hmacLookup('tenant-demo', 'guardian_phone', '13966668801'));
  assert.equal(JSON.stringify(importedStu).includes('13966668801'), false);
  assert.equal(JSON.stringify(importedStu).includes('G5304028801'), false);

  const linkedUsers = await h.directory.findUsersByStudentId({ tenantId: 'tenant-demo' }, importedStu.id);
  assert.equal(linkedUsers.length, 1);
  assert.equal(linkedUsers[0].id, importedStu.id, '阶段九 R1 S1：新建学生必须保持 directory_users.id === student_id');

  // 新导入生登录未激活 -> authActivate 激活成功 -> 班级推送通知与完读计数对齐
  const devLogin = await h.identityService.handle('authDevLogin', { params: {}, query: {}, body: { account: linkedUsers[0].account } });
  assert.equal(devLogin.status, 200);
  assert.equal((devLogin.body as any).activated, false);

  const activateRes = await h.identityService.handle(
    'authActivate',
    { params: {}, query: {}, body: { school_code: 'YL2026', sno_last4: '8801' } },
    linkedUsers[0].account,
  );
  assert.equal(activateRes.status, 200);
  assert.equal(await h.identityService.isActivated({ tenantId: 'tenant-demo' }, linkedUsers[0].account), true);

  const pushRes = await h.collabService.handle(
    'classPush',
    { purpose: Purpose.growth, params: { id: 'c1' }, query: {}, body: { content_id: 'ct1', message: '欢迎新同学阅读' } },
    'teacher01',
  );
  assert.equal(pushRes.status, 201);
  const newStuNotices = await h.notifications.list({ tenantId: 'tenant-demo' }, importedStu.id);
  assert.ok(newStuNotices.items.some((n) => n.kind === 'content'), '新导入生因 user.id===student_id 应直接收到班级推送通知');

  await h.contentService.handle('contentComplete', { params: { id: 'ct1' }, query: {}, body: {} }, linkedUsers[0].account);
  const pushList = (await h.collabService.handle('classPushList', { purpose: Purpose.growth, params: { id: 'c1' }, query: {} }, 'teacher01')).body as any[];
  const ct1Push = pushList.find((p) => p.content.id === 'ct1');
  assert.ok(ct1Push.completed_count >= 1, '新导入生完读后 classPushList 完读计数准确累加');

  // 4) 公告校级作用域隔离与越权发全区 403 + deny
  assert.equal(
    (await h.service.handle('announcementCreate', { params: {}, query: {}, body: { title: '班主任越权公告', body: '内容', audience: 'all' } }, 'teacher01')).status,
    403,
  );
  assert.equal(
    (await h.service.handle('announcementCreate', { params: {}, query: {}, body: { title: '校长越权发全区', body: '内容', audience: 'all', scope: 'region' } }, 'leader01')).status,
    403,
  );
  assert.equal(
    (await h.service.handle('announcementCreate', { params: {}, query: {}, body: { title: '校长越权发他校', body: '内容', audience: 'all', school_id: 'o-s2' } }, 'leader01')).status,
    403,
  );

  const schoolAnn = await h.service.handle(
    'announcementCreate',
    { params: {}, query: {}, body: { title: '云岭一中校内作息调整', body: '仅本校师生可见', audience: 'all' } },
    'leader01',
  );
  assert.equal(schoolAnn.status, 201);

  const os1StudentAnns = (await h.service.handle('announcementList', { params: {}, query: {} }, 'student01')).body as any[];
  assert.ok(os1StudentAnns.some((a) => a.title === '云岭一中校内作息调整'), '本校学生可见本校公告');

  const os2TeacherAnns = (await h.service.handle('announcementList', { params: {}, query: {} }, 'teacher02')).body as any[];
  assert.equal(os2TeacherAnns.some((a) => a.title === '云岭一中校内作息调整'), false, '外校教师严禁看到他校私有校内公告');

  // 5) 阶段九 R1 Suggestion-2：bookAppointment 锁行后校验 slot_date >= today（过期时段返 409 CONFLICT）
  const expiredBook = await h.collabRepo.bookAppointment(
    { tenantId: 'tenant-demo', userId: 's1', studentId: 's1' },
    {
      slotId: 'sl1',
      studentId: 's1',
      studentSchoolId: 'o-s1',
      topic: 'mood',
      todayDate: '2099-12-31',
    },
  );
  assert.equal(expiredBook.outcome, 'slot_expired');
});

test('Stage 10 [Real PostgreSQL 16 + Fastify HTTP + FORCE RLS + 42501 Append-Only + Events Zero Dual-Write]', async (t) => {
  const appUrl = process.env.DATABASE_URL;
  const ownerUrl = process.env.MIGRATE_DATABASE_URL || appUrl;
  if (!appUrl || !ownerUrl) {
    t.skip('DATABASE_URL not configured');
    return;
  }

  const appPool = new Pool({ connectionString: appUrl });
  const ownerPool = new Pool({ connectionString: ownerUrl });
  let app: NestFastifyApplication | null = null;

  const suffix = Date.now().toString(36);
  const tempTenantA = `tn-m10-a-${suffix}`;
  const tempTenantB = `tn-m10-b-${suffix}`;
  const expiredSlotId = `sl-exp-${suffix}`;
  const importedSno = `G5304029${String(Math.floor(1000 + Math.random() * 8999))}`;
  const importedPhone = '13977889900';
  let createdInstId: string | null = null;
  let createdAnnIds: string[] = [];
  let createdCaseId: string | null = null;
  let createdReferralId: string | null = null;
  let createdStudentId: string | null = null;
  let createdAccount: string | null = null;

  try {
    app = await NestFactory.create<NestFastifyApplication>(AppModule, new FastifyAdapter(), { logger: false });
    app.useGlobalFilters(new ProblemFilter());
    await app.listen(0, '127.0.0.1');
    const port = (app.getHttpServer().address() as AddressInfo).port;
    const base = `http://127.0.0.1:${port}${API_PREFIX}`;

    const api = async (
      method: string,
      path: string,
      opts: { token?: string; purpose?: string; headers?: Record<string, string>; body?: unknown } = {},
    ) => {
      const headers: Record<string, string> = { ...(opts.headers ?? {}) };
      if (opts.token) headers.authorization = `Bearer ${opts.token}`;
      if (opts.purpose) headers['x-purpose-code'] = opts.purpose;
      if (opts.body !== undefined) headers['content-type'] = 'application/json';
      const res = await fetch(`${base}${path}`, {
        method,
        headers,
        body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      });
      const data = await res.json().catch(() => null);
      return { status: res.status, body: data };
    };

    const login = async (account: string): Promise<{ token: string; activated: boolean }> => {
      const res = await api('POST', '/auth/dev-login', { body: { account } });
      assert.equal(res.status, 200, `dev-login failed for ${account}: ${JSON.stringify(res.body)}`);
      return { token: res.body.access_token as string, activated: Boolean(res.body.activated) };
    };

    const [stu1, parent1, teacher1, teacher2, psy1, leader1, sadmin1, edu1, cmt1, ops1] = await Promise.all([
      login('student01'),
      login('parent01'),
      login('teacher01'),
      login('teacher02'),
      login('psy01'),
      login('leader01'),
      login('schooladmin01'),
      login('edu01'),
      login('cmt01'),
      login('ops01'),
    ]);

    // 记录测试前 app_runtime.events 行数，验证全套 11 路由零双写
    const countEvents = async () => {
      const c = await ownerPool.connect();
      try {
        await c.query('BEGIN');
        await c.query(`SELECT set_config('app.tenant_id', 'tenant-demo', true)`);
        const r = await c.query<{ n: number }>(`SELECT count(*)::int AS n FROM app_runtime.events WHERE tenant_id = 'tenant-demo'`);
        await c.query('COMMIT');
        return r.rows[0]?.n ?? 0;
      } finally {
        c.release();
      }
    };
    const eventsBefore = await countEvents();

    // 1. 协作机构真库申请 -> 密文落库核验 -> 双渠道乐观锁 422/409/终态 409 -> 真库转介联动
    const applyHttp = await api('POST', '/institutions/applications', {
      body: {
        name: `真库协同医院-${suffix}`,
        type: 'hospital',
        district: '红塔区',
        intro: '真库验收心理门诊协作机构',
        services: ['转介接收', '门诊评估'],
        license_no: `LIC-${suffix}`,
        contact_name: '李主任',
        contact_phone: '13811223344',
      },
    });
    assert.equal(applyHttp.status, 201);
    createdInstId = applyHttp.body.id as string;
    assert.equal(applyHttp.body.status, 'applied');
    assert.equal(applyHttp.body.contact_phone, undefined);

    // 核验数据库零明文存资质编号/联系人/手机号
    {
      const c = await ownerPool.connect();
      try {
        await c.query('BEGIN');
        await c.query(`SELECT set_config('app.tenant_id', 'tenant-demo', true)`);
        const rawRow = (
          await c.query(`SELECT * FROM app_runtime.institutions WHERE tenant_id = 'tenant-demo' AND id = $1`, [createdInstId])
        ).rows[0];
        await c.query('COMMIT');
        assert.ok(rawRow.qualification_ciphertext && rawRow.contact_phone_hmac);
        const dumped = JSON.stringify(rawRow);
        assert.equal(dumped.includes('13811223344'), false, 'DB 行严禁含明文手机号');
        assert.equal(dumped.includes(`LIC-${suffix}`), false, 'DB 行严禁含明文资质证号');
        assert.equal(dumped.includes('李主任'), false, 'DB 行严禁含明文联系人姓名');
      } finally {
        c.release();
      }
    }

    assert.equal((await api('GET', '/institutions/applications', { token: edu1.token })).status, 403);
    assert.equal((await api('GET', '/institutions/applications', { token: ops1.token })).status, 200);

    // If-Match 非法 -> 422；过期版本 -> 409 CONFLICT
    assert.equal(
      (await api('POST', `/institutions/${createdInstId}/review`, {
        token: ops1.token,
        headers: { 'if-match': '"not-a-ver"' },
        body: { approve: true },
      })).status,
      422,
    );
    const conflictReview = await api('POST', `/institutions/${createdInstId}/review`, {
      token: ops1.token,
      headers: { 'if-match': '"7"' },
      body: { approve: true },
    });
    assert.equal(conflictReview.status, 409);
    assert.equal(conflictReview.body.code, 'CONFLICT');

    // 未核准前心理老师转介 ca1 -> 404
    assert.equal(
      (await api('POST', '/cases/ca1/referrals', {
        token: psy1.token,
        purpose: Purpose.crisis,
        body: { institution_id: createdInstId, reason: '未核准机构转介应拦截' },
      })).status,
      404,
    );

    // 审核通过 -> version 1->2 + institution_review_logs 落库 -> 终态重审返 409 ILLEGAL_TRANSITION -> 可转介
    const okReview = await api('POST', `/institutions/${createdInstId}/review`, {
      token: cmt1.token,
      headers: { 'if-match': '"1"' },
      body: { approve: true, version: 1, reason: '真库核验通过' },
    });
    assert.equal(okReview.status, 200);
    assert.equal(okReview.body.status, 'approved');

    const terminalHttp = await api('POST', `/institutions/${createdInstId}/review`, {
      token: ops1.token,
      body: { approve: false },
    });
    assert.equal(terminalHttp.status, 409);
    assert.equal(terminalHttp.body.code, 'ILLEGAL_TRANSITION');

    const caseTmp = await api('POST', '/cases', {
      token: psy1.token,
      purpose: Purpose.crisis,
      body: { student_id: 's9', level: 'L2', reason: '真库验证机构核准联动' },
    });
    assert.equal(caseTmp.status, 201);
    createdCaseId = caseTmp.body.id as string;
    await api('PATCH', `/cases/${createdCaseId}`, {
      token: psy1.token,
      purpose: Purpose.crisis,
      body: {
        status: 'following',
        guardian_informed: true,
        plan: { goal: '真库验证计划', owner: '周老师', frequency: '每周一次', review_at: '2026-12-20' },
      },
    });
    const referOk = await api('POST', `/cases/${createdCaseId}/referrals`, {
      token: psy1.token,
      purpose: Purpose.crisis,
      body: { institution_id: createdInstId, reason: '真库核准后发起转介' },
    });
    assert.equal(referOk.status, 201);
    createdReferralId = referOk.body.id as string;

    // 2. 区域看板与区域报告真库聚合 + o-s4 (<10 人) K-匿名抑制 + 反推防护
    const regBefore = await api('GET', '/reports/region', { token: edu1.token, purpose: Purpose.stats });
    assert.equal(regBefore.status, 200);
    const os4Row = regBefore.body.schools.find((s: any) => s.school_name === '演示乡镇中学');
    assert.ok(os4Row);
    assert.equal(os4Row.suppressed, true);
    assert.equal(os4Row.student_active_rate, null);
    assert.equal(os4Row.teacher_active_rate, null);
    assert.equal(os4Row.closure_rate, null);

    // 向 <10 人的 o-s4 写入一条临时预警，验证全区 new_focus 与 sources 绝不发生差分泄漏
    const os4AlertId = `al-os4-kanon-${suffix}`;
    {
      const c = await ownerPool.connect();
      try {
        await c.query('BEGIN');
        await c.query(`SELECT set_config('app.tenant_id', 'tenant-demo', true)`);
        await c.query(
          `INSERT INTO app_runtime.safety_alerts
             (id, tenant_id, signal_id, student_id, level, status, source, due_at, reason_ciphertext, reason_iv, reason_tag, key_version)
           VALUES ($1, 'tenant-demo', $2, 's-os4-1', 'L3', 'open', 'one_click_help', now() + interval '15 minutes', 'c', 'i', 't', 1)`,
          [os4AlertId, `sig-${os4AlertId}`],
        );
        await c.query('COMMIT');
      } catch (e) {
        await c.query('ROLLBACK').catch(() => undefined);
        throw e;
      } finally {
        c.release();
      }
    }
    try {
      const regAfterOs4 = await api('GET', '/reports/region', { token: edu1.token, purpose: Purpose.stats });
      assert.equal(regAfterOs4.status, 200);
      assert.equal(regAfterOs4.body.new_focus, regBefore.body.new_focus, 'o-s4 (<10人) 预警绝不可通过全区分子差分反推');
      assert.deepEqual(regAfterOs4.body.sources, regBefore.body.sources, 'o-s4 (<10人) 预警绝不可计入公开来源构成');
    } finally {
      const c = await ownerPool.connect();
      try {
        await c.query('ROLLBACK').catch(() => undefined);
        await c.query('BEGIN');
        await c.query(`SELECT set_config('app.tenant_id', 'tenant-demo', true)`);
        await c.query(`DELETE FROM app_runtime.safety_alerts WHERE tenant_id = 'tenant-demo' AND id = $1`, [os4AlertId]);
        await c.query('COMMIT');
      } catch {
        await c.query('ROLLBACK').catch(() => undefined);
      } finally {
        c.release();
      }
    }

    const regDoc = await api('GET', '/reports/region/document', { token: edu1.token, purpose: Purpose.stats });
    assert.equal(regDoc.status, 200);
    assert.ok(regDoc.body.watermark.includes('教体局德育科'));
    assert.ok(JSON.stringify(regDoc.body).includes('演示乡镇中学：样本不足，暂不展示'));
    assert.equal((await api('GET', '/reports/region/document', { token: teacher1.token, purpose: Purpose.stats })).status, 403);

    // 3. 多租户列表（#58）真库读取 iam.tenant + 越权 403 + deny
    assert.equal((await api('GET', '/tenants', { token: edu1.token })).status, 403);
    const tnHttp = await api('GET', '/tenants', { token: ops1.token });
    assert.equal(tnHttp.status, 200);
    assert.ok(tnHttp.body.length >= 5);
    assert.ok(tnHttp.body.some((t: any) => t.id === 'tn2' && t.name === '云岭演示中学'));

    // 4. 名册预览与导入（#104-#105）：零写库 preview -> 真库 commit -> 零明文 HMAC -> 新生激活与 classPush
    assert.equal(
      (await api('POST', '/orgs/import/commit', {
        token: leader1.token,
        body: { school_id: 'o-s2', rows: [{ name: '越权生', sno: importedSno, class_name: '八年级（4）班' }] },
      })).status,
      403,
    );

    const previewHttp = await api('POST', '/orgs/import/preview', {
      token: sadmin1.token,
      body: {
        rows: [
          { name: '真库新同学', sno: importedSno, class_name: '八年级（3）班', guardian_phone: importedPhone },
          { name: '', sno: '99', class_name: '初二' },
        ],
      },
    });
    assert.equal(previewHttp.status, 200);
    assert.equal(previewHttp.body.valid, 1);

    const commitHttp = await api('POST', '/orgs/import/commit', {
      token: sadmin1.token,
      body: {
        rows: [
          { name: '真库新同学', sno: importedSno, class_name: '八年级（3）班', guardian_phone: importedPhone },
          { name: '', sno: '99', class_name: '初二' },
        ],
      },
    });
    assert.equal(commitHttp.status, 200);
    assert.equal(commitHttp.body.imported, 1);

    // 真库核查 directory_students / directory_users / roster_import_batches
    {
      const c = await ownerPool.connect();
      try {
        await c.query('BEGIN');
        await c.query(`SELECT set_config('app.tenant_id', 'tenant-demo', true)`);
        const stuRes = await c.query(
          `SELECT * FROM app_runtime.directory_students WHERE tenant_id = 'tenant-demo' AND name = '真库新同学' LIMIT 1`,
        );
        assert.equal(stuRes.rowCount, 1);
        const sRow = stuRes.rows[0];
        createdStudentId = String(sRow.id);
        assert.equal(JSON.stringify(sRow).includes(importedPhone), false, 'directory_students 绝不可存明文手机号');
        assert.equal(JSON.stringify(sRow).includes(importedSno), false, 'directory_students 绝不可存完整明文学籍号');

        const usrRes = await c.query(
          `SELECT * FROM app_runtime.directory_users WHERE tenant_id = 'tenant-demo' AND student_id = $1 LIMIT 1`,
          [createdStudentId],
        );
        assert.equal(usrRes.rowCount, 1);
        assert.equal(String(usrRes.rows[0].id), createdStudentId, '真库 directory_users.id 必须严格等于 student_id');
        createdAccount = String(usrRes.rows[0].account);

        const batchRes = await c.query(
          `SELECT * FROM app_runtime.roster_import_batches WHERE tenant_id = 'tenant-demo' ORDER BY seq DESC LIMIT 1`,
        );
        assert.equal(batchRes.rowCount, 1);
        assert.equal(Number(batchRes.rows[0].imported_count), 1);
        assert.equal(JSON.stringify(batchRes.rows[0]).includes(importedPhone), false);
        await c.query('COMMIT');
      } finally {
        c.release();
      }
    }

    // 新导入学生真实 HTTP 登录 + authActivate 激活成功
    const impLogin = await login(createdAccount!);
    assert.equal(impLogin.activated, false);
    const actHttp = await api('POST', '/auth/activate', {
      token: impLogin.token,
      body: { school_code: 'YL2026', sno_last4: importedSno.slice(-4) },
    });
    assert.equal(actHttp.status, 200);
    assert.equal((await login(createdAccount!)).activated, true);

    // 5. 公告真库校级隔离与越权发全区拦截
    assert.equal(
      (await api('POST', '/announcements', {
        token: leader1.token,
        body: { title: '校长禁发全区', body: '越权测试', audience: 'all', scope: 'region' },
      })).status,
      403,
    );

    const os1AnnTitle = `一中专属校内通知-${suffix}`;
    const os1AnnRes = await api('POST', '/announcements', {
      token: leader1.token,
      body: { title: os1AnnTitle, body: '仅云岭演示中学可见', audience: 'all' },
    });
    assert.equal(os1AnnRes.status, 201);
    createdAnnIds.push(os1AnnRes.body.id as string);

    const stu1Anns = await api('GET', '/announcements', { token: stu1.token });
    assert.ok(stu1Anns.body.some((a: any) => a.title === os1AnnTitle));
    const teacher2Anns = await api('GET', '/announcements', { token: teacher2.token });
    assert.equal(teacher2Anns.body.some((a: any) => a.title === os1AnnTitle), false, '二中教师不可见一中校内公告');

    const regGuardianTitle = `全区家长通知-${suffix}`;
    const regAnnRes = await api('POST', '/announcements', {
      token: ops1.token,
      body: { title: regGuardianTitle, body: '面向全区家长发布', audience: 'guardians' },
    });
    assert.equal(regAnnRes.status, 201);
    createdAnnIds.push(regAnnRes.body.id as string);
    assert.ok((await api('GET', '/announcements', { token: parent1.token })).body.some((a: any) => a.title === regGuardianTitle));
    assert.equal((await api('GET', '/announcements', { token: stu1.token })).body.some((a: any) => a.title === regGuardianTitle), false);

    // 6. 阶段九 R1 Suggestion-2 真库验证：历史过期预约 slot_date < today 返 409 CONFLICT
    {
      const c = await ownerPool.connect();
      try {
        await c.query('BEGIN');
        await c.query(`SELECT set_config('app.tenant_id', 'tenant-demo', true)`);
        await c.query(
          `INSERT INTO app_runtime.appointment_slots
             (tenant_id, id, school_id, counselor_id, counselor_name, slot_date, slot_time, place, available, version)
           VALUES ('tenant-demo', $1, 'o-s1', 't2', '周老师', CURRENT_DATE - 1, '12:30—13:00', '心理辅导室', true, 1)`,
          [expiredSlotId],
        );
        await c.query('COMMIT');
      } finally {
        c.release();
      }
    }
    const bookExpiredHttp = await api('POST', '/appointments', {
      token: stu1.token,
      purpose: Purpose.growth,
      body: { slot_id: expiredSlotId, topic: 'study' },
    });
    assert.equal(bookExpiredHttp.status, 409, '过期时段预约必须返回 409 CONFLICT');
    assert.equal(bookExpiredHttp.body.code, 'CONFLICT');

    // 7. 验证 app_runtime.events 零双写，且审计哈希链完整连续
    const eventsAfter = await countEvents();
    assert.equal(eventsAfter, eventsBefore, '阶段十 11 个独立仓储路由严禁向 app_runtime.events 双写');

    const runtimeAudit = new AuditService(appPool, new CryptoEnvelopeService());
    const auditPage = await runtimeAudit.listPersistent({ tenantId: 'tenant-demo' }, { limit: 50 });
    assert.ok(auditPage.items.length >= 10, '真库审计链应持久化记录 allow 与 deny 事件');
    assert.ok(auditPage.items.some((e) => e.result === 'deny'), '真库审计必须包含越权 deny 留痕');
    for (let i = 0; i < auditPage.items.length - 1; i += 1) {
      assert.equal(auditPage.items[i].prev_hash, auditPage.items[i + 1].hash, '真库审计哈希链必须严格连续无分叉');
    }

    // 8. yunling_app FORCE RLS 跨租户 0 行 + 追加只读表 42501 实测
    {
      const bare = await appPool.connect();
      try {
        for (const tbl of ['institutions', 'institution_review_logs', 'roster_import_batches', 'announcements']) {
          assert.equal((await bare.query(`SELECT 1 FROM app_runtime.${tbl}`)).rowCount, 0, `无 GUC 裸查 ${tbl} 必须 0 行`);
        }
        assert.equal((await bare.query(`SELECT 1 FROM iam.tenant`)).rowCount, 0, '无 GUC 裸查 iam.tenant 必须 0 行');
      } finally {
        bare.release();
      }

      const ownerSetup = await ownerPool.connect();
      try {
        await ownerSetup.query('BEGIN');
        await ownerSetup.query(`SELECT set_config('app.tenant_id', $1, true)`, [tempTenantA]);
        await ownerSetup.query(`INSERT INTO iam.tenant (id, type, name, status) VALUES ($1, 'school', 'M10A', 'active') ON CONFLICT (id) DO NOTHING`, [tempTenantA]);
        await ownerSetup.query(`SELECT set_config('app.tenant_id', $1, true)`, [tempTenantB]);
        await ownerSetup.query(`INSERT INTO iam.tenant (id, type, name, status) VALUES ($1, 'school', 'M10B', 'active') ON CONFLICT (id) DO NOTHING`, [tempTenantB]);
        await ownerSetup.query('COMMIT');
      } finally {
        ownerSetup.release();
      }

      const rls = await appPool.connect();
      try {
        await rls.query('BEGIN');
        await rls.query(`SELECT set_config('app.tenant_id', $1, true)`, [tempTenantA]);
        await rls.query(
          `INSERT INTO app_runtime.institutions (tenant_id, id, type, name, intro, district, status)
           VALUES ($1, 'in-rls', 'counseling', 'A机构', '简介', '红塔区', 'approved')`,
          [tempTenantA],
        );
        await rls.query(
          `INSERT INTO app_runtime.institution_review_logs
             (tenant_id, id, institution_id, reviewer_id, reviewer_role, reviewer_name, approve, from_status, to_status, prev_version, new_version)
           VALUES ($1, 'irl-rls', 'in-rls', 'o1', 'operator', '运营', true, 'applied', 'approved', 1, 2)`,
          [tempTenantA],
        );
        await rls.query(
          `INSERT INTO app_runtime.roster_import_batches
             (tenant_id, id, school_id, operator_id, operator_role, operator_name, total_rows, valid_rows, imported_count, error_count)
           VALUES ($1, 'rib-rls', 'o-s1', 't4', 'school_admin', '信息员', 1, 1, 1, 0)`,
          [tempTenantA],
        );
        await rls.query(
          `INSERT INTO app_runtime.announcements (tenant_id, id, scope, school_id, audience, title, body, author_name)
           VALUES ($1, 'an-rls', 'region', NULL, 'all', 'A公告', '正文', '运营')`,
          [tempTenantA],
        );

        await rls.query(`SELECT set_config('app.tenant_id', $1, true)`, [tempTenantB]);
        assert.equal((await rls.query(`SELECT 1 FROM app_runtime.institutions WHERE tenant_id = $1`, [tempTenantA])).rowCount, 0);
        assert.equal((await rls.query(`SELECT 1 FROM app_runtime.institution_review_logs WHERE tenant_id = $1`, [tempTenantA])).rowCount, 0);
        assert.equal((await rls.query(`SELECT 1 FROM app_runtime.roster_import_batches WHERE tenant_id = $1`, [tempTenantA])).rowCount, 0);
        assert.equal((await rls.query(`SELECT 1 FROM app_runtime.announcements WHERE tenant_id = $1`, [tempTenantA])).rowCount, 0);
        assert.equal((await rls.query(`SELECT 1 FROM iam.tenant WHERE id = $1`, [tempTenantA])).rowCount, 0);
        await rls.query('ROLLBACK');
      } finally {
        rls.release();
      }

      // 追加只读表与 iam.tenant 篡改拒绝（42501）
      for (const sql of [
        `UPDATE app_runtime.institution_review_logs SET approve = false`,
        `DELETE FROM app_runtime.institution_review_logs`,
        `UPDATE app_runtime.roster_import_batches SET imported_count = 0`,
        `DELETE FROM app_runtime.roster_import_batches`,
        `DELETE FROM app_runtime.institutions`,
        `DELETE FROM app_runtime.announcements`,
        `UPDATE iam.tenant SET name = 'tamper'`,
      ]) {
        await assert.rejects(
          () => appPool.query(sql),
          (err: any) => err?.code === '42501',
          `SQL 必须抛 42501: ${sql}`,
        );
      }
    }
  } finally {
    if (app) {
      await app.close().catch(() => undefined);
    }
    // 清理本次真库测试写入的临时实体（逐句参数化执行，防 42601）
    const clean = await ownerPool.connect();
    try {
      await clean.query('ROLLBACK').catch(() => undefined);
      await clean.query('BEGIN');
      await clean.query(`SELECT set_config('app.tenant_id', 'tenant-demo', true)`);
      if (createdReferralId) {
        await clean.query(`DELETE FROM app_runtime.case_referrals WHERE tenant_id = 'tenant-demo' AND id = $1`, [createdReferralId]);
      }
      if (createdCaseId) {
        await clean.query(`DELETE FROM app_runtime.case_interventions WHERE tenant_id = 'tenant-demo' AND case_id = $1`, [createdCaseId]);
        await clean.query(`DELETE FROM app_runtime.cases WHERE tenant_id = 'tenant-demo' AND id = $1`, [createdCaseId]);
      }
      if (createdInstId) {
        await clean.query(`DELETE FROM app_runtime.institution_review_logs WHERE tenant_id = 'tenant-demo' AND institution_id = $1`, [createdInstId]);
        await clean.query(`DELETE FROM app_runtime.institutions WHERE tenant_id = 'tenant-demo' AND id = $1`, [createdInstId]);
      }
      if (createdAnnIds.length > 0) {
        await clean.query(`DELETE FROM app_runtime.announcements WHERE tenant_id = 'tenant-demo' AND id = ANY($1::text[])`, [createdAnnIds]);
      }
      await clean.query(`DELETE FROM app_runtime.appointment_slots WHERE tenant_id = 'tenant-demo' AND id = $1`, [expiredSlotId]);
      if (createdAccount) {
        await clean.query(`DELETE FROM app_runtime.activation_records WHERE tenant_id = 'tenant-demo' AND account = $1`, [createdAccount]);
        await clean.query(`DELETE FROM app_runtime.identity_accounts WHERE tenant_id = 'tenant-demo' AND account = $1`, [createdAccount]);
        await clean.query(`DELETE FROM app_runtime.account_credentials WHERE tenant_id = 'tenant-demo' AND account = $1`, [createdAccount]);
      }
      if (createdStudentId) {
        await clean.query(`DELETE FROM app_runtime.directory_users WHERE tenant_id = 'tenant-demo' AND student_id = $1`, [createdStudentId]);
        await clean.query(`DELETE FROM app_runtime.directory_students WHERE tenant_id = 'tenant-demo' AND id = $1`, [createdStudentId]);
        await clean.query(`UPDATE app_runtime.directory_orgs SET student_count = GREATEST(0, student_count - 1) WHERE tenant_id = 'tenant-demo' AND id IN ('c1', 'o-s1')`);
      }
      await clean.query(`DELETE FROM app_runtime.roster_import_batches WHERE tenant_id = 'tenant-demo'`);
      await clean.query('COMMIT');

      for (const tmpTn of [tempTenantA, tempTenantB]) {
        await clean.query('BEGIN');
        await clean.query(`SELECT set_config('app.tenant_id', $1, true)`, [tmpTn]);
        await clean.query(`DELETE FROM iam.tenant WHERE id = $1`, [tmpTn]);
        await clean.query('COMMIT');
      }
    } finally {
      clean.release();
      await appPool.end();
      await ownerPool.end();
    }
  }
});
