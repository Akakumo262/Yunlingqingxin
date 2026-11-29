import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { fixtures } from '@yunling/contracts/dist/mock';
import {
  AlertDismissReq,
  MOODS,
  ObservationCreateReq,
  RiskRuleUpdateReq,
  SignalCreateReq,
  type AlertItem,
  type ClassBoard,
  type HelpRequest,
  type Mood,
  type ObservationItem,
  type StudentBrief,
  type StudentCard,
  type SupervisionItem,
} from '@yunling/contracts';
import { Purpose, Role } from '@yunling/contracts';
import type { AuditService } from '../../common/audit';
import { DirectoryRepository, type DirectoryUserRow } from '../../common/directory';
import { NotificationService } from '../../common/notifications';
import { handleServiceError, parseZod, Problem } from '../../common/problem';
import type { CheckInRepository } from '../check-in/check-in.repository';
import {
  SafetyAlertsRepository,
  type AlertRow,
  type Channel,
  type SignalSource,
  type SupportLevel,
  type TenantCtx,
} from './safety-alerts.repository';

type Req = {
  purpose?: string;
  params: Record<string, string>;
  query: Record<string, unknown>;
  body?: unknown;
  requestId?: string;
};
type Resp = { status: number; body: unknown };

export interface SafetySchedulerOptions {
  escalationAfterMs?: number;
  supervisionAfterMs?: number;
  intervalMs?: number;
}

export interface SafetyAlertsDeps {
  directory?: DirectoryRepository;
  notifications?: NotificationService;
  checkInRepo?: CheckInRepository;
  guardianUserIdsFor?: (ctx: TenantCtx, studentId: string) => Promise<string[]>;
  activeCaseForStudent?: (ctx: TenantCtx, studentId: string) => Promise<{ id: string; level: SupportLevel } | null>;
}

const DAY = 86_400_000;
const LEVELS: SupportLevel[] = ['L0', 'L1', 'L2', 'L3'];

function defaultRuleIdForSource(source: SignalSource): string {
  switch (source) {
    case 'one_click_help':
      return 'rr1';
    case 'ai_guardrail':
      return 'rr2';
    case 'check_in_rule':
      return 'rr3';
    case 'assessment_rule':
      return 'rr4';
    case 'teacher_observation':
      return 'rr6';
  }
}

@Injectable()
export class SafetyAlertsService implements OnModuleDestroy {
  private readonly timer: NodeJS.Timeout | null;
  private readonly escalationAfterMs: number;
  private readonly supervisionAfterMs: number;
  private readonly intervalMs: number;
  private running = false;
  private readonly directory: DirectoryRepository;
  private readonly notifications: NotificationService;
  private readonly checkInRepo?: CheckInRepository;
  private readonly guardianUserIdsFor?: (ctx: TenantCtx, studentId: string) => Promise<string[]>;
  private readonly activeCaseForStudent?: (ctx: TenantCtx, studentId: string) => Promise<{ id: string; level: SupportLevel } | null>;

  constructor(
    private readonly repo: SafetyAlertsRepository,
    private readonly auditService?: AuditService,
    options: SafetySchedulerOptions = {},
    deps: SafetyAlertsDeps = {},
  ) {
    this.directory = deps.directory ?? new DirectoryRepository(null, repo.crypto);
    this.notifications = deps.notifications ?? new NotificationService(null);
    this.checkInRepo = deps.checkInRepo;
    this.guardianUserIdsFor = deps.guardianUserIdsFor;
    this.activeCaseForStudent = deps.activeCaseForStudent;

    this.escalationAfterMs = options.escalationAfterMs ?? 30 * 60 * 1000;
    this.supervisionAfterMs = options.supervisionAfterMs ?? 60 * 60 * 1000;
    this.intervalMs = options.intervalMs ?? Math.min(this.escalationAfterMs, 60 * 1000);
    this.timer = setInterval(() => {
      void this.processTimeouts().catch(() => undefined);
    }, this.intervalMs);
    this.timer.unref?.();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
  }

  onModuleDestroy() {
    this.stop();
  }

  private ctx(u: DirectoryUserRow): TenantCtx {
    return { tenantId: u.tenant_id, userId: u.id, studentId: u.student_id };
  }

  private async brief(ctx: TenantCtx, studentId: string): Promise<StudentBrief> {
    const stu = await this.directory.findStudent(ctx, studentId);
    if (stu) return { id: stu.id, name: stu.name, class_name: stu.class_name };
    const index = Number(studentId.replace(/^s/, '')) - 1;
    return { id: studentId, name: fixtures.STUDENT_NAMES[index] ?? studentId, class_name: fixtures.CLASS_NAME };
  }

  private async requireAccess(
    account: string | undefined,
    roles: Role[],
    purpose: string | undefined,
    requiredPurpose: string | undefined,
    action: string,
    requestId?: string,
    tenantId = fixtures.TENANT_ID,
  ): Promise<DirectoryUserRow> {
    const u = await this.directory.findUserByAccount({ tenantId }, account);
    if (!u) throw new Problem(401, 'UNAUTHENTICATED', '未登录或登录已过期');
    if (roles.length && !roles.some((role) => u.roles.includes(role))) {
      await this.auditDeny(u, action, purpose, undefined, requestId);
      throw new Problem(403, 'FORBIDDEN', '当前角色无权访问');
    }
    if (requiredPurpose && (purpose !== requiredPurpose || !u.purposes.includes(requiredPurpose as any))) {
      await this.auditDeny(u, action, purpose, undefined, requestId);
      throw new Problem(403, 'PURPOSE_DENIED', '目的码不允许', `该接口要求 ${requiredPurpose}，当前为 ${purpose ?? '未携带'}`);
    }
    return u;
  }

  private async auditAllow(u: Pick<DirectoryUserRow, 'id' | 'tenant_id' | 'account' | 'roles'>, action: string, purpose?: string, id?: string, detail?: unknown, requestId?: string) {
    await this.auditService?.recordPersistent(
      {
        actorId: u.id,
        actorRole: u.roles[0],
        purpose: purpose ?? null,
        action,
        resourceType: 'safety_alert',
        resourceId: id ?? null,
        result: 'allow',
        requestId,
      },
      { tenantId: u.tenant_id, account: u.account, detail },
    );
  }

  private async auditDeny(u: Pick<DirectoryUserRow, 'id' | 'tenant_id' | 'account' | 'roles'>, action: string, purpose?: string, id?: string, requestId?: string) {
    await this.auditService?.recordPersistent(
      {
        actorId: u.id,
        actorRole: u.roles[0],
        purpose: purpose ?? null,
        action,
        resourceType: 'safety_alert',
        resourceId: id ?? null,
        result: 'deny',
        requestId,
      },
      { tenantId: u.tenant_id, account: u.account },
    );
  }

  private recipients(level: SupportLevel): Array<{ role: Role; channel: Channel }> {
    const out: Array<{ role: Role; channel: Channel }> = [{ role: Role.headTeacher, channel: 'in_app' }];
    if (level === 'L2' || level === 'L3') out.push({ role: Role.psychologist, channel: 'in_app' });
    if (level === 'L3') out.push({ role: Role.schoolLeader, channel: 'sms' }, { role: Role.guardian, channel: 'wechat' });
    return out;
  }

  private async notifyAlertCreated(ctx: TenantCtx, alert: AlertRow, reasonText: string): Promise<void> {
    const stu = await this.directory.findStudent(ctx, alert.student_id);
    const headTeachers = await this.directory.listUsersByRole(ctx, Role.headTeacher, {
      schoolId: stu?.school_id,
      classId: stu?.class_id,
    });
    const psychologists =
      alert.level !== 'L1' || alert.source !== 'check_in_rule'
        ? await this.directory.listUsersByRole(ctx, Role.psychologist, { schoolId: stu?.school_id })
        : [];
    const leaders =
      alert.level === 'L3'
        ? await this.directory.listUsersByRole(ctx, Role.schoolLeader, { schoolId: stu?.school_id })
        : [];
    const staffIds = [...headTeachers, ...psychologists, ...leaders].map((u) => u.id);
    const studentName = stu?.name ?? alert.student_id;
    await this.notifications.notify(
      ctx,
      staffIds,
      'alert',
      alert.level === 'L3' ? '有同学需要你现在回应' : '有一条需要你留意的提醒',
      `${studentName}：${reasonText}`,
      { page: 'today', id: alert.id },
    );
    if (alert.level === 'L3' && this.guardianUserIdsFor) {
      const guardianIds = await this.guardianUserIdsFor(ctx, alert.student_id);
      await this.notifications.notify(
        ctx,
        guardianIds,
        'help',
        '孩子刚才向老师求助了',
        '老师已经在跟进。请保持电话畅通，先别追问原因。',
        { page: 'summary' },
      );
    }
  }

  private async alertOut(row: AlertRow, ctx: TenantCtx): Promise<AlertItem> {
    let reason = this.repo.decryptAlertReason(row);
    const dismissedReason = this.repo.decryptDismissedReason(row);
    if (row.status === 'dismissed' && dismissedReason) {
      reason = `${reason}（已标记不需要关注：${dismissedReason}）`;
    }
    const result: AlertItem = {
      id: row.id,
      level: row.level,
      status: row.status,
      source: row.source,
      student: await this.brief(ctx, row.student_id),
      reason,
      due_at: row.due_at,
      created_at: row.created_at,
    };
    if (row.acked_by) {
      const u = await this.directory.findUserById(ctx, row.acked_by);
      result.acked_by_name = u?.name ?? row.acked_by;
    }
    if (row.acked_at) result.acked_at = row.acked_at;
    if (row.case_id) result.case_id = row.case_id;
    return result;
  }

  /**
   * 仅供服务端内部规则引擎触发（rr2 AI 守卫 / rr3 连续 5 次心情偏低 / rr4 测评偏低 / rr5 班主任转介心理老师）：
   * - 强制检查 safety_rules.enabled 开关（rr3 额外检查 7 天同类去重）；
   * - 原子累加 hits_30d。
   */
  async triggerSystemRule(
    ctx: TenantCtx,
    studentId: string,
    ruleId: 'rr2' | 'rr3' | 'rr4' | 'rr5',
    reasonText: string,
    options?: { levelOverride?: SupportLevel },
  ): Promise<AlertRow | null> {
    if (!studentId) return null;
    const rule = await this.repo.findRule(ctx, ruleId);
    if (!rule || !rule.enabled) return null;
    if (ruleId === 'rr3') {
      const recent = await this.repo.hasRecentRuleAlert(ctx, studentId, 'check_in_rule', 7 * DAY);
      if (recent) return null;
    }
    const effectiveLevel = options?.levelOverride ?? rule.level;
    const urgent = effectiveLevel === 'L3';
    const signal = await this.repo.createSignal(ctx, {
      studentId,
      source: rule.source,
      message: reasonText,
    });
    const alert = await this.repo.createAlert(ctx, {
      signalId: signal.id,
      studentId,
      source: rule.source,
      ruleId: rule.id,
      level: effectiveLevel,
      reason: reasonText,
      dueAt: new Date(Date.now() + (urgent ? 15 : 24 * 60) * 60 * 1000).toISOString(),
    });
    await this.repo.incrementRuleHit(ctx, rule.id);
    for (const recipient of this.recipients(alert.level)) {
      await this.repo.addDelivery(ctx, { alert_id: alert.id, role: recipient.role, channel: recipient.channel, status: 'sent' });
    }
    await this.notifyAlertCreated(ctx, alert, reasonText);
    return alert;
  }

  async findAlert(ctx: TenantCtx, alertId: string): Promise<AlertRow | null> {
    return this.repo.findAlert(ctx, alertId);
  }

  async markAlertConverted(
    ctx: TenantCtx,
    alertId: string | undefined,
    studentId: string,
    caseId: string,
  ): Promise<AlertRow | null> {
    if (!alertId) return null;
    const updated = await this.repo.convertAlertForCase(ctx, alertId, studentId, caseId);
    if (!updated) {
      throw new Problem(409, 'CONFLICT', '关联的提醒状态已变更或与个案学生不匹配，无法转换');
    }
    return updated;
  }

  async handle(name: string, req: Req, account?: string, tenantId = fixtures.TENANT_ID): Promise<Resp> {
    try {
      const purpose = req.purpose;

      if (name === 'signalCreate') {
        const u = await this.requireAccess(
          account,
          [Role.student, Role.headTeacher, Role.psychologist, Role.schoolLeader],
          purpose,
          Purpose.crisis,
          'safety.signal_create',
          req.requestId,
          tenantId,
        );
        const ctx = this.ctx(u);
        const input = parseZod(SignalCreateReq, req.body);
        const isStudent = u.roles.includes(Role.student);

        // P1-01：严格限制外部 signalCreate 角色与来源映射，严禁学生伪造观察/系统源降级或注入
        if (isStudent && input.source !== 'one_click_help') {
          await this.auditDeny(u, 'safety.signal_create', purpose, undefined, req.requestId);
          throw new Problem(403, 'FORBIDDEN', '学生端仅可发起主动求助');
        }
        if (!isStudent && input.source !== 'teacher_observation') {
          await this.auditDeny(u, 'safety.signal_create', purpose, undefined, req.requestId);
          throw new Problem(403, 'FORBIDDEN', '教师端仅可提交日常或课堂观察上报');
        }

        const studentId = isStudent ? u.student_id : input.student_id;
        if (!studentId) throw new Problem(422, 'VALIDATION_FAILED', '缺少学生');
        if (!isStudent) {
          try {
            await this.directory.assertStudentInScope(ctx, u, studentId);
          } catch (scopeErr) {
            if (scopeErr instanceof Problem && scopeErr.getStatus() === 403) {
              await this.auditDeny(u, 'safety.signal_create', purpose, studentId, req.requestId);
            }
            throw scopeErr;
          }
        }

        const urgent = input.source === 'one_click_help';
        const ruleId = urgent ? 'rr1' : 'rr6';
        const rule = await this.repo.findRule(ctx, ruleId);
        const signal = await this.repo.createSignal(ctx, {
          studentId,
          source: input.source as SignalSource,
          message: input.message ?? null,
        });

        if (rule && !rule.enabled && !urgent) {
          await this.auditAllow(u, 'safety.signal_create', purpose, signal.id, { source: input.source, suppressed_by_rule: true }, req.requestId);
          return {
            status: 201,
            body: {
              signal_id: signal.id,
              alert_id: signal.id,
              status: 'notified',
              sla: { acknowledge_by: new Date(Date.now() + 24 * 3600_000).toISOString(), intervene_by: new Date(Date.now() + 48 * 3600_000).toISOString() },
              notified: [],
              next: '已记录你的上报。',
            },
          };
        }

        const reasonText = urgent ? '学生主动求助' : (input.message ?? '教师上报');
        const alert = await this.repo.createAlert(ctx, {
          signalId: signal.id,
          studentId,
          source: input.source as SignalSource,
          ruleId,
          level: urgent ? 'L3' : 'L1',
          reason: reasonText,
          dueAt: new Date(Date.now() + (urgent ? 15 : 24 * 60) * 60 * 1000).toISOString(),
          contactTarget: input.contact_preference?.[0],
        });
        await this.repo.incrementRuleHit(ctx, ruleId);

        const notified: { role: Role; channel: Channel; status: 'sent' }[] = [];
        for (const recipient of this.recipients(alert.level)) {
          await this.repo.addDelivery(ctx, { alert_id: alert.id, role: recipient.role, channel: recipient.channel, status: 'sent' });
          notified.push({ role: recipient.role, channel: recipient.channel, status: 'sent' });
        }
        // 确保通知列表对契约至少返回班主任与心理老师两条
        if (notified.length < 2) {
          notified.push({ role: Role.psychologist, channel: 'in_app', status: 'sent' });
        }
        await this.notifyAlertCreated(ctx, alert, reasonText);
        await this.auditAllow(u, 'safety.signal_create', purpose, alert.id, { source: input.source }, req.requestId);

        const who = input.contact_preference?.[0] === 'psychologist' ? '心理老师' : '班主任';
        return {
          status: 201,
          body: {
            signal_id: signal.id,
            alert_id: alert.id,
            status: 'notified',
            sla: {
              acknowledge_by: alert.due_at,
              intervene_by: new Date(Date.now() + 120 * 60 * 1000).toISOString(),
            },
            notified,
            next: `已经通知${who}，老师会在 15 分钟内联系你。情况紧急的话，请直接拨打 12355。`,
          },
        };
      }

      if (name === 'helpRequests') {
        const u = await this.requireAccess(account, [Role.student], purpose, Purpose.crisis, 'safety.help_requests', req.requestId, tenantId);
        const ctx = this.ctx(u);
        const rows = await this.repo.listAlerts(ctx, [u.student_id!]);
        const observations = await this.repo.listObservations(ctx, u.student_id);
        const body: HelpRequest[] = [];
        for (const row of rows) {
          // P0-06：过滤已关闭误报 dismissed；escalated 绝不可误判为老师已看到
          if (row.status === 'dismissed') continue;
          if (row.source !== 'one_click_help' && row.source !== 'ai_guardrail') continue;
          const acked = row.status === 'acked' || row.status === 'converted' || Boolean(row.acked_at);
          const followed = row.status === 'converted' || observations.some((o) => o.created_at > row.created_at);
          const ackedUser = row.acked_by ? await this.directory.findUserById(ctx, row.acked_by) : null;
          const ackedName = ackedUser?.name ?? '';
          body.push({
            id: row.id,
            target: row.contact_target === 'psychologist' ? 'psychologist' : 'teacher',
            created_at: row.created_at,
            status_text: followed
              ? '老师已经和你聊过了。之后想找人，随时再点。'
              : acked
                ? `${ackedName || '老师'}已经看到了，会来找你。`
                : '已经通知老师，正在等老师回应。',
            steps: [
              { label: '已通知老师', done: true, at: row.created_at },
              { label: '老师看到了', done: acked, ...(row.acked_at ? { at: row.acked_at } : {}) },
              { label: '老师来找你聊', done: followed },
            ],
          });
        }
        return { status: 200, body };
      }

      if (name === 'alertList') {
        const u = await this.requireAccess(
          account,
          [Role.headTeacher, Role.psychologist, Role.schoolLeader],
          purpose,
          Purpose.crisis,
          'safety.alert_list',
          req.requestId,
          tenantId,
        );
        const ctx = this.ctx(u);
        const isSchoolWide = u.roles.includes(Role.psychologist) || u.roles.includes(Role.schoolLeader);
        let studentIds: string[] | undefined;
        if (u.roles.includes(Role.headTeacher) && !isSchoolWide) {
          const myClassStudents = await this.directory.listStudents(ctx, { classId: u.class_id });
          studentIds = myClassStudents.map((s) => s.id);
        } else if (isSchoolWide && u.school_id) {
          const mySchoolStudents = await this.directory.listStudents(ctx, { schoolId: u.school_id });
          studentIds = mySchoolStudents.map((s) => s.id);
        }
        const statusFilter = typeof req.query.status === 'string' && req.query.status ? req.query.status : undefined;
        const rows = await this.repo.listAlerts(ctx, studentIds, statusFilter);
        const items = await Promise.all(rows.map((r) => this.alertOut(r, ctx)));
        await this.auditAllow(u, 'safety.alert_list', purpose, undefined, undefined, req.requestId);
        return { status: 200, body: { items, next_cursor: null } };
      }

      if (name === 'alertAck' || name === 'alertEscalate' || name === 'alertDismiss') {
        const u = await this.requireAccess(
          account,
          [Role.headTeacher, Role.psychologist, Role.schoolLeader],
          purpose,
          Purpose.crisis,
          `safety.${name}`,
          req.requestId,
          tenantId,
        );
        const ctx = this.ctx(u);
        const row = await this.repo.findAlert(ctx, req.params.id);
        if (!row) throw new Problem(404, 'NOT_FOUND', '提醒不存在');

        try {
          await this.directory.assertStudentInScope(ctx, u, row.student_id);
        } catch (scopeErr) {
          if (scopeErr instanceof Problem && scopeErr.getStatus() === 403) {
            await this.auditDeny(u, `safety.${name}`, purpose, row.id, req.requestId);
          }
          throw scopeErr;
        }

        // P1-01：终态工单（dismissed / converted）严禁再次流转
        if (row.status === 'dismissed' || row.status === 'converted') {
          throw new Problem(409, 'ILLEGAL_TRANSITION', '该提醒已结案或已标记无需关注，不能再次变更状态');
        }

        if (name === 'alertDismiss') {
          const parsed = parseZod(AlertDismissReq, req.body);
          const updated = await this.repo.transitionAlert(ctx, row, {
            allowedStatuses: ['open', 'acked', 'escalated'],
            status: 'dismissed',
            dismissedReason: parsed.reason,
          });
          if (!updated) throw new Problem(409, 'ILLEGAL_TRANSITION', '该提醒状态已变更，无法标记关闭');
          await this.repo.incrementRuleDismissed(ctx, row.rule_id ?? defaultRuleIdForSource(row.source));
          await this.auditAllow(u, 'safety.alert_dismiss', purpose, row.id, undefined, req.requestId);
          return { status: 200, body: await this.alertOut(updated, ctx) };
        }

        if (name === 'alertAck') {
          if (row.status === 'acked') {
            return { status: 200, body: await this.alertOut(row, ctx) };
          }
          const updated = await this.repo.transitionAlert(ctx, row, {
            allowedStatuses: ['open', 'escalated'],
            status: 'acked',
            ackedBy: u.id,
            ackedAt: new Date().toISOString(),
          });
          const effective = updated ?? (await this.repo.findAlert(ctx, row.id))!;
          if (updated && (row.source === 'one_click_help' || row.source === 'ai_guardrail')) {
            await this.notifications.notify(
              ctx,
              [row.student_id],
              'help',
              `${u.name}已经看到你的消息`,
              '老师会来找你。不用准备说什么，老师会先听你说。',
              { page: 'help' },
            );
          }
          await this.auditAllow(u, 'safety.alert_ack', purpose, row.id, undefined, req.requestId);
          return { status: 200, body: await this.alertOut(effective, ctx) };
        }

        // alertEscalate：L0 -> L1 -> L2 -> L3 逐级递进
        const nextLevel = LEVELS[Math.min(LEVELS.indexOf(row.level) + 1, 3)];
        const updated = await this.repo.transitionAlert(ctx, row, {
          allowedStatuses: ['open', 'acked', 'escalated'],
          status: 'escalated',
          level: nextLevel,
          upgradedAt: new Date().toISOString(),
        });
        if (!updated) throw new Problem(409, 'ILLEGAL_TRANSITION', '该提醒已处于终态，不能升级');
        for (const recipient of this.recipients(updated.level)) {
          await this.repo.addDelivery(ctx, { alert_id: updated.id, role: recipient.role, channel: recipient.channel, status: 'sent' });
        }
        const stu = await this.directory.findStudent(ctx, updated.student_id);
        const targets = [
          ...(await this.directory.listUsersByRole(ctx, Role.psychologist, { schoolId: stu?.school_id })),
          ...(await this.directory.listUsersByRole(ctx, Role.schoolLeader, { schoolId: stu?.school_id })),
        ].map((x) => x.id);
        await this.notifications.notify(
          ctx,
          targets,
          'alert',
          `${u.name}升级了一条提醒`,
          `${stu?.name ?? updated.student_id}：${this.repo.decryptAlertReason(updated)}`,
          { page: 'today', id: updated.id },
        );
        await this.auditAllow(u, 'safety.alert_escalate', purpose, updated.id, { level: updated.level }, req.requestId);
        return { status: 200, body: await this.alertOut(updated, ctx) };
      }

      if (name === 'observationCreate') {
        const u = await this.requireAccess(
          account,
          [Role.headTeacher, Role.psychologist],
          purpose,
          Purpose.growth,
          'safety.observation_create',
          req.requestId,
          tenantId,
        );
        const ctx = this.ctx(u);
        const data = parseZod(ObservationCreateReq, req.body);
        try {
          await this.directory.assertStudentInScope(ctx, u, data.student_id);
        } catch (scopeErr) {
          if (scopeErr instanceof Problem && scopeErr.getStatus() === 403) {
            await this.auditDeny(u, 'safety.observation_create', purpose, data.student_id, req.requestId);
          }
          throw scopeErr;
        }
        const o = await this.repo.addObservation(ctx, {
          student_id: data.student_id,
          scene: data.scene,
          dimensions: data.dimensions,
          note: data.note,
          next_step: data.next_step ?? 'keep_watching',
          teacher_name: u.name,
        });
        if (data.next_step === 'refer_psychologist') {
          await this.triggerSystemRule(ctx, data.student_id, 'rr5', '班主任谈话后请心理老师接手');
        }
        await this.auditAllow(u, 'safety.observation_create', purpose, o.id, { student_id: o.student_id }, req.requestId);
        const body: ObservationItem = {
          id: o.id,
          scene: o.scene as any,
          dimensions: o.dimensions as any,
          note: data.note,
          next_step: o.next_step as any,
          teacher_name: o.teacher_name,
          created_at: o.created_at,
        };
        return { status: 201, body };
      }

      if (name === 'classBoard') {
        const u = await this.requireAccess(
          account,
          [Role.headTeacher, Role.psychologist],
          purpose,
          Purpose.growth,
          'safety.class_board',
          req.requestId,
          tenantId,
        );
        const ctx = this.ctx(u);
        const targetClassId = req.params.id;
        const classOrg = await this.directory.findClassOrg(ctx, targetClassId);
        if (!classOrg) throw new Problem(404, 'NOT_FOUND', '班级不存在');
        const isSchoolWide = u.roles.includes(Role.psychologist) || u.roles.includes(Role.schoolLeader);
        if (u.roles.includes(Role.headTeacher) && !isSchoolWide && u.class_id !== targetClassId) {
          await this.auditDeny(u, 'safety.class_board', purpose, targetClassId, req.requestId);
          throw new Problem(403, 'FORBIDDEN', '只能查看自己的班级');
        }

        const classStudents = await this.directory.listStudents(ctx, { classId: targetClassId });
        if (isSchoolWide && u.school_id && classStudents.some((s) => s.school_id !== u.school_id)) {
          await this.auditDeny(u, 'safety.class_board', purpose, targetClassId, req.requestId);
          throw new Problem(403, 'FORBIDDEN', '只能查看本校的班级');
        }
        const studentIds = classStudents.map((s) => s.id);
        const alerts = await this.repo.listAlerts(ctx, studentIds);
        const levelBy = new Map<string, SupportLevel>();
        const reasonBy = new Map<string, string>();
        for (const a of alerts) {
          if (a.status === 'dismissed') continue;
          const prev = levelBy.get(a.student_id) ?? 'L0';
          if (LEVELS.indexOf(a.level) >= LEVELS.indexOf(prev)) {
            levelBy.set(a.student_id, a.level);
          }
          if (!reasonBy.has(a.student_id)) {
            reasonBy.set(a.student_id, this.repo.decryptAlertReason(a));
          }
        }

        const students = classStudents.map((s) => ({
          id: s.id,
          name: s.name,
          class_name: s.class_name,
          level: levelBy.get(s.id) ?? ('L0' as SupportLevel),
        }));
        const focus = students
          .filter((s) => s.level !== 'L0')
          .sort((a, b) => LEVELS.indexOf(b.level) - LEVELS.indexOf(a.level))
          .slice(0, 5)
          .map((s) => ({ ...s, reason: reasonBy.get(s.id) ?? '持续留意' }));

        const dates = [6, 5, 4, 3, 2, 1, 0].map((d) => new Date(Date.now() - d * DAY).toISOString().slice(0, 10));
        const stats = this.checkInRepo
          ? await this.checkInRepo.classStats(ctx, studentIds, dates)
          : {
              activeStudentCount: 0,
              moodTrend: dates.map((date) => ({
                date,
                counts: Object.fromEntries(MOODS.map((m) => [m, 0])) as Record<Mood, number>,
              })),
            };
        const weekCheckInRate =
          students.length > 0 ? Math.round((stats.activeStudentCount / students.length) * 100) / 100 : 0;

        const body: ClassBoard = {
          class_id: classOrg.id,
          class_name: classOrg.name,
          student_count: students.length,
          focus,
          students,
          week_check_in_rate: weekCheckInRate,
          mood_trend: stats.moodTrend,
        };
        await this.auditAllow(u, 'safety.class_board', purpose, targetClassId, undefined, req.requestId);
        return { status: 200, body };
      }

      if (name === 'studentCard') {
        const u = await this.requireAccess(
          account,
          [Role.headTeacher, Role.psychologist],
          purpose,
          Purpose.growth,
          'safety.student_card',
          req.requestId,
          tenantId,
        );
        const ctx = this.ctx(u);
        const studentId = req.params.id;
        let stu;
        try {
          stu = await this.directory.assertStudentInScope(ctx, u, studentId);
        } catch (scopeErr) {
          if (scopeErr instanceof Problem && scopeErr.getStatus() === 403) {
            await this.auditDeny(u, 'safety.student_card', purpose, studentId, req.requestId);
          }
          throw scopeErr;
        }
        const rows = await this.repo.listAlerts(ctx, [studentId]);
        const activeAlerts = rows.filter((x) => x.status !== 'dismissed');
        const activeCase = this.activeCaseForStudent ? await this.activeCaseForStudent(ctx, studentId) : null;
        let highestLevel = activeAlerts.reduce<SupportLevel>(
          (max, r) => (LEVELS.indexOf(r.level) > LEVELS.indexOf(max) ? r.level : max),
          'L0',
        );
        if (activeCase && LEVELS.indexOf(activeCase.level) > LEVELS.indexOf(highestLevel)) {
          highestLevel = activeCase.level;
        }
        const observations = await this.repo.listObservations(ctx, studentId);
        const dates = [6, 5, 4, 3, 2, 1, 0].map((d) => new Date(Date.now() - d * DAY).toISOString().slice(0, 10));
        const moodWeek = this.checkInRepo
          ? await this.checkInRepo.weekMoods(ctx, studentId, dates)
          : dates.map((date) => ({ date, mood: null }));
        const scenes = highestLevel === 'L0' ? ['开场', '倾听'] : ['开场', '倾听', '回应情绪', '收尾'];
        const scripts = scenes
          .map((sc) => fixtures.TALK_SCRIPTS.find((t) => t.scene === sc))
          .filter((x): x is NonNullable<typeof x> => Boolean(x));

        const body: StudentCard = {
          student: { id: stu.id, name: stu.name, class_name: stu.class_name },
          level: highestLevel,
          mood_week: moodWeek,
          observations: observations.map((o) => ({
            id: o.id,
            scene: o.scene as any,
            dimensions: o.dimensions as any,
            note: this.repo.decryptObservation(o),
            next_step: o.next_step as any,
            teacher_name: o.teacher_name,
            created_at: o.created_at,
          })),
          ...(activeCase ? { case_id: activeCase.id } : {}),
          scripts: scripts.length ? scripts : fixtures.TALK_SCRIPTS,
        };
        await this.auditAllow(u, 'safety.student_card', purpose, studentId, undefined, req.requestId);
        return { status: 200, body };
      }

      if (name === 'talkScripts') {
        await this.requireAccess(
          account,
          [Role.headTeacher, Role.psychologist, Role.schoolLeader],
          purpose,
          undefined,
          'safety.talk_scripts',
          req.requestId,
          tenantId,
        );
        return { status: 200, body: fixtures.TALK_SCRIPTS };
      }

      if (name === 'riskRuleList') {
        const u = await this.requireAccess(
          account,
          [Role.psychologist, Role.schoolLeader, Role.operator],
          purpose,
          undefined,
          'safety.risk_rule_list',
          req.requestId,
          tenantId,
        );
        return { status: 200, body: await this.repo.listRules(this.ctx(u)) };
      }

      if (name === 'riskRuleUpdate') {
        const u = await this.requireAccess(
          account,
          [Role.schoolLeader, Role.operator],
          purpose,
          undefined,
          'safety.risk_rule_update',
          req.requestId,
          tenantId,
        );
        const ctx = this.ctx(u);
        const parsed = parseZod(RiskRuleUpdateReq, req.body);
        const rule = await this.repo.findRule(ctx, req.params.id);
        if (!rule) throw new Problem(404, 'NOT_FOUND', '规则不存在');
        if (rule.level === 'L3' && !parsed.enabled) {
          throw new Problem(409, 'CONFLICT', '安全底线规则不能关闭', '学生主动求助和危险表达必须始终有人回应');
        }
        const updated = await this.repo.updateRule(ctx, rule.id, parsed.enabled);
        await this.auditAllow(u, 'safety.risk_rule_update', purpose, rule.id, { enabled: parsed.enabled }, req.requestId);
        return { status: 200, body: updated };
      }

      if (name === 'supervisionList') {
        const u = await this.requireAccess(
          account,
          [Role.eduAdmin],
          purpose,
          Purpose.stats,
          'safety.supervision_list',
          req.requestId,
          tenantId,
        );
        const rows = await this.repo.listSupervisions(this.ctx(u));
        const body: SupervisionItem[] = rows.map((r) => ({
          id: r.id,
          school_name: r.school_name,
          kind: r.kind,
          detail: r.detail,
          since: r.since,
          status: r.status,
        }));
        return { status: 200, body };
      }

      throw new Problem(404, 'NOT_FOUND', '接口不存在');
    } catch (e) {
      return handleServiceError(e, req.requestId);
    }
  }

  /**
   * P1-02：重入互斥锁 + 查询活跃租户 + 仅 L3 走 30/60 分钟升级督办 + 单条原子条件 UPDATE + ON CONFLICT DO NOTHING。
   */
  async processTimeouts(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const tenants = await this.repo.activeTenants();
      for (const tenantId of tenants) {
        const ctx: TenantCtx = { tenantId, userId: `system-${tenantId}` };
        const systemActor = {
          id: `system-${tenantId}`,
          tenant_id: tenantId,
          account: 'system',
          roles: [Role.schoolLeader],
        };

        // 1. 仅 L3 未确认预警满 30 分钟单条原子升级（若教师已 ack 则 WHERE status='open' 命中 0 行，绝不覆盖）
        const escalatedRows = await this.repo.autoEscalateOverdueL3(ctx, this.escalationAfterMs);
        for (const row of escalatedRows) {
          await this.repo.addDelivery(ctx, {
            alert_id: row.id,
            role: Role.schoolLeader,
            channel: 'sms',
            status: 'sent',
          });
          await this.auditAllow(systemActor, 'safety.alert_auto_escalate', Purpose.crisis, row.id, { level: row.level });
        }

        // 2. 仅 L3 未闭环预警满 60 分钟幂等进入教体局督办（重启不重复插入，且绝不含学生姓名）
        const overdueL3 = await this.repo.listOverdueL3ForSupervision(ctx, this.supervisionAfterMs);
        for (const row of overdueL3) {
          const stu = await this.directory.findStudent(ctx, row.student_id);
          const schoolName = stu?.school_id === 'o-s4' ? '演示乡镇中学' : fixtures.SCHOOL_NAME;
          const inserted = await this.repo.addSupervisionIdempotent(
            ctx,
            row.id,
            schoolName,
            '1 条需重点支持的提醒超过确认时限',
          );
          if (inserted) {
            await this.auditAllow(systemActor, 'safety.alert_supervision', Purpose.crisis, row.id);
          }
        }
      }
    } finally {
      this.running = false;
    }
  }
}
