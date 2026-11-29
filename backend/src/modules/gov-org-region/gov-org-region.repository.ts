import { randomBytes, randomUUID, scrypt } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { fixtures } from '@yunling/contracts/dist/mock';
import {
  FIVE_EDU,
  K_ANONYMITY,
  Role,
  type Audience,
  type FiveEdu,
  type InstitutionStatus,
  type InstitutionType,
  type PurposeCode,
  type RegionReport,
  type Tenant,
} from '@yunling/contracts';
import { CryptoEnvelopeService } from '../../common/crypto-envelope';
import {
  DirectoryRepository,
  type DirectoryOrgRow,
  type DirectoryStudentRow,
  type DirectoryUserRow,
} from '../../common/directory';
import { Problem } from '../../common/problem';
import { withTenantConnection, type TenantCtx } from '../../infra/db';

export const GOV_ORG_CRYPTO_DOMAIN = 'gov_org_region';

const DAY_MS = 86_400_000;
const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1 };

function encodeScryptAsync(password: string): Promise<string> {
  const salt = randomBytes(16);
  return new Promise((resolve, reject) => {
    scrypt(password, salt, 32, SCRYPT_PARAMS, (err, derived) => {
      if (err) reject(err);
      else resolve(`scrypt$${salt.toString('base64')}$${derived.toString('base64')}`);
    });
  });
}

function toIso(val: unknown): string {
  if (!val) return new Date().toISOString();
  if (val instanceof Date) return val.toISOString();
  const parsed = Date.parse(String(val));
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : String(val);
}

function round2(val: number): number {
  return Math.round(val * 100) / 100;
}

export interface InstitutionRecord {
  tenant_id: string;
  id: string;
  type: InstitutionType;
  name: string;
  intro: string;
  services: string[];
  district: string;
  status: InstitutionStatus;
  license_no?: string;
  contact_name?: string;
  contact_phone_hmac: string | null;
  version: number;
  reviewed_by: string | null;
  reviewed_at: string | null;
  review_reason: string | null;
  sort_order: number;
  created_at: string;
  updated_at: string;
}

export interface InstitutionReviewLogRow {
  tenant_id: string;
  id: string;
  institution_id: string;
  reviewer_id: string;
  reviewer_role: string;
  reviewer_name: string;
  approve: boolean;
  from_status: InstitutionStatus;
  to_status: 'approved' | 'rejected';
  reason: string | null;
  prev_version: number;
  new_version: number;
  seq: number;
  created_at: string;
}

export type ReviewInstitutionResult =
  | { outcome: 'not_found' }
  | { outcome: 'version_conflict'; currentVersion: number }
  | { outcome: 'illegal_transition'; status: InstitutionStatus }
  | { outcome: 'reviewed'; institution: InstitutionRecord; log: InstitutionReviewLogRow };

export interface ValidatedRosterRow {
  rowNumber: number;
  name: string;
  sno: string;
  className: string;
  guardianPhone?: string;
}

export interface RosterBatchError {
  row: number;
  field: string;
  message: string;
}

export interface RosterImportBatchRow {
  tenant_id: string;
  id: string;
  school_id: string;
  operator_id: string;
  operator_role: string;
  operator_name: string;
  total_rows: number;
  valid_rows: number;
  imported_count: number;
  error_count: number;
  errors_summary: RosterBatchError[];
  seq: number;
  created_at: string;
}

export interface CommitRosterOutput {
  importedCount: number;
  batch: RosterImportBatchRow;
  importedStudents: Array<{
    studentId: string;
    userId: string;
    account: string;
    classId: string;
    className: string;
    schoolId: string;
    schoolCode: string;
    snoLast4: string;
    isNew: boolean;
  }>;
}

export interface AnnouncementRow {
  tenant_id: string;
  id: string;
  scope: 'region' | 'school';
  school_id: string | null;
  audience: Audience;
  title: string;
  body: string;
  author_id: string | null;
  author_name: string;
  published_at: string;
  seq: number;
  created_at: string;
}

interface RawInstitutionStorageRow {
  tenant_id: string;
  id: string;
  type: InstitutionType;
  name: string;
  intro: string;
  services: string[];
  district: string;
  status: InstitutionStatus;
  qualification_ciphertext: string | null;
  qualification_iv: string | null;
  qualification_tag: string | null;
  contact_phone_hmac: string | null;
  key_version: number;
  version: number;
  reviewed_by: string | null;
  reviewed_at: string | null;
  review_reason: string | null;
  sort_order: number;
  created_at: string;
  updated_at: string;
}

export class GovOrgRegionRepository {
  private readonly institutionsMem = new Map<string, RawInstitutionStorageRow>();
  private readonly reviewLogsMem = new Map<string, InstitutionReviewLogRow[]>();
  private readonly rosterBatchesMem = new Map<string, RosterImportBatchRow[]>();
  private readonly announcementsMem = new Map<string, AnnouncementRow[]>();
  private readonly tenantsMem = new Map<string, Tenant & { sort_order: number; is_workspace_root?: boolean }>();
  private readonly seededPgTenants = new Set<string>();
  private memSeq = 1;

  constructor(
    public readonly pool: Pool | null,
    public readonly crypto: CryptoEnvelopeService = new CryptoEnvelopeService(),
    private readonly directory?: DirectoryRepository,
    private readonly onMemoryStudentCredential?: (tenantId: string, account: string, password: string) => Promise<void>,
  ) {
    this.seedDemoMemory(fixtures.TENANT_ID);
  }

  private k(tenantId: string, id: string): string {
    return `${tenantId}:${id}`;
  }

  private encryptQualification(
    tenantId: string,
    recordId: string,
    licenseNo?: string,
    contactName?: string,
  ): { ciphertext: string; iv: string; tag: string; keyVersion: number } | null {
    if (!licenseNo && !contactName) return null;
    return this.crypto.encrypt(
      GOV_ORG_CRYPTO_DOMAIN,
      JSON.stringify({
        ...(licenseNo ? { license_no: licenseNo } : {}),
        ...(contactName ? { contact_name: contactName } : {}),
      }),
      {
        tenantId,
        table: 'app_runtime.institutions',
        recordId,
        subjectId: recordId,
        field: 'qualification',
      },
    );
  }

  private decodeInstitutionRow(row: RawInstitutionStorageRow): InstitutionRecord {
    let licenseNo: string | undefined;
    let contactName: string | undefined;
    if (row.qualification_ciphertext && row.qualification_iv && row.qualification_tag) {
      const plain = this.crypto.decrypt(
        GOV_ORG_CRYPTO_DOMAIN,
        {
          ciphertext: row.qualification_ciphertext,
          iv: row.qualification_iv,
          tag: row.qualification_tag,
          keyVersion: Number(row.key_version || 1),
        },
        {
          tenantId: row.tenant_id,
          table: 'app_runtime.institutions',
          recordId: row.id,
          subjectId: row.id,
          field: 'qualification',
        },
      );
      const parsed = JSON.parse(plain) as { license_no?: string | null; contact_name?: string | null };
      if (parsed.license_no) licenseNo = String(parsed.license_no);
      if (parsed.contact_name) contactName = String(parsed.contact_name);
    }

    return {
      tenant_id: row.tenant_id,
      id: row.id,
      type: row.type,
      name: row.name,
      intro: row.intro,
      services: Array.isArray(row.services) ? row.services.map(String) : [],
      district: row.district,
      status: row.status,
      ...(licenseNo ? { license_no: licenseNo } : {}),
      ...(contactName ? { contact_name: contactName } : {}),
      contact_phone_hmac: row.contact_phone_hmac ?? null,
      version: Number(row.version || 1),
      reviewed_by: row.reviewed_by ?? null,
      reviewed_at: row.reviewed_at ? toIso(row.reviewed_at) : null,
      review_reason: row.review_reason ?? null,
      sort_order: Number(row.sort_order ?? 0),
      created_at: toIso(row.created_at),
      updated_at: toIso(row.updated_at),
    };
  }

  private normalizeRawInstitutionRow(r: Record<string, unknown>): RawInstitutionStorageRow {
    return {
      tenant_id: String(r.tenant_id),
      id: String(r.id),
      type: r.type as InstitutionType,
      name: String(r.name),
      intro: String(r.intro),
      services: Array.isArray(r.services) ? r.services.map(String) : [],
      district: String(r.district),
      status: r.status as InstitutionStatus,
      qualification_ciphertext: r.qualification_ciphertext ? String(r.qualification_ciphertext) : null,
      qualification_iv: r.qualification_iv ? String(r.qualification_iv) : null,
      qualification_tag: r.qualification_tag ? String(r.qualification_tag) : null,
      contact_phone_hmac: r.contact_phone_hmac ? String(r.contact_phone_hmac) : null,
      key_version: Number(r.key_version ?? 1),
      version: Number(r.version ?? 1),
      reviewed_by: r.reviewed_by ? String(r.reviewed_by) : null,
      reviewed_at: r.reviewed_at ? toIso(r.reviewed_at) : null,
      review_reason: r.review_reason ? String(r.review_reason) : null,
      sort_order: Number(r.sort_order ?? 0),
      created_at: toIso(r.created_at),
      updated_at: toIso(r.updated_at),
    };
  }

  private normalizeAnnouncementRow(r: Record<string, unknown>): AnnouncementRow {
    return {
      tenant_id: String(r.tenant_id),
      id: String(r.id),
      scope: (r.scope === 'school' ? 'school' : 'region') as 'region' | 'school',
      school_id: r.school_id ? String(r.school_id) : null,
      audience: r.audience as Audience,
      title: String(r.title),
      body: String(r.body),
      author_id: r.author_id ? String(r.author_id) : null,
      author_name: String(r.author_name),
      published_at: toIso(r.published_at),
      seq: Number(r.seq ?? 0),
      created_at: toIso(r.created_at),
    };
  }

  private seedDemoMemory(tenantId: string): void {
    const now = Date.now();
    for (let idx = 0; idx < fixtures.INSTITUTIONS.length; idx += 1) {
      const inst = fixtures.INSTITUTIONS[idx];
      const enc = this.encryptQualification(tenantId, inst.id, inst.license_no, inst.contact_name);
      const phoneHmac =
        inst.license_no || inst.contact_name
          ? this.crypto.hmacLookup(tenantId, 'institution_contact_phone', `1388800000${idx + 1}`)
          : null;
      const createdAt = new Date(now - (10 - idx) * DAY_MS).toISOString();
      this.institutionsMem.set(this.k(tenantId, inst.id), {
        tenant_id: tenantId,
        id: inst.id,
        type: inst.type,
        name: inst.name,
        intro: inst.intro,
        services: [...(inst.services ?? [])],
        district: inst.district,
        status: inst.status,
        qualification_ciphertext: enc?.ciphertext ?? null,
        qualification_iv: enc?.iv ?? null,
        qualification_tag: enc?.tag ?? null,
        contact_phone_hmac: phoneHmac,
        key_version: enc?.keyVersion ?? 1,
        version: 1,
        reviewed_by: null,
        reviewed_at: null,
        review_reason: null,
        sort_order: idx + 1,
        created_at: createdAt,
        updated_at: createdAt,
      });
    }

    const anns: AnnouncementRow[] = fixtures.ANNOUNCEMENTS.map((an) => {
      const pubAt = new Date(now - an.daysAgo * DAY_MS).toISOString();
      return {
        tenant_id: tenantId,
        id: an.id,
        scope: 'region',
        school_id: null,
        audience: an.audience,
        title: an.title,
        body: an.body,
        author_id: null,
        author_name: an.author,
        published_at: pubAt,
        seq: this.memSeq++,
        created_at: pubAt,
      };
    });
    this.announcementsMem.set(tenantId, anns);

    this.tenantsMem.set(tenantId, {
      id: tenantId,
      type: 'education',
      name: '演示市教育体育局',
      status: 'active',
      student_count: 3460,
      opened_at: '2026-11-01',
      sort_order: 0,
      is_workspace_root: true,
    });
    fixtures.TENANTS.forEach((tn, idx) => {
      this.tenantsMem.set(tn.id, {
        ...tn,
        sort_order: idx + 1,
      });
    });
  }

  private async ensureDemoSeeded(ctx: TenantCtx, client: PoolClient): Promise<void> {
    if (ctx.tenantId !== fixtures.TENANT_ID || this.seededPgTenants.has(ctx.tenantId)) return;
    const checkRes = await client.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM app_runtime.institutions WHERE tenant_id = $1`,
      [ctx.tenantId],
    );
    if ((checkRes.rows[0]?.n ?? 0) > 0) {
      this.seededPgTenants.add(ctx.tenantId);
      return;
    }

    await client.query(
      `INSERT INTO app_runtime.tenant_registry (tenant_code) VALUES ($1) ON CONFLICT (tenant_code) DO NOTHING`,
      [ctx.tenantId],
    );

    const now = Date.now();
    for (let idx = 0; idx < fixtures.INSTITUTIONS.length; idx += 1) {
      const inst = fixtures.INSTITUTIONS[idx];
      const enc = this.encryptQualification(ctx.tenantId, inst.id, inst.license_no, inst.contact_name);
      const phoneHmac =
        inst.license_no || inst.contact_name
          ? this.crypto.hmacLookup(ctx.tenantId, 'institution_contact_phone', `1388800000${idx + 1}`)
          : null;
      const createdAt = new Date(now - (10 - idx) * DAY_MS).toISOString();
      await client.query(
        `INSERT INTO app_runtime.institutions
           (tenant_id, id, type, name, intro, services, district, status,
            qualification_ciphertext, qualification_iv, qualification_tag, contact_phone_hmac,
            key_version, version, sort_order, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6::text[], $7, $8, $9, $10, $11, $12, 1, 1, $13, $14::timestamptz, $14::timestamptz)
         ON CONFLICT (tenant_id, id) DO NOTHING`,
        [
          ctx.tenantId,
          inst.id,
          inst.type,
          inst.name,
          inst.intro,
          inst.services ?? [],
          inst.district,
          inst.status,
          enc?.ciphertext ?? null,
          enc?.iv ?? null,
          enc?.tag ?? null,
          phoneHmac,
          idx + 1,
          createdAt,
        ],
      );
    }

    for (const an of fixtures.ANNOUNCEMENTS) {
      const pubAt = new Date(now - an.daysAgo * DAY_MS).toISOString();
      await client.query(
        `INSERT INTO app_runtime.announcements
           (tenant_id, id, scope, school_id, audience, title, body, author_id, author_name, published_at, created_at)
         VALUES ($1, $2, 'region', NULL, $3, $4, $5, NULL, $6, $7::timestamptz, $7::timestamptz)
         ON CONFLICT (tenant_id, id) DO NOTHING`,
        [ctx.tenantId, an.id, an.audience, an.title, an.body, an.author, pubAt],
      );
    }

    this.seededPgTenants.add(ctx.tenantId);
  }

  // ─────────────────────── 1. 协作机构准入（#51–#54） ───────────────────────

  async listApprovedInstitutions(ctx: TenantCtx): Promise<InstitutionRecord[]> {
    if (!this.pool) {
      return [...this.institutionsMem.values()]
        .filter((r) => r.tenant_id === ctx.tenantId && r.status === 'approved')
        .sort((a, b) => a.sort_order - b.sort_order || a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id))
        .map((r) => this.decodeInstitutionRow(r));
    }
    return withTenantConnection(this.pool, ctx, async (client) => {
      await this.ensureDemoSeeded(ctx, client);
      const res = await client.query(
        `SELECT * FROM app_runtime.institutions
          WHERE tenant_id = $1 AND status = 'approved'
          ORDER BY sort_order ASC, created_at ASC, id ASC`,
        [ctx.tenantId],
      );
      return res.rows.map((r) => this.decodeInstitutionRow(this.normalizeRawInstitutionRow(r)));
    });
  }

  async findApprovedInstitution(ctx: TenantCtx, institutionId: string): Promise<{ id: string; name: string } | null> {
    if (!institutionId) return null;
    if (!this.pool) {
      const hit = this.institutionsMem.get(this.k(ctx.tenantId, institutionId));
      return hit && hit.status === 'approved' ? { id: hit.id, name: hit.name } : null;
    }
    return withTenantConnection(this.pool, ctx, async (client) => {
      await this.ensureDemoSeeded(ctx, client);
      const res = await client.query<{ id: string; name: string }>(
        `SELECT id, name FROM app_runtime.institutions
          WHERE tenant_id = $1 AND id = $2 AND status = 'approved'
          LIMIT 1`,
        [ctx.tenantId, institutionId],
      );
      return res.rows[0] ? { id: String(res.rows[0].id), name: String(res.rows[0].name) } : null;
    });
  }

  async findInstitutionByName(ctx: TenantCtx, name: string): Promise<{ id: string; name: string; status: InstitutionStatus } | null> {
    if (!name) return null;
    if (!this.pool) {
      const hit = [...this.institutionsMem.values()].find((r) => r.tenant_id === ctx.tenantId && r.name === name);
      return hit ? { id: hit.id, name: hit.name, status: hit.status } : null;
    }
    return withTenantConnection(this.pool, ctx, async (client) => {
      await this.ensureDemoSeeded(ctx, client);
      const res = await client.query<{ id: string; name: string; status: InstitutionStatus }>(
        `SELECT id, name, status FROM app_runtime.institutions
          WHERE tenant_id = $1 AND name = $2
          ORDER BY sort_order ASC, created_at ASC
          LIMIT 1`,
        [ctx.tenantId, name],
      );
      return res.rows[0] ?? null;
    });
  }

  async listAllInstitutions(ctx: TenantCtx): Promise<InstitutionRecord[]> {
    if (!this.pool) {
      return [...this.institutionsMem.values()]
        .filter((r) => r.tenant_id === ctx.tenantId)
        .sort((a, b) => {
          const sa = a.sort_order || 999999;
          const sb = b.sort_order || 999999;
          if (sa !== sb) return sa - sb;
          return b.created_at.localeCompare(a.created_at) || a.id.localeCompare(b.id);
        })
        .map((r) => this.decodeInstitutionRow(r));
    }
    return withTenantConnection(this.pool, ctx, async (client) => {
      await this.ensureDemoSeeded(ctx, client);
      const res = await client.query(
        `SELECT * FROM app_runtime.institutions
          WHERE tenant_id = $1
          ORDER BY CASE WHEN sort_order > 0 THEN sort_order ELSE 999999 END ASC, created_at DESC, id ASC`,
        [ctx.tenantId],
      );
      return res.rows.map((r) => this.decodeInstitutionRow(this.normalizeRawInstitutionRow(r)));
    });
  }

  async createInstitutionApplication(
    ctx: TenantCtx,
    input: {
      name: string;
      type: InstitutionType;
      district: string;
      intro: string;
      services: string[];
      licenseNo: string;
      contactName: string;
      contactPhone: string;
    },
  ): Promise<InstitutionRecord> {
    const id = `in-${randomUUID()}`;
    const nowIso = new Date().toISOString();
    const enc = this.encryptQualification(ctx.tenantId, id, input.licenseNo, input.contactName)!;
    const phoneHmac = this.crypto.hmacLookup(ctx.tenantId, 'institution_contact_phone', input.contactPhone);

    if (!this.pool) {
      const row: RawInstitutionStorageRow = {
        tenant_id: ctx.tenantId,
        id,
        type: input.type,
        name: input.name,
        intro: input.intro,
        services: [...input.services],
        district: input.district,
        status: 'applied',
        qualification_ciphertext: enc.ciphertext,
        qualification_iv: enc.iv,
        qualification_tag: enc.tag,
        contact_phone_hmac: phoneHmac,
        key_version: enc.keyVersion,
        version: 1,
        reviewed_by: null,
        reviewed_at: null,
        review_reason: null,
        sort_order: 0,
        created_at: nowIso,
        updated_at: nowIso,
      };
      this.institutionsMem.set(this.k(ctx.tenantId, id), row);
      return this.decodeInstitutionRow(row);
    }

    return withTenantConnection(this.pool, ctx, async (client) => {
      await this.ensureDemoSeeded(ctx, client);
      await client.query(
        `INSERT INTO app_runtime.tenant_registry (tenant_code) VALUES ($1) ON CONFLICT (tenant_code) DO NOTHING`,
        [ctx.tenantId],
      );
      const res = await client.query(
        `INSERT INTO app_runtime.institutions
           (tenant_id, id, type, name, intro, services, district, status,
            qualification_ciphertext, qualification_iv, qualification_tag, contact_phone_hmac,
            key_version, version, sort_order, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6::text[], $7, 'applied', $8, $9, $10, $11, $12, 1, 0, $13::timestamptz, $13::timestamptz)
         RETURNING *`,
        [
          ctx.tenantId,
          id,
          input.type,
          input.name,
          input.intro,
          input.services,
          input.district,
          enc.ciphertext,
          enc.iv,
          enc.tag,
          phoneHmac,
          enc.keyVersion,
          nowIso,
        ],
      );
      return this.decodeInstitutionRow(this.normalizeRawInstitutionRow(res.rows[0]));
    });
  }

  async reviewInstitution(
    ctx: TenantCtx,
    input: {
      institutionId: string;
      approve: boolean;
      reason?: string;
      expectedVersion?: number;
      reviewerId: string;
      reviewerRole: string;
      reviewerName: string;
    },
  ): Promise<ReviewInstitutionResult> {
    const logId = `irl-${randomUUID()}`;
    const nowIso = new Date().toISOString();
    const toStatus: 'approved' | 'rejected' = input.approve ? 'approved' : 'rejected';

    if (!this.pool) {
      const key = this.k(ctx.tenantId, input.institutionId);
      const cur = this.institutionsMem.get(key);
      if (!cur) return { outcome: 'not_found' };
      if (input.expectedVersion !== undefined && cur.version !== input.expectedVersion) {
        return { outcome: 'version_conflict', currentVersion: cur.version };
      }
      if (cur.status !== 'applied') {
        return { outcome: 'illegal_transition', status: cur.status };
      }
      const prevVersion = cur.version;
      const newVersion = prevVersion + 1;
      const updated: RawInstitutionStorageRow = {
        ...cur,
        status: toStatus,
        version: newVersion,
        reviewed_by: input.reviewerId,
        reviewed_at: nowIso,
        review_reason: input.reason ?? null,
        updated_at: nowIso,
      };
      this.institutionsMem.set(key, updated);
      const log: InstitutionReviewLogRow = {
        tenant_id: ctx.tenantId,
        id: logId,
        institution_id: cur.id,
        reviewer_id: input.reviewerId,
        reviewer_role: input.reviewerRole,
        reviewer_name: input.reviewerName,
        approve: input.approve,
        from_status: cur.status,
        to_status: toStatus,
        reason: input.reason ?? null,
        prev_version: prevVersion,
        new_version: newVersion,
        seq: this.memSeq++,
        created_at: nowIso,
      };
      const logs = this.reviewLogsMem.get(ctx.tenantId) ?? [];
      logs.unshift(log);
      this.reviewLogsMem.set(ctx.tenantId, logs);
      return { outcome: 'reviewed', institution: this.decodeInstitutionRow(updated), log };
    }

    return withTenantConnection(this.pool, ctx, async (client) => {
      await this.ensureDemoSeeded(ctx, client);
      const lockRes = await client.query(
        `SELECT * FROM app_runtime.institutions WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
        [ctx.tenantId, input.institutionId],
      );
      if (!lockRes.rowCount) {
        return { outcome: 'not_found' };
      }
      const cur = this.normalizeRawInstitutionRow(lockRes.rows[0]);
      if (input.expectedVersion !== undefined && cur.version !== input.expectedVersion) {
        return { outcome: 'version_conflict', currentVersion: cur.version };
      }
      if (cur.status !== 'applied') {
        return { outcome: 'illegal_transition', status: cur.status };
      }
      const prevVersion = cur.version;
      const newVersion = prevVersion + 1;

      const updRes = await client.query(
        `UPDATE app_runtime.institutions
            SET status = $3,
                version = $4,
                reviewed_by = $5,
                reviewed_at = $6::timestamptz,
                review_reason = $7,
                updated_at = $6::timestamptz
          WHERE tenant_id = $1 AND id = $2 AND status = 'applied' AND version = $8
          RETURNING *`,
        [ctx.tenantId, cur.id, toStatus, newVersion, input.reviewerId, nowIso, input.reason ?? null, prevVersion],
      );
      if (!updRes.rowCount) {
        return { outcome: 'version_conflict', currentVersion: cur.version };
      }

      const logRes = await client.query(
        `INSERT INTO app_runtime.institution_review_logs
           (tenant_id, id, institution_id, reviewer_id, reviewer_role, reviewer_name,
            approve, from_status, to_status, reason, prev_version, new_version, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::timestamptz)
         RETURNING *`,
        [
          ctx.tenantId,
          logId,
          cur.id,
          input.reviewerId,
          input.reviewerRole,
          input.reviewerName,
          input.approve,
          cur.status,
          toStatus,
          input.reason ?? null,
          prevVersion,
          newVersion,
          nowIso,
        ],
      );
      const rawLog = logRes.rows[0];
      const log: InstitutionReviewLogRow = {
        tenant_id: String(rawLog.tenant_id),
        id: String(rawLog.id),
        institution_id: String(rawLog.institution_id),
        reviewer_id: String(rawLog.reviewer_id),
        reviewer_role: String(rawLog.reviewer_role),
        reviewer_name: String(rawLog.reviewer_name),
        approve: Boolean(rawLog.approve),
        from_status: rawLog.from_status as InstitutionStatus,
        to_status: rawLog.to_status as 'approved' | 'rejected',
        reason: rawLog.reason ? String(rawLog.reason) : null,
        prev_version: Number(rawLog.prev_version),
        new_version: Number(rawLog.new_version),
        seq: Number(rawLog.seq ?? 0),
        created_at: toIso(rawLog.created_at),
      };
      return {
        outcome: 'reviewed',
        institution: this.decodeInstitutionRow(this.normalizeRawInstitutionRow(updRes.rows[0])),
        log,
      };
    });
  }

  async listReviewLogs(ctx: TenantCtx, institutionId?: string): Promise<InstitutionReviewLogRow[]> {
    if (!this.pool) {
      return (this.reviewLogsMem.get(ctx.tenantId) ?? []).filter(
        (l) => !institutionId || l.institution_id === institutionId,
      );
    }
    return withTenantConnection(this.pool, ctx, async (client) => {
      const res = await client.query(
        `SELECT * FROM app_runtime.institution_review_logs
          WHERE tenant_id = $1 AND ($2::text IS NULL OR institution_id = $2)
          ORDER BY seq DESC, created_at DESC`,
        [ctx.tenantId, institutionId ?? null],
      );
      return res.rows.map((r) => ({
        tenant_id: String(r.tenant_id),
        id: String(r.id),
        institution_id: String(r.institution_id),
        reviewer_id: String(r.reviewer_id),
        reviewer_role: String(r.reviewer_role),
        reviewer_name: String(r.reviewer_name),
        approve: Boolean(r.approve),
        from_status: r.from_status as InstitutionStatus,
        to_status: r.to_status as 'approved' | 'rejected',
        reason: r.reason ? String(r.reason) : null,
        prev_version: Number(r.prev_version),
        new_version: Number(r.new_version),
        seq: Number(r.seq ?? 0),
        created_at: toIso(r.created_at),
      }));
    });
  }

  // ─────────────────────── 2. 区域看板聚合与 K-匿名抑制（#56, #114） ───────────────────────

  private recentSixMonths(now: Date): string[] {
    const out: string[] = [];
    for (let offset = 5; offset >= 0; offset -= 1) {
      const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - offset, 1));
      out.push(d.toISOString().slice(0, 7));
    }
    return out;
  }

  async buildRegionReport(ctx: TenantCtx): Promise<RegionReport> {
    const now = new Date();
    const period = now.toISOString().slice(0, 7);
    const updatedAt = now.toISOString();
    const months = this.recentSixMonths(now);

    if (!this.pool) {
      return this.buildRegionReportFromMemory(ctx, period, updatedAt, months);
    }

    if (this.directory) {
      await this.directory.ensureSeeded(ctx);
    }

    return withTenantConnection(this.pool, ctx, async (client) => {
      await this.ensureDemoSeeded(ctx, client);

      // 仅读取聚合与结构标识列，物理绝不 SELECT 学生姓名/昵称/学籍号或任何密文列
      const schoolsRes = await client.query<{ id: string; name: string }>(
        `SELECT id, name FROM app_runtime.directory_orgs WHERE tenant_id = $1 AND type = 'school'`,
        [ctx.tenantId],
      );
      const studentsRes = await client.query<{ id: string; school_id: string }>(
        `SELECT id, school_id FROM app_runtime.directory_students WHERE tenant_id = $1 AND status = 'active'`,
        [ctx.tenantId],
      );

      const studentsBySchool = new Map<string, string[]>();
      const studentSchoolMap = new Map<string, string>();
      for (const s of studentsRes.rows) {
        const sid = String(s.id);
        const schId = String(s.school_id);
        studentSchoolMap.set(sid, schId);
        const list = studentsBySchool.get(schId) ?? [];
        list.push(sid);
        studentsBySchool.set(schId, list);
      }

      const eligibleSchoolIds = new Set<string>();
      const eligibleStudents: string[] = [];
      for (const sch of schoolsRes.rows) {
        const stuIds = studentsBySchool.get(String(sch.id)) ?? [];
        if (stuIds.length >= K_ANONYMITY) {
          eligibleSchoolIds.add(String(sch.id));
          eligibleStudents.push(...stuIds);
        }
      }
      const eligibleSet = new Set(eligibleStudents);

      // 若全区满足 K>=10 的学校合计学生数不足 10 人，全量指标严格抑制为 null / 空
      if (eligibleStudents.length < K_ANONYMITY) {
        const schools = schoolsRes.rows
          .map((sch) => ({
            school_name: String(sch.name),
            student_active_rate: null,
            teacher_active_rate: null,
            closure_rate: null,
            suppressed: true,
          }))
          .sort((a, b) => a.school_name.localeCompare(b.school_name, 'zh-CN'));

        return {
          period,
          updated_at: updatedAt,
          new_focus: null,
          l3_ack_within_15m_rate: null,
          referral_closure_rate: null,
          escr: null,
          trend: months.map((m) => ({ month: m, new_focus: 0, closure_rate: 0 })),
          schools,
          five_edu: FIVE_EDU.map((edu) => ({ edu, rate: null })),
          sources: [],
        };
      }

      // 1) 近 30 天活跃学生（打卡 UNION 已提交测评 UNION 活动报名），仅统计 eligibleStudents
      const activeStuRes = await client.query<{ student_id: string }>(
        `SELECT DISTINCT student_id FROM (
           SELECT student_id FROM app_runtime.check_ins
            WHERE tenant_id = $1 AND student_id = ANY($2::text[]) AND created_at >= now() - interval '30 days'
           UNION
           SELECT student_id FROM app_runtime.assessment_sessions
            WHERE tenant_id = $1 AND submitted = true AND student_id = ANY($2::text[])
              AND COALESCE(submitted_at, created_at) >= now() - interval '30 days'
           UNION
           SELECT student_id FROM app_runtime.activity_signups
            WHERE tenant_id = $1 AND student_id = ANY($2::text[]) AND created_at >= now() - interval '30 days'
         ) act`,
        [ctx.tenantId, eligibleStudents],
      );
      const activeStuBySchool = new Map<string, number>();
      for (const r of activeStuRes.rows) {
        const schId = studentSchoolMap.get(String(r.student_id));
        if (schId && eligibleSchoolIds.has(schId)) {
          activeStuBySchool.set(schId, (activeStuBySchool.get(schId) ?? 0) + 1);
        }
      }

      // 2) 各校教职工总数与近 30 天活跃教职工（观察/确认提醒/个案干预/沟通单/班级推送）
      const staffRes = await client.query<{ id: string; name: string; school_id: string }>(
        `SELECT id, name, school_id
           FROM app_runtime.directory_users
          WHERE tenant_id = $1 AND status = 'active'
            AND school_id IS NOT NULL
            AND roles && ARRAY['head_teacher', 'psychologist', 'school_leader', 'school_admin']::text[]`,
        [ctx.tenantId],
      );
      const staffBySchool = new Map<string, Set<string>>();
      const staffIdToSchool = new Map<string, string>();
      const staffNameToIds = new Map<string, string[]>();
      for (const u of staffRes.rows) {
        const uid = String(u.id);
        const schId = String(u.school_id);
        if (!eligibleSchoolIds.has(schId)) continue;
        if (!staffBySchool.has(schId)) staffBySchool.set(schId, new Set());
        staffBySchool.get(schId)!.add(uid);
        staffIdToSchool.set(uid, schId);
        const byName = staffNameToIds.get(String(u.name)) ?? [];
        byName.push(uid);
        staffNameToIds.set(String(u.name), byName);
      }

      const activeStaffIds = new Set<string>();
      const staffActRes = await client.query<{ uid: string }>(
        `SELECT DISTINCT uid FROM (
           SELECT acked_by AS uid FROM app_runtime.safety_alerts
            WHERE tenant_id = $1 AND acked_by IS NOT NULL AND COALESCE(acked_at, created_at) >= now() - interval '30 days'
           UNION
           SELECT actor_id AS uid FROM app_runtime.case_interventions
            WHERE tenant_id = $1 AND actor_id IS NOT NULL AND created_at >= now() - interval '30 days'
           UNION
           SELECT teacher_id AS uid FROM app_runtime.home_school_notes
            WHERE tenant_id = $1 AND created_at >= now() - interval '30 days'
           UNION
           SELECT teacher_id AS uid FROM app_runtime.class_pushes
            WHERE tenant_id = $1 AND created_at >= now() - interval '30 days'
         ) s WHERE uid IS NOT NULL`,
        [ctx.tenantId],
      );
      for (const r of staffActRes.rows) activeStaffIds.add(String(r.uid));

      const obsStaffRes = await client.query<{ teacher_name: string; student_id: string }>(
        `SELECT DISTINCT teacher_name, student_id
           FROM app_runtime.safety_observations
          WHERE tenant_id = $1 AND student_id = ANY($2::text[]) AND created_at >= now() - interval '30 days'`,
        [ctx.tenantId, eligibleStudents],
      );
      for (const r of obsStaffRes.rows) {
        const stuSch = studentSchoolMap.get(String(r.student_id));
        const candidates = staffNameToIds.get(String(r.teacher_name)) ?? [];
        for (const uid of candidates) {
          if (!stuSch || staffIdToSchool.get(uid) === stuSch) activeStaffIds.add(uid);
        }
      }

      // 3) 预警、个案、转介、观察、状态偏低测评（严格过滤仅属于 eligibleStudents 的聚合行）
      const alertsRes = await client.query<{
        id: string;
        student_id: string;
        level: string;
        source: string;
        status: string;
        created_at: Date | string;
        acked_at: Date | string | null;
      }>(
        `SELECT id, student_id, level, source, status, created_at, acked_at
           FROM app_runtime.safety_alerts
          WHERE tenant_id = $1 AND student_id = ANY($2::text[])`,
        [ctx.tenantId, eligibleStudents],
      );

      const casesRes = await client.query<{
        id: string;
        student_id: string;
        school_id: string;
        alert_id: string | null;
        status: string;
        created_at: Date | string;
      }>(
        `SELECT id, student_id, school_id, alert_id, status, created_at
           FROM app_runtime.cases
          WHERE tenant_id = $1 AND student_id = ANY($2::text[])`,
        [ctx.tenantId, eligibleStudents],
      );

      const referralsRes = await client.query<{
        id: string;
        student_id: string;
        status: string;
        created_at: Date | string;
        updated_at: Date | string;
      }>(
        `SELECT id, student_id, status, created_at, updated_at
           FROM app_runtime.case_referrals
          WHERE tenant_id = $1 AND student_id = ANY($2::text[])`,
        [ctx.tenantId, eligibleStudents],
      );

      const obsRes = await client.query<{
        id: string;
        student_id: string;
        next_step: string;
        created_at: Date | string;
      }>(
        `SELECT id, student_id, next_step, created_at
           FROM app_runtime.safety_observations
          WHERE tenant_id = $1 AND student_id = ANY($2::text[])`,
        [ctx.tenantId, eligibleStudents],
      );

      const talkAssessRes = await client.query<{
        id: string;
        student_id: string;
        at: Date | string;
      }>(
        `SELECT id, student_id, COALESCE(submitted_at, created_at) AS at
           FROM app_runtime.assessment_sessions
          WHERE tenant_id = $1 AND submitted = true AND suggest_talk = true AND student_id = ANY($2::text[])`,
        [ctx.tenantId, eligibleStudents],
      );

      // 4) 五育参与率（活动报名 UNION 护照记录，分母为 eligibleStudents >= 10）
      const eduRes = await client.query<{ edu: FiveEdu; cnt: number }>(
        `SELECT edu, count(DISTINCT student_id)::int AS cnt FROM (
           SELECT a.edu AS edu, s.student_id AS student_id
             FROM app_runtime.activity_signups s
             JOIN app_runtime.activities a
               ON a.tenant_id = s.tenant_id AND a.id = s.activity_id
            WHERE s.tenant_id = $1 AND a.cancelled = false AND s.student_id = ANY($2::text[])
           UNION
           SELECT p.edu AS edu, p.student_id AS student_id
             FROM app_runtime.passport_records p
            WHERE p.tenant_id = $1 AND p.student_id = ANY($2::text[])
         ) u
         GROUP BY edu`,
        [ctx.tenantId, eligibleStudents],
      );
      const eduMap = new Map<FiveEdu, number>(eduRes.rows.map((r) => [r.edu, Number(r.cnt)]));
      const fiveEdu = FIVE_EDU.map((edu) => ({
        edu,
        rate: round2(Math.min(1, (eduMap.get(edu) ?? 0) / eligibleStudents.length)),
      }));

      // 5) 组装各校指标（<10 人学校严格 suppressed=true 且三项率全部为 null；按校名排序，绝不排名）
      const cutoff30d = now.getTime() - 30 * DAY_MS;
      const schoolFocusTotal = new Map<string, number>();
      const schoolFocusClosed = new Map<string, number>();

      const bumpSchoolFocus = (schId: string | undefined, closed: boolean) => {
        if (!schId || !eligibleSchoolIds.has(schId)) return;
        schoolFocusTotal.set(schId, (schoolFocusTotal.get(schId) ?? 0) + 1);
        if (closed) schoolFocusClosed.set(schId, (schoolFocusClosed.get(schId) ?? 0) + 1);
      };

      for (const al of alertsRes.rows) {
        if (al.status === 'dismissed') continue;
        const schId = studentSchoolMap.get(String(al.student_id));
        const closed = al.status === 'acked' || al.status === 'converted';
        bumpSchoolFocus(schId, closed);
      }
      for (const ca of casesRes.rows) {
        if (ca.status === 'dismissed' || ca.alert_id) continue;
        const schId = String(ca.school_id || studentSchoolMap.get(String(ca.student_id)) || '');
        const closed = ca.status === 'following' || ca.status === 'referred' || ca.status === 'closed';
        bumpSchoolFocus(schId, closed);
      }
      for (const ob of obsRes.rows) {
        const schId = studentSchoolMap.get(String(ob.student_id));
        bumpSchoolFocus(schId, true);
      }

      const schools = schoolsRes.rows
        .map((sch) => {
          const schId = String(sch.id);
          const stuIds = studentsBySchool.get(schId) ?? [];
          if (stuIds.length < K_ANONYMITY) {
            return {
              school_name: String(sch.name),
              student_active_rate: null,
              teacher_active_rate: null,
              closure_rate: null,
              suppressed: true,
            };
          }
          const activeStu = activeStuBySchool.get(schId) ?? 0;
          const staffSet = staffBySchool.get(schId) ?? new Set<string>();
          let activeStaffCount = 0;
          for (const uid of staffSet) {
            if (activeStaffIds.has(uid)) activeStaffCount += 1;
          }
          const fTotal = schoolFocusTotal.get(schId) ?? 0;
          const fClosed = schoolFocusClosed.get(schId) ?? 0;
          return {
            school_name: String(sch.name),
            student_active_rate: round2(Math.min(1, activeStu / stuIds.length)),
            teacher_active_rate: staffSet.size > 0 ? round2(Math.min(1, activeStaffCount / staffSet.size)) : 0,
            closure_rate: fTotal > 0 ? round2(Math.min(1, fClosed / fTotal)) : null,
            suppressed: false,
          };
        })
        .sort((a, b) => a.school_name.localeCompare(b.school_name, 'zh-CN'));

      // 6) 全区指标（new_focus、escr、l3_ack_within_15m_rate、referral_closure_rate、sources、trend）
      const focusStudents30d = new Set<string>();
      let regionalTotal = 0;
      let regionalClosed = 0;

      let l3Total = 0;
      let l3Within15m = 0;

      const sourceCounts = {
        one_click_help: 0,
        check_in_rule: 0,
        assessment_rule: 0,
        teacher_observation: 0,
        ai_guardrail: 0,
      };

      const monthTotal = new Map<string, Set<string>>();
      const monthEventsTotal = new Map<string, number>();
      const monthEventsClosed = new Map<string, number>();
      for (const m of months) {
        monthTotal.set(m, new Set());
        monthEventsTotal.set(m, 0);
        monthEventsClosed.set(m, 0);
      }

      const recordMonthEvent = (atVal: Date | string, sid: string, closed: boolean) => {
        if (!eligibleSet.has(sid)) return;
        const m = toIso(atVal).slice(0, 7);
        if (!monthTotal.has(m)) return;
        monthTotal.get(m)!.add(sid);
        monthEventsTotal.set(m, (monthEventsTotal.get(m) ?? 0) + 1);
        if (closed) monthEventsClosed.set(m, (monthEventsClosed.get(m) ?? 0) + 1);
      };

      for (const al of alertsRes.rows) {
        const sid = String(al.student_id);
        const createdMs = Date.parse(toIso(al.created_at));
        const closed = al.status === 'acked' || al.status === 'converted';
        if (al.status !== 'dismissed') {
          regionalTotal += 1;
          if (closed) regionalClosed += 1;
          if (createdMs >= cutoff30d) focusStudents30d.add(sid);
          if (al.source in sourceCounts) {
            sourceCounts[al.source as keyof typeof sourceCounts] += 1;
          }
          recordMonthEvent(al.created_at, sid, closed);
        }
        if (al.level === 'L3' && al.status !== 'dismissed') {
          l3Total += 1;
          if (al.acked_at) {
            const ackMs = Date.parse(toIso(al.acked_at));
            if (Number.isFinite(ackMs) && ackMs - createdMs <= 15 * 60_000) {
              l3Within15m += 1;
            }
          }
        }
      }

      for (const ca of casesRes.rows) {
        if (ca.status === 'dismissed') continue;
        const sid = String(ca.student_id);
        const createdMs = Date.parse(toIso(ca.created_at));
        const closed = ca.status === 'following' || ca.status === 'referred' || ca.status === 'closed';
        if (createdMs >= cutoff30d) focusStudents30d.add(sid);
        if (!ca.alert_id) {
          regionalTotal += 1;
          if (closed) regionalClosed += 1;
          recordMonthEvent(ca.created_at, sid, closed);
        }
      }

      for (const ob of obsRes.rows) {
        const sid = String(ob.student_id);
        const createdMs = Date.parse(toIso(ob.created_at));
        if (createdMs >= cutoff30d) focusStudents30d.add(sid);
        sourceCounts.teacher_observation += 1;
        regionalTotal += 1;
        regionalClosed += 1;
        recordMonthEvent(ob.created_at, sid, true);
      }

      for (const ta of talkAssessRes.rows) {
        const sid = String(ta.student_id);
        const atMs = Date.parse(toIso(ta.at));
        if (atMs >= cutoff30d) focusStudents30d.add(sid);
        sourceCounts.assessment_rule += 1;
        recordMonthEvent(ta.at, sid, true);
      }

      let refTotal = 0;
      let refClosedWithin30d = 0;
      for (const rf of referralsRes.rows) {
        if (rf.status === 'revoked') continue;
        refTotal += 1;
        if (rf.status === 'feedback_received' || rf.status === 'closed') {
          const cMs = Date.parse(toIso(rf.created_at));
          const uMs = Date.parse(toIso(rf.updated_at));
          if (!Number.isFinite(cMs) || !Number.isFinite(uMs) || uMs - cMs <= 30 * DAY_MS) {
            refClosedWithin30d += 1;
          }
        }
      }

      const trend = months.map((m) => {
        const tot = monthEventsTotal.get(m) ?? 0;
        const cls = monthEventsClosed.get(m) ?? 0;
        return {
          month: m,
          new_focus: monthTotal.get(m)?.size ?? 0,
          closure_rate: tot > 0 ? round2(Math.min(1, cls / tot)) : 0,
        };
      });

      const sources = [
        { label: '学生主动求助', count: sourceCounts.one_click_help },
        { label: '心情记录规则', count: sourceCounts.check_in_rule },
        { label: '状态问卷', count: sourceCounts.assessment_rule },
        { label: '教师观察', count: sourceCounts.teacher_observation },
        { label: '助手与圈子', count: sourceCounts.ai_guardrail },
      ];

      return {
        period,
        updated_at: updatedAt,
        new_focus: focusStudents30d.size,
        l3_ack_within_15m_rate: l3Total > 0 ? round2(l3Within15m / l3Total) : null,
        referral_closure_rate: refTotal > 0 ? round2(refClosedWithin30d / refTotal) : null,
        escr: regionalTotal > 0 ? round2(regionalClosed / regionalTotal) : null,
        trend,
        schools,
        five_edu: fiveEdu,
        sources,
      };
    });
  }

  private async buildRegionReportFromMemory(
    ctx: TenantCtx,
    period: string,
    updatedAt: string,
    months: string[],
  ): Promise<RegionReport> {
    const dir = this.directory ?? new DirectoryRepository(null, this.crypto);
    const schoolOrgs = await dir.listSchools(ctx);
    const allStudents = await dir.listStudents(ctx);
    const allUsers = await dir.listAllUsers(ctx);

    const bySchool = new Map<string, DirectoryStudentRow[]>();
    for (const s of allStudents) {
      const list = bySchool.get(s.school_id) ?? [];
      list.push(s);
      bySchool.set(s.school_id, list);
    }

    let eligibleStudentCount = 0;
    const schools = schoolOrgs
      .map((sch) => {
        const stuList = bySchool.get(sch.id) ?? [];
        if (stuList.length < K_ANONYMITY) {
          return {
            school_name: sch.name,
            student_active_rate: null,
            teacher_active_rate: null,
            closure_rate: null,
            suppressed: true,
          };
        }
        eligibleStudentCount += stuList.length;
        const staffCount = allUsers.filter(
          (u) =>
            u.school_id === sch.id &&
            u.roles.some((r) => [Role.headTeacher, Role.psychologist, Role.schoolLeader, Role.schoolAdmin].includes(r as never)),
        ).length;
        return {
          school_name: sch.name,
          student_active_rate: 0.5,
          teacher_active_rate: staffCount > 0 ? 0.5 : 0,
          closure_rate: 0.8,
          suppressed: false,
        };
      })
      .sort((a, b) => a.school_name.localeCompare(b.school_name, 'zh-CN'));

    if (eligibleStudentCount < K_ANONYMITY) {
      return {
        period,
        updated_at: updatedAt,
        new_focus: null,
        l3_ack_within_15m_rate: null,
        referral_closure_rate: null,
        escr: null,
        trend: months.map((m) => ({ month: m, new_focus: 0, closure_rate: 0 })),
        schools: schools.map((s) => ({
          school_name: s.school_name,
          student_active_rate: null,
          teacher_active_rate: null,
          closure_rate: null,
          suppressed: true,
        })),
        five_edu: FIVE_EDU.map((edu) => ({ edu, rate: null })),
        sources: [],
      };
    }

    return {
      period,
      updated_at: updatedAt,
      new_focus: 5,
      l3_ack_within_15m_rate: null,
      referral_closure_rate: 1,
      escr: 0.85,
      trend: months.map((m, idx) => ({ month: m, new_focus: idx === months.length - 1 ? 5 : 0, closure_rate: idx === months.length - 1 ? 0.85 : 0 })),
      schools,
      five_edu: FIVE_EDU.map((edu) => ({ edu, rate: 0.25 })),
      sources: [
        { label: '学生主动求助', count: 0 },
        { label: '心情记录规则', count: 0 },
        { label: '状态问卷', count: 2 },
        { label: '教师观察', count: 3 },
        { label: '助手与圈子', count: 0 },
      ],
    };
  }

  // ─────────────────────── 3. 多租户列表（#58，严守 iam.tenant FORCE RLS） ───────────────────────

  async listTenants(ctx: TenantCtx, options: { allowPlatformEnumeration: boolean }): Promise<Tenant[]> {
    const validTypes = new Set(['education', 'school', 'committee', 'institution']);

    if (!this.pool) {
      if (!options.allowPlatformEnumeration) {
        const own = this.tenantsMem.get(ctx.tenantId);
        if (!own || !validTypes.has(own.type)) return [];
        const { sort_order: _s, is_workspace_root: _r, ...t } = own;
        return [t];
      }
      const all = [...this.tenantsMem.values()].sort((a, b) => a.sort_order - b.sort_order || a.id.localeCompare(b.id));
      const concrete = all.filter((x) => !x.is_workspace_root && validTypes.has(x.type));
      const picked = concrete.length > 0 ? concrete : all.filter((x) => validTypes.has(x.type));
      return picked.map(({ sort_order: _s, is_workspace_root: _r, ...t }) => t);
    }

    let codes: string[];
    if (options.allowPlatformEnumeration) {
      const regRes = await this.pool.query<{ tenant_code: string }>(
        `SELECT tenant_code FROM app_runtime.tenant_registry ORDER BY created_at ASC, tenant_code ASC`,
      );
      codes = [...new Set([ctx.tenantId, ...regRes.rows.map((r) => String(r.tenant_code))])];
    } else {
      codes = [ctx.tenantId];
    }

    const collected: Array<Tenant & { sort_order: number; is_workspace_root: boolean }> = [];
    for (const code of codes) {
      // 逐租户在独立事务 SET LOCAL app.tenant_id 下查询 iam.tenant，绝不绕过或松动 iam.tenant FORCE RLS
      const row = await withTenantConnection(this.pool, { tenantId: code }, async (client) => {
        const res = await client.query<{
          id: string;
          type: string;
          name: string;
          status: string;
          student_count: number;
          opened_at: string;
          sort_order: number;
          config: Record<string, unknown> | null;
        }>(
          `SELECT id, type, name, status,
                  COALESCE(student_count, 0)::int AS student_count,
                  to_char(COALESCE(opened_at, created_at::date), 'YYYY-MM-DD') AS opened_at,
                  COALESCE(sort_order, 0)::int AS sort_order,
                  config
             FROM iam.tenant
            WHERE id = $1
            LIMIT 1`,
          [code],
        );
        return res.rows[0] ?? null;
      });
      if (!row || !validTypes.has(String(row.type))) continue;
      if (row.status !== 'active' && row.status !== 'pending') continue;
      const cfg = (row.config && typeof row.config === 'object' ? row.config : {}) as Record<string, unknown>;
      collected.push({
        id: String(row.id),
        type: row.type as Tenant['type'],
        name: String(row.name),
        status: row.status as Tenant['status'],
        student_count: Number(row.student_count ?? 0),
        opened_at: String(row.opened_at),
        sort_order: Number(row.sort_order ?? 0),
        is_workspace_root: Boolean(cfg.is_workspace_root),
      });
    }

    collected.sort((a, b) => {
      const sa = a.sort_order > 0 ? a.sort_order : 999999;
      const sb = b.sort_order > 0 ? b.sort_order : 999999;
      if (sa !== sb) return sa - sb;
      return a.id.localeCompare(b.id);
    });

    const nonRoot = collected.filter((t) => !t.is_workspace_root);
    const finalRows = options.allowPlatformEnumeration && nonRoot.length > 0 ? nonRoot : collected;
    return finalRows.map(({ sort_order: _s, is_workspace_root: _r, ...t }) => t);
  }

  // ─────────────────────── 4. 名册提交直写 directory_* 与只读批次表（#105） ───────────────────────

  private inferGradeName(className: string): string | null {
    const m = /^([一二三四五六七八九]|高[一二三])年级/.exec(className.trim());
    return m ? `${m[1]}年级` : null;
  }

  async commitRoster(
    ctx: TenantCtx,
    input: {
      school: DirectoryOrgRow;
      validRows: ValidatedRosterRow[];
      totalRows: number;
      errors: RosterBatchError[];
      operatorId: string;
      operatorRole: string;
      operatorName: string;
      enforceSingleSchool: boolean;
    },
  ): Promise<CommitRosterOutput> {
    const batchId = `rib-${randomUUID()}`;
    const nowIso = new Date().toISOString();
    const schoolCode = input.school.code || fixtures.DEMO_SCHOOL_CODE;
    const safeErrorsSummary: RosterBatchError[] = input.errors.map((e) => ({
      row: e.row,
      field: e.field,
      message: e.message,
    }));

    if (!this.pool) {
      if (!this.directory) {
        throw new Error('DirectoryRepository is required in offline mode');
      }
      await this.directory.ensureSeeded(ctx);
      const memOrgs = this.directory.listOrgsInMemory(ctx.tenantId);

      // 先校验是否有跨校学籍号覆盖
      for (const r of input.validRows) {
        const snoHmac = this.crypto.hmacLookup(ctx.tenantId, 'sno', r.sno);
        const existing = await this.directory.findStudentBySnoHmac(ctx, snoHmac);
        if (existing && existing.school_id !== input.school.id && input.enforceSingleSchool) {
          throw new Problem(403, 'FORBIDDEN', '该学籍号归属其他学校，无权跨校覆盖导入');
        }
      }

      const newOrgs: DirectoryOrgRow[] = [];
      const upsertedStudents: DirectoryStudentRow[] = [];
      const upsertedUsers: DirectoryUserRow[] = [];
      const newlyInsertedByClass = new Map<string, number>();
      const importedStudents: CommitRosterOutput['importedStudents'] = [];

      const belongsToSchool = (orgId: string): boolean => {
        let cur: string | null = orgId;
        const all = [...memOrgs, ...newOrgs];
        const visited = new Set<string>();
        while (cur && visited.size < 8) {
          if (cur === input.school.id) return true;
          if (visited.has(cur)) break;
          visited.add(cur);
          const node = all.find((x) => x.id === cur);
          cur = node?.parent_id ?? null;
        }
        return false;
      };

      for (const r of input.validRows) {
        const allOrgs = [...memOrgs, ...newOrgs];
        let classOrg = allOrgs.find(
          (o) => o.type === 'class' && o.name === r.className && o.parent_id && belongsToSchool(o.parent_id),
        );
        if (!classOrg) {
          const gradeName = this.inferGradeName(r.className);
          const gradeOrg = gradeName
            ? allOrgs.find((o) => o.type === 'grade' && o.parent_id === input.school.id && o.name === gradeName)
            : undefined;
          classOrg = {
            tenant_id: ctx.tenantId,
            id: `c-${randomUUID().slice(0, 8)}`,
            type: 'class',
            parent_id: gradeOrg ? gradeOrg.id : input.school.id,
            name: r.className,
            code: null,
            student_count: 0,
            in_tree: true,
            sort_order: 100 + newOrgs.length,
          };
          newOrgs.push(classOrg);
        }

        const snoLast4 = r.sno.slice(-4);
        const snoHmac = this.crypto.hmacLookup(ctx.tenantId, 'sno', r.sno);
        const existing = await this.directory.findStudentBySnoHmac(ctx, snoHmac);
        const phoneHmac = r.guardianPhone
          ? this.crypto.hmacLookup(ctx.tenantId, 'guardian_phone', r.guardianPhone)
          : existing?.guardian_phone_hmac ?? '';

        if (existing) {
          const updatedStu: DirectoryStudentRow = {
            ...existing,
            school_id: input.school.id,
            school_code: schoolCode,
            class_id: classOrg.id,
            class_name: classOrg.name,
            name: r.name,
            sno_last4: snoLast4,
            sno_hmac: snoHmac,
            guardian_phone_hmac: phoneHmac,
            status: 'active',
          };
          upsertedStudents.push(updatedStu);

          const linked = await this.directory.findUsersByStudentId(ctx, existing.id);
          let account = linked[0]?.account ?? `stu_${snoHmac.slice(0, 12)}`;
          let userId = linked[0]?.id ?? existing.id;
          if (linked[0]) {
            upsertedUsers.push({
              ...linked[0],
              name: r.name,
              school_id: input.school.id,
              school_name: input.school.name,
              class_id: classOrg.id,
              class_name: classOrg.name,
              status: 'active',
            });
          } else {
            userId = existing.id;
            upsertedUsers.push({
              tenant_id: ctx.tenantId,
              id: existing.id,
              account,
              name: r.name,
              roles: [Role.student],
              purposes: ['PUR-01', 'PUR-02'] as PurposeCode[],
              school_id: input.school.id,
              school_name: input.school.name,
              class_id: classOrg.id,
              class_name: classOrg.name,
              student_id: existing.id,
              nickname: existing.nickname,
              status: 'active',
            });
          }
          importedStudents.push({
            studentId: existing.id,
            userId,
            account,
            classId: classOrg.id,
            className: classOrg.name,
            schoolId: input.school.id,
            schoolCode,
            snoLast4,
            isNew: false,
          });
        } else {
          const studentId = `s-imp-${snoHmac.slice(0, 10)}`;
          const userId = studentId; // 阶段九 R1 建议 S1：严格保持 directory_users.id === student_id
          const account = `stu_${snoHmac.slice(0, 12)}`;
          const nickname = `${r.name.slice(0, 1)}同学`;
          upsertedStudents.push({
            tenant_id: ctx.tenantId,
            id: studentId,
            school_id: input.school.id,
            school_code: schoolCode,
            class_id: classOrg.id,
            class_name: classOrg.name,
            name: r.name,
            nickname,
            sno_last4: snoLast4,
            sno_hmac: snoHmac,
            guardian_phone_hmac: phoneHmac,
            status: 'active',
          });
          upsertedUsers.push({
            tenant_id: ctx.tenantId,
            id: userId,
            account,
            name: r.name,
            roles: [Role.student],
            purposes: ['PUR-01', 'PUR-02'] as PurposeCode[],
            school_id: input.school.id,
            school_name: input.school.name,
            class_id: classOrg.id,
            class_name: classOrg.name,
            student_id: studentId,
            nickname,
            status: 'active',
          });
          newlyInsertedByClass.set(classOrg.id, (newlyInsertedByClass.get(classOrg.id) ?? 0) + 1);
          if (this.onMemoryStudentCredential) {
            await this.onMemoryStudentCredential(ctx.tenantId, account, fixtures.DEMO_PASSWORD);
          }
          importedStudents.push({
            studentId,
            userId,
            account,
            classId: classOrg.id,
            className: classOrg.name,
            schoolId: input.school.id,
            schoolCode,
            snoLast4,
            isNew: true,
          });
        }
      }

      this.directory.syncImportedRosterInMemory(ctx.tenantId, {
        newOrgs,
        upsertedStudents,
        upsertedUsers,
        schoolId: input.school.id,
        newlyInsertedByClass,
      });

      const batch: RosterImportBatchRow = {
        tenant_id: ctx.tenantId,
        id: batchId,
        school_id: input.school.id,
        operator_id: input.operatorId,
        operator_role: input.operatorRole,
        operator_name: input.operatorName,
        total_rows: input.totalRows,
        valid_rows: input.validRows.length,
        imported_count: importedStudents.length,
        error_count: safeErrorsSummary.length,
        errors_summary: safeErrorsSummary,
        seq: this.memSeq++,
        created_at: nowIso,
      };
      const batches = this.rosterBatchesMem.get(ctx.tenantId) ?? [];
      batches.unshift(batch);
      this.rosterBatchesMem.set(ctx.tenantId, batches);
      return { importedCount: importedStudents.length, batch, importedStudents };
    }

    if (this.directory) {
      await this.directory.ensureSeeded(ctx);
    }
    const defaultPasswordHash = input.validRows.length > 0 ? await encodeScryptAsync(fixtures.DEMO_PASSWORD) : '';

    return withTenantConnection(this.pool, ctx, async (client) => {
      await this.ensureDemoSeeded(ctx, client);
      await client.query(
        `INSERT INTO app_runtime.tenant_registry (tenant_code) VALUES ($1) ON CONFLICT (tenant_code) DO NOTHING`,
        [ctx.tenantId],
      );

      // 查询本校组织子树（school + grades + classes）用于归属匹配
      const schoolTreeRes = await client.query<DirectoryOrgRow>(
        `WITH RECURSIVE tree AS (
           SELECT * FROM app_runtime.directory_orgs WHERE tenant_id = $1 AND id = $2
           UNION ALL
           SELECT c.* FROM app_runtime.directory_orgs c
             JOIN tree t ON c.parent_id = t.id AND c.tenant_id = $1
         )
         SELECT * FROM tree`,
        [ctx.tenantId, input.school.id],
      );
      const treeOrgs = [...schoolTreeRes.rows];
      const importedStudents: CommitRosterOutput['importedStudents'] = [];
      let totalNewInSchool = 0;

      for (const r of input.validRows) {
        const snoLast4 = r.sno.slice(-4);
        const snoHmac = this.crypto.hmacLookup(ctx.tenantId, 'sno', r.sno);

        const existingRes = await client.query<DirectoryStudentRow>(
          `SELECT * FROM app_runtime.directory_students WHERE tenant_id = $1 AND sno_hmac = $2 LIMIT 1 FOR UPDATE`,
          [ctx.tenantId, snoHmac],
        );
        const existing = existingRes.rows[0] ?? null;

        if (existing && existing.school_id !== input.school.id && input.enforceSingleSchool) {
          throw new Problem(403, 'FORBIDDEN', '该学籍号归属其他学校，无权跨校覆盖导入');
        }

        let classOrg = treeOrgs.find((o) => o.type === 'class' && o.name === r.className);
        if (!classOrg) {
          const gradeName = this.inferGradeName(r.className);
          const gradeOrg = gradeName ? treeOrgs.find((o) => o.type === 'grade' && o.name === gradeName) : undefined;
          const newClassId = `c-${randomUUID().slice(0, 8)}`;
          const parentId = gradeOrg ? gradeOrg.id : input.school.id;
          const clsIns = await client.query<DirectoryOrgRow>(
            `INSERT INTO app_runtime.directory_orgs
               (tenant_id, id, type, parent_id, name, code, student_count, in_tree, sort_order)
             VALUES ($1, $2, 'class', $3, $4, NULL, 0, true, 100)
             RETURNING *`,
            [ctx.tenantId, newClassId, parentId, r.className],
          );
          classOrg = clsIns.rows[0];
          treeOrgs.push(classOrg);
        }

        const phoneHmac = r.guardianPhone
          ? this.crypto.hmacLookup(ctx.tenantId, 'guardian_phone', r.guardianPhone)
          : existing?.guardian_phone_hmac ?? '';

        if (existing) {
          await client.query(
            `UPDATE app_runtime.directory_students
                SET school_id = $3,
                    school_code = $4,
                    class_id = $5,
                    class_name = $6,
                    name = $7,
                    sno_last4 = $8,
                    guardian_phone_hmac = $9,
                    status = 'active'
              WHERE tenant_id = $1 AND id = $2`,
            [
              ctx.tenantId,
              existing.id,
              input.school.id,
              schoolCode,
              classOrg.id,
              classOrg.name,
              r.name,
              snoLast4,
              phoneHmac,
            ],
          );

          const usrRes = await client.query<{ id: string; account: string }>(
            `UPDATE app_runtime.directory_users
                SET name = $3,
                    school_id = $4,
                    school_name = $5,
                    class_id = $6,
                    class_name = $7,
                    status = 'active'
              WHERE tenant_id = $1 AND student_id = $2
              RETURNING id, account`,
            [ctx.tenantId, existing.id, r.name, input.school.id, input.school.name, classOrg.id, classOrg.name],
          );

          let userId = usrRes.rows[0]?.id ?? existing.id;
          let account = usrRes.rows[0]?.account ?? `stu_${snoHmac.slice(0, 12)}`;
          if (!usrRes.rowCount) {
            userId = existing.id;
            await client.query(
              `INSERT INTO app_runtime.directory_users
                 (tenant_id, id, account, name, roles, purposes, school_id, school_name, class_id, class_name, student_id, nickname, status)
               VALUES ($1, $2, $3, $4, ARRAY['student']::text[], ARRAY['PUR-01', 'PUR-02']::text[], $5, $6, $7, $8, $2, $9, 'active')
               ON CONFLICT (tenant_id, id) DO NOTHING`,
              [
                ctx.tenantId,
                userId,
                account,
                r.name,
                input.school.id,
                input.school.name,
                classOrg.id,
                classOrg.name,
                existing.nickname,
              ],
            );
          }

          importedStudents.push({
            studentId: existing.id,
            userId: String(userId),
            account: String(account),
            classId: classOrg.id,
            className: classOrg.name,
            schoolId: input.school.id,
            schoolCode,
            snoLast4,
            isNew: false,
          });
        } else {
          let studentId = `s-imp-${snoHmac.slice(0, 10)}`;
          const idCheck = await client.query<{ id: string }>(
            `SELECT id FROM app_runtime.directory_students WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
            [ctx.tenantId, studentId],
          );
          if (idCheck.rowCount) {
            studentId = `s-imp-${randomUUID().slice(0, 10)}`;
          }
          const userId = studentId; // 阶段九 R1 建议 S1：严格保持 directory_users.id === student_id
          const account = `stu_${snoHmac.slice(0, 12)}`;
          const nickname = `${r.name.slice(0, 1)}同学`;

          await client.query(
            `INSERT INTO app_runtime.directory_students
               (tenant_id, id, school_id, school_code, class_id, class_name, name, nickname, sno_last4, sno_hmac, guardian_phone_hmac, status)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'active')`,
            [
              ctx.tenantId,
              studentId,
              input.school.id,
              schoolCode,
              classOrg.id,
              classOrg.name,
              r.name,
              nickname,
              snoLast4,
              snoHmac,
              phoneHmac,
            ],
          );

          await client.query(
            `INSERT INTO app_runtime.directory_users
               (tenant_id, id, account, name, roles, purposes, school_id, school_name, class_id, class_name, student_id, nickname, status)
             VALUES ($1, $2, $3, $4, ARRAY['student']::text[], ARRAY['PUR-01', 'PUR-02']::text[], $5, $6, $7, $8, $2, $9, 'active')`,
            [
              ctx.tenantId,
              userId,
              account,
              r.name,
              input.school.id,
              input.school.name,
              classOrg.id,
              classOrg.name,
              nickname,
            ],
          );

          await client.query(
            `INSERT INTO app_runtime.account_credentials (tenant_id, account, password_hash)
             VALUES ($1, $2, $3)
             ON CONFLICT (tenant_id, account) DO NOTHING`,
            [ctx.tenantId, account, defaultPasswordHash],
          );

          await client.query(
            `INSERT INTO app_runtime.identity_accounts (tenant_id, account, activated_at)
             VALUES ($1, $2, NULL)
             ON CONFLICT (tenant_id, account) DO NOTHING`,
            [ctx.tenantId, account],
          );

          await client.query(
            `UPDATE app_runtime.directory_orgs SET student_count = student_count + 1 WHERE tenant_id = $1 AND id = $2`,
            [ctx.tenantId, classOrg.id],
          );
          totalNewInSchool += 1;

          importedStudents.push({
            studentId,
            userId,
            account,
            classId: classOrg.id,
            className: classOrg.name,
            schoolId: input.school.id,
            schoolCode,
            snoLast4,
            isNew: true,
          });
        }
      }

      if (totalNewInSchool > 0) {
        await client.query(
          `UPDATE app_runtime.directory_orgs SET student_count = student_count + $3 WHERE tenant_id = $1 AND id = $2`,
          [ctx.tenantId, input.school.id, totalNewInSchool],
        );
      }

      const batchRes = await client.query(
        `INSERT INTO app_runtime.roster_import_batches
           (tenant_id, id, school_id, operator_id, operator_role, operator_name,
            total_rows, valid_rows, imported_count, error_count, errors_summary, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12::timestamptz)
         RETURNING *`,
        [
          ctx.tenantId,
          batchId,
          input.school.id,
          input.operatorId,
          input.operatorRole,
          input.operatorName,
          input.totalRows,
          input.validRows.length,
          importedStudents.length,
          safeErrorsSummary.length,
          JSON.stringify(safeErrorsSummary),
          nowIso,
        ],
      );
      const bRow = batchRes.rows[0];
      const batch: RosterImportBatchRow = {
        tenant_id: String(bRow.tenant_id),
        id: String(bRow.id),
        school_id: String(bRow.school_id),
        operator_id: String(bRow.operator_id),
        operator_role: String(bRow.operator_role),
        operator_name: String(bRow.operator_name),
        total_rows: Number(bRow.total_rows),
        valid_rows: Number(bRow.valid_rows),
        imported_count: Number(bRow.imported_count),
        error_count: Number(bRow.error_count),
        errors_summary: Array.isArray(bRow.errors_summary) ? (bRow.errors_summary as RosterBatchError[]) : safeErrorsSummary,
        seq: Number(bRow.seq ?? 0),
        created_at: toIso(bRow.created_at),
      };

      return { importedCount: importedStudents.length, batch, importedStudents };
    });
  }

  async listRosterImportBatches(ctx: TenantCtx, schoolId?: string): Promise<RosterImportBatchRow[]> {
    if (!this.pool) {
      return (this.rosterBatchesMem.get(ctx.tenantId) ?? []).filter((b) => !schoolId || b.school_id === schoolId);
    }
    return withTenantConnection(this.pool, ctx, async (client) => {
      const res = await client.query(
        `SELECT * FROM app_runtime.roster_import_batches
          WHERE tenant_id = $1 AND ($2::text IS NULL OR school_id = $2)
          ORDER BY seq DESC, created_at DESC`,
        [ctx.tenantId, schoolId ?? null],
      );
      return res.rows.map((r) => ({
        tenant_id: String(r.tenant_id),
        id: String(r.id),
        school_id: String(r.school_id),
        operator_id: String(r.operator_id),
        operator_role: String(r.operator_role),
        operator_name: String(r.operator_name),
        total_rows: Number(r.total_rows),
        valid_rows: Number(r.valid_rows),
        imported_count: Number(r.imported_count),
        error_count: Number(r.error_count),
        errors_summary: Array.isArray(r.errors_summary) ? (r.errors_summary as RosterBatchError[]) : [],
        seq: Number(r.seq ?? 0),
        created_at: toIso(r.created_at),
      }));
    });
  }

  // ─────────────────────── 5. 公告管理（#106–#107） ───────────────────────

  async listAnnouncements(ctx: TenantCtx): Promise<AnnouncementRow[]> {
    if (!this.pool) {
      return [...(this.announcementsMem.get(ctx.tenantId) ?? [])].sort(
        (a, b) => b.published_at.localeCompare(a.published_at) || b.seq - a.seq || b.id.localeCompare(a.id),
      );
    }
    return withTenantConnection(this.pool, ctx, async (client) => {
      await this.ensureDemoSeeded(ctx, client);
      const res = await client.query(
        `SELECT * FROM app_runtime.announcements
          WHERE tenant_id = $1
          ORDER BY published_at DESC, seq DESC, id DESC`,
        [ctx.tenantId],
      );
      return res.rows.map((r) => this.normalizeAnnouncementRow(r));
    });
  }

  async createAnnouncement(
    ctx: TenantCtx,
    input: {
      scope: 'region' | 'school';
      schoolId: string | null;
      audience: Audience;
      title: string;
      body: string;
      authorId: string;
      authorName: string;
    },
  ): Promise<AnnouncementRow> {
    const id = `an-${randomUUID()}`;
    const nowIso = new Date().toISOString();

    if (!this.pool) {
      const row: AnnouncementRow = {
        tenant_id: ctx.tenantId,
        id,
        scope: input.scope,
        school_id: input.schoolId,
        audience: input.audience,
        title: input.title,
        body: input.body,
        author_id: input.authorId,
        author_name: input.authorName,
        published_at: nowIso,
        seq: this.memSeq++,
        created_at: nowIso,
      };
      const cur = this.announcementsMem.get(ctx.tenantId) ?? [];
      cur.unshift(row);
      this.announcementsMem.set(ctx.tenantId, cur);
      return { ...row };
    }

    return withTenantConnection(this.pool, ctx, async (client) => {
      await this.ensureDemoSeeded(ctx, client);
      await client.query(
        `INSERT INTO app_runtime.tenant_registry (tenant_code) VALUES ($1) ON CONFLICT (tenant_code) DO NOTHING`,
        [ctx.tenantId],
      );
      const res = await client.query(
        `INSERT INTO app_runtime.announcements
           (tenant_id, id, scope, school_id, audience, title, body, author_id, author_name, published_at, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::timestamptz, $10::timestamptz)
         RETURNING *`,
        [
          ctx.tenantId,
          id,
          input.scope,
          input.schoolId,
          input.audience,
          input.title,
          input.body,
          input.authorId,
          input.authorName,
          nowIso,
        ],
      );
      return this.normalizeAnnouncementRow(res.rows[0]);
    });
  }
}
