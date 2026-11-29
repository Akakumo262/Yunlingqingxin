import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { fixtures } from '@yunling/contracts/dist/mock';
import type { SupervisionItem } from '@yunling/contracts';
import { CryptoEnvelopeService } from '../../common/crypto-envelope';
import { withTenantConnection, type TenantCtx } from '../../infra/db';

export type { TenantCtx } from '../../infra/db';

export type SupportLevel = 'L0' | 'L1' | 'L2' | 'L3';
export type AlertStatus = 'open' | 'acked' | 'escalated' | 'converted' | 'dismissed';
export type SignalSource = 'one_click_help' | 'check_in_rule' | 'assessment_rule' | 'teacher_observation' | 'ai_guardrail';
export type Channel = 'in_app' | 'sms' | 'phone' | 'wechat';

export interface SignalRow {
  id: string;
  tenant_id: string;
  student_id: string;
  source: SignalSource;
  message_ciphertext?: string | null;
  message_iv?: string | null;
  message_tag?: string | null;
  key_version: number;
  created_at: string;
}

export interface AlertRow {
  id: string;
  tenant_id: string;
  signal_id: string;
  student_id: string;
  level: SupportLevel;
  status: AlertStatus;
  source: SignalSource;
  rule_id?: string | null;
  reason_ciphertext: string;
  reason_iv: string;
  reason_tag: string;
  dismissed_reason_ciphertext?: string | null;
  dismissed_reason_iv?: string | null;
  dismissed_reason_tag?: string | null;
  key_version: number;
  due_at: string;
  created_at: string;
  contact_target?: string | null;
  acked_by?: string | null;
  acked_at?: string | null;
  upgraded_at?: string | null;
  case_id?: string | null;
}

export interface DeliveryRow {
  id: string;
  tenant_id: string;
  alert_id: string;
  role: string;
  channel: Channel;
  status: 'sent' | 'calling' | 'failed';
  created_at: string;
}

export interface ObservationRow {
  id: string;
  tenant_id: string;
  student_id: string;
  scene: string;
  dimensions: string[];
  note_ciphertext: string;
  note_iv: string;
  note_tag: string;
  key_version: number;
  next_step: string;
  teacher_name: string;
  created_at: string;
}

export interface RuleRow {
  id: string;
  tenant_id: string;
  name: string;
  description: string;
  source: SignalSource;
  level: SupportLevel;
  enabled: boolean;
  hits_30d: number;
  dismissed_30d: number;
}

export interface SupervisionRow {
  id: string;
  tenant_id: string;
  alert_id: string | null;
  school_name: string;
  kind: SupervisionItem['kind'];
  detail: string;
  reason: string;
  since: string;
  status: SupervisionItem['status'];
  created_at: string;
}

export class SafetyAlertsRepository {
  private readonly signals = new Map<string, SignalRow>();
  private readonly alerts = new Map<string, AlertRow>();
  private readonly deliveries: DeliveryRow[] = [];
  private readonly observations = new Map<string, ObservationRow>();
  private readonly rules = new Map<string, RuleRow>();
  private readonly supervision: SupervisionRow[] = [];
  private readonly tenantSet = new Set<string>([fixtures.TENANT_ID]);
  private readonly seededRuleTenants = new Set<string>();
  public readonly crypto: CryptoEnvelopeService;

  constructor(
    private readonly pool: Pool | null,
    cryptoOrKey: CryptoEnvelopeService | string = 'local-development-data-key-change-me',
  ) {
    this.crypto =
      cryptoOrKey instanceof CryptoEnvelopeService
        ? cryptoOrKey
        : new CryptoEnvelopeService(cryptoOrKey);
    this.seedMemoryRules(fixtures.TENANT_ID);
    this.seedMemoryDemoObservations(fixtures.TENANT_ID);
    for (const sv of fixtures.SUPERVISIONS) {
      this.supervision.push({
        id: sv.id,
        tenant_id: fixtures.TENANT_ID,
        alert_id: null,
        school_name: sv.school_name,
        kind: sv.kind,
        detail: sv.detail,
        reason: sv.detail,
        since: sv.since,
        status: sv.status,
        created_at: new Date().toISOString(),
      });
    }
  }

  private k(tenant: string, id: string) {
    return `${tenant}:${id}`;
  }

  private seedMemoryDemoObservations(tenantId: string) {
    if (tenantId !== fixtures.TENANT_ID) return;
    const DAY = 86_400_000;
    const now = Date.now();
    const seeds: Array<[string, string, ObservationRow['scene'], ObservationRow['dimensions'], string, ObservationRow['next_step'], string, number]> = [
      ['ob1', 's3', 'break', ['emotion', 'study'], '课间一个人坐在座位上，作业连续三天晚交。', 'talk_again', '李老师', -2 * DAY],
      ['ob2', 's5', 'after_class', ['emotion', 'relationship'], '和同桌起了冲突后两天没说话，自述晚上睡不好。', 'refer_psychologist', '李老师', -3 * DAY],
      ['ob3', 's12', 'break', ['study'], '最近数学作业正确率明显提高，主动来问了两次题。', 'keep_watching', '李老师', -4 * DAY],
    ];
    for (const [id, studentId, scene, dimensions, noteText, nextStep, teacherName, offsetMs] of seeds) {
      const key = this.k(tenantId, id);
      if (this.observations.has(key)) continue;
      const enc = this.crypto.encrypt('safety_alerts', noteText, {
        tenantId,
        table: 'app_runtime.safety_observations',
        recordId: id,
        subjectId: studentId,
        field: 'note',
      });
      this.observations.set(key, {
        id,
        tenant_id: tenantId,
        student_id: studentId,
        scene,
        dimensions: [...dimensions],
        note_ciphertext: enc.ciphertext,
        note_iv: enc.iv,
        note_tag: enc.tag,
        key_version: enc.keyVersion,
        next_step: nextStep,
        teacher_name: teacherName,
        created_at: new Date(now + offsetMs).toISOString(),
      });
    }
  }

  private seedMemoryRules(tenantId: string) {
    for (const r of fixtures.RISK_RULES) {
      const key = this.k(tenantId, r.id);
      if (!this.rules.has(key)) {
        this.rules.set(key, {
          id: r.id,
          tenant_id: tenantId,
          name: r.name,
          description: r.description,
          source: r.source,
          level: r.level,
          enabled: r.enabled,
          hits_30d: r.hits_30d,
          dismissed_30d: r.dismissed_30d,
        });
      }
    }
  }

  private async ensureRules(ctx: TenantCtx): Promise<void> {
    this.tenantSet.add(ctx.tenantId);
    this.seedMemoryRules(ctx.tenantId);
    if (!this.pool || this.seededRuleTenants.has(ctx.tenantId)) return;
    await withTenantConnection(this.pool, ctx, async (c) => {
      await c.query(`INSERT INTO app_runtime.tenant_registry (tenant_code) VALUES ($1) ON CONFLICT (tenant_code) DO NOTHING`, [ctx.tenantId]);
      for (const r of fixtures.RISK_RULES) {
        await c.query(
          `INSERT INTO app_runtime.safety_rules (tenant_id, id, name, description, source, level, enabled, hits_30d, dismissed_30d)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
           ON CONFLICT (tenant_id, id) DO NOTHING`,
          [ctx.tenantId, r.id, r.name, r.description, r.source, r.level, r.enabled, r.hits_30d, r.dismissed_30d],
        );
      }
      if (ctx.tenantId === fixtures.TENANT_ID) {
        for (const sv of fixtures.SUPERVISIONS) {
          await c.query(
            `INSERT INTO app_runtime.safety_supervisions (tenant_id, id, alert_id, school_name, kind, detail, reason, since, status)
             VALUES ($1, $2, NULL, $3, $4, $5, $5, $6::date, $7)
             ON CONFLICT (tenant_id, id) DO NOTHING`,
            [ctx.tenantId, sv.id, sv.school_name, sv.kind, sv.detail, sv.since, sv.status],
          );
        }
        const DAY = 86_400_000;
        const now = Date.now();
        const obSeeds: Array<[string, string, string, string[], string, string, string, number]> = [
          ['ob1', 's3', 'break', ['emotion', 'study'], '课间一个人坐在座位上，作业连续三天晚交。', 'talk_again', '李老师', -2 * DAY],
          ['ob2', 's5', 'after_class', ['emotion', 'relationship'], '和同桌起了冲突后两天没说话，自述晚上睡不好。', 'refer_psychologist', '李老师', -3 * DAY],
          ['ob3', 's12', 'break', ['study'], '最近数学作业正确率明显提高，主动来问了两次题。', 'keep_watching', '李老师', -4 * DAY],
        ];
        for (const [obId, sid, scene, dims, noteText, nextStep, tName, offsetMs] of obSeeds) {
          const obEnc = this.crypto.encrypt('safety_alerts', noteText, {
            tenantId: ctx.tenantId,
            table: 'app_runtime.safety_observations',
            recordId: obId,
            subjectId: sid,
            field: 'note',
          });
          await c.query(
            `INSERT INTO app_runtime.safety_observations
               (tenant_id, id, student_id, scene, dimensions, note_ciphertext, note_iv, note_tag, key_version, next_step, teacher_name, created_at)
             VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9, $10, $11, $12::timestamptz)
             ON CONFLICT (tenant_id, id) DO NOTHING`,
            [
              ctx.tenantId,
              obId,
              sid,
              scene,
              JSON.stringify(dims),
              obEnc.ciphertext,
              obEnc.iv,
              obEnc.tag,
              obEnc.keyVersion,
              nextStep,
              tName,
              new Date(now + offsetMs).toISOString(),
            ],
          );
        }
      }
      this.seededRuleTenants.add(ctx.tenantId);
    });
  }

  decryptSignalMessage(row: SignalRow): string | null {
    if (!row.message_ciphertext || !row.message_iv || !row.message_tag) return null;
    return this.crypto.decrypt(
      'safety_alerts',
      { ciphertext: row.message_ciphertext, iv: row.message_iv, tag: row.message_tag, keyVersion: row.key_version },
      { tenantId: row.tenant_id, table: 'app_runtime.safety_signals', recordId: row.id, subjectId: row.student_id, field: 'message' },
    );
  }

  decryptAlertReason(row: AlertRow): string {
    return this.crypto.decrypt(
      'safety_alerts',
      { ciphertext: row.reason_ciphertext, iv: row.reason_iv, tag: row.reason_tag, keyVersion: row.key_version },
      { tenantId: row.tenant_id, table: 'app_runtime.safety_alerts', recordId: row.id, subjectId: row.student_id, field: 'reason' },
    );
  }

  decryptDismissedReason(row: AlertRow): string | null {
    if (!row.dismissed_reason_ciphertext || !row.dismissed_reason_iv || !row.dismissed_reason_tag) return null;
    return this.crypto.decrypt(
      'safety_alerts',
      {
        ciphertext: row.dismissed_reason_ciphertext,
        iv: row.dismissed_reason_iv,
        tag: row.dismissed_reason_tag,
        keyVersion: row.key_version,
      },
      { tenantId: row.tenant_id, table: 'app_runtime.safety_alerts', recordId: row.id, subjectId: row.student_id, field: 'dismissed_reason' },
    );
  }

  decryptObservation(row: ObservationRow): string {
    return this.crypto.decrypt(
      'safety_alerts',
      { ciphertext: row.note_ciphertext, iv: row.note_iv, tag: row.note_tag, keyVersion: row.key_version ?? 1 },
      { tenantId: row.tenant_id, table: 'app_runtime.safety_observations', recordId: row.id, subjectId: row.student_id, field: 'note' },
    );
  }

  async createSignal(ctx: TenantCtx, input: { studentId: string; source: SignalSource; message?: string | null }): Promise<SignalRow> {
    this.tenantSet.add(ctx.tenantId);
    const id = `sg-${randomUUID()}`;
    const now = new Date().toISOString();
    const enc =
      input.message != null && input.message !== ''
        ? this.crypto.encrypt('safety_alerts', input.message, {
            tenantId: ctx.tenantId,
            table: 'app_runtime.safety_signals',
            recordId: id,
            subjectId: input.studentId,
            field: 'message',
          })
        : null;

    const row: SignalRow = {
      id,
      tenant_id: ctx.tenantId,
      student_id: input.studentId,
      source: input.source,
      message_ciphertext: enc?.ciphertext ?? null,
      message_iv: enc?.iv ?? null,
      message_tag: enc?.tag ?? null,
      key_version: enc?.keyVersion ?? this.crypto.currentVersion,
      created_at: now,
    };
    this.signals.set(this.k(ctx.tenantId, row.id), row);

    if (this.pool) {
      await withTenantConnection(this.pool, ctx, async (c) => {
        await c.query(`INSERT INTO app_runtime.tenant_registry (tenant_code) VALUES ($1) ON CONFLICT (tenant_code) DO NOTHING`, [ctx.tenantId]);
        await c.query(
          `INSERT INTO app_runtime.safety_signals
             (id, tenant_id, student_id, source, message_ciphertext, message_iv, message_tag, key_version, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::timestamptz)`,
          [row.id, row.tenant_id, row.student_id, row.source, row.message_ciphertext, row.message_iv, row.message_tag, row.key_version, row.created_at],
        );
      });
    }
    return row;
  }

  async createAlert(
    ctx: TenantCtx,
    input: {
      signalId: string;
      studentId: string;
      level: SupportLevel;
      source: SignalSource;
      ruleId?: string;
      reason: string;
      dueAt: string;
      contactTarget?: string;
    },
  ): Promise<AlertRow> {
    this.tenantSet.add(ctx.tenantId);
    const id = `al-${randomUUID()}`;
    const now = new Date().toISOString();
    const encReason = this.crypto.encrypt('safety_alerts', input.reason, {
      tenantId: ctx.tenantId,
      table: 'app_runtime.safety_alerts',
      recordId: id,
      subjectId: input.studentId,
      field: 'reason',
    });

    const row: AlertRow = {
      id,
      tenant_id: ctx.tenantId,
      signal_id: input.signalId,
      student_id: input.studentId,
      level: input.level,
      status: 'open',
      source: input.source,
      rule_id: input.ruleId ?? null,
      reason_ciphertext: encReason.ciphertext,
      reason_iv: encReason.iv,
      reason_tag: encReason.tag,
      key_version: encReason.keyVersion,
      due_at: input.dueAt,
      created_at: now,
      contact_target: input.contactTarget ?? null,
    };
    this.alerts.set(this.k(ctx.tenantId, row.id), row);

    if (this.pool) {
      await withTenantConnection(this.pool, ctx, async (c) => {
        await c.query(`INSERT INTO app_runtime.tenant_registry (tenant_code) VALUES ($1) ON CONFLICT (tenant_code) DO NOTHING`, [ctx.tenantId]);
        await c.query(
          `INSERT INTO app_runtime.safety_alerts
             (id, tenant_id, signal_id, student_id, level, status, source, rule_id,
              reason_ciphertext, reason_iv, reason_tag, key_version, due_at, created_at, contact_target)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::timestamptz, $14::timestamptz, $15)`,
          [
            row.id,
            row.tenant_id,
            row.signal_id,
            row.student_id,
            row.level,
            row.status,
            row.source,
            row.rule_id,
            row.reason_ciphertext,
            row.reason_iv,
            row.reason_tag,
            row.key_version,
            row.due_at,
            row.created_at,
            row.contact_target,
          ],
        );
      });
    }
    return row;
  }

  private normalizeAlertRow(row: any): AlertRow {
    return {
      ...row,
      due_at: new Date(row.due_at).toISOString(),
      created_at: new Date(row.created_at).toISOString(),
      acked_at: row.acked_at ? new Date(row.acked_at).toISOString() : undefined,
      upgraded_at: row.upgraded_at ? new Date(row.upgraded_at).toISOString() : undefined,
      contact_target: row.contact_target ?? undefined,
      acked_by: row.acked_by ?? undefined,
      ...(row.case_id ? { case_id: row.case_id } : {}),
    };
  }

  async listAlerts(ctx: TenantCtx, studentIds?: string[], status?: string): Promise<AlertRow[]> {
    if (studentIds && studentIds.length === 0) return [];
    if (!this.pool) {
      return [...this.alerts.values()]
        .filter((x) => x.tenant_id === ctx.tenantId && (!studentIds || studentIds.includes(x.student_id)) && (!status || x.status === status))
        .sort((a, b) => b.created_at.localeCompare(a.created_at));
    }
    return withTenantConnection(this.pool, ctx, async (c) => {
      const r = await c.query(
        `SELECT * FROM app_runtime.safety_alerts
          WHERE tenant_id = $1
            AND ($2::text[] IS NULL OR student_id = ANY($2))
            AND ($3::text IS NULL OR status = $3)
          ORDER BY created_at DESC`,
        [ctx.tenantId, studentIds ?? null, status ?? null],
      );
      return r.rows.map((row) => this.normalizeAlertRow(row));
    });
  }

  async findAlert(ctx: TenantCtx, id: string): Promise<AlertRow | null> {
    if (!this.pool) return this.alerts.get(this.k(ctx.tenantId, id)) ?? null;
    return withTenantConnection(this.pool, ctx, async (c) => {
      const r = await c.query(`SELECT * FROM app_runtime.safety_alerts WHERE tenant_id = $1 AND id = $2`, [ctx.tenantId, id]);
      return r.rows[0] ? this.normalizeAlertRow(r.rows[0]) : null;
    });
  }

  async transitionAlert(
    ctx: TenantCtx,
    row: AlertRow,
    patch: {
      allowedStatuses: AlertStatus[];
      status: AlertStatus;
      level?: SupportLevel;
      ackedBy?: string;
      ackedAt?: string;
      dismissedReason?: string;
      upgradedAt?: string;
      caseId?: string;
    },
  ): Promise<AlertRow | null> {
    const dismissedEnc =
      patch.dismissedReason != null
        ? this.crypto.encrypt('safety_alerts', patch.dismissedReason, {
            tenantId: ctx.tenantId,
            table: 'app_runtime.safety_alerts',
            recordId: row.id,
            subjectId: row.student_id,
            field: 'dismissed_reason',
          })
        : null;

    if (!this.pool) {
      const current = this.alerts.get(this.k(ctx.tenantId, row.id));
      if (!current || current.student_id !== row.student_id || !patch.allowedStatuses.includes(current.status)) return null;
      current.status = patch.status;
      if (patch.level) current.level = patch.level;
      if (patch.ackedBy !== undefined) current.acked_by = patch.ackedBy;
      if (patch.ackedAt !== undefined) current.acked_at = patch.ackedAt;
      if (patch.upgradedAt !== undefined) current.upgraded_at = patch.upgradedAt;
      if (patch.caseId !== undefined) current.case_id = patch.caseId;
      if (dismissedEnc) {
        current.dismissed_reason_ciphertext = dismissedEnc.ciphertext;
        current.dismissed_reason_iv = dismissedEnc.iv;
        current.dismissed_reason_tag = dismissedEnc.tag;
      }
      return { ...current };
    }

    return withTenantConnection(this.pool, ctx, async (c) => {
      const r = await c.query(
        `UPDATE app_runtime.safety_alerts
            SET status = $5,
                level = COALESCE($6, level),
                acked_by = COALESCE($7, acked_by),
                acked_at = COALESCE($8::timestamptz, acked_at),
                dismissed_reason_ciphertext = COALESCE($9, dismissed_reason_ciphertext),
                dismissed_reason_iv = COALESCE($10, dismissed_reason_iv),
                dismissed_reason_tag = COALESCE($11, dismissed_reason_tag),
                upgraded_at = COALESCE($12::timestamptz, upgraded_at),
                case_id = COALESCE($13, case_id)
          WHERE tenant_id = $1 AND id = $2 AND student_id = $3 AND status = ANY($4::text[])
          RETURNING *`,
        [
          ctx.tenantId,
          row.id,
          row.student_id,
          patch.allowedStatuses,
          patch.status,
          patch.level ?? null,
          patch.ackedBy ?? null,
          patch.ackedAt ?? null,
          dismissedEnc?.ciphertext ?? null,
          dismissedEnc?.iv ?? null,
          dismissedEnc?.tag ?? null,
          patch.upgradedAt ?? null,
          patch.caseId ?? null,
        ],
      );
      if (!r.rows[0]) return null;
      const normalized = this.normalizeAlertRow(r.rows[0]);
      this.alerts.set(this.k(ctx.tenantId, row.id), normalized);
      return normalized;
    });
  }

  /**
   * 仅供个案立案原子核销关联预警（Blocker-02）：
   * 强制在 SQL WHERE 锁定 (tenant_id, id, student_id, status IN ('open', 'acked', 'escalated'))，杜绝跨生/跨校静默改写。
   */
  async convertAlertForCase(
    ctx: TenantCtx,
    alertId: string,
    studentId: string,
    caseId: string,
  ): Promise<AlertRow | null> {
    if (!this.pool) {
      const current = this.alerts.get(this.k(ctx.tenantId, alertId));
      if (
        !current ||
        current.tenant_id !== ctx.tenantId ||
        current.student_id !== studentId ||
        !['open', 'acked', 'escalated'].includes(current.status)
      ) {
        return null;
      }
      current.status = 'converted';
      current.case_id = caseId;
      return { ...current };
    }

    return withTenantConnection(this.pool, ctx, async (c) => {
      const r = await c.query(
        `UPDATE app_runtime.safety_alerts
            SET status = 'converted',
                case_id = $4
          WHERE tenant_id = $1
            AND id = $2
            AND student_id = $3
            AND status IN ('open', 'acked', 'escalated')
          RETURNING *`,
        [ctx.tenantId, alertId, studentId, caseId],
      );
      if (!r.rows[0]) return null;
      const normalized = this.normalizeAlertRow(r.rows[0]);
      this.alerts.set(this.k(ctx.tenantId, alertId), normalized);
      return normalized;
    });
  }

  /**
   * P1-02：单条原子条件 SQL 升级超时未确认的 L3 紧急预警，严禁升级 L1/L2 或覆盖教师已确认状态。
   */
  async autoEscalateOverdueL3(ctx: TenantCtx, escalationAfterMs: number): Promise<AlertRow[]> {
    if (!this.pool) {
      const now = Date.now();
      const matched: AlertRow[] = [];
      for (const row of this.alerts.values()) {
        if (
          row.tenant_id === ctx.tenantId &&
          row.level === 'L3' &&
          row.status === 'open' &&
          !row.upgraded_at &&
          now - Date.parse(row.created_at) >= escalationAfterMs
        ) {
          row.status = 'escalated';
          row.upgraded_at = new Date(now).toISOString();
          matched.push({ ...row });
        }
      }
      return matched;
    }

    return withTenantConnection(this.pool, ctx, async (c) => {
      const r = await c.query(
        `UPDATE app_runtime.safety_alerts
            SET status = 'escalated',
                upgraded_at = now()
          WHERE tenant_id = $1
            AND level = 'L3'
            AND status = 'open'
            AND upgraded_at IS NULL
            AND created_at <= now() - ($2 * interval '1 millisecond')
          RETURNING *`,
        [ctx.tenantId, escalationAfterMs],
      );
      return r.rows.map((row) => {
        const normalized = this.normalizeAlertRow(row);
        this.alerts.set(this.k(ctx.tenantId, normalized.id), normalized);
        return normalized;
      });
    });
  }

  async listOverdueL3ForSupervision(ctx: TenantCtx, supervisionAfterMs: number): Promise<AlertRow[]> {
    if (!this.pool) {
      const now = Date.now();
      return [...this.alerts.values()].filter(
        (row) =>
          row.tenant_id === ctx.tenantId &&
          row.level === 'L3' &&
          (row.status === 'open' || row.status === 'escalated') &&
          now - Date.parse(row.created_at) >= supervisionAfterMs,
      );
    }
    return withTenantConnection(this.pool, ctx, async (c) => {
      const r = await c.query(
        `SELECT * FROM app_runtime.safety_alerts
          WHERE tenant_id = $1
            AND level = 'L3'
            AND status IN ('open', 'escalated')
            AND created_at <= now() - ($2 * interval '1 millisecond')`,
        [ctx.tenantId, supervisionAfterMs],
      );
      return r.rows.map((row) => this.normalizeAlertRow(row));
    });
  }

  async addSupervisionIdempotent(
    ctx: TenantCtx,
    alertId: string,
    schoolName: string,
    reason = '1 条需重点支持的提醒超过确认时限',
  ): Promise<SupervisionRow | null> {
    const today = new Date().toISOString().slice(0, 10);
    if (!this.pool) {
      if (this.supervision.some((x) => x.tenant_id === ctx.tenantId && x.alert_id === alertId)) return null;
      const row: SupervisionRow = {
        id: `sup-${randomUUID()}`,
        tenant_id: ctx.tenantId,
        alert_id: alertId,
        school_name: schoolName,
        kind: 'overdue_alert',
        detail: reason,
        reason,
        since: today,
        status: 'open',
        created_at: new Date().toISOString(),
      };
      this.supervision.push(row);
      return row;
    }

    return withTenantConnection(this.pool, ctx, async (c) => {
      const r = await c.query(
        `INSERT INTO app_runtime.safety_supervisions
           (id, tenant_id, alert_id, school_name, kind, detail, reason, since, status, created_at)
         VALUES ($1, $2, $3, $4, 'overdue_alert', $5, $5, CURRENT_DATE, 'open', now())
         ON CONFLICT (tenant_id, alert_id) DO NOTHING
         RETURNING id, tenant_id, alert_id, school_name, kind, detail, reason, to_char(since, 'YYYY-MM-DD') AS since, status, created_at`,
        [`sup-${randomUUID()}`, ctx.tenantId, alertId, schoolName, reason],
      );
      if (!r.rows[0]) return null;
      return {
        ...r.rows[0],
        created_at: new Date(r.rows[0].created_at).toISOString(),
      };
    });
  }

  async listSupervisions(ctx: TenantCtx): Promise<SupervisionRow[]> {
    await this.ensureRules(ctx);
    if (!this.pool) return this.supervision.filter((x) => x.tenant_id === ctx.tenantId);
    return withTenantConnection(this.pool, ctx, async (c) => {
      const r = await c.query(
        `SELECT id, tenant_id, alert_id, school_name, kind, detail, reason,
                to_char(since, 'YYYY-MM-DD') AS since, status, created_at
           FROM app_runtime.safety_supervisions
          WHERE tenant_id = $1
          ORDER BY created_at ASC`,
        [ctx.tenantId],
      );
      return r.rows.map((row) => ({
        ...row,
        created_at: new Date(row.created_at).toISOString(),
      }));
    });
  }

  async addDelivery(ctx: TenantCtx, input: Omit<DeliveryRow, 'id' | 'created_at' | 'tenant_id'>): Promise<DeliveryRow> {
    const row: DeliveryRow = {
      ...input,
      id: `dl-${randomUUID()}`,
      tenant_id: ctx.tenantId,
      created_at: new Date().toISOString(),
    };
    this.deliveries.push(row);
    if (this.pool) {
      await withTenantConnection(this.pool, ctx, async (c) => {
        await c.query(
          `INSERT INTO app_runtime.safety_deliveries (id, tenant_id, alert_id, role, channel, status, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7::timestamptz)`,
          [row.id, row.tenant_id, row.alert_id, row.role, row.channel, row.status, row.created_at],
        );
      });
    }
    return row;
  }

  async deliveriesFor(ctx: TenantCtx, alertId: string): Promise<DeliveryRow[]> {
    if (!this.pool) return this.deliveries.filter((x) => x.tenant_id === ctx.tenantId && x.alert_id === alertId);
    return withTenantConnection(this.pool, ctx, async (c) => {
      const r = await c.query<DeliveryRow>(
        `SELECT * FROM app_runtime.safety_deliveries WHERE tenant_id = $1 AND alert_id = $2 ORDER BY created_at`,
        [ctx.tenantId, alertId],
      );
      return r.rows;
    });
  }

  async addObservation(
    ctx: TenantCtx,
    input: Omit<ObservationRow, 'id' | 'tenant_id' | 'created_at' | 'note_ciphertext' | 'note_iv' | 'note_tag' | 'key_version'> & { note: string },
  ): Promise<ObservationRow> {
    const id = `ob-${randomUUID()}`;
    const encrypted = this.crypto.encrypt('safety_alerts', input.note, {
      tenantId: ctx.tenantId,
      table: 'app_runtime.safety_observations',
      recordId: id,
      subjectId: input.student_id,
      field: 'note',
    });
    const row: ObservationRow = {
      id,
      tenant_id: ctx.tenantId,
      student_id: input.student_id,
      scene: input.scene,
      dimensions: input.dimensions,
      note_ciphertext: encrypted.ciphertext,
      note_iv: encrypted.iv,
      note_tag: encrypted.tag,
      key_version: encrypted.keyVersion,
      next_step: input.next_step,
      teacher_name: input.teacher_name,
      created_at: new Date().toISOString(),
    };
    this.observations.set(this.k(ctx.tenantId, row.id), row);
    if (this.pool) {
      await withTenantConnection(this.pool, ctx, async (c) => {
        await c.query(
          `INSERT INTO app_runtime.safety_observations
             (id, tenant_id, student_id, scene, dimensions, note_ciphertext, note_iv, note_tag, key_version, next_step, teacher_name, created_at)
           VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9, $10, $11, $12::timestamptz)`,
          [
            row.id,
            row.tenant_id,
            row.student_id,
            row.scene,
            JSON.stringify(row.dimensions),
            row.note_ciphertext,
            row.note_iv,
            row.note_tag,
            row.key_version,
            row.next_step,
            row.teacher_name,
            row.created_at,
          ],
        );
      });
    }
    return row;
  }

  async listObservations(ctx: TenantCtx, studentId?: string): Promise<ObservationRow[]> {
    await this.ensureRules(ctx);
    if (!this.pool) {
      return [...this.observations.values()]
        .filter((x) => x.tenant_id === ctx.tenantId && (!studentId || x.student_id === studentId))
        .sort((a, b) => b.created_at.localeCompare(a.created_at));
    }
    return withTenantConnection(this.pool, ctx, async (c) => {
      const result = await c.query(
        `SELECT * FROM app_runtime.safety_observations
          WHERE tenant_id = $1 AND ($2::text IS NULL OR student_id = $2)
          ORDER BY created_at DESC`,
        [ctx.tenantId, studentId ?? null],
      );
      return (result.rows as any[]).map((row) => ({
        ...row,
        created_at: new Date(row.created_at).toISOString(),
        dimensions: Array.isArray(row.dimensions) ? row.dimensions : JSON.parse(String(row.dimensions)),
      }));
    });
  }

  async listRules(ctx: TenantCtx): Promise<RuleRow[]> {
    await this.ensureRules(ctx);
    if (!this.pool) return [...this.rules.values()].filter((x) => x.tenant_id === ctx.tenantId);
    return withTenantConnection(this.pool, ctx, async (c) => {
      const r = await c.query<RuleRow>(`SELECT * FROM app_runtime.safety_rules WHERE tenant_id = $1 ORDER BY id`, [ctx.tenantId]);
      return r.rows;
    });
  }

  async findRule(ctx: TenantCtx, id: string): Promise<RuleRow | null> {
    await this.ensureRules(ctx);
    if (!this.pool) return this.rules.get(this.k(ctx.tenantId, id)) ?? null;
    return withTenantConnection(this.pool, ctx, async (c) => {
      const r = await c.query<RuleRow>(`SELECT * FROM app_runtime.safety_rules WHERE tenant_id = $1 AND id = $2`, [ctx.tenantId, id]);
      return r.rows[0] ?? null;
    });
  }

  async updateRule(ctx: TenantCtx, id: string, enabled: boolean): Promise<RuleRow | null> {
    await this.ensureRules(ctx);
    if (this.pool) {
      return withTenantConnection(this.pool, ctx, async (c) => {
        const r = await c.query<RuleRow>(
          `UPDATE app_runtime.safety_rules SET enabled = $3 WHERE tenant_id = $1 AND id = $2 RETURNING *`,
          [ctx.tenantId, id, enabled],
        );
        const row = r.rows[0] ?? null;
        if (row) this.rules.set(this.k(ctx.tenantId, id), row);
        return row;
      });
    }
    const row = this.rules.get(this.k(ctx.tenantId, id)) ?? null;
    if (row) row.enabled = enabled;
    return row ? { ...row } : null;
  }

  async incrementRuleHit(ctx: TenantCtx, ruleId: string): Promise<void> {
    await this.ensureRules(ctx);
    const mem = this.rules.get(this.k(ctx.tenantId, ruleId));
    if (mem) mem.hits_30d += 1;
    if (this.pool) {
      await withTenantConnection(this.pool, ctx, async (c) => {
        await c.query(`UPDATE app_runtime.safety_rules SET hits_30d = hits_30d + 1 WHERE tenant_id = $1 AND id = $2`, [ctx.tenantId, ruleId]);
      });
    }
  }

  async incrementRuleDismissed(ctx: TenantCtx, ruleId: string): Promise<void> {
    await this.ensureRules(ctx);
    const mem = this.rules.get(this.k(ctx.tenantId, ruleId));
    if (mem) mem.dismissed_30d += 1;
    if (this.pool) {
      await withTenantConnection(this.pool, ctx, async (c) => {
        await c.query(`UPDATE app_runtime.safety_rules SET dismissed_30d = dismissed_30d + 1 WHERE tenant_id = $1 AND id = $2`, [ctx.tenantId, ruleId]);
      });
    }
  }

  async hasRecentRuleAlert(ctx: TenantCtx, studentId: string, source: SignalSource, withinMs: number): Promise<boolean> {
    if (!this.pool) {
      const cutoff = Date.now() - withinMs;
      return [...this.alerts.values()].some(
        (a) => a.tenant_id === ctx.tenantId && a.student_id === studentId && a.source === source && Date.parse(a.created_at) >= cutoff,
      );
    }
    return withTenantConnection(this.pool, ctx, async (c) => {
      const r = await c.query(
        `SELECT 1 FROM app_runtime.safety_alerts
          WHERE tenant_id = $1 AND student_id = $2 AND source = $3
            AND created_at >= now() - ($4 * interval '1 millisecond')
          LIMIT 1`,
        [ctx.tenantId, studentId, source, withinMs],
      );
      return (r.rowCount ?? 0) > 0;
    });
  }

  async hasActiveL3Alert(ctx: TenantCtx, studentId: string): Promise<boolean> {
    if (!this.pool) {
      return [...this.alerts.values()].some(
        (a) => a.tenant_id === ctx.tenantId && a.student_id === studentId && a.level === 'L3' && a.status !== 'dismissed',
      );
    }
    return withTenantConnection(this.pool, ctx, async (c) => {
      const r = await c.query(
        `SELECT 1 FROM app_runtime.safety_alerts
          WHERE tenant_id = $1 AND student_id = $2 AND level = 'L3' AND status <> 'dismissed'
          LIMIT 1`,
        [ctx.tenantId, studentId],
      );
      return (r.rowCount ?? 0) > 0;
    });
  }

  async activeTenants(): Promise<string[]> {
    const out = new Set<string>(this.tenantSet);
    if (this.pool) {
      const r = await this.pool.query<{ tenant_code: string }>(`SELECT tenant_code FROM app_runtime.tenant_registry`);
      for (const row of r.rows) out.add(row.tenant_code);
    }
    return [...out];
  }
}
