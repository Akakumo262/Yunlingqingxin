import { Injectable } from '@nestjs/common';
import { fixtures } from '@yunling/contracts/dist/mock';
import {
  CASE_TRANSITIONS,
  CaseCreateReq,
  CaseUpdateReq,
  InterventionCreateReq,
  Purpose,
  ReferralCreateReq,
  ReferralFeedbackReq,
  Role,
  Routes,
  type CaseStatus,
  type FollowUp,
  type Page,
  type RouteName,
  type StudentBrief,
  type SupportLevel,
} from '@yunling/contracts';
import { z } from 'zod';
import { AuditService } from '../../common/audit';
import { DirectoryRepository, type DirectoryUserRow } from '../../common/directory';
import { NotificationService } from '../../common/notifications';
import { handleServiceError, parseZod, Problem } from '../../common/problem';
import {
  projectCaseDetail,
  projectCaseSummary,
  projectReferralItem,
  type DecodedCaseRecord,
  type DecodedReferralRecord,
  type DecodedTimelineEntry,
} from './cases-referrals.projector';
import {
  CasesReferralsRepository,
  type CaseInterventionRow,
  type CaseReferralRow,
  type CaseRow,
  type TenantCtx,
} from './cases-referrals.repository';

export type CasesReferralsRequest = {
  purpose?: string;
  params: Record<string, string>;
  query: Record<string, unknown>;
  body?: unknown;
  headers?: Record<string, string | string[] | undefined>;
  requestId?: string;
};

export type CasesReferralsResponse = { status: number; body: unknown };

const CaseUpdateWithVersionReq = CaseUpdateReq.extend({
  version: z.number().int().min(1).optional(),
});

const ReferralActionWithVersionReq = z
  .object({
    version: z.number().int().min(1).optional(),
  })
  .passthrough();

const ReferralFeedbackWithVersionReq = ReferralFeedbackReq.extend({
  version: z.number().int().min(1).optional(),
});

const STATUS_TITLE: Record<CaseStatus, string> = {
  pending_confirm: '待确认',
  following: '进入跟进中',
  referred: '已转介',
  closed: '结案',
  dismissed: '关闭（误报）',
};

const INTERVENTION_TITLE = {
  talk: '谈话',
  counseling: '面谈辅导',
  family: '家庭沟通',
  other: '其他支持',
} as const;

export interface CasesReferralsDeps {
  directory?: DirectoryRepository;
  notifications?: NotificationService;
  findAlert?: (ctx: TenantCtx, alertId: string) => Promise<{ id: string; student_id: string; status: string } | null>;
  markAlertConverted?: (ctx: TenantCtx, alertId: string, studentId: string, caseId: string) => Promise<unknown>;
  guardianUserIdsFor?: (ctx: TenantCtx, studentId: string) => Promise<string[]>;
  recordSensitiveAccess?: (
    account: string,
    studentId: string,
    options: { tenantId: string; purpose?: string; requestId?: string },
  ) => Promise<void>;
  resolveApprovedInstitution?: (ctx: TenantCtx, institutionId: string) => Promise<{ id: string; name: string } | null>;
  hasBreakGlass?: (ctx: TenantCtx, caseId: string, userId: string) => Promise<boolean>;
}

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
  if (!trimmed) return undefined;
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

@Injectable()
export class CasesReferralsService {
  private readonly directory: DirectoryRepository;
  private readonly notifications: NotificationService;

  constructor(
    private readonly repo: CasesReferralsRepository,
    private readonly audit = new AuditService(null, repo.crypto),
    private readonly deps: CasesReferralsDeps = {},
  ) {
    this.directory = deps.directory ?? new DirectoryRepository(null, repo.crypto);
    this.notifications = deps.notifications ?? new NotificationService(null);
  }

  private ctx(u: DirectoryUserRow): TenantCtx {
    return { tenantId: u.tenant_id, userId: u.id, studentId: u.student_id };
  }

  private async brief(ctx: TenantCtx, studentId: string): Promise<StudentBrief> {
    const stu = await this.directory.findStudent(ctx, studentId);
    if (stu) return { id: stu.id, name: stu.name, class_name: stu.class_name };
    const idx = Number(studentId.replace(/^s/, '')) - 1;
    return {
      id: studentId,
      name: fixtures.STUDENT_NAMES[idx] ?? studentId,
      class_name: fixtures.CLASS_NAME,
    };
  }

  private resolveActorInstitution(u: DirectoryUserRow): { id?: string; name?: string } {
    const matched = u.institution_name
      ? fixtures.INSTITUTIONS.find((i) => i.name === u.institution_name)
      : undefined;
    return { id: matched?.id, name: u.institution_name };
  }

  private belongsToInstitution(row: CaseReferralRow, u: DirectoryUserRow): boolean {
    const inst = this.resolveActorInstitution(u);
    if (inst.id && row.institution_id === inst.id) return true;
    if (inst.name && row.institution_name === inst.name) return true;
    return false;
  }

  private async resolveInstitution(ctx: TenantCtx, institutionId: string): Promise<{ id: string; name: string } | null> {
    if (this.deps.resolveApprovedInstitution) {
      return this.deps.resolveApprovedInstitution(ctx, institutionId);
    }
    const found = fixtures.INSTITUTIONS.find((i) => i.id === institutionId && i.status === 'approved');
    return found ? { id: found.id, name: found.name } : null;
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
    const resourceType = route.path.split('/')[1] || 'cases';
    const u = await this.directory.findUserByAccount({ tenantId }, account);
    if (!u) throw new Problem(401, 'UNAUTHENTICATED', '未登录或登录已过期');

    const hasRole = route.roles === 'public' || !route.roles.length || route.roles.some((r) => u.roles.includes(r));
    const hasLeaderBreakGlass =
      !hasRole &&
      routeName === 'caseGet' &&
      Boolean(resourceId) &&
      u.roles.includes(Role.schoolLeader) &&
      Boolean(this.deps.hasBreakGlass && (await this.deps.hasBreakGlass(this.ctx(u), resourceId!, u.id)));
    if (!hasRole && !hasLeaderBreakGlass) {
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
        resourceType: route.path.split('/')[1] || 'cases',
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
        purpose: purpose ?? null,
        action,
        resourceType,
        resourceId: resourceId ?? null,
        result: 'deny',
        requestId,
      },
      { tenantId: u.tenant_id, account: u.account },
    );
  }

  private async assertCaseInScope(
    ctx: TenantCtx,
    u: DirectoryUserRow,
    caseRow: CaseRow,
    routeName: RouteName,
    purpose?: string,
    requestId?: string,
  ) {
    const route = Routes[routeName];
    const action = `${route.method} ${route.path}`;
    const resourceType = route.path.split('/')[1] || 'cases';
    try {
      await this.directory.assertStudentInScope(ctx, u, caseRow.student_id);
    } catch (err) {
      if (err instanceof Problem && err.getStatus() === 403) {
        await this.auditDeny(u, action, resourceType, purpose, caseRow.id, requestId);
      }
      throw err;
    }
    const isSchoolWide = u.roles.includes(Role.psychologist) || u.roles.includes(Role.schoolLeader);
    if (u.roles.includes(Role.headTeacher) && !isSchoolWide && u.class_id !== caseRow.class_id) {
      await this.auditDeny(u, action, resourceType, purpose, caseRow.id, requestId);
      throw new Problem(403, 'FORBIDDEN', '只能查看或操作本班个案');
    }
    if (isSchoolWide && u.school_id && caseRow.school_id !== u.school_id) {
      await this.auditDeny(u, action, resourceType, purpose, caseRow.id, requestId);
      throw new Problem(403, 'FORBIDDEN', '只能查看或操作本校个案');
    }
  }

  private async decodeCase(ctx: TenantCtx, row: CaseRow): Promise<DecodedCaseRecord> {
    const summary = this.repo.decryptCaseSummary(row);
    const closeSummary = this.repo.decryptCloseSummary(row);
    return {
      id: row.id,
      case_no: row.case_no,
      student: await this.brief(ctx, row.student_id),
      school_id: row.school_id,
      class_id: row.class_id,
      alert_id: row.alert_id,
      level: row.level,
      status: row.status,
      owner_id: row.owner_id,
      owner_name: row.owner_name,
      guardian_informed: row.guardian_informed,
      version: row.version,
      plan: summary.plan ?? null,
      close_summary: closeSummary,
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  }

  private decodeTimeline(rows: CaseInterventionRow[]): DecodedTimelineEntry[] {
    return rows.map((r) => ({
      id: r.id,
      type: r.entry_type,
      intervention_type: r.intervention_type,
      title: r.title,
      note: this.repo.decryptInterventionNote(r),
      actor_id: r.actor_id,
      actor_role: r.actor_role,
      actor_name: r.actor_name,
      at: r.created_at,
    }));
  }

  private async decodeReferral(ctx: TenantCtx, row: CaseReferralRow): Promise<DecodedReferralRecord> {
    return {
      id: row.id,
      case_id: row.case_id,
      case_no: row.case_no,
      student: await this.brief(ctx, row.student_id),
      level: row.level,
      institution_id: row.institution_id,
      institution_name: row.institution_name,
      status: row.status,
      version: row.version,
      expires_at: row.expires_at,
      created_at: row.created_at,
      package: this.repo.decryptReferralPackage(row),
      feedback: this.repo.decryptReferralFeedback(row),
    };
  }

  /** 供 SafetyAlertsService.studentCard 读取学生当前未结案个案 */
  async activeCaseForStudent(ctx: TenantCtx, studentId: string): Promise<{ id: string; level: SupportLevel } | null> {
    const active = await this.repo.findActiveCaseByStudent(ctx, studentId);
    return active ? { id: active.id, level: active.level } : null;
  }

  /** 供过渡期 breakGlass 校验真库个案存在性与等级边界 */
  async findCaseMetaForBridge(
    ctx: TenantCtx,
    actor: DirectoryUserRow,
    caseId: string,
    purpose?: string,
    requestId?: string,
  ): Promise<{ id: string; case_no: string; level: SupportLevel }> {
    const row = await this.repo.findCase(ctx, caseId);
    if (!row) throw new Problem(404, 'NOT_FOUND', '个案不存在');
    if (actor.school_id && row.school_id !== actor.school_id) {
      await this.auditDeny(actor, 'POST /cases/:id/break-glass', 'cases', purpose, caseId, requestId);
      throw new Problem(403, 'FORBIDDEN', '只能对本校个案发起紧急访问');
    }
    if (row.level !== 'L2' && row.level !== 'L3') {
      await this.auditDeny(actor, 'POST /cases/:id/break-glass', 'cases', purpose, caseId, requestId);
      throw new Problem(403, 'FORBIDDEN', '紧急访问只用于需要重点或紧急支持的个案');
    }
    return { id: row.id, case_no: row.case_no, level: row.level };
  }

  /** 供过渡期 followUps 聚合真库支持计划复盘与待反馈转介 */
  async listFollowUpItems(ctx: TenantCtx, actor: DirectoryUserRow): Promise<FollowUp[]> {
    const isSchoolWide = actor.roles.includes(Role.psychologist) || actor.roles.includes(Role.schoolLeader);
    const filter = {
      schoolId: actor.school_id ?? undefined,
      classId: actor.roles.includes(Role.headTeacher) && !isSchoolWide ? actor.class_id : undefined,
    };
    const cases = await this.repo.listCases(ctx, filter);
    const out: FollowUp[] = [];
    for (const c of cases) {
      const student = await this.brief(ctx, c.student_id);
      const summary = this.repo.decryptCaseSummary(c);
      if (c.status === 'following' && summary.plan) {
        out.push({
          id: `fu-${c.id}`,
          student,
          what: `支持计划复盘：${summary.plan.goal}`,
          due_at: new Date(`${summary.plan.review_at}T08:00:00Z`).toISOString(),
          case_id: c.id,
          from: 'case_plan',
        });
      }
      const ref = await this.repo.findLatestReferralForCase(ctx, c.id);
      if (ref && ref.status !== 'feedback_received' && ref.status !== 'closed' && ref.status !== 'revoked') {
        out.push({
          id: `fu-${ref.id}`,
          student,
          what: `转介到${ref.institution_name}，等待对方反馈`,
          due_at: ref.expires_at,
          case_id: c.id,
          from: 'referral',
        });
      }
    }
    return out;
  }

  async handle(
    name: RouteName,
    req: CasesReferralsRequest,
    account?: string,
    tenantId = fixtures.TENANT_ID,
  ): Promise<CasesReferralsResponse> {
    try {
      const purpose = req.purpose ?? Purpose.crisis;

      // #29 POST /cases
      if (name === 'caseCreate') {
        const u = await this.requireUser(name, account, req.purpose, undefined, req.requestId, tenantId);
        const ctx = this.ctx(u);
        const b = parseZod(CaseCreateReq, req.body);

        let stu;
        try {
          stu = await this.directory.assertStudentInScope(ctx, u, b.student_id);
        } catch (err) {
          if (err instanceof Problem && err.getStatus() === 403) {
            await this.auditDeny(u, 'POST /cases', 'cases', req.purpose, b.student_id, req.requestId);
          }
          throw err;
        }

        if (b.alert_id) {
          if (!this.deps.findAlert) {
            throw new Problem(500, 'INTERNAL', '安全预警查询能力未就绪');
          }
          const alert = await this.deps.findAlert(ctx, b.alert_id);
          if (!alert) {
            throw new Problem(404, 'NOT_FOUND', '关联的提醒不存在');
          }
          try {
            await this.directory.assertStudentInScope(ctx, u, alert.student_id);
          } catch (scopeErr) {
            if (scopeErr instanceof Problem && scopeErr.getStatus() === 403) {
              await this.auditDeny(u, 'POST /cases', 'cases', req.purpose, alert.id, req.requestId);
            }
            throw scopeErr;
          }
          if (alert.student_id !== stu.id) {
            throw new Problem(422, 'VALIDATION_FAILED', '关联的提醒与个案学生不一致');
          }
          if (!['open', 'acked', 'escalated'].includes(alert.status)) {
            throw new Problem(409, 'ILLEGAL_TRANSITION', '该提醒已结案或已标记无需关注，不能再次转立案');
          }
        }

        const { caseRow, timeline } = await this.repo.createCase(ctx, {
          studentId: stu.id,
          schoolId: stu.school_id,
          classId: stu.class_id,
          alertId: b.alert_id,
          level: b.level,
          plan: b.plan,
          ownerId: u.id,
          ownerName: u.name,
          actorRole: u.roles[0],
        });

        if (b.alert_id && this.deps.markAlertConverted) {
          await this.deps.markAlertConverted(ctx, b.alert_id, stu.id, caseRow.id);
        }

        const headTeachers = await this.directory.listUsersByRole(ctx, Role.headTeacher, {
          schoolId: stu.school_id,
          classId: stu.class_id,
        });
        await this.notifications.notify(
          ctx,
          headTeachers.map((t) => t.id),
          'case',
          `${u.name}为${stu.name}建立了个案`,
          `案件号 ${caseRow.case_no}。你仍然是他每天见到的人，日常观察可以继续记在学生卡片里。`,
          { page: 'cases', id: caseRow.id },
        );

        await this.auditAllow(u, name, req.purpose, caseRow.id, req.requestId, {
          case_no: caseRow.case_no,
          level: caseRow.level,
          status: caseRow.status,
          alert_id: b.alert_id ?? null,
        });

        const decoded = await this.decodeCase(ctx, caseRow);
        const body = projectCaseDetail(decoded, this.decodeTimeline(timeline), null, u, { hasBreakGlass: false });
        return { status: 201, body };
      }

      // #30 GET /cases
      if (name === 'caseList') {
        const u = await this.requireUser(name, account, req.purpose, undefined, req.requestId, tenantId);
        const ctx = this.ctx(u);
        const isSchoolWide = u.roles.includes(Role.psychologist) || u.roles.includes(Role.schoolLeader);
        const statusFilter = typeof req.query.status === 'string' && req.query.status ? req.query.status : undefined;

        const rows = await this.repo.listCases(ctx, {
          schoolId: u.school_id ?? undefined,
          classId: u.roles.includes(Role.headTeacher) && !isSchoolWide ? u.class_id : undefined,
          status: statusFilter,
        });
        const summaries = await Promise.all(rows.map(async (r) => projectCaseSummary(await this.decodeCase(ctx, r))));
        await this.auditAllow(u, name, req.purpose, undefined, req.requestId, { count: summaries.length });
        return { status: 200, body: paginate(summaries, req.query) };
      }

      // #31 GET /cases/:id
      if (name === 'caseGet') {
        const u = await this.requireUser(name, account, req.purpose, req.params.id, req.requestId, tenantId);
        const ctx = this.ctx(u);
        const caseRow = await this.repo.findCase(ctx, req.params.id);
        if (!caseRow) throw new Problem(404, 'NOT_FOUND', '个案不存在');

        await this.assertCaseInScope(ctx, u, caseRow, name, req.purpose, req.requestId);

        const hasBreakGlass = this.deps.hasBreakGlass ? await this.deps.hasBreakGlass(ctx, caseRow.id, u.id) : false;
        const decoded = await this.decodeCase(ctx, caseRow);
        const timeline = this.decodeTimeline(await this.repo.listInterventions(ctx, caseRow.id));
        const latestRefRow = await this.repo.findLatestReferralForCase(ctx, caseRow.id);
        const latestRef = latestRefRow ? await this.decodeReferral(ctx, latestRefRow) : null;
        const body = projectCaseDetail(decoded, timeline, latestRef, u, { hasBreakGlass });

        if (this.deps.recordSensitiveAccess) {
          await this.deps.recordSensitiveAccess(u.account, caseRow.student_id, {
            tenantId: u.tenant_id,
            purpose,
            requestId: req.requestId,
          });
        }
        await this.auditAllow(u, name, req.purpose, caseRow.id, req.requestId, { case_no: caseRow.case_no });
        return { status: 200, body };
      }

      // #32 PATCH /cases/:id
      if (name === 'caseUpdate') {
        const u = await this.requireUser(name, account, req.purpose, req.params.id, req.requestId, tenantId);
        const ctx = this.ctx(u);
        const b = parseZod(CaseUpdateWithVersionReq, req.body);
        const callerVersion = resolveCallerVersion(b.version, req.headers);

        const currentRow = await this.repo.findCase(ctx, req.params.id);
        if (!currentRow) throw new Problem(404, 'NOT_FOUND', '个案不存在');
        await this.assertCaseInScope(ctx, u, currentRow, name, req.purpose, req.requestId);

        // 1. 显式传入旧版本号 -> 立即 409 CONFLICT
        if (callerVersion !== undefined && callerVersion !== currentRow.version) {
          throw new Problem(
            409,
            'CONFLICT',
            '个案已被其他人修改，请刷新后重试',
            `期望版本 ${callerVersion}，当前版本 ${currentRow.version}`,
          );
        }

        // 2. 终态个案不可再次修改；状态流转严格遵循 CASE_TRANSITIONS
        if (currentRow.status === 'closed' || currentRow.status === 'dismissed') {
          throw new Problem(409, 'ILLEGAL_TRANSITION', '个案已结案或关闭，不能再次变更');
        }

        const currentSummary = this.repo.decryptCaseSummary(currentRow);
        const nextPlan = b.plan ?? currentSummary.plan ?? null;
        const nextStatus = b.status ?? currentRow.status;
        const statusChanged = Boolean(b.status && b.status !== currentRow.status);

        if (statusChanged) {
          if (!CASE_TRANSITIONS[currentRow.status].includes(nextStatus)) {
            throw new Problem(
              409,
              'ILLEGAL_TRANSITION',
              '个案状态不能这样变更',
              `${currentRow.status} 不能变为 ${nextStatus}`,
            );
          }
          if (nextStatus === 'following' && !nextPlan) {
            throw new Problem(422, 'VALIDATION_FAILED', '进入跟进前需要先填写支持计划');
          }
          if (nextStatus === 'closed' && (!b.close_summary || !b.close_summary.trim())) {
            throw new Problem(422, 'VALIDATION_FAILED', '结案需要填写结案摘要');
          }
        }

        // 3. 数据库原子条件乐观锁更新（WHERE tenant_id=$1 AND id=$2 AND version=$3 AND status=$13）
        const updatedRow = await this.repo.updateCaseOptimistic(ctx, {
          caseRow: currentRow,
          expectedVersion: callerVersion ?? currentRow.version,
          nextStatus,
          nextPlan,
          closeSummary: statusChanged && nextStatus === 'closed' ? b.close_summary : undefined,
          timelineEntry: statusChanged
            ? {
                title: STATUS_TITLE[nextStatus],
                actorId: u.id,
                actorRole: u.roles[0],
                actorName: u.name,
                note: b.close_summary,
              }
            : undefined,
        });

        if (!updatedRow) {
          const latest = await this.repo.findCase(ctx, currentRow.id);
          if (!latest) throw new Problem(404, 'NOT_FOUND', '个案不存在');
          throw new Problem(409, 'CONFLICT', '个案并发更新冲突，请刷新后重试');
        }

        if (statusChanged && nextStatus === 'closed') {
          const stu = await this.brief(ctx, updatedRow.student_id);
          const headTeachers = await this.directory.listUsersByRole(ctx, Role.headTeacher, {
            schoolId: updatedRow.school_id,
            classId: updatedRow.class_id,
          });
          await this.notifications.notify(
            ctx,
            headTeachers.map((t) => t.id),
            'case',
            `${stu.name}的个案已结案`,
            '后续转为日常观察。',
            { page: 'cases', id: updatedRow.id },
          );
        }

        await this.auditAllow(u, name, req.purpose, updatedRow.id, req.requestId, {
          status: updatedRow.status,
          version: updatedRow.version,
        });

        const decoded = await this.decodeCase(ctx, updatedRow);
        const timeline = this.decodeTimeline(await this.repo.listInterventions(ctx, updatedRow.id));
        const latestRefRow = await this.repo.findLatestReferralForCase(ctx, updatedRow.id);
        const latestRef = latestRefRow ? await this.decodeReferral(ctx, latestRefRow) : null;
        return {
          status: 200,
          body: projectCaseDetail(decoded, timeline, latestRef, u, { hasBreakGlass: false }),
        };
      }

      // #33 POST /cases/:id/interventions
      if (name === 'caseIntervention') {
        const u = await this.requireUser(name, account, req.purpose, req.params.id, req.requestId, tenantId);
        const ctx = this.ctx(u);
        const b = parseZod(InterventionCreateReq, req.body);

        const currentRow = await this.repo.findCase(ctx, req.params.id);
        if (!currentRow) throw new Problem(404, 'NOT_FOUND', '个案不存在');
        await this.assertCaseInScope(ctx, u, currentRow, name, req.purpose, req.requestId);

        if (currentRow.status === 'closed' || currentRow.status === 'dismissed') {
          throw new Problem(409, 'ILLEGAL_TRANSITION', '个案已结案或关闭，不能追加干预记录');
        }

        const fullNote = b.note + (b.outcome ? `（结果：${b.outcome}）` : '');
        const appended = await this.repo.appendIntervention(ctx, {
          caseRow: currentRow,
          interventionType: b.type,
          title: INTERVENTION_TITLE[b.type],
          note: fullNote,
          actorId: u.id,
          actorRole: u.roles[0],
          actorName: u.name,
        });
        if (!appended) {
          const latest = await this.repo.findCase(ctx, currentRow.id);
          if (!latest) throw new Problem(404, 'NOT_FOUND', '个案不存在');
          throw new Problem(409, 'ILLEGAL_TRANSITION', '个案已结案或关闭，不能追加干预记录');
        }

        await this.auditAllow(u, name, req.purpose, currentRow.id, req.requestId, {
          intervention_type: b.type,
        });

        const hasBreakGlass = this.deps.hasBreakGlass ? await this.deps.hasBreakGlass(ctx, currentRow.id, u.id) : false;
        const decoded = await this.decodeCase(ctx, appended.caseRow);
        const timeline = this.decodeTimeline(await this.repo.listInterventions(ctx, currentRow.id));
        const latestRefRow = await this.repo.findLatestReferralForCase(ctx, currentRow.id);
        const latestRef = latestRefRow ? await this.decodeReferral(ctx, latestRefRow) : null;
        return {
          status: 201,
          body: projectCaseDetail(decoded, timeline, latestRef, u, { hasBreakGlass }),
        };
      }

      // #34 POST /cases/:id/referrals
      if (name === 'caseRefer') {
        const u = await this.requireUser(name, account, req.purpose, req.params.id, req.requestId, tenantId);
        const ctx = this.ctx(u);
        const b = parseZod(ReferralCreateReq, req.body);

        const currentRow = await this.repo.findCase(ctx, req.params.id);
        if (!currentRow) throw new Problem(404, 'NOT_FOUND', '个案不存在');
        await this.assertCaseInScope(ctx, u, currentRow, name, req.purpose, req.requestId);

        const inst = await this.resolveInstitution(ctx, b.institution_id);
        if (!inst) throw new Problem(404, 'NOT_FOUND', '机构不存在');

        if (!CASE_TRANSITIONS[currentRow.status].includes('referred')) {
          throw new Problem(409, 'ILLEGAL_TRANSITION', '当前状态不能发起转介');
        }

        const priorTimeline = await this.repo.listInterventions(ctx, currentRow.id);
        const doneInterventions = priorTimeline
          .filter((e) => e.entry_type === 'intervention')
          .map((e) => e.title);

        const created = await this.repo.createReferralAndTransitionCase(ctx, {
          caseRow: currentRow,
          institutionId: inst.id,
          institutionName: inst.name,
          pkg: {
            reason: b.reason,
            done_interventions: doneInterventions,
            ...(b.include_assessment_summary
              ? { assessment_summary: '近期状态问卷提示睡眠与压力偏高（仅摘要，不含原始分）' }
              : {}),
          },
          actorId: u.id,
          actorRole: u.roles[0],
          actorName: u.name,
        });
        if (!created) {
          throw new Problem(409, 'CONFLICT', '个案状态已变更，请刷新后重试');
        }

        // 通知目标协作机构用户与监护人
        const allInstUsers = await this.directory.listUsersByRole(ctx, Role.institution);
        const targetInstUserIds = allInstUsers
          .filter((iu) => iu.institution_name === inst.name)
          .map((iu) => iu.id);
        await this.notifications.notify(
          ctx,
          targetInstUserIds,
          'referral',
          '收到一张新的转介单',
          `案件号 ${currentRow.case_no}，请在 48 小时内确认是否接收。`,
          { page: 'referrals', id: created.referralRow.id },
        );

        if (this.deps.guardianUserIdsFor) {
          const guardianIds = await this.deps.guardianUserIdsFor(ctx, currentRow.student_id);
          await this.notifications.notify(
            ctx,
            guardianIds,
            'referral',
            '学校建议带孩子去专业机构看看',
            `学校已联系${inst.name}。这是出于谨慎，班主任会和您电话沟通具体安排。`,
            { page: 'summary' },
          );
        }

        await this.auditAllow(u, name, req.purpose, created.referralRow.id, req.requestId, {
          case_id: currentRow.id,
          institution_id: inst.id,
        });

        const decodedRef = await this.decodeReferral(ctx, created.referralRow);
        return { status: 201, body: projectReferralItem(decodedRef, u) };
      }

      // #35 GET /referrals
      if (name === 'referralList') {
        const u = await this.requireUser(name, account, req.purpose, undefined, req.requestId, tenantId);
        const ctx = this.ctx(u);
        const isInstOnly = u.roles.includes(Role.institution) && !u.roles.includes(Role.psychologist);

        let rows: CaseReferralRow[];
        if (isInstOnly) {
          const actorInst = this.resolveActorInstitution(u);
          if (!actorInst.id && !actorInst.name) {
            rows = [];
          } else {
            rows = await this.repo.listReferrals(ctx, {
              institutionId: actorInst.id,
              institutionName: actorInst.name,
            });
          }
        } else {
          let studentIds: string[] | undefined;
          if (u.school_id) {
            const schoolStudents = await this.directory.listStudents(ctx, { schoolId: u.school_id });
            studentIds = schoolStudents.map((s) => s.id);
          }
          rows = await this.repo.listReferrals(ctx, { studentIds });
        }

        const projected = await Promise.all(
          rows.map(async (r) => projectReferralItem(await this.decodeReferral(ctx, r), u)),
        );
        await this.auditAllow(u, name, req.purpose, undefined, req.requestId, { count: projected.length });
        return { status: 200, body: paginate(projected, req.query) };
      }

      // #36 POST /referrals/:id/accept
      if (name === 'referralAccept') {
        const u = await this.requireUser(name, account, req.purpose, req.params.id, req.requestId, tenantId);
        const ctx = this.ctx(u);
        const parsed = parseZod(ReferralActionWithVersionReq, req.body ?? {});
        const callerVersion = resolveCallerVersion(parsed.version, req.headers);

        const refRow = await this.repo.findReferral(ctx, req.params.id);
        if (!refRow) throw new Problem(404, 'NOT_FOUND', '转介不存在');

        if (!this.belongsToInstitution(refRow, u)) {
          await this.auditDeny(u, 'POST /referrals/:id/accept', 'referrals', req.purpose, refRow.id, req.requestId);
          throw new Problem(403, 'FORBIDDEN', '只能接收转给本机构的转介单');
        }

        if (callerVersion !== undefined && callerVersion !== refRow.version) {
          throw new Problem(409, 'CONFLICT', '转介单已被修改，请刷新后重试');
        }
        if (Date.parse(refRow.expires_at) <= Date.now()) {
          throw new Problem(409, 'CONFLICT', '转介包已超过 7 天有效期，无法接收');
        }
        if (refRow.status !== 'sent') {
          throw new Problem(409, 'ILLEGAL_TRANSITION', '当前转介状态不能确认接收');
        }

        const updated = await this.repo.acceptReferralOptimistic(ctx, {
          referralRow: refRow,
          expectedVersion: callerVersion ?? refRow.version,
          actorId: u.id,
          actorRole: u.roles[0],
          actorName: u.name,
        });
        if (!updated) {
          const latest = await this.repo.findReferral(ctx, refRow.id);
          if (latest && Date.parse(latest.expires_at) <= Date.now()) {
            throw new Problem(409, 'CONFLICT', '转介包已超过 7 天有效期，无法接收');
          }
          throw new Problem(409, 'CONFLICT', '转介单状态冲突，请刷新后重试');
        }

        const parentCase = await this.repo.findCase(ctx, updated.case_id);
        const psychologists = await this.directory.listUsersByRole(ctx, Role.psychologist, {
          schoolId: parentCase?.school_id,
        });
        await this.notifications.notify(
          ctx,
          psychologists.map((p) => p.id),
          'referral',
          `${updated.institution_name}已确认接收转介`,
          `案件号 ${updated.case_no}。`,
          { page: 'cases', id: updated.case_id },
        );

        await this.auditAllow(u, name, req.purpose, updated.id, req.requestId, {
          case_id: updated.case_id,
          status: updated.status,
          version: updated.version,
        });

        return { status: 200, body: projectReferralItem(await this.decodeReferral(ctx, updated), u) };
      }

      // #37 POST /referrals/:id/feedback
      if (name === 'referralFeedback') {
        const u = await this.requireUser(name, account, req.purpose, req.params.id, req.requestId, tenantId);
        const ctx = this.ctx(u);
        const b = parseZod(ReferralFeedbackWithVersionReq, req.body);
        const callerVersion = resolveCallerVersion(b.version, req.headers);

        const refRow = await this.repo.findReferral(ctx, req.params.id);
        if (!refRow) throw new Problem(404, 'NOT_FOUND', '转介不存在');

        if (!this.belongsToInstitution(refRow, u)) {
          await this.auditDeny(u, 'POST /referrals/:id/feedback', 'referrals', req.purpose, refRow.id, req.requestId);
          throw new Problem(403, 'FORBIDDEN', '只能填写转给本机构转介单的反馈');
        }

        if (callerVersion !== undefined && callerVersion !== refRow.version) {
          throw new Problem(409, 'CONFLICT', '转介单已被修改，请刷新后重试');
        }
        if (Date.parse(refRow.expires_at) <= Date.now()) {
          throw new Problem(409, 'CONFLICT', '转介包已超过 7 天有效期，无法提交反馈');
        }
        if (refRow.status !== 'sent' && refRow.status !== 'accepted') {
          throw new Problem(409, 'ILLEGAL_TRANSITION', '当前转介状态不能提交反馈');
        }

        const updated = await this.repo.submitReferralFeedbackOptimistic(ctx, {
          referralRow: refRow,
          expectedVersion: callerVersion ?? refRow.version,
          feedback: {
            visited: b.visited,
            advice: b.advice,
            ...(b.next_at ? { next_at: b.next_at } : {}),
          },
          actorId: u.id,
          actorRole: u.roles[0],
          actorName: u.name,
        });
        if (!updated) {
          throw new Problem(409, 'CONFLICT', '转介单并发冲突或已过期，请刷新后重试');
        }

        const parentCase = await this.repo.findCase(ctx, updated.case_id);
        const psychologists = await this.directory.listUsersByRole(ctx, Role.psychologist, {
          schoolId: parentCase?.school_id,
        });
        const headTeachers = await this.directory.listUsersByRole(ctx, Role.headTeacher, {
          schoolId: parentCase?.school_id,
          classId: parentCase?.class_id,
        });
        await this.notifications.notify(
          ctx,
          [...psychologists.map((p) => p.id), ...headTeachers.map((t) => t.id)],
          'referral',
          `${updated.institution_name}发回了反馈`,
          `案件号 ${updated.case_no}：${b.advice.slice(0, 40)}`,
          { page: 'cases', id: updated.case_id },
        );

        await this.auditAllow(u, name, req.purpose, updated.id, req.requestId, {
          case_id: updated.case_id,
          visited: b.visited,
          status: updated.status,
          version: updated.version,
        });

        return { status: 200, body: projectReferralItem(await this.decodeReferral(ctx, updated), u) };
      }

      throw new Problem(404, 'NOT_FOUND', '接口不存在');
    } catch (err) {
      return handleServiceError(err, req.requestId);
    }
  }
}
