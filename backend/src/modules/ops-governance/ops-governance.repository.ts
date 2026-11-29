import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { fixtures } from '@yunling/contracts/dist/mock';
import {
  Role,
  type ExportScope,
  type ExportStatus,
  type Faq,
  type FeedbackKind,
  type PurposeCode,
} from '@yunling/contracts';
import { CryptoEnvelopeService } from '../../common/crypto-envelope';
import { withTenantConnection, type TenantCtx } from '../../infra/db';

export const OPS_GOVERNANCE_CRYPTO_DOMAIN = 'ops_governance';

export type AccessGrantStatus = 'active' | 'approved' | 'revoked' | 'rejected' | 'expired';
export type AccessGrantDecision = 'approve' | 'revoke' | 'reject';
export type FaqAudience = 'student' | 'guardian' | 'staff';

export interface ExportRequestRecord {
  tenant_id: string;
  id: string;
  scope: ExportScope;
  school_id: string | null;
  requester_id: string;
  requester_account: string;
  requester_name: string;
  requester_role: Role;
  reason: string;
  status: ExportStatus;
  watermark: string;
  approver_id: string | null;
  approver_name: string | null;
  approved_at: string | null;
  expires_at: string | null;
  downloads_left: number | null;
  version: number;
  seq: number;
  created_at: string;
  updated_at: string;
}

export interface ExportApprovalLogRecord {
  tenant_id: string;
  id: string;
  export_id: string;
  requester_id: string;
  approver_id: string;
  approver_role: string;
  approver_name: string;
  approve: boolean;
  from_status: ExportStatus;
  to_status: 'approved' | 'rejected';
  prev_version: number;
  new_version: number;
  created_at: string;
}

export interface AccessGrantRecord {
  tenant_id: string;
  id: string;
  case_id: string;
  case_no: string;
  student_id: string;
  school_id: string | null;
  grantee_user_id: string;
  grantee_account: string;
  grantee_name: string;
  grantee_role: Role;
  purpose: PurposeCode | string;
  reason: string;
  status: AccessGrantStatus;
  expires_at: string;
  reviewed: boolean;
  reviewed_by: string | null;
  reviewed_by_id: string | null;
  reviewed_at: string | null;
  version: number;
  seq: number;
  created_at: string;
  updated_at: string;
}

export interface AccessGrantReviewLogRecord {
  tenant_id: string;
  id: string;
  grant_id: string;
  case_id: string;
  grantee_user_id: string;
  reviewer_id: string;
  reviewer_role: string;
  reviewer_name: string;
  decision: AccessGrantDecision;
  from_status: AccessGrantStatus;
  to_status: 'approved' | 'revoked' | 'rejected';
  note?: string;
  prev_version: number;
  new_version: number;
  created_at: string;
}

export interface UserFeedbackRecord {
  tenant_id: string;
  id: string;
  user_id: string;
  user_role: string;
  kind: FeedbackKind;
  text: string;
  created_at: string;
}

export interface SystemHealthProbeSnapshot {
  dbAlive: boolean;
  dbLatencyMs: number;
  appliedMigrations: number;
  pendingExports: number;
  unreviewedGrants: number;
  unreadNotifications: number;
  expiredAiSessions: number;
  l3DeliveryRate: number;
}

interface RawExportStorageRow {
  tenant_id: string;
  id: string;
  scope: ExportScope;
  school_id: string | null;
  requester_id: string;
  requester_account: string;
  requester_name: string;
  requester_role: Role;
  reason_ciphertext: string;
  reason_iv: string;
  reason_tag: string;
  key_version: number;
  status: ExportStatus;
  watermark: string;
  approver_id: string | null;
  approver_name: string | null;
  approved_at: string | null;
  expires_at: string | null;
  downloads_left: number | null;
  version: number;
  seq: number;
  created_at: string;
  updated_at: string;
}

interface RawAccessGrantStorageRow {
  tenant_id: string;
  id: string;
  case_id: string;
  case_no: string;
  student_id: string;
  school_id: string | null;
  grantee_user_id: string;
  grantee_account: string;
  grantee_name: string;
  grantee_role: Role;
  purpose: string;
  reason_ciphertext: string;
  reason_iv: string;
  reason_tag: string;
  key_version: number;
  status: AccessGrantStatus;
  expires_at: string;
  reviewed: boolean;
  reviewed_by: string | null;
  reviewed_by_id: string | null;
  reviewed_at: string | null;
  version: number;
  seq: number;
  created_at: string;
  updated_at: string;
}

interface RawFeedbackStorageRow {
  tenant_id: string;
  id: string;
  user_id: string;
  user_role: string;
  kind: FeedbackKind;
  content_ciphertext: string;
  content_iv: string;
  content_tag: string;
  key_version: number;
  seq: number;
  created_at: string;
}

interface MemoryFaqRow {
  tenant_id: string;
  id: string;
  display_id: string;
  audience: FaqAudience;
  group_name: string;
  question: string;
  answer: string;
  sort_order: number;
}

function toIso(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  return new Date(String(value)).toISOString();
}

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

export class OpsGovernanceRepository {
  private readonly memSeededTenants = new Set<string>();
  private readonly memExports = new Map<string, RawExportStorageRow[]>();
  private readonly memExportLogs = new Map<string, ExportApprovalLogRecord[]>();
  private readonly memGrants = new Map<string, RawAccessGrantStorageRow[]>();
  private readonly memGrantLogs = new Map<string, AccessGrantReviewLogRecord[]>();
  private readonly memFaqs = new Map<string, MemoryFaqRow[]>();
  private readonly memFeedbacks = new Map<string, RawFeedbackStorageRow[]>();
  private memSeq = 1;

  constructor(
    public readonly pool: Pool | null,
    public readonly crypto: CryptoEnvelopeService,
  ) {}

  private nextSeq(): number {
    const cur = this.memSeq;
    this.memSeq += 1;
    return cur;
  }

  private encryptExportReason(tenantId: string, recordId: string, requesterId: string, reason: string) {
    return this.crypto.encrypt(OPS_GOVERNANCE_CRYPTO_DOMAIN, reason, {
      tenantId,
      table: 'app_runtime.export_requests',
      recordId,
      subjectId: requesterId,
      field: 'reason',
    });
  }

  private decryptExportReason(row: RawExportStorageRow): string {
    return this.crypto.decrypt(
      OPS_GOVERNANCE_CRYPTO_DOMAIN,
      {
        ciphertext: row.reason_ciphertext,
        iv: row.reason_iv,
        tag: row.reason_tag,
        keyVersion: Number(row.key_version || 1),
      },
      {
        tenantId: row.tenant_id,
        table: 'app_runtime.export_requests',
        recordId: row.id,
        subjectId: row.requester_id,
        field: 'reason',
      },
    );
  }

  private encryptGrantReason(tenantId: string, recordId: string, studentId: string, reason: string) {
    return this.crypto.encrypt(OPS_GOVERNANCE_CRYPTO_DOMAIN, reason, {
      tenantId,
      table: 'app_runtime.access_grants',
      recordId,
      subjectId: studentId,
      field: 'reason',
    });
  }

  private decryptGrantReason(row: RawAccessGrantStorageRow): string {
    return this.crypto.decrypt(
      OPS_GOVERNANCE_CRYPTO_DOMAIN,
      {
        ciphertext: row.reason_ciphertext,
        iv: row.reason_iv,
        tag: row.reason_tag,
        keyVersion: Number(row.key_version || 1),
      },
      {
        tenantId: row.tenant_id,
        table: 'app_runtime.access_grants',
        recordId: row.id,
        subjectId: row.student_id,
        field: 'reason',
      },
    );
  }

  private encryptReviewNote(tenantId: string, logId: string, grantId: string, note: string) {
    return this.crypto.encrypt(OPS_GOVERNANCE_CRYPTO_DOMAIN, note, {
      tenantId,
      table: 'app_runtime.access_grant_review_logs',
      recordId: logId,
      subjectId: grantId,
      field: 'note',
    });
  }

  private encryptFeedbackContent(tenantId: string, recordId: string, userId: string, text: string) {
    return this.crypto.encrypt(OPS_GOVERNANCE_CRYPTO_DOMAIN, text, {
      tenantId,
      table: 'app_runtime.user_feedbacks',
      recordId,
      subjectId: userId,
      field: 'content',
    });
  }

  private decryptFeedbackContent(row: RawFeedbackStorageRow): string {
    return this.crypto.decrypt(
      OPS_GOVERNANCE_CRYPTO_DOMAIN,
      {
        ciphertext: row.content_ciphertext,
        iv: row.content_iv,
        tag: row.content_tag,
        keyVersion: Number(row.key_version || 1),
      },
      {
        tenantId: row.tenant_id,
        table: 'app_runtime.user_feedbacks',
        recordId: row.id,
        subjectId: row.user_id,
        field: 'content',
      },
    );
  }

  private normalizeRawExportRow(r: Record<string, unknown>): RawExportStorageRow {
    return {
      tenant_id: String(r.tenant_id),
      id: String(r.id),
      scope: r.scope as ExportScope,
      school_id: r.school_id ? String(r.school_id) : null,
      requester_id: String(r.requester_id),
      requester_account: String(r.requester_account),
      requester_name: String(r.requester_name),
      requester_role: r.requester_role as Role,
      reason_ciphertext: String(r.reason_ciphertext),
      reason_iv: String(r.reason_iv),
      reason_tag: String(r.reason_tag),
      key_version: Number(r.key_version ?? 1),
      status: r.status as ExportStatus,
      watermark: String(r.watermark),
      approver_id: r.approver_id ? String(r.approver_id) : null,
      approver_name: r.approver_name ? String(r.approver_name) : null,
      approved_at: r.approved_at ? toIso(r.approved_at) : null,
      expires_at: r.expires_at ? toIso(r.expires_at) : null,
      downloads_left: r.downloads_left !== null && r.downloads_left !== undefined ? Number(r.downloads_left) : null,
      version: Number(r.version ?? 1),
      seq: Number(r.seq ?? 0),
      created_at: toIso(r.created_at),
      updated_at: toIso(r.updated_at),
    };
  }

  private decodeExportRow(raw: RawExportStorageRow): ExportRequestRecord {
    return {
      tenant_id: raw.tenant_id,
      id: raw.id,
      scope: raw.scope,
      school_id: raw.school_id,
      requester_id: raw.requester_id,
      requester_account: raw.requester_account,
      requester_name: raw.requester_name,
      requester_role: raw.requester_role,
      reason: this.decryptExportReason(raw),
      status: raw.status,
      watermark: raw.watermark,
      approver_id: raw.approver_id,
      approver_name: raw.approver_name,
      approved_at: raw.approved_at,
      expires_at: raw.expires_at,
      downloads_left: raw.downloads_left,
      version: raw.version,
      seq: raw.seq,
      created_at: raw.created_at,
      updated_at: raw.updated_at,
    };
  }

  private normalizeRawGrantRow(r: Record<string, unknown>): RawAccessGrantStorageRow {
    return {
      tenant_id: String(r.tenant_id),
      id: String(r.id),
      case_id: String(r.case_id),
      case_no: String(r.case_no),
      student_id: String(r.student_id),
      school_id: r.school_id ? String(r.school_id) : null,
      grantee_user_id: String(r.grantee_user_id),
      grantee_account: String(r.grantee_account),
      grantee_name: String(r.grantee_name),
      grantee_role: r.grantee_role as Role,
      purpose: String(r.purpose ?? 'PUR-02'),
      reason_ciphertext: String(r.reason_ciphertext),
      reason_iv: String(r.reason_iv),
      reason_tag: String(r.reason_tag),
      key_version: Number(r.key_version ?? 1),
      status: r.status as AccessGrantStatus,
      expires_at: toIso(r.expires_at),
      reviewed: Boolean(r.reviewed),
      reviewed_by: r.reviewed_by ? String(r.reviewed_by) : null,
      reviewed_by_id: r.reviewed_by_id ? String(r.reviewed_by_id) : null,
      reviewed_at: r.reviewed_at ? toIso(r.reviewed_at) : null,
      version: Number(r.version ?? 1),
      seq: Number(r.seq ?? 0),
      created_at: toIso(r.created_at),
      updated_at: toIso(r.updated_at),
    };
  }

  private decodeGrantRow(raw: RawAccessGrantStorageRow): AccessGrantRecord {
    return {
      tenant_id: raw.tenant_id,
      id: raw.id,
      case_id: raw.case_id,
      case_no: raw.case_no,
      student_id: raw.student_id,
      school_id: raw.school_id,
      grantee_user_id: raw.grantee_user_id,
      grantee_account: raw.grantee_account,
      grantee_name: raw.grantee_name,
      grantee_role: raw.grantee_role,
      purpose: raw.purpose,
      reason: this.decryptGrantReason(raw),
      status: raw.status,
      expires_at: raw.expires_at,
      reviewed: raw.reviewed,
      reviewed_by: raw.reviewed_by,
      reviewed_by_id: raw.reviewed_by_id,
      reviewed_at: raw.reviewed_at,
      version: raw.version,
      seq: raw.seq,
      created_at: raw.created_at,
      updated_at: raw.updated_at,
    };
  }

  private buildFaqSeeds(tenantId: string): MemoryFaqRow[] {
    const out: MemoryFaqRow[] = [];
    const buckets: Array<[FaqAudience, [string, string, string][]]> = [
      ['student', fixtures.FAQS_STUDENT],
      ['guardian', fixtures.FAQS_GUARDIAN],
      ['staff', fixtures.FAQS_STAFF],
    ];
    for (const [audience, entries] of buckets) {
      for (let i = 0; i < entries.length; i += 1) {
        const [groupName, question, answer] = entries[i];
        out.push({
          tenant_id: tenantId,
          id: `faq-${audience}-${i + 1}`,
          display_id: `faq${i + 1}`,
          audience,
          group_name: groupName,
          question,
          answer,
          sort_order: i + 1,
        });
      }
    }
    return out;
  }

  private ensureMemorySeeded(tenantId: string): void {
    if (this.memSeededTenants.has(tenantId)) return;
    this.memSeededTenants.add(tenantId);

    this.memFaqs.set(tenantId, this.buildFaqSeeds(tenantId));

    if (tenantId !== fixtures.TENANT_ID) {
      if (!this.memExports.has(tenantId)) this.memExports.set(tenantId, []);
      if (!this.memExportLogs.has(tenantId)) this.memExportLogs.set(tenantId, []);
      if (!this.memGrants.has(tenantId)) this.memGrants.set(tenantId, []);
      if (!this.memGrantLogs.has(tenantId)) this.memGrantLogs.set(tenantId, []);
      if (!this.memFeedbacks.has(tenantId)) this.memFeedbacks.set(tenantId, []);
      return;
    }

    const now = Date.now();
    const ex1Enc = this.encryptExportReason(
      tenantId,
      'ex1',
      't1',
      '家长会前打印本班本月的活动参与情况（不含个人心理数据）。',
    );
    const ex2Enc = this.encryptExportReason(tenantId, 'ex2', 'e1', '提交市联席会议的月度报告。');
    const ex2Date = new Date(now - 2 * DAY_MS).toISOString().slice(0, 10);

    this.memExports.set(tenantId, [
      {
        tenant_id: tenantId,
        id: 'ex1',
        scope: 'class_report',
        school_id: 'o-s1',
        requester_id: 't1',
        requester_account: 'teacher01',
        requester_name: '李老师',
        requester_role: Role.headTeacher,
        reason_ciphertext: ex1Enc.ciphertext,
        reason_iv: ex1Enc.iv,
        reason_tag: ex1Enc.tag,
        key_version: ex1Enc.keyVersion,
        status: 'pending',
        watermark: '李老师 · 待批准',
        approver_id: null,
        approver_name: null,
        approved_at: null,
        expires_at: null,
        downloads_left: null,
        version: 1,
        seq: this.nextSeq(),
        created_at: new Date(now - 5 * HOUR_MS).toISOString(),
        updated_at: new Date(now - 5 * HOUR_MS).toISOString(),
      },
      {
        tenant_id: tenantId,
        id: 'ex2',
        scope: 'region_report',
        school_id: null,
        requester_id: 'e1',
        requester_account: 'edu01',
        requester_name: '教体局德育科',
        requester_role: Role.eduAdmin,
        reason_ciphertext: ex2Enc.ciphertext,
        reason_iv: ex2Enc.iv,
        reason_tag: ex2Enc.tag,
        key_version: ex2Enc.keyVersion,
        status: 'approved',
        watermark: `教体局德育科 · ${ex2Date}`,
        approver_id: 't3',
        approver_name: '杨校长',
        approved_at: new Date(now - 2 * DAY_MS + HOUR_MS).toISOString(),
        expires_at: new Date(now - 1 * DAY_MS).toISOString(),
        downloads_left: 1,
        version: 1,
        seq: this.nextSeq(),
        created_at: new Date(now - 2 * DAY_MS).toISOString(),
        updated_at: new Date(now - 2 * DAY_MS + HOUR_MS).toISOString(),
      },
    ]);
    this.memExportLogs.set(tenantId, []);

    const ag1Enc = this.encryptGrantReason(
      tenantId,
      'ag1',
      's5',
      '学生深夜求助，需立即查看既往干预记录以判断是否联系监护人与医院。',
    );
    this.memGrants.set(tenantId, [
      {
        tenant_id: tenantId,
        id: 'ag1',
        case_id: 'ca1',
        case_no: 'YL-2026-0001',
        student_id: 's5',
        school_id: 'o-s1',
        grantee_user_id: 't2',
        grantee_account: 'psy01',
        grantee_name: '周老师',
        grantee_role: Role.psychologist,
        purpose: 'PUR-02',
        reason_ciphertext: ag1Enc.ciphertext,
        reason_iv: ag1Enc.iv,
        reason_tag: ag1Enc.tag,
        key_version: ag1Enc.keyVersion,
        status: 'approved',
        expires_at: new Date(now - 3 * DAY_MS + 140 * 60_000).toISOString(),
        reviewed: true,
        reviewed_by: '审计员',
        reviewed_by_id: 'a1',
        reviewed_at: new Date(now - 2 * DAY_MS).toISOString(),
        version: 1,
        seq: this.nextSeq(),
        created_at: new Date(now - 3 * DAY_MS + 20 * 60_000).toISOString(),
        updated_at: new Date(now - 2 * DAY_MS).toISOString(),
      },
    ]);
    this.memGrantLogs.set(tenantId, []);
    this.memFeedbacks.set(tenantId, []);
  }

  // ─────────────────────── 1. 双人审批导出（#108–#110） ───────────────────────

  async createExportRequest(
    ctx: TenantCtx,
    input: {
      scope: ExportScope;
      schoolId: string | null;
      requesterId: string;
      requesterAccount: string;
      requesterName: string;
      requesterRole: Role;
      reason: string;
      watermark: string;
    },
  ): Promise<ExportRequestRecord> {
    const id = `ex-${randomUUID()}`;
    const nowIso = new Date().toISOString();
    const enc = this.encryptExportReason(ctx.tenantId, id, input.requesterId, input.reason);

    if (!this.pool) {
      this.ensureMemorySeeded(ctx.tenantId);
      const list = this.memExports.get(ctx.tenantId) ?? [];
      const row: RawExportStorageRow = {
        tenant_id: ctx.tenantId,
        id,
        scope: input.scope,
        school_id: input.schoolId,
        requester_id: input.requesterId,
        requester_account: input.requesterAccount,
        requester_name: input.requesterName,
        requester_role: input.requesterRole,
        reason_ciphertext: enc.ciphertext,
        reason_iv: enc.iv,
        reason_tag: enc.tag,
        key_version: enc.keyVersion,
        status: 'pending',
        watermark: input.watermark,
        approver_id: null,
        approver_name: null,
        approved_at: null,
        expires_at: null,
        downloads_left: null,
        version: 1,
        seq: this.nextSeq(),
        created_at: nowIso,
        updated_at: nowIso,
      };
      list.unshift(row);
      this.memExports.set(ctx.tenantId, list);
      return this.decodeExportRow(row);
    }

    return withTenantConnection(this.pool, ctx, async (client) => {
      const res = await client.query<Record<string, unknown>>(
        `INSERT INTO app_runtime.export_requests
           (tenant_id, id, scope, school_id, requester_id, requester_account, requester_name, requester_role,
            reason_ciphertext, reason_iv, reason_tag, key_version,
            status, watermark, version, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 'pending', $13, 1, $14::timestamptz, $14::timestamptz)
         RETURNING *`,
        [
          ctx.tenantId,
          id,
          input.scope,
          input.schoolId,
          input.requesterId,
          input.requesterAccount,
          input.requesterName,
          input.requesterRole,
          enc.ciphertext,
          enc.iv,
          enc.tag,
          enc.keyVersion,
          input.watermark,
          nowIso,
        ],
      );
      return this.decodeExportRow(this.normalizeRawExportRow(res.rows[0]));
    });
  }

  async findExportRequest(ctx: TenantCtx, id: string): Promise<ExportRequestRecord | null> {
    if (!this.pool) {
      this.ensureMemorySeeded(ctx.tenantId);
      const found = (this.memExports.get(ctx.tenantId) ?? []).find((x) => x.id === id);
      return found ? this.decodeExportRow(found) : null;
    }

    return withTenantConnection(this.pool, ctx, async (client) => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM app_runtime.export_requests WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
        [ctx.tenantId, id],
      );
      if (res.rowCount === 0) return null;
      return this.decodeExportRow(this.normalizeRawExportRow(res.rows[0]));
    });
  }

  async listExportRequests(ctx: TenantCtx): Promise<ExportRequestRecord[]> {
    if (!this.pool) {
      this.ensureMemorySeeded(ctx.tenantId);
      const rows = [...(this.memExports.get(ctx.tenantId) ?? [])].sort(
        (a, b) => Date.parse(b.created_at) - Date.parse(a.created_at) || b.seq - a.seq,
      );
      return rows.map((r) => this.decodeExportRow(r));
    }

    return withTenantConnection(this.pool, ctx, async (client) => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM app_runtime.export_requests
          WHERE tenant_id = $1
          ORDER BY created_at DESC, seq DESC`,
        [ctx.tenantId],
      );
      return res.rows.map((r) => this.decodeExportRow(this.normalizeRawExportRow(r)));
    });
  }

  async approveExportRequest(
    ctx: TenantCtx,
    input: {
      exportId: string;
      approve: boolean;
      expectedVersion?: number;
      approverId: string;
      approverAccount: string;
      approverRole: string;
      approverName: string;
      todayDate: string;
    },
  ): Promise<
    | { outcome: 'not_found' }
    | { outcome: 'self_approval'; current: ExportRequestRecord }
    | { outcome: 'version_conflict' }
    | { outcome: 'illegal_transition' }
    | { outcome: 'already_processed_conflict' }
    | { outcome: 'ok'; job: ExportRequestRecord; log: ExportApprovalLogRecord }
  > {
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const expiresIso = new Date(nowMs + DAY_MS).toISOString();
    const logId = `eal-${randomUUID()}`;

    if (!this.pool) {
      this.ensureMemorySeeded(ctx.tenantId);
      const list = this.memExports.get(ctx.tenantId) ?? [];
      const row = list.find((x) => x.id === input.exportId);
      if (!row) return { outcome: 'not_found' };
      if (row.requester_id === input.approverId || row.requester_account === input.approverAccount) {
        return { outcome: 'self_approval', current: this.decodeExportRow(row) };
      }
      if (input.expectedVersion !== undefined && input.expectedVersion !== row.version) {
        return { outcome: 'version_conflict' };
      }
      if (row.status !== 'pending') {
        if (input.expectedVersion !== undefined || row.status === 'expired') {
          return { outcome: 'illegal_transition' };
        }
        return { outcome: 'already_processed_conflict' };
      }

      const prevVersion = row.version;
      const newVersion = prevVersion + 1;
      const toStatus: 'approved' | 'rejected' = input.approve ? 'approved' : 'rejected';
      row.status = toStatus;
      row.approver_id = input.approverId;
      row.approver_name = input.approverName;
      row.approved_at = nowIso;
      row.version = newVersion;
      row.updated_at = nowIso;
      if (input.approve) {
        row.expires_at = expiresIso;
        row.downloads_left = 3;
        row.watermark = `${row.requester_name} · ${input.todayDate} · 经${input.approverName}批准`;
      } else {
        row.expires_at = null;
        row.downloads_left = null;
      }

      const log: ExportApprovalLogRecord = {
        tenant_id: ctx.tenantId,
        id: logId,
        export_id: row.id,
        requester_id: row.requester_id,
        approver_id: input.approverId,
        approver_role: input.approverRole,
        approver_name: input.approverName,
        approve: input.approve,
        from_status: 'pending',
        to_status: toStatus,
        prev_version: prevVersion,
        new_version: newVersion,
        created_at: nowIso,
      };
      const logs = this.memExportLogs.get(ctx.tenantId) ?? [];
      logs.unshift(log);
      this.memExportLogs.set(ctx.tenantId, logs);

      return { outcome: 'ok', job: this.decodeExportRow(row), log };
    }

    return withTenantConnection(this.pool, ctx, async (client) => {
      const curRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM app_runtime.export_requests WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
        [ctx.tenantId, input.exportId],
      );
      if (curRes.rowCount === 0) return { outcome: 'not_found' };
      const cur = this.normalizeRawExportRow(curRes.rows[0]);

      if (cur.requester_id === input.approverId || cur.requester_account === input.approverAccount) {
        return { outcome: 'self_approval', current: this.decodeExportRow(cur) };
      }
      if (input.expectedVersion !== undefined && input.expectedVersion !== cur.version) {
        return { outcome: 'version_conflict' };
      }
      if (cur.status !== 'pending') {
        if (input.expectedVersion !== undefined || cur.status === 'expired') {
          return { outcome: 'illegal_transition' };
        }
        return { outcome: 'already_processed_conflict' };
      }

      const prevVersion = cur.version;
      const newVersion = prevVersion + 1;
      const toStatus: 'approved' | 'rejected' = input.approve ? 'approved' : 'rejected';
      const nextWatermark = input.approve
        ? `${cur.requester_name} · ${input.todayDate} · 经${input.approverName}批准`
        : cur.watermark;

      const updRes = await client.query<Record<string, unknown>>(
        `UPDATE app_runtime.export_requests
            SET status = $4,
                watermark = $5,
                approver_id = $6,
                approver_name = $7,
                approved_at = $8::timestamptz,
                expires_at = $9::timestamptz,
                downloads_left = $10,
                version = version + 1,
                updated_at = $8::timestamptz
          WHERE tenant_id = $1
            AND id = $2
            AND status = 'pending'
            AND version = $3
          RETURNING *`,
        [
          ctx.tenantId,
          input.exportId,
          prevVersion,
          toStatus,
          nextWatermark,
          input.approverId,
          input.approverName,
          nowIso,
          input.approve ? expiresIso : null,
          input.approve ? 3 : null,
        ],
      );
      if (updRes.rowCount === 0) {
        return { outcome: 'version_conflict' };
      }

      await client.query(
        `INSERT INTO app_runtime.export_approval_logs
           (tenant_id, id, export_id, requester_id, approver_id, approver_role, approver_name,
            approve, from_status, to_status, prev_version, new_version, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'pending', $9, $10, $11, $12::timestamptz)`,
        [
          ctx.tenantId,
          logId,
          input.exportId,
          cur.requester_id,
          input.approverId,
          input.approverRole,
          input.approverName,
          input.approve,
          toStatus,
          prevVersion,
          newVersion,
          nowIso,
        ],
      );

      const updated = this.decodeExportRow(this.normalizeRawExportRow(updRes.rows[0]));
      const log: ExportApprovalLogRecord = {
        tenant_id: ctx.tenantId,
        id: logId,
        export_id: input.exportId,
        requester_id: cur.requester_id,
        approver_id: input.approverId,
        approver_role: input.approverRole,
        approver_name: input.approverName,
        approve: input.approve,
        from_status: 'pending',
        to_status: toStatus,
        prev_version: prevVersion,
        new_version: newVersion,
        created_at: nowIso,
      };
      return { outcome: 'ok', job: updated, log };
    });
  }

  async listExportApprovalLogs(ctx: TenantCtx, exportId: string): Promise<ExportApprovalLogRecord[]> {
    if (!this.pool) {
      this.ensureMemorySeeded(ctx.tenantId);
      return (this.memExportLogs.get(ctx.tenantId) ?? []).filter((x) => x.export_id === exportId);
    }

    return withTenantConnection(this.pool, ctx, async (client) => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM app_runtime.export_approval_logs
          WHERE tenant_id = $1 AND export_id = $2
          ORDER BY seq DESC`,
        [ctx.tenantId, exportId],
      );
      return res.rows.map((r) => ({
        tenant_id: String(r.tenant_id),
        id: String(r.id),
        export_id: String(r.export_id),
        requester_id: String(r.requester_id),
        approver_id: String(r.approver_id),
        approver_role: String(r.approver_role),
        approver_name: String(r.approver_name),
        approve: Boolean(r.approve),
        from_status: r.from_status as ExportStatus,
        to_status: r.to_status as 'approved' | 'rejected',
        prev_version: Number(r.prev_version),
        new_version: Number(r.new_version),
        created_at: toIso(r.created_at),
      }));
    });
  }

  // ─────────────────────── 2. 破窗与紧急授权全真库闭环（#111–#113） ───────────────────────

  async createAccessGrant(
    ctx: TenantCtx,
    input: {
      caseId: string;
      caseNo: string;
      studentId: string;
      schoolId: string | null;
      granteeUserId: string;
      granteeAccount: string;
      granteeName: string;
      granteeRole: Role;
      purpose: PurposeCode | string;
      reason: string;
      minutes: number;
    },
  ): Promise<AccessGrantRecord> {
    const id = `ag-${randomUUID()}`;
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const expiresIso = new Date(nowMs + input.minutes * 60_000).toISOString();
    const enc = this.encryptGrantReason(ctx.tenantId, id, input.studentId, input.reason);

    if (!this.pool) {
      this.ensureMemorySeeded(ctx.tenantId);
      const list = this.memGrants.get(ctx.tenantId) ?? [];
      const row: RawAccessGrantStorageRow = {
        tenant_id: ctx.tenantId,
        id,
        case_id: input.caseId,
        case_no: input.caseNo,
        student_id: input.studentId,
        school_id: input.schoolId,
        grantee_user_id: input.granteeUserId,
        grantee_account: input.granteeAccount,
        grantee_name: input.granteeName,
        grantee_role: input.granteeRole,
        purpose: String(input.purpose),
        reason_ciphertext: enc.ciphertext,
        reason_iv: enc.iv,
        reason_tag: enc.tag,
        key_version: enc.keyVersion,
        status: 'active',
        expires_at: expiresIso,
        reviewed: false,
        reviewed_by: null,
        reviewed_by_id: null,
        reviewed_at: null,
        version: 1,
        seq: this.nextSeq(),
        created_at: nowIso,
        updated_at: nowIso,
      };
      list.unshift(row);
      this.memGrants.set(ctx.tenantId, list);
      return this.decodeGrantRow(row);
    }

    return withTenantConnection(this.pool, ctx, async (client) => {
      const res = await client.query<Record<string, unknown>>(
        `INSERT INTO app_runtime.access_grants
           (tenant_id, id, case_id, case_no, student_id, school_id,
            grantee_user_id, grantee_account, grantee_name, grantee_role, purpose,
            reason_ciphertext, reason_iv, reason_tag, key_version,
            status, expires_at, reviewed, version, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15,
                 'active', $16::timestamptz, false, 1, $17::timestamptz, $17::timestamptz)
         RETURNING *`,
        [
          ctx.tenantId,
          id,
          input.caseId,
          input.caseNo,
          input.studentId,
          input.schoolId,
          input.granteeUserId,
          input.granteeAccount,
          input.granteeName,
          input.granteeRole,
          String(input.purpose),
          enc.ciphertext,
          enc.iv,
          enc.tag,
          enc.keyVersion,
          expiresIso,
          nowIso,
        ],
      );
      return this.decodeGrantRow(this.normalizeRawGrantRow(res.rows[0]));
    });
  }

  /**
   * 破窗四元组真库校验：(tenant_id, case_id, grantee_user_id, expires_at > now() AND status IN ('active', 'approved'))
   */
  async hasActiveBreakGlass(
    ctx: TenantCtx,
    caseId: string,
    granteeUserId: string,
    granteeAccount?: string,
  ): Promise<boolean> {
    if (!ctx?.tenantId || !caseId || !granteeUserId) return false;

    if (!this.pool) {
      this.ensureMemorySeeded(ctx.tenantId);
      const nowMs = Date.now();
      const rows = this.memGrants.get(ctx.tenantId) ?? [];
      return rows.some(
        (g) =>
          g.tenant_id === ctx.tenantId &&
          g.case_id === caseId &&
          (g.grantee_user_id === granteeUserId || (granteeAccount && g.grantee_account === granteeAccount)) &&
          (g.status === 'active' || g.status === 'approved') &&
          Date.parse(g.expires_at) > nowMs,
      );
    }

    return withTenantConnection(this.pool, { tenantId: ctx.tenantId, userId: ctx.userId }, async (client) => {
      const res = await client.query(
        `SELECT 1
           FROM app_runtime.access_grants
          WHERE tenant_id = $1
            AND case_id = $2
            AND (grantee_user_id = $3 OR ($4::text IS NOT NULL AND grantee_account = $4))
            AND status IN ('active', 'approved')
            AND expires_at > now()
          LIMIT 1`,
        [ctx.tenantId, caseId, granteeUserId, granteeAccount ?? null],
      );
      return (res.rowCount ?? 0) > 0;
    });
  }

  async findAccessGrant(ctx: TenantCtx, id: string): Promise<AccessGrantRecord | null> {
    if (!this.pool) {
      this.ensureMemorySeeded(ctx.tenantId);
      const found = (this.memGrants.get(ctx.tenantId) ?? []).find((x) => x.id === id);
      return found ? this.decodeGrantRow(found) : null;
    }

    return withTenantConnection(this.pool, ctx, async (client) => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM app_runtime.access_grants WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
        [ctx.tenantId, id],
      );
      if (res.rowCount === 0) return null;
      return this.decodeGrantRow(this.normalizeRawGrantRow(res.rows[0]));
    });
  }

  async listAccessGrants(ctx: TenantCtx): Promise<AccessGrantRecord[]> {
    if (!this.pool) {
      this.ensureMemorySeeded(ctx.tenantId);
      const rows = [...(this.memGrants.get(ctx.tenantId) ?? [])].sort(
        (a, b) => Date.parse(b.created_at) - Date.parse(a.created_at) || b.seq - a.seq,
      );
      return rows.map((r) => this.decodeGrantRow(r));
    }

    return withTenantConnection(this.pool, ctx, async (client) => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM app_runtime.access_grants
          WHERE tenant_id = $1
          ORDER BY created_at DESC, seq DESC`,
        [ctx.tenantId],
      );
      return res.rows.map((r) => this.decodeGrantRow(this.normalizeRawGrantRow(r)));
    });
  }

  async reviewAccessGrant(
    ctx: TenantCtx,
    input: {
      grantId: string;
      decision: AccessGrantDecision;
      note?: string;
      expectedVersion?: number;
      reviewerId: string;
      reviewerAccount: string;
      reviewerRole: string;
      reviewerName: string;
    },
  ): Promise<
    | { outcome: 'not_found' }
    | { outcome: 'self_review'; current: AccessGrantRecord }
    | { outcome: 'version_conflict' }
    | { outcome: 'illegal_transition' }
    | { outcome: 'ok'; grant: AccessGrantRecord; log: AccessGrantReviewLogRecord }
  > {
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const logId = `agrl-${randomUUID()}`;
    const toStatus: 'approved' | 'revoked' | 'rejected' =
      input.decision === 'approve' ? 'approved' : input.decision === 'revoke' ? 'revoked' : 'rejected';
    const noteEnc = input.note ? this.encryptReviewNote(ctx.tenantId, logId, input.grantId, input.note) : null;

    if (!this.pool) {
      this.ensureMemorySeeded(ctx.tenantId);
      const list = this.memGrants.get(ctx.tenantId) ?? [];
      const row = list.find((x) => x.id === input.grantId);
      if (!row) return { outcome: 'not_found' };
      if (row.grantee_user_id === input.reviewerId || row.grantee_account === input.reviewerAccount) {
        return { outcome: 'self_review', current: this.decodeGrantRow(row) };
      }
      if (input.expectedVersion !== undefined && input.expectedVersion !== row.version) {
        return { outcome: 'version_conflict' };
      }
      if (row.reviewed || row.status === 'approved' || row.status === 'revoked' || row.status === 'rejected') {
        return { outcome: 'illegal_transition' };
      }

      const fromStatus = row.status;
      const prevVersion = row.version;
      const newVersion = prevVersion + 1;

      row.status = toStatus;
      row.reviewed = true;
      row.reviewed_by = input.reviewerName;
      row.reviewed_by_id = input.reviewerId;
      row.reviewed_at = nowIso;
      row.version = newVersion;
      row.updated_at = nowIso;
      if (input.decision !== 'approve' && Date.parse(row.expires_at) > nowMs) {
        row.expires_at = nowIso;
      }

      const log: AccessGrantReviewLogRecord = {
        tenant_id: ctx.tenantId,
        id: logId,
        grant_id: row.id,
        case_id: row.case_id,
        grantee_user_id: row.grantee_user_id,
        reviewer_id: input.reviewerId,
        reviewer_role: input.reviewerRole,
        reviewer_name: input.reviewerName,
        decision: input.decision,
        from_status: fromStatus,
        to_status: toStatus,
        ...(input.note ? { note: input.note } : {}),
        prev_version: prevVersion,
        new_version: newVersion,
        created_at: nowIso,
      };
      const logs = this.memGrantLogs.get(ctx.tenantId) ?? [];
      logs.unshift(log);
      this.memGrantLogs.set(ctx.tenantId, logs);

      return { outcome: 'ok', grant: this.decodeGrantRow(row), log };
    }

    return withTenantConnection(this.pool, ctx, async (client) => {
      const curRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM app_runtime.access_grants WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
        [ctx.tenantId, input.grantId],
      );
      if (curRes.rowCount === 0) return { outcome: 'not_found' };
      const cur = this.normalizeRawGrantRow(curRes.rows[0]);

      if (cur.grantee_user_id === input.reviewerId || cur.grantee_account === input.reviewerAccount) {
        return { outcome: 'self_review', current: this.decodeGrantRow(cur) };
      }
      if (input.expectedVersion !== undefined && input.expectedVersion !== cur.version) {
        return { outcome: 'version_conflict' };
      }
      if (cur.reviewed || cur.status === 'approved' || cur.status === 'revoked' || cur.status === 'rejected') {
        return { outcome: 'illegal_transition' };
      }

      const prevVersion = cur.version;
      const newVersion = prevVersion + 1;
      const shouldClampExpiry = input.decision !== 'approve';

      const updRes = await client.query<Record<string, unknown>>(
        `UPDATE app_runtime.access_grants
            SET status = $4,
                reviewed = true,
                reviewed_by = $5,
                reviewed_by_id = $6,
                reviewed_at = $7::timestamptz,
                expires_at = CASE WHEN $8::boolean THEN LEAST(expires_at, now()) ELSE expires_at END,
                version = version + 1,
                updated_at = $7::timestamptz
          WHERE tenant_id = $1
            AND id = $2
            AND reviewed = false
            AND version = $3
          RETURNING *`,
        [
          ctx.tenantId,
          input.grantId,
          prevVersion,
          toStatus,
          input.reviewerName,
          input.reviewerId,
          nowIso,
          shouldClampExpiry,
        ],
      );
      if (updRes.rowCount === 0) {
        return { outcome: 'version_conflict' };
      }

      await client.query(
        `INSERT INTO app_runtime.access_grant_review_logs
           (tenant_id, id, grant_id, case_id, grantee_user_id, reviewer_id, reviewer_role, reviewer_name,
            decision, from_status, to_status,
            note_ciphertext, note_iv, note_tag, key_version,
            prev_version, new_version, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18::timestamptz)`,
        [
          ctx.tenantId,
          logId,
          input.grantId,
          cur.case_id,
          cur.grantee_user_id,
          input.reviewerId,
          input.reviewerRole,
          input.reviewerName,
          input.decision,
          cur.status,
          toStatus,
          noteEnc?.ciphertext ?? null,
          noteEnc?.iv ?? null,
          noteEnc?.tag ?? null,
          noteEnc?.keyVersion ?? 1,
          prevVersion,
          newVersion,
          nowIso,
        ],
      );

      const updated = this.decodeGrantRow(this.normalizeRawGrantRow(updRes.rows[0]));
      const log: AccessGrantReviewLogRecord = {
        tenant_id: ctx.tenantId,
        id: logId,
        grant_id: input.grantId,
        case_id: cur.case_id,
        grantee_user_id: cur.grantee_user_id,
        reviewer_id: input.reviewerId,
        reviewer_role: input.reviewerRole,
        reviewer_name: input.reviewerName,
        decision: input.decision,
        from_status: cur.status,
        to_status: toStatus,
        ...(input.note ? { note: input.note } : {}),
        prev_version: prevVersion,
        new_version: newVersion,
        created_at: nowIso,
      };
      return { outcome: 'ok', grant: updated, log };
    });
  }

  async listAccessGrantReviewLogs(ctx: TenantCtx, grantId: string): Promise<AccessGrantReviewLogRecord[]> {
    if (!this.pool) {
      this.ensureMemorySeeded(ctx.tenantId);
      return (this.memGrantLogs.get(ctx.tenantId) ?? []).filter((x) => x.grant_id === grantId);
    }

    return withTenantConnection(this.pool, ctx, async (client) => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM app_runtime.access_grant_review_logs
          WHERE tenant_id = $1 AND grant_id = $2
          ORDER BY seq DESC`,
        [ctx.tenantId, grantId],
      );
      return res.rows.map((r) => ({
        tenant_id: String(r.tenant_id),
        id: String(r.id),
        grant_id: String(r.grant_id),
        case_id: String(r.case_id),
        grantee_user_id: String(r.grantee_user_id),
        reviewer_id: String(r.reviewer_id),
        reviewer_role: String(r.reviewer_role),
        reviewer_name: String(r.reviewer_name),
        decision: r.decision as AccessGrantDecision,
        from_status: r.from_status as AccessGrantStatus,
        to_status: r.to_status as 'approved' | 'revoked' | 'rejected',
        prev_version: Number(r.prev_version),
        new_version: Number(r.new_version),
        created_at: toIso(r.created_at),
      }));
    });
  }

  // ─────────────────────── 3. 系统健康、帮助 FAQ 与意见反馈（#115–#117） ───────────────────────

  async probeSystemHealthMetrics(ctx: TenantCtx): Promise<SystemHealthProbeSnapshot> {
    if (!this.pool) {
      this.ensureMemorySeeded(ctx.tenantId);
      const pendingExports = (this.memExports.get(ctx.tenantId) ?? []).filter((x) => x.status === 'pending').length;
      const unreviewedGrants = (this.memGrants.get(ctx.tenantId) ?? []).filter((x) => !x.reviewed).length;
      return {
        dbAlive: true,
        dbLatencyMs: 1,
        appliedMigrations: 18,
        pendingExports,
        unreviewedGrants,
        unreadNotifications: 0,
        expiredAiSessions: 0,
        l3DeliveryRate: 0.991,
      };
    }

    let dbAlive = false;
    let dbLatencyMs = 0;
    const t0 = performance.now();
    try {
      await Promise.race([
        this.pool.query('SELECT 1'),
        new Promise((_, reject) => setTimeout(() => reject(new Error('probe_timeout')), 2000)),
      ]);
      dbAlive = true;
      dbLatencyMs = Math.max(1, Math.round(performance.now() - t0));
    } catch {
      dbAlive = false;
      dbLatencyMs = Math.max(1, Math.round(performance.now() - t0));
    }

    if (!dbAlive) {
      return {
        dbAlive: false,
        dbLatencyMs,
        appliedMigrations: 0,
        pendingExports: 0,
        unreviewedGrants: 0,
        unreadNotifications: 0,
        expiredAiSessions: 0,
        l3DeliveryRate: 0.991,
      };
    }

    return withTenantConnection(this.pool, ctx, async (client) => {
      const migRes = await client.query<{ n: number }>(`SELECT app_runtime.get_applied_migration_count() AS n`);
      const countsRes = await client.query<{
        pending_exports: number;
        unreviewed_grants: number;
        unread_notifications: number;
        expired_ai_sessions: number;
        l3_total: number;
        l3_sent: number;
      }>(
        `SELECT
           (SELECT count(*)::int FROM app_runtime.export_requests WHERE tenant_id = $1 AND status = 'pending') AS pending_exports,
           (SELECT count(*)::int FROM app_runtime.access_grants WHERE tenant_id = $1 AND reviewed = false) AS unreviewed_grants,
           (SELECT count(*)::int FROM app_runtime.notifications WHERE tenant_id = $1 AND read = false) AS unread_notifications,
           (SELECT count(*)::int FROM app_runtime.ai_sessions WHERE tenant_id = $1 AND expires_at <= now()) AS expired_ai_sessions,
           (SELECT count(*)::int FROM app_runtime.safety_deliveries WHERE tenant_id = $1) AS l3_total,
           (SELECT count(*)::int FROM app_runtime.safety_deliveries WHERE tenant_id = $1 AND status = 'sent') AS l3_sent`,
        [ctx.tenantId],
      );
      const row = countsRes.rows[0];
      const l3Total = Number(row?.l3_total ?? 0);
      const l3Sent = Number(row?.l3_sent ?? 0);
      const l3DeliveryRate = l3Total > 0 ? Number((l3Sent / l3Total).toFixed(4)) : 0.991;

      return {
        dbAlive: true,
        dbLatencyMs,
        appliedMigrations: Number(migRes.rows[0]?.n ?? 0),
        pendingExports: Number(row?.pending_exports ?? 0),
        unreviewedGrants: Number(row?.unreviewed_grants ?? 0),
        unreadNotifications: Number(row?.unread_notifications ?? 0),
        expiredAiSessions: Number(row?.expired_ai_sessions ?? 0),
        l3DeliveryRate,
      };
    });
  }

  async listFaqsByAudience(ctx: TenantCtx, audience: FaqAudience): Promise<Faq[]> {
    if (!this.pool) {
      this.ensureMemorySeeded(ctx.tenantId);
      return (this.memFaqs.get(ctx.tenantId) ?? [])
        .filter((f) => f.audience === audience)
        .sort((a, b) => a.sort_order - b.sort_order)
        .map((f) => ({
          id: f.display_id,
          group: f.group_name,
          q: f.question,
          a: f.answer,
        }));
    }

    return withTenantConnection(this.pool, ctx, async (client) => {
      let res = await client.query<{
        display_id: string;
        group_name: string;
        question: string;
        answer: string;
      }>(
        `SELECT display_id, group_name, question, answer
           FROM app_runtime.help_faqs
          WHERE tenant_id = $1 AND audience = $2
          ORDER BY sort_order ASC, id ASC`,
        [ctx.tenantId, audience],
      );

      if (res.rowCount === 0) {
        const seeds = this.buildFaqSeeds(ctx.tenantId);
        for (const s of seeds) {
          await client.query(
            `INSERT INTO app_runtime.help_faqs
               (tenant_id, id, display_id, audience, group_name, question, answer, sort_order)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
             ON CONFLICT (tenant_id, id) DO NOTHING`,
            [ctx.tenantId, s.id, s.display_id, s.audience, s.group_name, s.question, s.answer, s.sort_order],
          );
        }
        res = await client.query(
          `SELECT display_id, group_name, question, answer
             FROM app_runtime.help_faqs
            WHERE tenant_id = $1 AND audience = $2
            ORDER BY sort_order ASC, id ASC`,
          [ctx.tenantId, audience],
        );
      }

      return res.rows.map((r) => ({
        id: r.display_id,
        group: r.group_name,
        q: r.question,
        a: r.answer,
      }));
    });
  }

  async createFeedback(
    ctx: TenantCtx,
    input: {
      userId: string;
      userRole: string;
      kind: FeedbackKind;
      text: string;
    },
  ): Promise<{ id: string; created_at: string }> {
    const id = `fb-${randomUUID()}`;
    const nowIso = new Date().toISOString();
    const enc = this.encryptFeedbackContent(ctx.tenantId, id, input.userId, input.text);

    if (!this.pool) {
      this.ensureMemorySeeded(ctx.tenantId);
      const list = this.memFeedbacks.get(ctx.tenantId) ?? [];
      list.unshift({
        tenant_id: ctx.tenantId,
        id,
        user_id: input.userId,
        user_role: input.userRole,
        kind: input.kind,
        content_ciphertext: enc.ciphertext,
        content_iv: enc.iv,
        content_tag: enc.tag,
        key_version: enc.keyVersion,
        seq: this.nextSeq(),
        created_at: nowIso,
      });
      this.memFeedbacks.set(ctx.tenantId, list);
      return { id, created_at: nowIso };
    }

    return withTenantConnection(this.pool, ctx, async (client) => {
      await client.query(
        `INSERT INTO app_runtime.user_feedbacks
           (tenant_id, id, user_id, user_role, kind, content_ciphertext, content_iv, content_tag, key_version, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::timestamptz)`,
        [
          ctx.tenantId,
          id,
          input.userId,
          input.userRole,
          input.kind,
          enc.ciphertext,
          enc.iv,
          enc.tag,
          enc.keyVersion,
          nowIso,
        ],
      );
      return { id, created_at: nowIso };
    });
  }

  async readFeedbackDecrypted(ctx: TenantCtx, id: string): Promise<UserFeedbackRecord | null> {
    if (!this.pool) {
      this.ensureMemorySeeded(ctx.tenantId);
      const found = (this.memFeedbacks.get(ctx.tenantId) ?? []).find((x) => x.id === id);
      if (!found) return null;
      return {
        tenant_id: found.tenant_id,
        id: found.id,
        user_id: found.user_id,
        user_role: found.user_role,
        kind: found.kind,
        text: this.decryptFeedbackContent(found),
        created_at: found.created_at,
      };
    }

    return withTenantConnection(this.pool, ctx, async (client) => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM app_runtime.user_feedbacks WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
        [ctx.tenantId, id],
      );
      if (res.rowCount === 0) return null;
      const r = res.rows[0];
      const raw: RawFeedbackStorageRow = {
        tenant_id: String(r.tenant_id),
        id: String(r.id),
        user_id: String(r.user_id),
        user_role: String(r.user_role),
        kind: r.kind as FeedbackKind,
        content_ciphertext: String(r.content_ciphertext),
        content_iv: String(r.content_iv),
        content_tag: String(r.content_tag),
        key_version: Number(r.key_version ?? 1),
        seq: Number(r.seq ?? 0),
        created_at: toIso(r.created_at),
      };
      return {
        tenant_id: raw.tenant_id,
        id: raw.id,
        user_id: raw.user_id,
        user_role: raw.user_role,
        kind: raw.kind,
        text: this.decryptFeedbackContent(raw),
        created_at: raw.created_at,
      };
    });
  }
}
