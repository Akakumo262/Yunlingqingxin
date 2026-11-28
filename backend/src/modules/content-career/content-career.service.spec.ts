import 'reflect-metadata';
import assert from 'node:assert/strict';
import { AddressInfo } from 'node:net';
import test from 'node:test';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { Pool } from 'pg';
import { API_PREFIX } from '@yunling/contracts';
import { AppModule } from '../../app.module';
import { AuditService } from '../../common/audit';
import { CryptoEnvelopeService } from '../../common/crypto-envelope';
import { DirectoryRepository } from '../../common/directory';
import { PassportStampService } from '../../common/passport-stamp';
import { ProblemFilter } from '../../common/problem';
import { RuntimeService } from '../../infra/runtime';
import { ContentCareerRepository } from './content-career.repository';
import { ContentCareerService } from './content-career.service';

const MASTER_KEY = 'content-career-unit-key-with-32b-entropy!!';

function buildHarness() {
  const crypto = new CryptoEnvelopeService(MASTER_KEY);
  const directory = new DirectoryRepository(null, crypto);
  const passportStamp = new PassportStampService(null, crypto);
  const audit = new AuditService(null, crypto);
  const repo = new ContentCareerRepository(null);
  const service = new ContentCareerService(repo, audit, {
    directory,
    passportStamp,
  });
  return { crypto, directory, passportStamp, audit, repo, service };
}

// 1. 三审流转状态机、AI 机审规则、乐观锁（version + If-Match）、畸形头 422、旧版本 409 CONFLICT、非法流转 409 ILLEGAL_TRANSITION、越权 403 + deny 审计
test('3-stage review state machine enforces AI screening, optimistic locking (version & If-Match), 422/409/403 and audit trail', async () => {
  const h = buildHarness();

  // 缺授权/空字段 -> 422 VALIDATION_FAILED
  const missingLicense = await h.service.handle(
    'contentCreate',
    {
      params: {},
      query: {},
      body: {
        channel: 'learning',
        type: 'article',
        title: '错题整理三步法',
        summary: '简明实用',
        body: '第一段。\n第二段。',
        source: '自有内容组',
        author: '周老师',
        license: '',
      },
    },
    'ops01',
  );
  assert.equal(missingLicense.status, 422);
  assert.equal((missingLicense.body as any).code, 'VALIDATION_FAILED');

  // 学生越权创建内容 -> 403 FORBIDDEN + deny 审计留痕
  const stuDenied = await h.service.handle(
    'contentCreate',
    {
      params: {},
      query: {},
      body: {
        channel: 'learning',
        type: 'article',
        title: '越权投稿测试',
        summary: '测试',
        body: '正文',
        source: '测试',
        author: '青禾',
        license: '自有内容',
      },
      requestId: 'req-stu-deny-create',
    },
    'student01',
  );
  assert.equal(stuDenied.status, 403);
  assert.equal((stuDenied.body as any).code, 'FORBIDDEN');

  // 心理教师允许创建内容，含营销词自动进 ai_blocked
  const blockedRes = await h.service.handle(
    'contentCreate',
    {
      params: {},
      query: {},
      body: {
        channel: 'learning',
        type: 'article',
        title: '限时优惠提分班',
        summary: '营销拦截测试',
        body: '加微信交报名费保过。',
        source: '外部投稿',
        author: '某机构',
        license: '待补',
      },
    },
    'psy01',
  );
  assert.equal(blockedRes.status, 201);
  assert.equal((blockedRes.body as any).status, 'ai_blocked');
  assert.equal((blockedRes.body as any).version, 1);

  // 心理教师无权审核或看后台列表 -> 403 FORBIDDEN + deny 审计留痕
  for (const deniedRoute of ['contentReviewQueue', 'contentAdminList'] as const) {
    const r = await h.service.handle(deniedRoute, { params: {}, query: {}, requestId: `req-psy-${deniedRoute}` }, 'psy01');
    assert.equal(r.status, 403);
    assert.equal((r.body as any).code, 'FORBIDDEN');
  }
  const psyReviewDenied = await h.service.handle(
    'contentReview',
    { params: { id: (blockedRes.body as any).id }, query: {}, body: { result: 'reject', reason: '违规' } },
    'psy01',
  );
  assert.equal(psyReviewDenied.status, 403);

  // 正常稿件创建 -> team_review (version = 1)
  const created = await h.service.handle(
    'contentCreate',
    {
      params: {},
      query: {},
      body: {
        channel: 'psychology',
        type: 'article',
        title: '晚自习后如何让大脑慢下来',
        summary: '给睡前留十分钟缓冲',
        body: '把书合上，站起来伸个懒腰。\n喝半杯温水，不看屏幕。',
        source: '云岭青心内容组',
        author: '周老师',
        license: '自有内容',
      },
    },
    'ops01',
  );
  assert.equal(created.status, 201);
  const cid = (created.body as any).id as string;
  assert.equal((created.body as any).status, 'team_review');
  assert.equal((created.body as any).version, 1);

  // 审核队列包含两条新稿件，且机审命中原因准确
  const queueRes = await h.service.handle('contentReviewQueue', { params: {}, query: { limit: 20 } }, 'ops01');
  assert.equal(queueRes.status, 200);
  const queueItems = (queueRes.body as any).items as any[];
  const blockedInQueue = queueItems.find((i) => i.content.id === (blockedRes.body as any).id);
  assert.ok(blockedInQueue);
  assert.equal(blockedInQueue.ai_result.passed, false);
  assert.equal(blockedInQueue.ai_result.hits.length, 2);
  const cleanInQueue = queueItems.find((i) => i.content.id === cid);
  assert.ok(cleanInQueue);
  assert.equal(cleanInQueue.ai_result.passed, true);
  assert.equal(cleanInQueue.history.length, 1);

  // 畸形 If-Match 头与 version/If-Match 不一致 -> 无条件先返 422 VALIDATION_FAILED
  for (const badIfMatch of ['"abc"', '"0"', '"-3"', '""', '   ', '*']) {
    const r = await h.service.handle(
      'contentReview',
      {
        params: { id: cid },
        query: {},
        headers: { 'if-match': badIfMatch },
        body: { result: 'pass' },
      },
      'ops01',
    );
    assert.equal(r.status, 422, `Expected 422 for If-Match=${badIfMatch}`);
    assert.equal((r.body as any).code, 'VALIDATION_FAILED');
  }

  const mismatchVer = await h.service.handle(
    'contentReview',
    {
      params: { id: cid },
      query: {},
      headers: { 'If-Match': '"1"' },
      body: { result: 'pass', version: 2 },
    },
    'ops01',
  );
  assert.equal(mismatchVer.status, 422);
  assert.equal((mismatchVer.body as any).code, 'VALIDATION_FAILED');

  // 退回未填原因 -> 422 VALIDATION_FAILED
  const rejectNoReason = await h.service.handle(
    'contentReview',
    { params: { id: cid }, query: {}, body: { result: 'reject', reason: '   ' } },
    'ops01',
  );
  assert.equal(rejectNoReason.status, 422);
  assert.equal((rejectNoReason.body as any).code, 'VALIDATION_FAILED');

  // 二审通过（携带合法 If-Match: "1"） -> tri_party_review (version = 2)
  const teamPass = await h.service.handle(
    'contentReview',
    { params: { id: cid }, query: {}, headers: { 'if-match': '"1"' }, body: { result: 'pass' } },
    'ops01',
  );
  assert.equal(teamPass.status, 200);
  assert.equal((teamPass.body as any).status, 'tri_party_review');
  assert.equal((teamPass.body as any).version, 2);

  // 携带过期版本号 version=1 或 If-Match: "1" -> 409 CONFLICT
  const staleBodyVer = await h.service.handle(
    'contentReview',
    { params: { id: cid }, query: {}, body: { result: 'pass', version: 1 } },
    'ops01',
  );
  assert.equal(staleBodyVer.status, 409);
  assert.equal((staleBodyVer.body as any).code, 'CONFLICT');

  const staleHeaderVer = await h.service.handle(
    'contentReview',
    { params: { id: cid }, query: {}, headers: { 'if-match': 'W/"1"' }, body: { result: 'pass' } },
    'ops01',
  );
  assert.equal(staleHeaderVer.status, 409);
  assert.equal((staleHeaderVer.body as any).code, 'CONFLICT');

  // 三审会签通过（version=2） -> published (version = 3, published_at + reviewed_by)
  const triPass = await h.service.handle(
    'contentReview',
    { params: { id: cid }, query: {}, body: { result: 'pass', version: 2 } },
    'ops01',
  );
  assert.equal(triPass.status, 200);
  assert.equal((triPass.body as any).status, 'published');
  assert.equal((triPass.body as any).version, 3);
  assert.ok((triPass.body as any).published_at);
  assert.equal((triPass.body as any).reviewed_by, '内容组 · 三审会签');

  // 已发布内容带过期 version=2 返 409 CONFLICT；带当前 version=3（或无 version）再次审核返 409 ILLEGAL_TRANSITION
  const staleAfterPub = await h.service.handle(
    'contentReview',
    { params: { id: cid }, query: {}, body: { result: 'pass', version: 2 } },
    'ops01',
  );
  assert.equal(staleAfterPub.status, 409);
  assert.equal((staleAfterPub.body as any).code, 'CONFLICT');

  const illegalAfterPub = await h.service.handle(
    'contentReview',
    { params: { id: cid }, query: {}, body: { result: 'pass', version: 3 } },
    'ops01',
  );
  assert.equal(illegalAfterPub.status, 409);
  assert.equal((illegalAfterPub.body as any).code, 'ILLEGAL_TRANSITION');

  // 退回已拦截稿件 -> rejected，再次审核返 409 ILLEGAL_TRANSITION
  const rejectBlocked = await h.service.handle(
    'contentReview',
    {
      params: { id: (blockedRes.body as any).id },
      query: {},
      body: { result: 'reject', reason: '含营销导流且缺少授权书', version: 1 },
    },
    'ops01',
  );
  assert.equal(rejectBlocked.status, 200);
  assert.equal((rejectBlocked.body as any).status, 'rejected');

  const illegalAfterReject = await h.service.handle(
    'contentReview',
    { params: { id: (blockedRes.body as any).id }, query: {}, body: { result: 'pass' } },
    'ops01',
  );
  assert.equal(illegalAfterReject.status, 409);
  assert.equal((illegalAfterReject.body as any).code, 'ILLEGAL_TRANSITION');

  // 校验持久化审计链：包含 deny 与 allow，且 actor_id / actor_role 完整
  const auditPage = await h.audit.listPersistent({ tenantId: 'tenant-demo' }, { limit: 50 });
  assert.ok(auditPage.items.some((e) => e.result === 'deny' && e.actor_id === 's1' && e.actor_role === 'student'));
  assert.ok(auditPage.items.some((e) => e.result === 'deny' && e.actor_id === 't2' && e.actor_role === 'psychologist'));
  assert.ok(auditPage.items.some((e) => e.result === 'allow' && e.actor_id === 'o1' && e.actor_role === 'operator'));
});

// 2. 未发布内容严格隔离与按角色频道过滤（student / guardian / teacher / operator）
test('Unpublished content isolation and role-based channel filtering across feed, detail, collections, search & home', async () => {
  const h = buildHarness();

  // ct11 (team_review), ct12 (tri_party_review), ct13 (ai_blocked) 对学生/家长/普通教师均不可见
  for (const unpublishedId of ['ct11', 'ct12', 'ct13']) {
    for (const viewer of ['student01', 'parent01', 'teacher01', 'psy01']) {
      const detail = await h.service.handle('contentGet', { params: { id: unpublishedId }, query: {} }, viewer);
      assert.equal(detail.status, 404, `${viewer} must not read unpublished ${unpublishedId}`);
    }
    const opsDetail = await h.service.handle('contentGet', { params: { id: unpublishedId }, query: {} }, 'ops01');
    assert.equal(opsDetail.status, 200);
  }

  // 学生严禁访问 parent (ct9) 与 teacher (ct10) 频道，即使显式传 query.channel 也返回空
  for (const restrictedChannel of ['parent', 'teacher'] as const) {
    const stuFeed = await h.service.handle('contentFeed', { params: {}, query: { channel: restrictedChannel } }, 'student01');
    assert.equal(stuFeed.status, 200);
    assert.equal((stuFeed.body as any).items.length, 0);
  }
  assert.equal((await h.service.handle('contentGet', { params: { id: 'ct9' }, query: {} }, 'student01')).status, 404);
  assert.equal((await h.service.handle('contentGet', { params: { id: 'ct10' }, query: {} }, 'student01')).status, 404);

  const stuAllFeed = await h.service.handle('contentFeed', { params: {}, query: { limit: 100 } }, 'student01');
  assert.equal(stuAllFeed.status, 200);
  assert.ok((stuAllFeed.body as any).items.length >= 20);
  assert.equal(
    (stuAllFeed.body as any).items.every(
      (c: any) => c.status === 'published' && c.channel !== 'parent' && c.channel !== 'teacher',
    ),
    true,
  );

  // 家长可看 parent (ct9)，但严禁看 teacher (ct10)
  const parentCourseDetail = await h.service.handle('contentGet', { params: { id: 'ct9' }, query: {} }, 'parent01');
  assert.equal(parentCourseDetail.status, 200);
  assert.equal((await h.service.handle('contentGet', { params: { id: 'ct10' }, query: {} }, 'parent01')).status, 404);
  const parentTeacherFeed = await h.service.handle('contentFeed', { params: {}, query: { channel: 'teacher' } }, 'parent01');
  assert.equal((parentTeacherFeed.body as any).items.length, 0);
  const parentSearchTeacher = await h.service.handle('searchAll', { params: {}, query: { q: '沉默的学生' } }, 'parent01');
  assert.equal((parentSearchTeacher.body as any).contents.some((c: any) => c.channel === 'teacher'), false);

  // 教师可看 teacher (ct10)
  const teacherDetail = await h.service.handle('contentGet', { params: { id: 'ct10' }, query: {} }, 'teacher01');
  assert.equal(teacherDetail.status, 200);

  // recommendForHome 从 PG/仓储读取已发布学生频道且排除已完读内容
  const s1User = (await h.directory.findUserByAccount({ tenantId: 'tenant-demo' }, 'student01'))!;
  const rec = await h.service.recommendForHome({ tenantId: 'tenant-demo', userId: s1User.id, studentId: 's1' }, s1User);
  assert.equal(rec.length, 4);
  assert.equal(new Set(rec.map((r) => r.channel)).size, 4);
  assert.equal(rec.some((r) => r.id === 'ct1'), false); // ct1 在 s1 初始已完读集合中
  assert.equal(rec.every((r) => r.status === 'published' && r.channel !== 'parent' && r.channel !== 'teacher'), true);
});

// 3. cnt.content_discovery 安全红线：默认 source_verified=false 绝不输出 external_url 与扩展元数据；仅 source_verified=true 暴露
test('cnt.content_discovery exposes external_url and extended metadata strictly when source_verified=true', async () => {
  const h = buildHarness();

  h.repo.upsertDiscoveryForTest({
    content_id: 'ct4',
    external_url: 'https://www.moe.gov.cn/jyb_xxgk/policy-aid-2026',
    discover_kind: 'policy',
    audience_stages: ['初中生', '高中生'],
    deadline: '2026-12-31T00:00:00.000Z',
    location: '云南省',
  });

  // 默认 source_verified=false -> 严禁暴露 external_url / discover_kind / audience_stages / deadline / location
  const unverifiedDetail = await h.service.handle('contentGet', { params: { id: 'ct4' }, query: {} }, 'student01');
  assert.equal(unverifiedDetail.status, 200);
  const dFalse = unverifiedDetail.body as any;
  assert.equal(dFalse.source_verified, false);
  assert.equal(dFalse.external_url, undefined);
  assert.equal(dFalse.discover_kind, undefined);
  assert.equal(dFalse.audience_stages, undefined);
  assert.equal(dFalse.deadline, undefined);
  assert.equal(dFalse.location, undefined);

  const unverifiedSearch = await h.service.handle('searchAll', { params: {}, query: { q: '助学金' } }, 'student01');
  const sHitFalse = (unverifiedSearch.body as any).contents.find((c: any) => c.id === 'ct4');
  assert.ok(sHitFalse);
  assert.equal(sHitFalse.source_verified, false);
  assert.equal(sHitFalse.external_url, undefined);

  // 人工审核核验通过 source_verified=true -> 输出完整外链与扩展元数据
  h.repo.upsertDiscoveryForTest({
    content_id: 'ct4',
    external_url: 'https://www.moe.gov.cn/jyb_xxgk/policy-aid-2026',
    source_verified: true,
    discover_kind: 'policy',
    audience_stages: ['初中生', '高中生'],
    deadline: '2026-12-31T00:00:00.000Z',
    location: '云南省',
  });

  const verifiedDetail = await h.service.handle('contentGet', { params: { id: 'ct4' }, query: {} }, 'student01');
  const dTrue = verifiedDetail.body as any;
  assert.equal(dTrue.source_verified, true);
  assert.equal(dTrue.external_url, 'https://www.moe.gov.cn/jyb_xxgk/policy-aid-2026');
  assert.equal(dTrue.discover_kind, 'policy');
  assert.deepEqual(dTrue.audience_stages, ['初中生', '高中生']);
  assert.equal(dTrue.deadline, '2026-12-31T00:00:00.000Z');
  assert.equal(dTrue.location, '云南省');
});

// 4. 收藏/完读/反馈幂等持久化、专题/生涯卡/全站检索、跨租户离线隔离与未知异常不吞 422
test('Favorites, completions, feedbacks idempotency, collections, career cards, search, offline tenant isolation & error boundary', async () => {
  const h = buildHarness();

  // 对未发布/越权频道/不存在内容执行收藏、完读、反馈 -> 一律 404 NOT_FOUND
  for (const badId of ['ct11', 'ct10', 'ct-not-exist']) {
    assert.equal(
      (await h.service.handle('contentFavorite', { params: { id: badId }, query: {}, body: { on: true } }, 'student01')).status,
      404,
    );
    assert.equal(
      (await h.service.handle('contentComplete', { params: { id: badId }, query: {} }, 'student01')).status,
      404,
    );
    assert.equal(
      (await h.service.handle('contentFeedback', { params: { id: badId }, query: {}, body: { useful: true } }, 'student01')).status,
      404,
    );
  }

  // 幂等重复收藏、完读、反馈更新及跨用户隔离
  await h.service.handle('contentFavorite', { params: { id: 'psy02' }, query: {}, body: { on: true } }, 'student01');
  await h.service.handle('contentFavorite', { params: { id: 'psy02' }, query: {}, body: { on: true } }, 'student01');
  const favList1 = (await h.service.handle('favoriteList', { params: {}, query: {} }, 'student01')).body as any[];
  assert.equal(favList1.filter((x) => x.id === 'psy02').length, 1);
  assert.equal(favList1[0].id, 'psy02');

  await h.service.handle('contentComplete', { params: { id: 'psy02' }, query: {} }, 'student01');
  await h.service.handle('contentComplete', { params: { id: 'psy02' }, query: {} }, 'student01');
  const s1Psy02 = (await h.service.handle('contentGet', { params: { id: 'psy02' }, query: {} }, 'student01')).body as any;
  const s2Psy02 = (await h.service.handle('contentGet', { params: { id: 'psy02' }, query: {} }, 'student02')).body as any;
  assert.equal(s1Psy02.favorited, true);
  assert.equal(s1Psy02.completed, true);
  assert.equal(s2Psy02.favorited, false);
  assert.equal(s2Psy02.completed, false);

  await h.service.handle('contentFeedback', { params: { id: 'psy02' }, query: {}, body: { useful: true } }, 'student01');
  assert.equal(await h.repo.getFeedback({ tenantId: 'tenant-demo' }, 's1', 'psy02'), true);
  await h.service.handle('contentFeedback', { params: { id: 'psy02' }, query: {}, body: { useful: false } }, 'student01');
  assert.equal(await h.repo.getFeedback({ tenantId: 'tenant-demo' }, 's1', 'psy02'), false);

  // 专题、生涯卡、后台筛选、全站搜索
  const cols = (await h.service.handle('collectionList', { params: {}, query: {} }, 'student01')).body as any[];
  assert.equal(cols.length, 12);
  const col1 = (await h.service.handle('collectionGet', { params: { id: 'col1' }, query: {} }, 'student01')).body as any;
  assert.equal(col1.items.length, col1.count);
  assert.equal((await h.service.handle('collectionGet', { params: { id: 'col-missing' }, query: {} }, 'student01')).status, 404);

  const careersAll = (await h.service.handle('careerCards', { params: {}, query: {} }, 'student01')).body as any[];
  assert.equal(careersAll.length, 48);
  const yuxiJobs = (await h.service.handle('careerCards', { params: {}, query: { type: 'job', region: '玉溪' } }, 'student01')).body as any[];
  assert.ok(yuxiJobs.length >= 1 && yuxiJobs.every((c) => c.type === 'job' && c.region.includes('玉溪')));
  assert.equal((await h.service.handle('careerCards', { params: {}, query: { type: 'bad_type' } }, 'student01')).status, 422);

  const adminRejected = await h.service.handle('contentAdminList', { params: {}, query: { status: 'ai_blocked' } }, 'ops01');
  assert.equal(adminRejected.status, 200);
  assert.ok((adminRejected.body as any).items.some((x: any) => x.id === 'ct13'));

  const emptySearch = (await h.service.handle('searchAll', { params: {}, query: { q: '   ' } }, 'student01')).body as any;
  assert.equal(emptySearch.contents.length, 0);
  assert.ok(emptySearch.hot.length >= 5);

  const fullSearch = (await h.service.handle('searchAll', { params: {}, query: { q: '睡不着' } }, 'student01')).body as any;
  assert.ok(fullSearch.contents.length >= 2);
  assert.equal(fullSearch.contents.every((c: any) => c.status === 'published' && c.channel !== 'parent' && c.channel !== 'teacher'), true);

  // 同一仓储实例跨租户离线隔离：tenant-other 读不到 tenant-demo 任何内容、生涯卡、专题与收藏
  assert.equal((await h.repo.listContents({ tenantId: 'tenant-other' })).length, 0);
  assert.equal((await h.repo.listCareerCards({ tenantId: 'tenant-other' })).length, 0);
  assert.equal((await h.repo.listCollections({ tenantId: 'tenant-other' })).length, 0);
  assert.equal((await h.repo.listFavoriteContentIds({ tenantId: 'tenant-other' }, 's1')).length, 0);

  // 未知内部异常不得被 handleServiceError 吞成 422，必须原样上抛交 ProblemFilter 脱敏 500
  const brokenRepo = {
    findContent: async () => {
      throw new Error('simulated pg socket failure');
    },
  } as unknown as ContentCareerRepository;
  const brokenSvc = new ContentCareerService(brokenRepo, h.audit, { directory: h.directory });
  await assert.rejects(
    () => brokenSvc.handle('contentGet', { params: { id: 'ct1' }, query: {} }, 'student01'),
    /simulated pg socket failure/,
  );
});

// 5. PostgreSQL 16 真库端到端：14 路由真实 HTTP、cnt.content_discovery 真表核验边界、yunling_app 跨租户 FORCE RLS 0 行、events 零双写
test('PostgreSQL 16 end-to-end: 14 routes HTTP, cnt.content_discovery real SQL gate, yunling_app FORCE RLS 0-row & zero events double-write', async () => {
  assert.ok(process.env.DATABASE_URL, 'DATABASE_URL must be configured for real PostgreSQL 16 verification');
  const appPool = new Pool({ connectionString: process.env.DATABASE_URL });
  const ownerPool = new Pool({ connectionString: process.env.MIGRATE_DATABASE_URL || process.env.DATABASE_URL });

  const app: NestFastifyApplication = await NestFactory.create<NestFastifyApplication>(
    AppModule,
    new FastifyAdapter(),
    { logger: false },
  );
  app.useGlobalFilters(new ProblemFilter());
  await app.listen(0, '127.0.0.1');
  const port = (app.getHttpServer().address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}${API_PREFIX}`;

  async function callHttp(
    method: string,
    path: string,
    opts: { token?: string; purpose?: string; headers?: Record<string, string>; body?: unknown } = {},
  ) {
    const headers: Record<string, string> = {
      ...(opts.body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
      ...(opts.purpose ? { 'x-purpose-code': opts.purpose } : {}),
      ...(opts.headers ?? {}),
    };
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
    const body = await res.json();
    return { status: res.status, body };
  }

  async function loginAs(account: string): Promise<string> {
    const r = await callHttp('POST', '/auth/dev-login', { body: { account } });
    assert.equal(r.status, 200);
    return r.body.access_token as string;
  }

  let createdContentId: string | null = null;
  const tempTenant = 'tenant-m6-rls-check';

  try {
    // 校验应用连接为非属主 yunling_app，且 cnt.content_source 3 条种子完好
    const roleRow = (await appPool.query(`SELECT current_user, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user`)).rows[0];
    assert.equal(roleRow.current_user, 'yunling_app');
    assert.equal(roleRow.rolsuper, false);
    assert.equal(roleRow.rolbypassrls, false);

    const srcCount = (await appPool.query(`SELECT count(*)::int AS n, (array_agg(id))[1] AS sample_id FROM cnt.content_source WHERE active = true`)).rows[0];
    assert.ok(srcCount.n >= 3, `Expected >= 3 active content sources, got ${srcCount.n}`);
    const sampleSourceId = srcCount.sample_id as string;

    const runtime = app.get(RuntimeService);
    assert.ok(runtime.pool);

    const [stuToken, stu2Token, parentToken, psyToken, opsToken, auditToken] = await Promise.all([
      loginAs('student01'),
      loginAs('student02'),
      loginAs('parent01'),
      loginAs('psy01'),
      loginAs('ops01'),
      loginAs('audit01'),
    ]);

    // 记录操作前 app_runtime.events 行数，验证 14 个路由零双写
    const eventsBefore = await appPool.connect();
    let initialEventsCount = 0;
    try {
      await eventsBefore.query('BEGIN');
      await eventsBefore.query(`SELECT set_config('app.tenant_id', 'tenant-demo', true)`);
      initialEventsCount = (await eventsBefore.query(`SELECT count(*)::int AS n FROM app_runtime.events`)).rows[0].n;
      await eventsBefore.query('COMMIT');
    } finally {
      eventsBefore.release();
    }

    // 1) 三审真库流转 + If-Match 乐观锁 + 403 deny 留痕
    const createRes = await callHttp('POST', '/contents', {
      token: opsToken,
      body: {
        channel: 'policy',
        type: 'article',
        title: '真库测试：高中资助办理问答',
        summary: 'M6 真库三审与外链核验测试',
        body: '向班主任领取申请表。\n按学校通知提交证明材料。',
        source: '教育部公开信息整理',
        author: '内容组',
        license: '政府公开信息',
      },
    });
    assert.equal(createRes.status, 201);
    createdContentId = createRes.body.id as string;
    assert.equal(createRes.body.status, 'team_review');
    assert.equal(createRes.body.version, 1);

    // 未发布前学生查详情返 404，搜不到，收藏返 404
    assert.equal((await callHttp('GET', `/contents/${createdContentId}`, { token: stuToken })).status, 404);
    assert.equal(
      (await callHttp('POST', `/contents/${createdContentId}/favorite`, { token: stuToken, body: { on: true } })).status,
      404,
    );

    // 学生越权调 contentReview -> 403 FORBIDDEN
    assert.equal(
      (await callHttp('POST', `/contents/${createdContentId}/review`, { token: stuToken, body: { result: 'pass' } })).status,
      403,
    );

    // 畸形 If-Match -> 422
    assert.equal(
      (
        await callHttp('POST', `/contents/${createdContentId}/review`, {
          token: opsToken,
          headers: { 'if-match': '"bad"' },
          body: { result: 'pass' },
        })
      ).status,
      422,
    );

    // 二审通过（If-Match: "1"） -> tri_party_review (version = 2)
    const rTeam = await callHttp('POST', `/contents/${createdContentId}/review`, {
      token: opsToken,
      headers: { 'if-match': '"1"' },
      body: { result: 'pass' },
    });
    assert.equal(rTeam.status, 200);
    assert.equal(rTeam.body.status, 'tri_party_review');
    assert.equal(rTeam.body.version, 2);

    // 旧版本冲突（If-Match: "1"） -> 409 CONFLICT
    const rConflict = await callHttp('POST', `/contents/${createdContentId}/review`, {
      token: opsToken,
      headers: { 'if-match': '"1"' },
      body: { result: 'pass' },
    });
    assert.equal(rConflict.status, 409);
    assert.equal(rConflict.body.code, 'CONFLICT');

    // 三审通过（version: 2） -> published (version = 3)
    const rPub = await callHttp('POST', `/contents/${createdContentId}/review`, {
      token: opsToken,
      body: { result: 'pass', version: 2 },
    });
    assert.equal(rPub.status, 200);
    assert.equal(rPub.body.status, 'published');
    assert.equal(rPub.body.version, 3);

    // 2) 真库 cnt.content_discovery 核验外链边界测试
    const testExtUrl = `https://www.moe.gov.cn/m6-verify-${createdContentId}`;
    await ownerPool.query(
      `INSERT INTO cnt.content_discovery
         (content_id, source_id, external_url, source_verified, discover_kind, audience_stages, location)
       VALUES ($1, $2, $3, false, 'policy', ARRAY['高中生'], '昆明市')`,
      [createdContentId, sampleSourceId, testExtUrl],
    );

    const detailUnverified = await callHttp('GET', `/contents/${createdContentId}`, { token: stuToken });
    assert.equal(detailUnverified.status, 200);
    assert.equal(detailUnverified.body.source_verified, false);
    assert.equal(detailUnverified.body.external_url, undefined);
    assert.equal(detailUnverified.body.discover_kind, undefined);
    assert.equal(detailUnverified.body.location, undefined);

    await ownerPool.query(
      `UPDATE cnt.content_discovery SET source_verified = true, last_verified_at = now() WHERE content_id = $1`,
      [createdContentId],
    );

    const detailVerified = await callHttp('GET', `/contents/${createdContentId}`, { token: stuToken });
    assert.equal(detailVerified.status, 200);
    assert.equal(detailVerified.body.source_verified, true);
    assert.equal(detailVerified.body.external_url, testExtUrl);
    assert.equal(detailVerified.body.discover_kind, 'policy');
    assert.deepEqual(detailVerified.body.audience_stages, ['高中生']);
    assert.equal(detailVerified.body.location, '昆明市');

    // 3) 收藏 / 完读 / 反馈 / 专题 / 生涯卡 / 搜索 / 后台列表 / 首页推荐全链路真库验证
    assert.equal(
      (await callHttp('POST', `/contents/${createdContentId}/favorite`, { token: stuToken, body: { on: true } })).body.favorited,
      true,
    );
    assert.equal(
      (await callHttp('GET', '/me/favorites', { token: stuToken })).body.some((x: any) => x.id === createdContentId),
      true,
    );
    assert.equal(
      (await callHttp('GET', `/contents/${createdContentId}`, { token: stu2Token })).body.favorited,
      false,
    );
    assert.equal((await callHttp('POST', `/contents/${createdContentId}/complete`, { token: stuToken })).body.completed, true);
    assert.equal(
      (await callHttp('POST', `/contents/${createdContentId}/feedback`, { token: stuToken, body: { useful: true } })).body.ok,
      true,
    );
    assert.equal(
      (await callHttp('POST', `/contents/${createdContentId}/favorite`, { token: stuToken, body: { on: false } })).body.favorited,
      false,
    );

    const colList = await callHttp('GET', '/collections', { token: stuToken });
    assert.equal(colList.status, 200);
    assert.ok(colList.body.length >= 12);
    const colDetail = await callHttp('GET', `/collections/${colList.body[0].id}`, { token: stuToken });
    assert.equal(colDetail.status, 200);
    assert.ok(colDetail.body.items.length >= 2);

    const careers = await callHttp('GET', '/career-cards?type=job', { token: stuToken });
    assert.equal(careers.status, 200);
    assert.ok(careers.body.length >= 10 && careers.body.every((c: any) => c.type === 'job'));

    const searchHit = await callHttp('GET', `/search?q=${encodeURIComponent('高中资助办理问答')}`, { token: stuToken });
    assert.equal(searchHit.status, 200);
    assert.ok(searchHit.body.contents.some((c: any) => c.id === createdContentId && c.external_url === testExtUrl));

    const adminList = await callHttp('GET', '/admin/contents?status=published&channel=policy', { token: opsToken });
    assert.equal(adminList.status, 200);
    assert.ok(adminList.body.items.some((c: any) => c.id === createdContentId));

    const homeRes = await callHttp('GET', '/home', { token: stuToken, purpose: 'PUR-01' });
    assert.equal(homeRes.status, 200);
    assert.ok(Array.isArray(homeRes.body.recommended) && homeRes.body.recommended.length === 4);

    const guardianRes = await callHttp('GET', '/guardian/summary', { token: parentToken, purpose: 'PUR-01' });
    assert.equal(guardianRes.status, 200);
    assert.ok(Array.isArray(guardianRes.body.courses) && guardianRes.body.courses.every((c: any) => c.channel === 'parent'));

    void psyToken;

    // 校验 /audit/events 审计链完好且含刚产生的 allow / deny
    const auditEventsRes = await callHttp('GET', '/audit/events?limit=100', { token: auditToken, purpose: 'PUR-05' });
    assert.equal(auditEventsRes.status, 200);
    const evs = auditEventsRes.body.items as any[];
    assert.ok(
      evs.some(
        (e) =>
          e.action === 'POST /contents/:id/review' &&
          e.resource_id === createdContentId &&
          e.result === 'deny' &&
          e.actor_id === 's1',
      ),
    );
    assert.ok(
      evs.some(
        (e) =>
          e.action === 'POST /contents/:id/review' &&
          e.resource_id === createdContentId &&
          e.result === 'allow' &&
          e.actor_id === 'o1',
      ),
    );

    // 4) 断言 14 个内容与生涯路由向 app_runtime.events 零双写
    const eventsAfter = await appPool.connect();
    try {
      await eventsAfter.query('BEGIN');
      await eventsAfter.query(`SELECT set_config('app.tenant_id', 'tenant-demo', true)`);
      const finalEventsCount = (await eventsAfter.query(`SELECT count(*)::int AS n FROM app_runtime.events`)).rows[0].n;
      await eventsAfter.query('COMMIT');
      assert.equal(finalEventsCount, initialEventsCount, 'Stage 6 routes must write 0 rows to app_runtime.events');
    } finally {
      eventsAfter.release();
    }

    // 5) 非属主 yunling_app 跨租户 FORCE RLS 0 行实测（覆盖全部 7 张 0013 表）
    const rlsClient = await appPool.connect();
    try {
      await ownerPool.query(`
        SELECT set_config('app.tenant_id', '${tempTenant}', false);
        INSERT INTO iam.tenant (id, type, name, status) VALUES ('${tempTenant}', 'school', 'M6RlsTenant', 'active') ON CONFLICT (id) DO NOTHING;
      `);
      await rlsClient.query('BEGIN');
      await rlsClient.query(`SELECT set_config('app.tenant_id', $1, true)`, [tempTenant]);

      for (const tbl of [
        'contents',
        'content_review_logs',
        'career_cards',
        'content_collections',
        'content_favorites',
        'content_completions',
        'content_feedbacks',
      ]) {
        const leak = await rlsClient.query(`SELECT 1 FROM app_runtime.${tbl} WHERE tenant_id = 'tenant-demo' LIMIT 1`);
        assert.equal(leak.rowCount, 0, `Cross-tenant SELECT on app_runtime.${tbl} must return 0 rows`);
      }

      assert.equal(
        (await rlsClient.query(`UPDATE app_runtime.contents SET status = 'offline' WHERE id = 'ct1'`)).rowCount,
        0,
        'Cross-tenant UPDATE on app_runtime.contents must affect 0 rows',
      );
      assert.equal(
        (await rlsClient.query(`DELETE FROM app_runtime.content_favorites WHERE content_id = 'psy14'`)).rowCount,
        0,
        'Cross-tenant DELETE on app_runtime.content_favorites must affect 0 rows',
      );

      // 空串 GUC 回退也必须返回 0 行
      await rlsClient.query(`SELECT set_config('app.tenant_id', '', true)`);
      assert.equal((await rlsClient.query(`SELECT 1 FROM app_runtime.contents LIMIT 1`)).rowCount, 0);
      await rlsClient.query('ROLLBACK');
    } finally {
      rlsClient.release();
    }
  } finally {
    if (createdContentId) {
      await ownerPool.query(`DELETE FROM cnt.content_discovery WHERE content_id = $1`, [createdContentId]).catch(() => undefined);
      await ownerPool
        .query(
          `SELECT set_config('app.tenant_id', 'tenant-demo', false);
           DELETE FROM app_runtime.content_favorites WHERE tenant_id = 'tenant-demo' AND content_id = $1;
           DELETE FROM app_runtime.content_completions WHERE tenant_id = 'tenant-demo' AND content_id = $1;
           DELETE FROM app_runtime.content_feedbacks WHERE tenant_id = 'tenant-demo' AND content_id = $1;
           DELETE FROM app_runtime.content_review_logs WHERE tenant_id = 'tenant-demo' AND content_id = $1;
           DELETE FROM app_runtime.contents WHERE tenant_id = 'tenant-demo' AND id = $1;`,
          [createdContentId],
        )
        .catch(() => undefined);
    }
    await ownerPool
      .query(
        `SELECT set_config('app.tenant_id', '${tempTenant}', false);
         DELETE FROM iam.tenant WHERE id = '${tempTenant}';`,
      )
      .catch(() => undefined);
    await app.close();
    await appPool.end();
    await ownerPool.end();
  }
});
