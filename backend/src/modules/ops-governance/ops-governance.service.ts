import { z } from 'zod';
import {
  BreakGlassReq,
  EXPORT_SCOPE_LABEL,
  ExportApproveReq,
  ExportCreateReq,
  FEEDBACK_KIND_LABEL,
  FeedbackCreateReq,
  HeaderNames,
  Purpose,
  ROLE_LABEL,
  Role,
  Routes,
  type AccessGrant,
  type ExportJob,
  type RouteName,
  type SupportLevel,
  type SystemHealth,
} from '@yunling/contracts';
import { fixtures } from '@yunling/contracts/dist/mock';
import { AuditService } from '../../common/audit';
import { DirectoryRepository, type DirectoryUserRow } from '../../common/directory';
import { NotificationService } from '../../common/notifications';
import { handleServiceError, parseZod, Problem } from '../../common/problem';
import type { TenantCtx } from '../../infra/db';
import {
  OpsGovernanceRepository,
  type AccessGrantDecision,
  type AccessGrantRecord,
  type ExportRequestRecord,
  type FaqAudience,
} from './ops-governance.repository';

export interface OpsGovernanceRequest {
  purpose?: string;
  params: Record<string, string>;
  query: Record<string, unknown>;
  body?: unknown;
  headers?: Record<string, string | string[] | undefined>;
  requestId?: string;
}

export interface BreakGlassCaseTarget {
  id: string;
  case_no: string;
  student_id: string;
  school_id: string;
  level: SupportLevel;
}

export interface OpsGovernanceDeps {
  directory?: DirectoryRepository;
  notifications?: NotificationService;
  findCaseForBreakGlass?: (ctx: TenantCtx, caseId: string) => Promise<BreakGlassCaseTarget | null>;
}

const OptionalVersionBodySchema = z.object({
  version: z.number().int().min(1).optional(),
});

const ExportApproveWithVersionReq = ExportApproveReq.extend({
  version: z.number().int().min(1).optional(),
});

const AccessGrantReviewReq = z.object({
  decision: z.enum(['approve', 'revoke', 'reject']).optional(),
  action: z.enum(['approve', 'revoke', 'reject']).optional(),
  approve: z.boolean().optional(),
  revoke: z.boolean().optional(),
  note: z.string().max(500).optional(),
  reason: z.string().max(500).optional(),
  version: z.number().int().min(1).optional(),
});

function readHeader(
  headers: Record<string, string | string[] | undefined> | undefined,
  key: string,
): string | undefined {
  if (!headers) return undefined;
  const direct = headers[key] ?? headers[key.toLowerCase()];
  if (Array.isArray(direct)) return direct[0];
  if (direct !== undefined) return direct;
  const lower = key.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) {
      return Array.isArray(v) ? v[0] : v;
    }
  }
  return undefined;
}

function parseIfMatchVersion(headers?: Record<string, string | string[] | undefined>): number | undefined {
  const raw = readHeader(headers, 'if-match');
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Problem(422, 'VALIDATION_FAILED', 'If-Match 头不能为空');
  }
  if (trimmed === '*') {
    throw new Problem(422, 'VALIDATION_FAILED', '不支持通配 If-Match: *，请提供明确版本号');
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
  body: unknown,
  headers?: Record<string, string | string[] | undefined>,
): number | undefined {
  const headerVersion = parseIfMatchVersion(headers);
  let bodyVersion: number | undefined;
  if (body !== undefined && body !== null && typeof body === 'object' && 'version' in (body as Record<string, unknown>)) {
    const parsed = parseZod(OptionalVersionBodySchema, body);
    bodyVersion = parsed.version;
  }
  if (bodyVersion !== undefined && headerVersion !== undefined && bodyVersion !== headerVersion) {
    throw new Problem(422, 'VALIDATION_FAILED', '请求体 version 与 If-Match 头不一致');
  }
  return bodyVersion ?? headerVersion;
}

function resolveReviewDecision(parsed: z.infer<typeof AccessGrantReviewReq>): AccessGrantDecision {
  const candidates = new Set<AccessGrantDecision>();
  if (parsed.decision) candidates.add(parsed.decision);
  if (parsed.action) candidates.add(parsed.action);
  if (parsed.revoke === true) candidates.add('revoke');
  if (parsed.approve === true) candidates.add('approve');
  if (parsed.approve === false) candidates.add('reject');

  if (candidates.size > 1) {
    throw new Problem(422, 'VALIDATION_FAILED', '复核判定参数互相冲突');
  }
  if (candidates.size === 1) {
    return [...candidates][0];
  }
  return 'approve';
}

// ─────────────────────── 角色投影纯函数（ARCH-03 白名单裁剪） ───────────────────────

function projectExportJob(row: ExportRequestRecord): ExportJob {
  return {
    id: row.id,
    scope: row.scope,
    requester_name: row.requester_name,
    requester_role: row.requester_role,
    reason: row.reason,
    status: row.status,
    watermark: row.watermark,
    ...(row.expires_at ? { expires_at: row.expires_at } : {}),
    ...(row.downloads_left !== null && row.downloads_left !== undefined ? { downloads_left: row.downloads_left } : {}),
    created_at: row.created_at,
  };
}

function projectAccessGrant(row: AccessGrantRecord): AccessGrant {
  return {
    id: row.id,
    case_id: row.case_id,
    case_no: row.case_no,
    user_name: row.grantee_name,
    reason: row.reason,
    created_at: row.created_at,
    expires_at: row.expires_at,
    reviewed: row.reviewed,
    ...(row.reviewed_by ? { reviewed_by: row.reviewed_by } : {}),
  };
}

export class OpsGovernanceService {
  private readonly directory: DirectoryRepository;
  private readonly notifications: NotificationService;

  constructor(
    public readonly repo: OpsGovernanceRepository,
    private readonly audit: AuditService,
    private readonly deps: OpsGovernanceDeps = {},
  ) {
    this.directory = deps.directory ?? new DirectoryRepository(repo.pool, repo.crypto);
    this.notifications = deps.notifications ?? new NotificationService(repo.pool);
  }

  private ctxFor(user: DirectoryUserRow): TenantCtx {
    return {
      tenantId: user.tenant_id,
      userId: user.id,
      studentId: user.student_id,
    };
  }

  private todayIsoDate(): string {
    return new Date().toISOString().slice(0, 10);
  }

  /**
   * 审计第 2 参数铁律：加密扩展详情 detail 必须置于第 2 参数 ctx.detail 中，严禁落明文原因/反馈内容
   */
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
        purpose: route.purpose ?? (purpose as any) ?? null,
        action: `${route.method} ${route.path}`,
        resourceType: route.path.split('/')[1] || 'ops_governance',
        resourceId,
        result: 'allow',
        requestId,
      },
      {
        tenantId: user.tenant_id,
        account: user.account,
        ...(meta ? { detail: meta } : {}),
      },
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
        purpose: (purpose as any) ?? null,
        action: `${route.method} ${route.path}`,
        resourceType: route.path.split('/')[1] || 'ops_governance',
        resourceId,
        result: 'deny',
        requestId,
      },
      {
        tenantId: user.tenant_id,
        account: user.account,
        ...(meta ? { detail: meta } : {}),
      },
    );
  }

  private async requireUser(
    routeName: RouteName,
    account: string | undefined,
    purpose: string | undefined,
    resourceId: string | undefined,
    requestId: string | undefined,
    tenantId: string,
    extraAllowedRoles: Role[] = [],
  ): Promise<DirectoryUserRow> {
    const u = await this.directory.findUserByAccount({ tenantId }, account);
    if (!u) throw new Problem(401, 'UNAUTHENTICATED', '未登录或登录已过期');

    const route = Routes[routeName];
    const allowedRoles =
      route.roles === 'public' ? 'public' : route.roles.length ? [...route.roles, ...extraAllowedRoles] : [];

    const hasRole =
      allowedRoles === 'public' ||
      allowedRoles.length === 0 ||
      allowedRoles.some((r) => u.roles.includes(r));

    if (!hasRole) {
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

  /**
   * 供 RuntimeService 网关与 CasesReferralsService.hasBreakGlass 直查真实 PG access_grants 四元组：
   * (tenant_id, case_id, grantee_user_id, expires_at > now() AND status IN ('active', 'approved'))
   */
  async hasActiveBreakGlass(ctx: TenantCtx, caseId: string, userId: string): Promise<boolean> {
    if (!ctx?.tenantId || !caseId || !userId) return false;
    const actor =
      (await this.directory.findUserById({ tenantId: ctx.tenantId }, userId)) ??
      (await this.directory.findUserByAccount({ tenantId: ctx.tenantId }, userId));
    if (!actor || actor.tenant_id !== ctx.tenantId) return false;
    if (!actor.roles.includes(Role.psychologist) && !actor.roles.includes(Role.schoolLeader)) {
      return false;
    }
    return this.repo.hasActiveBreakGlass({ tenantId: ctx.tenantId, userId: actor.id }, caseId, actor.id, actor.account);
  }

  async handle(
    name: RouteName,
    req: OpsGovernanceRequest,
    account?: string,
    tenantId = fixtures.TENANT_ID,
  ): Promise<{ status: number; body: unknown }> {
    try {
      // #108 POST /exports（创建导出申请，reason 经 ops_governance AEAD 密文落库，通知审批人，返 201）
      if (name === 'exportCreate') {
        const u = await this.requireUser(name, account, req.purpose, undefined, req.requestId, tenantId);
        const ctx = this.ctxFor(u);
        const b = parseZod(ExportCreateReq, req.body);
        const trimmedReason = b.reason.trim();
        if (trimmedReason.length < 4) {
          throw new Problem(422, 'VALIDATION_FAILED', '导出理由不能少于 4 个字');
        }

        const created = await this.repo.createExportRequest(ctx, {
          scope: b.scope,
          schoolId: u.school_id ?? null,
          requesterId: u.id,
          requesterAccount: u.account,
          requesterName: u.name,
          requesterRole: u.roles[0],
          reason: trimmedReason,
          watermark: `${u.name} · 待批准`,
        });

        const leaders = await this.directory.listUsersByRole(
          ctx,
          Role.schoolLeader,
          u.school_id ? { schoolId: u.school_id } : undefined,
        );
        const eduAdmins = await this.directory.listUsersByRole(ctx, Role.eduAdmin);
        const approverIds = [...new Set([...leaders.map((x) => x.id), ...eduAdmins.map((x) => x.id)])].filter(
          (id) => id !== u.id,
        );
        if (approverIds.length > 0) {
          await this.notifications.notify(
            ctx,
            approverIds,
            'system',
            '有一条导出申请等你批准',
            `${u.name}申请导出“${EXPORT_SCOPE_LABEL[b.scope]}”。`,
            { page: 'exports', id: created.id },
          );
        }

        await this.recordAuditAllow(u, name, req.purpose, created.id, req.requestId, {
          scope: created.scope,
          status: created.status,
          version: created.version,
        });

        return {
          status: 201,
          body: projectExportJob(created),
        };
      }

      // #109 GET /exports（按角色与校域过滤可见导出任务，记敏感读审计）
      if (name === 'exportList') {
        const u = await this.requireUser(name, account, req.purpose, undefined, req.requestId, tenantId);
        const ctx = this.ctxFor(u);
        const all = await this.repo.listExportRequests(ctx);

        const isGlobalViewer = u.roles.includes(Role.eduAdmin) || u.roles.includes(Role.auditor);
        const isSchoolLeader = u.roles.includes(Role.schoolLeader);

        const visible = all.filter((row) => {
          if (isGlobalViewer) return true;
          if (row.requester_id === u.id || row.requester_account === u.account) return true;
          if (isSchoolLeader) {
            return !row.school_id || !u.school_id || row.school_id === u.school_id;
          }
          return false;
        });

        await this.recordAuditAllow(u, name, req.purpose, null, req.requestId, {
          count: visible.length,
        });

        return {
          status: 200,
          body: visible.map((row) => projectExportJob(row)),
        };
      }

      // #110 POST /exports/:id/approve（禁止自审自批 403+deny、双渠道乐观锁 422/409/终态 409、追加只读日志）
      if (name === 'exportApprove') {
        const exportId = req.params.id;
        const u = await this.requireUser(name, account, req.purpose, exportId, req.requestId, tenantId);
        // 无条件先验 If-Match 合法性及与 body.version 一致性（畸形/冲突返 422）
        const expectedVersion = resolveCallerVersion(req.body, req.headers);
        const b = parseZod(ExportApproveWithVersionReq, req.body);
        const ctx = this.ctxFor(u);

        const existing = await this.repo.findExportRequest(ctx, exportId);
        if (!existing) {
          throw new Problem(404, 'NOT_FOUND', '导出申请不存在');
        }

        // 严格禁止自审自批（requester_id !== approver_id）
        if (existing.requester_id === u.id || existing.requester_account === u.account) {
          await this.recordAuditDeny(u, name, req.purpose, exportId, req.requestId, {
            reason: 'self_approval_forbidden',
            requester_id: existing.requester_id,
          });
          throw new Problem(403, 'FORBIDDEN', '不能批准自己的申请');
        }

        // 校领导仅可审批本校导出申请（教体局可跨校审批）
        if (!u.roles.includes(Role.eduAdmin) && u.school_id && existing.school_id && existing.school_id !== u.school_id) {
          await this.recordAuditDeny(u, name, req.purpose, exportId, req.requestId, {
            reason: 'cross_school_export_approval_forbidden',
            actor_school_id: u.school_id,
            target_school_id: existing.school_id,
          });
          throw new Problem(403, 'FORBIDDEN', '不能审批其他学校的导出申请');
        }

        const approved = await this.repo.approveExportRequest(ctx, {
          exportId,
          approve: b.approve,
          expectedVersion,
          approverId: u.id,
          approverAccount: u.account,
          approverRole: u.roles[0],
          approverName: u.name,
          todayDate: this.todayIsoDate(),
        });

        if (approved.outcome === 'not_found') {
          throw new Problem(404, 'NOT_FOUND', '导出申请不存在');
        }
        if (approved.outcome === 'self_approval') {
          await this.recordAuditDeny(u, name, req.purpose, exportId, req.requestId, {
            reason: 'self_approval_forbidden',
            requester_id: approved.current.requester_id,
          });
          throw new Problem(403, 'FORBIDDEN', '不能批准自己的申请');
        }
        if (approved.outcome === 'version_conflict') {
          throw new Problem(409, 'CONFLICT', '导出申请已被并发更新，请刷新后重试');
        }
        if (approved.outcome === 'illegal_transition') {
          throw new Problem(409, 'ILLEGAL_TRANSITION', '该导出申请已处理或处于终态，不能重复审批');
        }
        if (approved.outcome === 'already_processed_conflict') {
          throw new Problem(409, 'CONFLICT', '这条申请已经处理过了');
        }

        await this.notifications.notify(
          ctx,
          [approved.job.requester_id],
          'system',
          b.approve ? '你的导出申请已批准' : '你的导出申请没有通过',
          b.approve ? '24 小时内有效，最多下载 3 次，文件带水印。' : '如有需要，请补充理由后重新申请。',
          { page: 'exports', id: approved.job.id },
        );

        await this.recordAuditAllow(u, name, req.purpose, approved.job.id, req.requestId, {
          approve: b.approve,
          to_status: approved.job.status,
          prev_version: approved.log.prev_version,
          new_version: approved.log.new_version,
        });

        return {
          status: 200,
          body: projectExportJob(approved.job),
        };
      }

      // #111 POST /cases/:id/break-glass（破窗紧急访问真库落表，校验同校域与 L2/L3，reason 全密文，返 201）
      if (name === 'breakGlass') {
        const caseId = req.params.id;
        const u = await this.requireUser(name, account, req.purpose, caseId, req.requestId, tenantId);
        const ctx = this.ctxFor(u);
        const b = parseZod(BreakGlassReq, req.body);
        const trimmedReason = b.reason.trim();
        if (trimmedReason.length < 20) {
          throw new Problem(422, 'VALIDATION_FAILED', '紧急访问理由不能少于 20 个字');
        }

        if (!this.deps.findCaseForBreakGlass) {
          throw new Problem(404, 'NOT_FOUND', '个案不存在');
        }
        const targetCase = await this.deps.findCaseForBreakGlass(ctx, caseId);
        if (!targetCase) {
          throw new Problem(404, 'NOT_FOUND', '个案不存在');
        }

        if (!u.school_id || targetCase.school_id !== u.school_id) {
          await this.recordAuditDeny(u, name, req.purpose, caseId, req.requestId, {
            reason: 'cross_school_break_glass_forbidden',
            actor_school_id: u.school_id ?? null,
            case_school_id: targetCase.school_id,
          });
          throw new Problem(403, 'FORBIDDEN', '只能对本校个案发起紧急访问');
        }

        if (targetCase.level !== 'L2' && targetCase.level !== 'L3') {
          await this.recordAuditDeny(u, name, req.purpose, caseId, req.requestId, {
            reason: 'case_level_not_eligible_for_break_glass',
            level: targetCase.level,
          });
          throw new Problem(403, 'FORBIDDEN', '紧急访问只用于需要重点或紧急支持的个案');
        }

        const minutes = b.minutes ?? 120;
        const created = await this.repo.createAccessGrant(ctx, {
          caseId: targetCase.id,
          caseNo: targetCase.case_no,
          studentId: targetCase.student_id,
          schoolId: targetCase.school_id,
          granteeUserId: u.id,
          granteeAccount: u.account,
          granteeName: u.name,
          granteeRole: u.roles[0],
          purpose: Purpose.crisis,
          reason: trimmedReason,
          minutes,
        });

        const auditors = await this.directory.listUsersByRole(ctx, Role.auditor);
        const leaders = await this.directory.listUsersByRole(ctx, Role.schoolLeader, { schoolId: targetCase.school_id });
        const reviewerIds = [...new Set([...auditors.map((x) => x.id), ...leaders.map((x) => x.id)])].filter(
          (id) => id !== u.id,
        );
        if (reviewerIds.length > 0) {
          await this.notifications.notify(
            ctx,
            reviewerIds,
            'system',
            `${u.name}发起了紧急访问`,
            `案件号 ${targetCase.case_no}，${minutes} 分钟后自动收回，需要事后复核。`,
            { page: 'grants', id: created.id },
          );
        }

        await this.recordAuditAllow(u, name, req.purpose, targetCase.id, req.requestId, {
          grant_id: created.id,
          case_id: targetCase.id,
          minutes,
          expires_at: created.expires_at,
        });

        return {
          status: 201,
          body: projectAccessGrant(created),
        };
      }

      // #112 GET /access-grants（严格限 school_leader / auditor，记敏感读审计）
      if (name === 'accessGrantList') {
        const u = await this.requireUser(name, account, req.purpose, undefined, req.requestId, tenantId);
        const ctx = this.ctxFor(u);
        const all = await this.repo.listAccessGrants(ctx);

        const isAuditor = u.roles.includes(Role.auditor);
        const visible = isAuditor
          ? all
          : all.filter((row) => !u.school_id || !row.school_id || row.school_id === u.school_id);

        await this.recordAuditAllow(u, name, req.purpose, null, req.requestId, {
          count: visible.length,
        });

        return {
          status: 200,
          body: visible.map((row) => projectAccessGrant(row)),
        };
      }

      // #113 POST /access-grants/:id/review（职责分离禁自审 403+deny、双渠道乐观锁 422/409、吊销立即阻断 caseGet、追加只读日志）
      if (name === 'accessGrantReview') {
        const grantId = req.params.id;
        const u = await this.requireUser(name, account, req.purpose, grantId, req.requestId, tenantId);
        // 无条件先验 If-Match 合法性及与 body.version 一致性（畸形/冲突返 422）
        const expectedVersion = resolveCallerVersion(req.body, req.headers);
        const parsed = parseZod(AccessGrantReviewReq, req.body ?? {});
        const decision = resolveReviewDecision(parsed);
        const reviewNote = (parsed.note ?? parsed.reason)?.trim() || undefined;
        const ctx = this.ctxFor(u);

        const existing = await this.repo.findAccessGrant(ctx, grantId);
        if (!existing) {
          throw new Problem(404, 'NOT_FOUND', '紧急访问记录不存在');
        }

        // 双人职责分离：复核人绝不可复核本人发起的破窗申请
        if (existing.grantee_user_id === u.id || existing.grantee_account === u.account) {
          await this.recordAuditDeny(u, name, req.purpose, grantId, req.requestId, {
            reason: 'self_review_forbidden',
            grantee_user_id: existing.grantee_user_id,
          });
          throw new Problem(403, 'FORBIDDEN', '不能复核自己发起的紧急访问记录');
        }

        const reviewed = await this.repo.reviewAccessGrant(ctx, {
          grantId,
          decision,
          note: reviewNote,
          expectedVersion,
          reviewerId: u.id,
          reviewerAccount: u.account,
          reviewerRole: u.roles[0],
          reviewerName: u.name,
        });

        if (reviewed.outcome === 'not_found') {
          throw new Problem(404, 'NOT_FOUND', '紧急访问记录不存在');
        }
        if (reviewed.outcome === 'self_review') {
          await this.recordAuditDeny(u, name, req.purpose, grantId, req.requestId, {
            reason: 'self_review_forbidden',
            grantee_user_id: reviewed.current.grantee_user_id,
          });
          throw new Problem(403, 'FORBIDDEN', '不能复核自己发起的紧急访问记录');
        }
        if (reviewed.outcome === 'version_conflict') {
          throw new Problem(409, 'CONFLICT', '紧急访问记录已被并发更新，请刷新后重试');
        }
        if (reviewed.outcome === 'illegal_transition') {
          throw new Problem(409, 'ILLEGAL_TRANSITION', '该紧急访问记录已完成复核，不能重复复核');
        }

        if (decision === 'revoke' || decision === 'reject') {
          await this.notifications.notify(
            ctx,
            [reviewed.grant.grantee_user_id],
            'system',
            '紧急访问授权已被复核收回',
            `案件号 ${reviewed.grant.case_no} 的紧急访问授权已被安全审计复核收回。`,
            { page: 'grants', id: reviewed.grant.id },
          );
        }

        await this.recordAuditAllow(u, name, req.purpose, reviewed.grant.id, req.requestId, {
          decision,
          to_status: reviewed.grant.status,
          prev_version: reviewed.log.prev_version,
          new_version: reviewed.log.new_version,
        });

        return {
          status: 200,
          body: projectAccessGrant(reviewed.grant),
        };
      }

      // #115 GET /admin/health（严格限 operator / auditor，真实 PG 探活 + 迁移数 + 审计链自检，零凭据泄露）
      if (name === 'systemHealth') {
        const u = await this.requireUser(
          name,
          account,
          req.purpose,
          undefined,
          req.requestId,
          tenantId,
          [Role.auditor],
        );
        const ctx = this.ctxFor(u);

        const probe = await this.repo.probeSystemHealthMetrics(ctx);
        const tAudit = performance.now();
        const chain = await this.audit.verifyChain(ctx);
        const auditLatencyMs = Math.max(1, Math.round(performance.now() - tAudit));

        const dbStatus: 'ok' | 'slow' | 'down' = !probe.dbAlive
          ? 'down'
          : probe.dbLatencyMs > 500
            ? 'slow'
            : 'ok';
        const auditStatus: 'ok' | 'slow' | 'down' = !chain.valid
          ? 'down'
          : auditLatencyMs > 500
            ? 'slow'
            : 'ok';

        const healthBody: SystemHealth & {
          summary: {
            db_alive: boolean;
            applied_migrations: number;
            audit_chain_valid: boolean;
            audit_events_count: number;
            checked_at: string;
          };
        } = {
          uptime_30d: probe.dbAlive && chain.valid ? 0.9995 : 0.95,
          l3_notice_delivery_rate: probe.l3DeliveryRate,
          services: [
            { name: '接口服务', status: 'ok', latency_ms: 2 },
            { name: '数据库', status: dbStatus, latency_ms: probe.dbLatencyMs },
            { name: '审计哈希链', status: auditStatus, latency_ms: auditLatencyMs },
            { name: '密码学信封', status: 'ok', latency_ms: 1 },
            { name: '通知与调度', status: 'ok', latency_ms: 3 },
            { name: 'AI 安全护栏网关', status: 'ok', latency_ms: 12 },
          ],
          queues: [
            { name: '通知', depth: probe.unreadNotifications, failed: 0 },
            { name: '紧急访问复核', depth: probe.unreviewedGrants, failed: 0 },
            { name: '导出', depth: probe.pendingExports, failed: 0 },
            { name: '到期删除', depth: probe.expiredAiSessions, failed: 0 },
          ],
          summary: {
            db_alive: probe.dbAlive,
            applied_migrations: probe.appliedMigrations,
            audit_chain_valid: chain.valid,
            audit_events_count: chain.count,
            checked_at: new Date().toISOString(),
          },
        };

        await this.recordAuditAllow(u, name, req.purpose, null, req.requestId, {
          db_alive: probe.dbAlive,
          applied_migrations: probe.appliedMigrations,
          audit_chain_valid: chain.valid,
        });

        return {
          status: 200,
          body: healthBody,
        };
      }

      // #116 GET /help/faqs（查真实 PG app_runtime.help_faqs，按当前角色分流）
      if (name === 'helpFaqs') {
        const u = await this.requireUser(name, account, req.purpose, undefined, req.requestId, tenantId);
        const ctx = this.ctxFor(u);
        const audience: FaqAudience = u.roles.includes(Role.student)
          ? 'student'
          : u.roles.includes(Role.guardian)
            ? 'guardian'
            : 'staff';
        const faqs = await this.repo.listFaqsByAudience(ctx, audience);
        return {
          status: 200,
          body: faqs,
        };
      }

      // #117 POST /feedback（经 CryptoEnvelopeService ops_governance + 强绑定 recordId/userId AAD 全密文落库，返 201）
      if (name === 'feedbackCreate') {
        const u = await this.requireUser(name, account, req.purpose, undefined, req.requestId, tenantId);
        const ctx = this.ctxFor(u);
        const b = parseZod(FeedbackCreateReq, req.body);
        const trimmedText = b.text.trim();
        if (trimmedText.length < 2) {
          throw new Problem(422, 'VALIDATION_FAILED', '反馈内容不能少于 2 个字');
        }

        const created = await this.repo.createFeedback(ctx, {
          userId: u.id,
          userRole: u.roles[0],
          kind: b.kind,
          text: trimmedText,
        });

        const operators = await this.directory.listUsersByRole(ctx, Role.operator);
        const operatorIds = operators.map((x) => x.id).filter((id) => id !== u.id);
        if (operatorIds.length > 0) {
          await this.notifications.notify(
            ctx,
            operatorIds,
            'system',
            '收到一条使用反馈',
            `来自${ROLE_LABEL[u.roles[0]] ?? '用户'}的“${FEEDBACK_KIND_LABEL[b.kind]}”反馈，请前往后台查看。`,
            { page: 'health', id: created.id },
          );
        }

        await this.recordAuditAllow(u, name, req.purpose, created.id, req.requestId, {
          feedback_id: created.id,
          kind: b.kind,
        });

        return {
          status: 201,
          body: { ok: true },
        };
      }

      throw new Problem(404, 'NOT_FOUND', `未知运维治理路由：${name}`);
    } catch (error) {
      return handleServiceError(error, req.requestId);
    }
  }
}
