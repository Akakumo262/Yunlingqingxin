import { Injectable } from '@nestjs/common';
import { fixtures } from '@yunling/contracts/dist/mock';
import {
  PostCreateReq,
  PostModerateReq,
  PostReportReq,
  Role,
  Routes,
  type Circle,
  type LikeResult,
  type ModerationItem,
  type Page,
  type Post,
  type PostStatus,
  type RouteName,
  type SupportLevel,
} from '@yunling/contracts';
import { z } from 'zod';
import type { AuditService } from '../../common/audit';
import { DirectoryRepository, type DirectoryUserRow } from '../../common/directory';
import { NotificationService } from '../../common/notifications';
import { handleServiceError, parseZod, Problem } from '../../common/problem';
import { InputNormalizerAndCrisisGuard } from '../ai-companion/ai-companion.service';
import {
  GrowthCirclesRepository,
  type CircleModerationLogRow,
  type CirclePostRow,
  type CircleRow,
  type CircleWithStats,
  type ModerationWhy,
  type TenantCtx,
} from './growth-circles.repository';

export type GrowthCirclesRequest = {
  purpose?: string;
  params: Record<string, string>;
  query: Record<string, unknown>;
  body?: unknown;
  headers?: Record<string, string | string[] | undefined>;
  requestId?: string;
};

export type GrowthCirclesResponse = { status: number; body: unknown };

export interface GrowthCirclesDeps {
  directory?: DirectoryRepository;
  notifications?: NotificationService;
  hasCommunityConsent?: (ctx: TenantCtx, studentId: string) => Promise<boolean>;
  triggerRuleAlert?: (
    ctx: TenantCtx,
    studentId: string,
    reason: string,
    levelOverride?: SupportLevel,
  ) => Promise<void>;
}

const PostModerateWithVersionReq = PostModerateReq.extend({
  version: z.number().int().min(1).optional(),
});

const PostLikeOptionalBodyReq = z
  .object({
    liked: z.boolean().optional(),
    on: z.boolean().optional(),
  })
  .optional();

const SENSITIVE_MODERATION_KEYWORDS = [
  '代写作业',
  '作弊答案',
  '人肉搜索',
  '孤立他',
  '孤立她',
  '滚出我们班',
];

function paginate<T>(items: T[], query: Record<string, unknown>): Page<T> {
  const limit = Math.min(Math.max(Number(query.limit) || 20, 1), 100);
  const rawCursor = Number(query.cursor);
  const start = Number.isInteger(rawCursor) && rawCursor > 0 ? rawCursor : 0;
  return {
    items: items.slice(start, start + limit),
    next_cursor: start + limit < items.length ? String(start + limit) : null,
  };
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

/**
 * 显式白名单投影 Circle（严禁透传内部 tenant_id / class_id / sort_order）。
 */
export function projectCircle(row: CircleWithStats): Circle {
  return {
    id: row.id,
    type: row.type,
    name: row.name,
    intro: row.intro,
    member_count: row.member_count,
    rules: [...row.rules],
    post_count: row.post_count,
    ...(row.last_post_at ? { last_post_at: row.last_post_at } : {}),
  };
}

/**
 * 显式白名单投影 Post（CM-01 红线：严禁出现姓名、学校、班级、author_id、student_id）。
 */
export function projectPost(
  row: CirclePostRow,
  viewerUserId: string,
  likedPostIds: ReadonlySet<string>,
  replies: CirclePostRow[] = [],
): Post & { version: number } {
  return {
    id: row.id,
    circle_id: row.circle_id,
    nickname: row.nickname,
    avatar_seed: row.avatar_seed,
    is_teacher: row.is_teacher,
    content: row.content,
    status: row.status,
    mine: row.author_id === viewerUserId,
    created_at: row.created_at,
    replies: replies.map((r) => projectPost(r, viewerUserId, likedPostIds, [])),
    like_count: row.likes_count,
    liked: likedPostIds.has(row.id),
    version: row.version,
  };
}

@Injectable()
export class GrowthCirclesService {
  private readonly directory: DirectoryRepository;
  private readonly notifications: NotificationService;
  private readonly hasCommunityConsent?: (ctx: TenantCtx, studentId: string) => Promise<boolean>;
  private readonly triggerRuleAlert?: (
    ctx: TenantCtx,
    studentId: string,
    reason: string,
    levelOverride?: SupportLevel,
  ) => Promise<void>;
  private readonly crisisGuard = new InputNormalizerAndCrisisGuard();

  constructor(
    private readonly repo: GrowthCirclesRepository,
    private readonly auditService?: AuditService,
    deps: GrowthCirclesDeps = {},
  ) {
    this.directory = deps.directory ?? new DirectoryRepository(null);
    this.notifications = deps.notifications ?? new NotificationService(null);
    this.hasCommunityConsent = deps.hasCommunityConsent;
    this.triggerRuleAlert = deps.triggerRuleAlert;
  }

  private ctx(u: DirectoryUserRow): TenantCtx {
    return { tenantId: u.tenant_id, userId: u.id, studentId: u.student_id };
  }

  private isModerator(u: DirectoryUserRow): boolean {
    return (
      u.roles.includes(Role.headTeacher) ||
      u.roles.includes(Role.moderator) ||
      u.roles.includes(Role.operator)
    );
  }

  private async canAccessCircle(
    ctx: TenantCtx,
    u: DirectoryUserRow,
    circle: Pick<CircleRow, 'type' | 'class_id'>,
  ): Promise<boolean> {
    if (circle.type !== 'class') return true;
    if (u.roles.includes(Role.moderator) || u.roles.includes(Role.operator)) {
      return true;
    }
    if (!circle.class_id) return false;
    if (u.roles.includes(Role.psychologist)) {
      if (!u.school_id) return false;
      const classSchoolId = await this.directory.resolveClassSchoolId(ctx, circle.class_id);
      if (classSchoolId) {
        return classSchoolId === u.school_id;
      }
      const classStudents = await this.directory.listStudents(ctx, { classId: circle.class_id });
      return classStudents.length > 0 && classStudents.every((s) => s.school_id === u.school_id);
    }
    return u.class_id === circle.class_id;
  }

  private async requireUser(
    routeName: RouteName,
    account: string | undefined,
    purpose: string | undefined,
    resourceId: string | undefined,
    requestId?: string,
    tenantId = fixtures.TENANT_ID,
  ): Promise<DirectoryUserRow> {
    const route = Routes[routeName];
    const u = await this.directory.findUserByAccount({ tenantId }, account);
    if (!u) throw new Problem(401, 'UNAUTHENTICATED', '未登录或登录已过期');

    if (route.roles !== 'public' && route.roles.length > 0 && !route.roles.some((r) => u.roles.includes(r))) {
      await this.auditDeny(u, routeName, purpose, resourceId, requestId);
      throw new Problem(403, 'FORBIDDEN', '当前角色无权访问');
    }
    if (route.purpose && (purpose !== route.purpose || !u.purposes.includes(route.purpose))) {
      await this.auditDeny(u, routeName, purpose, resourceId, requestId);
      throw new Problem(
        403,
        'PURPOSE_DENIED',
        '目的码不允许',
        `该接口要求 ${route.purpose}，当前为 ${purpose ?? '未携带'}`,
      );
    }
    return u;
  }

  private async auditAllow(
    u: DirectoryUserRow,
    routeName: RouteName,
    purpose: string | undefined,
    resourceId: string | undefined,
    requestId?: string,
    detail?: Record<string, unknown>,
  ) {
    const route = Routes[routeName];
    await this.auditService?.recordPersistent(
      {
        actorId: u.id,
        actorRole: u.roles[0],
        purpose: route.purpose ?? purpose ?? null,
        action: `${route.method} ${route.path}`,
        resourceType: route.path.split('/')[1] || 'circles',
        resourceId: resourceId ?? null,
        result: 'allow',
        requestId,
      },
      { tenantId: u.tenant_id, account: u.account, detail },
    );
  }

  private async auditDeny(
    u: DirectoryUserRow,
    routeName: RouteName,
    purpose: string | undefined,
    resourceId?: string,
    requestId?: string,
  ) {
    const route = Routes[routeName];
    await this.auditService?.recordPersistent(
      {
        actorId: u.id,
        actorRole: u.roles[0],
        purpose: purpose ?? null,
        action: `${route.method} ${route.path}`,
        resourceType: route.path.split('/')[1] || 'circles',
        resourceId: resourceId ?? null,
        result: 'deny',
        requestId,
      },
      { tenantId: u.tenant_id, account: u.account },
    );
  }

  private async resolveHeadTeacherIdsForPost(
    ctx: TenantCtx,
    circle: Pick<CircleRow, 'type' | 'class_id'> | null,
    authorId: string,
    knownAuthorSchoolId?: string | null,
  ): Promise<string[]> {
    if (circle?.type === 'class') {
      if (!circle.class_id) return [];
      const classTeachers = await this.directory.listUsersByRole(ctx, Role.headTeacher, {
        classId: circle.class_id,
      });
      return classTeachers.filter((t) => t.class_id === circle.class_id).map((t) => t.id);
    }

    let authorSchoolId = knownAuthorSchoolId ?? null;
    if (!authorSchoolId) {
      const authorUser = await this.directory.findUserById(ctx, authorId);
      authorSchoolId = authorUser?.school_id ?? null;
      if (!authorSchoolId) {
        const authorStu = await this.directory.findStudent(ctx, authorUser?.student_id ?? authorId);
        authorSchoolId = authorStu?.school_id ?? null;
      }
    }
    if (!authorSchoolId) return [];

    const schoolTeachers = await this.directory.listUsersByRole(ctx, Role.headTeacher, {
      schoolId: authorSchoolId,
    });
    return schoolTeachers.filter((t) => t.school_id === authorSchoolId).map((t) => t.id);
  }

  async listModerationLogs(ctx: TenantCtx, postId: string): Promise<CircleModerationLogRow[]> {
    return this.repo.listModerationLogs(ctx, postId);
  }

  async handle(
    name: RouteName,
    req: GrowthCirclesRequest,
    account?: string,
    tenantId = fixtures.TENANT_ID,
  ): Promise<GrowthCirclesResponse> {
    try {
      // #45 GET /circles
      if (name === 'circleList') {
        const u = await this.requireUser(name, account, req.purpose, undefined, req.requestId, tenantId);
        const ctx = this.ctx(u);

        if (u.roles.includes(Role.student) && u.student_id && this.hasCommunityConsent) {
          const allowed = await this.hasCommunityConsent(ctx, u.student_id);
          if (!allowed) return { status: 200, body: [] };
        }

        const rows = await this.repo.listCirclesWithStats(ctx);
        const visible: Circle[] = [];
        for (const c of rows) {
          if (await this.canAccessCircle(ctx, u, c)) {
            visible.push(projectCircle(c));
          }
        }
        return { status: 200, body: visible };
      }

      // #46 GET /circles/:id/posts
      if (name === 'postList') {
        const u = await this.requireUser(name, account, req.purpose, req.params.id, req.requestId, tenantId);
        const ctx = this.ctx(u);

        const circle = await this.repo.findCircle(ctx, req.params.id);
        if (!circle) throw new Problem(404, 'NOT_FOUND', '圈子不存在');
        if (!(await this.canAccessCircle(ctx, u, circle))) {
          await this.auditDeny(u, name, req.purpose, circle.id, req.requestId);
          throw new Problem(403, 'FORBIDDEN', '班级圈仅限本班师生访问');
        }

        const { posts, repliesByParent, likedPostIds } = await this.repo.listVisiblePostsInCircle(
          ctx,
          circle.id,
          u.id,
        );
        const projected = posts.map((p) =>
          projectPost(p, u.id, likedPostIds, repliesByParent.get(p.id) ?? []),
        );
        return { status: 200, body: paginate(projected, req.query) };
      }

      // #47 POST /circles/:id/posts
      if (name === 'postCreate') {
        const u = await this.requireUser(name, account, req.purpose, req.params.id, req.requestId, tenantId);
        const ctx = this.ctx(u);

        if (u.roles.includes(Role.student) && u.student_id && this.hasCommunityConsent) {
          const allowed = await this.hasCommunityConsent(ctx, u.student_id);
          if (!allowed) {
            await this.auditDeny(u, name, req.purpose, req.params.id, req.requestId);
            throw new Problem(403, 'CONSENT_REQUIRED', '你已关闭成长圈授权，开启后可继续发言');
          }
        }

        const b = parseZod(PostCreateReq, req.body);
        if (!b.content.trim()) {
          throw new Problem(422, 'VALIDATION_FAILED', '发言内容不能为空');
        }

        const circle = await this.repo.findCircle(ctx, req.params.id);
        if (!circle) throw new Problem(404, 'NOT_FOUND', '圈子不存在');
        if (!(await this.canAccessCircle(ctx, u, circle))) {
          await this.auditDeny(u, name, req.purpose, circle.id, req.requestId);
          throw new Problem(403, 'FORBIDDEN', '班级圈仅限本班师生访问');
        }

        const normalizedContent = InputNormalizerAndCrisisGuard.stripInvisible(b.content);
        const spacedPhoneRe = /(?:\+86[\s-]*|(?<!\d)(?:0086|86)[\s-]*|(?<!\d))1[3-9]\d[\s-]*\d{4}[\s-]*\d{4}(?!\d)/;
        if (fixtures.POST_BANNED.some((re) => re.test(normalizedContent)) || spacedPhoneRe.test(normalizedContent)) {
          throw new Problem(
            422,
            'VALIDATION_FAILED',
            '内容里不能有联系方式或外部链接',
            '这是为了保护你和其他同学',
          );
        }

        let parentPost: CirclePostRow | null = null;
        if (b.parent_id) {
          parentPost = await this.repo.findPost(ctx, b.parent_id);
          if (
            !parentPost ||
            parentPost.circle_id !== circle.id ||
            parentPost.parent_id !== null ||
            parentPost.status !== 'published'
          ) {
            throw new Problem(404, 'NOT_FOUND', '帖子不存在');
          }
        }

        const isStudent = u.roles.includes(Role.student);
        const priorCount = isStudent ? await this.repo.countAuthorPosts(ctx, u.id) : 0;
        const crisisCheck = this.crisisGuard.inspect(b.content);
        const keywordHit = SENSITIVE_MODERATION_KEYWORDS.some((kw) => normalizedContent.includes(kw));

        let status: PostStatus = 'published';
        let moderationWhy: ModerationWhy | null = null;
        if (isStudent) {
          if (priorCount < 3 && !keywordHit && !crisisCheck.crisisMatched) {
            status = 'pending_review';
            moderationWhy = 'new_user';
          } else if (keywordHit || crisisCheck.crisisMatched) {
            status = 'pending_review';
            moderationWhy = 'keyword';
          }
        }

        let nickname = u.name;
        let avatarSeed = fixtures.STAFF_AUTHORS[u.id]?.seed ?? 0;
        if (isStudent) {
          const stu = u.student_id ? await this.directory.findStudent(ctx, u.student_id) : null;
          nickname = stu?.nickname ?? u.nickname ?? '同学';
          const parsedIdx = Number((u.student_id ?? u.id).replace(/^s/, '')) - 1;
          avatarSeed = Number.isInteger(parsedIdx) && parsedIdx >= 0 ? parsedIdx : 0;
        }

        const created = await this.repo.createPost(ctx, {
          circleId: circle.id,
          parentId: b.parent_id ?? null,
          authorId: u.id,
          nickname,
          avatarSeed,
          isTeacher: !isStudent,
          content: b.content,
          status,
          moderationWhy,
        });

        // 命中危机词：为老师生成 L3 ai_guardrail 预警（严禁向学生返回等级或禁忌词）
        if (crisisCheck.crisisMatched && u.student_id && this.triggerRuleAlert) {
          await this.triggerRuleAlert(ctx, u.student_id, '成长圈发言中出现需要立即关注的表达', 'L3');
        }

        if (parentPost && status === 'published' && parentPost.author_id !== u.id) {
          await this.notifications.notify(
            ctx,
            [parentPost.author_id],
            'circle',
            '有人回复了你',
            `“${b.content.slice(0, 30)}”`,
            { page: 'circle', id: circle.id },
          );
        }
        if (status === 'pending_review') {
          const htIds = await this.resolveHeadTeacherIdsForPost(ctx, circle, u.id, u.school_id);
          if (htIds.length > 0) {
            await this.notifications.notify(
              ctx,
              htIds,
              'circle',
              '有一条新帖等你看过',
              `${nickname}：${b.content.slice(0, 30)}`,
              { page: 'circles' },
            );
          }
        }

        await this.auditAllow(u, name, req.purpose, created.id, req.requestId, {
          circle_id: circle.id,
          status: created.status,
          moderation_why: created.moderation_why,
          crisis_guard_triggered: crisisCheck.crisisMatched,
        });

        return {
          status: 201,
          body: projectPost(created, u.id, new Set(), []),
        };
      }

      // #48 POST /posts/:id/report
      if (name === 'postReport') {
        const u = await this.requireUser(name, account, req.purpose, req.params.id, req.requestId, tenantId);
        const ctx = this.ctx(u);
        const b = parseZod(PostReportReq, req.body);

        const existing = await this.repo.findPost(ctx, req.params.id);
        if (!existing || existing.status !== 'published') {
          throw new Problem(404, 'NOT_FOUND', '帖子不存在');
        }
        const circle = await this.repo.findCircle(ctx, existing.circle_id);
        if (circle && !(await this.canAccessCircle(ctx, u, circle))) {
          throw new Problem(404, 'NOT_FOUND', '帖子不存在');
        }

        const reported = await this.repo.reportPublishedPost(ctx, req.params.id, u.id, b.reason);
        if (!reported) {
          throw new Problem(404, 'NOT_FOUND', '帖子不存在');
        }

        const htIds = await this.resolveHeadTeacherIdsForPost(ctx, circle, reported.author_id);
        if (htIds.length > 0) {
          await this.notifications.notify(
            ctx,
            htIds,
            'circle',
            '有一条帖子被举报',
            `${reported.nickname}：${reported.content.slice(0, 30)}`,
            { page: 'circles' },
          );
        }

        if (b.reason === 'self_harm' && !reported.is_teacher && this.triggerRuleAlert) {
          const authorStu = await this.directory.findStudent(ctx, reported.author_id);
          if (authorStu) {
            await this.triggerRuleAlert(
              ctx,
              authorStu.id,
              '有同学担心这位同学的状态（来自成长圈举报）',
              'L1',
            );
          }
        }

        await this.auditAllow(u, name, req.purpose, reported.id, req.requestId, {
          reason: b.reason,
        });
        return { status: 200, body: { ok: true } };
      }

      // #49 GET /moderation/posts
      if (name === 'moderationQueue') {
        const u = await this.requireUser(name, account, req.purpose, undefined, req.requestId, tenantId);
        if (!this.isModerator(u)) {
          await this.auditDeny(u, name, req.purpose, undefined, req.requestId);
          throw new Problem(403, 'FORBIDDEN', '当前角色无权访问审核队列');
        }
        const ctx = this.ctx(u);
        const [{ items, circleNames, repliesByParent, likedPostIds }, allCircles] = await Promise.all([
          this.repo.listModerationQueue(ctx, u.id),
          this.repo.listCirclesWithStats(ctx),
        ]);
        const allowedCircleIds = new Set<string>();
        for (const c of allCircles) {
          if (await this.canAccessCircle(ctx, u, c)) {
            allowedCircleIds.add(c.id);
          }
        }

        const mapped: ModerationItem[] = items
          .filter((row) => allowedCircleIds.has(row.circle_id))
          .map((row) => ({
            post: projectPost(row, u.id, likedPostIds, repliesByParent.get(row.id) ?? []),
            circle_name: circleNames.get(row.circle_id) ?? '',
            why: row.moderation_why!,
            ...(row.report_reason ? { report_reason: row.report_reason } : {}),
          }));
        return { status: 200, body: paginate(mapped, req.query) };
      }

      // #50 POST /posts/:id/moderate
      if (name === 'postModerate') {
        const u = await this.requireUser(name, account, req.purpose, req.params.id, req.requestId, tenantId);
        if (!this.isModerator(u)) {
          await this.auditDeny(u, name, req.purpose, req.params.id, req.requestId);
          throw new Problem(403, 'FORBIDDEN', '仅审核员可执行帖子审核操作');
        }
        const ctx = this.ctx(u);

        // 1. 无条件先校验请求体与 If-Match 合法性及与 body.version 一致性（不兼容返 422）
        const b = parseZod(PostModerateWithVersionReq, req.body);
        const callerVersion = resolveCallerVersion(b.version, req.headers);

        const current = await this.repo.findPost(ctx, req.params.id);
        if (!current) throw new Problem(404, 'NOT_FOUND', '帖子不存在');

        const circle = await this.repo.findCircle(ctx, current.circle_id);
        if (circle && !(await this.canAccessCircle(ctx, u, circle))) {
          await this.auditDeny(u, name, req.purpose, current.id, req.requestId);
          throw new Problem(403, 'FORBIDDEN', '班级圈帖子仅限本班班主任或平台版主审核');
        }

        // 2. 乐观锁版本预检（旧版本返 409 CONFLICT）与状态机合法性校验（非法流转返 409 ILLEGAL_TRANSITION）
        if (callerVersion !== undefined && callerVersion !== current.version) {
          throw new Problem(409, 'CONFLICT', '帖子版本已变更，存在并发审核冲突，请刷新后重试');
        }

        if (current.status === 'rejected' || current.status === 'removed') {
          throw new Problem(409, 'ILLEGAL_TRANSITION', '该帖子已完成退回或下架，不能重复审核');
        }
        if (
          current.status === 'published' &&
          current.moderation_why === null &&
          (b.action === 'approve' || b.action === 'reject')
        ) {
          throw new Problem(409, 'ILLEGAL_TRANSITION', '该帖子已发布且不在待审队列，不能执行当前操作');
        }

        const wasPending = current.status === 'pending_review';
        const nextStatus: PostStatus =
          b.action === 'approve' ? 'published' : b.action === 'reject' ? 'rejected' : 'removed';

        const updated = await this.repo.moderatePostOptimistic(ctx, {
          postId: current.id,
          expectedVersion: callerVersion ?? current.version,
          expectedStatus: current.status,
          expectedWhy: current.moderation_why,
          nextStatus,
          moderatorId: u.id,
          moderatorRole: u.roles[0],
          action: b.action,
        });

        if (!updated) {
          const latest = await this.repo.findPost(ctx, current.id);
          if (!latest) throw new Problem(404, 'NOT_FOUND', '帖子不存在');
          if (latest.version !== (callerVersion ?? current.version)) {
            throw new Problem(409, 'CONFLICT', '帖子版本已变更，存在并发审核冲突，请刷新后重试');
          }
          throw new Problem(409, 'ILLEGAL_TRANSITION', '帖子审核状态已变更，无法执行当前操作');
        }

        if (wasPending || b.action !== 'approve') {
          await this.notifications.notify(
            ctx,
            [updated.author_id],
            'circle',
            b.action === 'approve' ? '你的发言大家可以看到了' : '你的一条发言没有通过',
            b.action === 'approve'
              ? `“${updated.content.slice(0, 30)}”`
              : '可能是因为包含了不适合公开的内容。有疑问可以问班主任。',
            { page: 'circle', id: updated.circle_id },
          );
        }

        await this.auditAllow(u, name, req.purpose, updated.id, req.requestId, {
          action: b.action,
          from_status: current.status,
          to_status: updated.status,
          version: updated.version,
        });

        const { replies, likedPostIds } = await this.repo.hydratePostGraph(ctx, updated, u.id);
        return {
          status: 200,
          body: projectPost(updated, u.id, likedPostIds, replies),
        };
      }

      // #118 POST /posts/:id/like
      if (name === 'postLike') {
        const u = await this.requireUser(name, account, req.purpose, req.params.id, req.requestId, tenantId);
        const ctx = this.ctx(u);
        const parsedBody =
          req.body === undefined || req.body === null
            ? undefined
            : parseZod(PostLikeOptionalBodyReq, req.body);
        const desiredLiked = parsedBody?.liked ?? parsedBody?.on;

        const target = await this.repo.findPost(ctx, req.params.id);
        if (!target || target.status !== 'published') {
          throw new Problem(404, 'NOT_FOUND', '帖子不存在');
        }
        const circle = await this.repo.findCircle(ctx, target.circle_id);
        if (circle && !(await this.canAccessCircle(ctx, u, circle))) {
          throw new Problem(404, 'NOT_FOUND', '帖子不存在');
        }

        const likedRes = await this.repo.atomicLikePost(ctx, req.params.id, u.id, desiredLiked);
        if (!likedRes) {
          throw new Problem(404, 'NOT_FOUND', '帖子不存在');
        }

        await this.auditAllow(u, name, req.purpose, req.params.id, req.requestId, {
          liked: likedRes.liked,
          like_count: likedRes.like_count,
        });

        const body: LikeResult = {
          liked: likedRes.liked,
          like_count: likedRes.like_count,
        };
        return { status: 200, body };
      }

      throw new Problem(404, 'NOT_FOUND', `未知的成长圈路由：${name}`);
    } catch (err) {
      return handleServiceError(err, req.requestId);
    }
  }
}
