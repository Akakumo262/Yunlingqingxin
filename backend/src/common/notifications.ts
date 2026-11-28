import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { fixtures } from '@yunling/contracts/dist/mock';
import type { Notice, NoticeKind, NoticeList } from '@yunling/contracts';
import { Problem } from './problem';
import { withTenantConnection, type TenantCtx } from '../infra/db';

const DAY = 86_400_000;
const HOUR = 3_600_000;

interface SeedNotice {
  id: string;
  userId: string;
  kind: NoticeKind;
  title: string;
  body: string;
  link?: Notice['link'];
  offsetMs: number;
}

const DEMO_NOTICE_SEEDS: SeedNotice[] = [
  { id: 'n-seed-1', userId: 's1', kind: 'content', title: '李老师给全班推荐了一篇内容', body: '《考试时一紧张就大脑空白》：下周月考，考前可以看看这篇。', link: { page: 'content', id: 'lrn12' }, offsetMs: -1 * DAY },
  { id: 'n-seed-2', userId: 's1', kind: 'activity', title: '扎染体验课后天开始', body: '周四 14:00，美术教室。记得穿不怕染色的旧衣服。', link: { page: 'activity', id: 'a04' }, offsetMs: -3 * HOUR },
  { id: 'n-seed-3', userId: 's1', kind: 'circle', title: '有人回复了你', body: '“歪掉的云最好看。”', link: { page: 'circle', id: 'cr5' }, offsetMs: -14 * HOUR },
  { id: 'n-seed-4', userId: 'g1', kind: 'note', title: '李老师发来一张沟通单', body: '青禾这周主动帮同学讲了一道数学题……', link: { page: 'notes' }, offsetMs: -1 * DAY },
  { id: 'n-seed-5', userId: 'g1', kind: 'activity', title: '环湖健步走开始报名', body: '欢迎和孩子一起参加。校外活动需要您确认后才算报名成功。', link: { page: 'summary' }, offsetMs: -2 * DAY },
  { id: 'n-seed-6', userId: 't1', kind: 'alert', title: '有一条需要你留意的提醒', body: '小满：连续 5 天心情偏低，另有 1 次课堂观察记录', link: { page: 'today', id: 'al1' }, offsetMs: -4 * HOUR },
  { id: 'n-seed-7', userId: 't1', kind: 'note', title: '小满的家长回复了沟通单', body: '“他这几天确实睡得晚……”', link: { page: 'notes' }, offsetMs: -2 * DAY + 4 * HOUR },
  { id: 'n-seed-8', userId: 't2', kind: 'appointment', title: '有同学预约了面谈', body: '晚风预约了明天 16:40 的时间，想聊“和同学的事”。', link: { page: 'appointments' }, offsetMs: -1 * DAY },
  { id: 'n-seed-9', userId: 't3', kind: 'system', title: '有一条导出申请等你批准', body: '李老师申请导出“班级周报”。', link: { page: 'exports' }, offsetMs: -5 * HOUR },
  { id: 'n-seed-10', userId: 'e1', kind: 'system', title: '有一条导出申请等你批准', body: '李老师申请导出“班级周报”。', link: { page: 'exports' }, offsetMs: -5 * HOUR },
  { id: 'n-seed-11', userId: 'o1', kind: 'content', title: '有 3 条内容等待审核', body: '其中 1 条被机审拦截，需要人工复核。', link: { page: 'contents' }, offsetMs: -3 * HOUR },
  { id: 'n-seed-12', userId: 'i1', kind: 'system', title: '欢迎使用协作端', body: '学校发来转介时，会出现在“转介收件箱”。', link: { page: 'referrals' }, offsetMs: -6 * DAY },
];

/**
 * 权威站内通知中心底座（ARCH-02）：
 * - 持久化到 app_runtime.notifications（FORCE RLS）；
 * - 供预警确认、五育见证、家校互动及通知中心读写统一调用。
 */
export class NotificationService {
  private readonly memory = new Map<string, Notice[]>();
  private readonly seededPgTenants = new Set<string>();

  constructor(private readonly pool: Pool | null) {
    this.seedMemoryTenant(fixtures.TENANT_ID);
  }

  private mk(tenantId: string, userId: string): string {
    return `${tenantId}:${userId}`;
  }

  private seedMemoryTenant(tenantId: string) {
    if (tenantId !== fixtures.TENANT_ID) return;
    const now = Date.now();
    for (const s of DEMO_NOTICE_SEEDS) {
      const key = this.mk(tenantId, s.userId);
      const list = this.memory.get(key) ?? [];
      if (list.some((x) => x.id === s.id)) continue;
      list.push({
        id: s.id,
        kind: s.kind,
        title: s.title,
        body: s.body,
        ...(s.link ? { link: s.link } : {}),
        read: false,
        created_at: new Date(now + s.offsetMs).toISOString(),
      });
      list.sort((a, b) => b.created_at.localeCompare(a.created_at));
      this.memory.set(key, list);
    }
  }

  async ensureSeeded(ctx: TenantCtx): Promise<void> {
    if (!this.pool || ctx.tenantId !== fixtures.TENANT_ID || this.seededPgTenants.has(ctx.tenantId)) return;
    await withTenantConnection(this.pool, ctx, async (client) => {
      const now = Date.now();
      for (const s of DEMO_NOTICE_SEEDS) {
        await client.query(
          `INSERT INTO app_runtime.notifications (tenant_id, id, user_id, kind, title, body, link, read, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, false, $8::timestamptz)
           ON CONFLICT (tenant_id, id) DO NOTHING`,
          [ctx.tenantId, s.id, s.userId, s.kind, s.title, s.body, s.link ? JSON.stringify(s.link) : null, new Date(now + s.offsetMs).toISOString()],
        );
      }
      this.seededPgTenants.add(ctx.tenantId);
    });
  }

  async notify(
    ctx: TenantCtx,
    userIds: string[],
    kind: NoticeKind,
    title: string,
    body: string,
    link?: Notice['link'],
  ): Promise<void> {
    const targets = [...new Set(userIds.filter(Boolean))];
    if (!targets.length) return;
    const createdAt = new Date().toISOString();

    if (!this.pool) {
      for (const uid of targets) {
        const key = this.mk(ctx.tenantId, uid);
        const item: Notice = {
          id: `n-${randomUUID()}`,
          kind,
          title,
          body,
          ...(link ? { link } : {}),
          read: false,
          created_at: createdAt,
        };
        this.memory.set(key, [item, ...(this.memory.get(key) ?? [])]);
      }
      return;
    }

    await withTenantConnection(this.pool, ctx, async (client) => {
      for (const uid of targets) {
        await client.query(
          `INSERT INTO app_runtime.notifications (tenant_id, id, user_id, kind, title, body, link, read, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, false, $8::timestamptz)`,
          [ctx.tenantId, `n-${randomUUID()}`, uid, kind, title, body, link ? JSON.stringify(link) : null, createdAt],
        );
      }
    });
  }

  async list(ctx: TenantCtx, userId: string): Promise<NoticeList> {
    await this.ensureSeeded(ctx);
    if (!this.pool) {
      const items = this.memory.get(this.mk(ctx.tenantId, userId)) ?? [];
      return { items: items.slice(0, 50), unread: items.filter((n) => !n.read).length };
    }
    return withTenantConnection(this.pool, ctx, async (client) => {
      const rows = await client.query<{
        id: string;
        kind: NoticeKind;
        title: string;
        body: string;
        link: Notice['link'] | null;
        read: boolean;
        created_at: Date | string;
      }>(
        `SELECT id, kind, title, body, link, read, created_at
           FROM app_runtime.notifications
          WHERE tenant_id = $1 AND user_id = $2
          ORDER BY created_at DESC, id DESC
          LIMIT 50`,
        [ctx.tenantId, userId],
      );
      const unreadRes = await client.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM app_runtime.notifications WHERE tenant_id = $1 AND user_id = $2 AND read = false`,
        [ctx.tenantId, userId],
      );
      return {
        items: rows.rows.map((r) => ({
          id: r.id,
          kind: r.kind,
          title: r.title,
          body: r.body,
          ...(r.link ? { link: r.link } : {}),
          read: r.read,
          created_at: new Date(r.created_at).toISOString(),
        })),
        unread: unreadRes.rows[0]?.n ?? 0,
      };
    });
  }

  async unreadCount(ctx: TenantCtx, userId: string): Promise<number> {
    await this.ensureSeeded(ctx);
    if (!this.pool) {
      return (this.memory.get(this.mk(ctx.tenantId, userId)) ?? []).filter((n) => !n.read).length;
    }
    return withTenantConnection(this.pool, ctx, async (client) => {
      const r = await client.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM app_runtime.notifications WHERE tenant_id = $1 AND user_id = $2 AND read = false`,
        [ctx.tenantId, userId],
      );
      return r.rows[0]?.n ?? 0;
    });
  }

  async markRead(ctx: TenantCtx, userId: string, noticeId: string): Promise<Notice> {
    await this.ensureSeeded(ctx);
    if (!this.pool) {
      const item = (this.memory.get(this.mk(ctx.tenantId, userId)) ?? []).find((x) => x.id === noticeId);
      if (!item) throw new Problem(404, 'NOT_FOUND', '通知不存在');
      item.read = true;
      return item;
    }
    return withTenantConnection(this.pool, ctx, async (client) => {
      const r = await client.query<{
        id: string;
        kind: NoticeKind;
        title: string;
        body: string;
        link: Notice['link'] | null;
        read: boolean;
        created_at: Date | string;
      }>(
        `UPDATE app_runtime.notifications
            SET read = true
          WHERE tenant_id = $1 AND user_id = $2 AND id = $3
          RETURNING id, kind, title, body, link, read, created_at`,
        [ctx.tenantId, userId, noticeId],
      );
      const row = r.rows[0];
      if (!row) throw new Problem(404, 'NOT_FOUND', '通知不存在');
      return {
        id: row.id,
        kind: row.kind,
        title: row.title,
        body: row.body,
        ...(row.link ? { link: row.link } : {}),
        read: row.read,
        created_at: new Date(row.created_at).toISOString(),
      };
    });
  }

  async markAllRead(ctx: TenantCtx, userId: string): Promise<{ ok: true }> {
    await this.ensureSeeded(ctx);
    if (!this.pool) {
      for (const n of this.memory.get(this.mk(ctx.tenantId, userId)) ?? []) n.read = true;
      return { ok: true };
    }
    await withTenantConnection(this.pool, ctx, async (client) => {
      await client.query(
        `UPDATE app_runtime.notifications SET read = true WHERE tenant_id = $1 AND user_id = $2 AND read = false`,
        [ctx.tenantId, userId],
      );
    });
    return { ok: true };
  }
}
