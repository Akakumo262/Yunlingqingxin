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
import { ContentCareerRepository } from '../content-career/content-career.repository';
import { ContentCareerService } from '../content-career/content-career.service';
import { IdentityDailyRepository, IdentityDailyService } from '../identity-daily/identity-daily.service';
import { PlansActivitiesRepository } from '../plans-activities/plans-activities.repository';
import { PlansActivitiesService } from '../plans-activities/plans-activities.service';
import { SafetyAlertsRepository } from '../safety-alerts/safety-alerts.repository';
import { CollabFollowupRepository } from './collab-followup.repository';
import { CollabFollowupService } from './collab-followup.service';

const MASTER_KEY = 'collab-followup-unit-key-32b-ok!';

function buildOfflineHarness() {
  const crypto = new CryptoEnvelopeService(MASTER_KEY);
  const directory = new DirectoryRepository(null, crypto);
  const notifications = new NotificationService(null);
  const passportStamp = new PassportStampService(null, crypto);
  const audit = new AuditService(null, crypto);

  const identityRepo = new IdentityDailyRepository(null, crypto, directory, passportStamp, notifications);
  const contentRepo = new ContentCareerRepository(null);
  const safetyRepo = new SafetyAlertsRepository(null, crypto);
  const casesRepo = new CasesReferralsRepository(null, crypto);
  const plansRepo = new PlansActivitiesRepository(null, crypto);
  const repo = new CollabFollowupRepository(null, crypto);

  const contentService = new ContentCareerService(contentRepo, audit, {
    directory,
    passportStamp,
  });

  const casesService = new CasesReferralsService(casesRepo, audit, {
    directory,
    notifications,
    guardianUserIdsFor: (ctx, sid) => identityRepo.guardianUserIdsForStudent(ctx, sid),
  });

  const plansService = new PlansActivitiesService(plansRepo, audit, {
    directory,
    notifications,
    passportStamp,
    markContentCompleted: (ctx, uid, cid) => contentService.markCompletedInternal(ctx, uid, cid),
    guardianUserIdsFor: (ctx, sid) => identityRepo.guardianUserIdsForStudent(ctx, sid),
  });

  const service = new CollabFollowupService(repo, audit, {
    directory,
    notifications,
    getGuardianChildren: (ctx, acc) => identityRepo.getGuardianChildren(ctx, acc),
    guardianUserIdsFor: (ctx, sid) => identityRepo.guardianUserIdsForStudent(ctx, sid),
    resolveContentForClassPush: (ctx, cid) => contentService.resolveContentForClassPush(ctx, cid),
    getPublishedClassPushCard: (ctx, cid, viewer) => contentService.getPublishedClassPushCard(ctx, cid, viewer),
    countCompletedByUsers: (ctx, cid, uids) => contentService.countCompletedByUsers(ctx, cid, uids),
    listObservations: (ctx, sid) => safetyRepo.listObservations(ctx, sid),
    listCaseFollowUps: (ctx, actor) => casesService.listFollowUpItems(ctx, actor),
  });

  const identityService = new IdentityDailyService(identityRepo, audit, {
    recommendContentsForHome: (ctx, user) => contentService.recommendForHome(ctx, user),
    listParentCourses: (ctx, user) => contentService.listParentCourses(ctx, user),
    getPlansActivitiesForHome: (ctx, user) => plansService.getHomeSnapshot(ctx, user),
    listClassPushesForHome: (ctx, user) => service.listClassPushesForHome(ctx, user),
    countUnreadNotesForGuardian: (ctx, sid) => service.countUnreadNotesForGuardian(ctx, sid),
  });

  return {
    crypto,
    directory,
    notifications,
    passportStamp,
    audit,
    identityRepo,
    identityService,
    contentRepo,
    contentService,
    safetyRepo,
    casesRepo,
    casesService,
    plansService,
    repo,
    service,
  };
}

// 1. 离线全链路：6 并发抢同一预约时段 1 成功 / 5 返 409、学生/心理老师取消释放再约、乐观锁与非法流转、家校沟通单与预约备注零明文 + 跨记录 AAD 移植拒绝、跨家庭家长与跨班跨校教师 403+deny、班级推送新建过审内容直通 homeGet、followUps 聚合与隔离、阶段八 R1 三项加固回归
test('offline: 6-way slot anti-oversell, cancel-and-rebook, AAD ciphertext anti-transplant, cross-family/class/school ABAC 403+deny, classPush->homeGet, followUps, and Stage 8 R1 fixes', async () => {
  const h = buildOfflineHarness();
  const G = Purpose.growth;
  const C = Purpose.crisis;

  // 在离线目录补充 4 名同班学生账号（加上 student01、student02 共 6 人）与 1 名同校异班班主任、1 名无学校归属教师
  const demoUsers = (h.directory as any).usersMem.get('tenant-demo') as any[];
  const extraConcAccounts = ['conc_s3', 'conc_s4', 'conc_s5', 'conc_s6'];
  extraConcAccounts.forEach((acc, idx) => {
    const sid = `s${idx + 3}`;
    demoUsers.push({
      tenant_id: 'tenant-demo',
      id: sid,
      account: acc,
      name: `测试生${idx + 3}`,
      roles: [Role.student],
      purposes: [Purpose.growth, Purpose.crisis],
      school_id: 'o-s1',
      school_name: '云岭演示中学',
      class_id: 'c1',
      class_name: fixtures.CLASS_NAME,
      student_id: sid,
      nickname: `山风${idx + 30}`,
      status: 'active',
    });
  });
  demoUsers.push({
    tenant_id: 'tenant-demo',
    id: 't-c99',
    account: 'teacher_c99',
    name: '孙老师',
    roles: [Role.headTeacher],
    purposes: [Purpose.growth, Purpose.crisis],
    school_id: 'o-s1',
    school_name: '云岭演示中学',
    class_id: 'c99',
    class_name: '八年级（9）班',
    status: 'active',
  });
  demoUsers.push({
    tenant_id: 'tenant-demo',
    id: 't-noschool',
    account: 'teacher_noschool',
    name: '无校老师',
    roles: [Role.headTeacher],
    purposes: [Purpose.growth, Purpose.crisis],
    school_id: null,
    status: 'active',
  });

  // ── A. 阶段八 R1 三项小建议回归校验 ──
  const cmtSchoolAct = await h.plansService.handle(
    'activityCreate',
    {
      params: {},
      query: {},
      body: {
        edu: 'moral',
        title: '伪造学校活动',
        organizer_type: 'school',
        place: '操场',
        start_at: new Date(Date.now() + 86_400_000).toISOString(),
        end_at: new Date(Date.now() + 90_000_000).toISOString(),
        capacity: 20,
        intro: '测试非校内角色禁止传 school',
      },
      requestId: 'req-r1-cmt-school',
    },
    'cmt01',
  );
  assert.equal(cmtSchoolAct.status, 403, '团委角色传 organizer_type=school 必须返 403');

  const noSchoolActCreate = await h.plansService.handle(
    'activityCreate',
    {
      params: {},
      query: {},
      body: {
        edu: 'labor',
        title: '无学校归属建校内活动',
        place: '操场',
        start_at: new Date(Date.now() + 86_400_000).toISOString(),
        end_at: new Date(Date.now() + 90_000_000).toISOString(),
        capacity: 20,
        intro: '测试移除 o-s1 兜底',
      },
      requestId: 'req-r1-noschool-create',
    },
    'teacher_noschool',
  );
  assert.equal(noSchoolActCreate.status, 403, '无 school_id 教师发布校内活动必须 Fail-Closed 返 403');

  const noSchoolActGet = await h.plansService.handle(
    'activityGet',
    { params: { id: 'a01' }, query: {}, requestId: 'req-r1-noschool-get' },
    'teacher_noschool',
  );
  assert.equal(noSchoolActGet.status, 403, 'assertSchoolReadableActivity 缺少 actorSchoolId 必须 Fail-Closed 返 403');

  // passport-stamp 同名不同 source_ref_id 不串改
  await h.passportStamp.stamp({ tenantId: 'tenant-demo' }, 's1', {
    edu: 'labor',
    title: '同名活动印记',
    source: 'activity',
    sourceRefId: 'activity:act-old-1',
    reflection: '第一场反思',
  });
  await h.passportStamp.witnessActivity({ tenantId: 'tenant-demo' }, 's1', {
    activityId: 'act-new-2',
    edu: 'labor',
    title: '同名活动印记',
    witnessName: '周老师（心理教师）',
  });
  const s1Passport = await h.passportStamp.getPassport({ tenantId: 'tenant-demo' }, 's1');
  const sameTitleRecs = s1Passport.records.filter((r) => r.title === '同名活动印记');
  assert.equal(sameTitleRecs.length, 2, '不同 activityId 同标题活动不得互相覆盖成长护照记录');

  // ── B. 心理预约（#88–#92）：同校隔离、6 并发抢同一时段、密文备注、确认/取消状态机与乐观锁 ──
  const slotsRes = await h.service.handle('appointmentSlots', { purpose: G, params: {}, query: {} }, 'student01');
  assert.equal(slotsRes.status, 200);
  const slots = slotsRes.body as any[];
  assert.equal(slots.length, 8, 'student01 仅可见本校 o-s1 的 8 个时段，不可见 o-s2 的 sl-os2-1');
  assert.equal(slots.some((s) => s.id === 'sl-os2-1'), false);

  // 跨校预约 sl-os2-1 -> 403 + deny
  const crossSchoolBook = await h.service.handle(
    'appointmentCreate',
    { purpose: G, params: {}, query: {}, body: { slot_id: 'sl-os2-1', topic: 'study' }, requestId: 'req-book-os2' },
    'student01',
  );
  assert.equal(crossSchoolBook.status, 403);

  // 6 名学生并发抢同一可用时段 sl1 -> 精确 1 个 201，其余 5 个 409 CONFLICT
  const racers = ['student01', 'student02', ...extraConcAccounts];
  const secretApptNote = '最近模拟考没考好，想找周老师聊聊怎么调整心态';
  const raceResults = await Promise.all(
    racers.map((acc) =>
      h.service.handle(
        'appointmentCreate',
        { purpose: G, params: {}, query: {}, body: { slot_id: 'sl1', topic: 'study', note: secretApptNote } },
        acc,
      ),
    ),
  );
  const winners = raceResults.filter((r) => r.status === 201);
  const conflicts = raceResults.filter((r) => r.status === 409 && (r.body as any).code === 'CONFLICT');
  assert.equal(winners.length, 1, '6 并发抢同一时段必须精确 1 成功');
  assert.equal(conflicts.length, 5, '其余 5 个并发请求必须全部返回 409 CONFLICT');

  const bookedAppt = winners[0].body as any;
  assert.equal(bookedAppt.status, 'pending');
  assert.equal(bookedAppt.student, undefined, '学生端预约视图严禁暴露 student 字段');
  assert.equal(bookedAppt.note, secretApptNote);

  // 检查内存落库密文（不含明文，且不同于明文）
  const rawMemAppt = h.repo.getRawMemoryAppointmentForTest('tenant-demo', bookedAppt.id)!;
  assert.ok(rawMemAppt.note_ciphertext && rawMemAppt.note_iv && rawMemAppt.note_tag);
  assert.notEqual(rawMemAppt.note_ciphertext, secretApptNote);
  assert.equal(rawMemAppt.note_ciphertext.includes(secretApptNote), false);

  // 班主任与跨校心理教师查看/确认预约 -> 403 + deny
  assert.equal(
    (await h.service.handle('appointmentList', { purpose: G, params: {}, query: {}, requestId: 'req-ht-aplist' }, 'teacher01')).status,
    403,
  );
  assert.equal(
    (await h.service.handle('appointmentConfirm', { purpose: G, params: { id: bookedAppt.id }, query: {}, requestId: 'req-psy2-cf' }, 'psy02')).status,
    403,
  );
  const psy2List = (await h.service.handle('appointmentList', { purpose: G, params: {}, query: {} }, 'psy02')).body as any[];
  assert.equal(psy2List.length, 0, 'o-s2 心理老师绝不可见 o-s1 预约');

  // 乐观锁：畸形 If-Match -> 422；过期版本 -> 409 CONFLICT；合法确认 -> 200 confirmed；重复确认 -> 409 ILLEGAL_TRANSITION
  assert.equal(
    (
      await h.service.handle(
        'appointmentConfirm',
        { purpose: G, params: { id: bookedAppt.id }, query: {}, headers: { 'if-match': 'bad-etag' } },
        'psy01',
      )
    ).status,
    422,
  );
  assert.equal(
    (
      await h.service.handle(
        'appointmentConfirm',
        { purpose: G, params: { id: bookedAppt.id }, query: {}, headers: { 'if-match': '"99"' } },
        'psy01',
      )
    ).status,
    409,
  );
  const confirmedRes = await h.service.handle(
    'appointmentConfirm',
    { purpose: G, params: { id: bookedAppt.id }, query: {}, headers: { 'if-match': '"1"' } },
    'psy01',
  );
  assert.equal(confirmedRes.status, 200);
  assert.equal((confirmedRes.body as any).status, 'confirmed');
  assert.ok((confirmedRes.body as any).student?.id);

  const dupConfirm = await h.service.handle(
    'appointmentConfirm',
    { purpose: G, params: { id: bookedAppt.id }, query: {} },
    'psy01',
  );
  assert.equal(dupConfirm.status, 409);
  assert.equal((dupConfirm.body as any).code, 'ILLEGAL_TRANSITION');

  // 非本人学生取消预约 -> 403 + deny
  const nonWinnerStudent = racers.find((acc) => {
    const u = demoUsers.find((x) => x.account === acc);
    return u?.student_id !== rawMemAppt.student_id;
  })!;
  assert.equal(
    (
      await h.service.handle(
        'appointmentCancel',
        { purpose: G, params: { id: bookedAppt.id }, query: {}, requestId: 'req-other-stu-cancel' },
        nonWinnerStudent,
      )
    ).status,
    403,
  );

  // 负责心理教师 psy01 取消预约 -> 释放 sl1 -> 终态再次取消返 409 ILLEGAL_TRANSITION -> 其他学生可重新预约 sl1
  const psyCancel = await h.service.handle(
    'appointmentCancel',
    { purpose: G, params: { id: bookedAppt.id }, query: {}, headers: { 'if-match': '"2"' } },
    'psy01',
  );
  assert.equal(psyCancel.status, 200);
  assert.equal((psyCancel.body as any).status, 'cancelled');

  const cancelAgain = await h.service.handle(
    'appointmentCancel',
    { purpose: G, params: { id: bookedAppt.id }, query: {} },
    'psy01',
  );
  assert.equal(cancelAgain.status, 409);
  assert.equal((cancelAgain.body as any).code, 'ILLEGAL_TRANSITION');

  const rebookRes = await h.service.handle(
    'appointmentCreate',
    { purpose: G, params: {}, query: {}, body: { slot_id: 'sl1', topic: 'mood', note: '取消释放后重新预约成功' } },
    'student02',
  );
  assert.equal(rebookRes.status, 201, '取消释放时段后必须允许其他同学重新预约');
  const stuCancel = await h.service.handle(
    'appointmentCancel',
    { purpose: G, params: { id: (rebookRes.body as any).id }, query: {} },
    'student02',
  );
  assert.equal(stuCancel.status, 200);

  // ── C. 家校沟通单（#93–#95）+ guardianSummary.notes_unread + 跨家庭/跨班 ABAC + AAD 篡改拒绝 ──
  // 未绑定家长 parent02 调 noteList / noteReply -> 409 CONFLICT
  assert.equal(
    (await h.service.handle('noteList', { purpose: G, params: {}, query: {} }, 'parent02')).status,
    409,
  );
  assert.equal(
    (await h.service.handle('noteReply', { purpose: G, params: { id: 'no1' }, query: {}, body: { text: '未绑定回复' } }, 'parent02')).status,
    409,
  );

  // 将 parent02 绑定到 s2（云舟），验证跨家庭读取/回复 s1 沟通单返 403 + deny
  const bindParent02 = await h.identityService.handle(
    'authGuardianBind',
    {
      params: {},
      query: {},
      body: {
        school_code: fixtures.DEMO_SCHOOL_CODE,
        sno_last4: '0002',
        phone: '13800000001',
        sms_code: fixtures.DEMO_SMS_CODE,
      },
    },
    'parent02',
  );
  assert.equal(bindParent02.status, 200);

  assert.equal(
    (
      await h.service.handle(
        'noteList',
        { purpose: G, params: {}, query: { student_id: 's1' }, requestId: 'req-p2-cross-list' },
        'parent02',
      )
    ).status,
    403,
  );
  assert.equal(
    (
      await h.service.handle(
        'noteReply',
        { purpose: G, params: { id: 'no1' }, query: {}, body: { text: '跨家庭越权回复' }, requestId: 'req-p2-cross-reply' },
        'parent02',
      )
    ).status,
    403,
  );

  // 跨班/跨校班主任发沟通单与查沟通单 -> 403 + deny
  for (const crossTeacher of ['teacher02', 'teacher_c99']) {
    assert.equal(
      (
        await h.service.handle(
          'noteCreate',
          { purpose: G, params: {}, query: {}, body: { student_id: 's1', kind: 'praise', text: '越权发单' }, requestId: `req-nc-${crossTeacher}` },
          crossTeacher,
        )
      ).status,
      403,
    );
    assert.equal(
      (
        await h.service.handle(
          'noteList',
          { purpose: G, params: {}, query: { student_id: 's1' }, requestId: `req-nl-${crossTeacher}` },
          crossTeacher,
        )
      ).status,
      403,
    );
  }

  // teacher01 给 s1 发新沟通单 -> guardianSummary.notes_unread 实时反映 2 张待回 -> parent01 回复后减 1
  const secretNoteText = '青禾今天课后帮老师整理了实验器材，做事特别细心。';
  const secretReplyText = '谢谢李老师反馈，孩子回家也高高兴兴提到了这件事！';
  const newNoteRes = await h.service.handle(
    'noteCreate',
    { purpose: G, params: {}, query: {}, body: { student_id: 's1', kind: 'praise', text: secretNoteText } },
    'teacher01',
  );
  assert.equal(newNoteRes.status, 201);
  const newNoteId = (newNoteRes.body as any).id as string;

  const rawMemNote = h.repo.getRawMemoryNoteForTest('tenant-demo', newNoteId)!;
  assert.notEqual(rawMemNote.content_ciphertext, secretNoteText);
  assert.equal(rawMemNote.content_ciphertext.includes(secretNoteText), false);

  const sumBeforeReply = await h.identityService.handle('guardianSummary', { purpose: G, params: {}, query: {} }, 'parent01');
  assert.equal(sumBeforeReply.status, 200);
  assert.equal((sumBeforeReply.body as any).notes_unread, 2, '种子 no1 + 新建沟通单共 2 张待家长回复');

  const replyRes = await h.service.handle(
    'noteReply',
    { purpose: G, params: { id: newNoteId }, query: {}, body: { text: secretReplyText } },
    'parent01',
  );
  assert.equal(replyRes.status, 200);
  assert.equal((replyRes.body as any).reply.text, secretReplyText);

  const rawMemReplies = h.repo.getRawMemoryRepliesForTest('tenant-demo', newNoteId);
  assert.equal(rawMemReplies.length, 1);
  assert.notEqual(rawMemReplies[0].body_ciphertext, secretReplyText);
  assert.equal(rawMemReplies[0].body_ciphertext.includes(secretReplyText), false);

  const sumAfterReply = await h.identityService.handle('guardianSummary', { purpose: G, params: {}, query: {} }, 'parent01');
  assert.equal((sumAfterReply.body as any).notes_unread, 1, '回复 1 张后待回复数应减为 1');

  // 跨记录 AAD 移植攻击校验：把 s3 的 no2 密文搬运到 s1 的 newNoteId 上，解密必抛异常拒绝
  const s3NoteRaw = h.repo.getRawMemoryNoteForTest('tenant-demo', 'no2')!;
  const backupEnvelope = {
    ciphertext: rawMemNote.content_ciphertext,
    iv: rawMemNote.content_iv,
    tag: rawMemNote.content_tag,
  };
  h.repo.overwriteRawMemoryNoteEnvelopeForTest('tenant-demo', newNoteId, {
    ciphertext: s3NoteRaw.content_ciphertext,
    iv: s3NoteRaw.content_iv,
    tag: s3NoteRaw.content_tag,
  });
  await assert.rejects(
    () => h.service.handle('noteList', { purpose: G, params: {}, query: {} }, 'parent01'),
    /Unsupported state or unable to authenticate data/i,
    '跨记录/跨学生搬运沟通单密文必须被 CryptoEnvelopeService AAD 拒绝解密',
  );
  h.repo.overwriteRawMemoryNoteEnvelopeForTest('tenant-demo', newNoteId, backupEnvelope);

  // ── D. 班级推送（#96–#97）：阶段六新建三审过审内容推送 -> homeGet.from_teacher & 完读统计 ──
  const createdContent = await h.contentService.handle(
    'contentCreate',
    {
      params: {},
      query: {},
      body: {
        channel: 'psychology',
        type: 'article',
        title: '阶段九联调深呼吸三分钟自习前放松法',
        summary: '给全班同学的考前放松小练习',
        body: '吸气四秒，屏息两秒，缓慢呼气六秒，重复三次即可平复心率。',
        source: '云岭青心内容组',
        author: '周老师',
        license: '自有内容',
      },
    },
    'psy01',
  );
  assert.equal(createdContent.status, 201);
  const newCid = (createdContent.body as any).id as string;

  // 未发布前推送返 404
  assert.equal(
    (await h.service.handle('classPush', { purpose: G, params: { id: 'c1' }, query: {}, body: { content_id: newCid } }, 'teacher01')).status,
    404,
  );

  // 三审（创建自动过 AI 机审 -> team_review -> tri_party_review -> published）
  for (const stage of ['team', 'tri_party']) {
    const rev = await h.contentService.handle(
      'contentReview',
      { params: { id: newCid }, query: {}, body: { result: 'pass' } },
      'ops01',
    );
    assert.equal(rev.status, 200, `review stage ${stage}`);
  }

  // 禁止向学生班级推送家长频道内容（返 422）
  const parentContent = fixtures.CONTENTS.find((c) => c.status === 'published' && c.channel === 'parent')!;
  assert.equal(
    (await h.service.handle('classPush', { purpose: G, params: { id: 'c1' }, query: {}, body: { content_id: parentContent.id } }, 'teacher01')).status,
    422,
  );

  // 跨班/跨校推送返 403 + deny
  for (const badActor of ['teacher02', 'teacher_c99', 'psy02']) {
    assert.equal(
      (
        await h.service.handle(
          'classPush',
          { purpose: G, params: { id: 'c1' }, query: {}, body: { content_id: newCid }, requestId: `req-push-deny-${badActor}` },
          badActor,
        )
      ).status,
      403,
    );
  }

  // teacher01 正常推送新建过审内容 -> student01 首页 from_teacher 第一条实时可见 -> 完读后老师端 completed_count = 1
  const pushOk = await h.service.handle(
    'classPush',
    { purpose: G, params: { id: 'c1' }, query: {}, body: { content_id: newCid, message: '自习前可以照着做一遍' } },
    'teacher01',
  );
  assert.equal(pushOk.status, 201);
  assert.equal((pushOk.body as any).completed_count, 0);

  const stuHome = await h.identityService.handle('homeGet', { purpose: G, params: {}, query: {} }, 'student01');
  assert.equal(stuHome.status, 200);
  const homeFromTeacher = (stuHome.body as any).from_teacher as any[];
  assert.equal(homeFromTeacher[0].content.id, newCid);
  assert.equal(homeFromTeacher[0].completed_count, undefined, '学生端首页 from_teacher 不暴露教师统计字段');

  await h.contentService.handle('contentComplete', { params: { id: newCid }, query: {} }, 'student01');
  const pushListRes = await h.service.handle('classPushList', { purpose: G, params: { id: 'c1' }, query: {} }, 'teacher01');
  assert.equal(pushListRes.status, 200);
  const pushedItem = ((pushListRes.body as any[]) ?? []).find((p) => p.content.id === newCid);
  assert.equal(pushedItem?.completed_count, 1, '学生完读后 classPushList 应实时统计 completed_count=1');

  // ── E. 跟进回访（#98 followUps）：观察记录与个案转介聚合及跨班跨校隔离 ──
  // 错目的码 PUR-01 -> 403 PURPOSE_DENIED
  const badPurposeFu = await h.service.handle(
    'followUps',
    { purpose: G, params: {}, query: {}, requestId: 'req-fu-bad-purpose' },
    'teacher01',
  );
  assert.equal(badPurposeFu.status, 403);
  assert.equal((badPurposeFu.body as any).code, 'PURPOSE_DENIED');

  // 新增一条 s6 的 talk_again 观察与一条 L2 following 个案 -> teacher01/psy01 可见，teacher02/psy02/teacher_c99 隔离为 0
  const obsS6 = await h.safetyRepo.addObservation({ tenantId: 'tenant-demo' }, {
    student_id: 's6',
    scene: 'after_class',
    dimensions: ['emotion'],
    note: '课后聊了十分钟，约好三天后再聊一次',
    next_step: 'talk_again',
    teacher_name: '李老师',
  });
  const caseCreated = await h.casesService.handle(
    'caseCreate',
    {
      purpose: C,
      params: {},
      query: {},
      body: {
        student_id: 's7',
        level: 'L2',
        plan: {
          goal: '调整睡眠节律',
          owner: '周老师',
          frequency: '每周一次',
          review_at: new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10),
        },
      },
    },
    'psy01',
  );
  assert.equal(caseCreated.status, 201);

  const psyFu = (await h.service.handle('followUps', { purpose: C, params: {}, query: {} }, 'psy01')).body as any[];
  assert.ok(psyFu.some((f) => f.id === `fu-${obsS6.id}` && f.from === 'talk'));
  assert.ok(psyFu.some((f) => f.case_id === (caseCreated.body as any).id && f.from === 'case_plan'));

  for (const isolatedActor of ['teacher02', 'psy02', 'teacher_c99']) {
    const isoFu = (await h.service.handle('followUps', { purpose: C, params: {}, query: {} }, isolatedActor)).body as any[];
    assert.equal(isoFu.length, 0, `${isolatedActor} 不得看到 c1 / o-s1 的待回访学生`);
  }

  // 验证审计日志不含敏感明文，且记录了 deny
  const auditPage = await h.audit.listPersistent({ tenantId: 'tenant-demo' }, { limit: 100 });
  const rawAuditJson = JSON.stringify(auditPage);
  assert.equal(rawAuditJson.includes(secretApptNote), false, '审计日志不得含预约备注原文');
  assert.equal(rawAuditJson.includes(secretNoteText), false, '审计日志不得含沟通单正文原文');
  assert.equal(rawAuditJson.includes(secretReplyText), false, '审计日志不得含家长回复原文');
  assert.ok(auditPage.items.some((e) => e.result === 'deny' && e.actor_id !== null));
});

// 2. PostgreSQL 16 真库端到端：11 接口完整 HTTP 闭环、6 并发 FOR UPDATE + 部分唯一索引防超卖、取消释放重约、零明文列 + 跨记录 AAD 移植返 500 脱敏、跨家庭家长与跨班跨校教师 403 + deny 审计、classPush 推新建三审 PG 内容直通 homeGet.from_teacher、followUps 真库聚合、yunling_app FORCE RLS 0 行、追加只读表 42501、events 零双写
test('PostgreSQL E2E: collab-followup 11 routes enforce FOR UPDATE + partial unique index anti-oversell, AAD 500 desensitization, cross-family/class/school 403+deny, FORCE RLS, 42501 append-only, and 0 events dual-write', async () => {
  const appUrl = process.env.DATABASE_URL;
  const ownerUrl = process.env.MIGRATE_DATABASE_URL || appUrl;
  assert.ok(appUrl, 'DATABASE_URL must be configured via .env.local for PostgreSQL E2E verification');

  const appPool = new Pool({ connectionString: appUrl });
  const ownerPool = new Pool({ connectionString: ownerUrl });
  const app: NestFastifyApplication = await NestFactory.create<NestFastifyApplication>(
    AppModule,
    new FastifyAdapter(),
    { logger: false },
  );
  app.useGlobalFilters(new ProblemFilter());
  await app.listen(0, '127.0.0.1');
  const port = (app.getHttpServer().address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}${API_PREFIX}`;

  const tempSlotId = `sl-m9-conc-${Date.now()}`;
  const tempStudentAccounts = ['m9_conc_s14', 'm9_conc_s15', 'm9_conc_s16', 'm9_conc_s17'];
  const tempStudentIds = ['s14', 's15', 's16', 's17'];
  const tempCrossClassTeacher = 'm9_teacher_c99';
  const tempParentS2 = 'm9_parent_s2';
  const tempTenant = 'tenant-m9-rls-isolated';
  const createdApptIds: string[] = [];
  const createdNoteIds: string[] = [];
  const createdPushIds: string[] = [];
  const createdContentIds: string[] = [];
  const createdObsIds: string[] = [];

  async function callHttp(
    method: string,
    path: string,
    opts: { token?: string; purpose?: string; headers?: Record<string, string>; body?: unknown } = {},
  ) {
    const headers: Record<string, string> = { ...(opts.headers ?? {}) };
    if (opts.token) headers.authorization = `Bearer ${opts.token}`;
    if (opts.purpose) headers['x-purpose-code'] = opts.purpose;
    if (opts.body !== undefined) headers['content-type'] = 'application/json';
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
    const json = await res.json().catch(() => null);
    return { status: res.status, body: json as any };
  }

  async function devLogin(account: string): Promise<string> {
    const r = await callHttp('POST', '/auth/dev-login', { body: { account } });
    assert.equal(r.status, 200, `dev-login failed for ${account}`);
    return r.body.access_token as string;
  }

  try {
    // 准备专属测试时段、4 个额外并发学生账号、1 个同校异班班主任、1 个独立跨家庭家长（不改动预设 parent02 未激活状态）
    const futureDate = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10);
    {
      const setup = await ownerPool.connect();
      try {
        await setup.query('BEGIN');
        await setup.query(`SELECT set_config('app.tenant_id', 'tenant-demo', true)`);
        await setup.query(
          `INSERT INTO app_runtime.appointment_slots
             (tenant_id, id, school_id, counselor_id, counselor_name, slot_date, slot_time, place, available, version)
           VALUES ('tenant-demo', $1, 'o-s1', 't2', '周老师', $2::date, '17:20—17:50', '综合楼二楼 心理辅导室', true, 1)`,
          [tempSlotId, futureDate],
        );
        for (let i = 0; i < tempStudentAccounts.length; i += 1) {
          const acc = tempStudentAccounts[i];
          const sid = tempStudentIds[i];
          await setup.query(
            `INSERT INTO app_runtime.directory_users
               (tenant_id, id, account, name, roles, purposes, school_id, school_name, class_id, class_name, student_id, nickname, status)
             VALUES ('tenant-demo', $1, $2, $3, ARRAY['student'], ARRAY['PUR-01','PUR-02'], 'o-s1', '云岭演示中学', 'c1', '八年级（3）班', $4, $5, 'active')
             ON CONFLICT (tenant_id, id) DO NOTHING`,
            [`u-${acc}`, acc, `并发预约生${i + 1}`, sid, `云雀${i + 20}`],
          );
          await setup.query(
            `INSERT INTO app_runtime.identity_accounts (tenant_id, account, activated_at)
             VALUES ('tenant-demo', $1, now())
             ON CONFLICT (tenant_id, account) DO NOTHING`,
            [acc],
          );
        }
        await setup.query(
          `INSERT INTO app_runtime.directory_users
             (tenant_id, id, account, name, roles, purposes, school_id, school_name, class_id, class_name, status)
           VALUES ('tenant-demo', 'u-m9-tc99', $1, '郑老师', ARRAY['head_teacher'], ARRAY['PUR-01','PUR-02'], 'o-s1', '云岭演示中学', 'c99', '八年级（9）班', 'active')
           ON CONFLICT (tenant_id, id) DO NOTHING`,
          [tempCrossClassTeacher],
        );
        await setup.query(
          `INSERT INTO app_runtime.identity_accounts (tenant_id, account, activated_at)
           VALUES ('tenant-demo', $1, now())
           ON CONFLICT (tenant_id, account) DO NOTHING`,
          [tempCrossClassTeacher],
        );
        await setup.query(
          `INSERT INTO app_runtime.directory_users
             (tenant_id, id, account, name, roles, purposes, school_id, school_name, status)
           VALUES ('tenant-demo', 'u-m9-ps2', $1, '云舟爸爸', ARRAY['guardian'], ARRAY['PUR-01'], 'o-s1', '云岭演示中学', 'active')
           ON CONFLICT (tenant_id, id) DO NOTHING`,
          [tempParentS2],
        );
        await setup.query(
          `INSERT INTO app_runtime.guardian_links (tenant_id, guardian_account, student_id, status)
           VALUES ('tenant-demo', $1, 's2', 'active')
           ON CONFLICT (tenant_id, guardian_account, student_id) DO NOTHING`,
          [tempParentS2],
        );
        await setup.query(
          `INSERT INTO app_runtime.identity_accounts (tenant_id, account, activated_at)
           VALUES ('tenant-demo', $1, now())
           ON CONFLICT (tenant_id, account) DO NOTHING`,
          [tempParentS2],
        );
        await setup.query('COMMIT');
      } finally {
        setup.release();
      }
    }

    const stu1Token = await devLogin('student01');
    const stu2Token = await devLogin('student02');
    const concTokens = await Promise.all(tempStudentAccounts.map((acc) => devLogin(acc)));
    const parent1Token = await devLogin('parent01');
    const parent2UnboundToken = await devLogin('parent02');
    const parentS2Token = await devLogin(tempParentS2);
    const teacher1Token = await devLogin('teacher01');
    const teacher2Token = await devLogin('teacher02');
    const tc99Token = await devLogin(tempCrossClassTeacher);
    const psy1Token = await devLogin('psy01');
    const psy2Token = await devLogin('psy02');
    const opsToken = await devLogin('ops01');
    const cmtToken = await devLogin('cmt01');
    const auditToken = await devLogin('audit01');

    let initialEventsCount = 0;
    {
      const c = await appPool.connect();
      try {
        await c.query('BEGIN');
        await c.query(`SELECT set_config('app.tenant_id', 'tenant-demo', true)`);
        initialEventsCount = (await c.query(`SELECT count(*)::int AS n FROM app_runtime.events`)).rows[0].n;
        await c.query('COMMIT');
      } finally {
        c.release();
      }
    }

    // 0) 阶段八 R1 HTTP + PG 校验：cmt01 传 organizer_type='school' 必返 403；passport-stamp 并发冲突按 existingId 重加密可正常解密读取
    const r1CmtSchool = await callHttp('POST', '/activities', {
      token: cmtToken,
      body: {
        edu: 'moral',
        title: 'HTTP校验团委禁建校内活动',
        organizer_type: 'school',
        place: '礼堂',
        start_at: new Date(Date.now() + 86_400_000).toISOString(),
        end_at: new Date(Date.now() + 90_000_000).toISOString(),
        capacity: 30,
        intro: '测试非校内角色传 school',
      },
    });
    assert.equal(r1CmtSchool.status, 403);

    const pgPassportSvc = new PassportStampService(appPool, new CryptoEnvelopeService(process.env.DATA_ENCRYPTION_KEY));
    await Promise.all([
      pgPassportSvc.stamp({ tenantId: 'tenant-demo' }, 's1', {
        edu: 'labor',
        title: 'PG并发盖章重加密测试',
        source: 'activity',
        sourceRefId: 'activity:m9-r1-race',
        reflection: '并发反思A',
      }),
      pgPassportSvc.stamp({ tenantId: 'tenant-demo' }, 's1', {
        edu: 'labor',
        title: 'PG并发盖章重加密测试',
        source: 'activity',
        sourceRefId: 'activity:m9-r1-race',
        reflection: '并发反思B',
      }),
      pgPassportSvc.witnessActivity({ tenantId: 'tenant-demo' }, 's1', {
        activityId: 'm9-r1-race',
        edu: 'labor',
        title: 'PG并发盖章重加密测试',
        witnessName: '李老师',
        reflection: '见证兜底反思',
      }),
    ]);
    const passportCheck = await callHttp('GET', '/passport', { token: stu1Token, purpose: Purpose.growth });
    assert.equal(passportCheck.status, 200, '并发 stamp/witness 冲突重加密后 GET /passport 必须 200 解密成功');
    const raceRecs = (passportCheck.body.records as any[]).filter((r) => r.title === 'PG并发盖章重加密测试');
    assert.equal(raceRecs.length, 1);

    // 1) 心理预约（#88–#92）：6 并发 HTTP 抢约同一 PG 时段 -> 精确 1 个 201 / 5 个 409 CONFLICT
    const slotsRes = await callHttp('GET', '/appointments/slots', { token: stu1Token, purpose: Purpose.growth });
    assert.equal(slotsRes.status, 200);
    assert.ok(slotsRes.body.some((s: any) => s.id === tempSlotId && s.available === true));
    assert.equal(slotsRes.body.some((s: any) => s.id === 'sl-os2-1'), false, 'o-s1 学生不可见 o-s2 时段');

    const pgApptSecretNote = 'PG真库加密预约备注：睡眠浅且白天困倦想找周老师聊聊';
    const all6StudentTokens = [stu1Token, stu2Token, ...concTokens];
    const raceHttp = await Promise.all(
      all6StudentTokens.map((tk) =>
        callHttp('POST', '/appointments', {
          token: tk,
          purpose: Purpose.growth,
          body: { slot_id: tempSlotId, topic: 'mood', note: pgApptSecretNote },
        }),
      ),
    );
    const http201 = raceHttp.filter((r) => r.status === 201);
    const http409 = raceHttp.filter((r) => r.status === 409 && r.body?.code === 'CONFLICT');
    assert.equal(http201.length, 1, 'PG 行锁 + 部分唯一索引下 6 并发抢同一时段必须精确 1 成功');
    assert.equal(http409.length, 5, '其余 5 个并发请求必须全部返 409 CONFLICT');

    const winApptId = http201[0].body.id as string;
    createdApptIds.push(winApptId);
    assert.equal(http201[0].body.student, undefined);

    // 核查 PG 表中密文三元组（零明文）及只有 1 条活跃记录
    {
      const c = await appPool.connect();
      try {
        await c.query('BEGIN');
        await c.query(`SELECT set_config('app.tenant_id', 'tenant-demo', true)`);
        const activeRes = await c.query(
          `SELECT id, student_id, note_ciphertext, note_iv, note_tag
             FROM app_runtime.appointments
            WHERE tenant_id = 'tenant-demo' AND slot_id = $1 AND status IN ('pending', 'confirmed')`,
          [tempSlotId],
        );
        assert.equal(activeRes.rowCount, 1);
        const row = activeRes.rows[0];
        assert.ok(row.note_ciphertext && row.note_iv && row.note_tag);
        assert.notEqual(row.note_ciphertext, pgApptSecretNote);
        assert.equal(String(row.note_ciphertext).includes(pgApptSecretNote), false);
        await c.query('COMMIT');
      } finally {
        c.release();
      }
    }

    // psy01 确认预约 -> 状态 confirmed -> psy01 再取消预约 -> 原子释放 tempSlotId -> student01 可再次成功预约并由本人取消
    const psyConfirm = await callHttp('POST', `/appointments/${winApptId}/confirm`, {
      token: psy1Token,
      purpose: Purpose.growth,
      headers: { 'if-match': '"1"' },
    });
    assert.equal(psyConfirm.status, 200);
    assert.equal(psyConfirm.body.status, 'confirmed');

    const psyConfirmAgain = await callHttp('POST', `/appointments/${winApptId}/confirm`, {
      token: psy1Token,
      purpose: Purpose.growth,
    });
    assert.equal(psyConfirmAgain.status, 409);
    assert.equal(psyConfirmAgain.body.code, 'ILLEGAL_TRANSITION');

    // 跨校心理老师 psy02 与班主任 teacher01 取消/查看预约全部 403
    assert.equal(
      (await callHttp('DELETE', `/appointments/${winApptId}`, { token: psy2Token, purpose: Purpose.growth })).status,
      403,
    );
    assert.equal(
      (await callHttp('DELETE', `/appointments/${winApptId}`, { token: teacher1Token, purpose: Purpose.growth })).status,
      403,
    );

    const psyCancel = await callHttp('DELETE', `/appointments/${winApptId}`, {
      token: psy1Token,
      purpose: Purpose.growth,
      headers: { 'if-match': '"2"' },
    });
    assert.equal(psyCancel.status, 200);
    assert.equal(psyCancel.body.status, 'cancelled');

    const rebookHttp = await callHttp('POST', '/appointments', {
      token: stu1Token,
      purpose: Purpose.growth,
      body: { slot_id: tempSlotId, topic: 'study', note: '释放后再约成功' },
    });
    assert.equal(rebookHttp.status, 201, '取消释放时段后必须支持重新预约（部分唯一索引排除 cancelled）');
    const rebookId = rebookHttp.body.id as string;
    createdApptIds.push(rebookId);

    // 异生 student02 越权取消 student01 的预约 -> 403
    assert.equal(
      (await callHttp('DELETE', `/appointments/${rebookId}`, { token: stu2Token, purpose: Purpose.growth })).status,
      403,
    );
    // 本人 student01 取消成功
    const stuCancel = await callHttp('DELETE', `/appointments/${rebookId}`, {
      token: stu1Token,
      purpose: Purpose.growth,
    });
    assert.equal(stuCancel.status, 200);
    assert.equal(stuCancel.body.status, 'cancelled');

    // 2) 家校沟通单（#93–#95）：密文存储 + AAD 跨记录移植返 500 脱敏 + 跨家庭家长/跨班老师 403+deny + guardianSummary.notes_unread
    assert.equal(
      (await callHttp('GET', '/notes', { token: parent2UnboundToken, purpose: Purpose.growth })).status,
      409,
      '未绑定孩子家长查沟通单返 409',
    );

    const pgNoteSecret = 'PG真库家校沟通单密文测试：青禾今天课堂发言非常积极。';
    const pgReplySecret = 'PG真库家长回复密文测试：收到李老师的肯定，我们在家多鼓励！';

    const noteCreateRes = await callHttp('POST', '/notes', {
      token: teacher1Token,
      purpose: Purpose.growth,
      body: { student_id: 's1', kind: 'praise', text: pgNoteSecret },
    });
    assert.equal(noteCreateRes.status, 201);
    const noteId = noteCreateRes.body.id as string;
    createdNoteIds.push(noteId);

    // 跨家庭已绑定家长（绑定 s2 的 tempParentS2）越权读取/回复 s1 沟通单 -> 403 + deny
    assert.equal(
      (await callHttp('GET', '/notes?student_id=s1', { token: parentS2Token, purpose: Purpose.growth })).status,
      403,
    );
    assert.equal(
      (
        await callHttp('POST', `/notes/${noteId}/reply`, {
          token: parentS2Token,
          purpose: Purpose.growth,
          body: { text: '跨家庭回复尝试' },
        })
      ).status,
      403,
    );

    // 跨班/跨校班主任发单与查单 -> 403 + deny
    for (const badTk of [teacher2Token, tc99Token]) {
      assert.equal(
        (
          await callHttp('POST', '/notes', {
            token: badTk,
            purpose: Purpose.growth,
            body: { student_id: 's1', kind: 'care', text: '越权发单' },
          })
        ).status,
        403,
      );
      assert.equal(
        (await callHttp('GET', '/notes?student_id=s1', { token: badTk, purpose: Purpose.growth })).status,
        403,
      );
    }

    // guardianSummary.notes_unread 反映新建待回复沟通单，家长回复后减 1
    const sumBefore = await callHttp('GET', '/guardian/summary', { token: parent1Token, purpose: Purpose.growth });
    assert.equal(sumBefore.status, 200);
    const unreadBefore = sumBefore.body.notes_unread as number;
    assert.ok(unreadBefore >= 1);

    const noteReplyRes = await callHttp('POST', `/notes/${noteId}/reply`, {
      token: parent1Token,
      purpose: Purpose.growth,
      body: { text: pgReplySecret },
    });
    assert.equal(noteReplyRes.status, 200);
    assert.equal(noteReplyRes.body.reply.text, pgReplySecret);

    const sumAfter = await callHttp('GET', '/guardian/summary', { token: parent1Token, purpose: Purpose.growth });
    assert.equal(sumAfter.body.notes_unread, unreadBefore - 1, '家长回复后 guardianSummary.notes_unread 必须减 1');

    // 核查 PG 沟通单与回复密文零明文，并实测跨记录搬运密文经 ProblemFilter 返 500 脱敏（绝不返 422 或泄露 OpenSSL/SQL）
    {
      const c = await ownerPool.connect();
      try {
        await c.query('BEGIN');
        await c.query(`SELECT set_config('app.tenant_id', 'tenant-demo', true)`);
        const nRow = (
          await c.query(
            `SELECT content_ciphertext, content_iv, content_tag FROM app_runtime.home_school_notes WHERE tenant_id = 'tenant-demo' AND id = $1`,
            [noteId],
          )
        ).rows[0];
        const rRow = (
          await c.query(
            `SELECT body_ciphertext, body_iv, body_tag FROM app_runtime.home_school_note_replies WHERE tenant_id = 'tenant-demo' AND note_id = $1 ORDER BY seq DESC LIMIT 1`,
            [noteId],
          )
        ).rows[0];
        assert.notEqual(nRow.content_ciphertext, pgNoteSecret);
        assert.equal(String(nRow.content_ciphertext).includes(pgNoteSecret), false);
        assert.notEqual(rRow.body_ciphertext, pgReplySecret);
        assert.equal(String(rRow.body_ciphertext).includes(pgReplySecret), false);

        // 备份并将 no2（s3）的密文覆盖到 noteId（s1）上
        const no2Row = (
          await c.query(
            `SELECT content_ciphertext, content_iv, content_tag FROM app_runtime.home_school_notes WHERE tenant_id = 'tenant-demo' AND id = 'no2'`,
          )
        ).rows[0];
        await c.query(
          `UPDATE app_runtime.home_school_notes
              SET content_ciphertext = $2, content_iv = $3, content_tag = $4
            WHERE tenant_id = 'tenant-demo' AND id = $1`,
          [noteId, no2Row.content_ciphertext, no2Row.content_iv, no2Row.content_tag],
        );
        await c.query('COMMIT');

        const tamperedGet = await callHttp('GET', '/notes', { token: parent1Token, purpose: Purpose.growth });
        assert.equal(tamperedGet.status, 500, '跨记录密文移植必须触发 500 而非 422');
        assert.equal(tamperedGet.body.code, 'INTERNAL');
        assert.equal(tamperedGet.body.title, 'Internal error');
        assert.doesNotMatch(JSON.stringify(tamperedGet.body), /authenticate|cipher|postgres|home_school_notes/i);

        // 还原真实密文
        await c.query('BEGIN');
        await c.query(`SELECT set_config('app.tenant_id', 'tenant-demo', true)`);
        await c.query(
          `UPDATE app_runtime.home_school_notes
              SET content_ciphertext = $2, content_iv = $3, content_tag = $4
            WHERE tenant_id = 'tenant-demo' AND id = $1`,
          [noteId, nRow.content_ciphertext, nRow.content_iv, nRow.content_tag],
        );
        await c.query('COMMIT');
      } finally {
        c.release();
      }
    }

    // 3) 班级推送（#96–#97）：新建 PG 内容三审发布 -> classPush -> homeGet.from_teacher 实时可见 + classPushList 完读数联动
    const createCnt = await callHttp('POST', '/contents', {
      token: psy1Token,
      body: {
        channel: 'learning',
        type: 'article',
        title: 'M9真库联调晚自习专注力番茄钟法',
        summary: '二十五分钟专注加五分钟起身活动',
        body: '把大作业拆成二十五分钟一段，做完一段站起来看看窗外，效率比连坐两小时更高。',
        source: '云岭青心内容组',
        author: '周老师',
        license: '自有内容',
      },
    });
    assert.equal(createCnt.status, 201);
    const pgCntId = createCnt.body.id as string;
    createdContentIds.push(pgCntId);

    for (let s = 0; s < 2; s += 1) {
      const r = await callHttp('POST', `/contents/${pgCntId}/review`, {
        token: opsToken,
        body: { result: 'pass' },
      });
      assert.equal(r.status, 200);
    }

    for (const crossTk of [teacher2Token, tc99Token, psy2Token]) {
      assert.equal(
        (await callHttp('POST', '/classes/c1/pushes', { token: crossTk, purpose: Purpose.growth, body: { content_id: pgCntId } })).status,
        403,
      );
      assert.equal(
        (await callHttp('GET', '/classes/c1/pushes', { token: crossTk, purpose: Purpose.growth })).status,
        403,
      );
    }

    const pushPg = await callHttp('POST', '/classes/c1/pushes', {
      token: teacher1Token,
      purpose: Purpose.growth,
      body: { content_id: pgCntId, message: '今晚写作业可以试试这个方法' },
    });
    assert.equal(pushPg.status, 201);
    createdPushIds.push(pushPg.body.id as string);

    const homePg = await callHttp('GET', '/home', { token: stu1Token, purpose: Purpose.growth });
    assert.equal(homePg.status, 200);
    assert.equal(homePg.body.from_teacher[0]?.content?.id, pgCntId, '学生首页 from_teacher 必须实时直读 PG 新推送内容');
    assert.equal(homePg.body.from_teacher[0]?.completed_count, undefined);

    await callHttp('POST', `/contents/${pgCntId}/complete`, { token: stu1Token });
    const pushListPg = await callHttp('GET', '/classes/c1/pushes', { token: teacher1Token, purpose: Purpose.growth });
    assert.equal(pushListPg.status, 200);
    assert.equal(
      pushListPg.body.find((x: any) => x.id === pushPg.body.id)?.completed_count,
      1,
      '学生完读后 classPushList 必须从 PG 统计到 completed_count=1',
    );

    // 4) 跟进回访（#98 followUps）：真库观察记录 + 个案支持计划聚合与跨班/跨校隔离
    const obsRes = await callHttp('POST', '/observations', {
      token: teacher1Token,
      purpose: Purpose.growth,
      body: {
        student_id: 's9',
        scene: 'break',
        dimensions: ['emotion'],
        note: 'M9真库回访联调：约定三天后再找禾木聊聊',
        next_step: 'talk_again',
      },
    });
    assert.equal(obsRes.status, 201);
    createdObsIds.push(obsRes.body.id as string);

    const fuTeacher1 = await callHttp('GET', '/follow-ups', { token: teacher1Token, purpose: Purpose.crisis });
    assert.equal(fuTeacher1.status, 200);
    assert.ok(fuTeacher1.body.some((f: any) => f.id === `fu-${obsRes.body.id}` && f.from === 'talk'));

    const fuPsy1 = await callHttp('GET', '/follow-ups', { token: psy1Token, purpose: Purpose.crisis });
    assert.equal(fuPsy1.status, 200);
    assert.ok(fuPsy1.body.some((f: any) => f.from === 'case_plan'));

    for (const isoTk of [teacher2Token, tc99Token, psy2Token]) {
      const isoRes = await callHttp('GET', '/follow-ups', { token: isoTk, purpose: Purpose.crisis });
      assert.equal(isoRes.status, 200);
      assert.equal(isoRes.body.length, 0, '跨班/跨校老师查 follow-ups 必须严格隔离为 0 条');
    }

    // 5) 审计完整性、app_runtime.events 零双写、yunling_app 跨租户 FORCE RLS 0 行、追加只读表 42501
    const auditRes = await callHttp('GET', '/audit/events?limit=80', {
      token: auditToken,
      purpose: Purpose.audit,
    });
    assert.equal(auditRes.status, 200);
    const auditStr = JSON.stringify(auditRes.body);
    assert.equal(auditStr.includes(pgApptSecretNote), false);
    assert.equal(auditStr.includes(pgNoteSecret), false);
    assert.equal(auditStr.includes(pgReplySecret), false);
    assert.ok(auditRes.body.items.some((e: any) => e.result === 'deny' && e.actor_id));

    {
      const c = await appPool.connect();
      try {
        await c.query('BEGIN');
        await c.query(`SELECT set_config('app.tenant_id', 'tenant-demo', true)`);
        const afterEventsCount = (await c.query(`SELECT count(*)::int AS n FROM app_runtime.events`)).rows[0].n;
        assert.equal(afterEventsCount, initialEventsCount, '阶段九全部 11 路由严禁向 app_runtime.events 双写任何事件');
        await c.query('COMMIT');
      } finally {
        c.release();
      }
    }

    // 追加只读表与禁删表对 yunling_app 抛 42501
    for (const [sql, label] of [
      [`UPDATE app_runtime.home_school_note_replies SET guardian_id = 'tamper'`, 'UPDATE home_school_note_replies'],
      [`DELETE FROM app_runtime.home_school_note_replies`, 'DELETE home_school_note_replies'],
      [`UPDATE app_runtime.class_pushes SET teacher_name = 'tamper'`, 'UPDATE class_pushes'],
      [`DELETE FROM app_runtime.class_pushes`, 'DELETE class_pushes'],
      [`DELETE FROM app_runtime.appointment_slots`, 'DELETE appointment_slots'],
      [`DELETE FROM app_runtime.appointments`, 'DELETE appointments'],
      [`DELETE FROM app_runtime.home_school_notes`, 'DELETE home_school_notes'],
    ] as const) {
      await assert.rejects(
        () => appPool.query(sql),
        (err: any) => err?.code === '42501',
        `${label} 必须对 yunling_app 拒绝并返回 42501`,
      );
    }

    // yunling_app 切换至其他租户查询/更新 tenant-demo 的 0016 全表必须全部为 0 行
    {
      const setupOwner = await ownerPool.connect();
      try {
        await setupOwner.query(`SELECT set_config('app.tenant_id', $1, false)`, [tempTenant]);
        await setupOwner.query(
          `INSERT INTO iam.tenant (id, type, name, status) VALUES ($1, 'school', 'M9-RLS-Iso', 'active') ON CONFLICT (id) DO NOTHING`,
          [tempTenant],
        );
      } finally {
        setupOwner.release();
      }

      const rls = await appPool.connect();
      try {
        await rls.query('BEGIN');
        await rls.query(`SELECT set_config('app.tenant_id', $1, true)`, [tempTenant]);
        for (const tbl of [
          'appointment_slots',
          'appointments',
          'home_school_notes',
          'home_school_note_replies',
          'class_pushes',
        ]) {
          const sel = await rls.query(`SELECT 1 FROM app_runtime.${tbl} WHERE tenant_id = 'tenant-demo'`);
          assert.equal(sel.rowCount, 0, `FORCE RLS 跨租户 SELECT ${tbl} 必须为 0 行`);
        }
        assert.equal(
          (await rls.query(`UPDATE app_runtime.appointment_slots SET available = false WHERE id = $1`, [tempSlotId])).rowCount,
          0,
        );
        assert.equal(
          (await rls.query(`UPDATE app_runtime.home_school_notes SET read_at = now() WHERE id = $1`, [noteId])).rowCount,
          0,
        );
        await rls.query('ROLLBACK');
      } finally {
        rls.release();
      }
    }
  } finally {
    const clean = await ownerPool.connect().catch(() => null);
    if (clean) {
      try {
        await clean.query('BEGIN');
        await clean.query(`SELECT set_config('app.tenant_id', 'tenant-demo', true)`);
        for (const aid of createdApptIds) {
          await clean.query(`DELETE FROM app_runtime.appointments WHERE tenant_id = 'tenant-demo' AND id = $1`, [aid]);
        }
        await clean.query(`DELETE FROM app_runtime.appointment_slots WHERE tenant_id = 'tenant-demo' AND id = $1`, [tempSlotId]);
        for (const nid of createdNoteIds) {
          await clean.query(`DELETE FROM app_runtime.home_school_note_replies WHERE tenant_id = 'tenant-demo' AND note_id = $1`, [nid]);
          await clean.query(`DELETE FROM app_runtime.home_school_notes WHERE tenant_id = 'tenant-demo' AND id = $1`, [nid]);
        }
        for (const pid of createdPushIds) {
          await clean.query(`DELETE FROM app_runtime.class_pushes WHERE tenant_id = 'tenant-demo' AND id = $1`, [pid]);
        }
        for (const cid of createdContentIds) {
          await clean.query(`DELETE FROM app_runtime.content_completions WHERE tenant_id = 'tenant-demo' AND content_id = $1`, [cid]);
          await clean.query(`DELETE FROM app_runtime.content_review_logs WHERE tenant_id = 'tenant-demo' AND content_id = $1`, [cid]);
          await clean.query(`DELETE FROM app_runtime.contents WHERE tenant_id = 'tenant-demo' AND id = $1`, [cid]);
        }
        for (const oid of createdObsIds) {
          await clean.query(`DELETE FROM app_runtime.safety_observations WHERE tenant_id = 'tenant-demo' AND id = $1`, [oid]);
        }
        await clean.query(
          `DELETE FROM app_runtime.passport_records WHERE tenant_id = 'tenant-demo' AND source_ref_id = 'activity:m9-r1-race'`,
        );
        await clean.query(
          `DELETE FROM app_runtime.notifications WHERE tenant_id = 'tenant-demo' AND kind IN ('appointment', 'note', 'content') AND id NOT LIKE 'n-seed-%'`,
        );
        await clean.query(
          `DELETE FROM app_runtime.guardian_links WHERE tenant_id = 'tenant-demo' AND guardian_account = $1`,
          [tempParentS2],
        );
        for (const acc of [...tempStudentAccounts, tempCrossClassTeacher, tempParentS2]) {
          await clean.query(`DELETE FROM app_runtime.refresh_tokens WHERE tenant_id = 'tenant-demo' AND account = $1`, [acc]);
          await clean.query(`DELETE FROM app_runtime.identity_accounts WHERE tenant_id = 'tenant-demo' AND account = $1`, [acc]);
          await clean.query(`DELETE FROM app_runtime.directory_users WHERE tenant_id = 'tenant-demo' AND account = $1`, [acc]);
        }
        await clean.query(`SELECT set_config('app.tenant_id', $1, true)`, [tempTenant]);
        await clean.query(`DELETE FROM iam.tenant WHERE id = $1`, [tempTenant]);
        await clean.query('COMMIT');
      } catch {
        await clean.query('ROLLBACK').catch(() => undefined);
      } finally {
        clean.release();
      }
    }
    await app.close();
    await appPool.end();
    await ownerPool.end();
  }
});
