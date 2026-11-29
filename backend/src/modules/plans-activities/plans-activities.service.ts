import { randomInt } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { fixtures } from '@yunling/contracts/dist/mock';
import {
  ActivityCheckInReq,
  ActivityCreateReq,
  ActivityReflectReq,
  ActivityWitnessReq,
  FIVE_EDU,
  FIVE_EDU_NAME,
  Role,
  Routes,
  type ActivityCard,
  type ActivityDetail,
  type ActivityRoster,
  type ActivityStatus,
  type FiveEdu,
  type HomeFeed,
  type LearningPlan,
  type MyActivityStatus,
  type OrganizerType,
  type RouteName,
} from '@yunling/contracts';
import type { AuditService } from '../../common/audit';
import { DirectoryRepository, type DirectoryStudentRow, type DirectoryUserRow } from '../../common/directory';
import { NotificationService } from '../../common/notifications';
import { PassportStampService } from '../../common/passport-stamp';
import { handleServiceError, parseZod, Problem } from '../../common/problem';
import {
  PlansActivitiesRepository,
  type ActivityRow,
  type DecryptedActivitySignup,
  type PlanWithUserState,
  type TenantCtx,
} from './plans-activities.repository';

const DAY = 86_400_000;

export type PlansActivitiesRequest = {
  purpose?: string;
  params: Record<string, string>;
  query: Record<string, unknown>;
  body?: unknown;
  headers?: Record<string, string | string[] | undefined>;
  requestId?: string;
};

export type PlansActivitiesResponse = { status: number; body: unknown };

export interface PublishedActivityCatalogItem {
  id: string;
  title: string;
  edu: FiveEdu;
  organizer: string;
  intro: string;
}

export interface PlansActivitiesDeps {
  directory?: DirectoryRepository;
  notifications?: NotificationService;
  passportStamp?: PassportStampService;
  markContentCompleted?: (ctx: TenantCtx, userId: string, contentId: string) => Promise<void>;
  guardianUserIdsFor?: (ctx: TenantCtx, studentId: string) => Promise<string[]>;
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

function scoreItem(q: string, title: string, tags: string[], text: string): number {
  const gScore = grams(q).reduce(
    (acc, g) => acc + (title.includes(g) ? 4 : 0) + (tags.some((t) => t.includes(g)) ? 3 : 0) + (text.includes(g) ? 1 : 0),
    0,
  );
  const tagExact = tags.filter((t) => q.includes(t)).length * 5;
  return gScore + tagExact;
}

function rankItems<T>(q: string, items: T[], pick: (item: T) => [string, string[], string]): T[] {
  return items
    .map((item) => ({ item, score: scoreItem(q, ...pick(item)) }))
    .filter((entry) => entry.score >= 4)
    .sort((a, b) => b.score - a.score)
    .map((entry) => entry.item);
}

export function computeActivityStatus(a: ActivityRow, nowMs = Date.now()): ActivityStatus {
  if (a.cancelled || nowMs > Date.parse(a.end_at)) return 'ended';
  if (nowMs >= Date.parse(a.start_at)) return 'ongoing';
  if (a.base_signed + a.signup_count >= a.capacity) return 'full';
  return 'open';
}

export function formatWitnessLabel(user: DirectoryUserRow): string {
  if (user.roles.includes(Role.headTeacher)) {
    return user.name.includes('班主任') ? user.name : `${user.name}（班主任）`;
  }
  if (user.roles.includes(Role.psychologist)) {
    return user.name.includes('心理') ? user.name : `${user.name}（心理老师）`;
  }
  if (user.roles.includes(Role.schoolLeader)) {
    return user.name.includes('校') ? user.name : `${user.name}（校领导）`;
  }
  if (user.roles.includes(Role.committee)) {
    return user.name.includes('团') ? user.name : `${user.name}（团委）`;
  }
  if (user.roles.includes(Role.community)) {
    return user.name.includes('社区') ? user.name : `${user.name}（社区志愿者）`;
  }
  return user.name;
}

@Injectable()
export class PlansActivitiesService {
  private readonly directory: DirectoryRepository;
  private readonly notifications: NotificationService;
  private readonly passportStamp: PassportStampService;

  constructor(
    private readonly repo: PlansActivitiesRepository,
    private readonly audit: AuditService,
    private readonly deps: PlansActivitiesDeps = {},
  ) {
    this.directory = deps.directory ?? new DirectoryRepository(repo.pool);
    this.notifications = deps.notifications ?? new NotificationService(repo.pool);
    this.passportStamp = deps.passportStamp ?? new PassportStampService(repo.pool);
  }

  private ctxFor(user: DirectoryUserRow): TenantCtx {
    return { tenantId: user.tenant_id, userId: user.id, studentId: user.student_id };
  }

  private todayIsoDate(): string {
    return new Date().toISOString().slice(0, 10);
  }

  private todayMicroAction(): { id: string; title: string; minutes: number; edu: FiveEdu } {
    const idx = Math.floor(Date.now() / DAY) % fixtures.MICRO_ACTIONS.length;
    const seed = fixtures.MICRO_ACTIONS[idx];
    return { id: `ma${idx}`, title: seed.title, minutes: 3, edu: seed.edu };
  }

  private projectPlan(row: PlanWithUserState): LearningPlan {
    return {
      id: row.id,
      title: row.title,
      intro: row.intro,
      days: row.steps.length,
      minutes_per_day: row.minutes_per_day,
      channel: row.channel,
      steps: row.steps.map((s) => ({
        day: s.day,
        title: s.title,
        action: s.action,
        ...(s.content_id ? { content_id: s.content_id } : {}),
      })),
      joined: row.joined,
      done_days: [...row.done_days],
      joined_count: row.base_joined_count + row.enrollment_count,
    };
  }

  private canViewOrganizerFields(activity: ActivityRow, user: DirectoryUserRow): boolean {
    if (!activity.owner_roles.some((r) => user.roles.includes(r))) return false;
    if (activity.school_id && user.school_id !== activity.school_id) return false;
    if (
      activity.class_id &&
      user.roles.includes(Role.headTeacher) &&
      !user.roles.includes(Role.psychologist) &&
      !user.roles.includes(Role.schoolLeader) &&
      user.class_id !== activity.class_id
    ) {
      return false;
    }
    return true;
  }

  private projectActivityCard(
    row: ActivityRow,
    user?: DirectoryUserRow,
    mySignup?: DecryptedActivitySignup,
  ): ActivityCard {
    const myStatus: MyActivityStatus | undefined = user?.student_id
      ? (mySignup?.status ?? 'none')
      : undefined;
    return {
      id: row.id,
      edu: row.edu,
      title: row.title,
      organizer: row.organizer,
      organizer_type: row.organizer_type,
      start_at: row.start_at,
      end_at: row.end_at,
      place: row.place,
      capacity: row.capacity,
      signed_count: Math.min(row.capacity, row.base_signed + row.signup_count),
      status: computeActivityStatus(row),
      audience: row.audience,
      ...(myStatus !== undefined ? { my_status: myStatus } : {}),
    };
  }

  private projectActivityDetail(
    row: ActivityRow,
    user: DirectoryUserRow,
    mySignup?: DecryptedActivitySignup,
  ): ActivityDetail {
    const showCode = this.canViewOrganizerFields(row, user);
    return {
      ...this.projectActivityCard(row, user, mySignup),
      intro: row.intro,
      schedule: [...row.schedule],
      bring: [...row.bring],
      safety: row.safety,
      ...(showCode ? { check_in_code: row.check_in_code } : {}),
      ...(user.student_id && mySignup?.reflection !== undefined ? { my_reflection: mySignup.reflection } : {}),
    };
  }

  private async resolveActorSchoolId(ctx: TenantCtx, user: DirectoryUserRow): Promise<string | null> {
    if (user.school_id) return user.school_id;
    if (user.student_id) {
      const stu = await this.directory.findStudent(ctx, user.student_id);
      if (stu?.school_id) return stu.school_id;
    }
    if (user.class_id) {
      return this.directory.resolveClassSchoolId(ctx, user.class_id);
    }
    return null;
  }

  private async recordAuditAllow(
    user: DirectoryUserRow,
    routeName: RouteName,
    purpose: string | undefined,
    resourceId: string | null,
    requestId?: string,
    meta?: Record<string, unknown>,
  ): Promise<void> {
    const route = Routes[routeName];
    await this.audit.recordPersistent(
      {
        actorId: user.id,
        actorRole: user.roles[0],
        purpose: route.purpose ?? purpose ?? null,
        action: `${route.method} ${route.path}`,
        resourceType: route.path.split('/')[1] || 'plans_activities',
        resourceId,
        result: 'allow',
        requestId,
        ...(meta ? { meta } : {}),
      },
      { tenantId: user.tenant_id, account: user.account },
    );
  }

  private async recordAuditDeny(
    user: DirectoryUserRow,
    routeName: RouteName,
    purpose: string | undefined,
    resourceId: string | null,
    requestId?: string,
    meta?: Record<string, unknown>,
  ): Promise<void> {
    const route = Routes[routeName];
    await this.audit.recordPersistent(
      {
        actorId: user.id,
        actorRole: user.roles[0],
        purpose: purpose ?? null,
        action: `${route.method} ${route.path}`,
        resourceType: route.path.split('/')[1] || 'plans_activities',
        resourceId,
        result: 'deny',
        requestId,
        ...(meta ? { meta } : {}),
      },
      { tenantId: user.tenant_id, account: user.account },
    );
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
    const u = await this.directory.findUserByAccount({ tenantId }, account);
    if (!u) throw new Problem(401, 'UNAUTHENTICATED', '未登录或登录已过期');

    if (route.roles !== 'public' && route.roles.length > 0 && !route.roles.some((r) => u.roles.includes(r))) {
      await this.recordAuditDeny(u, routeName, purpose, resourceId ?? null, requestId, { reason: 'role_forbidden' });
      throw new Problem(403, 'FORBIDDEN', '当前角色无权访问');
    }

    if (route.purpose && (purpose !== route.purpose || !u.purposes.includes(route.purpose))) {
      await this.recordAuditDeny(u, routeName, purpose, resourceId ?? null, requestId, { reason: 'purpose_denied' });
      throw new Problem(
        403,
        'PURPOSE_DENIED',
        '目的码不允许',
        `该接口要求 ${route.purpose}，当前为 ${purpose ?? '未携带'}`,
      );
    }
    return u;
  }

  private async assertSchoolReadableActivity(
    ctx: TenantCtx,
    user: DirectoryUserRow,
    activity: ActivityRow,
    routeName: RouteName,
    purpose: string | undefined,
    requestId?: string,
  ): Promise<void> {
    if (!activity.school_id) return;
    const actorSchoolId = await this.resolveActorSchoolId(ctx, user);
    if (!actorSchoolId || actorSchoolId !== activity.school_id) {
      await this.recordAuditDeny(user, routeName, purpose, activity.id, requestId, {
        reason: 'cross_school_activity_denied',
      });
      throw new Problem(403, 'FORBIDDEN', '无权访问其他学校的校内活动');
    }
  }

  private async notifyStudentAndUsers(
    ctx: TenantCtx,
    studentId: string,
    title: string,
    body: string,
    link?: { page: string; id?: string },
  ): Promise<void> {
    const linkedUsers = await this.directory.findUsersByStudentId(ctx, studentId);
    const targets = [studentId, ...linkedUsers.map((u) => u.id)];
    await this.notifications.notify(ctx, targets, 'activity', title, body, link);
  }

  // ─────────────────────── 跨模块权威查询接口（供 homeGet / searchAll / AI 使用） ───────────────────────

  /** 供 IdentityDailyService.homeGet 直读真实 PG 的微行动、正在进行的计划与近场五育活动 */
  async getHomeSnapshot(
    ctx: TenantCtx,
    user: DirectoryUserRow,
  ): Promise<{
    micro_action: HomeFeed['micro_action'];
    plan: HomeFeed['plan'];
    activities: ActivityCard[];
  }> {
    const today = this.todayIsoDate();
    const action = this.todayMicroAction();
    const actorSchoolId = await this.resolveActorSchoolId(ctx, user);

    const [microDone, plans, allActivities] = await Promise.all([
      this.repo.isMicroActionDone(ctx, user.id, today),
      this.repo.listPlansWithUserState(ctx, user.id, today),
      this.repo.listActivities(ctx, { schoolId: actorSchoolId }),
    ]);

    const activeEnrolledPlans = plans
      .filter((p) => p.joined && p.done_days.length < p.steps.length)
      .sort((a, b) => String(b.updated_at ?? '').localeCompare(String(a.updated_at ?? '')) || a.sort_order - b.sort_order);

    let homePlan: HomeFeed['plan'] = null;
    if (activeEnrolledPlans[0]) {
      const target = activeEnrolledPlans[0];
      const doneSet = new Set(target.done_days);
      const nextDay =
        target.steps.map((s) => s.day).find((d) => !doneSet.has(d)) ?? 1;
      const nextStep = target.steps[Math.min(target.steps.length, Math.max(1, nextDay)) - 1];
      homePlan = {
        id: target.id,
        title: target.title,
        day: nextDay,
        days: target.steps.length,
        next_title: nextStep?.title ?? target.title,
        done_today: target.done_today,
      };
    }

    const nonEnded = allActivities.filter((a) => computeActivityStatus(a) !== 'ended');
    const signupMap = user.student_id
      ? await this.repo.findStudentSignupMap(
          ctx,
          user.student_id,
          nonEnded.map((a) => a.id),
        )
      : new Map<string, DecryptedActivitySignup>();

    const topActivities = nonEnded
      .sort(
        (a, b) =>
          Number(signupMap.has(b.id)) - Number(signupMap.has(a.id)) ||
          a.start_at.localeCompare(b.start_at) ||
          a.id.localeCompare(b.id),
      )
      .slice(0, 3)
      .map((a) => this.projectActivityCard(a, user, signupMap.get(a.id)));

    return {
      micro_action: {
        id: action.id,
        title: action.title,
        minutes: action.minutes,
        edu: action.edu,
        done: microDone,
      },
      plan: homePlan,
      activities: topActivities,
    };
  }

  /** 供 ContentCareerService.searchAll 直读真实 PG 活动目录与本人报名态 */
  async searchActivitiesForActor(actor: DirectoryUserRow, queryText: string): Promise<ActivityCard[]> {
    const q = queryText.trim();
    if (!q) return [];
    const ctx = this.ctxFor(actor);
    const actorSchoolId = await this.resolveActorSchoolId(ctx, actor);
    const all = await this.repo.listActivities(ctx, { schoolId: actorSchoolId });
    const nonEnded = all.filter((a) => computeActivityStatus(a) !== 'ended');
    const ranked = rankItems(q, nonEnded, (a) => [
      a.title,
      [FIVE_EDU_NAME[a.edu], a.organizer],
      a.intro,
    ]).slice(0, 4);

    const signupMap = actor.student_id
      ? await this.repo.findStudentSignupMap(
          ctx,
          actor.student_id,
          ranked.map((a) => a.id),
        )
      : new Map<string, DecryptedActivitySignup>();

    return ranked.map((a) => this.projectActivityCard(a, actor, signupMap.get(a.id)));
  }

  /**
   * 供 AI PublishedKnowledgeRetriever 只读检索公开五育活动目录（ARCH-04 物理隔离）：
   * 仅返回公开目录元数据（id, title, edu, organizer, intro），绝不触碰 activity_signups 与反思密文！
   */
  async listActivitiesForKnowledge(ctx: TenantCtx): Promise<PublishedActivityCatalogItem[]> {
    let schoolId: string | null = null;
    if (ctx.userId) {
      const user = await this.directory.findUserById(ctx, ctx.userId);
      if (user) {
        schoolId = await this.resolveActorSchoolId(ctx, user);
      }
    }
    const rows = await this.repo.listActivities(ctx, { schoolId });
    return rows
      .filter((a) => !a.cancelled)
      .map((a) => ({
        id: a.id,
        title: a.title,
        edu: a.edu,
        organizer: a.organizer,
        intro: a.intro,
      }));
  }

  // ─────────────────────── 14 个核心路由分发（#68–#81） ───────────────────────

  async handle(
    name: RouteName,
    req: PlansActivitiesRequest,
    account?: string,
    tenantId: string = fixtures.TENANT_ID,
  ): Promise<PlansActivitiesResponse> {
    try {
      // #68 GET /plans
      if (name === 'planList') {
        const u = await this.requireUser(name, account, req.purpose, undefined, req.requestId, tenantId);
        const ctx = this.ctxFor(u);
        const rows = await this.repo.listPlansWithUserState(ctx, u.id, this.todayIsoDate());
        return { status: 200, body: rows.map((r) => this.projectPlan(r)) };
      }

      // #69 POST /plans/:id/join
      if (name === 'planJoin') {
        const u = await this.requireUser(name, account, req.purpose, req.params.id, req.requestId, tenantId);
        const ctx = this.ctxFor(u);
        const state = await this.repo.joinPlan(ctx, req.params.id, u.id, u.student_id, this.todayIsoDate());
        if (!state) throw new Problem(404, 'NOT_FOUND', '学习计划不存在');
        await this.recordAuditAllow(u, name, req.purpose, state.id, req.requestId);
        return { status: 200, body: this.projectPlan(state) };
      }

      // #70 DELETE /plans/:id/join
      if (name === 'planQuit') {
        const u = await this.requireUser(name, account, req.purpose, req.params.id, req.requestId, tenantId);
        const ctx = this.ctxFor(u);
        const state = await this.repo.quitPlan(ctx, req.params.id, u.id, this.todayIsoDate());
        if (!state) throw new Problem(404, 'NOT_FOUND', '学习计划不存在');
        await this.recordAuditAllow(u, name, req.purpose, state.id, req.requestId);
        return { status: 200, body: this.projectPlan(state) };
      }

      // #71 POST /plans/:id/steps/:day/done
      if (name === 'planStepDone') {
        const u = await this.requireUser(name, account, req.purpose, req.params.id, req.requestId, tenantId);
        const ctx = this.ctxFor(u);
        const rawDay = Number(req.params.day);
        if (!Number.isInteger(rawDay)) {
          throw new Problem(422, 'VALIDATION_FAILED', '没有这一天');
        }
        const res = await this.repo.completePlanStep(ctx, req.params.id, u.id, rawDay, this.todayIsoDate());
        if (res.outcome === 'not_found') {
          throw new Problem(404, 'NOT_FOUND', '学习计划不存在');
        }
        if (res.outcome === 'not_joined') {
          throw new Problem(409, 'CONFLICT', '还没有加入这个计划');
        }
        if (res.outcome === 'invalid_day') {
          throw new Problem(422, 'VALIDATION_FAILED', '没有这一天');
        }

        if (res.step.content_id && this.deps.markContentCompleted) {
          await this.deps.markContentCompleted(ctx, u.id, res.step.content_id);
        }

        if (u.student_id && res.state.done_days.length === res.state.steps.length) {
          const edu: FiveEdu = res.state.channel === 'five_edu' ? 'physical' : 'intellectual';
          await this.passportStamp.stamp(ctx, u.student_id, {
            edu,
            title: `完成了“${res.state.title}”`,
            source: 'action',
            sourceRefId: `plan:${res.state.id}`,
          });
        }

        await this.recordAuditAllow(u, name, req.purpose, res.state.id, req.requestId, {
          step_day: rawDay,
        });
        return { status: 200, body: this.projectPlan(res.state) };
      }

      // #72 POST /micro-actions/:id/done
      if (name === 'microActionDone') {
        const u = await this.requireUser(name, account, req.purpose, req.params.id, req.requestId, tenantId);
        const sid = u.student_id;
        if (!sid) throw new Problem(403, 'FORBIDDEN', '仅学生可打卡今日小行动');
        const ctx = this.ctxFor(u);
        const action = this.todayMicroAction();
        if (req.params.id !== action.id) {
          throw new Problem(409, 'CONFLICT', '这个小行动已经过期了', '今天有新的小行动');
        }
        const today = this.todayIsoDate();
        await this.repo.completeMicroAction(ctx, {
          userId: u.id,
          studentId: sid,
          actionDate: today,
          actionId: action.id,
          edu: action.edu,
          title: action.title,
        });
        await this.passportStamp.stamp(ctx, sid, {
          edu: action.edu,
          title: action.title,
          source: 'action',
          sourceRefId: `action:${action.id}:${today}`,
          date: today,
        });
        await this.recordAuditAllow(u, name, req.purpose, action.id, req.requestId);
        return { status: 200, body: { done: true } };
      }

      // #73 GET /activities
      if (name === 'activityList') {
        const u = await this.requireUser(name, account, req.purpose, undefined, req.requestId, tenantId);
        const ctx = this.ctxFor(u);
        const eduFilterRaw = req.query.edu ? String(req.query.edu).trim() : undefined;
        if (eduFilterRaw && !(FIVE_EDU as readonly string[]).includes(eduFilterRaw)) {
          throw new Problem(422, 'VALIDATION_FAILED', '无效的五育筛选类别');
        }
        const mineFilter =
          req.query.mine !== undefined &&
          req.query.mine !== false &&
          req.query.mine !== '' &&
          req.query.mine !== 'false' &&
          req.query.mine !== '0';

        const actorSchoolId = await this.resolveActorSchoolId(ctx, u);
        const all = await this.repo.listActivities(ctx, {
          edu: eduFilterRaw as FiveEdu | undefined,
          schoolId: actorSchoolId,
        });

        const signupMap = u.student_id
          ? await this.repo.findStudentSignupMap(
              ctx,
              u.student_id,
              all.map((a) => a.id),
            )
          : new Map<string, DecryptedActivitySignup>();

        const filtered = all
          .filter((a) => {
            if (!mineFilter) return true;
            if (u.student_id) return signupMap.has(a.id);
            return this.canViewOrganizerFields(a, u);
          })
          .sort(
            (a, b) =>
              Number(computeActivityStatus(a) === 'ended') - Number(computeActivityStatus(b) === 'ended') ||
              a.start_at.localeCompare(b.start_at) ||
              a.id.localeCompare(b.id),
          );

        return {
          status: 200,
          body: filtered.map((a) => this.projectActivityCard(a, u, signupMap.get(a.id))),
        };
      }

      // #74 GET /activities/:id
      if (name === 'activityGet') {
        const u = await this.requireUser(name, account, req.purpose, req.params.id, req.requestId, tenantId);
        const ctx = this.ctxFor(u);
        const act = await this.repo.findActivity(ctx, req.params.id);
        if (!act) throw new Problem(404, 'NOT_FOUND', '活动不存在');
        await this.assertSchoolReadableActivity(ctx, u, act, name, req.purpose, req.requestId);
        const signupMap = u.student_id
          ? await this.repo.findStudentSignupMap(ctx, u.student_id, [act.id])
          : new Map<string, DecryptedActivitySignup>();
        return {
          status: 200,
          body: this.projectActivityDetail(act, u, signupMap.get(act.id)),
        };
      }

      // #75 POST /activities/:id/signup
      if (name === 'activitySignup') {
        const u = await this.requireUser(name, account, req.purpose, req.params.id, req.requestId, tenantId);
        const sid = u.student_id;
        if (!sid) throw new Problem(403, 'FORBIDDEN', '仅学生本人可报名活动');
        const ctx = this.ctxFor(u);
        const preCheck = await this.repo.findActivity(ctx, req.params.id);
        if (!preCheck) throw new Problem(404, 'NOT_FOUND', '活动不存在');
        await this.assertSchoolReadableActivity(ctx, u, preCheck, name, req.purpose, req.requestId);

        const res = await this.repo.signupActivity(ctx, req.params.id, sid);
        if (res.outcome === 'not_found') throw new Problem(404, 'NOT_FOUND', '活动不存在');
        if (res.outcome === 'cancelled') throw new Problem(409, 'CONFLICT', '这场活动已经取消了');
        if (res.outcome === 'ended') throw new Problem(409, 'CONFLICT', '这场活动已经结束了');
        if (res.outcome === 'full') {
          throw new Problem(409, 'CONFLICT', '名额满了', '可以看看别的活动，或者过几天再来看有没有人取消');
        }

        if (res.outcome === 'created') {
          await this.notifyStudentAndUsers(
            ctx,
            sid,
            `报名成功：${res.activity.title}`,
            `${res.activity.place}。去之前看一眼要带什么。`,
            { page: 'activity', id: res.activity.id },
          );
          if (res.activity.organizer_type !== 'school' && this.deps.guardianUserIdsFor) {
            const guardianIds = await this.deps.guardianUserIdsFor(ctx, sid);
            if (guardianIds.length > 0) {
              await this.notifications.notify(
                ctx,
                guardianIds,
                'activity',
                `孩子报名了“${res.activity.title}”`,
                `由${res.activity.organizer}组织，${res.activity.safety}`,
                { page: 'summary' },
              );
            }
          }
        }

        await this.recordAuditAllow(u, name, req.purpose, res.activity.id, req.requestId, {
          idempotent_replay: res.outcome === 'already_signed',
        });
        return {
          status: 200,
          body: this.projectActivityDetail(res.activity, u, res.signup),
        };
      }

      // #76 DELETE /activities/:id/signup
      if (name === 'activityCancel') {
        const u = await this.requireUser(name, account, req.purpose, req.params.id, req.requestId, tenantId);
        const sid = u.student_id;
        if (!sid) throw new Problem(403, 'FORBIDDEN', '仅学生本人可取消报名');
        const ctx = this.ctxFor(u);
        const preCheck = await this.repo.findActivity(ctx, req.params.id);
        if (!preCheck) throw new Problem(404, 'NOT_FOUND', '活动不存在');
        await this.assertSchoolReadableActivity(ctx, u, preCheck, name, req.purpose, req.requestId);

        const res = await this.repo.cancelActivitySignup(ctx, req.params.id, sid);
        if (res.outcome === 'not_found') throw new Problem(404, 'NOT_FOUND', '活动不存在');
        if (res.outcome === 'already_checked_in') {
          throw new Problem(409, 'CONFLICT', '已经签到的活动不能取消报名');
        }

        await this.recordAuditAllow(u, name, req.purpose, res.activity.id, req.requestId);
        return {
          status: 200,
          body: this.projectActivityDetail(res.activity, u, undefined),
        };
      }

      // #77 POST /activities/:id/check-in
      if (name === 'activityCheckIn') {
        const u = await this.requireUser(name, account, req.purpose, req.params.id, req.requestId, tenantId);
        const sid = u.student_id;
        if (!sid) throw new Problem(403, 'FORBIDDEN', '仅学生本人可签到');
        const b = parseZod(ActivityCheckInReq, req.body);
        const ctx = this.ctxFor(u);
        const preCheck = await this.repo.findActivity(ctx, req.params.id);
        if (!preCheck) throw new Problem(404, 'NOT_FOUND', '活动不存在');
        await this.assertSchoolReadableActivity(ctx, u, preCheck, name, req.purpose, req.requestId);

        const res = await this.repo.checkInActivity(ctx, req.params.id, sid, b.code);
        if (res.outcome === 'not_found') throw new Problem(404, 'NOT_FOUND', '活动不存在');
        if (res.outcome === 'not_signed') throw new Problem(409, 'CONFLICT', '还没有报名这场活动');
        if (res.outcome === 'wrong_code') {
          throw new Problem(422, 'VALIDATION_FAILED', '签到码不对', '签到码由现场的老师念出来');
        }

        await this.recordAuditAllow(u, name, req.purpose, res.activity.id, req.requestId);
        return {
          status: 200,
          body: this.projectActivityDetail(res.activity, u, res.signup),
        };
      }

      // #78 POST /activities/:id/reflection
      if (name === 'activityReflect') {
        const u = await this.requireUser(name, account, req.purpose, req.params.id, req.requestId, tenantId);
        const sid = u.student_id;
        if (!sid) throw new Problem(403, 'FORBIDDEN', '仅学生本人可提交活动反思');
        const b = parseZod(ActivityReflectReq, req.body);
        const ctx = this.ctxFor(u);
        const preCheck = await this.repo.findActivity(ctx, req.params.id);
        if (!preCheck) throw new Problem(404, 'NOT_FOUND', '活动不存在');
        await this.assertSchoolReadableActivity(ctx, u, preCheck, name, req.purpose, req.requestId);

        const res = await this.repo.reflectActivity(ctx, req.params.id, sid, b.text);
        if (res.outcome === 'not_found') throw new Problem(404, 'NOT_FOUND', '活动不存在');
        if (res.outcome === 'not_checked_in') {
          throw new Problem(409, 'CONFLICT', '签到之后才能写反思');
        }

        await this.passportStamp.stamp(ctx, sid, {
          edu: res.activity.edu,
          title: res.activity.title,
          reflection: b.text,
          source: 'activity',
          sourceRefId: `activity:${res.activity.id}`,
        });

        // 审计严禁记录学生明文反思内容（仅记长度与活动 ID）
        await this.recordAuditAllow(u, name, req.purpose, res.activity.id, req.requestId, {
          reflection_length: b.text.length,
        });
        return {
          status: 200,
          body: this.projectActivityDetail(res.activity, u, res.signup),
        };
      }

      // #79 POST /activities
      if (name === 'activityCreate') {
        const u = await this.requireUser(name, account, req.purpose, undefined, req.requestId, tenantId);
        const rawInput = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
        const b = parseZod(ActivityCreateReq, req.body);
        const startMs = Date.parse(b.start_at);
        const endMs = Date.parse(b.end_at);
        if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
          throw new Problem(422, 'VALIDATION_FAILED', '活动开始与结束时间不合法');
        }

        const isCommittee = u.roles.includes(Role.committee);
        const isCommunity = u.roles.includes(Role.community);
        const isSchoolTeacher = u.roles.includes(Role.headTeacher) || u.roles.includes(Role.psychologist);
        let effectiveOrganizerType: OrganizerType = b.organizer_type ?? 'school';
        if (rawInput.organizer_type === undefined) {
          if (isCommittee) effectiveOrganizerType = 'committee';
          else if (isCommunity) effectiveOrganizerType = 'community';
          else effectiveOrganizerType = 'school';
        }

        // 校内教师仅允许创建本校活动，非校内角色严禁伪造学校或其他组织类型活动
        const allowedForRole =
          (effectiveOrganizerType === 'school' && isSchoolTeacher) ||
          (effectiveOrganizerType === 'committee' && isCommittee) ||
          (effectiveOrganizerType === 'community' && isCommunity);
        if (!allowedForRole) {
          await this.recordAuditDeny(u, name, req.purpose, null, req.requestId, {
            reason: 'invalid_organizer_type_for_role',
          });
          throw new Problem(
            403,
            'FORBIDDEN',
            effectiveOrganizerType === 'school' ? '非校内教师不能发布学校活动' : '当前角色无权发布该组织类型的活动',
          );
        }

        const ctx = this.ctxFor(u);
        const actorSchoolId = await this.resolveActorSchoolId(ctx, u);
        let schoolId: string | null = null;
        if (effectiveOrganizerType === 'school') {
          if (!actorSchoolId) {
            await this.recordAuditDeny(u, name, req.purpose, null, req.requestId, {
              reason: 'missing_actor_school_id',
            });
            throw new Problem(403, 'FORBIDDEN', '当前账号未绑定所属学校，无法发布校内活动');
          }
          schoolId = actorSchoolId;
        }
        const ownerRoles: Role[] =
          effectiveOrganizerType === 'school'
            ? [Role.headTeacher, Role.psychologist]
            : effectiveOrganizerType === 'committee'
              ? [Role.committee]
              : [Role.committee, Role.community];
        const organizer = isCommittee
          ? '共青团演示市委 · 学少部'
          : isCommunity
            ? '演示社区青少年之家'
            : `${u.school_name ?? '学校'} · ${u.name}`;
        const code = String(randomInt(1000, 10000));

        const created = await this.repo.createActivity(ctx, {
          school_id: schoolId,
          class_id: null,
          creator_id: u.id,
          edu: b.edu,
          title: b.title,
          organizer,
          organizer_type: effectiveOrganizerType,
          owner_roles: ownerRoles,
          place: b.place,
          start_at: new Date(startMs).toISOString(),
          end_at: new Date(endMs).toISOString(),
          capacity: b.capacity,
          audience: b.audience ?? '初中',
          intro: b.intro,
          schedule: b.schedule ?? [],
          bring: b.bring ?? [],
          safety: b.safety ?? '全程有老师或志愿者陪同。',
          check_in_code: code,
        });

        const targetStudents = await this.directory.listStudents(ctx, schoolId ? { schoolId } : {});
        await this.notifications.notify(
          ctx,
          targetStudents.map((s) => s.id),
          'activity',
          `新活动：${created.title}`,
          `${created.place}，名额 ${created.capacity} 人。`,
          { page: 'activity', id: created.id },
        );

        await this.recordAuditAllow(u, name, req.purpose, created.id, req.requestId);
        return {
          status: 201,
          body: this.projectActivityDetail(created, u, undefined),
        };
      }

      // #80 GET /activities/:id/roster
      if (name === 'activityRoster') {
        const u = await this.requireUser(name, account, req.purpose, req.params.id, req.requestId, tenantId);
        const ctx = this.ctxFor(u);
        const act = await this.repo.findActivity(ctx, req.params.id);
        if (!act) throw new Problem(404, 'NOT_FOUND', '活动不存在');

        if (!act.owner_roles.some((r) => u.roles.includes(r))) {
          await this.recordAuditDeny(u, name, req.purpose, act.id, req.requestId, { reason: 'not_activity_owner' });
          throw new Problem(403, 'FORBIDDEN', '只能查看自己组织的活动的名单');
        }

        const actorSchoolId = await this.resolveActorSchoolId(ctx, u);
        if (act.school_id && actorSchoolId !== act.school_id) {
          await this.recordAuditDeny(u, name, req.purpose, act.id, req.requestId, { reason: 'cross_school_roster' });
          throw new Problem(403, 'FORBIDDEN', '只能查看本校活动的名单');
        }

        const isOnlyHeadTeacher =
          u.roles.includes(Role.headTeacher) &&
          !u.roles.includes(Role.psychologist) &&
          !u.roles.includes(Role.schoolLeader) &&
          !u.roles.includes(Role.committee) &&
          !u.roles.includes(Role.community);

        if (isOnlyHeadTeacher && (!u.class_id || (act.class_id && act.class_id !== u.class_id))) {
          await this.recordAuditDeny(u, name, req.purpose, act.id, req.requestId, { reason: 'cross_class_roster' });
          throw new Problem(403, 'FORBIDDEN', '班主任只能查看本班学生参与的活动名单');
        }

        const signups = await this.repo.listActivitySignups(ctx, act.id);
        const studentCache = new Map<string, DirectoryStudentRow>();
        for (const s of signups) {
          const stu = await this.directory.findStudent(ctx, s.student_id);
          if (stu) studentCache.set(s.student_id, stu);
        }

        if (isOnlyHeadTeacher) {
          const myClassSignups = signups.filter((s) => studentCache.get(s.student_id)?.class_id === u.class_id);
          if (myClassSignups.length === 0 && act.creator_id !== u.id && act.class_id !== u.class_id) {
            await this.recordAuditDeny(u, name, req.purpose, act.id, req.requestId, { reason: 'cross_class_roster' });
            throw new Problem(403, 'FORBIDDEN', '班主任只能查看本班学生参与的活动名单');
          }
          const roster: ActivityRoster = {
            activity: this.projectActivityDetail(act, u),
            items: myClassSignups.map((s) => {
              const stu = studentCache.get(s.student_id)!;
              return {
                student: { id: stu.id, name: stu.name, class_name: stu.class_name },
                status: s.status,
                ...(s.reflection !== undefined ? { reflection: s.reflection } : {}),
                witnessed: s.witnessed,
              };
            }),
          };
          await this.recordAuditAllow(u, name, req.purpose, act.id, req.requestId);
          return { status: 200, body: roster };
        }

        const items: ActivityRoster['items'] = [];
        for (const s of signups) {
          const stu = studentCache.get(s.student_id);
          if (act.school_id && stu && stu.school_id !== act.school_id) continue;
          items.push({
            student: stu
              ? { id: stu.id, name: stu.name, class_name: stu.class_name }
              : { id: s.student_id, name: s.student_id, class_name: '' },
            status: s.status,
            ...(s.reflection !== undefined ? { reflection: s.reflection } : {}),
            witnessed: s.witnessed,
          });
        }

        await this.recordAuditAllow(u, name, req.purpose, act.id, req.requestId);
        return {
          status: 200,
          body: {
            activity: this.projectActivityDetail(act, u),
            items,
          } satisfies ActivityRoster,
        };
      }

      // #81 POST /activities/:id/witness
      if (name === 'activityWitness') {
        const u = await this.requireUser(name, account, req.purpose, req.params.id, req.requestId, tenantId);
        const b = parseZod(ActivityWitnessReq, req.body);
        const ctx = this.ctxFor(u);
        const act = await this.repo.findActivity(ctx, req.params.id);
        if (!act) throw new Problem(404, 'NOT_FOUND', '活动不存在');

        if (!act.owner_roles.some((r) => u.roles.includes(r))) {
          await this.recordAuditDeny(u, name, req.purpose, act.id, req.requestId, { reason: 'not_activity_owner' });
          throw new Problem(403, 'FORBIDDEN', '只能为自己组织的活动做见证');
        }

        const actorSchoolId = await this.resolveActorSchoolId(ctx, u);
        if (act.school_id && actorSchoolId !== act.school_id) {
          await this.recordAuditDeny(u, name, req.purpose, act.id, req.requestId, { reason: 'cross_school_witness' });
          throw new Problem(403, 'FORBIDDEN', '只能为本校组织的活动做见证');
        }

        const isCivicOrganizer = u.roles.includes(Role.committee) || u.roles.includes(Role.community);
        if (!isCivicOrganizer) {
          try {
            await this.directory.assertStudentInScope(ctx, u, b.student_id);
          } catch (err) {
            if (err instanceof Problem && err.getStatus() === 403) {
              await this.recordAuditDeny(u, name, req.purpose, act.id, req.requestId, {
                reason: 'student_out_of_scope',
                target_student_id: b.student_id,
              });
            }
            throw err;
          }
        } else {
          const targetStu = await this.directory.findStudent(ctx, b.student_id);
          if (!targetStu) throw new Problem(404, 'NOT_FOUND', '学生不存在');
        }

        const witnessLabel = formatWitnessLabel(u);
        const res = await this.repo.witnessActivitySignup(ctx, {
          activityId: act.id,
          studentId: b.student_id,
          witnessUserId: u.id,
          witnessRole: u.roles[0],
          witnessLabel,
        });

        if (res.outcome === 'not_found') throw new Problem(404, 'NOT_FOUND', '活动不存在');
        if (res.outcome === 'not_checked_in') {
          throw new Problem(409, 'CONFLICT', '这位同学还没有签到');
        }

        await this.passportStamp.witnessActivity(ctx, b.student_id, {
          activityId: act.id,
          edu: act.edu,
          title: act.title,
          witnessName: witnessLabel,
          reflection: res.signup.reflection,
        });

        if (res.newlyWitnessed) {
          await this.notifyStudentAndUsers(
            ctx,
            b.student_id,
            `${u.name}为你的参与做了见证`,
            `“${act.title}”已经记进你的成长护照。`,
            { page: 'me' },
          );
        }

        await this.recordAuditAllow(u, name, req.purpose, act.id, req.requestId, {
          student_id: b.student_id,
          idempotent_replay: !res.newlyWitnessed,
        });
        return { status: 200, body: { ok: true } };
      }

      throw new Problem(404, 'NOT_FOUND', '接口不存在');
    } catch (err) {
      return handleServiceError(err, req.requestId);
    }
  }
}
