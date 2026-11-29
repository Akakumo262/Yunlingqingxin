import { fixtures } from '@yunling/contracts/dist/mock';
import {
  AppointmentCreateReq,
  ClassPushReq,
  NoteCreateReq,
  NoteReplyReq,
  Role,
  Routes,
  type Appointment,
  type ClassPush,
  type ContentCard,
  type ContentChannel,
  type FollowUp,
  type HomeNote,
  type RouteName,
  type Slot,
  type StudentBrief,
} from '@yunling/contracts';
import { z } from 'zod';
import { AuditService } from '../../common/audit';
import { DirectoryRepository, type DirectoryUserRow } from '../../common/directory';
import { NotificationService } from '../../common/notifications';
import { handleServiceError, parseZod, Problem } from '../../common/problem';
import type { TenantCtx } from '../../infra/db';
import type { ObservationRow } from '../safety-alerts/safety-alerts.repository';
import {
  CollabFollowupRepository,
  type AppointmentRow,
  type AppointmentSlotRow,
  type ClassPushRow,
  type HomeSchoolNoteReplyRow,
  type HomeSchoolNoteRow,
} from './collab-followup.repository';

const DAY = 86_400_000;

export interface CollabFollowupRequest {
  purpose?: string;
  params: Record<string, string>;
  query: Record<string, unknown>;
  body?: unknown;
  headers?: Record<string, string | string[] | undefined>;
  requestId?: string;
}

export interface CollabFollowupResponse {
  status: number;
  body: unknown;
}

export interface CollabFollowupDeps {
  directory?: DirectoryRepository;
  notifications?: NotificationService;
  getGuardianChildren?: (ctx: TenantCtx, guardianAccount: string) => Promise<StudentBrief[]>;
  guardianUserIdsFor?: (ctx: TenantCtx, studentId: string) => Promise<string[]>;
  resolveContentForClassPush?: (
    ctx: TenantCtx,
    contentId: string,
  ) => Promise<
    | { status: 'not_found' }
    | { status: 'invalid_channel'; channel: ContentChannel }
    | { status: 'ok'; card: ContentCard }
  >;
  getPublishedClassPushCard?: (
    ctx: TenantCtx,
    contentId: string,
    studentViewer?: DirectoryUserRow,
  ) => Promise<ContentCard | null>;
  countCompletedByUsers?: (ctx: TenantCtx, contentId: string, userIds: string[]) => Promise<number>;
  listObservations?: (ctx: TenantCtx, studentId?: string) => Promise<ObservationRow[]>;
  listCaseFollowUps?: (ctx: TenantCtx, actor: DirectoryUserRow) => Promise<FollowUp[]>;
}

const OptionalVersionBodySchema = z
  .object({
    version: z.number().int().positive().optional(),
  })
  .passthrough();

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

// ─────────────────────── 角色投影纯函数（ARCH-03 白名单裁剪） ───────────────────────

function projectSlot(row: AppointmentSlotRow): Slot {
  return {
    id: row.id,
    date: row.slot_date,
    time: row.slot_time,
    counselor_name: row.counselor_name,
    place: row.place,
    available: row.available,
  };
}

function projectAppointment(
  appt: AppointmentRow,
  slot: AppointmentSlotRow,
  staffView: boolean,
  decryptedNote: string | undefined,
  studentBrief?: StudentBrief,
): Appointment {
  return {
    id: appt.id,
    slot: projectSlot(slot),
    ...(staffView && studentBrief ? { student: studentBrief } : {}),
    topic: appt.topic,
    ...(decryptedNote !== undefined ? { note: decryptedNote } : {}),
    status: appt.status,
    created_at: appt.created_at,
  };
}

function projectHomeNote(
  note: HomeSchoolNoteRow,
  student: StudentBrief,
  decryptedText: string,
  reply?: { row: HomeSchoolNoteReplyRow; decryptedBody: string },
): HomeNote {
  return {
    id: note.id,
    student,
    from_name: note.from_name,
    kind: note.kind,
    text: decryptedText,
    created_at: note.created_at,
    ...(note.read_at ? { read_at: note.read_at } : {}),
    ...(reply ? { reply: { text: reply.decryptedBody, at: reply.row.created_at } } : {}),
  };
}

function projectClassPush(
  row: ClassPushRow,
  card: ContentCard,
  forTeacher: boolean,
  completedCount?: number,
): ClassPush {
  return {
    id: row.id,
    content: card,
    ...(row.message ? { message: row.message } : {}),
    teacher_name: row.teacher_name,
    created_at: row.created_at,
    ...(forTeacher && completedCount !== undefined ? { completed_count: completedCount } : {}),
  };
}

export class CollabFollowupService {
  private readonly directory: DirectoryRepository;
  private readonly notifications: NotificationService;

  constructor(
    private readonly repo: CollabFollowupRepository,
    private readonly audit: AuditService = new AuditService(null),
    private readonly deps: CollabFollowupDeps = {},
  ) {
    this.directory = deps.directory ?? new DirectoryRepository(null, repo.crypto);
    this.notifications = deps.notifications ?? new NotificationService(null);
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

  private async studentBrief(ctx: TenantCtx, studentId: string): Promise<StudentBrief> {
    const stu = await this.directory.findStudent(ctx, studentId);
    if (!stu) throw new Problem(404, 'NOT_FOUND', '学生不存在');
    return { id: stu.id, name: stu.name, class_name: stu.class_name };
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
        purpose: route.purpose ?? (purpose as any) ?? null,
        action: `${route.method} ${route.path}`,
        resourceType: route.path.split('/')[1] || 'collab_followup',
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
        purpose: (purpose as any) ?? null,
        action: `${route.method} ${route.path}`,
        resourceType: route.path.split('/')[1] || 'collab_followup',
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

    const hasContractRole =
      route.roles === 'public' || route.roles.length === 0 || route.roles.some((r) => u.roles.includes(r));
    const hasPsyCancelRole =
      !hasContractRole && routeName === 'appointmentCancel' && u.roles.includes(Role.psychologist);

    if (!hasContractRole && !hasPsyCancelRole) {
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

  private async resolveGuardianBoundChildren(ctx: TenantCtx, user: DirectoryUserRow): Promise<StudentBrief[]> {
    if (this.deps.getGuardianChildren) {
      return this.deps.getGuardianChildren(ctx, user.account);
    }
    return user.children ? user.children.map((c) => ({ ...c })) : [];
  }

  private async notifyStudentTargets(
    ctx: TenantCtx,
    studentId: string,
    kind: 'appointment' | 'content',
    title: string,
    body: string,
    link?: { page: string; id?: string },
  ): Promise<void> {
    const linkedUsers = await this.directory.findUsersByStudentId(ctx, studentId);
    const targets = [...new Set([studentId, ...linkedUsers.map((u) => u.id)])];
    await this.notifications.notify(ctx, targets, kind, title, body, link);
  }

  private async assertClassPushScope(
    ctx: TenantCtx,
    user: DirectoryUserRow,
    classId: string,
    routeName: RouteName,
    purpose: string | undefined,
    requestId?: string,
  ): Promise<{ schoolId: string; classId: string }> {
    const classOrg = await this.directory.findClassOrg(ctx, classId);
    if (!classOrg) throw new Problem(404, 'NOT_FOUND', '班级不存在');
    const classSchoolId = await this.directory.resolveClassSchoolId(ctx, classId);
    const actorSchoolId = await this.resolveActorSchoolId(ctx, user);
    const isSchoolWide = user.roles.includes(Role.psychologist) || user.roles.includes(Role.schoolLeader);

    if (isSchoolWide) {
      if (!actorSchoolId || !classSchoolId || actorSchoolId !== classSchoolId) {
        await this.recordAuditDeny(user, routeName, purpose, classId, requestId, {
          reason: 'cross_school_class_push_denied',
        });
        throw new Problem(403, 'FORBIDDEN', '只能查看或向本校班级推送内容');
      }
      return { schoolId: classSchoolId, classId };
    }

    if (!user.class_id || user.class_id !== classId || !actorSchoolId || !classSchoolId || actorSchoolId !== classSchoolId) {
      await this.recordAuditDeny(user, routeName, purpose, classId, requestId, {
        reason: 'cross_class_push_denied',
      });
      throw new Problem(403, 'FORBIDDEN', '班主任只能查看或向本班推送内容');
    }
    return { schoolId: classSchoolId, classId };
  }

  // ─────────────────────── 跨模块权威查询接口（供 homeGet / guardianSummary 使用） ───────────────────────

  /** 供 IdentityDailyService.homeGet.from_teacher 直读 PG 班级推荐（最多 2 条，剥离教师侧 completed_count） */
  async listClassPushesForHome(ctx: TenantCtx, studentUser: DirectoryUserRow): Promise<ClassPush[]> {
    let classId = studentUser.class_id;
    if (!classId && studentUser.student_id) {
      const stu = await this.directory.findStudent(ctx, studentUser.student_id);
      classId = stu?.class_id;
    }
    if (!classId) return [];

    const rows = await this.repo.listClassPushes(ctx, classId, 10);
    const out: ClassPush[] = [];
    for (const row of rows) {
      const card = await this.resolvePublishedPushCard(ctx, row.content_id, studentUser);
      if (!card) continue;
      out.push(projectClassPush(row, card, false));
      if (out.length >= 2) break;
    }
    return out;
  }

  /** 供 IdentityDailyService.guardianSummary.notes_unread 直读 PG 待回复沟通单数 */
  async countUnreadNotesForGuardian(ctx: TenantCtx, studentId: string): Promise<number> {
    return this.repo.countUnrepliedNotesForStudent(ctx, studentId);
  }

  private async resolvePublishedPushCard(
    ctx: TenantCtx,
    contentId: string,
    studentViewer?: DirectoryUserRow,
  ): Promise<ContentCard | null> {
    if (this.deps.getPublishedClassPushCard) {
      return this.deps.getPublishedClassPushCard(ctx, contentId, studentViewer);
    }
    const seed = fixtures.CONTENTS.find(
      (x) => x.id === contentId && x.status === 'published' && x.channel !== 'parent' && x.channel !== 'teacher',
    );
    if (!seed) return null;
    const { body: _b, video_url: _v, author: _a, license: _l, reviewed_by: _r, takeaways: _t, related: _rel, ...card } = seed;
    return card;
  }

  // ─────────────────────── 11 接口主分发（#88–#98） ───────────────────────

  async handle(
    name: RouteName,
    req: CollabFollowupRequest,
    account: string | undefined,
    tenantId = fixtures.TENANT_ID,
  ): Promise<CollabFollowupResponse> {
    try {
      // #88 GET /appointments/slots
      if (name === 'appointmentSlots') {
        const u = await this.requireUser(name, account, req.purpose, undefined, req.requestId, tenantId);
        const ctx = this.ctxFor(u);
        const actorSchoolId = await this.resolveActorSchoolId(ctx, u);
        if (!actorSchoolId) {
          await this.recordAuditDeny(u, name, req.purpose, null, req.requestId, { reason: 'missing_student_school' });
          throw new Problem(403, 'FORBIDDEN', '当前账号未绑定所属学校');
        }
        const slots = await this.repo.listSlotsBySchool(ctx, actorSchoolId, this.todayIsoDate());
        return {
          status: 200,
          body: slots.map((s) => projectSlot(s)),
        };
      }

      // #89 POST /appointments
      if (name === 'appointmentCreate') {
        const u = await this.requireUser(name, account, req.purpose, undefined, req.requestId, tenantId);
        const ctx = this.ctxFor(u);
        const b = parseZod(AppointmentCreateReq, req.body);
        if (!u.student_id) {
          await this.recordAuditDeny(u, name, req.purpose, b.slot_id, req.requestId, { reason: 'missing_student_id' });
          throw new Problem(403, 'FORBIDDEN', '仅在校学生可发起预约');
        }
        const student = await this.directory.findStudent(ctx, u.student_id);
        if (!student || !student.school_id) {
          throw new Problem(404, 'NOT_FOUND', '学生不存在');
        }

        const booked = await this.repo.bookAppointment(ctx, {
          slotId: b.slot_id,
          studentId: student.id,
          studentSchoolId: student.school_id,
          topic: b.topic ?? 'other',
          note: b.note,
          todayDate: this.todayIsoDate(),
        });

        if (booked.outcome === 'slot_not_found') {
          throw new Problem(404, 'NOT_FOUND', '时间不存在');
        }
        if (booked.outcome === 'cross_school') {
          await this.recordAuditDeny(u, name, req.purpose, b.slot_id, req.requestId, {
            reason: 'cross_school_slot_denied',
            slot_school_id: booked.slot.school_id,
          });
          throw new Problem(403, 'FORBIDDEN', '只能预约本校心理老师的时间');
        }
        if (booked.outcome === 'slot_expired') {
          throw new Problem(409, 'CONFLICT', '该预约时段已过期，请选择今天或之后的时段');
        }
        if (booked.outcome === 'slot_taken') {
          throw new Problem(409, 'CONFLICT', '这个时间刚被约走了', '换一个时间试试');
        }

        await this.notifications.notify(
          ctx,
          [booked.slot.counselor_id],
          'appointment',
          '有同学预约了面谈',
          `${student.name}预约了 ${booked.slot.slot_date} ${booked.slot.slot_time}。`,
          { page: 'appointments', id: booked.appointment.id },
        );

        await this.recordAuditAllow(u, name, req.purpose, booked.appointment.id, req.requestId, {
          slot_id: booked.slot.id,
          topic: booked.appointment.topic,
        });

        const decryptedNote = this.repo.decryptAppointmentNote(booked.appointment);
        return {
          status: 201,
          body: projectAppointment(booked.appointment, booked.slot, false, decryptedNote),
        };
      }

      // #90 GET /appointments
      if (name === 'appointmentList') {
        const u = await this.requireUser(name, account, req.purpose, undefined, req.requestId, tenantId);
        const ctx = this.ctxFor(u);
        const isPsy = u.roles.includes(Role.psychologist);

        if (isPsy) {
          const actorSchoolId = await this.resolveActorSchoolId(ctx, u);
          if (!actorSchoolId) {
            await this.recordAuditDeny(u, name, req.purpose, null, req.requestId, { reason: 'missing_psy_school' });
            throw new Problem(403, 'FORBIDDEN', '当前心理教师账号未绑定所属学校');
          }
          const rows = await this.repo.listAppointments(ctx, {
            schoolId: actorSchoolId,
            counselorId: u.id,
          });
          const out: Appointment[] = [];
          for (const item of rows) {
            const stuBrief = await this.studentBrief(ctx, item.appointment.student_id);
            const decryptedNote = this.repo.decryptAppointmentNote(item.appointment);
            out.push(projectAppointment(item.appointment, item.slot, true, decryptedNote, stuBrief));
          }
          return { status: 200, body: out };
        }

        if (!u.student_id) return { status: 200, body: [] };
        const rows = await this.repo.listAppointments(ctx, { studentId: u.student_id });
        const out = rows.map((item) => {
          const decryptedNote = this.repo.decryptAppointmentNote(item.appointment);
          return projectAppointment(item.appointment, item.slot, false, decryptedNote);
        });
        return { status: 200, body: out };
      }

      // #91 POST /appointments/:id/confirm
      if (name === 'appointmentConfirm') {
        const u = await this.requireUser(name, account, req.purpose, req.params.id, req.requestId, tenantId);
        const expectedVersion = resolveCallerVersion(req.body, req.headers);
        const ctx = this.ctxFor(u);
        const actorSchoolId = await this.resolveActorSchoolId(ctx, u);
        if (!actorSchoolId) {
          await this.recordAuditDeny(u, name, req.purpose, req.params.id, req.requestId, { reason: 'missing_psy_school' });
          throw new Problem(403, 'FORBIDDEN', '当前心理教师账号未绑定所属学校');
        }

        const res = await this.repo.confirmAppointment(
          ctx,
          req.params.id,
          (row) => row.school_id === actorSchoolId && row.counselor_id === u.id,
          expectedVersion,
        );
        if (res.outcome === 'not_found') {
          throw new Problem(404, 'NOT_FOUND', '预约不存在');
        }
        if (res.outcome === 'forbidden') {
          await this.recordAuditDeny(u, name, req.purpose, req.params.id, req.requestId, {
            reason: 'appointment_confirm_out_of_scope',
          });
          throw new Problem(403, 'FORBIDDEN', '只能确认本校本人负责的预约');
        }
        if (res.outcome === 'illegal_transition') {
          throw new Problem(409, 'ILLEGAL_TRANSITION', '当前预约状态不能确认');
        }
        if (res.outcome === 'version_conflict') {
          throw new Problem(409, 'CONFLICT', '预约状态已被更新，请刷新后重试');
        }

        await this.notifyStudentTargets(
          ctx,
          res.appointment.student_id,
          'appointment',
          `${res.slot.counselor_name}确认了你的预约`,
          `${res.slot.slot_date} ${res.slot.slot_time}，${res.slot.place}。到时候直接去就行。`,
          { page: 'help' },
        );

        await this.recordAuditAllow(u, name, req.purpose, res.appointment.id, req.requestId, {
          status: res.appointment.status,
          version: res.appointment.version,
        });

        const stuBrief = await this.studentBrief(ctx, res.appointment.student_id);
        const decryptedNote = this.repo.decryptAppointmentNote(res.appointment);
        return {
          status: 200,
          body: projectAppointment(res.appointment, res.slot, true, decryptedNote, stuBrief),
        };
      }

      // #92 DELETE /appointments/:id
      if (name === 'appointmentCancel') {
        const u = await this.requireUser(name, account, req.purpose, req.params.id, req.requestId, tenantId);
        const expectedVersion = resolveCallerVersion(req.body, req.headers);
        const ctx = this.ctxFor(u);
        const isPsy = u.roles.includes(Role.psychologist);
        const actorSchoolId = isPsy ? await this.resolveActorSchoolId(ctx, u) : null;

        const res = await this.repo.cancelAppointment(
          ctx,
          req.params.id,
          (row) => {
            if (isPsy) {
              return Boolean(actorSchoolId && row.school_id === actorSchoolId && row.counselor_id === u.id);
            }
            return Boolean(u.student_id && row.student_id === u.student_id);
          },
          expectedVersion,
        );

        if (res.outcome === 'not_found') {
          throw new Problem(404, 'NOT_FOUND', '预约不存在');
        }
        if (res.outcome === 'forbidden') {
          await this.recordAuditDeny(u, name, req.purpose, req.params.id, req.requestId, {
            reason: isPsy ? 'appointment_cancel_psy_out_of_scope' : 'appointment_cancel_other_student_denied',
          });
          throw new Problem(403, 'FORBIDDEN', isPsy ? '只能取消本校本人负责的预约' : '只能取消本人的预约');
        }
        if (res.outcome === 'illegal_transition') {
          throw new Problem(409, 'ILLEGAL_TRANSITION', '当前预约已结束或已取消，不能再次取消');
        }
        if (res.outcome === 'version_conflict') {
          throw new Problem(409, 'CONFLICT', '预约状态已被更新，请刷新后重试');
        }

        if (isPsy) {
          await this.notifyStudentTargets(
            ctx,
            res.appointment.student_id,
            'appointment',
            `${res.slot.counselor_name}取消了这次预约`,
            `${res.slot.slot_date} ${res.slot.slot_time} 的预约已取消，可以重新选一个时间。`,
            { page: 'help' },
          );
        } else {
          await this.notifications.notify(
            ctx,
            [res.appointment.counselor_id],
            'appointment',
            '有同学取消了预约',
            `${res.slot.slot_date} ${res.slot.slot_time} 的时间空出来了。`,
            { page: 'appointments' },
          );
        }

        await this.recordAuditAllow(u, name, req.purpose, res.appointment.id, req.requestId, {
          status: res.appointment.status,
          version: res.appointment.version,
          slot_id: res.slot.id,
        });

        const stuBrief = isPsy ? await this.studentBrief(ctx, res.appointment.student_id) : undefined;
        const decryptedNote = this.repo.decryptAppointmentNote(res.appointment);
        return {
          status: 200,
          body: projectAppointment(res.appointment, res.slot, isPsy, decryptedNote, stuBrief),
        };
      }

      // #93 GET /notes
      if (name === 'noteList') {
        const u = await this.requireUser(name, account, req.purpose, undefined, req.requestId, tenantId);
        const ctx = this.ctxFor(u);
        const requestedStudentId =
          typeof req.query.student_id === 'string' && req.query.student_id.trim()
            ? req.query.student_id.trim()
            : undefined;

        if (u.roles.includes(Role.guardian)) {
          const boundChildren = await this.resolveGuardianBoundChildren(ctx, u);
          if (!boundChildren.length) {
            throw new Problem(409, 'CONFLICT', '还没有绑定孩子');
          }
          const boundIds = boundChildren.map((c) => c.id);
          if (requestedStudentId && !boundIds.includes(requestedStudentId)) {
            await this.recordAuditDeny(u, name, req.purpose, requestedStudentId, req.requestId, {
              reason: 'cross_family_note_list_denied',
            });
            throw new Problem(403, 'FORBIDDEN', '无权查看其他家庭孩子的沟通单');
          }

          const targetIds = requestedStudentId ? [requestedStudentId] : boundIds;
          const rows = await this.repo.listNotesWithLatestReply(ctx, {
            studentIds: targetIds,
            markGuardianRead: true,
          });
          const briefMap = new Map(boundChildren.map((c) => [c.id, c]));
          const out: HomeNote[] = [];
          for (const item of rows) {
            const brief = briefMap.get(item.note.student_id) ?? (await this.studentBrief(ctx, item.note.student_id));
            const text = this.repo.decryptNoteContent(item.note);
            const reply = item.latestReply
              ? { row: item.latestReply, decryptedBody: this.repo.decryptNoteReply(item.latestReply) }
              : undefined;
            out.push(projectHomeNote(item.note, brief, text, reply));
          }
          return { status: 200, body: out };
        }

        // 教师侧（班主任本班；若兼具心理教师/校领导角色按同校 Fail-Closed）
        const actorSchoolId = await this.resolveActorSchoolId(ctx, u);
        const isSchoolWide = u.roles.includes(Role.psychologist) || u.roles.includes(Role.schoolLeader);

        if (requestedStudentId) {
          const targetStu = await this.directory.findStudent(ctx, requestedStudentId);
          if (!targetStu) throw new Problem(404, 'NOT_FOUND', '学生不存在');
          if (
            !actorSchoolId ||
            targetStu.school_id !== actorSchoolId ||
            (!isSchoolWide && (!u.class_id || targetStu.class_id !== u.class_id))
          ) {
            await this.recordAuditDeny(u, name, req.purpose, requestedStudentId, req.requestId, {
              reason: 'teacher_note_list_student_out_of_scope',
            });
            throw new Problem(403, 'FORBIDDEN', '无权查看其他班级或学校学生的沟通单');
          }
        }

        if (!actorSchoolId || (!isSchoolWide && !u.class_id)) {
          await this.recordAuditDeny(u, name, req.purpose, null, req.requestId, {
            reason: 'missing_teacher_scope',
          });
          throw new Problem(403, 'FORBIDDEN', '当前教师账号缺少学校或班级归属');
        }

        const rows = await this.repo.listNotesWithLatestReply(ctx, {
          studentIds: requestedStudentId ? [requestedStudentId] : undefined,
          schoolId: actorSchoolId,
          classId: isSchoolWide ? undefined : u.class_id,
        });
        const out: HomeNote[] = [];
        for (const item of rows) {
          const brief = await this.studentBrief(ctx, item.note.student_id);
          const text = this.repo.decryptNoteContent(item.note);
          const reply = item.latestReply
            ? { row: item.latestReply, decryptedBody: this.repo.decryptNoteReply(item.latestReply) }
            : undefined;
          out.push(projectHomeNote(item.note, brief, text, reply));
        }
        return { status: 200, body: out };
      }

      // #94 POST /notes
      if (name === 'noteCreate') {
        const u = await this.requireUser(name, account, req.purpose, undefined, req.requestId, tenantId);
        const ctx = this.ctxFor(u);
        const b = parseZod(NoteCreateReq, req.body);

        const targetStudent = await this.directory.findStudent(ctx, b.student_id);
        if (!targetStudent) throw new Problem(404, 'NOT_FOUND', '学生不存在');

        const actorSchoolId = await this.resolveActorSchoolId(ctx, u);
        const isSchoolWide = u.roles.includes(Role.psychologist) || u.roles.includes(Role.schoolLeader);
        const inScope = isSchoolWide
          ? Boolean(actorSchoolId && targetStudent.school_id === actorSchoolId)
          : Boolean(actorSchoolId && u.class_id && targetStudent.school_id === actorSchoolId && targetStudent.class_id === u.class_id);

        if (!inScope) {
          await this.recordAuditDeny(u, name, req.purpose, b.student_id, req.requestId, {
            reason: 'note_create_student_out_of_scope',
          });
          throw new Problem(403, 'FORBIDDEN', '只能向本班学生家长发送沟通单');
        }

        const created = await this.repo.createNote(ctx, {
          schoolId: targetStudent.school_id,
          classId: targetStudent.class_id,
          studentId: targetStudent.id,
          teacherId: u.id,
          fromName: u.name,
          kind: b.kind,
          text: b.text,
        });

        const guardianIds = this.deps.guardianUserIdsFor
          ? await this.deps.guardianUserIdsFor(ctx, targetStudent.id)
          : [];
        if (guardianIds.length > 0) {
          await this.notifications.notify(
            ctx,
            guardianIds,
            'note',
            `${u.name}发来一张沟通单`,
            b.text.slice(0, 40),
            { page: 'notes', id: created.id },
          );
        }

        await this.recordAuditAllow(u, name, req.purpose, created.id, req.requestId, {
          student_id: targetStudent.id,
          kind: b.kind,
        });

        const decryptedText = this.repo.decryptNoteContent(created);
        return {
          status: 201,
          body: projectHomeNote(
            created,
            { id: targetStudent.id, name: targetStudent.name, class_name: targetStudent.class_name },
            decryptedText,
          ),
        };
      }

      // #95 POST /notes/:id/reply
      if (name === 'noteReply') {
        const u = await this.requireUser(name, account, req.purpose, req.params.id, req.requestId, tenantId);
        const expectedVersion = resolveCallerVersion(req.body, req.headers);
        const b = parseZod(NoteReplyReq, req.body);
        const ctx = this.ctxFor(u);

        const boundChildren = await this.resolveGuardianBoundChildren(ctx, u);
        if (!boundChildren.length) {
          throw new Problem(409, 'CONFLICT', '还没有绑定孩子');
        }
        const boundIds = boundChildren.map((c) => c.id);

        const res = await this.repo.replyToNote(ctx, {
          noteId: req.params.id,
          guardianId: u.id,
          allowedStudentIds: boundIds,
          text: b.text,
          expectedVersion,
        });

        if (res.outcome === 'not_found') {
          throw new Problem(404, 'NOT_FOUND', '沟通单不存在');
        }
        if (res.outcome === 'forbidden') {
          await this.recordAuditDeny(u, name, req.purpose, req.params.id, req.requestId, {
            reason: 'cross_family_note_reply_denied',
            student_id: res.note.student_id,
          });
          throw new Problem(403, 'FORBIDDEN', '无权回复其他家庭孩子的沟通单');
        }
        if (res.outcome === 'version_conflict') {
          throw new Problem(409, 'CONFLICT', '沟通单状态已被更新，请刷新后重试');
        }

        const brief =
          boundChildren.find((c) => c.id === res.note.student_id) ??
          (await this.studentBrief(ctx, res.note.student_id));

        await this.notifications.notify(
          ctx,
          [res.note.teacher_id],
          'note',
          `${brief.name}的家长回复了沟通单`,
          `“${b.text.slice(0, 40)}”`,
          { page: 'notes', id: res.note.id },
        );

        await this.recordAuditAllow(u, name, req.purpose, res.note.id, req.requestId, {
          reply_id: res.reply.id,
          student_id: res.note.student_id,
          version: res.note.version,
        });

        const decryptedText = this.repo.decryptNoteContent(res.note);
        const decryptedReply = this.repo.decryptNoteReply(res.reply);
        return {
          status: 200,
          body: projectHomeNote(res.note, brief, decryptedText, {
            row: res.reply,
            decryptedBody: decryptedReply,
          }),
        };
      }

      // #96 POST /classes/:id/pushes
      if (name === 'classPush') {
        const u = await this.requireUser(name, account, req.purpose, req.params.id, req.requestId, tenantId);
        const b = parseZod(ClassPushReq, req.body);
        const ctx = this.ctxFor(u);
        const scope = await this.assertClassPushScope(ctx, u, req.params.id, name, req.purpose, req.requestId);

        let contentCard: ContentCard;
        if (this.deps.resolveContentForClassPush) {
          const resolved = await this.deps.resolveContentForClassPush(ctx, b.content_id);
          if (resolved.status === 'not_found') {
            throw new Problem(404, 'NOT_FOUND', '内容不存在');
          }
          if (resolved.status === 'invalid_channel') {
            throw new Problem(422, 'VALIDATION_FAILED', '不能向学生班级推送家长或教师专属频道内容');
          }
          contentCard = resolved.card;
        } else {
          const rawSeed = fixtures.CONTENTS.find((x) => x.id === b.content_id && x.status === 'published');
          if (!rawSeed) throw new Problem(404, 'NOT_FOUND', '内容不存在');
          if (rawSeed.channel === 'parent' || rawSeed.channel === 'teacher') {
            throw new Problem(422, 'VALIDATION_FAILED', '不能向学生班级推送家长或教师专属频道内容');
          }
          const { body: _b, video_url: _v, author: _a, license: _l, reviewed_by: _r, takeaways: _t, related: _rel, ...card } =
            rawSeed;
          contentCard = card;
        }

        const created = await this.repo.createClassPush(ctx, {
          schoolId: scope.schoolId,
          classId: scope.classId,
          contentId: contentCard.id,
          teacherId: u.id,
          teacherName: u.name,
          message: b.message,
        });

        const classStudents = await this.directory.listStudents(ctx, { classId: scope.classId });
        const studentIds = classStudents.map((s) => s.id);
        if (studentIds.length > 0) {
          await this.notifications.notify(
            ctx,
            studentIds,
            'content',
            `${u.name}给全班推荐了一篇内容`,
            `《${contentCard.title}》${b.message ? '：' + b.message : ''}`,
            { page: 'content', id: contentCard.id },
          );
        }

        const completedCount = this.deps.countCompletedByUsers
          ? await this.deps.countCompletedByUsers(ctx, contentCard.id, studentIds)
          : 0;

        await this.recordAuditAllow(u, name, req.purpose, created.id, req.requestId, {
          class_id: scope.classId,
          content_id: contentCard.id,
        });

        return {
          status: 201,
          body: projectClassPush(created, contentCard, true, completedCount),
        };
      }

      // #97 GET /classes/:id/pushes
      if (name === 'classPushList') {
        const u = await this.requireUser(name, account, req.purpose, req.params.id, req.requestId, tenantId);
        const ctx = this.ctxFor(u);
        const scope = await this.assertClassPushScope(ctx, u, req.params.id, name, req.purpose, req.requestId);

        const rows = await this.repo.listClassPushes(ctx, scope.classId);
        const classStudents = await this.directory.listStudents(ctx, { classId: scope.classId });
        const studentIds = classStudents.map((s) => s.id);

        const out: ClassPush[] = [];
        for (const row of rows) {
          const card = await this.resolvePublishedPushCard(ctx, row.content_id);
          if (!card) continue;
          const actualCompleted = this.deps.countCompletedByUsers
            ? await this.deps.countCompletedByUsers(ctx, row.content_id, studentIds)
            : 0;
          out.push(projectClassPush(row, card, true, row.base_completed_count + actualCompleted));
        }
        return { status: 200, body: out };
      }

      // #98 GET /follow-ups
      if (name === 'followUps') {
        const u = await this.requireUser(name, account, req.purpose, undefined, req.requestId, tenantId);
        const ctx = this.ctxFor(u);
        const actorSchoolId = await this.resolveActorSchoolId(ctx, u);
        const isSchoolWide = u.roles.includes(Role.psychologist) || u.roles.includes(Role.schoolLeader);

        if (!actorSchoolId || (!isSchoolWide && !u.class_id)) {
          await this.recordAuditDeny(u, name, req.purpose, null, req.requestId, {
            reason: 'missing_followup_scope',
          });
          throw new Problem(403, 'FORBIDDEN', '当前教师账号缺少学校或班级归属');
        }

        const scopedStudents = await this.directory.listStudents(ctx, {
          schoolId: actorSchoolId,
          classId: isSchoolWide ? undefined : u.class_id,
        });
        const studentMap = new Map(scopedStudents.map((s) => [s.id, s]));

        const out: FollowUp[] = [];

        if (this.deps.listObservations && studentMap.size > 0) {
          const allObs = await this.deps.listObservations(ctx);
          const obsByStudent = new Map<string, ObservationRow[]>();
          for (const obs of allObs) {
            if (!studentMap.has(obs.student_id)) continue;
            const list = obsByStudent.get(obs.student_id) ?? [];
            list.push(obs);
            obsByStudent.set(obs.student_id, list);
          }

          for (const [sid, obsList] of obsByStudent.entries()) {
            const sorted = [...obsList].sort(
              (a, b) => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id),
            );
            const latest = sorted[0];
            if (latest && latest.next_step === 'talk_again') {
              const stu = studentMap.get(sid)!;
              out.push({
                id: `fu-${latest.id}`,
                student: { id: stu.id, name: stu.name, class_name: stu.class_name },
                what: '上次谈话时说好过几天再聊',
                due_at: new Date(Date.parse(latest.created_at) + 3 * DAY).toISOString(),
                from: 'talk',
              });
            }
          }
        }

        if (this.deps.listCaseFollowUps) {
          const scopedActor: DirectoryUserRow = { ...u, school_id: actorSchoolId };
          const caseItems = await this.deps.listCaseFollowUps(ctx, scopedActor);
          for (const item of caseItems) {
            if (studentMap.has(item.student.id)) {
              out.push(item);
            }
          }
        }

        out.sort((a, b) => a.due_at.localeCompare(b.due_at) || a.id.localeCompare(b.id));

        await this.recordAuditAllow(u, name, req.purpose, null, req.requestId, {
          count: out.length,
        });
        return { status: 200, body: out };
      }

      throw new Problem(404, 'NOT_FOUND', '接口不存在');
    } catch (err) {
      return handleServiceError(err, req.requestId);
    }
  }
}
