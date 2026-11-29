import { Injectable } from '@nestjs/common';
import { fixtures } from '@yunling/contracts/dist/mock';
import {
  CAREER_CARD_TYPES,
  CONTENT_CHANNELS,
  CONTENT_STATUSES,
  CareerQuery,
  ContentCreateReq,
  ContentFeedbackReq,
  ContentReviewReq,
  FIVE_EDU_NAME,
  FavoriteReq,
  Role,
  Routes,
  type ActivityCard,
  type Collection,
  type ContentCard,
  type ContentChannel,
  type ContentDetail,
  type ContentReviewItem,
  type ContentStatus,
  type Page,
  type RouteName,
  type SearchResult,
} from '@yunling/contracts';
import { z } from 'zod';
import { AuditService } from '../../common/audit';
import { CryptoEnvelopeService } from '../../common/crypto-envelope';
import { DirectoryRepository, type DirectoryUserRow } from '../../common/directory';
import type { PassportStampService } from '../../common/passport-stamp';
import { handleServiceError, parseZod, Problem } from '../../common/problem';
import {
  ContentCareerRepository,
  type ContentReviewLogRow,
  type ContentRow,
  type SafeDiscoveryMeta,
  type TenantCtx,
} from './content-career.repository';

export type ContentCareerRequest = {
  purpose?: string;
  params: Record<string, string>;
  query: Record<string, unknown>;
  body?: unknown;
  headers?: Record<string, string | string[] | undefined>;
  requestId?: string;
};

export type ContentCareerResponse = { status: number; body: unknown };

export interface ContentCareerDeps {
  directory?: DirectoryRepository;
  passportStamp?: PassportStampService;
  searchActivities?: (actor: DirectoryUserRow, q: string) => Promise<ActivityCard[]> | ActivityCard[];
}

const ContentReviewWithVersionReq = ContentReviewReq.extend({
  version: z.number().int().min(1).optional(),
});

const ContentFeedQueryReq = z.object({
  channel: z.enum(CONTENT_CHANNELS).optional(),
});

const ContentAdminQueryReq = z.object({
  status: z.enum(CONTENT_STATUSES).optional(),
  channel: z.enum(CONTENT_CHANNELS).optional(),
});

const REVIEWABLE_STATUSES: ReadonlySet<ContentStatus> = new Set([
  'team_review',
  'tri_party_review',
  'ai_blocked',
]);

function paginate<T>(items: T[], query: Record<string, unknown>): Page<T> {
  const limit = Math.min(Math.max(Number(query.limit) || 20, 1), 100);
  const rawCursor = Number(query.cursor);
  const start = Number.isInteger(rawCursor) && rawCursor > 0 ? rawCursor : 0;
  return {
    items: items.slice(start, start + limit),
    next_cursor: start + limit < items.length ? String(start + limit) : null,
  };
}

function normalizeEmptyString(value: unknown): unknown {
  if (typeof value === 'string' && value.trim() === '') return undefined;
  return value;
}

function parseIfMatchVersion(headers?: Record<string, string | string[] | undefined>): number | undefined {
  if (!headers) return undefined;
  const raw = headers['if-match'] ?? headers['If-Match'];
  const val = Array.isArray(raw) ? raw[0] : raw;
  if (val === undefined) return undefined;
  const trimmed = val.trim();
  if (!trimmed) {
    throw new Problem(422, 'VALIDATION_FAILED', 'If-Match 版本号格式不合法');
  }
  const match =
    /^(?:W\/)?"[vV]?([1-9]\d*)"$/i.exec(trimmed) ??
    /^[vV]?([1-9]\d*)$/.exec(trimmed);
  if (!match) {
    throw new Problem(422, 'VALIDATION_FAILED', 'If-Match 版本号格式不合法', `收到无效的 If-Match 头：${trimmed}`);
  }
  const n = Number(match[1]);
  if (!Number.isSafeInteger(n) || n < 1) {
    throw new Problem(422, 'VALIDATION_FAILED', 'If-Match 版本号格式不合法');
  }
  return n;
}

function resolveCallerVersion(
  bodyVersion: number | undefined,
  headers?: Record<string, string | string[] | undefined>,
): number | undefined {
  const headerVersion = parseIfMatchVersion(headers);
  if (bodyVersion !== undefined && headerVersion !== undefined && bodyVersion !== headerVersion) {
    throw new Problem(422, 'VALIDATION_FAILED', '请求体 version 与 If-Match 头不一致');
  }
  return bodyVersion ?? headerVersion;
}

function grams(q: string): string[] {
  const cleaned = q.replace(/[\s，。？！、,.?!“”"'：:；;（）()]/g, '');
  const set = new Set<string>();
  for (let i = 0; i < cleaned.length - 1; i += 1) {
    set.add(cleaned.slice(i, i + 2));
  }
  if (cleaned.length === 1) set.add(cleaned);
  return [...set];
}

function scoreMatch(q: string, title: string, tags: string[], text: string): number {
  const gScore = grams(q).reduce(
    (acc, g) => acc + (title.includes(g) ? 4 : 0) + (tags.some((t) => t.includes(g)) ? 3 : 0) + (text.includes(g) ? 1 : 0),
    0,
  );
  const tagExact = tags.filter((t) => q.includes(t)).length * 5;
  return gScore + tagExact;
}

function rankItems<T>(q: string, items: T[], pick: (item: T) => [string, string[], string]): T[] {
  return items
    .map((item) => ({ item, score: scoreMatch(q, ...pick(item)) }))
    .filter((entry) => entry.score >= 4)
    .sort((a, b) => b.score - a.score)
    .map((entry) => entry.item);
}

/** 显式白名单投影 ContentCard（严禁 ...row 透传，严格遵循 source_verified 外链边界） */
export function projectContentCard(
  row: ContentRow,
  options: {
    discovery?: SafeDiscoveryMeta;
    userSets?: { favorites: Set<string>; completed: Set<string> };
  } = {},
): ContentCard {
  const card: ContentCard = {
    id: row.id,
    channel: row.channel,
    type: row.type,
    title: row.title,
    summary: row.summary,
    ...(row.cover_url ? { cover_url: row.cover_url } : {}),
    ...(row.duration !== null && row.duration !== undefined ? { duration: row.duration } : {}),
    minutes: row.minutes,
    source: row.source,
    age_label: row.age_label,
    status: row.status,
    ...(row.published_at ? { published_at: row.published_at } : {}),
    tags: [...row.tags],
  };

  if (options.discovery) {
    if (options.discovery.source_verified) {
      card.source_verified = true;
      card.external_url = options.discovery.external_url;
      card.discover_kind = options.discovery.discover_kind;
      card.audience_stages = [...options.discovery.audience_stages];
      if (options.discovery.deadline) card.deadline = options.discovery.deadline;
      if (options.discovery.location) card.location = options.discovery.location;
    } else {
      card.source_verified = false;
    }
  }

  if (options.userSets) {
    card.favorited = options.userSets.favorites.has(row.id);
    card.completed = options.userSets.completed.has(row.id);
  }

  return card;
}

/** 显式白名单投影 ContentDetail（含三审乐观锁 version） */
export function projectContentDetail(
  row: ContentRow,
  options: {
    discovery?: SafeDiscoveryMeta;
    userSets?: { favorites: Set<string>; completed: Set<string> };
    related?: ContentCard[];
  } = {},
): ContentDetail & { version: number } {
  const card = projectContentCard(row, { discovery: options.discovery, userSets: options.userSets });
  return {
    ...card,
    body: row.body,
    takeaways: [...row.takeaways],
    ...(options.related !== undefined ? { related: options.related } : {}),
    ...(row.video_url ? { video_url: row.video_url } : {}),
    author: row.author,
    license: row.license,
    ...(row.reviewed_by ? { reviewed_by: row.reviewed_by } : {}),
    version: row.version,
  };
}

function projectReviewHistory(logs: ContentReviewLogRow[]): ContentReviewItem['history'] {
  return logs.map((l) => ({
    stage: l.stage,
    result: l.result,
    reviewer: l.reviewer_name,
    ...(l.reason ? { reason: l.reason } : {}),
    at: l.created_at,
  }));
}

@Injectable()
export class ContentCareerService {
  private readonly directory: DirectoryRepository;

  constructor(
    private readonly repo: ContentCareerRepository,
    private readonly audit = new AuditService(null, new CryptoEnvelopeService()),
    private readonly deps: ContentCareerDeps = {},
  ) {
    this.directory = deps.directory ?? new DirectoryRepository(null);
  }

  private ctx(u: DirectoryUserRow): TenantCtx {
    return { tenantId: u.tenant_id, userId: u.id, studentId: u.student_id };
  }

  /**
   * 角色频道严格过滤红线：
   * - 教职工/运营/机构等非纯学生家长角色：可见全部 9 个频道
   * - 家长：可见 parent + 7 个学生通用频道，严禁访问 teacher 微课
   * - 学生：仅可见 7 个学生频道，严禁访问 parent 课堂与 teacher 微课
   */
  public allowedChannelsForActor(u: DirectoryUserRow): ContentChannel[] {
    const isStaff = u.roles.some((r) => r !== Role.student && r !== Role.guardian);
    if (isStaff) return [...CONTENT_CHANNELS];
    if (u.roles.includes(Role.guardian)) {
      return CONTENT_CHANNELS.filter((ch) => ch !== 'teacher');
    }
    return CONTENT_CHANNELS.filter((ch) => ch !== 'parent' && ch !== 'teacher');
  }

  private canReadDetail(u: DirectoryUserRow, row: ContentRow): boolean {
    if (u.roles.includes(Role.operator)) return true;
    if (row.status !== 'published') return false;
    return this.allowedChannelsForActor(u).includes(row.channel);
  }

  private async assertPublishedVisibleContent(ctx: TenantCtx, u: DirectoryUserRow, contentId: string): Promise<ContentRow> {
    const row = await this.repo.findContent(ctx, contentId);
    if (!row || row.status !== 'published' || !this.allowedChannelsForActor(u).includes(row.channel)) {
      throw new Problem(404, 'NOT_FOUND', '内容不存在');
    }
    return row;
  }

  private async requireUser(
    routeName: RouteName,
    account: string | undefined,
    purpose: string | undefined,
    resourceId: string | undefined,
    requestId: string | undefined,
    tenantId: string,
  ): Promise<DirectoryUserRow> {
    const route = Routes[routeName];
    const action = `${route.method} ${route.path}`;
    const resourceType = route.path.split('/')[1] || 'contents';
    const u = await this.directory.findUserByAccount({ tenantId }, account);
    if (!u) throw new Problem(401, 'UNAUTHENTICATED', '未登录或登录已过期');

    const hasRole = route.roles === 'public' || !route.roles.length || route.roles.some((r) => u.roles.includes(r));
    if (!hasRole) {
      await this.auditDeny(u, action, resourceType, purpose, resourceId, requestId);
      throw new Problem(403, 'FORBIDDEN', '当前角色无权访问');
    }
    if (route.purpose && (purpose !== route.purpose || !u.purposes.includes(route.purpose))) {
      await this.auditDeny(u, action, resourceType, purpose, resourceId, requestId);
      throw new Problem(403, 'PURPOSE_DENIED', '目的码不允许', `该接口要求 ${route.purpose}，当前为 ${purpose ?? '未携带'}`);
    }
    return u;
  }

  private async auditAllow(
    u: DirectoryUserRow,
    routeName: RouteName,
    purpose: string | undefined,
    resourceId: string | undefined,
    requestId: string | undefined,
    safeMeta?: Record<string, unknown>,
  ) {
    const route = Routes[routeName];
    await this.audit.recordPersistent(
      {
        actorId: u.id,
        actorRole: u.roles[0],
        purpose: route.purpose ?? (purpose as any) ?? null,
        action: `${route.method} ${route.path}`,
        resourceType: route.path.split('/')[1] || 'contents',
        resourceId: resourceId ?? null,
        result: 'allow',
        requestId,
      },
      { tenantId: u.tenant_id, account: u.account, detail: safeMeta ?? {} },
    );
  }

  private async auditDeny(
    u: DirectoryUserRow,
    action: string,
    resourceType: string,
    purpose: string | undefined,
    resourceId: string | undefined,
    requestId: string | undefined,
  ) {
    await this.audit.recordPersistent(
      {
        actorId: u.id,
        actorRole: u.roles[0],
        purpose: (purpose as any) ?? null,
        action,
        resourceType,
        resourceId: resourceId ?? null,
        result: 'deny',
        requestId,
      },
      { tenantId: u.tenant_id, account: u.account },
    );
  }

  /** 供 IdentityDailyService.homeGet 直读已发布学生向推荐内容（唯一权威数据源） */
  async recommendForHome(ctx: TenantCtx, user: DirectoryUserRow): Promise<ContentCard[]> {
    const studentChannels = CONTENT_CHANNELS.filter((ch) => ch !== 'parent' && ch !== 'teacher');
    const [published, userSets] = await Promise.all([
      this.repo.listContents(ctx, { status: 'published', allowedChannels: studentChannels }),
      this.repo.getUserInteractionSets(ctx, user.id),
    ]);
    const sorted = [...published].sort(
      (a, b) => (b.published_at ?? '').localeCompare(a.published_at ?? '') || a.sort_order - b.sort_order,
    );
    const uncompleted = sorted.filter((x) => !userSets.completed.has(x.id));
    const chosen: ContentRow[] = [];
    for (const item of uncompleted) {
      if (!chosen.some((c) => c.channel === item.channel)) {
        chosen.push(item);
      }
      if (chosen.length >= 4) break;
    }
    if (chosen.length < 4) {
      for (const item of sorted) {
        if (!chosen.some((c) => c.id === item.id)) chosen.push(item);
        if (chosen.length >= 4) break;
      }
    }
    const discoveryMap = await this.repo.loadDiscoveryMap(chosen.map((c) => c.id));
    return chosen.map((row) =>
      projectContentCard(row, {
        discovery: discoveryMap.get(row.id),
        userSets,
      }),
    );
  }

  /** 供 IdentityDailyService.guardianSummary 直读已发布家长课堂内容 */
  async listParentCourses(ctx: TenantCtx, user: DirectoryUserRow): Promise<ContentCard[]> {
    const [rows, userSets] = await Promise.all([
      this.repo.listContents(ctx, { status: 'published', channel: 'parent' }),
      this.repo.getUserInteractionSets(ctx, user.id),
    ]);
    const sorted = [...rows].sort(
      (a, b) => (b.published_at ?? '').localeCompare(a.published_at ?? '') || a.sort_order - b.sort_order,
    );
    const discoveryMap = await this.repo.loadDiscoveryMap(sorted.map((r) => r.id));
    return sorted.map((row) =>
      projectContentCard(row, {
        discovery: discoveryMap.get(row.id),
        userSets,
      }),
    );
  }

  /** 供过渡桥（如 homeGet.from_teacher / classPush）校验与投影已发布内容卡片 */
  async getPublishedCardForActor(
    ctx: TenantCtx,
    user: DirectoryUserRow,
    contentId: string,
  ): Promise<ContentCard | null> {
    const row = await this.repo.findContent(ctx, contentId);
    if (!row || row.status !== 'published' || !this.allowedChannelsForActor(user).includes(row.channel)) {
      return null;
    }
    const [userSets, discoveryMap] = await Promise.all([
      this.repo.getUserInteractionSets(ctx, user.id),
      this.repo.loadDiscoveryMap([row.id]),
    ]);
    return projectContentCard(row, {
      discovery: discoveryMap.get(row.id),
      userSets,
    });
  }

  async existsPublishedContent(ctx: TenantCtx, contentId: string): Promise<boolean> {
    const row = await this.repo.findContent(ctx, contentId);
    return Boolean(row && row.status === 'published');
  }

  /** 供阶段九 classPush 强校验目标内容已发布且属于面向学生可见频道（排除家长课堂与教师微课） */
  async resolveContentForClassPush(
    ctx: TenantCtx,
    contentId: string,
  ): Promise<
    | { status: 'not_found' }
    | { status: 'invalid_channel'; channel: ContentChannel }
    | { status: 'ok'; card: ContentCard }
  > {
    const row = await this.repo.findContent(ctx, contentId);
    if (!row || row.status !== 'published') {
      return { status: 'not_found' };
    }
    if (row.channel === 'parent' || row.channel === 'teacher') {
      return { status: 'invalid_channel', channel: row.channel };
    }
    const discoveryMap = await this.repo.loadDiscoveryMap([row.id]);
    return {
      status: 'ok',
      card: projectContentCard(row, { discovery: discoveryMap.get(row.id) }),
    };
  }

  /** 供阶段九 classPushList / homeGet.from_teacher 解析已发布学生可见内容卡片 */
  async getPublishedClassPushCard(
    ctx: TenantCtx,
    contentId: string,
    studentViewer?: DirectoryUserRow,
  ): Promise<ContentCard | null> {
    const row = await this.repo.findContent(ctx, contentId);
    if (!row || row.status !== 'published' || row.channel === 'parent' || row.channel === 'teacher') {
      return null;
    }
    const [userSets, discoveryMap] = await Promise.all([
      studentViewer ? this.repo.getUserInteractionSets(ctx, studentViewer.id) : Promise.resolve(undefined),
      this.repo.loadDiscoveryMap([row.id]),
    ]);
    return projectContentCard(row, {
      discovery: discoveryMap.get(row.id),
      userSets,
    });
  }

  /** 供阶段九 classPushList 统计班级学生完读人数 */
  async countCompletedByUsers(ctx: TenantCtx, contentId: string, userIds: string[]): Promise<number> {
    return this.repo.countCompletedByUsers(ctx, contentId, userIds);
  }

  /** 供未迁移学习计划 planStepDone 关联内容联动完读 */
  async markCompletedInternal(ctx: TenantCtx, userId: string, contentId: string): Promise<void> {
    const row = await this.repo.findContent(ctx, contentId);
    if (!row || row.status !== 'published') return;
    await this.repo.markCompleted(ctx, userId, contentId);
  }

  /** 供 AI 成长助手只读检索已发布内容（学生端排除家长课堂与教师微课） */
  async listPublishedContentsForKnowledge(
    ctx: TenantCtx,
    forStudent: boolean,
  ): Promise<Array<{ id: string; title: string; summary: string; body: string; tags: string[]; takeaways: string[] }>> {
    const allowedChannels = forStudent
      ? CONTENT_CHANNELS.filter((c) => c !== 'parent' && c !== 'teacher')
      : [...CONTENT_CHANNELS];
    const rows = await this.repo.listContents(ctx, {
      status: 'published',
      allowedChannels,
    });
    return rows.map((r) => ({
      id: r.id,
      title: r.title,
      summary: r.summary,
      body: r.body,
      tags: [...r.tags],
      takeaways: [...r.takeaways],
    }));
  }

  /** 供 AI 成长助手只读检索已发布生涯卡 */
  async listCareerCardsForKnowledge(ctx: TenantCtx) {
    return this.repo.listCareerCards(ctx, {});
  }

  async handle(
    name: RouteName,
    req: ContentCareerRequest,
    account: string | undefined,
    tenantId = fixtures.TENANT_ID,
  ): Promise<ContentCareerResponse> {
    try {
      // #38 GET /contents
      if (name === 'contentFeed') {
        const u = await this.requireUser(name, account, req.purpose, undefined, req.requestId, tenantId);
        const ctx = this.ctx(u);
        const parsedQuery = parseZod(ContentFeedQueryReq, {
          channel: normalizeEmptyString(req.query.channel),
        });
        const allowedChannels = this.allowedChannelsForActor(u);
        if (parsedQuery.channel && !allowedChannels.includes(parsedQuery.channel)) {
          return { status: 200, body: { items: [], next_cursor: null } };
        }
        const rows = await this.repo.listContents(ctx, {
          status: 'published',
          channel: parsedQuery.channel,
          allowedChannels,
        });
        const sorted = [...rows].sort(
          (a, b) => (b.published_at ?? '').localeCompare(a.published_at ?? '') || a.sort_order - b.sort_order,
        );
        const paged = paginate(sorted, req.query);
        const [userSets, discoveryMap] = await Promise.all([
          this.repo.getUserInteractionSets(ctx, u.id),
          this.repo.loadDiscoveryMap(paged.items.map((r) => r.id)),
        ]);
        return {
          status: 200,
          body: {
            items: paged.items.map((r) =>
              projectContentCard(r, { discovery: discoveryMap.get(r.id), userSets }),
            ),
            next_cursor: paged.next_cursor,
          },
        };
      }

      // #39 GET /contents/:id
      if (name === 'contentGet') {
        const u = await this.requireUser(name, account, req.purpose, req.params.id, req.requestId, tenantId);
        const ctx = this.ctx(u);
        const row = await this.repo.findContent(ctx, req.params.id);
        if (!row || !this.canReadDetail(u, row)) {
          throw new Problem(404, 'NOT_FOUND', '内容不存在');
        }

        const allowedChannels = this.allowedChannelsForActor(u);
        const candidateChannels =
          row.channel === 'parent' || row.channel === 'teacher'
            ? allowedChannels
            : allowedChannels.filter((ch) => ch !== 'parent' && ch !== 'teacher');
        const publishedPool = await this.repo.listContents(ctx, {
          status: 'published',
          allowedChannels: candidateChannels,
        });
        const relatedRows = publishedPool
          .filter((o) => o.id !== row.id)
          .map((o) => ({
            row: o,
            score:
              o.tags.filter((t) => row.tags.includes(t)).length * 3 +
              (o.channel === row.channel ? 1 : 0),
          }))
          .filter((entry) => entry.score > 0)
          .sort((a, b) => b.score - a.score || a.row.sort_order - b.row.sort_order)
          .slice(0, 3)
          .map((entry) => entry.row);

        const [userSets, discoveryMap] = await Promise.all([
          this.repo.getUserInteractionSets(ctx, u.id),
          this.repo.loadDiscoveryMap([row.id, ...relatedRows.map((r) => r.id)]),
        ]);
        const related = relatedRows.map((r) =>
          projectContentCard(r, { discovery: discoveryMap.get(r.id), userSets }),
        );
        return {
          status: 200,
          body: projectContentDetail(row, {
            discovery: discoveryMap.get(row.id),
            userSets,
            related,
          }),
        };
      }

      // #40 POST /contents
      if (name === 'contentCreate') {
        const u = await this.requireUser(name, account, req.purpose, undefined, req.requestId, tenantId);
        const ctx = this.ctx(u);
        const b = parseZod(ContentCreateReq, req.body);
        if (!b.title.trim() || !b.body.trim() || !b.source.trim() || !b.author.trim() || !b.license.trim()) {
          throw new Problem(422, 'VALIDATION_FAILED', '来源、作者、授权、标题与正文均不能为空');
        }

        const hits = [
          /未知|缺授权|待补/.test(b.license) ? '缺少授权证明' : '',
          /加微信|优惠|报名费|保过/.test(b.body + b.title) ? '疑似营销内容' : '',
          fixtures.CRISIS_WORDS.some((w) => (b.body + b.title).includes(w)) ? '含危机敏感表达' : '',
        ].filter(Boolean);
        const status = hits.length ? 'ai_blocked' : 'team_review';
        const minutes = Math.max(1, Math.round(b.body.length / 300));

        const created = await this.repo.createContent(ctx, {
          channel: b.channel,
          type: b.type,
          title: b.title,
          summary: b.summary ?? '',
          body: b.body,
          minutes,
          source: b.source,
          author: b.author,
          license: b.license,
          age_label: b.age_label ?? '初中—高中',
          status,
          createdBy: u.id,
          aiReview: {
            result: hits.length ? 'reject' : 'pass',
            reason: hits.join('；') || undefined,
          },
        });

        await this.auditAllow(u, name, req.purpose, created.content.id, req.requestId, {
          status: created.content.status,
          version: created.content.version,
        });

        const discoveryMap = await this.repo.loadDiscoveryMap([created.content.id]);
        return {
          status: 201,
          body: projectContentDetail(created.content, {
            discovery: discoveryMap.get(created.content.id),
          }),
        };
      }

      // #41 GET /content-reviews
      if (name === 'contentReviewQueue') {
        const u = await this.requireUser(name, account, req.purpose, undefined, req.requestId, tenantId);
        const ctx = this.ctx(u);
        const queueRows = await this.repo.listContents(ctx, {
          statuses: ['team_review', 'tri_party_review', 'ai_blocked'],
        });
        const paged = paginate(queueRows, req.query);
        const ids = paged.items.map((r) => r.id);
        const [logsMap, discoveryMap] = await Promise.all([
          this.repo.listReviewLogsForContents(ctx, ids),
          this.repo.loadDiscoveryMap(ids),
        ]);

        const items: ContentReviewItem[] = paged.items.map((row) => {
          const history = projectReviewHistory(logsMap.get(row.id) ?? []);
          const ai = history.find((h) => h.stage === 'ai');
          return {
            content: projectContentDetail(row, { discovery: discoveryMap.get(row.id) }),
            ai_result: {
              passed: ai ? ai.result !== 'reject' : row.status !== 'ai_blocked',
              hits: ai?.reason ? ai.reason.split('；').filter(Boolean) : [],
            },
            history,
          };
        });

        return {
          status: 200,
          body: {
            items,
            next_cursor: paged.next_cursor,
          },
        };
      }

      // #42 POST /contents/:id/review
      if (name === 'contentReview') {
        const u = await this.requireUser(name, account, req.purpose, req.params.id, req.requestId, tenantId);
        const ctx = this.ctx(u);

        // 1. 无条件先校验请求体与 If-Match 合法性及与 body.version 一致性（不兼容返 422）
        const b = parseZod(ContentReviewWithVersionReq, req.body);
        const callerVersion = resolveCallerVersion(b.version, req.headers);

        const currentRow = await this.repo.findContent(ctx, req.params.id);
        if (!currentRow) throw new Problem(404, 'NOT_FOUND', '内容不存在');

        // 2. 校验乐观锁版本（旧版本返 409 CONFLICT）与状态机合法性（非法流转返 409 ILLEGAL_TRANSITION）
        if (callerVersion !== undefined && callerVersion !== currentRow.version) {
          throw new Problem(409, 'CONFLICT', '内容版本已过期，存在并发审核冲突，请刷新后重试');
        }
        if (!REVIEWABLE_STATUSES.has(currentRow.status)) {
          throw new Problem(409, 'ILLEGAL_TRANSITION', '这条内容不在待审状态');
        }
        if (b.result === 'reject' && (!b.reason || !b.reason.trim())) {
          throw new Problem(422, 'VALIDATION_FAILED', '退回需要填写原因');
        }

        const stage: 'team' | 'tri_party' = currentRow.status === 'tri_party_review' ? 'tri_party' : 'team';
        const nextStatus: ContentStatus =
          b.result === 'reject'
            ? 'rejected'
            : currentRow.status === 'tri_party_review'
              ? 'published'
              : 'tri_party_review';
        const nowIso = new Date().toISOString();
        const publishedAt = nextStatus === 'published' ? nowIso : null;
        const reviewedBy = nextStatus === 'published' ? '内容组 · 三审会签' : null;

        const updated = await this.repo.reviewContentOptimistic(ctx, {
          contentId: currentRow.id,
          expectedVersion: callerVersion ?? currentRow.version,
          expectedStatus: currentRow.status,
          nextStatus,
          publishedAt,
          reviewedBy,
          log: {
            stage,
            result: b.result,
            reviewerId: u.id,
            reviewerName: u.name,
            reason: b.reason?.trim() || undefined,
          },
        });

        if (!updated) {
          const latest = await this.repo.findContent(ctx, currentRow.id);
          if (!latest) throw new Problem(404, 'NOT_FOUND', '内容不存在');
          if (latest.version !== (callerVersion ?? currentRow.version)) {
            throw new Problem(409, 'CONFLICT', '内容版本已过期，存在并发审核冲突，请刷新后重试');
          }
          throw new Problem(409, 'ILLEGAL_TRANSITION', '这条内容不在待审状态');
        }

        await this.auditAllow(u, name, req.purpose, updated.id, req.requestId, {
          prev_status: currentRow.status,
          status: updated.status,
          version: updated.version,
          result: b.result,
        });

        const discoveryMap = await this.repo.loadDiscoveryMap([updated.id]);
        return {
          status: 200,
          body: projectContentDetail(updated, { discovery: discoveryMap.get(updated.id) }),
        };
      }

      // #43 GET /career-cards
      if (name === 'careerCards') {
        const u = await this.requireUser(name, account, req.purpose, undefined, req.requestId, tenantId);
        const ctx = this.ctx(u);
        const parsedQuery = parseZod(CareerQuery, {
          type: normalizeEmptyString(req.query.type),
          region: normalizeEmptyString(req.query.region),
        });
        const cards = await this.repo.listCareerCards(ctx, parsedQuery);
        return { status: 200, body: cards };
      }

      // #60 GET /search
      if (name === 'searchAll') {
        const u = await this.requireUser(name, account, req.purpose, undefined, req.requestId, tenantId);
        const ctx = this.ctx(u);
        const q = String(req.query.q ?? '').trim();
        if (!q) {
          const emptyResult: SearchResult = {
            q: '',
            contents: [],
            careers: [],
            activities: [],
            hot: [...fixtures.HOT_SEARCHES],
          };
          return { status: 200, body: emptyResult };
        }

        const allowedChannels = this.allowedChannelsForActor(u);
        const [publishedRows, allCareers, collections] = await Promise.all([
          this.repo.listContents(ctx, { status: 'published', allowedChannels }),
          this.repo.listCareerCards(ctx),
          this.repo.listCollections(ctx, allowedChannels),
        ]);

        const directRanked = rankItems(q, publishedRows, (x) => [x.title, x.tags, x.summary + x.body]);
        const matchedCollections = rankItems(q, collections, (col) => [col.title, [], col.intro]);
        const byId = new Map(publishedRows.map((r) => [r.id, r]));
        const seenIds = new Set(directRanked.map((r) => r.id));
        const mergedContents = [...directRanked];
        for (const col of matchedCollections) {
          for (const cid of col.content_ids) {
            if (!seenIds.has(cid) && byId.has(cid)) {
              seenIds.add(cid);
              mergedContents.push(byId.get(cid)!);
            }
          }
        }
        const topContents = mergedContents.slice(0, 12);

        const [userSets, discoveryMap, activities] = await Promise.all([
          this.repo.getUserInteractionSets(ctx, u.id),
          this.repo.loadDiscoveryMap(topContents.map((r) => r.id)),
          this.deps.searchActivities
            ? Promise.resolve(this.deps.searchActivities(u, q))
            : Promise.resolve([] as ActivityCard[]),
        ]);

        const rankedCareers = rankItems(q, allCareers, (c) => [
          c.title,
          [c.tagline, c.region],
          c.sections.map((s) => s.text).join(''),
        ]).slice(0, 6);

        const result: SearchResult = {
          q,
          hot: [...fixtures.HOT_SEARCHES],
          contents: topContents.map((r) =>
            projectContentCard(r, { discovery: discoveryMap.get(r.id), userSets }),
          ),
          careers: rankedCareers,
          activities,
        };
        return { status: 200, body: result };
      }

      // #61 POST /contents/:id/favorite
      if (name === 'contentFavorite') {
        const u = await this.requireUser(name, account, req.purpose, req.params.id, req.requestId, tenantId);
        const ctx = this.ctx(u);
        const b = parseZod(FavoriteReq, req.body);
        await this.assertPublishedVisibleContent(ctx, u, req.params.id);
        const favorited = await this.repo.setFavorite(ctx, u.id, req.params.id, b.on);
        await this.auditAllow(u, name, req.purpose, req.params.id, req.requestId, { favorited });
        return { status: 200, body: { favorited } };
      }

      // #62 GET /me/favorites
      if (name === 'favoriteList') {
        const u = await this.requireUser(name, account, req.purpose, undefined, req.requestId, tenantId);
        const ctx = this.ctx(u);
        const favIds = await this.repo.listFavoriteContentIds(ctx, u.id);
        if (!favIds.length) return { status: 200, body: [] };

        const allowed = this.allowedChannelsForActor(u);
        const contentsMap = await this.repo.findContentsByIds(ctx, favIds);
        const visibleRows = favIds
          .map((id) => contentsMap.get(id))
          .filter((r): r is ContentRow => Boolean(r && r.status === 'published' && allowed.includes(r.channel)));

        const [userSets, discoveryMap] = await Promise.all([
          this.repo.getUserInteractionSets(ctx, u.id),
          this.repo.loadDiscoveryMap(visibleRows.map((r) => r.id)),
        ]);

        return {
          status: 200,
          body: visibleRows.map((r) =>
            projectContentCard(r, { discovery: discoveryMap.get(r.id), userSets }),
          ),
        };
      }

      // #63 POST /contents/:id/complete
      if (name === 'contentComplete') {
        const u = await this.requireUser(name, account, req.purpose, req.params.id, req.requestId, tenantId);
        const ctx = this.ctx(u);
        await this.assertPublishedVisibleContent(ctx, u, req.params.id);
        await this.repo.markCompleted(ctx, u.id, req.params.id);
        await this.auditAllow(u, name, req.purpose, req.params.id, req.requestId, { completed: true });
        return { status: 200, body: { completed: true } };
      }

      // #64 POST /contents/:id/feedback
      if (name === 'contentFeedback') {
        const u = await this.requireUser(name, account, req.purpose, req.params.id, req.requestId, tenantId);
        const ctx = this.ctx(u);
        const b = parseZod(ContentFeedbackReq, req.body);
        await this.assertPublishedVisibleContent(ctx, u, req.params.id);
        await this.repo.saveFeedback(ctx, u.id, req.params.id, b.useful);
        await this.auditAllow(u, name, req.purpose, req.params.id, req.requestId, { useful: b.useful });
        return { status: 200, body: { ok: true } };
      }

      // #65 GET /collections
      if (name === 'collectionList') {
        const u = await this.requireUser(name, account, req.purpose, undefined, req.requestId, tenantId);
        const ctx = this.ctx(u);
        const allowed = this.allowedChannelsForActor(u);
        const [cols, publishedRows] = await Promise.all([
          this.repo.listCollections(ctx, allowed),
          this.repo.listContents(ctx, { status: 'published', allowedChannels: allowed }),
        ]);
        const publishedIds = new Set(publishedRows.map((r) => r.id));
        const body: Collection[] = cols.map((col) => ({
          id: col.id,
          title: col.title,
          intro: col.intro,
          channel: col.channel,
          count: col.content_ids.filter((id) => publishedIds.has(id)).length,
        }));
        return { status: 200, body };
      }

      // #66 GET /collections/:id
      if (name === 'collectionGet') {
        const u = await this.requireUser(name, account, req.purpose, req.params.id, req.requestId, tenantId);
        const ctx = this.ctx(u);
        const allowed = this.allowedChannelsForActor(u);
        const col = await this.repo.findCollection(ctx, req.params.id);
        if (!col || !allowed.includes(col.channel)) {
          throw new Problem(404, 'NOT_FOUND', '专题不存在');
        }
        const contentsMap = await this.repo.findContentsByIds(ctx, col.content_ids);
        const visibleRows = col.content_ids
          .map((id) => contentsMap.get(id))
          .filter((r): r is ContentRow => Boolean(r && r.status === 'published' && allowed.includes(r.channel)));

        const [userSets, discoveryMap] = await Promise.all([
          this.repo.getUserInteractionSets(ctx, u.id),
          this.repo.loadDiscoveryMap(visibleRows.map((r) => r.id)),
        ]);

        const items = visibleRows.map((r) =>
          projectContentCard(r, { discovery: discoveryMap.get(r.id), userSets }),
        );
        const body: Collection = {
          id: col.id,
          title: col.title,
          intro: col.intro,
          channel: col.channel,
          count: items.length,
          items,
        };
        return { status: 200, body };
      }

      // #67 GET /admin/contents
      if (name === 'contentAdminList') {
        const u = await this.requireUser(name, account, req.purpose, undefined, req.requestId, tenantId);
        const ctx = this.ctx(u);
        const parsedQuery = parseZod(ContentAdminQueryReq, {
          status: normalizeEmptyString(req.query.status),
          channel: normalizeEmptyString(req.query.channel),
        });
        const rows = await this.repo.listContents(ctx, {
          status: parsedQuery.status,
          channel: parsedQuery.channel,
        });
        const paged = paginate(rows, req.query);
        const discoveryMap = await this.repo.loadDiscoveryMap(paged.items.map((r) => r.id));
        return {
          status: 200,
          body: {
            items: paged.items.map((r) => projectContentCard(r, { discovery: discoveryMap.get(r.id) })),
            next_cursor: paged.next_cursor,
          },
        };
      }

      throw new Problem(404, 'NOT_FOUND', '接口不存在');
    } catch (err) {
      // 确保 CareerQuery 等枚举错误一律经 handleServiceError 转为 422，未知异常原样上抛交 ProblemFilter 脱敏 500
      void CAREER_CARD_TYPES;
      return handleServiceError(err, req.requestId);
    }
  }
}
