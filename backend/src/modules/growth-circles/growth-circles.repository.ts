import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { fixtures } from '@yunling/contracts/dist/mock';
import type {
  CircleType,
  ModerateAction,
  PostStatus,
  ReportReason,
} from '@yunling/contracts';
import { withTenantConnection, type TenantCtx } from '../../infra/db';

export type { TenantCtx } from '../../infra/db';

const HOUR = 3_600_000;
const MIN = 60_000;

export type ModerationWhy = 'new_user' | 'reported' | 'keyword';

export interface CircleRow {
  tenant_id: string;
  id: string;
  type: CircleType;
  name: string;
  intro: string;
  class_id: string | null;
  member_count: number;
  rules: string[];
  sort_order: number;
}

export interface CircleWithStats extends CircleRow {
  post_count: number;
  last_post_at?: string;
}

export interface CirclePostRow {
  tenant_id: string;
  id: string;
  circle_id: string;
  parent_id: string | null;
  author_id: string;
  nickname: string;
  avatar_seed: number;
  is_teacher: boolean;
  content: string;
  status: PostStatus;
  moderation_why: ModerationWhy | null;
  report_reason: ReportReason | null;
  likes_count: number;
  version: number;
  created_at: string;
  updated_at: string;
}

export interface CircleModerationLogRow {
  tenant_id: string;
  id: string;
  post_id: string;
  moderator_id: string;
  moderator_role: string;
  action: ModerateAction;
  from_status: PostStatus;
  to_status: PostStatus;
  prev_version: number;
  new_version: number;
  seq: number;
  created_at: string;
}

export class GrowthCirclesRepository {
  private readonly circlesMem = new Map<string, CircleRow>();
  private readonly postsMem = new Map<string, CirclePostRow>();
  private readonly likesMem = new Map<string, Set<string>>();
  private readonly reportsMem = new Map<string, Array<{ id: string; reporter_id: string; reason: ReportReason; created_at: string }>>();
  private readonly moderationLogsMem = new Map<string, CircleModerationLogRow[]>();
  private seededPgDemo = false;
  private memSeq = 0;

  constructor(private readonly pool: Pool | null) {
    this.seedMemoryDemoTenant();
  }

  private k(tenantId: string, id: string): string {
    return `${tenantId}:${id}`;
  }

  private resolveSeedAuthor(who: number | string) {
    if (typeof who === 'number') {
      return {
        id: `s${who + 1}`,
        nickname: fixtures.NICKNAMES[who] ?? `同学${who + 1}`,
        seed: who,
        teacher: false,
      };
    }
    const staff = fixtures.STAFF_AUTHORS[who] ?? { name: String(who), seed: 0 };
    return { id: String(who), nickname: staff.name, seed: staff.seed, teacher: true };
  }

  private seedMemoryDemoTenant() {
    const tid = fixtures.TENANT_ID;
    const now = Date.now();

    fixtures.CIRCLES.forEach((cr, idx) => {
      this.circlesMem.set(this.k(tid, cr.id), {
        tenant_id: tid,
        id: cr.id,
        type: cr.type,
        name: cr.name,
        intro: cr.intro,
        class_id: cr.type === 'class' ? fixtures.CLASS_ID : null,
        member_count: cr.member_count,
        rules: [...cr.rules],
        sort_order: idx + 1,
      });
    });

    fixtures.POSTS.forEach(([circleId, who, content, hoursAgo, replies], idx) => {
      const author = this.resolveSeedAuthor(who);
      const pid = `p${idx + 1}`;
      const createdAt = new Date(now - hoursAgo * HOUR).toISOString();
      const baseLikes = (idx * 7 + 3) % 23;
      this.postsMem.set(this.k(tid, pid), {
        tenant_id: tid,
        id: pid,
        circle_id: circleId,
        parent_id: null,
        author_id: author.id,
        nickname: author.nickname,
        avatar_seed: author.seed,
        is_teacher: author.teacher,
        content,
        status: 'published',
        moderation_why: null,
        report_reason: null,
        likes_count: baseLikes,
        version: 1,
        created_at: createdAt,
        updated_at: createdAt,
      });

      (replies ?? []).forEach(([rWho, rText], j) => {
        const rAuthor = this.resolveSeedAuthor(rWho);
        const rid = `${pid}r${j + 1}`;
        const replyAt = new Date(now - hoursAgo * HOUR + (j + 1) * 25 * MIN).toISOString();
        this.postsMem.set(this.k(tid, rid), {
          tenant_id: tid,
          id: rid,
          circle_id: circleId,
          parent_id: pid,
          author_id: rAuthor.id,
          nickname: rAuthor.nickname,
          avatar_seed: rAuthor.seed,
          is_teacher: rAuthor.teacher,
          content: rText,
          status: 'published',
          moderation_why: null,
          report_reason: null,
          likes_count: 0,
          version: 1,
          created_at: replyAt,
          updated_at: replyAt,
        });
      });
    });

    const pm1At = new Date(now - 50 * MIN).toISOString();
    const pm2At = new Date(now - 90 * MIN).toISOString();
    this.postsMem.set(this.k(tid, 'pm1'), {
      tenant_id: tid,
      id: 'pm1',
      circle_id: 'cr2',
      parent_id: null,
      author_id: 's10',
      nickname: fixtures.NICKNAMES[9] ?? '同学10',
      avatar_seed: 9,
      is_teacher: false,
      content: '我整理了一份物理公式小抄，想要的同学可以在这里说一声。',
      status: 'pending_review',
      moderation_why: 'new_user',
      report_reason: null,
      likes_count: 0,
      version: 1,
      created_at: pm1At,
      updated_at: pm1At,
    });
    this.postsMem.set(this.k(tid, 'pm2'), {
      tenant_id: tid,
      id: 'pm2',
      circle_id: 'cr2',
      parent_id: null,
      author_id: 's11',
      nickname: fixtures.NICKNAMES[10] ?? '同学11',
      avatar_seed: 10,
      is_teacher: false,
      content: '某某班那个谁真的很讨厌，大家别理他。',
      status: 'published',
      moderation_why: 'reported',
      report_reason: 'bullying',
      likes_count: 0,
      version: 1,
      created_at: pm2At,
      updated_at: pm2At,
    });
    this.reportsMem.set(this.k(tid, 'pm2'), [
      { id: 'cpr-seed-pm2', reporter_id: 's3', reason: 'bullying', created_at: pm2At },
    ]);
  }

  private mapPostRow(r: Record<string, any>): CirclePostRow {
    return {
      tenant_id: String(r.tenant_id),
      id: String(r.id),
      circle_id: String(r.circle_id),
      parent_id: r.parent_id ? String(r.parent_id) : null,
      author_id: String(r.author_id),
      nickname: String(r.nickname),
      avatar_seed: Number(r.avatar_seed),
      is_teacher: Boolean(r.is_teacher),
      content: String(r.content),
      status: r.status as PostStatus,
      moderation_why: (r.moderation_why ?? null) as ModerationWhy | null,
      report_reason: (r.report_reason ?? null) as ReportReason | null,
      likes_count: Number(r.likes_count),
      version: Number(r.version),
      created_at: new Date(r.created_at).toISOString(),
      updated_at: new Date(r.updated_at).toISOString(),
    };
  }

  private async ensureDemoSeeded(ctx: TenantCtx, client: PoolClient): Promise<void> {
    if (ctx.tenantId !== fixtures.TENANT_ID || this.seededPgDemo) return;
    const countRes = await client.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM app_runtime.circles WHERE tenant_id = $1`,
      [ctx.tenantId],
    );
    if ((countRes.rows[0]?.n ?? 0) >= fixtures.CIRCLES.length) {
      this.seededPgDemo = true;
      return;
    }

    const tid = ctx.tenantId;
    const now = Date.now();
    for (let idx = 0; idx < fixtures.CIRCLES.length; idx += 1) {
      const cr = fixtures.CIRCLES[idx];
      const classId = cr.type === 'class' ? fixtures.CLASS_ID : null;
      await client.query(
        `INSERT INTO app_runtime.circles
           (tenant_id, id, type, name, intro, class_id, member_count, rules, sort_order)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::text[], $9)
         ON CONFLICT (tenant_id, id) DO NOTHING`,
        [tid, cr.id, cr.type, cr.name, cr.intro, classId, cr.member_count, cr.rules ?? [], idx + 1],
      );
    }

    for (let idx = 0; idx < fixtures.POSTS.length; idx += 1) {
      const [circleId, who, content, hoursAgo, replies] = fixtures.POSTS[idx];
      const author = this.resolveSeedAuthor(who);
      const pid = `p${idx + 1}`;
      const createdAt = new Date(now - hoursAgo * HOUR).toISOString();
      const baseLikes = (idx * 7 + 3) % 23;
      await client.query(
        `INSERT INTO app_runtime.circle_posts
           (tenant_id, id, circle_id, parent_id, author_id, nickname, avatar_seed, is_teacher,
            content, status, moderation_why, report_reason, likes_count, version, created_at, updated_at)
         VALUES ($1, $2, $3, NULL, $4, $5, $6, $7, $8, 'published', NULL, NULL, $9, 1, $10::timestamptz, $10::timestamptz)
         ON CONFLICT (tenant_id, id) DO NOTHING`,
        [tid, pid, circleId, author.id, author.nickname, author.seed, author.teacher, content, baseLikes, createdAt],
      );
      for (let j = 0; j < (replies ?? []).length; j += 1) {
        const [rWho, rText] = replies![j];
        const rAuthor = this.resolveSeedAuthor(rWho);
        const rid = `${pid}r${j + 1}`;
        const replyAt = new Date(now - hoursAgo * HOUR + (j + 1) * 25 * MIN).toISOString();
        await client.query(
          `INSERT INTO app_runtime.circle_posts
             (tenant_id, id, circle_id, parent_id, author_id, nickname, avatar_seed, is_teacher,
              content, status, moderation_why, report_reason, likes_count, version, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'published', NULL, NULL, 0, 1, $10::timestamptz, $10::timestamptz)
           ON CONFLICT (tenant_id, id) DO NOTHING`,
          [tid, rid, circleId, pid, rAuthor.id, rAuthor.nickname, rAuthor.seed, rAuthor.teacher, rText, replyAt],
        );
      }
    }

    const pm1At = new Date(now - 50 * MIN).toISOString();
    const pm2At = new Date(now - 90 * MIN).toISOString();
    await client.query(
      `INSERT INTO app_runtime.circle_posts
         (tenant_id, id, circle_id, parent_id, author_id, nickname, avatar_seed, is_teacher,
          content, status, moderation_why, report_reason, likes_count, version, created_at, updated_at)
       VALUES ($1, 'pm1', 'cr2', NULL, 's10', $2, 9, false,
               '我整理了一份物理公式小抄，想要的同学可以在这里说一声。', 'pending_review', 'new_user', NULL, 0, 1, $3::timestamptz, $3::timestamptz)
       ON CONFLICT (tenant_id, id) DO NOTHING`,
      [tid, fixtures.NICKNAMES[9] ?? '同学10', pm1At],
    );
    await client.query(
      `INSERT INTO app_runtime.circle_posts
         (tenant_id, id, circle_id, parent_id, author_id, nickname, avatar_seed, is_teacher,
          content, status, moderation_why, report_reason, likes_count, version, created_at, updated_at)
       VALUES ($1, 'pm2', 'cr2', NULL, 's11', $2, 10, false,
               '某某班那个谁真的很讨厌，大家别理他。', 'published', 'reported', 'bullying', 0, 1, $3::timestamptz, $3::timestamptz)
       ON CONFLICT (tenant_id, id) DO NOTHING`,
      [tid, fixtures.NICKNAMES[10] ?? '同学11', pm2At],
    );
    await client.query(
      `INSERT INTO app_runtime.circle_post_reports (tenant_id, id, post_id, reporter_id, reason, created_at)
       VALUES ($1, 'cpr-seed-pm2', 'pm2', 's3', 'bullying', $2::timestamptz)
       ON CONFLICT (tenant_id, id) DO NOTHING`,
      [tid, pm2At],
    );
    this.seededPgDemo = true;
  }

  async listCirclesWithStats(ctx: TenantCtx): Promise<CircleWithStats[]> {
    if (!this.pool) {
      const circles = [...this.circlesMem.values()]
        .filter((c) => c.tenant_id === ctx.tenantId)
        .sort((a, b) => a.sort_order - b.sort_order || a.id.localeCompare(b.id));
      const allPosts = [...this.postsMem.values()].filter(
        (p) => p.tenant_id === ctx.tenantId && !p.parent_id && p.status === 'published',
      );
      return circles.map((c) => {
        const mine = allPosts.filter((p) => p.circle_id === c.id);
        const lastPostAt = mine.map((p) => p.created_at).sort().pop();
        return {
          ...c,
          rules: [...c.rules],
          post_count: mine.length,
          ...(lastPostAt ? { last_post_at: lastPostAt } : {}),
        };
      });
    }

    return withTenantConnection(this.pool, ctx, async (client) => {
      await this.ensureDemoSeeded(ctx, client);
      const res = await client.query(
        `SELECT c.tenant_id, c.id, c.type, c.name, c.intro, c.class_id, c.member_count, c.rules, c.sort_order,
                COALESCE(stats.post_count, 0)::int AS post_count,
                stats.last_post_at
           FROM app_runtime.circles c
           LEFT JOIN (
             SELECT circle_id,
                    count(*)::int AS post_count,
                    max(created_at) AS last_post_at
               FROM app_runtime.circle_posts
              WHERE tenant_id = $1
                AND parent_id IS NULL
                AND status = 'published'
              GROUP BY circle_id
           ) stats ON stats.circle_id = c.id
          WHERE c.tenant_id = $1
          ORDER BY c.sort_order ASC, c.id ASC`,
        [ctx.tenantId],
      );
      return res.rows.map((r) => ({
        tenant_id: String(r.tenant_id),
        id: String(r.id),
        type: r.type as CircleType,
        name: String(r.name),
        intro: String(r.intro),
        class_id: r.class_id ? String(r.class_id) : null,
        member_count: Number(r.member_count),
        rules: Array.isArray(r.rules) ? r.rules.map(String) : [],
        sort_order: Number(r.sort_order),
        post_count: Number(r.post_count),
        ...(r.last_post_at ? { last_post_at: new Date(r.last_post_at).toISOString() } : {}),
      }));
    });
  }

  async findCircle(ctx: TenantCtx, circleId: string): Promise<CircleRow | null> {
    if (!this.pool) {
      const c = this.circlesMem.get(this.k(ctx.tenantId, circleId));
      return c ? { ...c, rules: [...c.rules] } : null;
    }
    return withTenantConnection(this.pool, ctx, async (client) => {
      await this.ensureDemoSeeded(ctx, client);
      const res = await client.query(
        `SELECT tenant_id, id, type, name, intro, class_id, member_count, rules, sort_order
           FROM app_runtime.circles
          WHERE tenant_id = $1 AND id = $2`,
        [ctx.tenantId, circleId],
      );
      if ((res.rowCount ?? 0) === 0) return null;
      const r = res.rows[0];
      return {
        tenant_id: String(r.tenant_id),
        id: String(r.id),
        type: r.type as CircleType,
        name: String(r.name),
        intro: String(r.intro),
        class_id: r.class_id ? String(r.class_id) : null,
        member_count: Number(r.member_count),
        rules: Array.isArray(r.rules) ? r.rules.map(String) : [],
        sort_order: Number(r.sort_order),
      };
    });
  }

  async listVisiblePostsInCircle(
    ctx: TenantCtx,
    circleId: string,
    viewerUserId: string,
  ): Promise<{
    posts: CirclePostRow[];
    repliesByParent: Map<string, CirclePostRow[]>;
    likedPostIds: Set<string>;
  }> {
    if (!this.pool) {
      const all = [...this.postsMem.values()].filter((p) => p.tenant_id === ctx.tenantId && p.circle_id === circleId);
      const isVisible = (p: CirclePostRow) =>
        p.status === 'published' || (p.status === 'pending_review' && p.author_id === viewerUserId);

      const posts = all
        .filter((p) => !p.parent_id && isVisible(p))
        .sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id));

      const parentIds = new Set(posts.map((p) => p.id));
      const repliesByParent = new Map<string, CirclePostRow[]>();
      const allIds = [...parentIds];

      for (const r of all
        .filter((p) => p.parent_id && parentIds.has(p.parent_id) && isVisible(p))
        .sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id))) {
        const list = repliesByParent.get(r.parent_id!) ?? [];
        list.push(r);
        repliesByParent.set(r.parent_id!, list);
        allIds.push(r.id);
      }

      const likedPostIds = new Set<string>();
      for (const pid of allIds) {
        if (this.likesMem.get(this.k(ctx.tenantId, pid))?.has(viewerUserId)) {
          likedPostIds.add(pid);
        }
      }
      return { posts, repliesByParent, likedPostIds };
    }

    return withTenantConnection(this.pool, ctx, async (client) => {
      await this.ensureDemoSeeded(ctx, client);
      const topRes = await client.query(
        `SELECT *
           FROM app_runtime.circle_posts
          WHERE tenant_id = $1
            AND circle_id = $2
            AND parent_id IS NULL
            AND (status = 'published' OR (status = 'pending_review' AND author_id = $3))
          ORDER BY created_at DESC, id DESC`,
        [ctx.tenantId, circleId, viewerUserId],
      );
      const posts = topRes.rows.map((r) => this.mapPostRow(r));
      const repliesByParent = new Map<string, CirclePostRow[]>();
      const allIds = posts.map((p) => p.id);

      if (posts.length > 0) {
        const replyRes = await client.query(
          `SELECT *
             FROM app_runtime.circle_posts
            WHERE tenant_id = $1
              AND parent_id = ANY($2::text[])
              AND (status = 'published' OR (status = 'pending_review' AND author_id = $3))
            ORDER BY created_at ASC, id ASC`,
          [ctx.tenantId, allIds.slice(), viewerUserId],
        );
        for (const row of replyRes.rows) {
          const mapped = this.mapPostRow(row);
          const list = repliesByParent.get(mapped.parent_id!) ?? [];
          list.push(mapped);
          repliesByParent.set(mapped.parent_id!, list);
          allIds.push(mapped.id);
        }
      }

      const likedPostIds = new Set<string>();
      if (allIds.length > 0) {
        const likeRes = await client.query<{ post_id: string }>(
          `SELECT post_id
             FROM app_runtime.circle_post_likes
            WHERE tenant_id = $1 AND user_id = $2 AND post_id = ANY($3::text[])`,
          [ctx.tenantId, viewerUserId, allIds],
        );
        for (const r of likeRes.rows) likedPostIds.add(String(r.post_id));
      }

      return { posts, repliesByParent, likedPostIds };
    });
  }

  async countAuthorPosts(ctx: TenantCtx, authorId: string): Promise<number> {
    if (!this.pool) {
      return [...this.postsMem.values()].filter((p) => p.tenant_id === ctx.tenantId && p.author_id === authorId).length;
    }
    return withTenantConnection(this.pool, ctx, async (client) => {
      await this.ensureDemoSeeded(ctx, client);
      const res = await client.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM app_runtime.circle_posts WHERE tenant_id = $1 AND author_id = $2`,
        [ctx.tenantId, authorId],
      );
      return Number(res.rows[0]?.n ?? 0);
    });
  }

  async findPost(ctx: TenantCtx, postId: string): Promise<CirclePostRow | null> {
    if (!this.pool) {
      const p = this.postsMem.get(this.k(ctx.tenantId, postId));
      return p ? { ...p } : null;
    }
    return withTenantConnection(this.pool, ctx, async (client) => {
      await this.ensureDemoSeeded(ctx, client);
      const res = await client.query(
        `SELECT * FROM app_runtime.circle_posts WHERE tenant_id = $1 AND id = $2`,
        [ctx.tenantId, postId],
      );
      return (res.rowCount ?? 0) > 0 ? this.mapPostRow(res.rows[0]) : null;
    });
  }

  async hydratePostGraph(
    ctx: TenantCtx,
    post: CirclePostRow,
    viewerUserId: string,
  ): Promise<{ replies: CirclePostRow[]; likedPostIds: Set<string> }> {
    if (!this.pool) {
      const replies = [...this.postsMem.values()]
        .filter(
          (r) =>
            r.tenant_id === ctx.tenantId &&
            r.parent_id === post.id &&
            (r.status === 'published' || (r.status === 'pending_review' && r.author_id === viewerUserId)),
        )
        .sort((a, b) => a.created_at.localeCompare(b.created_at));
      const ids = [post.id, ...replies.map((r) => r.id)];
      const likedPostIds = new Set<string>();
      for (const id of ids) {
        if (this.likesMem.get(this.k(ctx.tenantId, id))?.has(viewerUserId)) likedPostIds.add(id);
      }
      return { replies, likedPostIds };
    }

    return withTenantConnection(this.pool, ctx, async (client) => {
      const replyRes = await client.query(
        `SELECT *
           FROM app_runtime.circle_posts
          WHERE tenant_id = $1
            AND parent_id = $2
            AND (status = 'published' OR (status = 'pending_review' AND author_id = $3))
          ORDER BY created_at ASC, id ASC`,
        [ctx.tenantId, post.id, viewerUserId],
      );
      const replies = replyRes.rows.map((r) => this.mapPostRow(r));
      const ids = [post.id, ...replies.map((r) => r.id)];
      const likeRes = await client.query<{ post_id: string }>(
        `SELECT post_id FROM app_runtime.circle_post_likes WHERE tenant_id = $1 AND user_id = $2 AND post_id = ANY($3::text[])`,
        [ctx.tenantId, viewerUserId, ids],
      );
      return {
        replies,
        likedPostIds: new Set(likeRes.rows.map((r) => String(r.post_id))),
      };
    });
  }

  async createPost(
    ctx: TenantCtx,
    input: {
      circleId: string;
      parentId: string | null;
      authorId: string;
      nickname: string;
      avatarSeed: number;
      isTeacher: boolean;
      content: string;
      status: PostStatus;
      moderationWhy: ModerationWhy | null;
    },
  ): Promise<CirclePostRow> {
    const id = `p-${randomUUID().slice(0, 12)}`;
    const nowIso = new Date().toISOString();
    const row: CirclePostRow = {
      tenant_id: ctx.tenantId,
      id,
      circle_id: input.circleId,
      parent_id: input.parentId,
      author_id: input.authorId,
      nickname: input.nickname,
      avatar_seed: input.avatarSeed,
      is_teacher: input.isTeacher,
      content: input.content,
      status: input.status,
      moderation_why: input.moderationWhy,
      report_reason: null,
      likes_count: 0,
      version: 1,
      created_at: nowIso,
      updated_at: nowIso,
    };

    if (!this.pool) {
      this.postsMem.set(this.k(ctx.tenantId, id), row);
      return { ...row };
    }

    return withTenantConnection(this.pool, ctx, async (client) => {
      await this.ensureDemoSeeded(ctx, client);
      const res = await client.query(
        `INSERT INTO app_runtime.circle_posts
           (tenant_id, id, circle_id, parent_id, author_id, nickname, avatar_seed, is_teacher,
            content, status, moderation_why, report_reason, likes_count, version, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, NULL, 0, 1, $12::timestamptz, $12::timestamptz)
         RETURNING *`,
        [
          ctx.tenantId,
          id,
          input.circleId,
          input.parentId,
          input.authorId,
          input.nickname,
          input.avatarSeed,
          input.isTeacher,
          input.content,
          input.status,
          input.moderationWhy,
          nowIso,
        ],
      );
      return this.mapPostRow(res.rows[0]);
    });
  }

  /**
   * 仅允许对已发布帖子发起举报（隐藏/下架/退回/未发布帖子返回 null -> 404）。
   */
  async reportPublishedPost(
    ctx: TenantCtx,
    postId: string,
    reporterId: string,
    reason: ReportReason,
  ): Promise<CirclePostRow | null> {
    const reportId = `cpr-${randomUUID()}`;
    const nowIso = new Date().toISOString();

    if (!this.pool) {
      const key = this.k(ctx.tenantId, postId);
      const cur = this.postsMem.get(key);
      if (!cur || cur.status !== 'published') return null;
      const updated: CirclePostRow = {
        ...cur,
        moderation_why: 'reported',
        report_reason: reason,
        updated_at: nowIso,
      };
      this.postsMem.set(key, updated);
      const list = this.reportsMem.get(key) ?? [];
      list.push({ id: reportId, reporter_id: reporterId, reason, created_at: nowIso });
      this.reportsMem.set(key, list);
      return { ...updated };
    }

    return withTenantConnection(this.pool, ctx, async (client) => {
      await this.ensureDemoSeeded(ctx, client);
      const lockRes = await client.query(
        `SELECT * FROM app_runtime.circle_posts WHERE tenant_id = $1 AND id = $2 AND status = 'published' FOR UPDATE`,
        [ctx.tenantId, postId],
      );
      if ((lockRes.rowCount ?? 0) === 0) return null;

      await client.query(
        `INSERT INTO app_runtime.circle_post_reports (tenant_id, id, post_id, reporter_id, reason, created_at)
         VALUES ($1, $2, $3, $4, $5, $6::timestamptz)`,
        [ctx.tenantId, reportId, postId, reporterId, reason, nowIso],
      );
      const uRes = await client.query(
        `UPDATE app_runtime.circle_posts
            SET moderation_why = 'reported',
                report_reason = $3,
                updated_at = $4::timestamptz
          WHERE tenant_id = $1 AND id = $2
          RETURNING *`,
        [ctx.tenantId, postId, reason, nowIso],
      );
      return this.mapPostRow(uRes.rows[0]);
    });
  }

  async listModerationQueue(
    ctx: TenantCtx,
    viewerUserId: string,
  ): Promise<{
    items: CirclePostRow[];
    circleNames: Map<string, string>;
    repliesByParent: Map<string, CirclePostRow[]>;
    likedPostIds: Set<string>;
  }> {
    if (!this.pool) {
      const items = [...this.postsMem.values()]
        .filter(
          (p) =>
            p.tenant_id === ctx.tenantId &&
            p.moderation_why !== null &&
            (p.status === 'pending_review' || (p.moderation_why === 'reported' && p.status === 'published')),
        )
        .sort((a, b) => b.created_at.localeCompare(a.created_at) || a.id.localeCompare(b.id));

      const circleNames = new Map<string, string>();
      for (const c of this.circlesMem.values()) {
        if (c.tenant_id === ctx.tenantId) circleNames.set(c.id, c.name);
      }

      const parentIds = new Set(items.map((p) => p.id));
      const repliesByParent = new Map<string, CirclePostRow[]>();
      const allIds = [...parentIds];
      for (const r of [...this.postsMem.values()]
        .filter((p) => p.tenant_id === ctx.tenantId && p.parent_id && parentIds.has(p.parent_id) && p.status === 'published')
        .sort((a, b) => a.created_at.localeCompare(b.created_at))) {
        const list = repliesByParent.get(r.parent_id!) ?? [];
        list.push(r);
        repliesByParent.set(r.parent_id!, list);
        allIds.push(r.id);
      }

      const likedPostIds = new Set<string>();
      for (const pid of allIds) {
        if (this.likesMem.get(this.k(ctx.tenantId, pid))?.has(viewerUserId)) likedPostIds.add(pid);
      }
      return { items, circleNames, repliesByParent, likedPostIds };
    }

    return withTenantConnection(this.pool, ctx, async (client) => {
      await this.ensureDemoSeeded(ctx, client);
      const qRes = await client.query(
        `SELECT *
           FROM app_runtime.circle_posts
          WHERE tenant_id = $1
            AND moderation_why IS NOT NULL
            AND (status = 'pending_review' OR (moderation_why = 'reported' AND status = 'published'))
          ORDER BY created_at DESC, id ASC`,
        [ctx.tenantId],
      );
      const items = qRes.rows.map((r) => this.mapPostRow(r));

      const cRes = await client.query<{ id: string; name: string }>(
        `SELECT id, name FROM app_runtime.circles WHERE tenant_id = $1`,
        [ctx.tenantId],
      );
      const circleNames = new Map(cRes.rows.map((r) => [String(r.id), String(r.name)]));

      const repliesByParent = new Map<string, CirclePostRow[]>();
      const allIds = items.map((p) => p.id);
      if (items.length > 0) {
        const rRes = await client.query(
          `SELECT *
             FROM app_runtime.circle_posts
            WHERE tenant_id = $1
              AND parent_id = ANY($2::text[])
              AND status = 'published'
            ORDER BY created_at ASC, id ASC`,
          [ctx.tenantId, allIds.slice()],
        );
        for (const row of rRes.rows) {
          const mapped = this.mapPostRow(row);
          const list = repliesByParent.get(mapped.parent_id!) ?? [];
          list.push(mapped);
          repliesByParent.set(mapped.parent_id!, list);
          allIds.push(mapped.id);
        }
      }

      const likedPostIds = new Set<string>();
      if (allIds.length > 0) {
        const lRes = await client.query<{ post_id: string }>(
          `SELECT post_id FROM app_runtime.circle_post_likes WHERE tenant_id = $1 AND user_id = $2 AND post_id = ANY($3::text[])`,
          [ctx.tenantId, viewerUserId, allIds],
        );
        for (const r of lRes.rows) likedPostIds.add(String(r.post_id));
      }

      return { items, circleNames, repliesByParent, likedPostIds };
    });
  }

  /**
   * 原子乐观锁审核更新 + 追加写入不可篡改 circle_moderation_logs。
   */
  async moderatePostOptimistic(
    ctx: TenantCtx,
    params: {
      postId: string;
      expectedVersion: number;
      expectedStatus: PostStatus;
      expectedWhy: ModerationWhy | null;
      nextStatus: PostStatus;
      moderatorId: string;
      moderatorRole: string;
      action: ModerateAction;
    },
  ): Promise<CirclePostRow | null> {
    const nowIso = new Date().toISOString();
    const logId = `cml-${randomUUID()}`;

    if (!this.pool) {
      const key = this.k(ctx.tenantId, params.postId);
      const cur = this.postsMem.get(key);
      if (
        !cur ||
        cur.version !== params.expectedVersion ||
        cur.status !== params.expectedStatus ||
        cur.moderation_why !== params.expectedWhy
      ) {
        return null;
      }
      const nextVersion = cur.version + 1;
      const updated: CirclePostRow = {
        ...cur,
        status: params.nextStatus,
        moderation_why: null,
        report_reason: params.nextStatus === 'published' ? null : cur.report_reason,
        version: nextVersion,
        updated_at: nowIso,
      };
      this.postsMem.set(key, updated);

      const logs = this.moderationLogsMem.get(key) ?? [];
      logs.push({
        tenant_id: ctx.tenantId,
        id: logId,
        post_id: params.postId,
        moderator_id: params.moderatorId,
        moderator_role: params.moderatorRole,
        action: params.action,
        from_status: params.expectedStatus,
        to_status: params.nextStatus,
        prev_version: params.expectedVersion,
        new_version: nextVersion,
        seq: ++this.memSeq,
        created_at: nowIso,
      });
      this.moderationLogsMem.set(key, logs);
      return { ...updated };
    }

    return withTenantConnection(this.pool, ctx, async (client) => {
      await this.ensureDemoSeeded(ctx, client);
      const uRes = await client.query(
        `UPDATE app_runtime.circle_posts
            SET status = $4,
                moderation_why = NULL,
                report_reason = CASE WHEN $4 = 'published' THEN NULL ELSE report_reason END,
                version = version + 1,
                updated_at = $5::timestamptz
          WHERE tenant_id = $1
            AND id = $2
            AND version = $3
            AND status = $6
            AND moderation_why IS NOT DISTINCT FROM $7
          RETURNING *`,
        [
          ctx.tenantId,
          params.postId,
          params.expectedVersion,
          params.nextStatus,
          nowIso,
          params.expectedStatus,
          params.expectedWhy,
        ],
      );
      if ((uRes.rowCount ?? 0) === 0) return null;

      const updated = this.mapPostRow(uRes.rows[0]);
      await client.query(
        `INSERT INTO app_runtime.circle_moderation_logs
           (tenant_id, id, post_id, moderator_id, moderator_role, action, from_status, to_status, prev_version, new_version, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::timestamptz)`,
        [
          ctx.tenantId,
          logId,
          params.postId,
          params.moderatorId,
          params.moderatorRole,
          params.action,
          params.expectedStatus,
          params.nextStatus,
          params.expectedVersion,
          updated.version,
          nowIso,
        ],
      );
      return updated;
    });
  }

  async listModerationLogs(ctx: TenantCtx, postId: string): Promise<CircleModerationLogRow[]> {
    if (!this.pool) {
      return (this.moderationLogsMem.get(this.k(ctx.tenantId, postId)) ?? []).map((l) => ({ ...l }));
    }
    return withTenantConnection(this.pool, ctx, async (client) => {
      const res = await client.query(
        `SELECT * FROM app_runtime.circle_moderation_logs WHERE tenant_id = $1 AND post_id = $2 ORDER BY seq ASC`,
        [ctx.tenantId, postId],
      );
      return res.rows.map((r) => ({
        tenant_id: String(r.tenant_id),
        id: String(r.id),
        post_id: String(r.post_id),
        moderator_id: String(r.moderator_id),
        moderator_role: String(r.moderator_role),
        action: r.action as ModerateAction,
        from_status: r.from_status as PostStatus,
        to_status: r.to_status as PostStatus,
        prev_version: Number(r.prev_version),
        new_version: Number(r.new_version),
        seq: Number(r.seq),
        created_at: new Date(r.created_at).toISOString(),
      }));
    });
  }

  /**
   * 事务内 FOR UPDATE 行锁原子切换/幂等设置点赞并精确维护 likes_count。
   * 仅允许对 status === 'published' 的帖子点赞；隐藏/下架/未发布帖子返回 null -> 404。
   */
  async atomicLikePost(
    ctx: TenantCtx,
    postId: string,
    userId: string,
    desiredLiked?: boolean,
  ): Promise<{ liked: boolean; like_count: number; circle_id: string } | null> {
    if (!this.pool) {
      const key = this.k(ctx.tenantId, postId);
      const cur = this.postsMem.get(key);
      if (!cur || cur.status !== 'published') return null;

      const set = this.likesMem.get(key) ?? new Set<string>();
      const currentlyLiked = set.has(userId);
      const targetLiked = desiredLiked !== undefined ? desiredLiked : !currentlyLiked;

      let nextCount = cur.likes_count;
      if (targetLiked && !currentlyLiked) {
        set.add(userId);
        nextCount += 1;
      } else if (!targetLiked && currentlyLiked) {
        set.delete(userId);
        nextCount = Math.max(0, nextCount - 1);
      }
      this.likesMem.set(key, set);
      this.postsMem.set(key, { ...cur, likes_count: nextCount, updated_at: new Date().toISOString() });
      return { liked: targetLiked, like_count: nextCount, circle_id: cur.circle_id };
    }

    return withTenantConnection(this.pool, ctx, async (client) => {
      await this.ensureDemoSeeded(ctx, client);
      const lockRes = await client.query<{ id: string; circle_id: string; status: PostStatus; likes_count: number }>(
        `SELECT id, circle_id, status, likes_count
           FROM app_runtime.circle_posts
          WHERE tenant_id = $1 AND id = $2
          FOR UPDATE`,
        [ctx.tenantId, postId],
      );
      if ((lockRes.rowCount ?? 0) === 0) return null;
      const row = lockRes.rows[0];
      if (row.status !== 'published') return null;

      let liked: boolean;
      let likeCount = Number(row.likes_count);

      if (desiredLiked === true) {
        const ins = await client.query(
          `INSERT INTO app_runtime.circle_post_likes (tenant_id, post_id, user_id)
           VALUES ($1, $2, $3)
           ON CONFLICT (tenant_id, post_id, user_id) DO NOTHING
           RETURNING 1`,
          [ctx.tenantId, postId, userId],
        );
        if ((ins.rowCount ?? 0) === 1) {
          const u = await client.query<{ likes_count: number }>(
            `UPDATE app_runtime.circle_posts
                SET likes_count = likes_count + 1, updated_at = now()
              WHERE tenant_id = $1 AND id = $2
              RETURNING likes_count`,
            [ctx.tenantId, postId],
          );
          likeCount = Number(u.rows[0].likes_count);
        }
        liked = true;
      } else if (desiredLiked === false) {
        const del = await client.query(
          `DELETE FROM app_runtime.circle_post_likes
            WHERE tenant_id = $1 AND post_id = $2 AND user_id = $3
            RETURNING 1`,
          [ctx.tenantId, postId, userId],
        );
        if ((del.rowCount ?? 0) === 1) {
          const u = await client.query<{ likes_count: number }>(
            `UPDATE app_runtime.circle_posts
                SET likes_count = GREATEST(0, likes_count - 1), updated_at = now()
              WHERE tenant_id = $1 AND id = $2
              RETURNING likes_count`,
            [ctx.tenantId, postId],
          );
          likeCount = Number(u.rows[0].likes_count);
        }
        liked = false;
      } else {
        const del = await client.query(
          `DELETE FROM app_runtime.circle_post_likes
            WHERE tenant_id = $1 AND post_id = $2 AND user_id = $3
            RETURNING 1`,
          [ctx.tenantId, postId, userId],
        );
        if ((del.rowCount ?? 0) === 1) {
          const u = await client.query<{ likes_count: number }>(
            `UPDATE app_runtime.circle_posts
                SET likes_count = GREATEST(0, likes_count - 1), updated_at = now()
              WHERE tenant_id = $1 AND id = $2
              RETURNING likes_count`,
            [ctx.tenantId, postId],
          );
          likeCount = Number(u.rows[0].likes_count);
          liked = false;
        } else {
          const ins = await client.query(
            `INSERT INTO app_runtime.circle_post_likes (tenant_id, post_id, user_id)
             VALUES ($1, $2, $3)
             ON CONFLICT (tenant_id, post_id, user_id) DO NOTHING
             RETURNING 1`,
            [ctx.tenantId, postId, userId],
          );
          if ((ins.rowCount ?? 0) === 1) {
            const u = await client.query<{ likes_count: number }>(
              `UPDATE app_runtime.circle_posts
                  SET likes_count = likes_count + 1, updated_at = now()
                WHERE tenant_id = $1 AND id = $2
                RETURNING likes_count`,
              [ctx.tenantId, postId],
            );
            likeCount = Number(u.rows[0].likes_count);
          }
          liked = true;
        }
      }

      return { liked, like_count: likeCount, circle_id: String(row.circle_id) };
    });
  }
}
