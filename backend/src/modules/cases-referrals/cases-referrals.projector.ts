import {
  Role,
  type CaseDetail,
  type CaseStatus,
  type CaseSummary,
  type ReferralItem,
  type ReferralStatus,
  type StudentBrief,
  type SupportLevel,
  type SupportPlan,
} from '@yunling/contracts';

export interface ProjectorViewer {
  id: string;
  name: string;
  roles: Role[];
  institution_name?: string;
}

export interface DecodedCaseRecord {
  id: string;
  case_no: string;
  student: StudentBrief;
  school_id: string;
  class_id: string;
  alert_id?: string | null;
  level: SupportLevel;
  status: CaseStatus;
  owner_id: string;
  owner_name: string;
  guardian_informed: boolean;
  version: number;
  plan: SupportPlan | null;
  close_summary?: string | null;
  created_at: string;
  updated_at: string;
}

export interface DecodedTimelineEntry {
  id: string;
  type: CaseDetail['timeline'][number]['type'];
  intervention_type?: string | null;
  title: string;
  note?: string | null;
  actor_id?: string | null;
  actor_role?: string | null;
  actor_name: string;
  at: string;
}

export interface DecodedReferralPackage {
  reason: string;
  done_interventions: string[];
  assessment_summary?: string;
}

export interface DecodedReferralFeedback {
  visited: boolean;
  advice: string;
  next_at?: string;
}

export interface DecodedReferralRecord {
  id: string;
  case_id: string;
  case_no: string;
  student: StudentBrief;
  level: SupportLevel;
  institution_id: string;
  institution_name: string;
  status: ReferralStatus;
  version: number;
  expires_at: string;
  created_at: string;
  package: DecodedReferralPackage;
  feedback?: DecodedReferralFeedback | null;
}

/** 机构侧学生姓名脱敏：仅保留首字 + '*'（如 星回 -> 星*） */
export function maskName(name: string): string {
  const chars = Array.from((name ?? '').trim());
  return `${chars[0] ?? ''}*`;
}

/** 显式白名单投影学生简要信息（严禁 ...row 透传底层字段） */
export function projectStudentBrief(student: StudentBrief, options: { mask?: boolean } = {}): StudentBrief {
  return {
    id: student.id,
    name: options.mask ? maskName(student.name) : student.name,
    class_name: student.class_name,
  };
}

/** 显式白名单投影个案列表摘要 */
export function projectCaseSummary(record: DecodedCaseRecord): CaseSummary {
  return {
    id: record.id,
    case_no: record.case_no,
    student: projectStudentBrief(record.student),
    level: record.level,
    status: record.status,
    owner_name: record.owner_name,
    created_at: record.created_at,
    updated_at: record.updated_at,
  };
}

/**
 * 显式白名单投影单条时间线记录（ARCH-03）：
 * - 班主任（无心理教师身份且无有效 breakGlass 紧急授权）查看干预记录时，剥离心理教师/非本人的面谈 note。
 */
export function projectTimelineEntry(
  entry: DecodedTimelineEntry,
  viewer: ProjectorViewer,
  options: { hasBreakGlass?: boolean } = {},
): CaseDetail['timeline'][number] {
  const isPsychologist = viewer.roles.includes(Role.psychologist);
  const isHeadTeacherRestricted = viewer.roles.includes(Role.headTeacher) && !isPsychologist && !options.hasBreakGlass;

  let shouldRedactNote = false;
  if (isHeadTeacherRestricted && entry.type === 'intervention') {
    const authoredBySelf = entry.actor_id ? entry.actor_id === viewer.id : entry.actor_name === viewer.name;
    if (entry.actor_role === Role.psychologist || !authoredBySelf) {
      shouldRedactNote = true;
    }
  }

  const base: CaseDetail['timeline'][number] = {
    id: entry.id,
    type: entry.type,
    title: entry.title,
    actor_name: entry.actor_name,
    at: entry.at,
  };
  if (!shouldRedactNote && entry.note !== undefined && entry.note !== null && entry.note !== '') {
    base.note = entry.note;
  }
  return base;
}

/**
 * 显式白名单投影最小必要转介包（BR-22 + ARCH-03）：
 * - 永远只输出 done_interventions 标题数组，绝不包含任何面谈全文 note；
 * - 协作机构角色查看时强制将学生姓名脱敏为 姓+*。
 */
export function projectReferralItem(record: DecodedReferralRecord, viewer: ProjectorViewer): ReferralItem & { version: number } {
  const maskStudent = viewer.roles.includes(Role.institution) && !viewer.roles.includes(Role.psychologist);
  return {
    id: record.id,
    case_id: record.case_id,
    case_no: record.case_no,
    student: projectStudentBrief(record.student, { mask: maskStudent }),
    level: record.level,
    institution_id: record.institution_id,
    institution_name: record.institution_name,
    reason: record.package.reason,
    done_interventions: [...record.package.done_interventions],
    ...(record.package.assessment_summary !== undefined
      ? { assessment_summary: record.package.assessment_summary }
      : {}),
    status: record.status,
    version: record.version,
    expires_at: record.expires_at,
    created_at: record.created_at,
    ...(record.feedback
      ? {
          feedback: {
            visited: Boolean(record.feedback.visited),
            advice: record.feedback.advice,
            ...(record.feedback.next_at ? { next_at: record.feedback.next_at } : {}),
          },
        }
      : {}),
  };
}

/** 显式白名单投影个案详情（含乐观锁 version、脱敏时间线与关联转介单） */
export function projectCaseDetail(
  record: DecodedCaseRecord,
  timeline: DecodedTimelineEntry[],
  referral: DecodedReferralRecord | null,
  viewer: ProjectorViewer,
  options: { hasBreakGlass?: boolean } = {},
): CaseDetail & { version: number } {
  return {
    id: record.id,
    case_no: record.case_no,
    student: projectStudentBrief(record.student),
    level: record.level,
    status: record.status,
    owner_name: record.owner_name,
    created_at: record.created_at,
    updated_at: record.updated_at,
    version: record.version,
    plan: record.plan
      ? {
          goal: record.plan.goal,
          owner: record.plan.owner,
          frequency: record.plan.frequency,
          review_at: record.plan.review_at,
        }
      : null,
    guardian_informed: Boolean(record.guardian_informed),
    ...(record.close_summary !== undefined && record.close_summary !== null && record.close_summary !== ''
      ? { close_summary: record.close_summary }
      : {}),
    timeline: timeline.map((e) => projectTimelineEntry(e, viewer, options)),
    ...(referral ? { referral: projectReferralItem(referral, viewer) } : {}),
  };
}
