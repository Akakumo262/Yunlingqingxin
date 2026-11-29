import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { fixtures } from '@yunling/contracts/dist/mock';
import {
  Role,
  type ContentChannel,
  type FiveEdu,
  type OrganizerType,
} from '@yunling/contracts';
import { CryptoEnvelopeService } from '../../common/crypto-envelope';
import { withTenantConnection, type TenantCtx } from '../../infra/db';

export type { TenantCtx } from '../../infra/db';

const DAY = 86_400_000;
const HOUR = 3_600_000;
export const PLANS_ACTIVITIES_CRYPTO_DOMAIN = 'plans_activities';

export interface PlanStepDef {
  day: number;
  title: string;
  action: string;
  content_id?: string;
}

export interface GrowthPlanRow {
  tenant_id: string;
  id: string;
  title: string;
  intro: string;
  channel: ContentChannel;
  minutes_per_day: number;
  base_joined_count: number;
  steps: PlanStepDef[];
  sort_order: number;
}

export interface PlanWithUserState extends GrowthPlanRow {
  joined: boolean;
  joined_at?: string;
  updated_at?: string;
  done_days: number[];
  done_today: boolean;
  enrollment_count: number;
}

export interface MicroActionCompletionRow {
  tenant_id: string;
  user_id: string;
  action_date: string;
  student_id: string;
  action_id: string;
  edu: FiveEdu;
  title: string;
  created_at: string;
}

export interface ActivityRow {
  tenant_id: string;
  id: string;
  school_id: string | null;
  class_id: string | null;
  creator_id: string | null;
  edu: FiveEdu;
  title: string;
  organizer: string;
  organizer_type: OrganizerType;
  owner_roles: Role[];
  place: string;
  start_at: string;
  end_at: string;
  capacity: number;
  base_signed: number;
  signup_count: number;
  audience: string;
  intro: string;
  schedule: string[];
  bring: string[];
  safety: string;
  check_in_code: string;
  cancelled: boolean;
  version: number;
  created_at: string;
  updated_at: string;
}

export interface RawActivitySignupRow {
  tenant_id: string;
  id: string;
  activity_id: string;
  student_id: string;
  status: 'signed' | 'checked_in' | 'reflected';
  witnessed: boolean;
  witnessed_by: string | null;
  witnessed_at: string | null;
  reflection_ciphertext: string | null;
  reflection_iv: string | null;
  reflection_tag: string | null;
  key_version: number;
  created_at: string;
  updated_at: string;
}

export interface DecryptedActivitySignup {
  tenant_id: string;
  id: string;
  activity_id: string;
  student_id: string;
  status: 'signed' | 'checked_in' | 'reflected';
  witnessed: boolean;
  witnessed_by: string | null;
  witnessed_at: string | null;
  reflection?: string;
  created_at: string;
  updated_at: string;
}

export interface ActivityWitnessLogRow {
  tenant_id: string;
  id: string;
  activity_id: string;
  student_id: string;
  witness_user_id: string;
  witness_role: string;
  witness_label: string;
  seq: number;
  created_at: string;
}

export interface CreateActivityInput {
  school_id: string | null;
  class_id: string | null;
  creator_id: string;
  edu: FiveEdu;
  title: string;
  organizer: string;
  organizer_type: OrganizerType;
  owner_roles: Role[];
  place: string;
  start_at: string;
  end_at: string;
  capacity: number;
  audience: string;
  intro: string;
  schedule: string[];
  bring: string[];
  safety: string;
  check_in_code: string;
}

export type SignupOutcome =
  | { outcome: 'not_found' }
  | { outcome: 'already_signed'; activity: ActivityRow; signup: DecryptedActivitySignup }
  | { outcome: 'cancelled'; activity: ActivityRow }
  | { outcome: 'ended'; activity: ActivityRow }
  | { outcome: 'full'; activity: ActivityRow }
  | { outcome: 'created'; activity: ActivityRow; signup: DecryptedActivitySignup };

export type CancelSignupOutcome =
  | { outcome: 'not_found' }
  | { outcome: 'not_signed'; activity: ActivityRow }
  | { outcome: 'already_checked_in'; activity: ActivityRow }
  | { outcome: 'cancelled_signup'; activity: ActivityRow };

export type CheckInOutcome =
  | { outcome: 'not_found' }
  | { outcome: 'not_signed'; activity: ActivityRow }
  | { outcome: 'wrong_code'; activity: ActivityRow }
  | { outcome: 'checked_in'; activity: ActivityRow; signup: DecryptedActivitySignup };

export type ReflectOutcome =
  | { outcome: 'not_found' }
  | { outcome: 'not_checked_in'; activity: ActivityRow }
  | {
      outcome: 'reflected';
      firstReflection: boolean;
      activity: ActivityRow;
      signup: DecryptedActivitySignup;
    };

export type WitnessOutcome =
  | { outcome: 'not_found' }
  | { outcome: 'not_checked_in'; activity: ActivityRow }
  | { outcome: 'witnessed'; newlyWitnessed: boolean; activity: ActivityRow; signup: DecryptedActivitySignup };

export class PlansActivitiesRepository {
  private readonly plansMem = new Map<string, GrowthPlanRow>();
  private readonly enrollmentsMem = new Map<
    string,
    { tenant_id: string; user_id: string; plan_id: string; student_id: string | null; joined_at: string; updated_at: string }
  >();
  private readonly stepCompletionsMem = new Map<
    string,
    Map<number, { completed_on: string; created_at: string }>
  >();
  private readonly microCompletionsMem = new Map<string, MicroActionCompletionRow>();
  private readonly activitiesMem = new Map<string, ActivityRow>();
  private readonly signupsMem = new Map<string, RawActivitySignupRow>();
  private readonly witnessLogsMem = new Map<string, ActivityWitnessLogRow[]>();
  private readonly activityLocks = new Map<string, Promise<void>>();
  private seededPgDemo = false;
  private memSeq = 0;

  constructor(
    public readonly pool: Pool | null,
    private readonly crypto: CryptoEnvelopeService = new CryptoEnvelopeService(),
  ) {
    this.seedMemoryDemoTenant();
  }

  private tk(tenantId: string, id: string): string {
    return `${tenantId}:${id}`;
  }

  private enrollKey(tenantId: string, userId: string, planId: string): string {
    return `${tenantId}:${userId}:${planId}`;
  }

  private signupLookupKey(tenantId: string, activityId: string, studentId: string): string {
    return `${tenantId}:${activityId}:${studentId}`;
  }

  private async withMemLock<T>(lockKey: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.activityLocks.get(lockKey) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = prev.then(() => current);
    this.activityLocks.set(lockKey, chained);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.activityLocks.get(lockKey) === chained) {
        this.activityLocks.delete(lockKey);
      }
    }
  }

  private encryptReflection(
    tenantId: string,
    recordId: string,
    studentId: string,
    plaintext: string,
  ) {
    return this.crypto.encrypt(PLANS_ACTIVITIES_CRYPTO_DOMAIN, plaintext, {
      tenantId,
      table: 'app_runtime.activity_signups',
      recordId,
      subjectId: studentId,
      field: 'reflection',
    });
  }

  private decryptSignup(row: RawActivitySignupRow): DecryptedActivitySignup {
    let reflection: string | undefined;
    if (row.reflection_ciphertext && row.reflection_iv && row.reflection_tag) {
      reflection = this.crypto.decrypt(
        PLANS_ACTIVITIES_CRYPTO_DOMAIN,
        {
          ciphertext: row.reflection_ciphertext,
          iv: row.reflection_iv,
          tag: row.reflection_tag,
          keyVersion: row.key_version ?? 1,
        },
        {
          tenantId: row.tenant_id,
          table: 'app_runtime.activity_signups',
          recordId: row.id,
          subjectId: row.student_id,
          field: 'reflection',
        },
      );
    }
    return {
      tenant_id: row.tenant_id,
      id: row.id,
      activity_id: row.activity_id,
      student_id: row.student_id,
      status: row.status,
      witnessed: Boolean(row.witnessed),
      witnessed_by: row.witnessed_by ?? null,
      witnessed_at: row.witnessed_at ? new Date(row.witnessed_at).toISOString() : null,
      ...(reflection !== undefined ? { reflection } : {}),
      created_at: new Date(row.created_at).toISOString(),
      updated_at: new Date(row.updated_at).toISOString(),
    };
  }

  private buildDemoSeedSignups(): Map<
    string,
    Array<{ sid: string; status: 'signed' | 'checked_in' | 'reflected'; witnessed: boolean; reflection?: string }>
  > {
    const map = new Map<
      string,
      Array<{ sid: string; status: 'signed' | 'checked_in' | 'reflected'; witnessed: boolean; reflection?: string }>
    >();
    const push = (
      aid: string,
      sid: string,
      status: 'signed' | 'checked_in' | 'reflected',
      witnessed: boolean,
      reflection?: string,
    ) => {
      if (!map.has(aid)) map.set(aid, []);
      map.get(aid)!.push({ sid, status, witnessed, reflection });
    };
    push('a04', 's1', 'signed', false);
    push('a13', 's1', 'checked_in', false);
    push('a15', 's1', 'reflected', true, '把书按颜色排完才发现应该按类别排，又重排了一遍。');
    for (const s of ['s2', 's4', 's6', 's9', 's12', 's17', 's20']) {
      push('a01', s, 'signed', false);
    }
    for (const s of ['s2', 's7', 's8', 's13', 's16', 's23']) {
      push('a02', s, 'signed', false);
    }
    const a15Peers: Array<[string, 'reflected' | 'checked_in', boolean, string?]> = [
      ['s4', 'reflected', true, '原来班里有这么多我没看过的书。'],
      ['s8', 'reflected', false, '修了三本掉页的书，胶水粘了一手。'],
      ['s11', 'reflected', false, '登记的时候发现少了两本，后来在讲台下面找到了。'],
      ['s19', 'checked_in', false],
    ];
    for (const [sid, st, wit, refl] of a15Peers) {
      push('a15', sid, st, wit, refl);
    }
    return map;
  }

  private seedMemoryDemoTenant() {
    const tid = fixtures.TENANT_ID;
    const now = Date.now();
    const yesterday = new Date(now - DAY).toISOString().slice(0, 10);

    fixtures.PLANS.forEach((pl, idx) => {
      this.plansMem.set(this.tk(tid, pl.id), {
        tenant_id: tid,
        id: pl.id,
        title: pl.title,
        intro: pl.intro,
        channel: pl.channel,
        minutes_per_day: pl.minutes_per_day,
        base_joined_count: pl.joined_count,
        steps: pl.steps.map(([title, action, content_id], sIdx) => ({
          day: sIdx + 1,
          title,
          action,
          ...(content_id ? { content_id } : {}),
        })),
        sort_order: idx + 1,
      });
    });

    const pl1Key = this.enrollKey(tid, 's1', 'pl1');
    this.enrollmentsMem.set(pl1Key, {
      tenant_id: tid,
      user_id: 's1',
      plan_id: 'pl1',
      student_id: 's1',
      joined_at: new Date(now - 3 * DAY).toISOString(),
      updated_at: new Date(now - DAY).toISOString(),
    });
    const pl1Done = new Map<number, { completed_on: string; created_at: string }>();
    for (const d of [1, 2, 3]) {
      pl1Done.set(d, {
        completed_on: yesterday,
        created_at: new Date(now - (4 - d) * DAY).toISOString(),
      });
    }
    this.stepCompletionsMem.set(pl1Key, pl1Done);

    const seedSignups = this.buildDemoSeedSignups();
    for (const a of fixtures.ACTIVITIES) {
      const startBase = now + a.day * DAY;
      const startAt = new Date(new Date(startBase).setHours(a.hour, 0, 0, 0));
      const endAt = new Date(startAt.getTime() + a.hours * HOUR);
      const ownerRoles: Role[] =
        a.organizer_type === 'school'
          ? [Role.headTeacher, Role.psychologist]
          : a.organizer_type === 'committee'
            ? [Role.committee]
            : [Role.committee, Role.community];
      const rows = seedSignups.get(a.id) ?? [];
      const createdAt = new Date(now - 7 * DAY).toISOString();

      this.activitiesMem.set(this.tk(tid, a.id), {
        tenant_id: tid,
        id: a.id,
        school_id: a.organizer_type === 'school' ? 'o-s1' : null,
        class_id: a.id === 'a15' || a.id === 'a16' ? fixtures.CLASS_ID : null,
        creator_id: null,
        edu: a.edu,
        title: a.title,
        organizer: a.organizer,
        organizer_type: a.organizer_type,
        owner_roles: ownerRoles,
        place: a.place,
        start_at: startAt.toISOString(),
        end_at: endAt.toISOString(),
        capacity: a.capacity,
        base_signed: a.signed,
        signup_count: rows.length,
        audience: a.audience,
        intro: a.intro,
        schedule: [...a.schedule],
        bring: [...a.bring],
        safety: a.safety,
        check_in_code: a.code,
        cancelled: false,
        version: 1,
        created_at: createdAt,
        updated_at: createdAt,
      });

      for (const item of rows) {
        const sigId = `asig-seed-${a.id}-${item.sid}`;
        const enc = item.reflection
          ? this.encryptReflection(tid, sigId, item.sid, item.reflection)
          : null;
        this.signupsMem.set(this.signupLookupKey(tid, a.id, item.sid), {
          tenant_id: tid,
          id: sigId,
          activity_id: a.id,
          student_id: item.sid,
          status: item.status,
          witnessed: item.witnessed,
          witnessed_by: item.witnessed ? 't1' : null,
          witnessed_at: item.witnessed ? new Date(now - 4 * DAY).toISOString() : null,
          reflection_ciphertext: enc?.ciphertext ?? null,
          reflection_iv: enc?.iv ?? null,
          reflection_tag: enc?.tag ?? null,
          key_version: enc?.keyVersion ?? 1,
          created_at: createdAt,
          updated_at: createdAt,
        });
      }
    }
  }

  private async ensureSeeded(ctx: TenantCtx): Promise<void> {
    if (!this.pool || ctx.tenantId !== fixtures.TENANT_ID || this.seededPgDemo) return;
    await withTenantConnection(this.pool, ctx, async (client) => {
      const planCount = await client.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM app_runtime.growth_plans WHERE tenant_id = $1`,
        [ctx.tenantId],
      );
      const actCount = await client.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM app_runtime.activities WHERE tenant_id = $1`,
        [ctx.tenantId],
      );
      if ((planCount.rows[0]?.n ?? 0) >= fixtures.PLANS.length && (actCount.rows[0]?.n ?? 0) >= fixtures.ACTIVITIES.length) {
        this.seededPgDemo = true;
        return;
      }

      if ((planCount.rows[0]?.n ?? 0) === 0) {
        for (let idx = 0; idx < fixtures.PLANS.length; idx += 1) {
          const pl = fixtures.PLANS[idx];
          const stepsJson = pl.steps.map(([title, action, content_id], sIdx) => ({
            day: sIdx + 1,
            title,
            action,
            ...(content_id ? { content_id } : {}),
          }));
          await client.query(
            `INSERT INTO app_runtime.growth_plans
               (tenant_id, id, title, intro, channel, minutes_per_day, base_joined_count, steps, sort_order)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9)
             ON CONFLICT (tenant_id, id) DO NOTHING`,
            [ctx.tenantId, pl.id, pl.title, pl.intro, pl.channel, pl.minutes_per_day, pl.joined_count, JSON.stringify(stepsJson), idx + 1],
          );
        }
        await client.query(
          `INSERT INTO app_runtime.plan_enrollments (tenant_id, user_id, plan_id, student_id, joined_at, updated_at)
           VALUES ($1, 's1', 'pl1', 's1', now() - interval '3 days', now() - interval '1 day')
           ON CONFLICT (tenant_id, user_id, plan_id) DO NOTHING`,
          [ctx.tenantId],
        );
        for (const stepDay of [1, 2, 3]) {
          await client.query(
            `INSERT INTO app_runtime.plan_step_completions (tenant_id, user_id, plan_id, step_day, completed_on)
             VALUES ($1, 's1', 'pl1', $2, CURRENT_DATE - 1)
             ON CONFLICT (tenant_id, user_id, plan_id, step_day) DO NOTHING`,
            [ctx.tenantId, stepDay],
          );
        }
      }

      if ((actCount.rows[0]?.n ?? 0) === 0) {
        const now = Date.now();
        const seedSignups = this.buildDemoSeedSignups();
        for (const a of fixtures.ACTIVITIES) {
          const startBase = now + a.day * DAY;
          const startAt = new Date(new Date(startBase).setHours(a.hour, 0, 0, 0));
          const endAt = new Date(startAt.getTime() + a.hours * HOUR);
          const ownerRoles =
            a.organizer_type === 'school'
              ? ['head_teacher', 'psychologist']
              : a.organizer_type === 'committee'
                ? ['committee']
                : ['committee', 'community'];
          const schoolId = a.organizer_type === 'school' ? 'o-s1' : null;
          const classId = a.id === 'a15' || a.id === 'a16' ? fixtures.CLASS_ID : null;
          const seededRows = seedSignups.get(a.id) ?? [];

          await client.query(
            `INSERT INTO app_runtime.activities
               (tenant_id, id, school_id, class_id, creator_id, edu, title, organizer, organizer_type, owner_roles,
                place, start_at, end_at, capacity, base_signed, signup_count, audience, intro, schedule, bring,
                safety, check_in_code, cancelled, version)
             VALUES ($1, $2, $3, $4, NULL, $5, $6, $7, $8, $9::text[],
                     $10, $11::timestamptz, $12::timestamptz, $13, $14, $15, $16, $17, $18::text[], $19::text[],
                     $20, $21, false, 1)
             ON CONFLICT (tenant_id, id) DO NOTHING`,
            [
              ctx.tenantId,
              a.id,
              schoolId,
              classId,
              a.edu,
              a.title,
              a.organizer,
              a.organizer_type,
              ownerRoles,
              a.place,
              startAt.toISOString(),
              endAt.toISOString(),
              a.capacity,
              a.signed,
              seededRows.length,
              a.audience,
              a.intro,
              a.schedule ?? [],
              a.bring ?? [],
              a.safety,
              a.code,
            ],
          );

          for (const item of seededRows) {
            const sigId = `asig-seed-${a.id}-${item.sid}`;
            const enc = item.reflection
              ? this.encryptReflection(ctx.tenantId, sigId, item.sid, item.reflection)
              : null;
            await client.query(
              `INSERT INTO app_runtime.activity_signups
                 (tenant_id, id, activity_id, student_id, status, witnessed, witnessed_by, witnessed_at,
                  reflection_ciphertext, reflection_iv, reflection_tag, key_version)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 1)
               ON CONFLICT (tenant_id, activity_id, student_id) DO NOTHING`,
              [
                ctx.tenantId,
                sigId,
                a.id,
                item.sid,
                item.status,
                item.witnessed,
                item.witnessed ? 't1' : null,
                item.witnessed ? new Date(now - 4 * DAY).toISOString() : null,
                enc?.ciphertext ?? null,
                enc?.iv ?? null,
                enc?.tag ?? null,
              ],
            );
          }
        }
      }
      this.seededPgDemo = true;
    });
  }

  private normalizeActivityRow(r: any): ActivityRow {
    return {
      tenant_id: r.tenant_id,
      id: r.id,
      school_id: r.school_id ?? null,
      class_id: r.class_id ?? null,
      creator_id: r.creator_id ?? null,
      edu: r.edu as FiveEdu,
      title: r.title,
      organizer: r.organizer,
      organizer_type: r.organizer_type as OrganizerType,
      owner_roles: (r.owner_roles ?? []) as Role[],
      place: r.place,
      start_at: new Date(r.start_at).toISOString(),
      end_at: new Date(r.end_at).toISOString(),
      capacity: Number(r.capacity),
      base_signed: Number(r.base_signed ?? 0),
      signup_count: Number(r.signup_count ?? 0),
      audience: r.audience,
      intro: r.intro,
      schedule: Array.isArray(r.schedule) ? r.schedule : [],
      bring: Array.isArray(r.bring) ? r.bring : [],
      safety: r.safety,
      check_in_code: r.check_in_code,
      cancelled: Boolean(r.cancelled),
      version: Number(r.version ?? 1),
      created_at: new Date(r.created_at).toISOString(),
      updated_at: new Date(r.updated_at).toISOString(),
    };
  }

  private normalizePlanRow(r: any): GrowthPlanRow {
    const rawSteps = Array.isArray(r.steps) ? r.steps : [];
    return {
      tenant_id: r.tenant_id,
      id: r.id,
      title: r.title,
      intro: r.intro,
      channel: r.channel as ContentChannel,
      minutes_per_day: Number(r.minutes_per_day),
      base_joined_count: Number(r.base_joined_count ?? 0),
      steps: rawSteps.map((s: any, idx: number) => ({
        day: Number(s.day ?? idx + 1),
        title: String(s.title),
        action: String(s.action),
        ...(s.content_id ? { content_id: String(s.content_id) } : {}),
      })),
      sort_order: Number(r.sort_order ?? 0),
    };
  }

  // ─────────────────────── Plans & Micro-Actions ───────────────────────

  async listPlansWithUserState(ctx: TenantCtx, userId: string, todayIsoDate: string): Promise<PlanWithUserState[]> {
    await this.ensureSeeded(ctx);
    if (!this.pool) {
      const plans = [...this.plansMem.values()]
        .filter((p) => p.tenant_id === ctx.tenantId)
        .sort((a, b) => a.sort_order - b.sort_order || a.id.localeCompare(b.id));
      return plans.map((p) => this.composeMemPlanState(ctx.tenantId, userId, p, todayIsoDate));
    }

    return withTenantConnection(this.pool, ctx, async (client) => {
      return this.queryPlansWithUserState(client, ctx.tenantId, userId, todayIsoDate);
    });
  }

  async findPlanWithUserState(
    ctx: TenantCtx,
    planId: string,
    userId: string,
    todayIsoDate: string,
  ): Promise<PlanWithUserState | null> {
    await this.ensureSeeded(ctx);
    if (!this.pool) {
      const p = this.plansMem.get(this.tk(ctx.tenantId, planId));
      return p ? this.composeMemPlanState(ctx.tenantId, userId, p, todayIsoDate) : null;
    }
    return withTenantConnection(this.pool, ctx, async (client) => {
      const rows = await this.queryPlansWithUserState(client, ctx.tenantId, userId, todayIsoDate, planId);
      return rows[0] ?? null;
    });
  }

  private composeMemPlanState(
    tenantId: string,
    userId: string,
    plan: GrowthPlanRow,
    todayIsoDate: string,
  ): PlanWithUserState {
    const eKey = this.enrollKey(tenantId, userId, plan.id);
    const enrollment = this.enrollmentsMem.get(eKey);
    const doneMap = this.stepCompletionsMem.get(eKey);
    const doneDays = enrollment && doneMap ? [...doneMap.keys()].sort((a, b) => a - b) : [];
    const doneToday =
      Boolean(enrollment && doneMap) &&
      [...(doneMap?.values() ?? [])].some((v) => v.completed_on === todayIsoDate);
    let enrollmentCount = 0;
    for (const e of this.enrollmentsMem.values()) {
      if (e.tenant_id === tenantId && e.plan_id === plan.id) enrollmentCount += 1;
    }
    return {
      ...plan,
      steps: plan.steps.map((s) => ({ ...s })),
      joined: Boolean(enrollment),
      ...(enrollment ? { joined_at: enrollment.joined_at, updated_at: enrollment.updated_at } : {}),
      done_days: doneDays,
      done_today: doneToday,
      enrollment_count: enrollmentCount,
    };
  }

  private async queryPlansWithUserState(
    client: PoolClient,
    tenantId: string,
    userId: string,
    todayIsoDate: string,
    onlyPlanId?: string,
  ): Promise<PlanWithUserState[]> {
    const planRes = await client.query(
      `SELECT * FROM app_runtime.growth_plans
        WHERE tenant_id = $1 AND ($2::text IS NULL OR id = $2)
        ORDER BY sort_order ASC, id ASC`,
      [tenantId, onlyPlanId ?? null],
    );
    if (!planRes.rows.length) return [];

    const enrollCountRes = await client.query<{ plan_id: string; cnt: number }>(
      `SELECT plan_id, count(*)::int AS cnt
         FROM app_runtime.plan_enrollments
        WHERE tenant_id = $1 AND ($2::text IS NULL OR plan_id = $2)
        GROUP BY plan_id`,
      [tenantId, onlyPlanId ?? null],
    );
    const countMap = new Map(enrollCountRes.rows.map((r) => [r.plan_id, r.cnt]));

    const myEnrollRes = await client.query<{
      plan_id: string;
      joined_at: Date | string;
      updated_at: Date | string;
    }>(
      `SELECT plan_id, joined_at, updated_at
         FROM app_runtime.plan_enrollments
        WHERE tenant_id = $1 AND user_id = $2 AND ($3::text IS NULL OR plan_id = $3)`,
      [tenantId, userId, onlyPlanId ?? null],
    );
    const myEnrollMap = new Map(
      myEnrollRes.rows.map((r) => [
        r.plan_id,
        {
          joined_at: new Date(r.joined_at).toISOString(),
          updated_at: new Date(r.updated_at).toISOString(),
        },
      ]),
    );

    const myStepsRes = await client.query<{
      plan_id: string;
      step_day: number;
      completed_on: string;
    }>(
      `SELECT plan_id, step_day, to_char(completed_on, 'YYYY-MM-DD') AS completed_on
         FROM app_runtime.plan_step_completions
        WHERE tenant_id = $1 AND user_id = $2 AND ($3::text IS NULL OR plan_id = $3)
        ORDER BY step_day ASC`,
      [tenantId, userId, onlyPlanId ?? null],
    );
    const stepsByPlan = new Map<string, Array<{ day: number; completed_on: string }>>();
    for (const r of myStepsRes.rows) {
      if (!stepsByPlan.has(r.plan_id)) stepsByPlan.set(r.plan_id, []);
      stepsByPlan.get(r.plan_id)!.push({ day: Number(r.step_day), completed_on: r.completed_on });
    }

    return planRes.rows.map((raw) => {
      const plan = this.normalizePlanRow(raw);
      const myEnroll = myEnrollMap.get(plan.id);
      const stepItems = myEnroll ? (stepsByPlan.get(plan.id) ?? []) : [];
      return {
        ...plan,
        joined: Boolean(myEnroll),
        ...(myEnroll ? { joined_at: myEnroll.joined_at, updated_at: myEnroll.updated_at } : {}),
        done_days: stepItems.map((s) => s.day).sort((a, b) => a - b),
        done_today: stepItems.some((s) => s.completed_on === todayIsoDate),
        enrollment_count: countMap.get(plan.id) ?? 0,
      };
    });
  }

  async joinPlan(
    ctx: TenantCtx,
    planId: string,
    userId: string,
    studentId: string | undefined,
    todayIsoDate: string,
  ): Promise<PlanWithUserState | null> {
    await this.ensureSeeded(ctx);
    if (!this.pool) {
      const plan = this.plansMem.get(this.tk(ctx.tenantId, planId));
      if (!plan) return null;
      const eKey = this.enrollKey(ctx.tenantId, userId, planId);
      if (!this.enrollmentsMem.has(eKey)) {
        const nowIso = new Date().toISOString();
        this.enrollmentsMem.set(eKey, {
          tenant_id: ctx.tenantId,
          user_id: userId,
          plan_id: planId,
          student_id: studentId ?? null,
          joined_at: nowIso,
          updated_at: nowIso,
        });
        this.stepCompletionsMem.set(eKey, new Map());
      }
      return this.composeMemPlanState(ctx.tenantId, userId, plan, todayIsoDate);
    }

    return withTenantConnection(this.pool, ctx, async (client) => {
      const exists = await client.query(
        `SELECT 1 FROM app_runtime.growth_plans WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
        [ctx.tenantId, planId],
      );
      if (!exists.rowCount) return null;
      await client.query(
        `INSERT INTO app_runtime.plan_enrollments (tenant_id, user_id, plan_id, student_id)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (tenant_id, user_id, plan_id) DO NOTHING`,
        [ctx.tenantId, userId, planId, studentId ?? null],
      );
      const rows = await this.queryPlansWithUserState(client, ctx.tenantId, userId, todayIsoDate, planId);
      return rows[0] ?? null;
    });
  }

  async quitPlan(
    ctx: TenantCtx,
    planId: string,
    userId: string,
    todayIsoDate: string,
  ): Promise<PlanWithUserState | null> {
    await this.ensureSeeded(ctx);
    if (!this.pool) {
      const plan = this.plansMem.get(this.tk(ctx.tenantId, planId));
      if (!plan) return null;
      const eKey = this.enrollKey(ctx.tenantId, userId, planId);
      this.enrollmentsMem.delete(eKey);
      this.stepCompletionsMem.delete(eKey);
      return this.composeMemPlanState(ctx.tenantId, userId, plan, todayIsoDate);
    }

    return withTenantConnection(this.pool, ctx, async (client) => {
      const exists = await client.query(
        `SELECT 1 FROM app_runtime.growth_plans WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
        [ctx.tenantId, planId],
      );
      if (!exists.rowCount) return null;
      await client.query(
        `DELETE FROM app_runtime.plan_step_completions WHERE tenant_id = $1 AND user_id = $2 AND plan_id = $3`,
        [ctx.tenantId, userId, planId],
      );
      await client.query(
        `DELETE FROM app_runtime.plan_enrollments WHERE tenant_id = $1 AND user_id = $2 AND plan_id = $3`,
        [ctx.tenantId, userId, planId],
      );
      const rows = await this.queryPlansWithUserState(client, ctx.tenantId, userId, todayIsoDate, planId);
      return rows[0] ?? null;
    });
  }

  async completePlanStep(
    ctx: TenantCtx,
    planId: string,
    userId: string,
    stepDay: number,
    todayIsoDate: string,
  ): Promise<
    | { outcome: 'not_found' }
    | { outcome: 'not_joined'; plan: GrowthPlanRow }
    | { outcome: 'invalid_day'; plan: GrowthPlanRow }
    | { outcome: 'completed'; newlyCompletedStep: boolean; state: PlanWithUserState; step: PlanStepDef }
  > {
    await this.ensureSeeded(ctx);
    if (!this.pool) {
      const plan = this.plansMem.get(this.tk(ctx.tenantId, planId));
      if (!plan) return { outcome: 'not_found' };
      const eKey = this.enrollKey(ctx.tenantId, userId, planId);
      const enrollment = this.enrollmentsMem.get(eKey);
      if (!enrollment) return { outcome: 'not_joined', plan };
      if (!Number.isInteger(stepDay) || stepDay < 1 || stepDay > plan.steps.length) {
        return { outcome: 'invalid_day', plan };
      }
      const doneMap = this.stepCompletionsMem.get(eKey) ?? new Map();
      const newlyCompletedStep = !doneMap.has(stepDay);
      if (newlyCompletedStep) {
        const nowIso = new Date().toISOString();
        doneMap.set(stepDay, { completed_on: todayIsoDate, created_at: nowIso });
        this.stepCompletionsMem.set(eKey, doneMap);
        enrollment.updated_at = nowIso;
      }
      return {
        outcome: 'completed',
        newlyCompletedStep,
        state: this.composeMemPlanState(ctx.tenantId, userId, plan, todayIsoDate),
        step: plan.steps[stepDay - 1],
      };
    }

    return withTenantConnection(this.pool, ctx, async (client) => {
      const planRes = await client.query(
        `SELECT * FROM app_runtime.growth_plans WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
        [ctx.tenantId, planId],
      );
      if (!planRes.rowCount) return { outcome: 'not_found' };
      const plan = this.normalizePlanRow(planRes.rows[0]);

      const enrollRes = await client.query(
        `SELECT 1 FROM app_runtime.plan_enrollments WHERE tenant_id = $1 AND user_id = $2 AND plan_id = $3 FOR UPDATE`,
        [ctx.tenantId, userId, planId],
      );
      if (!enrollRes.rowCount) return { outcome: 'not_joined', plan };

      if (!Number.isInteger(stepDay) || stepDay < 1 || stepDay > plan.steps.length) {
        return { outcome: 'invalid_day', plan };
      }

      const insRes = await client.query(
        `INSERT INTO app_runtime.plan_step_completions (tenant_id, user_id, plan_id, step_day, completed_on)
         VALUES ($1, $2, $3, $4, $5::date)
         ON CONFLICT (tenant_id, user_id, plan_id, step_day) DO NOTHING`,
        [ctx.tenantId, userId, planId, stepDay, todayIsoDate],
      );
      if ((insRes.rowCount ?? 0) > 0) {
        await client.query(
          `UPDATE app_runtime.plan_enrollments SET updated_at = now() WHERE tenant_id = $1 AND user_id = $2 AND plan_id = $3`,
          [ctx.tenantId, userId, planId],
        );
      }

      const rows = await this.queryPlansWithUserState(client, ctx.tenantId, userId, todayIsoDate, planId);
      return {
        outcome: 'completed',
        newlyCompletedStep: (insRes.rowCount ?? 0) > 0,
        state: rows[0]!,
        step: plan.steps[stepDay - 1],
      };
    });
  }

  async isMicroActionDone(ctx: TenantCtx, userId: string, actionDate: string): Promise<boolean> {
    if (!this.pool) {
      return this.microCompletionsMem.has(`${ctx.tenantId}:${userId}:${actionDate}`);
    }
    return withTenantConnection(this.pool, ctx, async (client) => {
      const r = await client.query(
        `SELECT 1 FROM app_runtime.micro_action_completions WHERE tenant_id = $1 AND user_id = $2 AND action_date = $3::date LIMIT 1`,
        [ctx.tenantId, userId, actionDate],
      );
      return (r.rowCount ?? 0) > 0;
    });
  }

  async completeMicroAction(
    ctx: TenantCtx,
    input: { userId: string; studentId: string; actionDate: string; actionId: string; edu: FiveEdu; title: string },
  ): Promise<{ newlyCompleted: boolean }> {
    if (!this.pool) {
      const key = `${ctx.tenantId}:${input.userId}:${input.actionDate}`;
      if (this.microCompletionsMem.has(key)) {
        return { newlyCompleted: false };
      }
      this.microCompletionsMem.set(key, {
        tenant_id: ctx.tenantId,
        user_id: input.userId,
        action_date: input.actionDate,
        student_id: input.studentId,
        action_id: input.actionId,
        edu: input.edu,
        title: input.title,
        created_at: new Date().toISOString(),
      });
      return { newlyCompleted: true };
    }

    return withTenantConnection(this.pool, ctx, async (client) => {
      const r = await client.query(
        `INSERT INTO app_runtime.micro_action_completions
           (tenant_id, user_id, action_date, student_id, action_id, edu, title)
         VALUES ($1, $2, $3::date, $4, $5, $6, $7)
         ON CONFLICT (tenant_id, user_id, action_date) DO NOTHING`,
        [ctx.tenantId, input.userId, input.actionDate, input.studentId, input.actionId, input.edu, input.title],
      );
      return { newlyCompleted: (r.rowCount ?? 0) > 0 };
    });
  }

  // ─────────────────────── Five-Edu Activities ───────────────────────

  async listActivities(
    ctx: TenantCtx,
    filter: { edu?: FiveEdu; schoolId?: string | null } = {},
  ): Promise<ActivityRow[]> {
    await this.ensureSeeded(ctx);
    if (!this.pool) {
      return [...this.activitiesMem.values()]
        .filter((a) => a.tenant_id === ctx.tenantId)
        .filter((a) => !filter.edu || a.edu === filter.edu)
        .filter((a) => !filter.schoolId || !a.school_id || a.school_id === filter.schoolId);
    }

    return withTenantConnection(this.pool, ctx, async (client) => {
      const r = await client.query(
        `SELECT * FROM app_runtime.activities
          WHERE tenant_id = $1
            AND ($2::text IS NULL OR edu = $2)
            AND ($3::text IS NULL OR school_id IS NULL OR school_id = $3)
          ORDER BY start_at ASC, id ASC`,
        [ctx.tenantId, filter.edu ?? null, filter.schoolId ?? null],
      );
      return r.rows.map((row) => this.normalizeActivityRow(row));
    });
  }

  async findActivity(ctx: TenantCtx, activityId: string): Promise<ActivityRow | null> {
    await this.ensureSeeded(ctx);
    if (!this.pool) {
      return this.activitiesMem.get(this.tk(ctx.tenantId, activityId)) ?? null;
    }
    return withTenantConnection(this.pool, ctx, async (client) => {
      const r = await client.query(
        `SELECT * FROM app_runtime.activities WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
        [ctx.tenantId, activityId],
      );
      return r.rows[0] ? this.normalizeActivityRow(r.rows[0]) : null;
    });
  }

  async findStudentSignupMap(
    ctx: TenantCtx,
    studentId: string,
    activityIds?: string[],
  ): Promise<Map<string, DecryptedActivitySignup>> {
    await this.ensureSeeded(ctx);
    const out = new Map<string, DecryptedActivitySignup>();
    if (!studentId) return out;
    if (activityIds && activityIds.length === 0) return out;

    if (!this.pool) {
      const allowSet = activityIds ? new Set(activityIds) : null;
      for (const raw of this.signupsMem.values()) {
        if (raw.tenant_id !== ctx.tenantId || raw.student_id !== studentId) continue;
        if (allowSet && !allowSet.has(raw.activity_id)) continue;
        out.set(raw.activity_id, this.decryptSignup(raw));
      }
      return out;
    }

    return withTenantConnection(this.pool, ctx, async (client) => {
      const r = await client.query<RawActivitySignupRow>(
        `SELECT * FROM app_runtime.activity_signups
          WHERE tenant_id = $1 AND student_id = $2
            AND ($3::text[] IS NULL OR activity_id = ANY($3))`,
        [ctx.tenantId, studentId, activityIds ?? null],
      );
      for (const row of r.rows) {
        out.set(row.activity_id, this.decryptSignup(row));
      }
      return out;
    });
  }

  async listActivitySignups(ctx: TenantCtx, activityId: string): Promise<DecryptedActivitySignup[]> {
    await this.ensureSeeded(ctx);
    if (!this.pool) {
      return [...this.signupsMem.values()]
        .filter((s) => s.tenant_id === ctx.tenantId && s.activity_id === activityId)
        .sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id))
        .map((s) => this.decryptSignup(s));
    }

    return withTenantConnection(this.pool, ctx, async (client) => {
      const r = await client.query<RawActivitySignupRow>(
        `SELECT * FROM app_runtime.activity_signups
          WHERE tenant_id = $1 AND activity_id = $2
          ORDER BY created_at ASC, id ASC`,
        [ctx.tenantId, activityId],
      );
      return r.rows.map((row) => this.decryptSignup(row));
    });
  }

  async createActivity(ctx: TenantCtx, input: CreateActivityInput): Promise<ActivityRow> {
    await this.ensureSeeded(ctx);
    const id = `a-${randomUUID().slice(0, 8)}`;
    const nowIso = new Date().toISOString();

    if (!this.pool) {
      const row: ActivityRow = {
        tenant_id: ctx.tenantId,
        id,
        school_id: input.school_id,
        class_id: input.class_id,
        creator_id: input.creator_id,
        edu: input.edu,
        title: input.title,
        organizer: input.organizer,
        organizer_type: input.organizer_type,
        owner_roles: [...input.owner_roles],
        place: input.place,
        start_at: input.start_at,
        end_at: input.end_at,
        capacity: input.capacity,
        base_signed: 0,
        signup_count: 0,
        audience: input.audience,
        intro: input.intro,
        schedule: [...input.schedule],
        bring: [...input.bring],
        safety: input.safety,
        check_in_code: input.check_in_code,
        cancelled: false,
        version: 1,
        created_at: nowIso,
        updated_at: nowIso,
      };
      this.activitiesMem.set(this.tk(ctx.tenantId, id), row);
      return row;
    }

    return withTenantConnection(this.pool, ctx, async (client) => {
      const r = await client.query(
        `INSERT INTO app_runtime.activities
           (tenant_id, id, school_id, class_id, creator_id, edu, title, organizer, organizer_type, owner_roles,
            place, start_at, end_at, capacity, base_signed, signup_count, audience, intro, schedule, bring,
            safety, check_in_code, cancelled, version)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::text[],
                 $11, $12::timestamptz, $13::timestamptz, $14, 0, 0, $15, $16, $17::text[], $18::text[],
                 $19, $20, false, 1)
         RETURNING *`,
        [
          ctx.tenantId,
          id,
          input.school_id,
          input.class_id,
          input.creator_id,
          input.edu,
          input.title,
          input.organizer,
          input.organizer_type,
          input.owner_roles,
          input.place,
          input.start_at,
          input.end_at,
          input.capacity,
          input.audience,
          input.intro,
          input.schedule,
          input.bring,
          input.safety,
          input.check_in_code,
        ],
      );
      return this.normalizeActivityRow(r.rows[0]);
    });
  }

  /**
   * 活动报名：PostgreSQL 事务内对活动行加 SELECT ... FOR UPDATE 原子校验剩余名额，彻底杜绝高并发超卖
   */
  async signupActivity(ctx: TenantCtx, activityId: string, studentId: string): Promise<SignupOutcome> {
    await this.ensureSeeded(ctx);
    if (!this.pool) {
      return this.withMemLock(this.tk(ctx.tenantId, activityId), async () => {
        const act = this.activitiesMem.get(this.tk(ctx.tenantId, activityId));
        if (!act) return { outcome: 'not_found' };
        const sKey = this.signupLookupKey(ctx.tenantId, activityId, studentId);
        const existing = this.signupsMem.get(sKey);
        if (existing) {
          return { outcome: 'already_signed', activity: { ...act }, signup: this.decryptSignup(existing) };
        }
        if (act.cancelled) return { outcome: 'cancelled', activity: { ...act } };
        if (Date.now() > Date.parse(act.end_at)) return { outcome: 'ended', activity: { ...act } };
        if (act.base_signed + act.signup_count >= act.capacity) {
          return { outcome: 'full', activity: { ...act } };
        }
        const nowIso = new Date().toISOString();
        const rawSignup: RawActivitySignupRow = {
          tenant_id: ctx.tenantId,
          id: `asig-${randomUUID()}`,
          activity_id: activityId,
          student_id: studentId,
          status: 'signed',
          witnessed: false,
          witnessed_by: null,
          witnessed_at: null,
          reflection_ciphertext: null,
          reflection_iv: null,
          reflection_tag: null,
          key_version: 1,
          created_at: nowIso,
          updated_at: nowIso,
        };
        this.signupsMem.set(sKey, rawSignup);
        act.signup_count += 1;
        act.version += 1;
        act.updated_at = nowIso;
        return { outcome: 'created', activity: { ...act }, signup: this.decryptSignup(rawSignup) };
      });
    }

    return withTenantConnection(this.pool, ctx, async (client) => {
      const actRes = await client.query(
        `SELECT * FROM app_runtime.activities WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
        [ctx.tenantId, activityId],
      );
      if (!actRes.rowCount) return { outcome: 'not_found' };
      const act = this.normalizeActivityRow(actRes.rows[0]);

      const existRes = await client.query<RawActivitySignupRow>(
        `SELECT * FROM app_runtime.activity_signups WHERE tenant_id = $1 AND activity_id = $2 AND student_id = $3 LIMIT 1`,
        [ctx.tenantId, activityId, studentId],
      );
      if (existRes.rows[0]) {
        return { outcome: 'already_signed', activity: act, signup: this.decryptSignup(existRes.rows[0]) };
      }

      if (act.cancelled) return { outcome: 'cancelled', activity: act };
      if (Date.now() > Date.parse(act.end_at)) return { outcome: 'ended', activity: act };
      if (act.base_signed + act.signup_count >= act.capacity) {
        return { outcome: 'full', activity: act };
      }

      const sigId = `asig-${randomUUID()}`;
      const insSignup = await client.query<RawActivitySignupRow>(
        `INSERT INTO app_runtime.activity_signups
           (tenant_id, id, activity_id, student_id, status, witnessed)
         VALUES ($1, $2, $3, $4, 'signed', false)
         RETURNING *`,
        [ctx.tenantId, sigId, activityId, studentId],
      );
      const updAct = await client.query(
        `UPDATE app_runtime.activities
            SET signup_count = signup_count + 1,
                version = version + 1,
                updated_at = now()
          WHERE tenant_id = $1 AND id = $2
          RETURNING *`,
        [ctx.tenantId, activityId],
      );
      return {
        outcome: 'created',
        activity: this.normalizeActivityRow(updAct.rows[0]),
        signup: this.decryptSignup(insSignup.rows[0]),
      };
    });
  }

  async cancelActivitySignup(ctx: TenantCtx, activityId: string, studentId: string): Promise<CancelSignupOutcome> {
    await this.ensureSeeded(ctx);
    if (!this.pool) {
      return this.withMemLock(this.tk(ctx.tenantId, activityId), async () => {
        const act = this.activitiesMem.get(this.tk(ctx.tenantId, activityId));
        if (!act) return { outcome: 'not_found' };
        const sKey = this.signupLookupKey(ctx.tenantId, activityId, studentId);
        const existing = this.signupsMem.get(sKey);
        if (!existing) return { outcome: 'not_signed', activity: { ...act } };
        if (existing.status !== 'signed') {
          return { outcome: 'already_checked_in', activity: { ...act } };
        }
        this.signupsMem.delete(sKey);
        act.signup_count = Math.max(0, act.signup_count - 1);
        act.version += 1;
        act.updated_at = new Date().toISOString();
        return { outcome: 'cancelled_signup', activity: { ...act } };
      });
    }

    return withTenantConnection(this.pool, ctx, async (client) => {
      const actRes = await client.query(
        `SELECT * FROM app_runtime.activities WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
        [ctx.tenantId, activityId],
      );
      if (!actRes.rowCount) return { outcome: 'not_found' };
      const act = this.normalizeActivityRow(actRes.rows[0]);

      const existRes = await client.query<RawActivitySignupRow>(
        `SELECT * FROM app_runtime.activity_signups
          WHERE tenant_id = $1 AND activity_id = $2 AND student_id = $3
          FOR UPDATE`,
        [ctx.tenantId, activityId, studentId],
      );
      const existing = existRes.rows[0];
      if (!existing) return { outcome: 'not_signed', activity: act };
      if (existing.status !== 'signed') {
        return { outcome: 'already_checked_in', activity: act };
      }

      await client.query(
        `DELETE FROM app_runtime.activity_signups WHERE tenant_id = $1 AND id = $2 AND student_id = $3`,
        [ctx.tenantId, existing.id, studentId],
      );
      const updAct = await client.query(
        `UPDATE app_runtime.activities
            SET signup_count = GREATEST(0, signup_count - 1),
                version = version + 1,
                updated_at = now()
          WHERE tenant_id = $1 AND id = $2
          RETURNING *`,
        [ctx.tenantId, activityId],
      );
      return { outcome: 'cancelled_signup', activity: this.normalizeActivityRow(updAct.rows[0]) };
    });
  }

  async checkInActivity(
    ctx: TenantCtx,
    activityId: string,
    studentId: string,
    code: string,
  ): Promise<CheckInOutcome> {
    await this.ensureSeeded(ctx);
    if (!this.pool) {
      return this.withMemLock(this.tk(ctx.tenantId, activityId), async () => {
        const act = this.activitiesMem.get(this.tk(ctx.tenantId, activityId));
        if (!act) return { outcome: 'not_found' };
        const sKey = this.signupLookupKey(ctx.tenantId, activityId, studentId);
        const existing = this.signupsMem.get(sKey);
        if (!existing) return { outcome: 'not_signed', activity: { ...act } };
        if (code !== act.check_in_code) return { outcome: 'wrong_code', activity: { ...act } };
        if (existing.status === 'signed') {
          existing.status = 'checked_in';
          existing.updated_at = new Date().toISOString();
        }
        return { outcome: 'checked_in', activity: { ...act }, signup: this.decryptSignup(existing) };
      });
    }

    return withTenantConnection(this.pool, ctx, async (client) => {
      const actRes = await client.query(
        `SELECT * FROM app_runtime.activities WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
        [ctx.tenantId, activityId],
      );
      if (!actRes.rowCount) return { outcome: 'not_found' };
      const act = this.normalizeActivityRow(actRes.rows[0]);

      const existRes = await client.query<RawActivitySignupRow>(
        `SELECT * FROM app_runtime.activity_signups
          WHERE tenant_id = $1 AND activity_id = $2 AND student_id = $3
          FOR UPDATE`,
        [ctx.tenantId, activityId, studentId],
      );
      const existing = existRes.rows[0];
      if (!existing) return { outcome: 'not_signed', activity: act };
      if (code !== act.check_in_code) return { outcome: 'wrong_code', activity: act };

      if (existing.status === 'signed') {
        const upd = await client.query<RawActivitySignupRow>(
          `UPDATE app_runtime.activity_signups
              SET status = 'checked_in', updated_at = now()
            WHERE tenant_id = $1 AND id = $2
            RETURNING *`,
          [ctx.tenantId, existing.id],
        );
        return { outcome: 'checked_in', activity: act, signup: this.decryptSignup(upd.rows[0]) };
      }
      return { outcome: 'checked_in', activity: act, signup: this.decryptSignup(existing) };
    });
  }

  async reflectActivity(
    ctx: TenantCtx,
    activityId: string,
    studentId: string,
    reflectionText: string,
  ): Promise<ReflectOutcome> {
    await this.ensureSeeded(ctx);
    if (!this.pool) {
      return this.withMemLock(this.tk(ctx.tenantId, activityId), async () => {
        const act = this.activitiesMem.get(this.tk(ctx.tenantId, activityId));
        if (!act) return { outcome: 'not_found' };
        const sKey = this.signupLookupKey(ctx.tenantId, activityId, studentId);
        const existing = this.signupsMem.get(sKey);
        if (!existing || existing.status === 'signed') {
          return { outcome: 'not_checked_in', activity: { ...act } };
        }
        const firstReflection = existing.status !== 'reflected';
        const enc = this.encryptReflection(ctx.tenantId, existing.id, studentId, reflectionText);
        existing.status = 'reflected';
        existing.reflection_ciphertext = enc.ciphertext;
        existing.reflection_iv = enc.iv;
        existing.reflection_tag = enc.tag;
        existing.key_version = enc.keyVersion;
        existing.updated_at = new Date().toISOString();
        return {
          outcome: 'reflected',
          firstReflection,
          activity: { ...act },
          signup: this.decryptSignup(existing),
        };
      });
    }

    return withTenantConnection(this.pool, ctx, async (client) => {
      const actRes = await client.query(
        `SELECT * FROM app_runtime.activities WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
        [ctx.tenantId, activityId],
      );
      if (!actRes.rowCount) return { outcome: 'not_found' };
      const act = this.normalizeActivityRow(actRes.rows[0]);

      const existRes = await client.query<RawActivitySignupRow>(
        `SELECT * FROM app_runtime.activity_signups
          WHERE tenant_id = $1 AND activity_id = $2 AND student_id = $3
          FOR UPDATE`,
        [ctx.tenantId, activityId, studentId],
      );
      const existing = existRes.rows[0];
      if (!existing || existing.status === 'signed') {
        return { outcome: 'not_checked_in', activity: act };
      }

      const firstReflection = existing.status !== 'reflected';
      const enc = this.encryptReflection(ctx.tenantId, existing.id, studentId, reflectionText);
      const upd = await client.query<RawActivitySignupRow>(
        `UPDATE app_runtime.activity_signups
            SET status = 'reflected',
                reflection_ciphertext = $3,
                reflection_iv = $4,
                reflection_tag = $5,
                key_version = $6,
                updated_at = now()
          WHERE tenant_id = $1 AND id = $2
          RETURNING *`,
        [ctx.tenantId, existing.id, enc.ciphertext, enc.iv, enc.tag, enc.keyVersion],
      );
      return {
        outcome: 'reflected',
        firstReflection,
        activity: act,
        signup: this.decryptSignup(upd.rows[0]),
      };
    });
  }

  async witnessActivitySignup(
    ctx: TenantCtx,
    input: {
      activityId: string;
      studentId: string;
      witnessUserId: string;
      witnessRole: string;
      witnessLabel: string;
    },
  ): Promise<WitnessOutcome> {
    await this.ensureSeeded(ctx);
    if (!this.pool) {
      return this.withMemLock(this.tk(ctx.tenantId, input.activityId), async () => {
        const act = this.activitiesMem.get(this.tk(ctx.tenantId, input.activityId));
        if (!act) return { outcome: 'not_found' };
        const sKey = this.signupLookupKey(ctx.tenantId, input.activityId, input.studentId);
        const existing = this.signupsMem.get(sKey);
        if (!existing || existing.status === 'signed') {
          return { outcome: 'not_checked_in', activity: { ...act } };
        }
        const newlyWitnessed = !existing.witnessed;
        const nowIso = new Date().toISOString();
        existing.witnessed = true;
        existing.witnessed_by = input.witnessUserId;
        existing.witnessed_at = existing.witnessed_at ?? nowIso;
        existing.updated_at = nowIso;
        if (newlyWitnessed) {
          this.memSeq += 1;
          const logs = this.witnessLogsMem.get(ctx.tenantId) ?? [];
          logs.push({
            tenant_id: ctx.tenantId,
            id: `awl-${randomUUID()}`,
            activity_id: input.activityId,
            student_id: input.studentId,
            witness_user_id: input.witnessUserId,
            witness_role: input.witnessRole,
            witness_label: input.witnessLabel,
            seq: this.memSeq,
            created_at: nowIso,
          });
          this.witnessLogsMem.set(ctx.tenantId, logs);
        }
        return { outcome: 'witnessed', newlyWitnessed, activity: { ...act }, signup: this.decryptSignup(existing) };
      });
    }

    return withTenantConnection(this.pool, ctx, async (client) => {
      const actRes = await client.query(
        `SELECT * FROM app_runtime.activities WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
        [ctx.tenantId, input.activityId],
      );
      if (!actRes.rowCount) return { outcome: 'not_found' };
      const act = this.normalizeActivityRow(actRes.rows[0]);

      const existRes = await client.query<RawActivitySignupRow>(
        `SELECT * FROM app_runtime.activity_signups
          WHERE tenant_id = $1 AND activity_id = $2 AND student_id = $3
          FOR UPDATE`,
        [ctx.tenantId, input.activityId, input.studentId],
      );
      const existing = existRes.rows[0];
      if (!existing || existing.status === 'signed') {
        return { outcome: 'not_checked_in', activity: act };
      }

      const newlyWitnessed = !existing.witnessed;
      const updRes = await client.query<RawActivitySignupRow>(
        `UPDATE app_runtime.activity_signups
            SET witnessed = true,
                witnessed_by = $3,
                witnessed_at = COALESCE(witnessed_at, now()),
                updated_at = now()
          WHERE tenant_id = $1 AND id = $2
          RETURNING *`,
        [ctx.tenantId, existing.id, input.witnessUserId],
      );
      if (newlyWitnessed) {
        await client.query(
          `INSERT INTO app_runtime.activity_witness_logs
             (tenant_id, id, activity_id, student_id, witness_user_id, witness_role, witness_label)
           VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [
            ctx.tenantId,
            `awl-${randomUUID()}`,
            input.activityId,
            input.studentId,
            input.witnessUserId,
            input.witnessRole,
            input.witnessLabel,
          ],
        );
      }
      return {
        outcome: 'witnessed',
        newlyWitnessed,
        activity: act,
        signup: this.decryptSignup(updRes.rows[0]),
      };
    });
  }

  /** 供单测核验离线内存态原始密文结构（零明文列、AAD 移植防篡改） */
  inspectRawMemorySignup(tenantId: string, activityId: string, studentId: string): RawActivitySignupRow | null {
    const raw = this.signupsMem.get(this.signupLookupKey(tenantId, activityId, studentId));
    return raw ? { ...raw } : null;
  }

  /** 仅离线单测模拟数据库层密文移植篡改，验证 AAD 验签失败 */
  overwriteRawMemoryEnvelopeForTest(
    tenantId: string,
    activityId: string,
    studentId: string,
    envelope: { ciphertext: string; iv: string; tag: string; keyVersion?: number },
  ): void {
    const raw = this.signupsMem.get(this.signupLookupKey(tenantId, activityId, studentId));
    if (!raw) throw new Error('Target signup not found in memory');
    raw.reflection_ciphertext = envelope.ciphertext;
    raw.reflection_iv = envelope.iv;
    raw.reflection_tag = envelope.tag;
    if (envelope.keyVersion !== undefined) raw.key_version = envelope.keyVersion;
  }
}
