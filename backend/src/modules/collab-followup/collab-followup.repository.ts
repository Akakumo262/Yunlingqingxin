import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { fixtures } from '@yunling/contracts/dist/mock';
import type { AppointmentStatus, AppointmentTopic, NoteKind } from '@yunling/contracts';
import { CryptoEnvelopeService } from '../../common/crypto-envelope';
import { Problem } from '../../common/problem';
import { withTenantConnection, type TenantCtx } from '../../infra/db';

export const COLLAB_CRYPTO_DOMAIN = 'collab_followup';

const DAY = 86_400_000;
const HOUR = 3_600_000;

export interface AppointmentSlotRow {
  tenant_id: string;
  id: string;
  school_id: string;
  counselor_id: string;
  counselor_name: string;
  slot_date: string;
  slot_time: string;
  place: string;
  available: boolean;
  version: number;
  created_at: string;
  updated_at: string;
}

export interface AppointmentRow {
  tenant_id: string;
  id: string;
  slot_id: string;
  school_id: string;
  counselor_id: string;
  student_id: string;
  topic: AppointmentTopic;
  status: AppointmentStatus;
  note_ciphertext: string | null;
  note_iv: string | null;
  note_tag: string | null;
  key_version: number;
  version: number;
  confirmed_at: string | null;
  cancelled_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface AppointmentWithSlot {
  appointment: AppointmentRow;
  slot: AppointmentSlotRow;
}

export interface HomeSchoolNoteRow {
  tenant_id: string;
  id: string;
  school_id: string;
  class_id: string;
  student_id: string;
  teacher_id: string;
  from_name: string;
  kind: NoteKind;
  content_ciphertext: string;
  content_iv: string;
  content_tag: string;
  key_version: number;
  read_at: string | null;
  replied_at: string | null;
  version: number;
  created_at: string;
  updated_at: string;
}

export interface HomeSchoolNoteReplyRow {
  tenant_id: string;
  id: string;
  note_id: string;
  student_id: string;
  guardian_id: string;
  body_ciphertext: string;
  body_iv: string;
  body_tag: string;
  key_version: number;
  seq: number;
  created_at: string;
}

export interface ClassPushRow {
  tenant_id: string;
  id: string;
  school_id: string;
  class_id: string;
  content_id: string;
  teacher_id: string;
  teacher_name: string;
  message: string | null;
  base_completed_count: number;
  seq: number;
  created_at: string;
}

export type BookAppointmentResult =
  | { outcome: 'slot_not_found' }
  | { outcome: 'cross_school'; slot: AppointmentSlotRow }
  | { outcome: 'slot_expired'; slot: AppointmentSlotRow }
  | { outcome: 'slot_taken' }
  | { outcome: 'created'; appointment: AppointmentRow; slot: AppointmentSlotRow };

export type TransitionAppointmentResult =
  | { outcome: 'not_found' }
  | { outcome: 'forbidden'; appointment: AppointmentRow; slot: AppointmentSlotRow }
  | { outcome: 'illegal_transition'; appointment: AppointmentRow; slot: AppointmentSlotRow }
  | { outcome: 'version_conflict'; appointment: AppointmentRow; slot: AppointmentSlotRow }
  | { outcome: 'updated'; appointment: AppointmentRow; slot: AppointmentSlotRow };

export type ReplyNoteResult =
  | { outcome: 'not_found' }
  | { outcome: 'forbidden'; note: HomeSchoolNoteRow }
  | { outcome: 'version_conflict'; note: HomeSchoolNoteRow }
  | { outcome: 'replied'; note: HomeSchoolNoteRow; reply: HomeSchoolNoteReplyRow };

function toIso(val: unknown): string {
  if (!val) return new Date().toISOString();
  if (val instanceof Date) return val.toISOString();
  const parsed = Date.parse(String(val));
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : String(val);
}

function toNullableIso(val: unknown): string | null {
  if (val === null || val === undefined) return null;
  return toIso(val);
}

function toDateOnly(val: unknown): string {
  if (typeof val === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(val)) return val;
  if (val instanceof Date) return val.toISOString().slice(0, 10);
  return String(val).slice(0, 10);
}

export class CollabFollowupRepository {
  public readonly crypto: CryptoEnvelopeService;

  private readonly slotsMem = new Map<string, AppointmentSlotRow>();
  private readonly appointmentsMem = new Map<string, AppointmentRow>();
  private readonly notesMem = new Map<string, HomeSchoolNoteRow>();
  private readonly repliesMem = new Map<string, HomeSchoolNoteReplyRow[]>();
  private readonly pushesMem = new Map<string, ClassPushRow[]>();
  private readonly slotLocks = new Map<string, Promise<void>>();
  private readonly seededPgTenants = new Set<string>();
  private memSeq = 100;

  constructor(
    private readonly pool: Pool | null,
    crypto?: CryptoEnvelopeService,
  ) {
    this.crypto = crypto ?? new CryptoEnvelopeService();
    this.seedMemoryDemoTenant(fixtures.TENANT_ID);
  }

  private k(tenantId: string, id: string): string {
    return `${tenantId}:${id}`;
  }

  private async withMemorySlotLock<T>(tenantId: string, slotId: string, fn: () => Promise<T>): Promise<T> {
    const lockKey = this.k(tenantId, slotId);
    const prev = this.slotLocks.get(lockKey) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.slotLocks.set(
      lockKey,
      prev.then(() => gate),
    );
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private buildDemoSlotSeeds(now = Date.now()): Array<Omit<AppointmentSlotRow, 'tenant_id'>> {
    const nowIso = new Date(now).toISOString();
    const out: Array<Omit<AppointmentSlotRow, 'tenant_id'>> = [];
    for (let d = 1; out.length < 8; d += 1) {
      const day = new Date(now + d * DAY);
      if (day.getDay() === 0 || day.getDay() === 6) continue;
      const dateStr = day.toISOString().slice(0, 10);
      for (const slotTime of ['12:30—13:00', '16:40—17:10']) {
        out.push({
          id: `sl${out.length + 1}`,
          school_id: 'o-s1',
          counselor_id: 't2',
          counselor_name: '周老师',
          slot_date: dateStr,
          slot_time: slotTime,
          place: '综合楼二楼 心理辅导室',
          available: out.length !== 1,
          version: 1,
          created_at: nowIso,
          updated_at: nowIso,
        });
      }
    }
    out.push({
      id: 'sl-os2-1',
      school_id: 'o-s2',
      counselor_id: 't6',
      counselor_name: '林老师',
      slot_date: out[0].slot_date,
      slot_time: '12:30—13:00',
      place: '二中办公楼三楼 心理室',
      available: true,
      version: 1,
      created_at: nowIso,
      updated_at: nowIso,
    });
    return out;
  }

  private seedMemoryDemoTenant(tenantId: string) {
    if (tenantId !== fixtures.TENANT_ID) return;
    if (this.slotsMem.has(this.k(tenantId, 'sl1'))) return;

    const now = Date.now();
    for (const s of this.buildDemoSlotSeeds(now)) {
      this.slotsMem.set(this.k(tenantId, s.id), { ...s, tenant_id: tenantId });
    }

    const ap1Note = this.crypto.encrypt(COLLAB_CRYPTO_DOMAIN, '想聊聊和同桌的事', {
      tenantId,
      table: 'app_runtime.appointments',
      recordId: 'ap1',
      subjectId: 's8',
      field: 'note',
    });
    const ap1Created = new Date(now - 1 * DAY).toISOString();
    const ap1Confirmed = new Date(now - 1 * DAY + HOUR).toISOString();
    this.appointmentsMem.set(this.k(tenantId, 'ap1'), {
      tenant_id: tenantId,
      id: 'ap1',
      slot_id: 'sl2',
      school_id: 'o-s1',
      counselor_id: 't2',
      student_id: 's8',
      topic: 'peer',
      status: 'confirmed',
      note_ciphertext: ap1Note.ciphertext,
      note_iv: ap1Note.iv,
      note_tag: ap1Note.tag,
      key_version: ap1Note.keyVersion,
      version: 1,
      confirmed_at: ap1Confirmed,
      cancelled_at: null,
      created_at: ap1Created,
      updated_at: ap1Confirmed,
    });

    const no1Enc = this.crypto.encrypt(
      COLLAB_CRYPTO_DOMAIN,
      '青禾这周主动帮同学讲了一道数学题，讲得很清楚。想让您也知道。',
      {
        tenantId,
        table: 'app_runtime.home_school_notes',
        recordId: 'no1',
        subjectId: 's1',
        field: 'content',
      },
    );
    const no1At = new Date(now - 1 * DAY).toISOString();
    this.notesMem.set(this.k(tenantId, 'no1'), {
      tenant_id: tenantId,
      id: 'no1',
      school_id: 'o-s1',
      class_id: fixtures.CLASS_ID,
      student_id: 's1',
      teacher_id: 't1',
      from_name: '李老师',
      kind: 'praise',
      content_ciphertext: no1Enc.ciphertext,
      content_iv: no1Enc.iv,
      content_tag: no1Enc.tag,
      key_version: no1Enc.keyVersion,
      read_at: null,
      replied_at: null,
      version: 1,
      created_at: no1At,
      updated_at: no1At,
    });

    const no2Enc = this.crypto.encrypt(
      COLLAB_CRYPTO_DOMAIN,
      '小满最近上课容易走神。想了解一下他在家里睡觉、吃饭有没有变化。',
      {
        tenantId,
        table: 'app_runtime.home_school_notes',
        recordId: 'no2',
        subjectId: 's3',
        field: 'content',
      },
    );
    const no2At = new Date(now - 2 * DAY).toISOString();
    const no2ReadAt = new Date(now - 2 * DAY + 3 * HOUR).toISOString();
    const no2ReplyAt = new Date(now - 2 * DAY + 4 * HOUR).toISOString();
    this.notesMem.set(this.k(tenantId, 'no2'), {
      tenant_id: tenantId,
      id: 'no2',
      school_id: 'o-s1',
      class_id: fixtures.CLASS_ID,
      student_id: 's3',
      teacher_id: 't1',
      from_name: '李老师',
      kind: 'care',
      content_ciphertext: no2Enc.ciphertext,
      content_iv: no2Enc.iv,
      content_tag: no2Enc.tag,
      key_version: no2Enc.keyVersion,
      read_at: no2ReadAt,
      replied_at: no2ReplyAt,
      version: 2,
      created_at: no2At,
      updated_at: no2ReplyAt,
    });

    const nr2Enc = this.crypto.encrypt(
      COLLAB_CRYPTO_DOMAIN,
      '老师好，他这几天确实睡得晚，我们在外地，晚上打电话多问问。',
      {
        tenantId,
        table: 'app_runtime.home_school_note_replies',
        recordId: 'nr-seed-no2',
        subjectId: 's3',
        field: 'body',
      },
    );
    this.repliesMem.set(this.k(tenantId, 'no2'), [
      {
        tenant_id: tenantId,
        id: 'nr-seed-no2',
        note_id: 'no2',
        student_id: 's3',
        guardian_id: 'g-seed-s3',
        body_ciphertext: nr2Enc.ciphertext,
        body_iv: nr2Enc.iv,
        body_tag: nr2Enc.tag,
        key_version: nr2Enc.keyVersion,
        seq: 1,
        created_at: no2ReplyAt,
      },
    ]);

    this.pushesMem.set(this.k(tenantId, fixtures.CLASS_ID), [
      {
        tenant_id: tenantId,
        id: 'pu1',
        school_id: 'o-s1',
        class_id: fixtures.CLASS_ID,
        content_id: 'lrn12',
        teacher_id: 't1',
        teacher_name: '李老师',
        message: '下周月考，考前可以看看这篇。',
        base_completed_count: 14,
        seq: 1,
        created_at: new Date(now - 1 * DAY).toISOString(),
      },
    ]);
  }

  private async ensureDemoSeeded(ctx: TenantCtx, client: PoolClient): Promise<void> {
    if (ctx.tenantId !== fixtures.TENANT_ID || this.seededPgTenants.has(ctx.tenantId)) return;
    const check = await client.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM app_runtime.appointment_slots WHERE tenant_id = $1`,
      [ctx.tenantId],
    );
    if ((check.rows[0]?.n ?? 0) > 0) {
      this.seededPgTenants.add(ctx.tenantId);
      return;
    }

    const now = Date.now();
    const tid = ctx.tenantId;
    for (const s of this.buildDemoSlotSeeds(now)) {
      await client.query(
        `INSERT INTO app_runtime.appointment_slots
           (tenant_id, id, school_id, counselor_id, counselor_name, slot_date, slot_time, place, available, version)
         VALUES ($1, $2, $3, $4, $5, $6::date, $7, $8, $9, 1)
         ON CONFLICT (tenant_id, id) DO NOTHING`,
        [tid, s.id, s.school_id, s.counselor_id, s.counselor_name, s.slot_date, s.slot_time, s.place, s.available],
      );
    }

    const ap1Note = this.crypto.encrypt(COLLAB_CRYPTO_DOMAIN, '想聊聊和同桌的事', {
      tenantId: tid,
      table: 'app_runtime.appointments',
      recordId: 'ap1',
      subjectId: 's8',
      field: 'note',
    });
    const ap1Created = new Date(now - 1 * DAY).toISOString();
    const ap1Confirmed = new Date(now - 1 * DAY + HOUR).toISOString();
    await client.query(
      `INSERT INTO app_runtime.appointments
         (tenant_id, id, slot_id, school_id, counselor_id, student_id, topic, status,
          note_ciphertext, note_iv, note_tag, key_version, version, confirmed_at, created_at, updated_at)
       VALUES ($1, 'ap1', 'sl2', 'o-s1', 't2', 's8', 'peer', 'confirmed',
               $2, $3, $4, $5, 1, $6::timestamptz, $7::timestamptz, $6::timestamptz)
       ON CONFLICT (tenant_id, id) DO NOTHING`,
      [tid, ap1Note.ciphertext, ap1Note.iv, ap1Note.tag, ap1Note.keyVersion, ap1Confirmed, ap1Created],
    );

    const no1Enc = this.crypto.encrypt(
      COLLAB_CRYPTO_DOMAIN,
      '青禾这周主动帮同学讲了一道数学题，讲得很清楚。想让您也知道。',
      { tenantId: tid, table: 'app_runtime.home_school_notes', recordId: 'no1', subjectId: 's1', field: 'content' },
    );
    const no1At = new Date(now - 1 * DAY).toISOString();
    await client.query(
      `INSERT INTO app_runtime.home_school_notes
         (tenant_id, id, school_id, class_id, student_id, teacher_id, from_name, kind,
          content_ciphertext, content_iv, content_tag, key_version, version, created_at, updated_at)
       VALUES ($1, 'no1', 'o-s1', $2, 's1', 't1', '李老师', 'praise',
               $3, $4, $5, $6, 1, $7::timestamptz, $7::timestamptz)
       ON CONFLICT (tenant_id, id) DO NOTHING`,
      [tid, fixtures.CLASS_ID, no1Enc.ciphertext, no1Enc.iv, no1Enc.tag, no1Enc.keyVersion, no1At],
    );

    const no2Enc = this.crypto.encrypt(
      COLLAB_CRYPTO_DOMAIN,
      '小满最近上课容易走神。想了解一下他在家里睡觉、吃饭有没有变化。',
      { tenantId: tid, table: 'app_runtime.home_school_notes', recordId: 'no2', subjectId: 's3', field: 'content' },
    );
    const no2At = new Date(now - 2 * DAY).toISOString();
    const no2ReadAt = new Date(now - 2 * DAY + 3 * HOUR).toISOString();
    const no2ReplyAt = new Date(now - 2 * DAY + 4 * HOUR).toISOString();
    await client.query(
      `INSERT INTO app_runtime.home_school_notes
         (tenant_id, id, school_id, class_id, student_id, teacher_id, from_name, kind,
          content_ciphertext, content_iv, content_tag, key_version, read_at, replied_at, version, created_at, updated_at)
       VALUES ($1, 'no2', 'o-s1', $2, 's3', 't1', '李老师', 'care',
               $3, $4, $5, $6, $7::timestamptz, $8::timestamptz, 2, $9::timestamptz, $8::timestamptz)
       ON CONFLICT (tenant_id, id) DO NOTHING`,
      [tid, fixtures.CLASS_ID, no2Enc.ciphertext, no2Enc.iv, no2Enc.tag, no2Enc.keyVersion, no2ReadAt, no2ReplyAt, no2At],
    );

    const nr2Enc = this.crypto.encrypt(
      COLLAB_CRYPTO_DOMAIN,
      '老师好，他这几天确实睡得晚，我们在外地，晚上打电话多问问。',
      { tenantId: tid, table: 'app_runtime.home_school_note_replies', recordId: 'nr-seed-no2', subjectId: 's3', field: 'body' },
    );
    await client.query(
      `INSERT INTO app_runtime.home_school_note_replies
         (tenant_id, id, note_id, student_id, guardian_id, body_ciphertext, body_iv, body_tag, key_version, created_at)
       VALUES ($1, 'nr-seed-no2', 'no2', 's3', 'g-seed-s3', $2, $3, $4, $5, $6::timestamptz)
       ON CONFLICT (tenant_id, id) DO NOTHING`,
      [tid, nr2Enc.ciphertext, nr2Enc.iv, nr2Enc.tag, nr2Enc.keyVersion, no2ReplyAt],
    );

    await client.query(
      `INSERT INTO app_runtime.class_pushes
         (tenant_id, id, school_id, class_id, content_id, teacher_id, teacher_name, message, base_completed_count, created_at)
       VALUES ($1, 'pu1', 'o-s1', $2, 'lrn12', 't1', '李老师', '下周月考，考前可以看看这篇。', 14, $3::timestamptz)
       ON CONFLICT (tenant_id, id) DO NOTHING`,
      [tid, fixtures.CLASS_ID, new Date(now - 1 * DAY).toISOString()],
    );

    this.seededPgTenants.add(ctx.tenantId);
  }

  private normalizeSlotRow(r: Record<string, unknown>): AppointmentSlotRow {
    return {
      tenant_id: String(r.tenant_id),
      id: String(r.id),
      school_id: String(r.school_id),
      counselor_id: String(r.counselor_id),
      counselor_name: String(r.counselor_name),
      slot_date: toDateOnly(r.slot_date),
      slot_time: String(r.slot_time),
      place: String(r.place),
      available: Boolean(r.available),
      version: Number(r.version ?? 1),
      created_at: toIso(r.created_at),
      updated_at: toIso(r.updated_at),
    };
  }

  private normalizeAppointmentRow(r: Record<string, unknown>): AppointmentRow {
    return {
      tenant_id: String(r.tenant_id),
      id: String(r.id),
      slot_id: String(r.slot_id),
      school_id: String(r.school_id),
      counselor_id: String(r.counselor_id),
      student_id: String(r.student_id),
      topic: String(r.topic) as AppointmentTopic,
      status: String(r.status) as AppointmentStatus,
      note_ciphertext: r.note_ciphertext ? String(r.note_ciphertext) : null,
      note_iv: r.note_iv ? String(r.note_iv) : null,
      note_tag: r.note_tag ? String(r.note_tag) : null,
      key_version: Number(r.key_version ?? 1),
      version: Number(r.version ?? 1),
      confirmed_at: toNullableIso(r.confirmed_at),
      cancelled_at: toNullableIso(r.cancelled_at),
      created_at: toIso(r.created_at),
      updated_at: toIso(r.updated_at),
    };
  }

  private normalizeNoteRow(r: Record<string, unknown>): HomeSchoolNoteRow {
    return {
      tenant_id: String(r.tenant_id),
      id: String(r.id),
      school_id: String(r.school_id),
      class_id: String(r.class_id),
      student_id: String(r.student_id),
      teacher_id: String(r.teacher_id),
      from_name: String(r.from_name),
      kind: String(r.kind) as NoteKind,
      content_ciphertext: String(r.content_ciphertext),
      content_iv: String(r.content_iv),
      content_tag: String(r.content_tag),
      key_version: Number(r.key_version ?? 1),
      read_at: toNullableIso(r.read_at),
      replied_at: toNullableIso(r.replied_at),
      version: Number(r.version ?? 1),
      created_at: toIso(r.created_at),
      updated_at: toIso(r.updated_at),
    };
  }

  private normalizeReplyRow(r: Record<string, unknown>): HomeSchoolNoteReplyRow {
    return {
      tenant_id: String(r.tenant_id),
      id: String(r.id),
      note_id: String(r.note_id),
      student_id: String(r.student_id),
      guardian_id: String(r.guardian_id),
      body_ciphertext: String(r.body_ciphertext),
      body_iv: String(r.body_iv),
      body_tag: String(r.body_tag),
      key_version: Number(r.key_version ?? 1),
      seq: Number(r.seq ?? 1),
      created_at: toIso(r.created_at),
    };
  }

  private normalizePushRow(r: Record<string, unknown>): ClassPushRow {
    return {
      tenant_id: String(r.tenant_id),
      id: String(r.id),
      school_id: String(r.school_id),
      class_id: String(r.class_id),
      content_id: String(r.content_id),
      teacher_id: String(r.teacher_id),
      teacher_name: String(r.teacher_name),
      message: r.message !== null && r.message !== undefined ? String(r.message) : null,
      base_completed_count: Number(r.base_completed_count ?? 0),
      seq: Number(r.seq ?? 1),
      created_at: toIso(r.created_at),
    };
  }

  // ─────────────────────── 密码学信封解密（强制 AAD 校验） ───────────────────────

  decryptAppointmentNote(row: AppointmentRow): string | undefined {
    if (!row.note_ciphertext || !row.note_iv || !row.note_tag) return undefined;
    return this.crypto.decrypt(
      COLLAB_CRYPTO_DOMAIN,
      {
        ciphertext: row.note_ciphertext,
        iv: row.note_iv,
        tag: row.note_tag,
        keyVersion: row.key_version,
      },
      {
        tenantId: row.tenant_id,
        table: 'app_runtime.appointments',
        recordId: row.id,
        subjectId: row.student_id,
        field: 'note',
      },
    );
  }

  decryptNoteContent(row: HomeSchoolNoteRow): string {
    return this.crypto.decrypt(
      COLLAB_CRYPTO_DOMAIN,
      {
        ciphertext: row.content_ciphertext,
        iv: row.content_iv,
        tag: row.content_tag,
        keyVersion: row.key_version,
      },
      {
        tenantId: row.tenant_id,
        table: 'app_runtime.home_school_notes',
        recordId: row.id,
        subjectId: row.student_id,
        field: 'content',
      },
    );
  }

  decryptNoteReply(row: HomeSchoolNoteReplyRow): string {
    return this.crypto.decrypt(
      COLLAB_CRYPTO_DOMAIN,
      {
        ciphertext: row.body_ciphertext,
        iv: row.body_iv,
        tag: row.body_tag,
        keyVersion: row.key_version,
      },
      {
        tenantId: row.tenant_id,
        table: 'app_runtime.home_school_note_replies',
        recordId: row.id,
        subjectId: row.student_id,
        field: 'body',
      },
    );
  }

  // ─────────────────────── 测试辅助：插入时段与离线 AAD 篡改校验 ───────────────────────

  async createSlot(
    ctx: TenantCtx,
    input: {
      id?: string;
      schoolId: string;
      counselorId: string;
      counselorName: string;
      slotDate: string;
      slotTime: string;
      place: string;
      available?: boolean;
    },
  ): Promise<AppointmentSlotRow> {
    const id = input.id ?? `sl-${randomUUID()}`;
    const nowIso = new Date().toISOString();
    const row: AppointmentSlotRow = {
      tenant_id: ctx.tenantId,
      id,
      school_id: input.schoolId,
      counselor_id: input.counselorId,
      counselor_name: input.counselorName,
      slot_date: input.slotDate,
      slot_time: input.slotTime,
      place: input.place,
      available: input.available ?? true,
      version: 1,
      created_at: nowIso,
      updated_at: nowIso,
    };

    if (!this.pool) {
      this.slotsMem.set(this.k(ctx.tenantId, id), row);
      return row;
    }

    return withTenantConnection(this.pool, ctx, async (client) => {
      await this.ensureDemoSeeded(ctx, client);
      const res = await client.query(
        `INSERT INTO app_runtime.appointment_slots
           (tenant_id, id, school_id, counselor_id, counselor_name, slot_date, slot_time, place, available, version)
         VALUES ($1, $2, $3, $4, $5, $6::date, $7, $8, $9, 1)
         RETURNING tenant_id, id, school_id, counselor_id, counselor_name,
                   to_char(slot_date, 'YYYY-MM-DD') AS slot_date, slot_time, place, available, version, created_at, updated_at`,
        [
          ctx.tenantId,
          id,
          input.schoolId,
          input.counselorId,
          input.counselorName,
          input.slotDate,
          input.slotTime,
          input.place,
          row.available,
        ],
      );
      return this.normalizeSlotRow(res.rows[0]);
    });
  }

  overwriteRawMemoryAppointmentEnvelopeForTest(
    tenantId: string,
    appointmentId: string,
    envelope: { ciphertext: string | null; iv: string | null; tag: string | null },
  ) {
    const row = this.appointmentsMem.get(this.k(tenantId, appointmentId));
    if (row) {
      row.note_ciphertext = envelope.ciphertext;
      row.note_iv = envelope.iv;
      row.note_tag = envelope.tag;
    }
  }

  overwriteRawMemoryNoteEnvelopeForTest(
    tenantId: string,
    noteId: string,
    envelope: { ciphertext: string; iv: string; tag: string },
  ) {
    const row = this.notesMem.get(this.k(tenantId, noteId));
    if (row) {
      row.content_ciphertext = envelope.ciphertext;
      row.content_iv = envelope.iv;
      row.content_tag = envelope.tag;
    }
  }

  getRawMemoryAppointmentForTest(tenantId: string, appointmentId: string): AppointmentRow | undefined {
    return this.appointmentsMem.get(this.k(tenantId, appointmentId));
  }

  getRawMemoryNoteForTest(tenantId: string, noteId: string): HomeSchoolNoteRow | undefined {
    return this.notesMem.get(this.k(tenantId, noteId));
  }

  getRawMemoryRepliesForTest(tenantId: string, noteId: string): HomeSchoolNoteReplyRow[] {
    return this.repliesMem.get(this.k(tenantId, noteId)) ?? [];
  }

  // ─────────────────────── 心理预约仓储（#88–#92） ───────────────────────

  async listSlotsBySchool(ctx: TenantCtx, schoolId: string, minDate: string): Promise<AppointmentSlotRow[]> {
    if (!this.pool) {
      return [...this.slotsMem.values()]
        .filter((s) => s.tenant_id === ctx.tenantId && s.school_id === schoolId && s.slot_date >= minDate)
        .sort(
          (a, b) =>
            a.slot_date.localeCompare(b.slot_date) ||
            a.slot_time.localeCompare(b.slot_time) ||
            a.id.localeCompare(b.id),
        );
    }

    return withTenantConnection(this.pool, ctx, async (client) => {
      await this.ensureDemoSeeded(ctx, client);
      const res = await client.query(
        `SELECT tenant_id, id, school_id, counselor_id, counselor_name,
                to_char(slot_date, 'YYYY-MM-DD') AS slot_date, slot_time, place, available, version, created_at, updated_at
           FROM app_runtime.appointment_slots
          WHERE tenant_id = $1 AND school_id = $2 AND slot_date >= $3::date
          ORDER BY slot_date ASC, slot_time ASC, id ASC`,
        [ctx.tenantId, schoolId, minDate],
      );
      return res.rows.map((r) => this.normalizeSlotRow(r));
    });
  }

  async bookAppointment(
    ctx: TenantCtx,
    input: {
      slotId: string;
      studentId: string;
      studentSchoolId: string;
      topic: AppointmentTopic;
      note?: string;
      todayDate?: string;
    },
  ): Promise<BookAppointmentResult> {
    const todayDate = input.todayDate ?? new Date().toISOString().slice(0, 10);
    if (!this.pool) {
      return this.withMemorySlotLock(ctx.tenantId, input.slotId, async () => {
        const slot = this.slotsMem.get(this.k(ctx.tenantId, input.slotId));
        if (!slot) return { outcome: 'slot_not_found' };
        if (slot.school_id !== input.studentSchoolId) {
          return { outcome: 'cross_school', slot: { ...slot } };
        }
        if (slot.slot_date < todayDate) {
          return { outcome: 'slot_expired', slot: { ...slot } };
        }
        const activeDup = [...this.appointmentsMem.values()].some(
          (a) =>
            a.tenant_id === ctx.tenantId &&
            a.slot_id === input.slotId &&
            (a.status === 'pending' || a.status === 'confirmed'),
        );
        if (!slot.available || activeDup) {
          return { outcome: 'slot_taken' };
        }

        const apptId = `ap-${randomUUID()}`;
        const enc =
          input.note !== undefined && input.note.length > 0
            ? this.crypto.encrypt(COLLAB_CRYPTO_DOMAIN, input.note, {
                tenantId: ctx.tenantId,
                table: 'app_runtime.appointments',
                recordId: apptId,
                subjectId: input.studentId,
                field: 'note',
              })
            : null;
        const nowIso = new Date().toISOString();
        slot.available = false;
        slot.version += 1;
        slot.updated_at = nowIso;

        const appt: AppointmentRow = {
          tenant_id: ctx.tenantId,
          id: apptId,
          slot_id: slot.id,
          school_id: slot.school_id,
          counselor_id: slot.counselor_id,
          student_id: input.studentId,
          topic: input.topic,
          status: 'pending',
          note_ciphertext: enc?.ciphertext ?? null,
          note_iv: enc?.iv ?? null,
          note_tag: enc?.tag ?? null,
          key_version: enc?.keyVersion ?? 1,
          version: 1,
          confirmed_at: null,
          cancelled_at: null,
          created_at: nowIso,
          updated_at: nowIso,
        };
        this.appointmentsMem.set(this.k(ctx.tenantId, apptId), appt);
        return { outcome: 'created', appointment: { ...appt }, slot: { ...slot } };
      });
    }

    return withTenantConnection(this.pool, ctx, async (client) => {
      await this.ensureDemoSeeded(ctx, client);
      const slotRes = await client.query(
        `SELECT tenant_id, id, school_id, counselor_id, counselor_name,
                to_char(slot_date, 'YYYY-MM-DD') AS slot_date, slot_time, place, available, version, created_at, updated_at
           FROM app_runtime.appointment_slots
          WHERE tenant_id = $1 AND id = $2
          FOR UPDATE`,
        [ctx.tenantId, input.slotId],
      );
      if (!slotRes.rowCount) {
        return { outcome: 'slot_not_found' };
      }
      const lockedSlot = this.normalizeSlotRow(slotRes.rows[0]);
      if (lockedSlot.school_id !== input.studentSchoolId) {
        return { outcome: 'cross_school', slot: lockedSlot };
      }
      if (lockedSlot.slot_date < todayDate) {
        return { outcome: 'slot_expired', slot: lockedSlot };
      }
      if (!lockedSlot.available) {
        return { outcome: 'slot_taken' };
      }

      const updSlotRes = await client.query(
        `UPDATE app_runtime.appointment_slots
            SET available = false,
                version = version + 1,
                updated_at = now()
          WHERE tenant_id = $1 AND id = $2 AND available = true
          RETURNING tenant_id, id, school_id, counselor_id, counselor_name,
                    to_char(slot_date, 'YYYY-MM-DD') AS slot_date, slot_time, place, available, version, created_at, updated_at`,
        [ctx.tenantId, input.slotId],
      );
      if (!updSlotRes.rowCount) {
        return { outcome: 'slot_taken' };
      }
      const updatedSlot = this.normalizeSlotRow(updSlotRes.rows[0]);

      const apptId = `ap-${randomUUID()}`;
      const enc =
        input.note !== undefined && input.note.length > 0
          ? this.crypto.encrypt(COLLAB_CRYPTO_DOMAIN, input.note, {
              tenantId: ctx.tenantId,
              table: 'app_runtime.appointments',
              recordId: apptId,
              subjectId: input.studentId,
              field: 'note',
            })
          : null;

      try {
        const apptRes = await client.query(
          `INSERT INTO app_runtime.appointments
             (tenant_id, id, slot_id, school_id, counselor_id, student_id, topic, status,
              note_ciphertext, note_iv, note_tag, key_version, version)
           VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending', $8, $9, $10, $11, 1)
           RETURNING *`,
          [
            ctx.tenantId,
            apptId,
            updatedSlot.id,
            updatedSlot.school_id,
            updatedSlot.counselor_id,
            input.studentId,
            input.topic,
            enc?.ciphertext ?? null,
            enc?.iv ?? null,
            enc?.tag ?? null,
            enc?.keyVersion ?? 1,
          ],
        );
        return {
          outcome: 'created',
          appointment: this.normalizeAppointmentRow(apptRes.rows[0]),
          slot: updatedSlot,
        };
      } catch (err: unknown) {
        if (err && typeof err === 'object' && (err as { code?: string }).code === '23505') {
          throw new Problem(409, 'CONFLICT', '这个时间刚被约走了', '换一个时间试试');
        }
        throw err;
      }
    });
  }

  async listAppointments(
    ctx: TenantCtx,
    filter: { studentId?: string; schoolId?: string; counselorId?: string },
  ): Promise<AppointmentWithSlot[]> {
    if (!this.pool) {
      return [...this.appointmentsMem.values()]
        .filter(
          (a) =>
            a.tenant_id === ctx.tenantId &&
            (!filter.studentId || a.student_id === filter.studentId) &&
            (!filter.schoolId || a.school_id === filter.schoolId) &&
            (!filter.counselorId || a.counselor_id === filter.counselorId),
        )
        .sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id))
        .map((a) => {
          const slot = this.slotsMem.get(this.k(ctx.tenantId, a.slot_id));
          if (!slot) return null;
          return { appointment: { ...a }, slot: { ...slot } };
        })
        .filter((x): x is AppointmentWithSlot => Boolean(x));
    }

    return withTenantConnection(this.pool, ctx, async (client) => {
      await this.ensureDemoSeeded(ctx, client);
      const res = await client.query(
        `SELECT a.*,
                s.school_id AS s_school_id,
                s.counselor_id AS s_counselor_id,
                s.counselor_name AS s_counselor_name,
                to_char(s.slot_date, 'YYYY-MM-DD') AS s_slot_date,
                s.slot_time AS s_slot_time,
                s.place AS s_place,
                s.available AS s_available,
                s.version AS s_version,
                s.created_at AS s_created_at,
                s.updated_at AS s_updated_at
           FROM app_runtime.appointments a
           JOIN app_runtime.appointment_slots s
             ON s.tenant_id = a.tenant_id AND s.id = a.slot_id
          WHERE a.tenant_id = $1
            AND ($2::text IS NULL OR a.student_id = $2)
            AND ($3::text IS NULL OR a.school_id = $3)
            AND ($4::text IS NULL OR a.counselor_id = $4)
          ORDER BY a.created_at DESC, a.id DESC`,
        [ctx.tenantId, filter.studentId ?? null, filter.schoolId ?? null, filter.counselorId ?? null],
      );
      return res.rows.map((r) => ({
        appointment: this.normalizeAppointmentRow(r),
        slot: this.normalizeSlotRow({
          tenant_id: r.tenant_id,
          id: r.slot_id,
          school_id: r.s_school_id,
          counselor_id: r.s_counselor_id,
          counselor_name: r.s_counselor_name,
          slot_date: r.s_slot_date,
          slot_time: r.s_slot_time,
          place: r.s_place,
          available: r.s_available,
          version: r.s_version,
          created_at: r.s_created_at,
          updated_at: r.s_updated_at,
        }),
      }));
    });
  }

  async confirmAppointment(
    ctx: TenantCtx,
    appointmentId: string,
    canConfirm: (row: AppointmentRow) => boolean,
    expectedVersion?: number,
  ): Promise<TransitionAppointmentResult> {
    if (!this.pool) {
      const appt = this.appointmentsMem.get(this.k(ctx.tenantId, appointmentId));
      if (!appt) return { outcome: 'not_found' };
      const slot = this.slotsMem.get(this.k(ctx.tenantId, appt.slot_id));
      if (!slot) return { outcome: 'not_found' };
      if (!canConfirm(appt)) {
        return { outcome: 'forbidden', appointment: { ...appt }, slot: { ...slot } };
      }
      if (appt.status !== 'pending') {
        return { outcome: 'illegal_transition', appointment: { ...appt }, slot: { ...slot } };
      }
      if (expectedVersion !== undefined && appt.version !== expectedVersion) {
        return { outcome: 'version_conflict', appointment: { ...appt }, slot: { ...slot } };
      }
      const nowIso = new Date().toISOString();
      appt.status = 'confirmed';
      appt.confirmed_at = nowIso;
      appt.version += 1;
      appt.updated_at = nowIso;
      return { outcome: 'updated', appointment: { ...appt }, slot: { ...slot } };
    }

    return withTenantConnection(this.pool, ctx, async (client) => {
      await this.ensureDemoSeeded(ctx, client);
      const apptRes = await client.query(
        `SELECT * FROM app_runtime.appointments WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
        [ctx.tenantId, appointmentId],
      );
      if (!apptRes.rowCount) return { outcome: 'not_found' };
      const current = this.normalizeAppointmentRow(apptRes.rows[0]);

      const slotRes = await client.query(
        `SELECT tenant_id, id, school_id, counselor_id, counselor_name,
                to_char(slot_date, 'YYYY-MM-DD') AS slot_date, slot_time, place, available, version, created_at, updated_at
           FROM app_runtime.appointment_slots
          WHERE tenant_id = $1 AND id = $2`,
        [ctx.tenantId, current.slot_id],
      );
      if (!slotRes.rowCount) return { outcome: 'not_found' };
      const slot = this.normalizeSlotRow(slotRes.rows[0]);

      if (!canConfirm(current)) {
        return { outcome: 'forbidden', appointment: current, slot };
      }
      if (current.status !== 'pending') {
        return { outcome: 'illegal_transition', appointment: current, slot };
      }
      if (expectedVersion !== undefined && current.version !== expectedVersion) {
        return { outcome: 'version_conflict', appointment: current, slot };
      }

      const updRes = await client.query(
        `UPDATE app_runtime.appointments
            SET status = 'confirmed',
                confirmed_at = now(),
                version = version + 1,
                updated_at = now()
          WHERE tenant_id = $1 AND id = $2 AND status = 'pending' AND version = $3
          RETURNING *`,
        [ctx.tenantId, appointmentId, current.version],
      );
      if (!updRes.rowCount) {
        return { outcome: 'version_conflict', appointment: current, slot };
      }
      return {
        outcome: 'updated',
        appointment: this.normalizeAppointmentRow(updRes.rows[0]),
        slot,
      };
    });
  }

  async cancelAppointment(
    ctx: TenantCtx,
    appointmentId: string,
    canCancel: (row: AppointmentRow) => boolean,
    expectedVersion?: number,
  ): Promise<TransitionAppointmentResult> {
    if (!this.pool) {
      const appt = this.appointmentsMem.get(this.k(ctx.tenantId, appointmentId));
      if (!appt) return { outcome: 'not_found' };
      return this.withMemorySlotLock(ctx.tenantId, appt.slot_id, async () => {
        const slot = this.slotsMem.get(this.k(ctx.tenantId, appt.slot_id));
        if (!slot) return { outcome: 'not_found' };
        if (!canCancel(appt)) {
          return { outcome: 'forbidden', appointment: { ...appt }, slot: { ...slot } };
        }
        if (appt.status === 'cancelled' || appt.status === 'done') {
          return { outcome: 'illegal_transition', appointment: { ...appt }, slot: { ...slot } };
        }
        if (expectedVersion !== undefined && appt.version !== expectedVersion) {
          return { outcome: 'version_conflict', appointment: { ...appt }, slot: { ...slot } };
        }
        const nowIso = new Date().toISOString();
        appt.status = 'cancelled';
        appt.cancelled_at = nowIso;
        appt.version += 1;
        appt.updated_at = nowIso;

        slot.available = true;
        slot.version += 1;
        slot.updated_at = nowIso;
        return { outcome: 'updated', appointment: { ...appt }, slot: { ...slot } };
      });
    }

    return withTenantConnection(this.pool, ctx, async (client) => {
      await this.ensureDemoSeeded(ctx, client);
      const apptRes = await client.query(
        `SELECT * FROM app_runtime.appointments WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
        [ctx.tenantId, appointmentId],
      );
      if (!apptRes.rowCount) return { outcome: 'not_found' };
      const current = this.normalizeAppointmentRow(apptRes.rows[0]);

      const slotRes = await client.query(
        `SELECT tenant_id, id, school_id, counselor_id, counselor_name,
                to_char(slot_date, 'YYYY-MM-DD') AS slot_date, slot_time, place, available, version, created_at, updated_at
           FROM app_runtime.appointment_slots
          WHERE tenant_id = $1 AND id = $2
          FOR UPDATE`,
        [ctx.tenantId, current.slot_id],
      );
      if (!slotRes.rowCount) return { outcome: 'not_found' };
      const currentSlot = this.normalizeSlotRow(slotRes.rows[0]);

      if (!canCancel(current)) {
        return { outcome: 'forbidden', appointment: current, slot: currentSlot };
      }
      if (current.status === 'cancelled' || current.status === 'done') {
        return { outcome: 'illegal_transition', appointment: current, slot: currentSlot };
      }
      if (expectedVersion !== undefined && current.version !== expectedVersion) {
        return { outcome: 'version_conflict', appointment: current, slot: currentSlot };
      }

      const updApptRes = await client.query(
        `UPDATE app_runtime.appointments
            SET status = 'cancelled',
                cancelled_at = now(),
                version = version + 1,
                updated_at = now()
          WHERE tenant_id = $1 AND id = $2 AND status IN ('pending', 'confirmed') AND version = $3
          RETURNING *`,
        [ctx.tenantId, appointmentId, current.version],
      );
      if (!updApptRes.rowCount) {
        return { outcome: 'version_conflict', appointment: current, slot: currentSlot };
      }

      const updSlotRes = await client.query(
        `UPDATE app_runtime.appointment_slots
            SET available = true,
                version = version + 1,
                updated_at = now()
          WHERE tenant_id = $1 AND id = $2
          RETURNING tenant_id, id, school_id, counselor_id, counselor_name,
                    to_char(slot_date, 'YYYY-MM-DD') AS slot_date, slot_time, place, available, version, created_at, updated_at`,
        [ctx.tenantId, current.slot_id],
      );
      return {
        outcome: 'updated',
        appointment: this.normalizeAppointmentRow(updApptRes.rows[0]),
        slot: this.normalizeSlotRow(updSlotRes.rows[0]),
      };
    });
  }

  // ─────────────────────── 家校沟通单仓储（#93–#95） ───────────────────────

  async createNote(
    ctx: TenantCtx,
    input: {
      schoolId: string;
      classId: string;
      studentId: string;
      teacherId: string;
      fromName: string;
      kind: NoteKind;
      text: string;
    },
  ): Promise<HomeSchoolNoteRow> {
    const id = `no-${randomUUID()}`;
    const enc = this.crypto.encrypt(COLLAB_CRYPTO_DOMAIN, input.text, {
      tenantId: ctx.tenantId,
      table: 'app_runtime.home_school_notes',
      recordId: id,
      subjectId: input.studentId,
      field: 'content',
    });
    const nowIso = new Date().toISOString();

    if (!this.pool) {
      const row: HomeSchoolNoteRow = {
        tenant_id: ctx.tenantId,
        id,
        school_id: input.schoolId,
        class_id: input.classId,
        student_id: input.studentId,
        teacher_id: input.teacherId,
        from_name: input.fromName,
        kind: input.kind,
        content_ciphertext: enc.ciphertext,
        content_iv: enc.iv,
        content_tag: enc.tag,
        key_version: enc.keyVersion,
        read_at: null,
        replied_at: null,
        version: 1,
        created_at: nowIso,
        updated_at: nowIso,
      };
      this.notesMem.set(this.k(ctx.tenantId, id), row);
      return { ...row };
    }

    return withTenantConnection(this.pool, ctx, async (client) => {
      await this.ensureDemoSeeded(ctx, client);
      const res = await client.query(
        `INSERT INTO app_runtime.home_school_notes
           (tenant_id, id, school_id, class_id, student_id, teacher_id, from_name, kind,
            content_ciphertext, content_iv, content_tag, key_version, version)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 1)
         RETURNING *`,
        [
          ctx.tenantId,
          id,
          input.schoolId,
          input.classId,
          input.studentId,
          input.teacherId,
          input.fromName,
          input.kind,
          enc.ciphertext,
          enc.iv,
          enc.tag,
          enc.keyVersion,
        ],
      );
      return this.normalizeNoteRow(res.rows[0]);
    });
  }

  async listNotesWithLatestReply(
    ctx: TenantCtx,
    filter: {
      studentIds?: string[];
      schoolId?: string;
      classId?: string;
      markGuardianRead?: boolean;
    },
  ): Promise<Array<{ note: HomeSchoolNoteRow; latestReply?: HomeSchoolNoteReplyRow }>> {
    if (filter.studentIds && filter.studentIds.length === 0) return [];

    if (!this.pool) {
      const nowIso = new Date().toISOString();
      const notes = [...this.notesMem.values()]
        .filter(
          (n) =>
            n.tenant_id === ctx.tenantId &&
            (!filter.studentIds || filter.studentIds.includes(n.student_id)) &&
            (!filter.schoolId || n.school_id === filter.schoolId) &&
            (!filter.classId || n.class_id === filter.classId),
        )
        .sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id));

      return notes.map((n) => {
        if (filter.markGuardianRead && !n.read_at) {
          n.read_at = nowIso;
          n.updated_at = nowIso;
        }
        const replies = this.repliesMem.get(this.k(ctx.tenantId, n.id)) ?? [];
        const latestReply = replies.length ? replies[replies.length - 1] : undefined;
        return { note: { ...n }, latestReply: latestReply ? { ...latestReply } : undefined };
      });
    }

    return withTenantConnection(this.pool, ctx, async (client) => {
      await this.ensureDemoSeeded(ctx, client);
      if (filter.markGuardianRead && filter.studentIds && filter.studentIds.length > 0) {
        await client.query(
          `UPDATE app_runtime.home_school_notes
              SET read_at = now(), updated_at = now()
            WHERE tenant_id = $1 AND student_id = ANY($2::text[]) AND read_at IS NULL`,
          [ctx.tenantId, filter.studentIds],
        );
      }

      const res = await client.query(
        `SELECT *
           FROM app_runtime.home_school_notes
          WHERE tenant_id = $1
            AND ($2::text[] IS NULL OR student_id = ANY($2::text[]))
            AND ($3::text IS NULL OR school_id = $3)
            AND ($4::text IS NULL OR class_id = $4)
          ORDER BY created_at DESC, id DESC`,
        [ctx.tenantId, filter.studentIds ?? null, filter.schoolId ?? null, filter.classId ?? null],
      );
      const notes = res.rows.map((r) => this.normalizeNoteRow(r));
      if (!notes.length) return [];

      const noteIds = notes.map((n) => n.id);
      const replyRes = await client.query(
        `SELECT DISTINCT ON (note_id) *
           FROM app_runtime.home_school_note_replies
          WHERE tenant_id = $1 AND note_id = ANY($2::text[])
          ORDER BY note_id, seq DESC`,
        [ctx.tenantId, noteIds],
      );
      const replyMap = new Map<string, HomeSchoolNoteReplyRow>();
      for (const r of replyRes.rows) {
        const normalized = this.normalizeReplyRow(r);
        replyMap.set(normalized.note_id, normalized);
      }

      return notes.map((note) => ({
        note,
        latestReply: replyMap.get(note.id),
      }));
    });
  }

  async replyToNote(
    ctx: TenantCtx,
    input: {
      noteId: string;
      guardianId: string;
      allowedStudentIds: string[];
      text: string;
      expectedVersion?: number;
    },
  ): Promise<ReplyNoteResult> {
    if (!this.pool) {
      const note = this.notesMem.get(this.k(ctx.tenantId, input.noteId));
      if (!note) return { outcome: 'not_found' };
      if (!input.allowedStudentIds.includes(note.student_id)) {
        return { outcome: 'forbidden', note: { ...note } };
      }
      if (input.expectedVersion !== undefined && note.version !== input.expectedVersion) {
        return { outcome: 'version_conflict', note: { ...note } };
      }
      const replyId = `nr-${randomUUID()}`;
      const enc = this.crypto.encrypt(COLLAB_CRYPTO_DOMAIN, input.text, {
        tenantId: ctx.tenantId,
        table: 'app_runtime.home_school_note_replies',
        recordId: replyId,
        subjectId: note.student_id,
        field: 'body',
      });
      const nowIso = new Date().toISOString();
      note.read_at = note.read_at ?? nowIso;
      note.replied_at = nowIso;
      note.version += 1;
      note.updated_at = nowIso;

      const replyRow: HomeSchoolNoteReplyRow = {
        tenant_id: ctx.tenantId,
        id: replyId,
        note_id: note.id,
        student_id: note.student_id,
        guardian_id: input.guardianId,
        body_ciphertext: enc.ciphertext,
        body_iv: enc.iv,
        body_tag: enc.tag,
        key_version: enc.keyVersion,
        seq: (this.memSeq += 1),
        created_at: nowIso,
      };
      const existing = this.repliesMem.get(this.k(ctx.tenantId, note.id)) ?? [];
      existing.push(replyRow);
      this.repliesMem.set(this.k(ctx.tenantId, note.id), existing);
      return { outcome: 'replied', note: { ...note }, reply: { ...replyRow } };
    }

    return withTenantConnection(this.pool, ctx, async (client) => {
      await this.ensureDemoSeeded(ctx, client);
      const noteRes = await client.query(
        `SELECT * FROM app_runtime.home_school_notes WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
        [ctx.tenantId, input.noteId],
      );
      if (!noteRes.rowCount) return { outcome: 'not_found' };
      const current = this.normalizeNoteRow(noteRes.rows[0]);
      if (!input.allowedStudentIds.includes(current.student_id)) {
        return { outcome: 'forbidden', note: current };
      }
      if (input.expectedVersion !== undefined && current.version !== input.expectedVersion) {
        return { outcome: 'version_conflict', note: current };
      }

      const updNoteRes = await client.query(
        `UPDATE app_runtime.home_school_notes
            SET read_at = COALESCE(read_at, now()),
                replied_at = now(),
                version = version + 1,
                updated_at = now()
          WHERE tenant_id = $1 AND id = $2 AND version = $3
          RETURNING *`,
        [ctx.tenantId, input.noteId, current.version],
      );
      if (!updNoteRes.rowCount) {
        return { outcome: 'version_conflict', note: current };
      }
      const updatedNote = this.normalizeNoteRow(updNoteRes.rows[0]);

      const replyId = `nr-${randomUUID()}`;
      const enc = this.crypto.encrypt(COLLAB_CRYPTO_DOMAIN, input.text, {
        tenantId: ctx.tenantId,
        table: 'app_runtime.home_school_note_replies',
        recordId: replyId,
        subjectId: updatedNote.student_id,
        field: 'body',
      });
      const replyRes = await client.query(
        `INSERT INTO app_runtime.home_school_note_replies
           (tenant_id, id, note_id, student_id, guardian_id, body_ciphertext, body_iv, body_tag, key_version, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::timestamptz)
         RETURNING *`,
        [
          ctx.tenantId,
          replyId,
          updatedNote.id,
          updatedNote.student_id,
          input.guardianId,
          enc.ciphertext,
          enc.iv,
          enc.tag,
          enc.keyVersion,
          updatedNote.replied_at ?? updatedNote.updated_at,
        ],
      );
      return {
        outcome: 'replied',
        note: updatedNote,
        reply: this.normalizeReplyRow(replyRes.rows[0]),
      };
    });
  }

  async countUnrepliedNotesForStudent(ctx: TenantCtx, studentId: string): Promise<number> {
    if (!studentId) return 0;
    if (!this.pool) {
      return [...this.notesMem.values()].filter(
        (n) => n.tenant_id === ctx.tenantId && n.student_id === studentId && !n.replied_at,
      ).length;
    }

    return withTenantConnection(this.pool, ctx, async (client) => {
      await this.ensureDemoSeeded(ctx, client);
      const res = await client.query<{ n: number }>(
        `SELECT count(*)::int AS n
           FROM app_runtime.home_school_notes
          WHERE tenant_id = $1 AND student_id = $2 AND replied_at IS NULL`,
        [ctx.tenantId, studentId],
      );
      return Number(res.rows[0]?.n ?? 0);
    });
  }

  // ─────────────────────── 班级推送仓储（#96–#97 & homeGet.from_teacher） ───────────────────────

  async createClassPush(
    ctx: TenantCtx,
    input: {
      schoolId: string;
      classId: string;
      contentId: string;
      teacherId: string;
      teacherName: string;
      message?: string;
    },
  ): Promise<ClassPushRow> {
    const id = `pu-${randomUUID()}`;
    const nowIso = new Date().toISOString();
    const message = input.message && input.message.length > 0 ? input.message : null;

    if (!this.pool) {
      const row: ClassPushRow = {
        tenant_id: ctx.tenantId,
        id,
        school_id: input.schoolId,
        class_id: input.classId,
        content_id: input.contentId,
        teacher_id: input.teacherId,
        teacher_name: input.teacherName,
        message,
        base_completed_count: 0,
        seq: (this.memSeq += 1),
        created_at: nowIso,
      };
      const key = this.k(ctx.tenantId, input.classId);
      const list = this.pushesMem.get(key) ?? [];
      list.unshift(row);
      this.pushesMem.set(key, list);
      return { ...row };
    }

    return withTenantConnection(this.pool, ctx, async (client) => {
      await this.ensureDemoSeeded(ctx, client);
      const res = await client.query(
        `INSERT INTO app_runtime.class_pushes
           (tenant_id, id, school_id, class_id, content_id, teacher_id, teacher_name, message, base_completed_count)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 0)
         RETURNING *`,
        [ctx.tenantId, id, input.schoolId, input.classId, input.contentId, input.teacherId, input.teacherName, message],
      );
      return this.normalizePushRow(res.rows[0]);
    });
  }

  async listClassPushes(ctx: TenantCtx, classId: string, limit?: number): Promise<ClassPushRow[]> {
    if (!classId) return [];
    if (!this.pool) {
      const list = [...(this.pushesMem.get(this.k(ctx.tenantId, classId)) ?? [])].sort(
        (a, b) => b.created_at.localeCompare(a.created_at) || b.seq - a.seq,
      );
      return limit ? list.slice(0, limit) : list;
    }

    return withTenantConnection(this.pool, ctx, async (client) => {
      await this.ensureDemoSeeded(ctx, client);
      const res = await client.query(
        `SELECT *
           FROM app_runtime.class_pushes
          WHERE tenant_id = $1 AND class_id = $2
          ORDER BY created_at DESC, seq DESC
          LIMIT $3`,
        [ctx.tenantId, classId, limit ?? 200],
      );
      return res.rows.map((r) => this.normalizePushRow(r));
    });
  }
}
