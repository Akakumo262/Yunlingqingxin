import 'reflect-metadata';
import assert from 'node:assert/strict';
import { AddressInfo } from 'node:net';
import test from 'node:test';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { Pool } from 'pg';
import { API_PREFIX } from '@yunling/contracts';
import { fixtures } from '@yunling/contracts/dist/mock';
import { AppModule } from '../../app.module';
import { AuditService } from '../../common/audit';
import { CryptoEnvelopeService } from '../../common/crypto-envelope';
import { DirectoryRepository } from '../../common/directory';
import { NotificationService } from '../../common/notifications';
import { ProblemFilter } from '../../common/problem';
import { GrowthCirclesRepository } from './growth-circles.repository';
import { GrowthCirclesService } from './growth-circles.service';

const MASTER_KEY = 'growth-circles-unit-key-with-32b-entropy!';

function buildHarness(options?: {
  communityConsented?: boolean;
  onRuleAlert?: (studentId: string, reason: string, level?: string) => void;
}) {
  const crypto = new CryptoEnvelopeService(MASTER_KEY);
  const directory = new DirectoryRepository(null, crypto);
  const notifications = new NotificationService(null);
  const audit = new AuditService(null, crypto);
  const repo = new GrowthCirclesRepository(null);
  let communityConsented = options?.communityConsented ?? true;

  const service = new GrowthCirclesService(repo, audit, {
    directory,
    notifications,
    hasCommunityConsent: async () => communityConsented,
    triggerRuleAlert: async (_ctx, sid, reason, level) => {
      options?.onRuleAlert?.(sid, reason, level);
    },
  });

  return {
    crypto,
    directory,
    notifications,
    audit,
    repo,
    service,
    setCommunityConsent: (val: boolean) => {
      communityConsented = val;
    },
  };
}

// 1. 发帖审核隔离、班级圈边界、同意门禁、敏感/危机词、举报入队、非审核员 403+deny、双渠道乐观锁 422/409、幂等点赞与跨租户内存隔离
test('growth circles enforce visibility 404 isolation, banned/crisis guards, dual-channel optimistic locking (422/409), RBAC deny audit, and atomic likes', async () => {
  const alerts: Array<{ studentId: string; reason: string; level?: string }> = [];
  const h = buildHarness({
    onRuleAlert: (studentId, reason, level) => alerts.push({ studentId, reason, level }),
  });

  // 1) 圈子列表与撤回成长圈同意后为空、发帖 403 CONSENT_REQUIRED
  const circlesRes = await h.service.handle('circleList', { params: {}, query: {} }, 'student01');
  assert.equal(circlesRes.status, 200);
  assert.equal((circlesRes.body as any[]).length, fixtures.CIRCLES.length);

  // 非本班班主任 teacher02（c2）与跨校心理老师 psy02（o-s2）不可看/发/审 c1 的班级圈 cr1
  const crossClassCircles = await h.service.handle('circleList', { params: {}, query: {} }, 'teacher02');
  assert.equal((crossClassCircles.body as any[]).some((c) => c.id === 'cr1'), false);
  const crossSchoolPsyCircles = await h.service.handle('circleList', { params: {}, query: {} }, 'psy02');
  assert.equal((crossSchoolPsyCircles.body as any[]).some((c) => c.id === 'cr1'), false);
  const crossClassDenied = await h.service.handle(
    'postList',
    { params: { id: 'cr1' }, query: {}, requestId: 'req-cross-class-deny' },
    'teacher02',
  );
  assert.equal(crossClassDenied.status, 403);
  const cr1Pending = await h.service.handle(
    'postCreate',
    { params: { id: 'cr1' }, query: {}, body: { content: '本班墙测试发言' } },
    'student02',
  );
  assert.equal(cr1Pending.status, 201);
  const cr1PostId = (cr1Pending.body as any).id;
  assert.equal(
    ((await h.service.handle('moderationQueue', { params: {}, query: {} }, 'teacher02')).body as any).items.some(
      (i: any) => i.post.id === cr1PostId,
    ),
    false,
    '非本班班主任不得在审核队列看到其他班班级圈待审帖',
  );
  const crossClassModerateDeny = await h.service.handle(
    'postModerate',
    { params: { id: cr1PostId }, query: {}, body: { action: 'approve' }, requestId: 'req-cross-class-mod-deny' },
    'teacher02',
  );
  assert.equal(crossClassModerateDeny.status, 403);

  h.setCommunityConsent(false);
  assert.deepEqual((await h.service.handle('circleList', { params: {}, query: {} }, 'student01')).body, []);
  const noConsentPost = await h.service.handle(
    'postCreate',
    { params: { id: 'cr2' }, query: {}, body: { content: '测试发言' } },
    'student01',
  );
  assert.equal(noConsentPost.status, 403);
  assert.equal((noConsentPost.body as any).code, 'CONSENT_REQUIRED');
  h.setCommunityConsent(true);

  // 2) 联系方式与外链拦截（422 VALIDATION_FAILED）
  for (const bannedText of ['加我微信 13800000000', '点这个链接 https://example.com 领资料']) {
    const bad = await h.service.handle(
      'postCreate',
      { params: { id: 'cr2' }, query: {}, body: { content: bannedText } },
      'student01',
    );
    assert.equal(bad.status, 422);
    assert.equal((bad.body as any).code, 'VALIDATION_FAILED');
  }

  // 3) 学生新帖 pending_review 隔离 + 危机表达触发 L3 预警且不向学生展示禁忌字样
  const pendingRes = await h.service.handle(
    'postCreate',
    { params: { id: 'cr2' }, query: {}, body: { content: '我最近觉得活着没意思，一道题也做不进去。' } },
    'student01',
  );
  assert.equal(pendingRes.status, 201);
  const createdPost = pendingRes.body as any;
  assert.equal(createdPost.status, 'pending_review');
  assert.equal(createdPost.mine, true);
  assert.equal(createdPost.version, 1);
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].studentId, 's1');
  assert.equal(alerts[0].level, 'L3');
  const rawCreated = JSON.stringify(createdPost);
  assert.ok(!rawCreated.includes(fixtures.SCHOOL_NAME));
  assert.ok(!rawCreated.includes(fixtures.CLASS_NAME));
  assert.doesNotMatch(rawCreated, /"name"|author_id|student_id|\bL[0-3]\b|高危|风险/);

  // 作者本人可见，其他学生不可见，且对未发布帖子 postLike / postReport / 回复 一律返 404
  assert.equal(
    ((await h.service.handle('postList', { params: { id: 'cr2' }, query: {} }, 'student01')).body as any).items.some(
      (x: any) => x.id === createdPost.id,
    ),
    true,
  );
  assert.equal(
    ((await h.service.handle('postList', { params: { id: 'cr2' }, query: {} }, 'student02')).body as any).items.some(
      (x: any) => x.id === createdPost.id,
    ),
    false,
  );
  assert.equal(
    (await h.service.handle('postLike', { params: { id: createdPost.id }, query: {} }, 'student02')).status,
    404,
  );
  assert.equal(
    (
      await h.service.handle(
        'postReport',
        { params: { id: createdPost.id }, query: {}, body: { reason: 'other' } },
        'student02',
      )
    ).status,
    404,
  );
  assert.equal(
    (
      await h.service.handle(
        'postCreate',
        { params: { id: 'cr2' }, query: {}, body: { content: '回复未发布帖', parent_id: createdPost.id } },
        'student02',
      )
    ).status,
    404,
  );

  // 4) 非审核员（student01 / psy01）访问审核队列或执行审核 -> 403 FORBIDDEN + AuditService deny
  for (const who of ['student01', 'psy01'] as const) {
    const qDeny = await h.service.handle(
      'moderationQueue',
      { params: {}, query: {}, requestId: `req-q-deny-${who}` },
      who,
    );
    assert.equal(qDeny.status, 403);
    const mDeny = await h.service.handle(
      'postModerate',
      { params: { id: createdPost.id }, query: {}, body: { action: 'approve' }, requestId: `req-m-deny-${who}` },
      who,
    );
    assert.equal(mDeny.status, 403);
  }

  // 5) 双渠道乐观锁：畸形 If-Match 与不一致 version 无条件返 422 VALIDATION_FAILED
  for (const badHeaders of [{ 'if-match': '' }, { 'if-match': 'invalid-etag' }, { 'if-match': '"0"' }]) {
    const r422 = await h.service.handle(
      'postModerate',
      { params: { id: createdPost.id }, query: {}, headers: badHeaders, body: { action: 'approve' } },
      'teacher01',
    );
    assert.equal(r422.status, 422);
    assert.equal((r422.body as any).code, 'VALIDATION_FAILED');
  }
  const mismatch422 = await h.service.handle(
    'postModerate',
    {
      params: { id: createdPost.id },
      query: {},
      headers: { 'if-match': '"1"' },
      body: { action: 'approve', version: 2 },
    },
    'teacher01',
  );
  assert.equal(mismatch422.status, 422);

  // 6) 正常审核通过（version 1 -> 2）+ 旧版本 409 CONFLICT + 重复通过 409 ILLEGAL_TRANSITION + 下架后学生 404 隔离
  const approved = await h.service.handle(
    'postModerate',
    { params: { id: createdPost.id }, query: {}, headers: { 'if-match': '"1"' }, body: { action: 'approve' } },
    'teacher01',
  );
  assert.equal(approved.status, 200);
  assert.equal((approved.body as any).status, 'published');
  assert.equal((approved.body as any).version, 2);

  const staleConflict = await h.service.handle(
    'postModerate',
    { params: { id: createdPost.id }, query: {}, headers: { 'if-match': '"1"' }, body: { action: 'remove' } },
    'ops01',
  );
  assert.equal(staleConflict.status, 409);
  assert.equal((staleConflict.body as any).code, 'CONFLICT');

  const illegalReApprove = await h.service.handle(
    'postModerate',
    { params: { id: createdPost.id }, query: {}, body: { action: 'approve', version: 2 } },
    'ops01',
  );
  assert.equal(illegalReApprove.status, 409);
  assert.equal((illegalReApprove.body as any).code, 'ILLEGAL_TRANSITION');

  // 举报进队列（self_harm 触发 L1）
  const reportRes = await h.service.handle(
    'postReport',
    { params: { id: createdPost.id }, query: {}, body: { reason: 'self_harm' } },
    'student02',
  );
  assert.equal(reportRes.status, 200);
  assert.equal(alerts.length, 2);
  assert.equal(alerts[1].level, 'L1');

  const queueRes = await h.service.handle('moderationQueue', { params: {}, query: {} }, 'ops01');
  assert.equal(queueRes.status, 200);
  assert.ok(
    (queueRes.body as any).items.some(
      (item: any) => item.post.id === createdPost.id && item.why === 'reported' && item.report_reason === 'self_harm',
    ),
  );

  // 下架（remove，version 2 -> 3）后：学生 postList 不可见、postLike / postReport 均返 404，再次审核返 409 ILLEGAL_TRANSITION
  const removedRes = await h.service.handle(
    'postModerate',
    { params: { id: createdPost.id }, query: {}, body: { action: 'remove', version: 2 } },
    'ops01',
  );
  assert.equal(removedRes.status, 200);
  assert.equal((removedRes.body as any).status, 'removed');
  assert.equal((removedRes.body as any).version, 3);

  const logs = await h.service.listModerationLogs({ tenantId: 'tenant-demo' }, createdPost.id);
  assert.equal(logs.length, 2);
  assert.equal(logs[0].action, 'approve');
  assert.equal(logs[1].action, 'remove');

  assert.equal(
    ((await h.service.handle('postList', { params: { id: 'cr2' }, query: {} }, 'student01')).body as any).items.some(
      (x: any) => x.id === createdPost.id,
    ),
    false,
  );
  assert.equal(
    (await h.service.handle('postLike', { params: { id: createdPost.id }, query: {} }, 'student01')).status,
    404,
  );
  assert.equal(
    (
      await h.service.handle(
        'postReport',
        { params: { id: createdPost.id }, query: {}, body: { reason: 'other' } },
        'student01',
      )
    ).status,
    404,
  );
  assert.equal(
    (
      await h.service.handle(
        'postModerate',
        { params: { id: createdPost.id }, query: {}, body: { action: 'approve', version: 3 } },
        'ops01',
      )
    ).status,
    409,
  );

  // 7) 幂等与切换点赞计数准确
  const like1 = (await h.service.handle('postLike', { params: { id: 'p2' }, query: {} }, 'student01')).body as any;
  assert.equal(like1.liked, true);
  const likeIdem = (
    await h.service.handle('postLike', { params: { id: 'p2' }, query: {}, body: { liked: true } }, 'student01')
  ).body as any;
  assert.equal(likeIdem.liked, true);
  assert.equal(likeIdem.like_count, like1.like_count, '幂等重复设置 liked=true 不得重复累加计数');
  const unlike = (await h.service.handle('postLike', { params: { id: 'p2' }, query: {} }, 'student01')).body as any;
  assert.equal(unlike.liked, false);
  assert.equal(unlike.like_count, like1.like_count - 1);

  // 8) 同一仓储实例跨租户隔离（tenant-other 看不到 tenant-demo 圈子与帖子）
  const otherCircles = await h.repo.listCirclesWithStats({ tenantId: 'tenant-other' });
  assert.equal(otherCircles.length, 0);

  // 9) 审计日志包含 deny 与 allow
  const auditPage = await h.audit.listPersistent({ tenantId: 'tenant-demo' }, { limit: 50 });
  assert.ok(auditPage.items.some((e) => e.request_id === 'req-m-deny-student01' && e.result === 'deny'));
  assert.ok(auditPage.items.some((e) => e.request_id === 'req-m-deny-psy01' && e.result === 'deny'));
  assert.ok(auditPage.items.some((e) => e.action === 'POST /posts/:id/moderate' && e.result === 'allow'));
});

// 2. 真库 PostgreSQL 16 端到端集成测试：7 个成长圈路由、双渠道乐观锁、追加只读 circle_moderation_logs、点赞计数、FORCE RLS 与 events 零双写
test('PostgreSQL E2E: growth circles 7 routes enforce moderation optimistic lock, hidden post 404, atomic likes, FORCE RLS, and 0 events dual-write', async () => {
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

  let createdPostId: string | null = null;
  const tempTenant = 'tenant-m7-circles-rls';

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
    assert.equal(r.status, 200);
    return r.body.access_token as string;
  }

  try {
    const stuToken = await devLogin('student01');
    const stu2Token = await devLogin('student02');
    const teacherToken = await devLogin('teacher01');
    const psyToken = await devLogin('psy01');
    const opsToken = await devLogin('ops01');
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

    // 1) circleList + postCreate（新帖待审）+ 未发布帖对其他学生 404 隔离
    const circles = await callHttp('GET', '/circles', { token: stuToken });
    assert.equal(circles.status, 200);
    assert.ok(circles.body.length >= 8);

    const created = await callHttp('POST', '/circles/cr2/posts', {
      token: stuToken,
      body: { content: '真库测试：我整理错题时会用红蓝两色区分概念和计算。' },
    });
    assert.equal(created.status, 201);
    assert.equal(created.body.status, 'pending_review');
    assert.equal(created.body.version, 1);
    createdPostId = String(created.body.id);

    assert.equal(
      (await callHttp('GET', '/circles/cr2/posts', { token: stuToken })).body.items.some(
        (p: any) => p.id === createdPostId,
      ),
      true,
    );
    assert.equal(
      (await callHttp('GET', '/circles/cr2/posts', { token: stu2Token })).body.items.some(
        (p: any) => p.id === createdPostId,
      ),
      false,
    );
    assert.equal((await callHttp('POST', `/posts/${createdPostId}/like`, { token: stu2Token })).status, 404);
    assert.equal(
      (await callHttp('POST', `/posts/${createdPostId}/report`, { token: stu2Token, body: { reason: 'other' } })).status,
      404,
    );

    // 2) 非审核角色（psy01）访问 moderationQueue / postModerate 返 403 + deny 审计
    assert.equal((await callHttp('GET', '/moderation/posts', { token: psyToken })).status, 403);
    assert.equal(
      (await callHttp('POST', `/posts/${createdPostId}/moderate`, { token: psyToken, body: { action: 'approve' } }))
        .status,
      403,
    );

    // 3) 畸形 If-Match 返 422；审核通过（version 1 -> 2）；旧版本 409 CONFLICT
    assert.equal(
      (
        await callHttp('POST', `/posts/${createdPostId}/moderate`, {
          token: teacherToken,
          headers: { 'if-match': 'bad-etag' },
          body: { action: 'approve' },
        })
      ).status,
      422,
    );

    const modApprove = await callHttp('POST', `/posts/${createdPostId}/moderate`, {
      token: teacherToken,
      headers: { 'if-match': '"1"' },
      body: { action: 'approve' },
    });
    assert.equal(modApprove.status, 200);
    assert.equal(modApprove.body.status, 'published');
    assert.equal(modApprove.body.version, 2);

    const modStale = await callHttp('POST', `/posts/${createdPostId}/moderate`, {
      token: opsToken,
      headers: { 'if-match': '"1"' },
      body: { action: 'remove' },
    });
    assert.equal(modStale.status, 409);
    assert.equal(modStale.body.code, 'CONFLICT');

    // 4) 发布后可点赞（并发/重复幂等与切换准确）与举报入队
    const l1 = await callHttp('POST', `/posts/${createdPostId}/like`, { token: stu2Token });
    assert.equal(l1.status, 200);
    assert.equal(l1.body.liked, true);
    assert.equal(l1.body.like_count, 1);

    const lIdem = await callHttp('POST', `/posts/${createdPostId}/like`, {
      token: stu2Token,
      body: { liked: true },
    });
    assert.equal(lIdem.status, 200);
    assert.equal(lIdem.body.like_count, 1);

    const l2 = await callHttp('POST', `/posts/${createdPostId}/like`, { token: stu2Token });
    assert.equal(l2.status, 200);
    assert.equal(l2.body.liked, false);
    assert.equal(l2.body.like_count, 0);

    const rep = await callHttp('POST', `/posts/${createdPostId}/report`, {
      token: stu2Token,
      body: { reason: 'ad' },
    });
    assert.equal(rep.status, 200);

    const modQueue = await callHttp('GET', '/moderation/posts', { token: opsToken });
    assert.equal(modQueue.status, 200);
    assert.ok(
      modQueue.body.items.some((i: any) => i.post.id === createdPostId && i.why === 'reported' && i.report_reason === 'ad'),
    );

    // 5) 下架（remove，version 2 -> 3）后对非审核员严格 404 隔离，且 circle_moderation_logs 追加不可删改
    const modRemove = await callHttp('POST', `/posts/${createdPostId}/moderate`, {
      token: opsToken,
      body: { action: 'remove', version: 2 },
    });
    assert.equal(modRemove.status, 200);
    assert.equal(modRemove.body.status, 'removed');
    assert.equal(modRemove.body.version, 3);

    assert.equal((await callHttp('POST', `/posts/${createdPostId}/like`, { token: stuToken })).status, 404);
    assert.equal(
      (await callHttp('POST', `/posts/${createdPostId}/report`, { token: stuToken, body: { reason: 'other' } })).status,
      404,
    );

    await assert.rejects(
      () => appPool.query(`DELETE FROM app_runtime.circle_moderation_logs`),
      (err: any) => err?.code === '42501',
    );
    await assert.rejects(
      () => appPool.query(`UPDATE app_runtime.circle_moderation_logs SET action = 'approve'`),
      (err: any) => err?.code === '42501',
    );

    // 6) 审计链记录了 psy01 的 deny 与 ops01/teacher01 的 allow
    const auditRes = await callHttp('GET', '/audit/events?limit=80', { token: auditToken, purpose: 'PUR-05' });
    assert.equal(auditRes.status, 200);
    const evs = auditRes.body.items as any[];
    assert.ok(
      evs.some(
        (e) =>
          e.action === 'POST /posts/:id/moderate' &&
          e.resource_id === createdPostId &&
          e.actor_id === 't2' &&
          e.result === 'deny',
      ),
    );
    assert.ok(
      evs.some(
        (e) =>
          e.action === 'POST /posts/:id/moderate' &&
          e.resource_id === createdPostId &&
          e.result === 'allow',
      ),
    );

    // 7) 断言 events 零双写 + yunling_app 跨租户 FORCE RLS 0 行
    {
      const c = await appPool.connect();
      try {
        await c.query('BEGIN');
        await c.query(`SELECT set_config('app.tenant_id', 'tenant-demo', true)`);
        const finalEvents = (await c.query(`SELECT count(*)::int AS n FROM app_runtime.events`)).rows[0].n;
        await c.query('COMMIT');
        assert.equal(finalEvents, initialEventsCount, '成长圈 7 路由严禁向 app_runtime.events 双写');
      } finally {
        c.release();
      }
    }

    {
      await ownerPool.query(`
        SELECT set_config('app.tenant_id', '${tempTenant}', false);
        INSERT INTO iam.tenant (id, type, name, status) VALUES ('${tempTenant}', 'school', 'M7CircleRls', 'active') ON CONFLICT (id) DO NOTHING;
      `);
      const rls = await appPool.connect();
      try {
        await rls.query('BEGIN');
        await rls.query(`SELECT set_config('app.tenant_id', $1, true)`, [tempTenant]);
        for (const tbl of [
          'circles',
          'circle_posts',
          'circle_post_likes',
          'circle_post_reports',
          'circle_moderation_logs',
        ]) {
          assert.equal(
            (await rls.query(`SELECT 1 FROM app_runtime.${tbl} WHERE tenant_id = 'tenant-demo' LIMIT 1`)).rowCount,
            0,
            `Cross-tenant SELECT on app_runtime.${tbl} must return 0 rows`,
          );
        }
        assert.equal(
          (await rls.query(`UPDATE app_runtime.circle_posts SET status = 'removed' WHERE id = 'p1'`)).rowCount,
          0,
        );
        await rls.query('ROLLBACK');
      } finally {
        rls.release();
      }
    }
  } finally {
    if (createdPostId) {
      await ownerPool
        .query(
          `SELECT set_config('app.tenant_id', 'tenant-demo', false);
           DELETE FROM app_runtime.circle_post_likes WHERE tenant_id = 'tenant-demo' AND post_id = $1;
           DELETE FROM app_runtime.circle_post_reports WHERE tenant_id = 'tenant-demo' AND post_id = $1;
           DELETE FROM app_runtime.circle_moderation_logs WHERE tenant_id = 'tenant-demo' AND post_id = $1;
           DELETE FROM app_runtime.circle_posts WHERE tenant_id = 'tenant-demo' AND id = $1;
           DELETE FROM app_runtime.notifications WHERE tenant_id = 'tenant-demo' AND kind = 'circle' AND id NOT LIKE 'n-seed-%';`,
          [createdPostId],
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
