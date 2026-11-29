import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { fixtures } from '@yunling/contracts/dist/mock';
import type {
  CareerCard,
  CareerCardType,
  ContentCard,
  ContentChannel,
  ContentStatus,
  ContentType,
} from '@yunling/contracts';
import { withTenantConnection, type TenantCtx } from '../../infra/db';

export type { TenantCtx } from '../../infra/db';

const DAY = 86_400_000;
const HOUR = 3_600_000;

export interface ContentRow {
  tenant_id: string;
  id: string;
  channel: ContentChannel;
  type: ContentType;
  title: string;
  summary: string;
  body: string;
  cover_url: string | null;
  video_url: string | null;
  duration: number | null;
  minutes: number;
  source: string;
  author: string;
  license: string;
  age_label: string;
  status: ContentStatus;
  tags: string[];
  takeaways: string[];
  reviewed_by: string | null;
  published_at: string | null;
  version: number;
  sort_order: number;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface ContentReviewLogRow {
  tenant_id: string;
  id: string;
  content_id: string;
  stage: 'ai' | 'team' | 'tri_party';
  result: 'pass' | 'reject';
  reviewer_id: string | null;
  reviewer_name: string;
  reason: string | null;
  seq: number;
  created_at: string;
}

export interface CareerCardRow {
  tenant_id: string;
  id: string;
  type: CareerCardType;
  title: string;
  tagline: string;
  region: string;
  sections: { heading: string; text: string }[];
  source: string;
  updated_at: string;
  sort_order: number;
}

export interface ContentCollectionRow {
  tenant_id: string;
  id: string;
  title: string;
  intro: string;
  channel: ContentChannel;
  content_ids: string[];
  sort_order: number;
}

export interface RawDiscoveryRecord {
  content_id: string;
  external_url: string;
  source_verified: boolean;
  discover_kind: NonNullable<ContentCard['discover_kind']>;
  audience_stages?: string[];
  deadline?: string | null;
  location?: string | null;
}

/**
 * 经过安全边界裁剪的发现流元数据：
 * 严格遵循 DEV_MEMORY.md 红线——默认 source_verified=false，
 * 仅当 source_verified=true 时对外输出 external_url 与扩展元数据。
 */
export type SafeDiscoveryMeta =
  | { source_verified: false }
  | {
      source_verified: true;
      external_url: string;
      discover_kind: NonNullable<ContentCard['discover_kind']>;
      audience_stages: string[];
      deadline?: string;
      location?: string;
    };

export class ContentCareerRepository {
  private readonly contentsMem = new Map<string, ContentRow>();
  private readonly reviewLogsMem = new Map<string, ContentReviewLogRow[]>();
  private readonly careerCardsMem = new Map<string, CareerCardRow>();
  private readonly collectionsMem = new Map<string, ContentCollectionRow>();
  private readonly favoritesMem = new Map<string, Array<{ contentId: string; seq: number }>>();
  private readonly completionsMem = new Map<string, Set<string>>();
  private readonly feedbacksMem = new Map<string, boolean>();
  private readonly discoveryMem = new Map<string, RawDiscoveryRecord>();
  private seededPgDemo = false;
  private memSeq = 0;

  constructor(private readonly pool: Pool | null) {
    this.seedMemoryDemoTenant();
  }

  private k(tenantId: string, id: string): string {
    return `${tenantId}:${id}`;
  }

  private uk(tenantId: string, userId: string): string {
    return `${tenantId}:${userId}`;
  }

  private uck(tenantId: string, userId: string, contentId: string): string {
    return `${tenantId}:${userId}:${contentId}`;
  }

  private seedMemoryDemoTenant() {
    const tid = fixtures.TENANT_ID;
    const now = Date.now();

    fixtures.CONTENTS.forEach((c, idx) => {
      const createdAt = c.published_at ?? new Date(now - (idx + 1) * HOUR).toISOString();
      this.contentsMem.set(this.k(tid, c.id), {
        tenant_id: tid,
        id: c.id,
        channel: c.channel,
        type: c.type,
        title: c.title,
        summary: c.summary ?? '',
        body: c.body,
        cover_url: c.cover_url ?? null,
        video_url: c.video_url ?? null,
        duration: c.duration ?? null,
        minutes: c.minutes,
        source: c.source,
        author: c.author,
        license: c.license,
        age_label: c.age_label ?? '初中—高中',
        status: c.status,
        tags: [...(c.tags ?? [])],
        takeaways: [...(c.takeaways ?? [])],
        reviewed_by: c.reviewed_by ?? null,
        published_at: c.published_at ?? null,
        version: 1,
        sort_order: idx + 1,
        created_by: null,
        created_at: createdAt,
        updated_at: createdAt,
      });
    });

    const reviewSeeds: Array<[string, string, 'ai' | 'team' | 'tri_party', 'pass' | 'reject', string | null, string, string | null, string]> = [
      ['crl-seed-1', 'ct11', 'ai', 'pass', null, 'AI 机审', null, new Date(now - 5 * HOUR).toISOString()],
      ['crl-seed-2', 'ct12', 'ai', 'pass', null, 'AI 机审', null, new Date(now - 2 * DAY).toISOString()],
      ['crl-seed-3', 'ct12', 'team', 'pass', 'o1', '平台运营', null, new Date(now - 1 * DAY).toISOString()],
      ['crl-seed-4', 'ct13', 'ai', 'reject', null, 'AI 机审', '缺少授权证明', new Date(now - 3 * HOUR).toISOString()],
    ];
    for (const [id, contentId, stage, result, reviewerId, reviewerName, reason, createdAt] of reviewSeeds) {
      const key = this.k(tid, contentId);
      const list = this.reviewLogsMem.get(key) ?? [];
      list.push({
        tenant_id: tid,
        id,
        content_id: contentId,
        stage,
        result,
        reviewer_id: reviewerId,
        reviewer_name: reviewerName,
        reason,
        seq: ++this.memSeq,
        created_at: createdAt,
      });
      this.reviewLogsMem.set(key, list);
    }

    fixtures.CAREER_CARDS.forEach((cc, idx) => {
      this.careerCardsMem.set(this.k(tid, cc.id), {
        tenant_id: tid,
        id: cc.id,
        type: cc.type,
        title: cc.title,
        tagline: cc.tagline,
        region: cc.region,
        sections: cc.sections.map((s) => ({ heading: s.heading, text: s.text })),
        source: cc.source,
        updated_at: cc.updated_at,
        sort_order: idx + 1,
      });
    });

    fixtures.COLLECTIONS.forEach((col, idx) => {
      this.collectionsMem.set(this.k(tid, col.id), {
        tenant_id: tid,
        id: col.id,
        title: col.title,
        intro: col.intro,
        channel: col.channel,
        content_ids: [...col.ids],
        sort_order: idx + 1,
      });
    });

    this.favoritesMem.set(
      this.uk(tid, 's1'),
      ['psy14', 'lrn01', 'car01'].map((contentId) => ({ contentId, seq: ++this.memSeq })),
    );
    this.completionsMem.set(this.uk(tid, 's1'), new Set(['ct1', 'psy14', 'lrn01']));
  }

  /** 仅供离线单测（pool === null）注入发现流元数据，默认强制 source_verified = false */
  upsertDiscoveryForTest(record: Omit<RawDiscoveryRecord, 'source_verified'> & { source_verified?: boolean }) {
    if (this.pool) {
      throw new Error('upsertDiscoveryForTest is only permitted in offline unit tests (pool === null)');
    }
    this.discoveryMem.set(record.content_id, {
      ...record,
      source_verified: Boolean(record.source_verified ?? false),
    });
  }

  private async ensureDemoSeeded(ctx: TenantCtx, client: PoolClient): Promise<void> {
    if (ctx.tenantId !== fixtures.TENANT_ID || this.seededPgDemo) return;
    const check = await client.query(`SELECT 1 FROM app_runtime.contents WHERE tenant_id = $1 LIMIT 1`, [ctx.tenantId]);
    if ((check.rowCount ?? 0) > 0) {
      this.seededPgDemo = true;
      return;
    }

    const now = Date.now();
    for (let idx = 0; idx < fixtures.CONTENTS.length; idx += 1) {
      const c = fixtures.CONTENTS[idx];
      const createdAt = c.published_at ?? new Date(now - (idx + 1) * HOUR).toISOString();
      await client.query(
        `INSERT INTO app_runtime.contents
           (tenant_id, id, channel, type, title, summary, body, cover_url, video_url, duration, minutes,
            source, author, license, age_label, status, tags, takeaways, reviewed_by, published_at,
            version, sort_order, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11,
                 $12, $13, $14, $15, $16, $17::text[], $18::text[], $19, $20::timestamptz,
                 1, $21, $22::timestamptz, $22::timestamptz)
         ON CONFLICT (tenant_id, id) DO NOTHING`,
        [
          ctx.tenantId,
          c.id,
          c.channel,
          c.type,
          c.title,
          c.summary ?? '',
          c.body,
          c.cover_url ?? null,
          c.video_url ?? null,
          c.duration ?? null,
          c.minutes,
          c.source,
          c.author,
          c.license,
          c.age_label ?? '初中—高中',
          c.status,
          c.tags ?? [],
          c.takeaways ?? [],
          c.reviewed_by ?? null,
          c.published_at ?? null,
          idx + 1,
          createdAt,
        ],
      );
    }

    const reviewSeeds = [
      ['crl-seed-1', 'ct11', 'ai', 'pass', null, 'AI 机审', null, new Date(now - 5 * HOUR).toISOString()],
      ['crl-seed-2', 'ct12', 'ai', 'pass', null, 'AI 机审', null, new Date(now - 2 * DAY).toISOString()],
      ['crl-seed-3', 'ct12', 'team', 'pass', 'o1', '平台运营', null, new Date(now - 1 * DAY).toISOString()],
      ['crl-seed-4', 'ct13', 'ai', 'reject', null, 'AI 机审', '缺少授权证明', new Date(now - 3 * HOUR).toISOString()],
    ];
    for (const [rid, cid, stage, res, revId, revName, reason, atIso] of reviewSeeds) {
      await client.query(
        `INSERT INTO app_runtime.content_review_logs
           (tenant_id, id, content_id, stage, result, reviewer_id, reviewer_name, reason, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::timestamptz)
         ON CONFLICT (tenant_id, id) DO NOTHING`,
        [ctx.tenantId, rid, cid, stage, res, revId, revName, reason, atIso],
      );
    }

    for (let idx = 0; idx < fixtures.CAREER_CARDS.length; idx += 1) {
      const cc = fixtures.CAREER_CARDS[idx];
      await client.query(
        `INSERT INTO app_runtime.career_cards
           (tenant_id, id, type, title, tagline, region, sections, source, updated_at, sort_order)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10)
         ON CONFLICT (tenant_id, id) DO NOTHING`,
        [ctx.tenantId, cc.id, cc.type, cc.title, cc.tagline, cc.region, JSON.stringify(cc.sections ?? []), cc.source, cc.updated_at, idx + 1],
      );
    }

    for (let idx = 0; idx < fixtures.COLLECTIONS.length; idx += 1) {
      const col = fixtures.COLLECTIONS[idx];
      await client.query(
        `INSERT INTO app_runtime.content_collections
           (tenant_id, id, title, intro, channel, content_ids, sort_order)
         VALUES ($1, $2, $3, $4, $5, $6::text[], $7)
         ON CONFLICT (tenant_id, id) DO NOTHING`,
        [ctx.tenantId, col.id, col.title, col.intro, col.channel, col.ids ?? [], idx + 1],
      );
    }

    for (const favId of ['psy14', 'lrn01', 'car01']) {
      await client.query(
        `INSERT INTO app_runtime.content_favorites (tenant_id, user_id, content_id)
         VALUES ($1, 's1', $2)
         ON CONFLICT (tenant_id, user_id, content_id) DO NOTHING`,
        [ctx.tenantId, favId],
      );
    }
    for (const doneId of ['ct1', 'psy14', 'lrn01']) {
      await client.query(
        `INSERT INTO app_runtime.content_completions (tenant_id, user_id, content_id)
         VALUES ($1, 's1', $2)
         ON CONFLICT (tenant_id, user_id, content_id) DO NOTHING`,
        [ctx.tenantId, doneId],
      );
    }
    this.seededPgDemo = true;
  }

  private mapContentRow(r: Record<string, unknown>): ContentRow {
    return {
      tenant_id: String(r.tenant_id),
      id: String(r.id),
      channel: r.channel as ContentChannel,
      type: r.type as ContentType,
      title: String(r.title),
      summary: String(r.summary ?? ''),
      body: String(r.body),
      cover_url: r.cover_url ? String(r.cover_url) : null,
      video_url: r.video_url ? String(r.video_url) : null,
      duration: r.duration !== null && r.duration !== undefined ? Number(r.duration) : null,
      minutes: Number(r.minutes),
      source: String(r.source),
      author: String(r.author),
      license: String(r.license),
      age_label: String(r.age_label),
      status: r.status as ContentStatus,
      tags: Array.isArray(r.tags) ? r.tags.map(String) : [],
      takeaways: Array.isArray(r.takeaways) ? r.takeaways.map(String) : [],
      reviewed_by: r.reviewed_by ? String(r.reviewed_by) : null,
      published_at: r.published_at ? new Date(r.published_at as string | Date).toISOString() : null,
      version: Number(r.version),
      sort_order: Number(r.sort_order ?? 0),
      created_by: r.created_by ? String(r.created_by) : null,
      created_at: new Date(r.created_at as string | Date).toISOString(),
      updated_at: new Date(r.updated_at as string | Date).toISOString(),
    };
  }

  private mapReviewLogRow(r: Record<string, unknown>): ContentReviewLogRow {
    return {
      tenant_id: String(r.tenant_id),
      id: String(r.id),
      content_id: String(r.content_id),
      stage: r.stage as 'ai' | 'team' | 'tri_party',
      result: r.result as 'pass' | 'reject',
      reviewer_id: r.reviewer_id ? String(r.reviewer_id) : null,
      reviewer_name: String(r.reviewer_name),
      reason: r.reason ? String(r.reason) : null,
      seq: Number(r.seq ?? 0),
      created_at: new Date(r.created_at as string | Date).toISOString(),
    };
  }

  private sanitizeDiscoveryRecord(raw: RawDiscoveryRecord): SafeDiscoveryMeta {
    if (!raw.source_verified) {
      return { source_verified: false };
    }
    return {
      source_verified: true,
      external_url: String(raw.external_url),
      discover_kind: raw.discover_kind,
      audience_stages: Array.isArray(raw.audience_stages) ? raw.audience_stages.map(String) : [],
      ...(raw.deadline ? { deadline: new Date(raw.deadline).toISOString() } : {}),
      ...(raw.location ? { location: String(raw.location) } : {}),
    };
  }

  async loadDiscoveryMap(contentIds: string[]): Promise<Map<string, SafeDiscoveryMeta>> {
    const uniqueIds = [...new Set(contentIds.filter(Boolean))];
    const out = new Map<string, SafeDiscoveryMeta>();
    if (!uniqueIds.length) return out;

    if (!this.pool) {
      for (const id of uniqueIds) {
        const hit = this.discoveryMem.get(id);
        if (hit) out.set(id, this.sanitizeDiscoveryRecord(hit));
      }
      return out;
    }

    const res = await this.pool.query(
      `SELECT content_id, external_url, source_verified, discover_kind, audience_stages, deadline, location
         FROM cnt.content_discovery
        WHERE content_id = ANY($1::text[])`,
      [uniqueIds],
    );
    for (const row of res.rows) {
      out.set(
        String(row.content_id),
        this.sanitizeDiscoveryRecord({
          content_id: String(row.content_id),
          external_url: String(row.external_url),
          source_verified: Boolean(row.source_verified),
          discover_kind: row.discover_kind as NonNullable<ContentCard['discover_kind']>,
          audience_stages: Array.isArray(row.audience_stages) ? row.audience_stages.map(String) : [],
          deadline: row.deadline ? new Date(row.deadline).toISOString() : null,
          location: row.location ? String(row.location) : null,
        }),
      );
    }
    return out;
  }

  async listContents(
    ctx: TenantCtx,
    filter: {
      status?: ContentStatus;
      statuses?: ContentStatus[];
      channel?: ContentChannel;
      allowedChannels?: ContentChannel[];
    } = {},
  ): Promise<ContentRow[]> {
    if (filter.allowedChannels && filter.allowedChannels.length === 0) return [];
    if (filter.channel && filter.allowedChannels && !filter.allowedChannels.includes(filter.channel)) {
      return [];
    }

    if (!this.pool) {
      const rows = [...this.contentsMem.values()].filter((r) => r.tenant_id === ctx.tenantId);
      return rows
        .filter((r) => (!filter.status || r.status === filter.status))
        .filter((r) => (!filter.statuses || filter.statuses.includes(r.status)))
        .filter((r) => (!filter.channel || r.channel === filter.channel))
        .filter((r) => (!filter.allowedChannels || filter.allowedChannels.includes(r.channel)))
        .sort((a, b) => a.sort_order - b.sort_order || b.created_at.localeCompare(a.created_at));
    }

    return withTenantConnection(this.pool, ctx, async (client) => {
      await this.ensureDemoSeeded(ctx, client);
      const clauses = ['tenant_id = $1'];
      const params: unknown[] = [ctx.tenantId];

      if (filter.status) {
        params.push(filter.status);
        clauses.push(`status = $${params.length}`);
      }
      if (filter.statuses && filter.statuses.length > 0) {
        params.push(filter.statuses);
        clauses.push(`status = ANY($${params.length}::text[])`);
      }
      if (filter.channel) {
        params.push(filter.channel);
        clauses.push(`channel = $${params.length}`);
      }
      if (filter.allowedChannels) {
        params.push(filter.allowedChannels);
        clauses.push(`channel = ANY($${params.length}::text[])`);
      }

      const res = await client.query(
        `SELECT *
           FROM app_runtime.contents
          WHERE ${clauses.join(' AND ')}
          ORDER BY sort_order ASC, created_at DESC, id ASC`,
        params,
      );
      return res.rows.map((r) => this.mapContentRow(r));
    });
  }

  async findContent(ctx: TenantCtx, contentId: string): Promise<ContentRow | null> {
    if (!contentId) return null;
    if (!this.pool) {
      return this.contentsMem.get(this.k(ctx.tenantId, contentId)) ?? null;
    }
    return withTenantConnection(this.pool, ctx, async (client) => {
      await this.ensureDemoSeeded(ctx, client);
      const res = await client.query(
        `SELECT * FROM app_runtime.contents WHERE tenant_id = $1 AND id = $2`,
        [ctx.tenantId, contentId],
      );
      return res.rows[0] ? this.mapContentRow(res.rows[0]) : null;
    });
  }

  async findContentsByIds(ctx: TenantCtx, contentIds: string[]): Promise<Map<string, ContentRow>> {
    const unique = [...new Set(contentIds.filter(Boolean))];
    const out = new Map<string, ContentRow>();
    if (!unique.length) return out;

    if (!this.pool) {
      for (const id of unique) {
        const hit = this.contentsMem.get(this.k(ctx.tenantId, id));
        if (hit) out.set(id, hit);
      }
      return out;
    }

    return withTenantConnection(this.pool, ctx, async (client) => {
      await this.ensureDemoSeeded(ctx, client);
      const res = await client.query(
        `SELECT * FROM app_runtime.contents WHERE tenant_id = $1 AND id = ANY($2::text[])`,
        [ctx.tenantId, unique],
      );
      for (const r of res.rows) {
        const mapped = this.mapContentRow(r);
        out.set(mapped.id, mapped);
      }
      return out;
    });
  }

  async createContent(
    ctx: TenantCtx,
    input: {
      channel: ContentChannel;
      type: ContentType;
      title: string;
      summary: string;
      body: string;
      minutes: number;
      source: string;
      author: string;
      license: string;
      age_label: string;
      status: 'team_review' | 'ai_blocked';
      createdBy: string;
      aiReview: { result: 'pass' | 'reject'; reason?: string };
    },
  ): Promise<{ content: ContentRow; reviewLog: ContentReviewLogRow }> {
    const contentId = `ct-${randomUUID()}`;
    const logId = `crl-${randomUUID()}`;
    const now = new Date().toISOString();

    if (!this.pool) {
      let minSort = 0;
      for (const r of this.contentsMem.values()) {
        if (r.tenant_id === ctx.tenantId && r.sort_order < minSort) minSort = r.sort_order;
      }
      const content: ContentRow = {
        tenant_id: ctx.tenantId,
        id: contentId,
        channel: input.channel,
        type: input.type,
        title: input.title,
        summary: input.summary,
        body: input.body,
        cover_url: null,
        video_url: null,
        duration: null,
        minutes: input.minutes,
        source: input.source,
        author: input.author,
        license: input.license,
        age_label: input.age_label,
        status: input.status,
        tags: [],
        takeaways: [],
        reviewed_by: null,
        published_at: null,
        version: 1,
        sort_order: minSort - 1,
        created_by: input.createdBy,
        created_at: now,
        updated_at: now,
      };
      const reviewLog: ContentReviewLogRow = {
        tenant_id: ctx.tenantId,
        id: logId,
        content_id: contentId,
        stage: 'ai',
        result: input.aiReview.result,
        reviewer_id: null,
        reviewer_name: 'AI 机审',
        reason: input.aiReview.reason ?? null,
        seq: ++this.memSeq,
        created_at: now,
      };
      this.contentsMem.set(this.k(ctx.tenantId, contentId), content);
      this.reviewLogsMem.set(this.k(ctx.tenantId, contentId), [reviewLog]);
      return { content, reviewLog };
    }

    return withTenantConnection(this.pool, ctx, async (client) => {
      await this.ensureDemoSeeded(ctx, client);
      await client.query(
        `INSERT INTO app_runtime.tenant_registry (tenant_code) VALUES ($1) ON CONFLICT (tenant_code) DO NOTHING`,
        [ctx.tenantId],
      );
      const sortRes = await client.query<{ next_sort: number }>(
        `SELECT COALESCE(MIN(sort_order), 0) - 1 AS next_sort FROM app_runtime.contents WHERE tenant_id = $1`,
        [ctx.tenantId],
      );
      const nextSort = Number(sortRes.rows[0]?.next_sort ?? -1);

      const cRes = await client.query(
        `INSERT INTO app_runtime.contents
           (tenant_id, id, channel, type, title, summary, body, minutes, source, author, license,
            age_label, status, tags, takeaways, version, sort_order, created_by, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11,
                 $12, $13, '{}'::text[], '{}'::text[], 1, $14, $15, $16::timestamptz, $16::timestamptz)
         RETURNING *`,
        [
          ctx.tenantId,
          contentId,
          input.channel,
          input.type,
          input.title,
          input.summary,
          input.body,
          input.minutes,
          input.source,
          input.author,
          input.license,
          input.age_label,
          input.status,
          nextSort,
          input.createdBy,
          now,
        ],
      );

      const lRes = await client.query(
        `INSERT INTO app_runtime.content_review_logs
           (tenant_id, id, content_id, stage, result, reviewer_id, reviewer_name, reason, created_at)
         VALUES ($1, $2, $3, 'ai', $4, NULL, 'AI 机审', $5, $6::timestamptz)
         RETURNING *`,
        [ctx.tenantId, logId, contentId, input.aiReview.result, input.aiReview.reason ?? null, now],
      );

      return {
        content: this.mapContentRow(cRes.rows[0]),
        reviewLog: this.mapReviewLogRow(lRes.rows[0]),
      };
    });
  }

  async listReviewLogsForContents(ctx: TenantCtx, contentIds: string[]): Promise<Map<string, ContentReviewLogRow[]>> {
    const unique = [...new Set(contentIds.filter(Boolean))];
    const out = new Map<string, ContentReviewLogRow[]>();
    if (!unique.length) return out;

    if (!this.pool) {
      for (const id of unique) {
        const logs = this.reviewLogsMem.get(this.k(ctx.tenantId, id)) ?? [];
        out.set(
          id,
          logs.map((l) => ({ ...l })),
        );
      }
      return out;
    }

    return withTenantConnection(this.pool, ctx, async (client) => {
      await this.ensureDemoSeeded(ctx, client);
      const res = await client.query(
        `SELECT *
           FROM app_runtime.content_review_logs
          WHERE tenant_id = $1 AND content_id = ANY($2::text[])
          ORDER BY seq ASC, created_at ASC`,
        [ctx.tenantId, unique],
      );
      for (const r of res.rows) {
        const mapped = this.mapReviewLogRow(r);
        const list = out.get(mapped.content_id) ?? [];
        list.push(mapped);
        out.set(mapped.content_id, list);
      }
      return out;
    });
  }

  async reviewContentOptimistic(
    ctx: TenantCtx,
    params: {
      contentId: string;
      expectedVersion: number;
      expectedStatus: ContentStatus;
      nextStatus: ContentStatus;
      publishedAt: string | null;
      reviewedBy: string | null;
      log: {
        stage: 'team' | 'tri_party';
        result: 'pass' | 'reject';
        reviewerId: string;
        reviewerName: string;
        reason?: string;
      };
    },
  ): Promise<ContentRow | null> {
    const now = new Date().toISOString();
    const logId = `crl-${randomUUID()}`;

    if (!this.pool) {
      const key = this.k(ctx.tenantId, params.contentId);
      const cur = this.contentsMem.get(key);
      if (!cur || cur.version !== params.expectedVersion || cur.status !== params.expectedStatus) {
        return null;
      }
      const updated: ContentRow = {
        ...cur,
        status: params.nextStatus,
        published_at: params.publishedAt ?? cur.published_at,
        reviewed_by: params.reviewedBy ?? cur.reviewed_by,
        version: cur.version + 1,
        updated_at: now,
      };
      this.contentsMem.set(key, updated);
      const list = this.reviewLogsMem.get(key) ?? [];
      list.push({
        tenant_id: ctx.tenantId,
        id: logId,
        content_id: params.contentId,
        stage: params.log.stage,
        result: params.log.result,
        reviewer_id: params.log.reviewerId,
        reviewer_name: params.log.reviewerName,
        reason: params.log.reason ?? null,
        seq: ++this.memSeq,
        created_at: now,
      });
      this.reviewLogsMem.set(key, list);
      return updated;
    }

    return withTenantConnection(this.pool, ctx, async (client) => {
      await this.ensureDemoSeeded(ctx, client);
      const uRes = await client.query(
        `UPDATE app_runtime.contents
            SET status = $4,
                published_at = COALESCE($5::timestamptz, published_at),
                reviewed_by = COALESCE($6, reviewed_by),
                version = version + 1,
                updated_at = $7::timestamptz
          WHERE tenant_id = $1
            AND id = $2
            AND version = $3
            AND status = $8
          RETURNING *`,
        [
          ctx.tenantId,
          params.contentId,
          params.expectedVersion,
          params.nextStatus,
          params.publishedAt,
          params.reviewedBy,
          now,
          params.expectedStatus,
        ],
      );
      if ((uRes.rowCount ?? 0) === 0) {
        return null;
      }

      await client.query(
        `INSERT INTO app_runtime.content_review_logs
           (tenant_id, id, content_id, stage, result, reviewer_id, reviewer_name, reason, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::timestamptz)`,
        [
          ctx.tenantId,
          logId,
          params.contentId,
          params.log.stage,
          params.log.result,
          params.log.reviewerId,
          params.log.reviewerName,
          params.log.reason ?? null,
          now,
        ],
      );

      return this.mapContentRow(uRes.rows[0]);
    });
  }

  async setFavorite(ctx: TenantCtx, userId: string, contentId: string, on: boolean): Promise<boolean> {
    if (!this.pool) {
      const key = this.uk(ctx.tenantId, userId);
      const list = this.favoritesMem.get(key) ?? [];
      if (on) {
        if (!list.some((x) => x.contentId === contentId)) {
          list.push({ contentId, seq: ++this.memSeq });
          this.favoritesMem.set(key, list);
        }
      } else {
        this.favoritesMem.set(
          key,
          list.filter((x) => x.contentId !== contentId),
        );
      }
      return on;
    }

    return withTenantConnection(this.pool, ctx, async (client) => {
      await this.ensureDemoSeeded(ctx, client);
      if (on) {
        await client.query(
          `INSERT INTO app_runtime.content_favorites (tenant_id, user_id, content_id)
           VALUES ($1, $2, $3)
           ON CONFLICT (tenant_id, user_id, content_id) DO NOTHING`,
          [ctx.tenantId, userId, contentId],
        );
      } else {
        await client.query(
          `DELETE FROM app_runtime.content_favorites
            WHERE tenant_id = $1 AND user_id = $2 AND content_id = $3`,
          [ctx.tenantId, userId, contentId],
        );
      }
      return on;
    });
  }

  async listFavoriteContentIds(ctx: TenantCtx, userId: string): Promise<string[]> {
    if (!this.pool) {
      const list = this.favoritesMem.get(this.uk(ctx.tenantId, userId)) ?? [];
      return [...list].sort((a, b) => b.seq - a.seq).map((x) => x.contentId);
    }

    return withTenantConnection(this.pool, ctx, async (client) => {
      await this.ensureDemoSeeded(ctx, client);
      const res = await client.query<{ content_id: string }>(
        `SELECT content_id
           FROM app_runtime.content_favorites
          WHERE tenant_id = $1 AND user_id = $2
          ORDER BY seq DESC`,
        [ctx.tenantId, userId],
      );
      return res.rows.map((r) => String(r.content_id));
    });
  }

  async getUserInteractionSets(ctx: TenantCtx, userId: string): Promise<{ favorites: Set<string>; completed: Set<string> }> {
    if (!this.pool) {
      const favList = this.favoritesMem.get(this.uk(ctx.tenantId, userId)) ?? [];
      const doneSet = this.completionsMem.get(this.uk(ctx.tenantId, userId)) ?? new Set<string>();
      return {
        favorites: new Set(favList.map((x) => x.contentId)),
        completed: new Set(doneSet),
      };
    }

    return withTenantConnection(this.pool, ctx, async (client) => {
      await this.ensureDemoSeeded(ctx, client);
      const [favRes, doneRes] = await Promise.all([
        client.query<{ content_id: string }>(
          `SELECT content_id FROM app_runtime.content_favorites WHERE tenant_id = $1 AND user_id = $2`,
          [ctx.tenantId, userId],
        ),
        client.query<{ content_id: string }>(
          `SELECT content_id FROM app_runtime.content_completions WHERE tenant_id = $1 AND user_id = $2`,
          [ctx.tenantId, userId],
        ),
      ]);
      return {
        favorites: new Set(favRes.rows.map((r) => String(r.content_id))),
        completed: new Set(doneRes.rows.map((r) => String(r.content_id))),
      };
    });
  }

  async markCompleted(ctx: TenantCtx, userId: string, contentId: string): Promise<boolean> {
    if (!this.pool) {
      const key = this.uk(ctx.tenantId, userId);
      const set = this.completionsMem.get(key) ?? new Set<string>();
      const added = !set.has(contentId);
      set.add(contentId);
      this.completionsMem.set(key, set);
      return added;
    }

    return withTenantConnection(this.pool, ctx, async (client) => {
      await this.ensureDemoSeeded(ctx, client);
      const res = await client.query(
        `INSERT INTO app_runtime.content_completions (tenant_id, user_id, content_id)
         VALUES ($1, $2, $3)
         ON CONFLICT (tenant_id, user_id, content_id) DO NOTHING`,
        [ctx.tenantId, userId, contentId],
      );
      return (res.rowCount ?? 0) > 0;
    });
  }

  async countCompletedByUsers(ctx: TenantCtx, contentId: string, userIds: string[]): Promise<number> {
    if (!userIds.length) return 0;
    const uniqueIds = [...new Set(userIds)];
    if (!this.pool) {
      let count = 0;
      for (const uid of uniqueIds) {
        if (this.completionsMem.get(this.uk(ctx.tenantId, uid))?.has(contentId)) {
          count += 1;
        }
      }
      return count;
    }

    return withTenantConnection(this.pool, ctx, async (client) => {
      await this.ensureDemoSeeded(ctx, client);
      const res = await client.query<{ n: number }>(
        `SELECT count(*)::int AS n
           FROM app_runtime.content_completions
          WHERE tenant_id = $1 AND content_id = $2 AND user_id = ANY($3::text[])`,
        [ctx.tenantId, contentId, uniqueIds],
      );
      return Number(res.rows[0]?.n ?? 0);
    });
  }

  async saveFeedback(ctx: TenantCtx, userId: string, contentId: string, useful: boolean): Promise<{ useful: boolean }> {
    if (!this.pool) {
      this.feedbacksMem.set(this.uck(ctx.tenantId, userId, contentId), useful);
      return { useful };
    }

    return withTenantConnection(this.pool, ctx, async (client) => {
      await this.ensureDemoSeeded(ctx, client);
      await client.query(
        `INSERT INTO app_runtime.content_feedbacks (tenant_id, user_id, content_id, useful, updated_at)
         VALUES ($1, $2, $3, $4, now())
         ON CONFLICT (tenant_id, user_id, content_id)
         DO UPDATE SET useful = EXCLUDED.useful, updated_at = now()`,
        [ctx.tenantId, userId, contentId, useful],
      );
      return { useful };
    });
  }

  async getFeedback(ctx: TenantCtx, userId: string, contentId: string): Promise<boolean | null> {
    if (!this.pool) {
      const val = this.feedbacksMem.get(this.uck(ctx.tenantId, userId, contentId));
      return val === undefined ? null : val;
    }

    return withTenantConnection(this.pool, ctx, async (client) => {
      await this.ensureDemoSeeded(ctx, client);
      const res = await client.query<{ useful: boolean }>(
        `SELECT useful FROM app_runtime.content_feedbacks WHERE tenant_id = $1 AND user_id = $2 AND content_id = $3`,
        [ctx.tenantId, userId, contentId],
      );
      return res.rows[0] ? Boolean(res.rows[0].useful) : null;
    });
  }

  async listCareerCards(
    ctx: TenantCtx,
    filter: { type?: CareerCardType; region?: string } = {},
  ): Promise<CareerCard[]> {
    if (!this.pool) {
      return [...this.careerCardsMem.values()]
        .filter((r) => r.tenant_id === ctx.tenantId)
        .filter((r) => !filter.type || r.type === filter.type)
        .filter((r) => !filter.region || r.region.includes(filter.region))
        .sort((a, b) => a.sort_order - b.sort_order)
        .map((r) => ({
          id: r.id,
          type: r.type,
          title: r.title,
          tagline: r.tagline,
          region: r.region,
          sections: r.sections.map((s) => ({ heading: s.heading, text: s.text })),
          source: r.source,
          updated_at: r.updated_at,
        }));
    }

    return withTenantConnection(this.pool, ctx, async (client) => {
      await this.ensureDemoSeeded(ctx, client);
      const clauses = ['tenant_id = $1'];
      const params: unknown[] = [ctx.tenantId];
      if (filter.type) {
        params.push(filter.type);
        clauses.push(`type = $${params.length}`);
      }
      if (filter.region) {
        const escapedRegion = filter.region.replace(/[\\%_]/g, '\\$&');
        params.push(`%${escapedRegion}%`);
        clauses.push(`region LIKE $${params.length} ESCAPE '\\'`);
      }
      const res = await client.query(
        `SELECT id, type, title, tagline, region, sections, source, updated_at
           FROM app_runtime.career_cards
          WHERE ${clauses.join(' AND ')}
          ORDER BY sort_order ASC, id ASC`,
        params,
      );
      return res.rows.map((r) => ({
        id: String(r.id),
        type: r.type as CareerCardType,
        title: String(r.title),
        tagline: String(r.tagline),
        region: String(r.region),
        sections: Array.isArray(r.sections)
          ? r.sections.map((s: { heading?: unknown; text?: unknown }) => ({
              heading: String(s.heading ?? ''),
              text: String(s.text ?? ''),
            }))
          : [],
        source: String(r.source),
        updated_at: String(r.updated_at),
      }));
    });
  }

  async listCollections(ctx: TenantCtx, allowedChannels?: ContentChannel[]): Promise<ContentCollectionRow[]> {
    if (allowedChannels && allowedChannels.length === 0) return [];
    if (!this.pool) {
      return [...this.collectionsMem.values()]
        .filter((r) => r.tenant_id === ctx.tenantId)
        .filter((r) => !allowedChannels || allowedChannels.includes(r.channel))
        .sort((a, b) => a.sort_order - b.sort_order)
        .map((r) => ({ ...r, content_ids: [...r.content_ids] }));
    }

    return withTenantConnection(this.pool, ctx, async (client) => {
      await this.ensureDemoSeeded(ctx, client);
      const clauses = ['tenant_id = $1'];
      const params: unknown[] = [ctx.tenantId];
      if (allowedChannels) {
        params.push(allowedChannels);
        clauses.push(`channel = ANY($${params.length}::text[])`);
      }
      const res = await client.query(
        `SELECT tenant_id, id, title, intro, channel, content_ids, sort_order
           FROM app_runtime.content_collections
          WHERE ${clauses.join(' AND ')}
          ORDER BY sort_order ASC, id ASC`,
        params,
      );
      return res.rows.map((r) => ({
        tenant_id: String(r.tenant_id),
        id: String(r.id),
        title: String(r.title),
        intro: String(r.intro),
        channel: r.channel as ContentChannel,
        content_ids: Array.isArray(r.content_ids) ? r.content_ids.map(String) : [],
        sort_order: Number(r.sort_order ?? 0),
      }));
    });
  }

  async findCollection(ctx: TenantCtx, collectionId: string): Promise<ContentCollectionRow | null> {
    if (!collectionId) return null;
    if (!this.pool) {
      const hit = this.collectionsMem.get(this.k(ctx.tenantId, collectionId));
      return hit ? { ...hit, content_ids: [...hit.content_ids] } : null;
    }

    return withTenantConnection(this.pool, ctx, async (client) => {
      await this.ensureDemoSeeded(ctx, client);
      const res = await client.query(
        `SELECT tenant_id, id, title, intro, channel, content_ids, sort_order
           FROM app_runtime.content_collections
          WHERE tenant_id = $1 AND id = $2`,
        [ctx.tenantId, collectionId],
      );
      if (!res.rows[0]) return null;
      const r = res.rows[0];
      return {
        tenant_id: String(r.tenant_id),
        id: String(r.id),
        title: String(r.title),
        intro: String(r.intro),
        channel: r.channel as ContentChannel,
        content_ids: Array.isArray(r.content_ids) ? r.content_ids.map(String) : [],
        sort_order: Number(r.sort_order ?? 0),
      };
    });
  }
}
