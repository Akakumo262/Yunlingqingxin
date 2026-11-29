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
import { PublishedKnowledgeRetriever } from '../ai-companion/ai-companion.service';
import { ContentCareerRepository } from '../content-career/content-career.repository';
import { ContentCareerService } from '../content-career/content-career.service';
import { IdentityDailyRepository, IdentityDailyService } from '../identity-daily/identity-daily.service';
import { PlansActivitiesRepository } from './plans-activities.repository';
import { PlansActivitiesService } from './plans-activities.service';

const MASTER_KEY = 'plans-activities-unit-key-32b-ok!!';

function buildOfflineHarness() {
  const crypto = new CryptoEnvelopeService(MASTER_KEY);
  const directory = new DirectoryRepository(null, crypto);
  const notifications = new NotificationService(null);
  const passportStamp = new PassportStampService(null, crypto);
  const audit = new AuditService(null, crypto);

  const contentRepo = new ContentCareerRepository(null);
  const repo = new PlansActivitiesRepository(null, crypto);

  let contentService!: ContentCareerService;
  const service = new PlansActivitiesService(repo, audit, {
    directory,
    notifications,
    passportStamp,
    markContentCompleted: async (ctx, uid, cid) => {
      await contentService.markCompletedInternal(ctx, uid, cid);
    },
    guardianUserIdsFor: async (_ctx, sid) => (sid === 's1' ? ['g1'] : []),
  });

  contentService = new ContentCareerService(contentRepo, audit, {
    directory,
    passportStamp,
    searchActivities: (actor, q) => service.searchActivitiesForActor(actor, q),
  });

  const identityRepo = new IdentityDailyRepository(null, crypto, directory, passportStamp, notifications);
  const identityService = new IdentityDailyService(identityRepo, audit, {
    recommendContentsForHome: (ctx, user) => contentService.recommendForHome(ctx, user),
    listParentCourses: (ctx, user) => contentService.listParentCourses(ctx, user),
    getPlansActivitiesForHome: (ctx, user) => service.getHomeSnapshot(ctx, user),
  });

  const retriever = new PublishedKnowledgeRetriever({
    listPublishedContents: (ctx, forStudent) => contentService.listPublishedContentsForKnowledge(ctx, forStudent),
    listCareerCards: (ctx) => contentService.listCareerCardsForKnowledge(ctx),
    listPublishedActivities: (ctx) => service.listActivitiesForKnowledge(ctx),
  });

  return {
    crypto,
    directory,
    notifications,
    passportStamp,
    audit,
    contentRepo,
    contentService,
    identityService,
    retriever,
    repo,
    service,
  };
}

// 1. 离线全链路：计划加入/退出/打卡联动完读/完成计划盖章/小行动幂等、活动并发防超卖 409、密文反思无明文 + 跨记录 AAD 移植拒绝、见证幂等与跨班/跨校 ABAC 403+deny、跨租户空目录不穿透
test('offline: plans, micro-actions, concurrency-safe signups, AAD reflection encryption, idempotent witness, ABAC 403+deny, and cross-tenant isolation', async () => {
  const h = buildOfflineHarness();
  const P = Purpose.growth;

  // ── A. 学习计划（#68–#71）与今日小行动（#72） ──
  const plansRes = await h.service.handle('planList', { purpose: P, params: {}, query: {} }, 'student01');
  assert.equal(plansRes.status, 200);
  const plans = plansRes.body as any[];
  assert.equal(plans.length, fixtures.PLANS.length);
  assert.doesNotMatch(JSON.stringify(plans), /streak|连续/);

  // 未加入计划打卡返 409 CONFLICT
  const unjoinedStep = await h.service.handle(
    'planStepDone',
    { purpose: P, params: { id: 'pl2', day: '1' }, query: {} },
    'student01',
  );
  assert.equal(unjoinedStep.status, 409);
  assert.equal((unjoinedStep.body as any).code, 'CONFLICT');

  // 加入 pl2（幂等）+ 非法 day 边界 422
  const joinRes = await h.service.handle('planJoin', { purpose: P, params: { id: 'pl2' }, query: {} }, 'student01');
  assert.equal(joinRes.status, 200);
  assert.equal((joinRes.body as any).joined, true);
  const joinCountAfter1 = (joinRes.body as any).joined_count;
  const joinAgain = await h.service.handle('planJoin', { purpose: P, params: { id: 'pl2' }, query: {} }, 'student01');
  assert.equal((joinAgain.body as any).joined_count, joinCountAfter1, '重复加入计划不得重复累加人数');

  for (const badDay of ['0', '8', 'abc', '-1']) {
    const badRes = await h.service.handle(
      'planStepDone',
      { purpose: P, params: { id: 'pl2', day: badDay }, query: {} },
      'student01',
    );
    assert.equal(badRes.status, 422, `非法 day=${badDay} 必须返 422`);
  }

  // 完成 pl2 第 1 天（关联 lrn01）-> 自动联动 ContentCareerRepository 完读
  const step1Res = await h.service.handle(
    'planStepDone',
    { purpose: P, params: { id: 'pl2', day: '1' }, query: {} },
    'student01',
  );
  assert.equal(step1Res.status, 200);
  assert.deepEqual((step1Res.body as any).done_days, [1]);

  const lrn01Detail = await h.contentService.handle('contentGet', { params: { id: 'lrn01' }, query: {} }, 'student01');
  assert.equal(lrn01Detail.status, 200);
  assert.equal((lrn01Detail.body as any).completed, true, '计划步骤关联的 content_id 必须联动标记已读');

  // 首页实时反映正在进行的计划 pl2
  const homeMidPlan = await h.identityService.handle('homeGet', { purpose: P, params: {}, query: {} }, 'student01');
  assert.equal(homeMidPlan.status, 200);
  assert.equal((homeMidPlan.body as any).plan.id, 'pl2');
  assert.equal((homeMidPlan.body as any).plan.done_today, true);

  // 完成整个计划（第 2..7 天）-> 成长护照盖章，且重复打卡第 7 天不重复盖章
  const stampsBeforePlanFinish = (await h.passportStamp.getPassport({ tenantId: 'tenant-demo' }, 's1')).stamps.reduce(
    (sum, s) => sum + s.count,
    0,
  );
  for (let d = 2; d <= 7; d += 1) {
    const r = await h.service.handle(
      'planStepDone',
      { purpose: P, params: { id: 'pl2', day: String(d) }, query: {} },
      'student01',
    );
    assert.equal(r.status, 200);
  }
  await h.service.handle('planStepDone', { purpose: P, params: { id: 'pl2', day: '7' }, query: {} }, 'student01');
  const passportAfterPlan = await h.passportStamp.getPassport({ tenantId: 'tenant-demo' }, 's1');
  const stampsAfterPlanFinish = passportAfterPlan.stamps.reduce((sum, s) => sum + s.count, 0);
  assert.equal(stampsAfterPlanFinish, stampsBeforePlanFinish + 1, '完成整个计划应精确盖章 1 次');
  assert.ok(passportAfterPlan.records.some((r) => r.title === '完成了“七天搞定错题本”' && r.source === 'action'));

  // 退出计划（随时可退）
  const quitRes = await h.service.handle('planQuit', { purpose: P, params: { id: 'pl2' }, query: {} }, 'student01');
  assert.equal(quitRes.status, 200);
  assert.equal((quitRes.body as any).joined, false);
  assert.deepEqual((quitRes.body as any).done_days, []);

  // 小行动：过期 ID 返 409；当日 ID 幂等落库并盖章 1 次
  const expiredMa = await h.service.handle(
    'microActionDone',
    { purpose: P, params: { id: 'ma999' }, query: {} },
    'student01',
  );
  assert.equal(expiredMa.status, 409);

  const todayActionId = (homeMidPlan.body as any).micro_action.id as string;
  const stampsBeforeMa = (await h.passportStamp.getPassport({ tenantId: 'tenant-demo' }, 's1')).stamps.reduce(
    (sum, s) => sum + s.count,
    0,
  );
  const ma1 = await h.service.handle(
    'microActionDone',
    { purpose: P, params: { id: todayActionId }, query: {} },
    'student01',
  );
  const ma2 = await h.service.handle(
    'microActionDone',
    { purpose: P, params: { id: todayActionId }, query: {} },
    'student01',
  );
  assert.equal(ma1.status, 200);
  assert.equal((ma1.body as any).done, true);
  assert.equal(ma2.status, 200);
  const stampsAfterMa = (await h.passportStamp.getPassport({ tenantId: 'tenant-demo' }, 's1')).stamps.reduce(
    (sum, s) => sum + s.count,
    0,
  );
  assert.equal(stampsAfterMa, stampsBeforeMa + 1, '重复点击今日小行动不得重复盖章');
  const homeAfterMa = await h.identityService.handle('homeGet', { purpose: P, params: {}, query: {} }, 'student01');
  assert.equal((homeAfterMa.body as any).micro_action.done, true);

  // ── B. 活动并发防超卖（capacity=1 并发抢报）、取消释放名额、密文反思 AAD 防移植、见证幂等 ──
  // 非授权角色建活动返 403 + deny；校内老师伪造 committee 类型返 403 + deny
  const stuCreateDeny = await h.service.handle(
    'activityCreate',
    {
      params: {},
      query: {},
      body: {
        edu: 'physical',
        title: '越权创建活动',
        intro: '测试',
        place: '操场',
        start_at: new Date(Date.now() + 86_400_000).toISOString(),
        end_at: new Date(Date.now() + 90_000_000).toISOString(),
        capacity: 10,
      },
      requestId: 'req-stu-create-deny',
    },
    'student01',
  );
  assert.equal(stuCreateDeny.status, 403);

  const teacherSpoofCmtDeny = await h.service.handle(
    'activityCreate',
    {
      params: {},
      query: {},
      body: {
        edu: 'moral',
        title: '伪造团委活动',
        intro: '测试',
        place: '礼堂',
        organizer_type: 'committee',
        start_at: new Date(Date.now() + 86_400_000).toISOString(),
        end_at: new Date(Date.now() + 90_000_000).toISOString(),
        capacity: 10,
      },
      requestId: 'req-spoof-cmt-deny',
    },
    'teacher01',
  );
  assert.equal(teacherSpoofCmtDeny.status, 403);

  // teacher01 发布名额仅 1 人的活动，并发让 student01 与 student02 抢报 -> 精确 1 成功 200、1 满额 409
  const createdActRes = await h.service.handle(
    'activityCreate',
    {
      params: {},
      query: {},
      body: {
        edu: 'labor',
        title: '温室育苗微实践',
        intro: '限额一人的育苗观察体验',
        place: '生物园温室',
        start_at: new Date(Date.now() + 2 * 86_400_000).toISOString(),
        end_at: new Date(Date.now() + 2 * 86_400_000 + 7_200_000).toISOString(),
        capacity: 1,
      },
    },
    'teacher01',
  );
  assert.equal(createdActRes.status, 201);
  const limitedActId = (createdActRes.body as any).id as string;
  const checkInCode = (createdActRes.body as any).check_in_code as string;
  assert.ok(checkInCode && checkInCode.length === 4);

  const concurrentResults = await Promise.all([
    h.service.handle('activitySignup', { purpose: P, params: { id: limitedActId }, query: {} }, 'student01'),
    h.service.handle('activitySignup', { purpose: P, params: { id: limitedActId }, query: {} }, 'student02'),
  ]);
  const statuses = concurrentResults.map((r) => r.status).sort();
  assert.deepEqual(statuses, [200, 409], '名额为 1 时并发报名必须精确 1 成功 200、1 满员 409');

  const winnerAccount = concurrentResults[0].status === 200 ? 'student01' : 'student02';
  const loserAccount = winnerAccount === 'student01' ? 'student02' : 'student01';

  // 赢家取消报名 -> 原子释放名额 -> 另一位同学成功报名
  const cancelRes = await h.service.handle(
    'activityCancel',
    { purpose: P, params: { id: limitedActId }, query: {} },
    winnerAccount,
  );
  assert.equal(cancelRes.status, 200);
  assert.equal((cancelRes.body as any).signed_count, 0);

  const retrySignup = await h.service.handle(
    'activitySignup',
    { purpose: P, params: { id: limitedActId }, query: {} },
    loserAccount,
  );
  assert.equal(retrySignup.status, 200);
  assert.equal((retrySignup.body as any).signed_count, 1);

  // 已结束活动（a16）严禁报名 -> 409
  const endedSignup = await h.service.handle(
    'activitySignup',
    { purpose: P, params: { id: 'a16' }, query: {} },
    'student01',
  );
  assert.equal(endedSignup.status, 409);

  // 报名 a01 -> 签到 -> 加密反思 -> 见证幂等 -> 跨记录 AAD 移植验签失败
  await h.service.handle('activitySignup', { purpose: P, params: { id: 'a01' }, query: {} }, 'student01');
  const a01Code = ((await h.service.handle('activityGet', { params: { id: 'a01' }, query: {} }, 'teacher01')).body as any)
    .check_in_code as string;
  assert.equal(
    (await h.service.handle('activityGet', { params: { id: 'a01' }, query: {} }, 'student01')).body &&
      ((await h.service.handle('activityGet', { params: { id: 'a01' }, query: {} }, 'student01')).body as any)
        .check_in_code,
    undefined,
    '学生端严禁泄露签到码',
  );
  assert.equal(
    (
      await h.service.handle(
        'activityGet',
        { params: { id: 'a01' }, query: {}, requestId: 'req-cross-school-get' },
        'teacher02',
      )
    ).status,
    403,
    '跨校教师访问 o-s1 校内活动详情应返 403',
  );

  // 未签到直接反思返 409；未签到见证返 409
  assert.equal(
    (
      await h.service.handle(
        'activityReflect',
        { purpose: P, params: { id: 'a01' }, query: {}, body: { text: '未签到反思' } },
        'student01',
      )
    ).status,
    409,
  );
  assert.equal(
    (
      await h.service.handle(
        'activityWitness',
        { purpose: P, params: { id: 'a01' }, query: {}, body: { student_id: 's1' } },
        'teacher01',
      )
    ).status,
    409,
  );

  // 签到（重复签到幂等）
  const ci1 = await h.service.handle(
    'activityCheckIn',
    { purpose: P, params: { id: 'a01' }, query: {}, body: { code: a01Code } },
    'student01',
  );
  const ci2 = await h.service.handle(
    'activityCheckIn',
    { purpose: P, params: { id: 'a01' }, query: {}, body: { code: a01Code } },
    'student01',
  );
  assert.equal(ci1.status, 200);
  assert.equal((ci1.body as any).my_status, 'checked_in');
  assert.equal(ci2.status, 200);

  const secretReflection = '离线密文反思核验：今天把整垅小白菜浇透了，泥巴沾满鞋也很开心_OFFLINE_SEC';
  const reflRes = await h.service.handle(
    'activityReflect',
    { purpose: P, params: { id: 'a01' }, query: {}, body: { text: secretReflection }, requestId: 'req-refl-1' },
    'student01',
  );
  assert.equal(reflRes.status, 200);
  assert.equal((reflRes.body as any).my_reflection, secretReflection);

  const rawS1Signup = h.repo.inspectRawMemorySignup('tenant-demo', 'a01', 's1');
  assert.ok(rawS1Signup && rawS1Signup.reflection_ciphertext);
  assert.notEqual(rawS1Signup.reflection_ciphertext, secretReflection);
  assert.equal(rawS1Signup.reflection_ciphertext.includes(secretReflection), false);
  assert.equal('reflection' in rawS1Signup, false, '底层存储对象严禁含明文 reflection 属性');

  // 跨记录密文移植（将 s1 的密文搬运到同活动已报名学生 s2 记录上）-> GCM AAD 验签必须拒绝并抛异常
  h.repo.overwriteRawMemoryEnvelopeForTest('tenant-demo', 'a01', 's2', {
    ciphertext: rawS1Signup.reflection_ciphertext!,
    iv: rawS1Signup.reflection_iv!,
    tag: rawS1Signup.reflection_tag!,
    keyVersion: rawS1Signup.key_version,
  });
  await assert.rejects(
    () => h.service.handle('activityGet', { params: { id: 'a01' }, query: {} }, 'student02'),
    /Unsupported state or unable to authenticate data/i,
    '跨学生移植反思密文必须被 CryptoEnvelopeService AAD 拒绝解密',
  );
  // 还原 s2 空白密文以便后续名单正常读取
  h.repo.overwriteRawMemoryEnvelopeForTest('tenant-demo', 'a01', 's2', {
    ciphertext: null as any,
    iv: null as any,
    tag: null as any,
  });

  // ── C. 跨校/跨班 ABAC 拒绝访问（roster / witness 403 + deny 审计）与见证幂等 ──
  // 跨校班主任 teacher02（o-s2/c2）与跨校心理教师 psy02（o-s2）访问 a01 名单和见证全部 403
  for (const crossAcc of ['teacher02', 'psy02', 'cmt01']) {
    const rDeny = await h.service.handle(
      'activityRoster',
      { purpose: P, params: { id: 'a01' }, query: {}, requestId: `req-roster-deny-${crossAcc}` },
      crossAcc,
    );
    assert.equal(rDeny.status, 403, `${crossAcc} 查看 o-s1 学校活动名单必须返 403`);
    const wDeny = await h.service.handle(
      'activityWitness',
      { purpose: P, params: { id: 'a01' }, query: {}, body: { student_id: 's1' }, requestId: `req-wit-deny-${crossAcc}` },
      crossAcc,
    );
    assert.equal(wDeny.status, 403, `${crossAcc} 见证 o-s1 学生必须返 403`);
  }

  // 同校不同班班主任（注入 o-s1 下 c-other 班主任）访问 c1 活动名单与见证 s1 同样返 403 + deny
  (h.directory as any).usersMem.get('tenant-demo').push({
    tenant_id: 'tenant-demo',
    id: 't-same-school-other-class',
    account: 'teacher_c99',
    name: '赵老师',
    roles: [Role.headTeacher],
    purposes: [Purpose.growth, Purpose.crisis],
    school_id: 'o-s1',
    school_name: '云岭演示中学',
    class_id: 'c99',
    class_name: '八年级（9）班',
    status: 'active',
  });
  const sameSchoolOtherClassRoster = await h.service.handle(
    'activityRoster',
    { purpose: P, params: { id: 'a01' }, query: {}, requestId: 'req-c99-roster-deny' },
    'teacher_c99',
  );
  assert.equal(sameSchoolOtherClassRoster.status, 403, '同校跨班班主任查看非本班活动名单必须返 403');
  const sameSchoolOtherClassWitness = await h.service.handle(
    'activityWitness',
    { purpose: P, params: { id: 'a01' }, query: {}, body: { student_id: 's1' }, requestId: 'req-c99-witness-deny' },
    'teacher_c99',
  );
  assert.equal(sameSchoolOtherClassWitness.status, 403, '同校跨班班主任见证外班学生必须返 403');

  // 本班班主任 teacher01 见证 s1（连续调用 2 次幂等：含角色称呼“李老师（班主任）”、印章不重复累加、通知不重复刷屏）
  const unreadBeforeWitness = await h.notifications.unreadCount({ tenantId: 'tenant-demo' }, 's1');
  const stampsBeforeWitness = (await h.passportStamp.getPassport({ tenantId: 'tenant-demo' }, 's1')).stamps.reduce(
    (sum, s) => sum + s.count,
    0,
  );
  const wit1 = await h.service.handle(
    'activityWitness',
    { purpose: P, params: { id: 'a01' }, query: {}, body: { student_id: 's1' } },
    'teacher01',
  );
  const wit2 = await h.service.handle(
    'activityWitness',
    { purpose: P, params: { id: 'a01' }, query: {}, body: { student_id: 's1' } },
    'teacher01',
  );
  assert.equal(wit1.status, 200);
  assert.equal(wit2.status, 200);
  const passportAfterWitness = await h.passportStamp.getPassport({ tenantId: 'tenant-demo' }, 's1');
  const a01PassportRec = passportAfterWitness.records.find((r) => r.title === '校园菜地开垦日' && r.source === 'activity');
  assert.ok(a01PassportRec);
  assert.equal(a01PassportRec.witness, '李老师（班主任）');
  assert.equal(a01PassportRec.reflection, secretReflection);
  assert.equal(
    passportAfterWitness.stamps.reduce((sum, s) => sum + s.count, 0),
    stampsBeforeWitness,
    '已通过反思盖章的活动见证后不得重复增加印记数',
  );
  assert.equal(
    await h.notifications.unreadCount({ tenantId: 'tenant-demo' }, 's1'),
    unreadBeforeWitness + 1,
    '重复见证不得重复发送站内通知',
  );

  // 审计核验：存在 deny 记录，且审计流中零明文反思泄露
  const auditPage = await h.audit.listPersistent({ tenantId: 'tenant-demo' }, { limit: 100 });
  assert.ok(auditPage.items.some((e) => e.result === 'deny' && e.actor_id === 't5'));
  assert.ok(auditPage.items.some((e) => e.result === 'deny' && e.actor_id === 't-same-school-other-class'));
  assert.equal(JSON.stringify(auditPage).includes(secretReflection), false, '审计记录严禁包含学生明文活动反思');

  // ── D. searchAll / AI PublishedKnowledgeRetriever 读取真实新发活动 + 空目录跨租户零穿透 ──
  const searchNew = await h.contentService.handle(
    'searchAll',
    { params: {}, query: { q: '温室育苗' } },
    'student01',
  );
  assert.equal(searchNew.status, 200);
  assert.ok((searchNew.body as any).activities.some((a: any) => a.id === limitedActId && a.title === '温室育苗微实践'));

  const aiHitNewAct = await h.retriever.retrieve({ tenantId: 'tenant-demo', userId: 's1' }, '温室育苗微实践去哪里参加', true);
  assert.equal(aiHitNewAct.grounded, true);
  assert.ok(aiHitNewAct.sources.some((s) => s.content_id === limitedActId));

  const aiEmptyTenant = await h.retriever.retrieve({ tenantId: 'tenant-empty-m8' }, '周末有什么活动可以报名', true);
  assert.equal(aiEmptyTenant.grounded, false);
  assert.equal(aiEmptyTenant.sources.length, 0);
  assert.equal((await h.repo.listActivities({ tenantId: 'tenant-empty-m8' })).length, 0);
  assert.equal((await h.repo.listPlansWithUserState({ tenantId: 'tenant-empty-m8' }, 's1', '2026-11-29')).length, 0);
});

// 2. PostgreSQL 16 真库端到端：14 路由闭环、FOR UPDATE 并发抢报防超卖 409、零明文列与 AAD 篡改 500 脱敏、homeGet/searchAll/AI 权威直读、yunling_app 跨租户 FORCE RLS 0 行、activity_witness_logs 禁删改 42501、events 零双写
test('PostgreSQL E2E: plans & activities 14 routes enforce FOR UPDATE anti-oversell, AAD ciphertext, passport witness, FORCE RLS, append-only witness logs (42501), and 0 events dual-write', async () => {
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

  const createdActivityIds: string[] = [];
  const tempStudentAccounts = ['m8_conc_s10', 'm8_conc_s11', 'm8_conc_s12', 'm8_conc_s13'];
  const tempStudentIds = ['s10', 's11', 's12', 's13'];
  const tempCrossClassTeacher = 'm8_teacher_c99';
  const tempTenant = 'tenant-m8-rls-isolated';
  const todayStr = new Date().toISOString().slice(0, 10);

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
    // 准备 4 个真实学生测试账号（绑定名册 s10..s13）与 1 个同校异班班主任账号（o-s1 / c99），用于 HTTP 并发抢报与同校跨班 ABAC 实测
    {
      const setup = await ownerPool.connect();
      try {
        await setup.query('BEGIN');
        await setup.query(`SELECT set_config('app.tenant_id', 'tenant-demo', true)`);
        for (let i = 0; i < tempStudentAccounts.length; i += 1) {
          const acc = tempStudentAccounts[i];
          const sid = tempStudentIds[i];
          await setup.query(
            `INSERT INTO app_runtime.directory_users
               (tenant_id, id, account, name, roles, purposes, school_id, school_name, class_id, class_name, student_id, nickname, status)
             VALUES ('tenant-demo', $1, $2, $3, ARRAY['student'], ARRAY['PUR-01','PUR-02'], 'o-s1', '云岭演示中学', 'c1', '八年级（3）班', $4, $5, 'active')
             ON CONFLICT (tenant_id, id) DO NOTHING`,
            [`u-${acc}`, acc, `并发测试生${i + 1}`, sid, `山雀${i + 10}`],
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
           VALUES ('tenant-demo', 'u-m8-tc99', $1, '孙老师', ARRAY['head_teacher'], ARRAY['PUR-01','PUR-02'], 'o-s1', '云岭演示中学', 'c99', '八年级（9）班', 'active')
           ON CONFLICT (tenant_id, id) DO NOTHING`,
          [tempCrossClassTeacher],
        );
        await setup.query(
          `INSERT INTO app_runtime.identity_accounts (tenant_id, account, activated_at)
           VALUES ('tenant-demo', $1, now())
           ON CONFLICT (tenant_id, account) DO NOTHING`,
          [tempCrossClassTeacher],
        );
        await setup.query('COMMIT');
      } finally {
        setup.release();
      }
    }

    const stu1Token = await devLogin('student01');
    const stu2Token = await devLogin('student02');
    const concTokens = await Promise.all(tempStudentAccounts.map((acc) => devLogin(acc)));
    const teacher1Token = await devLogin('teacher01');
    const teacher2Token = await devLogin('teacher02');
    const psy2Token = await devLogin('psy02');
    const tc99Token = await devLogin(tempCrossClassTeacher);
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

    // 1) 计划微行动真库闭环：planList -> planJoin(pl3) -> planStepDone(pl3, day=1 -> car02 完读) -> homeGet -> planQuit(pl3) -> microActionDone 幂等
    const plansRes = await callHttp('GET', '/plans', { token: stu1Token, purpose: Purpose.growth });
    assert.equal(plansRes.status, 200);
    assert.ok(plansRes.body.length >= 6);

    const joinPl3 = await callHttp('POST', '/plans/pl3/join', { token: stu1Token, purpose: Purpose.growth });
    assert.equal(joinPl3.status, 200);
    assert.equal(joinPl3.body.joined, true);

    const stepPl3 = await callHttp('POST', '/plans/pl3/steps/1/done', { token: stu1Token, purpose: Purpose.growth });
    assert.equal(stepPl3.status, 200);
    assert.ok(stepPl3.body.done_days.includes(1));

    const car02Res = await callHttp('GET', '/contents/car02', { token: stu1Token });
    assert.equal(car02Res.status, 200);
    assert.equal(car02Res.body.completed, true, '真库 planStepDone 必须直连 ContentCareerRepository 标记 car02 已完读');

    const home1 = await callHttp('GET', '/home', { token: stu1Token, purpose: Purpose.growth });
    assert.equal(home1.status, 200);
    assert.equal(home1.body.plan?.id, 'pl3');

    const quitPl3 = await callHttp('DELETE', '/plans/pl3/join', { token: stu1Token, purpose: Purpose.growth });
    assert.equal(quitPl3.status, 200);
    assert.equal(quitPl3.body.joined, false);

    const maId = home1.body.micro_action.id as string;
    const maRes1 = await callHttp('POST', `/micro-actions/${maId}/done`, { token: stu1Token, purpose: Purpose.growth });
    const maRes2 = await callHttp('POST', `/micro-actions/${maId}/done`, { token: stu1Token, purpose: Purpose.growth });
    assert.equal(maRes1.status, 200);
    assert.equal(maRes2.status, 200);

    // 2) teacher01 创建新活动（capacity=2）-> 6 名学生真实 HTTP 并发抢报，验证 PostgreSQL SELECT ... FOR UPDATE 严格放行 2 人、拦截 4 人（409 CONFLICT）
    const uniqueActTitle = '真库星空观测实践夜';
    const createAct = await callHttp('POST', '/activities', {
      token: teacher1Token,
      body: {
        edu: 'intellectual',
        title: uniqueActTitle,
        intro: '操场天文望远镜观测月亮环形山与木星卫星',
        place: '学校田径场北侧',
        start_at: new Date(Date.now() + 3 * 86_400_000).toISOString(),
        end_at: new Date(Date.now() + 3 * 86_400_000 + 7_200_000).toISOString(),
        capacity: 2,
      },
    });
    assert.equal(createAct.status, 201);
    const actId = String(createAct.body.id);
    const actCode = String(createAct.body.check_in_code);
    createdActivityIds.push(actId);

    const allSixTokens = [stu1Token, stu2Token, ...concTokens];
    const signupResponses = await Promise.all(
      allSixTokens.map((tk) =>
        callHttp('POST', `/activities/${actId}/signup`, { token: tk, purpose: Purpose.growth }),
      ),
    );
    const okCount = signupResponses.filter((r) => r.status === 200).length;
    const conflictCount = signupResponses.filter((r) => r.status === 409 && r.body?.code === 'CONFLICT').length;
    assert.equal(okCount, 2, `capacity=2 时 6 并发报名必须精确成功 2 人，实际 ${okCount}`);
    assert.equal(conflictCount, 4, `capacity=2 时 6 并发报名必须精确拦截 4 人返 409，实际 ${conflictCount}`);

    // 确保 student01 在这场活动中处于已报名态（若刚才并发未抢到，先让其中一名并发测试生退报腾出 1 个名额给 student01）
    const stu1DetailCheck = await callHttp('GET', `/activities/${actId}`, { token: stu1Token });
    if (stu1DetailCheck.body.my_status === 'none') {
      const signedConcIdx = concTokens.findIndex((_, idx) => signupResponses[idx + 2].status === 200);
      assert.ok(signedConcIdx >= 0);
      const releaseRes = await callHttp('DELETE', `/activities/${actId}/signup`, {
        token: concTokens[signedConcIdx],
        purpose: Purpose.growth,
      });
      assert.equal(releaseRes.status, 200);
      const stu1Join = await callHttp('POST', `/activities/${actId}/signup`, {
        token: stu1Token,
        purpose: Purpose.growth,
      });
      assert.equal(stu1Join.status, 200);
    }

    // 3) searchAll 与 AI 成长助手直读真实 PG 活动（无需重启，新发活动立即可搜可答）
    const searchRes = await callHttp('GET', `/search?q=${encodeURIComponent('星空观测')}`, { token: stu1Token });
    assert.equal(searchRes.status, 200);
    assert.ok(
      searchRes.body.activities.some((a: any) => a.id === actId && a.title === uniqueActTitle),
      'searchAll 必须从真实 PG 检索到新发布的五育活动',
    );

    const aiAskAct = await callHttp('POST', '/ai/chat', {
      token: stu1Token,
      purpose: Purpose.growth,
      body: { message: '真库星空观测实践夜在哪里举办' },
    });
    assert.equal(aiAskAct.status, 200);
    assert.ok(
      aiAskAct.body.sources.some((s: any) => s.content_id === actId),
      'AI PublishedKnowledgeRetriever 必须从真实 PG 活动目录命中新活动并给出处',
    );

    // 4) 签到 + 密文反思（零明文列、密文不等同明文、跨行 AAD 移植返回 500 脱敏错误） + 见证盖章幂等
    const checkInRes = await callHttp('POST', `/activities/${actId}/check-in`, {
      token: stu1Token,
      purpose: Purpose.growth,
      body: { code: actCode },
    });
    assert.equal(checkInRes.status, 200);
    assert.equal(checkInRes.body.my_status, 'checked_in');

    const pgSecretReflection = '真库密文反思：第一次在望远镜里看清了木星旁边的四颗小亮点_PG_SECRET_99';
    const reflectRes = await callHttp('POST', `/activities/${actId}/reflection`, {
      token: stu1Token,
      purpose: Purpose.growth,
      body: { text: pgSecretReflection },
    });
    assert.equal(reflectRes.status, 200);
    assert.equal(reflectRes.body.my_status, 'reflected');
    assert.equal(reflectRes.body.my_reflection, pgSecretReflection);

    // 核验数据库底层密文与零明文列
    {
      const c = await appPool.connect();
      try {
        await c.query('BEGIN');
        await c.query(`SELECT set_config('app.tenant_id', 'tenant-demo', true)`);
        const rawRowRes = await c.query(
          `SELECT id, student_id, reflection_ciphertext, reflection_iv, reflection_tag, key_version
             FROM app_runtime.activity_signups
            WHERE tenant_id = 'tenant-demo' AND activity_id = $1 AND student_id = 's1'`,
          [actId],
        );
        assert.equal(rawRowRes.rowCount, 1);
        const rawRow = rawRowRes.rows[0];
        assert.ok(rawRow.reflection_ciphertext && rawRow.reflection_iv && rawRow.reflection_tag);
        assert.notEqual(rawRow.reflection_ciphertext, pgSecretReflection);
        assert.equal(String(rawRow.reflection_ciphertext).includes(pgSecretReflection), false);
        await c.query('COMMIT');
      } finally {
        c.release();
      }
    }

    // 跨校/跨班/团委访问学校活动名单与见证 -> 全部 403 + deny 审计
    for (const [label, tk] of [
      ['teacher02-cross-school', teacher2Token],
      ['psy02-cross-school', psy2Token],
      ['tc99-same-school-cross-class', tc99Token],
      ['cmt01-wrong-org-type', cmtToken],
    ] as const) {
      const r403 = await callHttp('GET', `/activities/${actId}/roster`, { token: tk, purpose: Purpose.growth });
      assert.equal(r403.status, 403, `${label} roster must be 403`);
      const w403 = await callHttp('POST', `/activities/${actId}/witness`, {
        token: tk,
        purpose: Purpose.growth,
        body: { student_id: 's1' },
      });
      assert.equal(w403.status, 403, `${label} witness must be 403`);
    }

    // teacher01 查看名单并连续 2 次见证 s1（幂等写成长护照 + 发 1 条通知 + 追加只读日志）
    const rosterOk = await callHttp('GET', `/activities/${actId}/roster`, {
      token: teacher1Token,
      purpose: Purpose.growth,
    });
    assert.equal(rosterOk.status, 200);
    assert.ok(rosterOk.body.items.some((i: any) => i.student.id === 's1' && i.reflection === pgSecretReflection));

    const noticesBeforeWit = (await callHttp('GET', '/notifications', { token: stu1Token })).body.unread as number;
    const stampsBeforeWit = ((await callHttp('GET', '/passport', { token: stu1Token, purpose: Purpose.growth })).body.stamps as any[]).reduce(
      (s, x) => s + x.count,
      0,
    );

    const witOk1 = await callHttp('POST', `/activities/${actId}/witness`, {
      token: teacher1Token,
      purpose: Purpose.growth,
      body: { student_id: 's1' },
    });
    const witOk2 = await callHttp('POST', `/activities/${actId}/witness`, {
      token: teacher1Token,
      purpose: Purpose.growth,
      body: { student_id: 's1' },
    });
    assert.equal(witOk1.status, 200);
    assert.equal(witOk2.status, 200);

    const passportAfterWit = (await callHttp('GET', '/passport', { token: stu1Token, purpose: Purpose.growth })).body;
    const matchedPassportRec = passportAfterWit.records.find((r: any) => r.title === uniqueActTitle);
    assert.ok(matchedPassportRec, '成长护照必须包含该活动记录');
    assert.equal(matchedPassportRec.witness, '李老师（班主任）');
    assert.equal(
      passportAfterWit.stamps.reduce((s: number, x: any) => s + x.count, 0),
      stampsBeforeWit,
      '重复见证不得重复盖章',
    );
    assert.equal(
      (await callHttp('GET', '/notifications', { token: stu1Token })).body.unread,
      noticesBeforeWit + 1,
      '重复见证只应产生 1 条见证通知',
    );

    // 真库跨行密文移植篡改 -> ProblemFilter 必须脱敏返回 500 Internal error（不泄 SQL/OpenSSL 明细、不解密他人反思）
    {
      const c = await ownerPool.connect();
      let otherSigId: string | null = null;
      try {
        await c.query('BEGIN');
        await c.query(`SELECT set_config('app.tenant_id', 'tenant-demo', true)`);
        const rows = await c.query(
          `SELECT id, student_id, reflection_ciphertext, reflection_iv, reflection_tag
             FROM app_runtime.activity_signups
            WHERE tenant_id = 'tenant-demo' AND activity_id = $1`,
          [actId],
        );
        const s1Row = rows.rows.find((r) => r.student_id === 's1');
        const otherRow = rows.rows.find((r) => r.student_id !== 's1');
        assert.ok(s1Row && otherRow);
        otherSigId = otherRow.id;
        await c.query(
          `UPDATE app_runtime.activity_signups
              SET status = 'reflected',
                  reflection_ciphertext = $2,
                  reflection_iv = $3,
                  reflection_tag = $4
            WHERE tenant_id = 'tenant-demo' AND id = $1`,
          [otherSigId, s1Row.reflection_ciphertext, s1Row.reflection_iv, s1Row.reflection_tag],
        );
        await c.query('COMMIT');

        const rosterTampered = await callHttp('GET', `/activities/${actId}/roster`, {
          token: teacher1Token,
          purpose: Purpose.growth,
        });
        assert.equal(rosterTampered.status, 500);
        assert.equal(rosterTampered.body.code, 'INTERNAL');
        assert.equal(rosterTampered.body.title, 'Internal error');
        assert.doesNotMatch(JSON.stringify(rosterTampered.body), /authenticate|openssl|cipher|activity_signups/i);

        // 恢复被篡改行
        await c.query('BEGIN');
        await c.query(`SELECT set_config('app.tenant_id', 'tenant-demo', true)`);
        await c.query(
          `UPDATE app_runtime.activity_signups
              SET status = 'signed',
                  reflection_ciphertext = NULL,
                  reflection_iv = NULL,
                  reflection_tag = NULL
            WHERE tenant_id = 'tenant-demo' AND id = $1`,
          [otherSigId],
        );
        await c.query('COMMIT');
      } finally {
        c.release();
      }
    }

    // 5) 审计完整性（allow + deny + 零明文反思）与 app_runtime.events 零双写
    const auditRes = await callHttp('GET', '/audit/events?limit=80', {
      token: auditToken,
      purpose: Purpose.audit,
    });
    assert.equal(auditRes.status, 200);
    assert.ok(
      auditRes.body.items.some((e: any) => e.result === 'deny' && e.resource_id === actId),
      '越权访问 roster/witness 必须在真库审计链留下 deny 记录',
    );
    assert.ok(
      auditRes.body.items.some(
        (e: any) => e.action === 'POST /activities/:id/reflection' && e.resource_id === actId && e.purpose === 'PUR-01',
      ),
    );
    assert.equal(JSON.stringify(auditRes.body).includes(pgSecretReflection), false, '真库审计接口严禁暴露明文反思');

    {
      const c = await appPool.connect();
      try {
        await c.query('BEGIN');
        await c.query(`SELECT set_config('app.tenant_id', 'tenant-demo', true)`);
        const afterEventsCount = (await c.query(`SELECT count(*)::int AS n FROM app_runtime.events`)).rows[0].n;
        assert.equal(afterEventsCount, initialEventsCount, '阶段八全部 14 路由严禁向 app_runtime.events 双写');
        await c.query('COMMIT');
      } finally {
        c.release();
      }
    }

    // 6) yunling_app 真库验证：activity_witness_logs 追加只读（UPDATE/DELETE 返 42501）+ 跨租户 FORCE RLS 全部 7 张新表 0 行
    await assert.rejects(
      async () => {
        await appPool.query(`UPDATE app_runtime.activity_witness_logs SET witness_label = 'tampered'`);
      },
      (err: any) => err?.code === '42501',
      'yunling_app UPDATE activity_witness_logs 必须被 42501 拒绝',
    );
    await assert.rejects(
      async () => {
        await appPool.query(`DELETE FROM app_runtime.activity_witness_logs`);
      },
      (err: any) => err?.code === '42501',
      'yunling_app DELETE activity_witness_logs 必须被 42501 拒绝',
    );

    {
      await ownerPool.query(`SELECT set_config('app.tenant_id', $1, false)`, [tempTenant]);
      await ownerPool.query(
        `INSERT INTO iam.tenant (id, type, name, status) VALUES ($1, 'school', 'M8RlsCheck', 'active') ON CONFLICT (id) DO NOTHING`,
        [tempTenant],
      );
      const rls = await appPool.connect();
      try {
        await rls.query('BEGIN');
        await rls.query(`SELECT set_config('app.tenant_id', $1, true)`, [tempTenant]);
        for (const tbl of [
          'growth_plans',
          'plan_enrollments',
          'plan_step_completions',
          'micro_action_completions',
          'activities',
          'activity_signups',
          'activity_witness_logs',
        ]) {
          assert.equal(
            (await rls.query(`SELECT 1 FROM app_runtime.${tbl} WHERE tenant_id = 'tenant-demo' LIMIT 1`)).rowCount,
            0,
            `yunling_app 跨租户 SELECT app_runtime.${tbl} 必须返回 0 行`,
          );
        }
        assert.equal(
          (await rls.query(`UPDATE app_runtime.activities SET capacity = 999 WHERE id = $1`, [actId])).rowCount,
          0,
        );
        assert.equal(
          (await rls.query(`DELETE FROM app_runtime.activity_signups WHERE activity_id = $1`, [actId])).rowCount,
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
        for (const aid of createdActivityIds) {
          await clean.query(`DELETE FROM app_runtime.activity_witness_logs WHERE tenant_id = 'tenant-demo' AND activity_id = $1`, [aid]);
          await clean.query(`DELETE FROM app_runtime.activity_signups WHERE tenant_id = 'tenant-demo' AND activity_id = $1`, [aid]);
          await clean.query(`DELETE FROM app_runtime.passport_records WHERE tenant_id = 'tenant-demo' AND source_ref_id = $1`, [`activity:${aid}`]);
          await clean.query(`DELETE FROM app_runtime.activities WHERE tenant_id = 'tenant-demo' AND id = $1`, [aid]);
        }
        await clean.query(
          `DELETE FROM app_runtime.content_completions WHERE tenant_id = 'tenant-demo' AND user_id = 's1' AND content_id = 'car02'`,
        );
        await clean.query(
          `DELETE FROM app_runtime.micro_action_completions WHERE tenant_id = 'tenant-demo' AND user_id = 's1' AND action_date = $1::date`,
          [todayStr],
        );
        await clean.query(
          `DELETE FROM app_runtime.passport_records WHERE tenant_id = 'tenant-demo' AND student_id = 's1' AND source = 'action' AND source_ref_id LIKE 'action:%'`,
        );
        await clean.query(
          `DELETE FROM app_runtime.notifications WHERE tenant_id = 'tenant-demo' AND kind = 'activity' AND id NOT LIKE 'n-seed-%'`,
        );
        for (const acc of [...tempStudentAccounts, tempCrossClassTeacher]) {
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
