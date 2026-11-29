import { fixtures } from '@yunling/contracts/dist/mock';
import {
  AnnouncementCreateReq,
  FIVE_EDU_NAME,
  InstitutionApplyReq,
  InstitutionReviewReq,
  Role,
  RosterRow,
  Routes,
  type Announcement,
  type Institution,
  type RegionDocument,
  type RegionReport,
  type RosterResult,
  type RouteName,
  type StudentBrief,
  type Tenant,
} from '@yunling/contracts';
import { z } from 'zod';
import { AuditService } from '../../common/audit';
import { DirectoryRepository, type DirectoryOrgRow, type DirectoryUserRow } from '../../common/directory';
import { NotificationService } from '../../common/notifications';
import { handleServiceError, parseZod, Problem } from '../../common/problem';
import type { TenantCtx } from '../../infra/db';
import {
  GovOrgRegionRepository,
  type AnnouncementRow,
  type InstitutionRecord,
  type RosterBatchError,
  type ValidatedRosterRow,
} from './gov-org-region.repository';

export interface GovOrgRegionRequest {
  purpose?: string;
  params: Record<string, string>;
  query: Record<string, unknown>;
  body?: unknown;
  headers?: Record<string, string | string[] | undefined>;
  requestId?: string;
}

export interface GovOrgRegionResponse {
  status: number;
  body: unknown;
}

export interface GovOrgRegionDeps {
  directory?: DirectoryRepository;
  notifications?: NotificationService;
  getGuardianChildren?: (ctx: TenantCtx, guardianAccount: string) => Promise<StudentBrief[]>;
  guardianUserIdsFor?: (ctx: TenantCtx, studentId: string) => Promise<string[]>;
}

const OptionalVersionBodySchema = z
  .object({
    version: z.number().int().positive().optional(),
  })
  .passthrough();

const InstitutionReviewWithVersionReq = InstitutionReviewReq.extend({
  version: z.number().int().positive().optional(),
});

const ExtendedRosterRowSchema = RosterRow.extend({
  school_id: z.string().min(1).optional(),
  school_code: z.string().min(1).optional(),
  class_id: z.string().min(1).optional(),
});

const ExtendedRosterPreviewReq = z.object({
  school_id: z.string().min(1).optional(),
  school_code: z.string().min(1).optional(),
  rows: z.array(ExtendedRosterRowSchema).min(1).max(2000),
});

const ExtendedAnnouncementCreateReq = AnnouncementCreateReq.extend({
  scope: z.enum(['region', 'school']).optional(),
  school_id: z.string().min(1).nullable().optional(),
});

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

// ─────────────────────── 角色投影纯函数（ARCH-03 最小暴露白名单裁剪） ───────────────────────

function projectPublicInstitution(row: InstitutionRecord): Institution {
  return {
    id: row.id,
    type: row.type,
    name: row.name,
    intro: row.intro,
    services: [...row.services],
    district: row.district,
    status: row.status,
  };
}

function projectReviewInstitution(row: InstitutionRecord): Institution {
  return {
    id: row.id,
    type: row.type,
    name: row.name,
    intro: row.intro,
    services: [...row.services],
    district: row.district,
    status: row.status,
    ...(row.license_no ? { license_no: row.license_no } : {}),
    ...(row.contact_name ? { contact_name: row.contact_name } : {}),
  };
}

function projectAnnouncement(row: AnnouncementRow): Announcement {
  return {
    id: row.id,
    title: row.title,
    body: row.body,
    audience: row.audience,
    author: row.author_name,
    created_at: row.published_at,
  };
}

function formatPct(v: number | null): string {
  return v === null ? '样本不足' : `${Math.round(v * 100)}%`;
}

export class GovOrgRegionService {
  private readonly directory: DirectoryRepository;
  private readonly notifications: NotificationService;

  constructor(
    public readonly repo: GovOrgRegionRepository,
    private readonly audit: AuditService,
    private readonly deps: GovOrgRegionDeps = {},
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

  /** 供 CasesReferralsService.caseRefer 直读 PG 校验协作机构是否已核准（approved） */
  async findApprovedInstitution(ctx: TenantCtx, institutionId: string): Promise<{ id: string; name: string } | null> {
    return this.repo.findApprovedInstitution(ctx, institutionId);
  }

  private async recordAuditAllow(
    user: DirectoryUserRow | undefined,
    tenantId: string,
    routeName: RouteName,
    purpose: string | undefined,
    resourceId: string | null,
    requestId?: string,
    meta?: Record<string, unknown>,
  ): Promise<void> {
    const route = Routes[routeName];
    await this.audit.recordPersistent(
      {
        actorId: user?.id ?? null,
        actorRole: user?.roles[0] ?? null,
        purpose: route.purpose ?? (purpose as any) ?? null,
        action: `${route.method} ${route.path}`,
        resourceType: route.path.split('/')[1] || 'gov_org_region',
        resourceId,
        result: 'allow',
        requestId,
      },
      {
        tenantId: user?.tenant_id ?? tenantId,
        account: user?.account ?? 'public',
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
        resourceType: route.path.split('/')[1] || 'gov_org_region',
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

  private async resolveViewerSchoolIds(ctx: TenantCtx, user: DirectoryUserRow): Promise<Set<string>> {
    const ids = new Set<string>();
    if (user.school_id) ids.add(user.school_id);
    if (user.student_id) {
      const stu = await this.directory.findStudent(ctx, user.student_id);
      if (stu?.school_id) ids.add(stu.school_id);
    }
    if (user.class_id) {
      const clsSch = await this.directory.resolveClassSchoolId(ctx, user.class_id);
      if (clsSch) ids.add(clsSch);
    }
    if (user.roles.includes(Role.guardian)) {
      const boundChildren = this.deps.getGuardianChildren
        ? await this.deps.getGuardianChildren(ctx, user.account)
        : user.children ?? [];
      for (const child of boundChildren) {
        const stu = await this.directory.findStudent(ctx, child.id);
        if (stu?.school_id) ids.add(stu.school_id);
      }
    }
    return ids;
  }

  private validateRosterRows(
    rows: Array<{ name: string; sno: string; class_name: string; guardian_phone?: string }>,
  ): { validRows: ValidatedRosterRow[]; errors: RosterBatchError[] } {
    const errors: RosterBatchError[] = [];
    const validRows: ValidatedRosterRow[] = [];
    const seenSno = new Set<string>();

    rows.forEach((raw, idx) => {
      const rowNum = idx + 1;
      const beforeErrCount = errors.length;
      const name = raw.name.trim();
      const sno = raw.sno.trim();
      const className = raw.class_name.trim();
      const phone = raw.guardian_phone !== undefined ? raw.guardian_phone.trim() : '';

      if (!name) {
        errors.push({ row: rowNum, field: '姓名', message: '不能为空' });
      }

      if (!/^[A-Za-z]?\d{8,19}$/.test(sno)) {
        errors.push({ row: rowNum, field: '学籍号', message: '格式不对，应为 8—19 位数字（可带一位字母前缀）' });
      } else {
        const upperSno = sno.toUpperCase();
        if (seenSno.has(upperSno)) {
          errors.push({ row: rowNum, field: '学籍号', message: '和前面的行重复' });
        }
        seenSno.add(upperSno);
      }

      if (!/年级.*班/.test(className)) {
        errors.push({ row: rowNum, field: '班级', message: '请写成“八年级（3）班”这样的格式' });
      }

      if (phone.length > 0 && !/^1\d{10}$/.test(phone)) {
        errors.push({ row: rowNum, field: '监护人手机号', message: '应为 11 位手机号' });
      }

      if (errors.length === beforeErrCount) {
        validRows.push({
          rowNumber: rowNum,
          name,
          sno,
          className,
          ...(phone.length > 0 ? { guardianPhone: phone } : {}),
        });
      }
    });

    return { validRows, errors };
  }

  private async resolveAndAssertRosterSchoolScope(
    ctx: TenantCtx,
    actor: DirectoryUserRow,
    parsed: z.infer<typeof ExtendedRosterPreviewReq>,
    routeName: RouteName,
    purpose: string | undefined,
    requestId?: string,
  ): Promise<DirectoryOrgRow> {
    if (!actor.school_id) {
      await this.recordAuditDeny(actor, routeName, purpose, null, requestId, { reason: 'missing_actor_school_id' });
      throw new Problem(403, 'FORBIDDEN', '当前账号未绑定学校，无法导入名册');
    }

    const actorSchool = await this.directory.findSchoolOrg(ctx, actor.school_id);
    if (!actorSchool) {
      await this.recordAuditDeny(actor, routeName, purpose, actor.school_id, requestId, { reason: 'actor_school_not_found' });
      throw new Problem(403, 'FORBIDDEN', '所属学校不存在或无权操作');
    }

    if (parsed.school_id && parsed.school_id !== actorSchool.id) {
      await this.recordAuditDeny(actor, routeName, purpose, parsed.school_id, requestId, {
        reason: 'cross_school_roster_import_denied',
        target_school_id: parsed.school_id,
      });
      throw new Problem(403, 'FORBIDDEN', '只能向本校导入学生名册');
    }

    if (parsed.school_code && parsed.school_code.trim() !== (actorSchool.code ?? '')) {
      await this.recordAuditDeny(actor, routeName, purpose, parsed.school_code.trim(), requestId, {
        reason: 'cross_school_code_roster_denied',
      });
      throw new Problem(403, 'FORBIDDEN', '只能向本校导入学生名册');
    }

    for (const r of parsed.rows) {
      if (r.school_id && r.school_id !== actorSchool.id) {
        await this.recordAuditDeny(actor, routeName, purpose, r.school_id, requestId, {
          reason: 'cross_school_row_school_id_denied',
        });
        throw new Problem(403, 'FORBIDDEN', '名册中包含非本校归属记录，禁止跨校导入');
      }
      if (r.school_code && r.school_code.trim() !== (actorSchool.code ?? '')) {
        await this.recordAuditDeny(actor, routeName, purpose, r.school_code.trim(), requestId, {
          reason: 'cross_school_row_school_code_denied',
        });
        throw new Problem(403, 'FORBIDDEN', '名册中包含非本校学校码，禁止跨校导入');
      }
      if (r.class_id) {
        const clsSchoolId = await this.directory.resolveClassSchoolId(ctx, r.class_id);
        if (!clsSchoolId || clsSchoolId !== actorSchool.id) {
          await this.recordAuditDeny(actor, routeName, purpose, r.class_id, requestId, {
            reason: 'cross_school_row_class_id_denied',
          });
          throw new Problem(403, 'FORBIDDEN', '名册中指定的班级不属于本校，禁止跨校导入');
        }
      }
      const trimmedSno = r.sno.trim();
      if (/^[A-Za-z]?\d{8,19}$/.test(trimmedSno)) {
        const snoHmac = this.repo.crypto.hmacLookup(ctx.tenantId, 'sno', trimmedSno);
        const existing = await this.directory.findStudentBySnoHmac(ctx, snoHmac);
        if (existing && existing.school_id !== actorSchool.id) {
          await this.recordAuditDeny(actor, routeName, purpose, existing.school_id, requestId, {
            reason: 'cross_school_existing_sno_denied',
          });
          throw new Problem(403, 'FORBIDDEN', '该学籍号归属其他学校，无权跨校导入');
        }
      }
    }

    return actorSchool;
  }

  private buildRegionDocumentFromReport(r: RegionReport, actorName: string, todayDate: string): RegionDocument {
    const shown = r.schools.filter((s) => !s.suppressed);
    const suppressedSchools = r.schools.filter((s) => s.suppressed);

    const problemBullets: string[] = [];
    for (const s of shown) {
      if (s.teacher_active_rate !== null && s.teacher_active_rate < 0.3) {
        problemBullets.push(`${s.school_name}教师端近期活跃度偏低（${formatPct(s.teacher_active_rate)}），建议了解是否存在培训或人手方面的困难。`);
      }
    }
    const validEdu = (r.five_edu ?? []).filter((e): e is { edu: (typeof e)['edu']; rate: number } => e.rate !== null);
    if (validEdu.length >= 2) {
      const sortedEdu = [...validEdu].sort((a, b) => a.rate - b.rate);
      problemBullets.push(
        `${FIVE_EDU_NAME[sortedEdu[0].edu]}和${FIVE_EDU_NAME[sortedEdu[1].edu]}类活动参与率相对偏低，建议下月由团委牵头补充校园与社区活动供给。`,
      );
    }
    if (!problemBullets.length) {
      problemBullets.push('持续跟进各校教师端日常观察与支持计划复盘节奏，确保提醒响应及时闭环。');
    }

    return {
      title: '区域青少年发展支持月度报告',
      period: r.period,
      generated_at: new Date().toISOString(),
      watermark: `${actorName} · ${todayDate} · 仅限内部使用`,
      sections: [
        {
          heading: '一、本月概况',
          paragraphs: [
            r.new_focus === null
              ? `本月全区样本不足，暂不展示新识别关注人数。有效支持闭环率为 ${formatPct(r.escr)}。`
              : `本月全区新识别需要关注的学生 ${r.new_focus} 人，全部经教师人工确认。有效支持闭环率为 ${formatPct(r.escr)}。`,
            `紧急求助 15 分钟内有人回应的比例为 ${formatPct(r.l3_ack_within_15m_rate)}；转介后 30 天内收到反馈的比例为 ${formatPct(r.referral_closure_rate)}。`,
          ],
        },
        {
          heading: '二、提醒从哪里来',
          paragraphs: ['本月的提醒来源构成如下（不含小样本抑制学校个体计数）。'],
          bullets:
            r.sources && r.sources.length > 0
              ? r.sources.map((s) => `${s.label}：${s.count} 条`)
              : ['样本不足，暂不分项展示'],
        },
        {
          heading: '三、各校使用情况',
          paragraphs: ['按校名排序，不作排名。学生数不足 10 人的学校不展示具体数值。'],
          bullets: [
            ...shown.map(
              (s) =>
                `${s.school_name}：学生月活 ${formatPct(s.student_active_rate)}，教师周活 ${formatPct(s.teacher_active_rate)}，闭环率 ${formatPct(s.closure_rate)}`,
            ),
            ...suppressedSchools.map((s) => `${s.school_name}：样本不足，暂不展示`),
          ],
        },
        {
          heading: '四、五育活动参与',
          paragraphs: ['本月各类活动的学生参与率：'],
          bullets: (r.five_edu ?? []).map((e) => `${FIVE_EDU_NAME[e.edu]}：${formatPct(e.rate)}`),
        },
        {
          heading: '五、需要关注的问题',
          paragraphs: [],
          bullets: problemBullets,
        },
        {
          heading: '六、下月建议',
          paragraphs: [],
          bullets: [
            '考试前后两周，面向各年级推送睡眠调节与压力应对专题内容。',
            '面向教师端开展结构化家校沟通与危机支持流程实操培训。',
            '结合节假日节点发布自主学习计划与社区五育实践活动报名。',
          ],
        },
      ],
    };
  }

  // ─────────────────────── 11 接口主分发（#51–#54, #56, #58, #104–#107, #114） ───────────────────────

  async handle(
    name: RouteName,
    req: GovOrgRegionRequest,
    account: string | undefined,
    tenantId = fixtures.TENANT_ID,
  ): Promise<GovOrgRegionResponse> {
    try {
      // #51 GET /institutions（仅返已核准 approved 机构，且最小暴露剥离资质编号与联系人信息）
      if (name === 'institutionList') {
        const u = await this.requireUser(name, account, req.purpose, undefined, req.requestId, tenantId);
        const ctx = this.ctxFor(u);
        const approved = await this.repo.listApprovedInstitutions(ctx);
        return {
          status: 200,
          body: approved.map((row) => projectPublicInstitution(row)),
        };
      }

      // #52 POST /institutions/applications（公开入驻申请，落库 applied 初始待审态，零明文存手机）
      if (name === 'institutionApply') {
        const actor = account ? await this.directory.findUserByAccount({ tenantId }, account) : null;
        const effectiveTenantId = actor?.tenant_id ?? tenantId;
        const ctx: TenantCtx = { tenantId: effectiveTenantId, userId: actor?.id };

        const b = parseZod(InstitutionApplyReq, req.body);
        const trimmedName = b.name.trim();
        const trimmedDistrict = b.district.trim();
        const trimmedIntro = b.intro.trim();
        const trimmedLicense = b.license_no.trim();
        const trimmedContactName = b.contact_name.trim();
        const trimmedPhone = b.contact_phone.trim();

        if (
          trimmedName.length < 2 ||
          !trimmedDistrict ||
          !trimmedIntro ||
          trimmedLicense.length < 4 ||
          !trimmedContactName ||
          !/^1\d{10}$/.test(trimmedPhone)
        ) {
          throw new Problem(422, 'VALIDATION_FAILED', '机构入驻申请字段不合法');
        }

        const created = await this.repo.createInstitutionApplication(ctx, {
          name: trimmedName,
          type: b.type,
          district: trimmedDistrict,
          intro: trimmedIntro,
          services: (b.services ?? []).map((s) => s.trim()).filter(Boolean),
          licenseNo: trimmedLicense,
          contactName: trimmedContactName,
          contactPhone: trimmedPhone,
        });

        const opsUsers = await this.directory.listUsersByRole(ctx, Role.operator);
        const cmtUsers = await this.directory.listUsersByRole(ctx, Role.committee);
        const reviewerIds = [...new Set([...opsUsers.map((x) => x.id), ...cmtUsers.map((x) => x.id)])];
        if (reviewerIds.length > 0) {
          await this.notifications.notify(ctx, reviewerIds, 'system', '有一家机构申请入驻', created.name, {
            page: 'institutions',
            id: created.id,
          });
        }

        await this.recordAuditAllow(actor ?? undefined, effectiveTenantId, name, req.purpose, created.id, req.requestId, {
          type: created.type,
          status: created.status,
        });

        return {
          status: 201,
          body: projectReviewInstitution(created),
        };
      }

      // #53 GET /institutions/applications（严格限 operator / committee 审核角色，越权 403 + deny）
      if (name === 'institutionApplications') {
        const u = await this.requireUser(name, account, req.purpose, undefined, req.requestId, tenantId);
        const ctx = this.ctxFor(u);
        const all = await this.repo.listAllInstitutions(ctx);
        await this.recordAuditAllow(u, u.tenant_id, name, req.purpose, null, req.requestId, {
          count: all.length,
        });
        return {
          status: 200,
          body: all.map((row) => projectReviewInstitution(row)),
        };
      }

      // #54 POST /institutions/:id/review（双渠道乐观锁 + 同事务追加只读 institution_review_logs）
      if (name === 'institutionReview') {
        const instId = req.params.id;
        const u = await this.requireUser(name, account, req.purpose, instId, req.requestId, tenantId);
        // 无条件先验 If-Match 头语法及与 body.version 一致性（不合法/不一致返 422）
        const expectedVersion = resolveCallerVersion(req.body, req.headers);
        const b = parseZod(InstitutionReviewWithVersionReq, req.body);
        const ctx = this.ctxFor(u);

        const reviewed = await this.repo.reviewInstitution(ctx, {
          institutionId: instId,
          approve: b.approve,
          reason: b.reason?.trim() || undefined,
          expectedVersion,
          reviewerId: u.id,
          reviewerRole: u.roles[0],
          reviewerName: u.name,
        });

        if (reviewed.outcome === 'not_found') {
          throw new Problem(404, 'NOT_FOUND', '机构不存在');
        }
        if (reviewed.outcome === 'version_conflict') {
          throw new Problem(409, 'CONFLICT', '机构记录已被并发更新，请刷新后重试');
        }
        if (reviewed.outcome === 'illegal_transition') {
          throw new Problem(409, 'ILLEGAL_TRANSITION', '该机构已完成审核或处于终态，不能重复审核');
        }

        await this.recordAuditAllow(u, u.tenant_id, name, req.purpose, reviewed.institution.id, req.requestId, {
          approve: b.approve,
          to_status: reviewed.institution.status,
          prev_version: reviewed.log.prev_version,
          new_version: reviewed.log.new_version,
        });

        return {
          status: 200,
          body: projectReviewInstitution(reviewed.institution),
        };
      }

      // #56 GET /reports/region（真库聚合 + K<10 小样本抑制 + 零个体暴露）
      if (name === 'regionReport') {
        const u = await this.requireUser(name, account, req.purpose, undefined, req.requestId, tenantId);
        const ctx = this.ctxFor(u);
        const report = await this.repo.buildRegionReport(ctx);
        await this.recordAuditAllow(u, u.tenant_id, name, req.purpose, report.period, req.requestId);
        return {
          status: 200,
          body: report,
        };
      }

      // #114 GET /reports/region/document（真库生成带水印月度报告 + K<10 标注“样本不足”）
      if (name === 'regionDocument') {
        const u = await this.requireUser(name, account, req.purpose, undefined, req.requestId, tenantId);
        const ctx = this.ctxFor(u);
        const report = await this.repo.buildRegionReport(ctx);
        const doc = this.buildRegionDocumentFromReport(report, u.name, this.todayIsoDate());
        await this.recordAuditAllow(u, u.tenant_id, name, req.purpose, report.period, req.requestId);
        return {
          status: 200,
          body: doc,
        };
      }

      // #58 GET /tenants（严格限平台运营 operator 角色，保持 iam.tenant FORCE RLS 零松动）
      if (name === 'tenantList') {
        const u = await this.requireUser(name, account, req.purpose, undefined, req.requestId, tenantId);
        const ctx = this.ctxFor(u);
        const allowPlatformEnumeration = u.tenant_id === fixtures.TENANT_ID && !u.school_id;
        const tenants: Tenant[] = await this.repo.listTenants(ctx, { allowPlatformEnumeration });
        await this.recordAuditAllow(u, u.tenant_id, name, req.purpose, null, req.requestId, {
          count: tenants.length,
        });
        return {
          status: 200,
          body: tenants,
        };
      }

      // #104 POST /orgs/import/preview（纯校验零落库 + 严防跨校探测 403 + deny）
      if (name === 'rosterPreview') {
        const u = await this.requireUser(
          name,
          account,
          req.purpose,
          undefined,
          req.requestId,
          tenantId,
          [Role.schoolLeader],
        );
        const ctx = this.ctxFor(u);
        const parsed = parseZod(ExtendedRosterPreviewReq, req.body);
        const targetSchool = await this.resolveAndAssertRosterSchoolScope(
          ctx,
          u,
          parsed,
          name,
          req.purpose,
          req.requestId,
        );
        const { validRows, errors } = this.validateRosterRows(parsed.rows);
        const result: RosterResult = {
          total: parsed.rows.length,
          valid: validRows.length,
          errors,
        };

        await this.recordAuditAllow(u, u.tenant_id, name, req.purpose, targetSchool.id, req.requestId, {
          total: result.total,
          valid: result.valid,
          error_count: errors.length,
        });

        return {
          status: 200,
          body: result,
        };
      }

      // #105 POST /orgs/import/commit（事务内直写 directory_* + 保持 user.id === student_id + HMAC 零明文手机/学籍）
      if (name === 'rosterCommit') {
        const u = await this.requireUser(
          name,
          account,
          req.purpose,
          undefined,
          req.requestId,
          tenantId,
          [Role.schoolLeader],
        );
        const ctx = this.ctxFor(u);
        const parsed = parseZod(ExtendedRosterPreviewReq, req.body);
        const targetSchool = await this.resolveAndAssertRosterSchoolScope(
          ctx,
          u,
          parsed,
          name,
          req.purpose,
          req.requestId,
        );
        const { validRows, errors } = this.validateRosterRows(parsed.rows);

        const committed = await this.repo.commitRoster(ctx, {
          school: targetSchool,
          validRows,
          totalRows: parsed.rows.length,
          errors,
          operatorId: u.id,
          operatorRole: u.roles[0],
          operatorName: u.name,
          enforceSingleSchool: true,
        });

        await this.recordAuditAllow(u, u.tenant_id, name, req.purpose, committed.batch.id, req.requestId, {
          school_id: targetSchool.id,
          total: parsed.rows.length,
          valid: validRows.length,
          imported: committed.importedCount,
          error_count: errors.length,
        });

        const result: RosterResult = {
          total: parsed.rows.length,
          valid: validRows.length,
          errors,
          imported: committed.importedCount,
        };
        return {
          status: 200,
          body: result,
        };
      }

      // #106 GET /announcements（按全区/学校作用域 + 受众过滤，严禁跨校看到他校校内公告）
      if (name === 'announcementList') {
        const u = await this.requireUser(name, account, req.purpose, undefined, req.requestId, tenantId);
        const ctx = this.ctxFor(u);
        const all = await this.repo.listAnnouncements(ctx);

        const isRegionViewer = u.roles.includes(Role.operator) || u.roles.includes(Role.eduAdmin);
        const viewerSchoolIds = isRegionViewer ? new Set<string>() : await this.resolveViewerSchoolIds(ctx, u);

        const mine = u.roles.includes(Role.student)
          ? 'students'
          : u.roles.includes(Role.guardian)
            ? 'guardians'
            : 'teachers';
        const staff = mine === 'teachers';

        const visible = all
          .filter((a) => {
            const inSchoolScope =
              isRegionViewer ||
              a.scope === 'region' ||
              (a.scope === 'school' && a.school_id !== null && viewerSchoolIds.has(a.school_id));
            if (!inSchoolScope) return false;
            return staff || a.audience === 'all' || a.audience === mine;
          })
          .map((a) => projectAnnouncement(a));

        return {
          status: 200,
          body: visible,
        };
      }

      // #107 POST /announcements（强校验发布角色，校级角色严禁伪造全区或他校公告，触发受众通知）
      if (name === 'announcementCreate') {
        const u = await this.requireUser(name, account, req.purpose, undefined, req.requestId, tenantId);
        const ctx = this.ctxFor(u);
        const b = parseZod(ExtendedAnnouncementCreateReq, req.body);
        const trimmedTitle = b.title.trim();
        const trimmedBody = b.body.trim();
        if (trimmedTitle.length < 2 || !trimmedBody) {
          throw new Problem(422, 'VALIDATION_FAILED', '公告标题或正文不能为空');
        }

        const isRegionPublisher = u.roles.includes(Role.operator) || u.roles.includes(Role.eduAdmin);
        let scope: 'region' | 'school';
        let schoolId: string | null;

        if (!isRegionPublisher) {
          // 校级发布角色（school_leader）：必须绑定本校，严禁发布全区或跨校公告
          if (!u.school_id) {
            await this.recordAuditDeny(u, name, req.purpose, null, req.requestId, {
              reason: 'school_leader_missing_school_id',
            });
            throw new Problem(403, 'FORBIDDEN', '当前校级账号未绑定学校，不能发布公告');
          }
          if (b.scope === 'region') {
            await this.recordAuditDeny(u, name, req.purpose, 'region', req.requestId, {
              reason: 'school_leader_forbid_region_announcement',
            });
            throw new Problem(403, 'FORBIDDEN', '校级角色只能发布本校公告，不能发布全区公告');
          }
          if (b.school_id !== undefined && b.school_id !== u.school_id) {
            await this.recordAuditDeny(u, name, req.purpose, b.school_id ?? 'null', req.requestId, {
              reason: 'school_leader_forbid_cross_school_announcement',
            });
            throw new Problem(403, 'FORBIDDEN', '校级角色只能发布本校公告');
          }
          scope = 'school';
          schoolId = u.school_id;
        } else if (b.scope === 'school' || (b.school_id !== undefined && b.school_id !== null)) {
          if (!b.school_id) {
            throw new Problem(422, 'VALIDATION_FAILED', '校内公告必须指定所属 school_id');
          }
          const sch = await this.directory.findSchoolOrg(ctx, b.school_id);
          if (!sch) {
            throw new Problem(404, 'NOT_FOUND', '指定的学校不存在');
          }
          scope = 'school';
          schoolId = sch.id;
        } else {
          scope = 'region';
          schoolId = null;
        }

        const effectiveAudience = b.audience ?? 'all';
        const created = await this.repo.createAnnouncement(ctx, {
          scope,
          schoolId,
          audience: effectiveAudience,
          title: trimmedTitle,
          body: trimmedBody,
          authorId: u.id,
          authorName: u.name,
        });

        // 触发站内通知（校内公告严格限定通知本校师生/家长，预聚合监护人 ID Set 避免 N+1 查询，绝不外溢跨校）
        const allUsers = await this.directory.listAllUsers(ctx);
        const scopedStudents = await this.directory.listStudents(ctx, schoolId ? { schoolId } : {});
        const schoolGuardianIds = new Set<string>();
        if (
          schoolId &&
          this.deps.guardianUserIdsFor &&
          (effectiveAudience === 'all' || effectiveAudience === 'guardians')
        ) {
          for (const s of scopedStudents) {
            const gIds = await this.deps.guardianUserIdsFor(ctx, s.id);
            for (const gid of gIds) {
              schoolGuardianIds.add(gid);
            }
          }
        }
        const recipientIds = new Set<string>();

        for (const usr of allUsers) {
          if (schoolId) {
            if (usr.roles.includes(Role.guardian)) {
              if (!schoolGuardianIds.has(usr.id) && usr.school_id !== schoolId) continue;
            } else if (usr.school_id !== schoolId) {
              continue;
            }
          }

          const matchesAudience =
            effectiveAudience === 'all' ||
            (effectiveAudience === 'students' && usr.roles.includes(Role.student)) ||
            (effectiveAudience === 'guardians' && usr.roles.includes(Role.guardian)) ||
            (effectiveAudience === 'teachers' &&
              !usr.roles.includes(Role.student) &&
              !usr.roles.includes(Role.guardian));

          if (matchesAudience) {
            recipientIds.add(usr.id);
          }
        }

        if (effectiveAudience === 'all' || effectiveAudience === 'students') {
          for (const s of scopedStudents) {
            recipientIds.add(s.id);
          }
        }

        if (recipientIds.size > 0) {
          await this.notifications.notify(
            ctx,
            [...recipientIds],
            'system',
            created.title,
            created.body.slice(0, 60),
            { page: 'announcements', id: created.id },
          );
        }

        await this.recordAuditAllow(u, u.tenant_id, name, req.purpose, created.id, req.requestId, {
          scope: created.scope,
          school_id: created.school_id,
          audience: created.audience,
        });

        return {
          status: 201,
          body: projectAnnouncement(created),
        };
      }

      throw new Problem(404, 'NOT_FOUND', `未知治理与名册路由：${name}`);
    } catch (error) {
      return handleServiceError(error, req.requestId);
    }
  }
}
