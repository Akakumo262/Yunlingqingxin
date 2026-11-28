import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { fixtures } from '@yunling/contracts/dist/mock';
import type {
  CaseDetail,
  CaseStatus,
  InterventionType,
  ReferralStatus,
  SupportLevel,
  SupportPlan,
} from '@yunling/contracts';
import { CryptoEnvelopeService } from '../../common/crypto-envelope';
import { withTenantConnection, type TenantCtx } from '../../infra/db';
import type { DecodedReferralFeedback, DecodedReferralPackage } from './cases-referrals.projector';

export type { TenantCtx } from '../../infra/db';

const DOMAIN = 'cases_referrals';
const DAY = 86_400_000;
const HOUR = 3_600_000;
const MIN = 60_000;

export interface CaseRow {
  tenant_id: string;
  id: string;
  case_no: string;
  student_id: string;
  school_id: string;
  class_id: string;
  alert_id: string | null;
  level: SupportLevel;
  status: CaseStatus;
  owner_id: string;
  owner_name: string;
  guardian_informed: boolean;
  version: number;
  summary_ciphertext: string;
  summary_iv: string;
  summary_tag: string;
  close_summary_ciphertext: string | null;
  close_summary_iv: string | null;
  close_summary_tag: string | null;
  key_version: number;
  created_at: string;
  updated_at: string;
}

export interface CaseInterventionRow {
  tenant_id: string;
  id: string;
  case_id: string;
  student_id: string;
  entry_type: CaseDetail['timeline'][number]['type'];
  intervention_type: InterventionType | null;
  title: string;
  actor_id: string | null;
  actor_role: string | null;
  actor_name: string;
  note_ciphertext: string | null;
  note_iv: string | null;
  note_tag: string | null;
  key_version: number;
  seq: number;
  created_at: string;
}

export interface CaseReferralRow {
  tenant_id: string;
  id: string;
  case_id: string;
  case_no: string;
  student_id: string;
  level: SupportLevel;
  institution_id: string;
  institution_name: string;
  status: ReferralStatus;
  version: number;
  expires_at: string;
  package_ciphertext: string;
  package_iv: string;
  package_tag: string;
  feedback_ciphertext: string | null;
  feedback_iv: string | null;
  feedback_tag: string | null;
  key_version: number;
  created_at: string;
  updated_at: string;
}

export interface StoredCaseSummaryPayload {
  plan: SupportPlan | null;
}

export class CasesReferralsRepository {
  public readonly crypto: CryptoEnvelopeService;
  private readonly casesMem = new Map<string, CaseRow>();
  private readonly interventionsMem = new Map<string, CaseInterventionRow[]>();
  private readonly referralsMem = new Map<string, CaseReferralRow>();
  private readonly seededPgTenants = new Set<string>();
  private memSeq = 0;

  constructor(
    private readonly pool: Pool | null,
    cryptoOrKey: CryptoEnvelopeService | string = 'local-development-data-key-change-me',
  ) {
    this.crypto =
      cryptoOrKey instanceof CryptoEnvelopeService
        ? cryptoOrKey
        : new CryptoEnvelopeService(cryptoOrKey);
    this.seedMemoryDemoTenant();
  }

  private k(tenantId: string, id: string): string {
    return `${tenantId}:${id}`;
  }

  private encryptSummary(tenantId: string, caseId: string, studentId: string, payload: StoredCaseSummaryPayload) {
    return this.crypto.encrypt(DOMAIN, JSON.stringify(payload), {
      tenantId,
      table: 'app_runtime.cases',
      recordId: caseId,
      subjectId: studentId,
      field: 'summary',
    });
  }

  private encryptCloseSummary(tenantId: string, caseId: string, studentId: string, text: string) {
    return this.crypto.encrypt(DOMAIN, text, {
      tenantId,
      table: 'app_runtime.cases',
      recordId: caseId,
      subjectId: studentId,
      field: 'close_summary',
    });
  }

  private encryptInterventionNote(tenantId: string, entryId: string, studentId: string, note: string) {
    return this.crypto.encrypt(DOMAIN, note, {
      tenantId,
      table: 'app_runtime.case_interventions',
      recordId: entryId,
      subjectId: studentId,
      field: 'note',
    });
  }

  private encryptReferralPackage(tenantId: string, referralId: string, studentId: string, pkg: DecodedReferralPackage) {
    return this.crypto.encrypt(DOMAIN, JSON.stringify(pkg), {
      tenantId,
      table: 'app_runtime.case_referrals',
      recordId: referralId,
      subjectId: studentId,
      field: 'package',
    });
  }

  private encryptReferralFeedback(tenantId: string, referralId: string, studentId: string, fb: DecodedReferralFeedback) {
    return this.crypto.encrypt(DOMAIN, JSON.stringify(fb), {
      tenantId,
      table: 'app_runtime.case_referrals',
      recordId: referralId,
      subjectId: studentId,
      field: 'feedback',
    });
  }

  decryptCaseSummary(row: CaseRow): StoredCaseSummaryPayload {
    const raw = this.crypto.decrypt(
      DOMAIN,
      {
        ciphertext: row.summary_ciphertext,
        iv: row.summary_iv,
        tag: row.summary_tag,
        keyVersion: row.key_version,
      },
      {
        tenantId: row.tenant_id,
        table: 'app_runtime.cases',
        recordId: row.id,
        subjectId: row.student_id,
        field: 'summary',
      },
    );
    return JSON.parse(raw) as StoredCaseSummaryPayload;
  }

  decryptCloseSummary(row: CaseRow): string | null {
    if (!row.close_summary_ciphertext || !row.close_summary_iv || !row.close_summary_tag) return null;
    return this.crypto.decrypt(
      DOMAIN,
      {
        ciphertext: row.close_summary_ciphertext,
        iv: row.close_summary_iv,
        tag: row.close_summary_tag,
        keyVersion: row.key_version,
      },
      {
        tenantId: row.tenant_id,
        table: 'app_runtime.cases',
        recordId: row.id,
        subjectId: row.student_id,
        field: 'close_summary',
      },
    );
  }

  decryptInterventionNote(row: CaseInterventionRow): string | null {
    if (!row.note_ciphertext || !row.note_iv || !row.note_tag) return null;
    return this.crypto.decrypt(
      DOMAIN,
      {
        ciphertext: row.note_ciphertext,
        iv: row.note_iv,
        tag: row.note_tag,
        keyVersion: row.key_version,
      },
      {
        tenantId: row.tenant_id,
        table: 'app_runtime.case_interventions',
        recordId: row.id,
        subjectId: row.student_id,
        field: 'note',
      },
    );
  }

  decryptReferralPackage(row: CaseReferralRow): DecodedReferralPackage {
    const raw = this.crypto.decrypt(
      DOMAIN,
      {
        ciphertext: row.package_ciphertext,
        iv: row.package_iv,
        tag: row.package_tag,
        keyVersion: row.key_version,
      },
      {
        tenantId: row.tenant_id,
        table: 'app_runtime.case_referrals',
        recordId: row.id,
        subjectId: row.student_id,
        field: 'package',
      },
    );
    return JSON.parse(raw) as DecodedReferralPackage;
  }

  decryptReferralFeedback(row: CaseReferralRow): DecodedReferralFeedback | null {
    if (!row.feedback_ciphertext || !row.feedback_iv || !row.feedback_tag) return null;
    const raw = this.crypto.decrypt(
      DOMAIN,
      {
        ciphertext: row.feedback_ciphertext,
        iv: row.feedback_iv,
        tag: row.feedback_tag,
        keyVersion: row.key_version,
      },
      {
        tenantId: row.tenant_id,
        table: 'app_runtime.case_referrals',
        recordId: row.id,
        subjectId: row.student_id,
        field: 'feedback',
      },
    );
    return JSON.parse(raw) as DecodedReferralFeedback;
  }

  private seedMemoryDemoTenant() {
    const tid = fixtures.TENANT_ID;
    const now = Date.now();
    const reviewAt = new Date(now - 11 * DAY).toISOString().slice(0, 10);
    const createdAt = new Date(now - 3 * DAY + HOUR).toISOString();
    const updatedAt = new Date(now - 1 * DAY).toISOString();
    const sumEnc = this.encryptSummary(tid, 'ca1', 's5', {
      plan: {
        goal: '两周内恢复规律作息，能和同桌正常相处',
        owner: '周老师（主责）、李老师（日常观察）',
        frequency: '每周一次面谈，班主任每日留意',
        review_at: reviewAt,
      },
    });
    this.casesMem.set(this.k(tid, 'ca1'), {
      tenant_id: tid,
      id: 'ca1',
      case_no: 'YL-2026-0001',
      student_id: 's5',
      school_id: 'o-s1',
      class_id: fixtures.CLASS_ID,
      alert_id: 'al2',
      level: 'L2',
      status: 'following',
      owner_id: 't2',
      owner_name: '周老师',
      guardian_informed: true,
      version: 1,
      summary_ciphertext: sumEnc.ciphertext,
      summary_iv: sumEnc.iv,
      summary_tag: sumEnc.tag,
      close_summary_ciphertext: null,
      close_summary_iv: null,
      close_summary_tag: null,
      key_version: sumEnc.keyVersion,
      created_at: createdAt,
      updated_at: updatedAt,
    });

    const entries: Array<[string, CaseDetail['timeline'][number]['type'], InterventionType | null, string, string, string, string, string, string]> = [
      ['ev1', 'created', null, '建立个案', 't2', 'psychologist', '周老师', '由班主任谈话记录转入', createdAt],
      ['ev2', 'status', null, '进入跟进中', 't2', 'psychologist', '周老师', '已制定支持计划，已告知监护人', new Date(now - 3 * DAY + 90 * MIN).toISOString()],
      ['ev3', 'intervention', 'counseling', '面谈辅导', 't2', 'psychologist', '周老师', '愿意表达，主要困扰是睡眠和同伴关系。约定睡前不看手机。', updatedAt],
    ];
    const timelineRows: CaseInterventionRow[] = entries.map(([evId, entryType, intType, title, actorId, actorRole, actorName, note, at]) => {
      const enc = this.encryptInterventionNote(tid, evId, 's5', note);
      return {
        tenant_id: tid,
        id: evId,
        case_id: 'ca1',
        student_id: 's5',
        entry_type: entryType,
        intervention_type: intType,
        title,
        actor_id: actorId,
        actor_role: actorRole,
        actor_name: actorName,
        note_ciphertext: enc.ciphertext,
        note_iv: enc.iv,
        note_tag: enc.tag,
        key_version: enc.keyVersion,
        seq: ++this.memSeq,
        created_at: at,
      };
    });
    this.interventionsMem.set(this.k(tid, 'ca1'), timelineRows);
  }

  async ensureSeeded(ctx: TenantCtx): Promise<void> {
    if (!this.pool || ctx.tenantId !== fixtures.TENANT_ID || this.seededPgTenants.has(ctx.tenantId)) return;
    await withTenantConnection(this.pool, ctx, async (c) => {
      const countRes = await c.query<{ n: number }>(`SELECT count(*)::int AS n FROM app_runtime.cases WHERE tenant_id = $1`, [ctx.tenantId]);
      if ((countRes.rows[0]?.n ?? 0) > 0) {
        this.seededPgTenants.add(ctx.tenantId);
        return;
      }
      const memCase = this.casesMem.get(this.k(ctx.tenantId, 'ca1'));
      if (memCase) {
        await c.query(
          `INSERT INTO app_runtime.cases
             (tenant_id, id, case_no, student_id, school_id, class_id, alert_id, level, status, owner_id, owner_name,
              guardian_informed, version, summary_ciphertext, summary_iv, summary_tag, key_version, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18::timestamptz, $19::timestamptz)
           ON CONFLICT (tenant_id, id) DO NOTHING`,
          [
            memCase.tenant_id, memCase.id, memCase.case_no, memCase.student_id, memCase.school_id, memCase.class_id,
            memCase.alert_id, memCase.level, memCase.status, memCase.owner_id, memCase.owner_name,
            memCase.guardian_informed, memCase.version, memCase.summary_ciphertext, memCase.summary_iv, memCase.summary_tag,
            memCase.key_version, memCase.created_at, memCase.updated_at,
          ],
        );
        for (const ev of this.interventionsMem.get(this.k(ctx.tenantId, 'ca1')) ?? []) {
          await c.query(
            `INSERT INTO app_runtime.case_interventions
               (tenant_id, id, case_id, student_id, entry_type, intervention_type, title, actor_id, actor_role, actor_name,
                note_ciphertext, note_iv, note_tag, key_version, created_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15::timestamptz)
             ON CONFLICT (tenant_id, id) DO NOTHING`,
            [
              ev.tenant_id, ev.id, ev.case_id, ev.student_id, ev.entry_type, ev.intervention_type, ev.title,
              ev.actor_id, ev.actor_role, ev.actor_name, ev.note_ciphertext, ev.note_iv, ev.note_tag, ev.key_version, ev.created_at,
            ],
          );
        }
      }
      this.seededPgTenants.add(ctx.tenantId);
    });
  }

  private normalizeCaseRow(row: any): CaseRow {
    return {
      tenant_id: row.tenant_id,
      id: row.id,
      case_no: row.case_no,
      student_id: row.student_id,
      school_id: row.school_id,
      class_id: row.class_id,
      alert_id: row.alert_id ?? null,
      level: row.level,
      status: row.status,
      owner_id: row.owner_id,
      owner_name: row.owner_name,
      guardian_informed: Boolean(row.guardian_informed),
      version: Number(row.version),
      summary_ciphertext: row.summary_ciphertext,
      summary_iv: row.summary_iv,
      summary_tag: row.summary_tag,
      close_summary_ciphertext: row.close_summary_ciphertext ?? null,
      close_summary_iv: row.close_summary_iv ?? null,
      close_summary_tag: row.close_summary_tag ?? null,
      key_version: Number(row.key_version ?? 1),
      created_at: new Date(row.created_at).toISOString(),
      updated_at: new Date(row.updated_at).toISOString(),
    };
  }

  private normalizeInterventionRow(row: any): CaseInterventionRow {
    return {
      tenant_id: row.tenant_id,
      id: row.id,
      case_id: row.case_id,
      student_id: row.student_id,
      entry_type: row.entry_type,
      intervention_type: row.intervention_type ?? null,
      title: row.title,
      actor_id: row.actor_id ?? null,
      actor_role: row.actor_role ?? null,
      actor_name: row.actor_name,
      note_ciphertext: row.note_ciphertext ?? null,
      note_iv: row.note_iv ?? null,
      note_tag: row.note_tag ?? null,
      key_version: Number(row.key_version ?? 1),
      seq: Number(row.seq ?? 0),
      created_at: new Date(row.created_at).toISOString(),
    };
  }

  private normalizeReferralRow(row: any): CaseReferralRow {
    return {
      tenant_id: row.tenant_id,
      id: row.id,
      case_id: row.case_id,
      case_no: row.case_no,
      student_id: row.student_id,
      level: row.level,
      institution_id: row.institution_id,
      institution_name: row.institution_name,
      status: row.status,
      version: Number(row.version),
      expires_at: new Date(row.expires_at).toISOString(),
      package_ciphertext: row.package_ciphertext,
      package_iv: row.package_iv,
      package_tag: row.package_tag,
      feedback_ciphertext: row.feedback_ciphertext ?? null,
      feedback_iv: row.feedback_iv ?? null,
      feedback_tag: row.feedback_tag ?? null,
      key_version: Number(row.key_version ?? 1),
      created_at: new Date(row.created_at).toISOString(),
      updated_at: new Date(row.updated_at).toISOString(),
    };
  }

  private buildInterventionRow(
    tenantId: string,
    caseId: string,
    studentId: string,
    input: {
      entryType: CaseDetail['timeline'][number]['type'];
      interventionType?: InterventionType | null;
      title: string;
      actorId?: string | null;
      actorRole?: string | null;
      actorName: string;
      note?: string | null;
      createdAt?: string;
    },
  ): CaseInterventionRow {
    const id = `ev-${randomUUID()}`;
    const enc =
      input.note !== undefined && input.note !== null && input.note !== ''
        ? this.encryptInterventionNote(tenantId, id, studentId, input.note)
        : null;
    return {
      tenant_id: tenantId,
      id,
      case_id: caseId,
      student_id: studentId,
      entry_type: input.entryType,
      intervention_type: input.interventionType ?? null,
      title: input.title,
      actor_id: input.actorId ?? null,
      actor_role: input.actorRole ?? null,
      actor_name: input.actorName,
      note_ciphertext: enc?.ciphertext ?? null,
      note_iv: enc?.iv ?? null,
      note_tag: enc?.tag ?? null,
      key_version: enc?.keyVersion ?? this.crypto.currentVersion,
      seq: ++this.memSeq,
      created_at: input.createdAt ?? new Date().toISOString(),
    };
  }

  async createCase(
    ctx: TenantCtx,
    input: {
      studentId: string;
      schoolId: string;
      classId: string;
      alertId?: string;
      level: SupportLevel;
      plan?: SupportPlan;
      ownerId: string;
      ownerName: string;
      actorRole: string;
    },
  ): Promise<{ caseRow: CaseRow; timeline: CaseInterventionRow[] }> {
    await this.ensureSeeded(ctx);
    const id = `ca-${randomUUID()}`;
    const now = new Date().toISOString();
    const status: CaseStatus = input.plan ? 'following' : 'pending_confirm';
    const sumEnc = this.encryptSummary(ctx.tenantId, id, input.studentId, { plan: input.plan ?? null });
    const createdEntry = this.buildInterventionRow(ctx.tenantId, id, input.studentId, {
      entryType: 'created',
      title: '建立个案',
      actorId: input.ownerId,
      actorRole: input.actorRole,
      actorName: input.ownerName,
      createdAt: now,
    });

    if (!this.pool) {
      let maxSeq = 0;
      for (const c of this.casesMem.values()) {
        if (c.tenant_id !== ctx.tenantId) continue;
        const m = /(\d+)$/.exec(c.case_no);
        if (m) maxSeq = Math.max(maxSeq, Number(m[1]));
      }
      const caseNo = `YL-2026-${String(maxSeq + 1).padStart(4, '0')}`;
      const caseRow: CaseRow = {
        tenant_id: ctx.tenantId,
        id,
        case_no: caseNo,
        student_id: input.studentId,
        school_id: input.schoolId,
        class_id: input.classId,
        alert_id: input.alertId ?? null,
        level: input.level,
        status,
        owner_id: input.ownerId,
        owner_name: input.ownerName,
        guardian_informed: false,
        version: 1,
        summary_ciphertext: sumEnc.ciphertext,
        summary_iv: sumEnc.iv,
        summary_tag: sumEnc.tag,
        close_summary_ciphertext: null,
        close_summary_iv: null,
        close_summary_tag: null,
        key_version: sumEnc.keyVersion,
        created_at: now,
        updated_at: now,
      };
      this.casesMem.set(this.k(ctx.tenantId, id), caseRow);
      this.interventionsMem.set(this.k(ctx.tenantId, id), [createdEntry]);
      return { caseRow, timeline: [createdEntry] };
    }

    return withTenantConnection(this.pool, ctx, async (c) => {
      await c.query(`INSERT INTO app_runtime.tenant_registry (tenant_code) VALUES ($1) ON CONFLICT (tenant_code) DO NOTHING`, [ctx.tenantId]);
      await c.query(`SELECT pg_advisory_xact_lock(hashtext('case_no:' || $1))`, [ctx.tenantId]);
      const seqRes = await c.query<{ next_seq: number }>(
        `SELECT COALESCE(MAX((regexp_match(case_no, '(\\d+)$'))[1]::int), 0) + 1 AS next_seq
           FROM app_runtime.cases
          WHERE tenant_id = $1`,
        [ctx.tenantId],
      );
      const caseNo = `YL-2026-${String(seqRes.rows[0]?.next_seq ?? 1).padStart(4, '0')}`;
      const ins = await c.query(
        `INSERT INTO app_runtime.cases
           (tenant_id, id, case_no, student_id, school_id, class_id, alert_id, level, status, owner_id, owner_name,
            guardian_informed, version, summary_ciphertext, summary_iv, summary_tag, key_version, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, false, 1, $12, $13, $14, $15, $16::timestamptz, $16::timestamptz)
         RETURNING *`,
        [
          ctx.tenantId, id, caseNo, input.studentId, input.schoolId, input.classId, input.alertId ?? null,
          input.level, status, input.ownerId, input.ownerName,
          sumEnc.ciphertext, sumEnc.iv, sumEnc.tag, sumEnc.keyVersion, now,
        ],
      );
      const evIns = await c.query(
        `INSERT INTO app_runtime.case_interventions
           (tenant_id, id, case_id, student_id, entry_type, intervention_type, title, actor_id, actor_role, actor_name,
            note_ciphertext, note_iv, note_tag, key_version, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15::timestamptz)
         RETURNING *`,
        [
          createdEntry.tenant_id, createdEntry.id, createdEntry.case_id, createdEntry.student_id,
          createdEntry.entry_type, createdEntry.intervention_type, createdEntry.title,
          createdEntry.actor_id, createdEntry.actor_role, createdEntry.actor_name,
          createdEntry.note_ciphertext, createdEntry.note_iv, createdEntry.note_tag, createdEntry.key_version, createdEntry.created_at,
        ],
      );
      return {
        caseRow: this.normalizeCaseRow(ins.rows[0]),
        timeline: [this.normalizeInterventionRow(evIns.rows[0])],
      };
    });
  }

  async findCase(ctx: TenantCtx, caseId: string): Promise<CaseRow | null> {
    await this.ensureSeeded(ctx);
    if (!this.pool) {
      const hit = this.casesMem.get(this.k(ctx.tenantId, caseId));
      return hit ? { ...hit } : null;
    }
    return withTenantConnection(this.pool, ctx, async (c) => {
      const r = await c.query(`SELECT * FROM app_runtime.cases WHERE tenant_id = $1 AND id = $2 LIMIT 1`, [ctx.tenantId, caseId]);
      return r.rows[0] ? this.normalizeCaseRow(r.rows[0]) : null;
    });
  }

  async listCases(
    ctx: TenantCtx,
    filter: { schoolId?: string | null; classId?: string | null; status?: string },
  ): Promise<CaseRow[]> {
    await this.ensureSeeded(ctx);
    if (!this.pool) {
      return [...this.casesMem.values()]
        .filter(
          (row) =>
            row.tenant_id === ctx.tenantId &&
            (!filter.schoolId || row.school_id === filter.schoolId) &&
            (!filter.classId || row.class_id === filter.classId) &&
            (!filter.status || row.status === filter.status),
        )
        .sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id));
    }
    return withTenantConnection(this.pool, ctx, async (c) => {
      const r = await c.query(
        `SELECT * FROM app_runtime.cases
          WHERE tenant_id = $1
            AND ($2::text IS NULL OR school_id = $2)
            AND ($3::text IS NULL OR class_id = $3)
            AND ($4::text IS NULL OR status = $4)
          ORDER BY created_at DESC, id DESC`,
        [ctx.tenantId, filter.schoolId ?? null, filter.classId ?? null, filter.status ?? null],
      );
      return r.rows.map((row) => this.normalizeCaseRow(row));
    });
  }

  async findActiveCaseByStudent(ctx: TenantCtx, studentId: string): Promise<CaseRow | null> {
    await this.ensureSeeded(ctx);
    if (!this.pool) {
      const hits = [...this.casesMem.values()]
        .filter((r) => r.tenant_id === ctx.tenantId && r.student_id === studentId && r.status !== 'closed' && r.status !== 'dismissed')
        .sort((a, b) => b.updated_at.localeCompare(a.updated_at));
      return hits[0] ? { ...hits[0] } : null;
    }
    return withTenantConnection(this.pool, ctx, async (c) => {
      const r = await c.query(
        `SELECT * FROM app_runtime.cases
          WHERE tenant_id = $1 AND student_id = $2 AND status NOT IN ('closed', 'dismissed')
          ORDER BY updated_at DESC
          LIMIT 1`,
        [ctx.tenantId, studentId],
      );
      return r.rows[0] ? this.normalizeCaseRow(r.rows[0]) : null;
    });
  }

  async listInterventions(ctx: TenantCtx, caseId: string): Promise<CaseInterventionRow[]> {
    await this.ensureSeeded(ctx);
    if (!this.pool) {
      return [...(this.interventionsMem.get(this.k(ctx.tenantId, caseId)) ?? [])].sort((a, b) => a.seq - b.seq);
    }
    return withTenantConnection(this.pool, ctx, async (c) => {
      const r = await c.query(
        `SELECT * FROM app_runtime.case_interventions
          WHERE tenant_id = $1 AND case_id = $2
          ORDER BY seq ASC, created_at ASC`,
        [ctx.tenantId, caseId],
      );
      return r.rows.map((row) => this.normalizeInterventionRow(row));
    });
  }

  async updateCaseOptimistic(
    ctx: TenantCtx,
    params: {
      caseRow: CaseRow;
      expectedVersion: number;
      nextStatus: CaseStatus;
      nextPlan: SupportPlan | null;
      closeSummary?: string | null;
      timelineEntry?: {
        title: string;
        actorId: string;
        actorRole: string;
        actorName: string;
        note?: string | null;
      };
    },
  ): Promise<CaseRow | null> {
    const now = new Date().toISOString();
    const sumEnc = this.encryptSummary(ctx.tenantId, params.caseRow.id, params.caseRow.student_id, {
      plan: params.nextPlan,
    });
    const closeEnc =
      params.closeSummary !== undefined && params.closeSummary !== null && params.closeSummary !== ''
        ? this.encryptCloseSummary(ctx.tenantId, params.caseRow.id, params.caseRow.student_id, params.closeSummary)
        : null;
    const ev = params.timelineEntry
      ? this.buildInterventionRow(ctx.tenantId, params.caseRow.id, params.caseRow.student_id, {
          entryType: 'status',
          title: params.timelineEntry.title,
          actorId: params.timelineEntry.actorId,
          actorRole: params.timelineEntry.actorRole,
          actorName: params.timelineEntry.actorName,
          note: params.timelineEntry.note,
          createdAt: now,
        })
      : null;

    if (!this.pool) {
      const cur = this.casesMem.get(this.k(ctx.tenantId, params.caseRow.id));
      if (!cur || cur.version !== params.expectedVersion || cur.status !== params.caseRow.status) {
        return null;
      }
      const updated: CaseRow = {
        ...cur,
        status: params.nextStatus,
        version: cur.version + 1,
        summary_ciphertext: sumEnc.ciphertext,
        summary_iv: sumEnc.iv,
        summary_tag: sumEnc.tag,
        close_summary_ciphertext: closeEnc ? closeEnc.ciphertext : cur.close_summary_ciphertext,
        close_summary_iv: closeEnc ? closeEnc.iv : cur.close_summary_iv,
        close_summary_tag: closeEnc ? closeEnc.tag : cur.close_summary_tag,
        key_version: sumEnc.keyVersion,
        updated_at: now,
      };
      this.casesMem.set(this.k(ctx.tenantId, cur.id), updated);
      if (ev) {
        const list = this.interventionsMem.get(this.k(ctx.tenantId, cur.id)) ?? [];
        list.push(ev);
        this.interventionsMem.set(this.k(ctx.tenantId, cur.id), list);
      }
      return { ...updated };
    }

    return withTenantConnection(this.pool, ctx, async (c) => {
      const r = await c.query(
        `UPDATE app_runtime.cases
            SET status = $4,
                summary_ciphertext = $5,
                summary_iv = $6,
                summary_tag = $7,
                close_summary_ciphertext = COALESCE($8, close_summary_ciphertext),
                close_summary_iv = COALESCE($9, close_summary_iv),
                close_summary_tag = COALESCE($10, close_summary_tag),
                key_version = $11,
                version = version + 1,
                updated_at = $12::timestamptz
          WHERE tenant_id = $1
            AND id = $2
            AND version = $3
            AND status = $13
          RETURNING *`,
        [
          ctx.tenantId,
          params.caseRow.id,
          params.expectedVersion,
          params.nextStatus,
          sumEnc.ciphertext,
          sumEnc.iv,
          sumEnc.tag,
          closeEnc?.ciphertext ?? null,
          closeEnc?.iv ?? null,
          closeEnc?.tag ?? null,
          sumEnc.keyVersion,
          now,
          params.caseRow.status,
        ],
      );
      if (!r.rows[0]) return null;
      if (ev) {
        await c.query(
          `INSERT INTO app_runtime.case_interventions
             (tenant_id, id, case_id, student_id, entry_type, intervention_type, title, actor_id, actor_role, actor_name,
              note_ciphertext, note_iv, note_tag, key_version, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15::timestamptz)`,
          [
            ev.tenant_id, ev.id, ev.case_id, ev.student_id, ev.entry_type, ev.intervention_type, ev.title,
            ev.actor_id, ev.actor_role, ev.actor_name, ev.note_ciphertext, ev.note_iv, ev.note_tag, ev.key_version, ev.created_at,
          ],
        );
      }
      return this.normalizeCaseRow(r.rows[0]);
    });
  }

  async appendIntervention(
    ctx: TenantCtx,
    params: {
      caseRow: CaseRow;
      interventionType: InterventionType;
      title: string;
      note: string;
      actorId: string;
      actorRole: string;
      actorName: string;
    },
  ): Promise<{ caseRow: CaseRow; entry: CaseInterventionRow } | null> {
    const now = new Date().toISOString();
    const markGuardian = params.interventionType === 'family';
    const ev = this.buildInterventionRow(ctx.tenantId, params.caseRow.id, params.caseRow.student_id, {
      entryType: 'intervention',
      interventionType: params.interventionType,
      title: params.title,
      actorId: params.actorId,
      actorRole: params.actorRole,
      actorName: params.actorName,
      note: params.note,
      createdAt: now,
    });

    if (!this.pool) {
      const cur = this.casesMem.get(this.k(ctx.tenantId, params.caseRow.id));
      if (!cur || cur.status === 'closed' || cur.status === 'dismissed') return null;
      const updated: CaseRow = {
        ...cur,
        guardian_informed: cur.guardian_informed || markGuardian,
        updated_at: now,
      };
      this.casesMem.set(this.k(ctx.tenantId, cur.id), updated);
      const list = this.interventionsMem.get(this.k(ctx.tenantId, cur.id)) ?? [];
      list.push(ev);
      this.interventionsMem.set(this.k(ctx.tenantId, cur.id), list);
      return { caseRow: { ...updated }, entry: ev };
    }

    return withTenantConnection(this.pool, ctx, async (c) => {
      const upd = await c.query(
        `UPDATE app_runtime.cases
            SET guardian_informed = guardian_informed OR $3,
                updated_at = $4::timestamptz
          WHERE tenant_id = $1 AND id = $2 AND status NOT IN ('closed', 'dismissed')
          RETURNING *`,
        [ctx.tenantId, params.caseRow.id, markGuardian, now],
      );
      if (!upd.rows[0]) return null;
      const evIns = await c.query(
        `INSERT INTO app_runtime.case_interventions
           (tenant_id, id, case_id, student_id, entry_type, intervention_type, title, actor_id, actor_role, actor_name,
            note_ciphertext, note_iv, note_tag, key_version, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15::timestamptz)
         RETURNING *`,
        [
          ev.tenant_id, ev.id, ev.case_id, ev.student_id, ev.entry_type, ev.intervention_type, ev.title,
          ev.actor_id, ev.actor_role, ev.actor_name, ev.note_ciphertext, ev.note_iv, ev.note_tag, ev.key_version, ev.created_at,
        ],
      );
      return {
        caseRow: this.normalizeCaseRow(upd.rows[0]),
        entry: this.normalizeInterventionRow(evIns.rows[0]),
      };
    });
  }

  async createReferralAndTransitionCase(
    ctx: TenantCtx,
    params: {
      caseRow: CaseRow;
      institutionId: string;
      institutionName: string;
      pkg: DecodedReferralPackage;
      expiresAt?: string;
      actorId: string;
      actorRole: string;
      actorName: string;
    },
  ): Promise<{ caseRow: CaseRow; referralRow: CaseReferralRow } | null> {
    const now = new Date().toISOString();
    const expiresAt = params.expiresAt ?? new Date(Date.now() + 7 * DAY).toISOString();
    const refId = `rf-${randomUUID()}`;
    const pkgEnc = this.encryptReferralPackage(ctx.tenantId, refId, params.caseRow.student_id, params.pkg);
    const ev = this.buildInterventionRow(ctx.tenantId, params.caseRow.id, params.caseRow.student_id, {
      entryType: 'referral',
      title: `转介至 ${params.institutionName}`,
      actorId: params.actorId,
      actorRole: params.actorRole,
      actorName: params.actorName,
      note: params.pkg.reason,
      createdAt: now,
    });

    if (!this.pool) {
      const cur = this.casesMem.get(this.k(ctx.tenantId, params.caseRow.id));
      if (!cur || cur.version !== params.caseRow.version || cur.status !== params.caseRow.status) {
        return null;
      }
      const updatedCase: CaseRow = {
        ...cur,
        status: 'referred',
        version: cur.version + 1,
        updated_at: now,
      };
      const referralRow: CaseReferralRow = {
        tenant_id: ctx.tenantId,
        id: refId,
        case_id: cur.id,
        case_no: cur.case_no,
        student_id: cur.student_id,
        level: cur.level,
        institution_id: params.institutionId,
        institution_name: params.institutionName,
        status: 'sent',
        version: 1,
        expires_at: expiresAt,
        package_ciphertext: pkgEnc.ciphertext,
        package_iv: pkgEnc.iv,
        package_tag: pkgEnc.tag,
        feedback_ciphertext: null,
        feedback_iv: null,
        feedback_tag: null,
        key_version: pkgEnc.keyVersion,
        created_at: now,
        updated_at: now,
      };
      this.casesMem.set(this.k(ctx.tenantId, cur.id), updatedCase);
      this.referralsMem.set(this.k(ctx.tenantId, refId), referralRow);
      const list = this.interventionsMem.get(this.k(ctx.tenantId, cur.id)) ?? [];
      list.push(ev);
      this.interventionsMem.set(this.k(ctx.tenantId, cur.id), list);
      return { caseRow: { ...updatedCase }, referralRow: { ...referralRow } };
    }

    return withTenantConnection(this.pool, ctx, async (c) => {
      const caseUpd = await c.query(
        `UPDATE app_runtime.cases
            SET status = 'referred',
                version = version + 1,
                updated_at = $4::timestamptz
          WHERE tenant_id = $1 AND id = $2 AND version = $3 AND status = $5
          RETURNING *`,
        [ctx.tenantId, params.caseRow.id, params.caseRow.version, now, params.caseRow.status],
      );
      if (!caseUpd.rows[0]) return null;

      const refIns = await c.query(
        `INSERT INTO app_runtime.case_referrals
           (tenant_id, id, case_id, case_no, student_id, level, institution_id, institution_name, status, version,
            expires_at, package_ciphertext, package_iv, package_tag, key_version, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'sent', 1, $9::timestamptz, $10, $11, $12, $13, $14::timestamptz, $14::timestamptz)
         RETURNING *`,
        [
          ctx.tenantId, refId, params.caseRow.id, params.caseRow.case_no, params.caseRow.student_id, params.caseRow.level,
          params.institutionId, params.institutionName, expiresAt,
          pkgEnc.ciphertext, pkgEnc.iv, pkgEnc.tag, pkgEnc.keyVersion, now,
        ],
      );
      await c.query(
        `INSERT INTO app_runtime.case_interventions
           (tenant_id, id, case_id, student_id, entry_type, intervention_type, title, actor_id, actor_role, actor_name,
            note_ciphertext, note_iv, note_tag, key_version, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15::timestamptz)`,
        [
          ev.tenant_id, ev.id, ev.case_id, ev.student_id, ev.entry_type, ev.intervention_type, ev.title,
          ev.actor_id, ev.actor_role, ev.actor_name, ev.note_ciphertext, ev.note_iv, ev.note_tag, ev.key_version, ev.created_at,
        ],
      );
      return {
        caseRow: this.normalizeCaseRow(caseUpd.rows[0]),
        referralRow: this.normalizeReferralRow(refIns.rows[0]),
      };
    });
  }

  async findReferral(ctx: TenantCtx, referralId: string): Promise<CaseReferralRow | null> {
    await this.ensureSeeded(ctx);
    if (!this.pool) {
      const hit = this.referralsMem.get(this.k(ctx.tenantId, referralId));
      return hit ? { ...hit } : null;
    }
    return withTenantConnection(this.pool, ctx, async (c) => {
      const r = await c.query(`SELECT * FROM app_runtime.case_referrals WHERE tenant_id = $1 AND id = $2 LIMIT 1`, [ctx.tenantId, referralId]);
      return r.rows[0] ? this.normalizeReferralRow(r.rows[0]) : null;
    });
  }

  async findLatestReferralForCase(ctx: TenantCtx, caseId: string): Promise<CaseReferralRow | null> {
    await this.ensureSeeded(ctx);
    if (!this.pool) {
      const hits = [...this.referralsMem.values()]
        .filter((r) => r.tenant_id === ctx.tenantId && r.case_id === caseId)
        .sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id));
      return hits[0] ? { ...hits[0] } : null;
    }
    return withTenantConnection(this.pool, ctx, async (c) => {
      const r = await c.query(
        `SELECT * FROM app_runtime.case_referrals
          WHERE tenant_id = $1 AND case_id = $2
          ORDER BY created_at DESC, id DESC
          LIMIT 1`,
        [ctx.tenantId, caseId],
      );
      return r.rows[0] ? this.normalizeReferralRow(r.rows[0]) : null;
    });
  }

  async listReferrals(
    ctx: TenantCtx,
    filter: { institutionId?: string; institutionName?: string; studentIds?: string[] } = {},
  ): Promise<CaseReferralRow[]> {
    await this.ensureSeeded(ctx);
    if (filter.studentIds && filter.studentIds.length === 0) return [];
    if (!this.pool) {
      return [...this.referralsMem.values()]
        .filter((r) => {
          if (r.tenant_id !== ctx.tenantId) return false;
          if (filter.institutionId && r.institution_id !== filter.institutionId && r.institution_name !== filter.institutionName) {
            return false;
          }
          if (!filter.institutionId && filter.institutionName && r.institution_name !== filter.institutionName) {
            return false;
          }
          if (filter.studentIds && !filter.studentIds.includes(r.student_id)) {
            return false;
          }
          return true;
        })
        .sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id));
    }

    return withTenantConnection(this.pool, ctx, async (c) => {
      const r = await c.query(
        `SELECT * FROM app_runtime.case_referrals
          WHERE tenant_id = $1
            AND (
              ($2::text IS NULL AND $3::text IS NULL)
              OR institution_id = $2
              OR institution_name = $3
            )
            AND ($4::text[] IS NULL OR student_id = ANY($4))
          ORDER BY created_at DESC, id DESC`,
        [ctx.tenantId, filter.institutionId ?? null, filter.institutionName ?? null, filter.studentIds ?? null],
      );
      return r.rows.map((row) => this.normalizeReferralRow(row));
    });
  }

  async acceptReferralOptimistic(
    ctx: TenantCtx,
    params: {
      referralRow: CaseReferralRow;
      expectedVersion: number;
      actorId: string;
      actorRole: string;
      actorName: string;
    },
  ): Promise<CaseReferralRow | null> {
    const now = new Date().toISOString();
    const ev = this.buildInterventionRow(ctx.tenantId, params.referralRow.case_id, params.referralRow.student_id, {
      entryType: 'referral',
      title: `${params.referralRow.institution_name} 已确认接收`,
      actorId: params.actorId,
      actorRole: params.actorRole,
      actorName: params.actorName,
      createdAt: now,
    });

    if (!this.pool) {
      const cur = this.referralsMem.get(this.k(ctx.tenantId, params.referralRow.id));
      if (!cur || cur.version !== params.expectedVersion || cur.status !== 'sent' || Date.parse(cur.expires_at) <= Date.parse(now)) {
        return null;
      }
      const updated: CaseReferralRow = {
        ...cur,
        status: 'accepted',
        version: cur.version + 1,
        updated_at: now,
      };
      this.referralsMem.set(this.k(ctx.tenantId, cur.id), updated);
      const list = this.interventionsMem.get(this.k(ctx.tenantId, cur.case_id)) ?? [];
      list.push(ev);
      this.interventionsMem.set(this.k(ctx.tenantId, cur.case_id), list);
      const parentCase = this.casesMem.get(this.k(ctx.tenantId, cur.case_id));
      if (parentCase) this.casesMem.set(this.k(ctx.tenantId, cur.case_id), { ...parentCase, updated_at: now });
      return { ...updated };
    }

    return withTenantConnection(this.pool, ctx, async (c) => {
      const upd = await c.query(
        `UPDATE app_runtime.case_referrals
            SET status = 'accepted',
                version = version + 1,
                updated_at = $4::timestamptz
          WHERE tenant_id = $1
            AND id = $2
            AND version = $3
            AND status = 'sent'
            AND expires_at > $4::timestamptz
          RETURNING *`,
        [ctx.tenantId, params.referralRow.id, params.expectedVersion, now],
      );
      if (!upd.rows[0]) return null;
      await c.query(
        `INSERT INTO app_runtime.case_interventions
           (tenant_id, id, case_id, student_id, entry_type, intervention_type, title, actor_id, actor_role, actor_name,
            note_ciphertext, note_iv, note_tag, key_version, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15::timestamptz)`,
        [
          ev.tenant_id, ev.id, ev.case_id, ev.student_id, ev.entry_type, ev.intervention_type, ev.title,
          ev.actor_id, ev.actor_role, ev.actor_name, ev.note_ciphertext, ev.note_iv, ev.note_tag, ev.key_version, ev.created_at,
        ],
      );
      await c.query(`UPDATE app_runtime.cases SET updated_at = $3::timestamptz WHERE tenant_id = $1 AND id = $2`, [
        ctx.tenantId,
        params.referralRow.case_id,
        now,
      ]);
      return this.normalizeReferralRow(upd.rows[0]);
    });
  }

  async submitReferralFeedbackOptimistic(
    ctx: TenantCtx,
    params: {
      referralRow: CaseReferralRow;
      expectedVersion: number;
      feedback: DecodedReferralFeedback;
      actorId: string;
      actorRole: string;
      actorName: string;
    },
  ): Promise<CaseReferralRow | null> {
    const now = new Date().toISOString();
    const fbEnc = this.encryptReferralFeedback(ctx.tenantId, params.referralRow.id, params.referralRow.student_id, params.feedback);
    const ev = this.buildInterventionRow(ctx.tenantId, params.referralRow.case_id, params.referralRow.student_id, {
      entryType: 'feedback',
      title: `收到 ${params.referralRow.institution_name} 的反馈`,
      actorId: params.actorId,
      actorRole: params.actorRole,
      actorName: params.actorName,
      note: params.feedback.advice,
      createdAt: now,
    });

    if (!this.pool) {
      const cur = this.referralsMem.get(this.k(ctx.tenantId, params.referralRow.id));
      if (
        !cur ||
        cur.version !== params.expectedVersion ||
        (cur.status !== 'sent' && cur.status !== 'accepted') ||
        Date.parse(cur.expires_at) <= Date.parse(now)
      ) {
        return null;
      }
      const updated: CaseReferralRow = {
        ...cur,
        status: 'feedback_received',
        version: cur.version + 1,
        feedback_ciphertext: fbEnc.ciphertext,
        feedback_iv: fbEnc.iv,
        feedback_tag: fbEnc.tag,
        key_version: fbEnc.keyVersion,
        updated_at: now,
      };
      this.referralsMem.set(this.k(ctx.tenantId, cur.id), updated);
      const list = this.interventionsMem.get(this.k(ctx.tenantId, cur.case_id)) ?? [];
      list.push(ev);
      this.interventionsMem.set(this.k(ctx.tenantId, cur.case_id), list);
      const parentCase = this.casesMem.get(this.k(ctx.tenantId, cur.case_id));
      if (parentCase) this.casesMem.set(this.k(ctx.tenantId, cur.case_id), { ...parentCase, updated_at: now });
      return { ...updated };
    }

    return withTenantConnection(this.pool, ctx, async (c) => {
      const upd = await c.query(
        `UPDATE app_runtime.case_referrals
            SET status = 'feedback_received',
                feedback_ciphertext = $4,
                feedback_iv = $5,
                feedback_tag = $6,
                key_version = $7,
                version = version + 1,
                updated_at = $8::timestamptz
          WHERE tenant_id = $1
            AND id = $2
            AND version = $3
            AND status = ANY($9::text[])
            AND expires_at > $8::timestamptz
          RETURNING *`,
        [
          ctx.tenantId,
          params.referralRow.id,
          params.expectedVersion,
          fbEnc.ciphertext,
          fbEnc.iv,
          fbEnc.tag,
          fbEnc.keyVersion,
          now,
          ['sent', 'accepted'],
        ],
      );
      if (!upd.rows[0]) return null;
      await c.query(
        `INSERT INTO app_runtime.case_interventions
           (tenant_id, id, case_id, student_id, entry_type, intervention_type, title, actor_id, actor_role, actor_name,
            note_ciphertext, note_iv, note_tag, key_version, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15::timestamptz)`,
        [
          ev.tenant_id, ev.id, ev.case_id, ev.student_id, ev.entry_type, ev.intervention_type, ev.title,
          ev.actor_id, ev.actor_role, ev.actor_name, ev.note_ciphertext, ev.note_iv, ev.note_tag, ev.key_version, ev.created_at,
        ],
      );
      await c.query(`UPDATE app_runtime.cases SET updated_at = $3::timestamptz WHERE tenant_id = $1 AND id = $2`, [
        ctx.tenantId,
        params.referralRow.case_id,
        now,
      ]);
      return this.normalizeReferralRow(upd.rows[0]);
    });
  }
}
