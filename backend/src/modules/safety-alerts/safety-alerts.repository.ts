import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { withTenantConnection, type TenantCtx } from '../../infra/db';
export type { TenantCtx } from '../../infra/db';

export type SupportLevel = 'L0' | 'L1' | 'L2' | 'L3';
export type AlertStatus = 'open' | 'acked' | 'escalated' | 'converted' | 'dismissed';
export type SignalSource = 'one_click_help' | 'check_in_rule' | 'assessment_rule' | 'teacher_observation' | 'ai_guardrail';
export type Channel = 'in_app' | 'sms' | 'phone' | 'wechat';
export interface SignalRow { id: string; tenant_id: string; student_id: string; source: SignalSource; message: string | null; created_at: string; }
export interface AlertRow { id: string; tenant_id: string; signal_id: string; student_id: string; level: SupportLevel; status: AlertStatus; source: SignalSource; reason: string; due_at: string; created_at: string; contact_target?: string; acked_by?: string; acked_at?: string; dismissed_reason?: string; upgraded_at?: string; }
export interface DeliveryRow { id: string; tenant_id: string; alert_id: string; role: string; channel: Channel; status: 'sent' | 'calling' | 'failed'; created_at: string; }
export interface ObservationRow { id: string; tenant_id: string; student_id: string; scene: string; dimensions: string[]; note_ciphertext: string; note_iv: string; note_tag: string; next_step: string; teacher_name: string; created_at: string; }
export interface RuleRow { id: string; tenant_id: string; name: string; description: string; source: SignalSource; level: SupportLevel; enabled: boolean; hits_30d: number; dismissed_30d: number; }
export interface SupervisionRow { id: string; tenant_id: string; alert_id: string; reason: string; created_at: string; }

export class SafetyAlertsRepository {
  private readonly signals = new Map<string, SignalRow>();
  private readonly alerts = new Map<string, AlertRow>();
  private readonly deliveries: DeliveryRow[] = [];
  private readonly observations = new Map<string, ObservationRow>();
  private readonly rules = new Map<string, RuleRow>();
  private readonly supervision: SupervisionRow[] = [];
  private readonly key: Buffer;
  constructor(private readonly pool: Pool | null, encryptionKey = 'local-development-data-key-change-me') {
    this.key = createHash('sha256').update(encryptionKey).digest();
    const seeds: Array<[string, string, SignalSource, SupportLevel, boolean]> = [
      ['rr1', '学生主动求助', 'one_click_help', 'L3', true], ['rr2', '助手安全表达', 'ai_guardrail', 'L3', true],
      ['rr3', '连续多次心情偏低', 'check_in_rule', 'L1', true], ['rr4', '状态问卷结果偏低', 'assessment_rule', 'L1', true],
      ['rr5', '班主任请心理老师接手', 'teacher_observation', 'L1', true], ['rr6', '教师主动上报', 'teacher_observation', 'L1', true],
      ['rr7', '长时间没有记录', 'check_in_rule', 'L0', false],
    ];
    for (const [id, name, source, level, enabled] of seeds) this.rules.set(this.k('tenant-demo', id), { id, tenant_id: 'tenant-demo', name, description: `${name}触发后通知相关老师`, source, level, enabled, hits_30d: 0, dismissed_30d: 0 });
  }
  private k(tenant: string, id: string) { return `${tenant}:${id}`; }
  encrypt(value: string) { const iv = randomBytes(12); const cipher = createCipheriv('aes-256-gcm', this.key, iv); return { ciphertext: Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]).toString('base64'), iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64') }; }
  decrypt(ciphertext: string, iv: string, tag: string) { const decipher = createDecipheriv('aes-256-gcm', this.key, Buffer.from(iv, 'base64')); decipher.setAuthTag(Buffer.from(tag, 'base64')); return Buffer.concat([decipher.update(Buffer.from(ciphertext, 'base64')), decipher.final()]).toString('utf8'); }
  private async pg<T>(ctx: TenantCtx, fn: (client: any) => Promise<T>) { if (!this.pool) return undefined as T; return withTenantConnection(this.pool, ctx, fn); }
  async createSignal(ctx: TenantCtx, input: { studentId: string; source: SignalSource; message?: string | null }) {
    const now = new Date().toISOString(); const row: SignalRow = { id: `sg-${randomUUID()}`, tenant_id: ctx.tenantId, student_id: input.studentId, source: input.source, message: input.message ?? null, created_at: now }; this.signals.set(this.k(ctx.tenantId, row.id), row);
    await this.pg(ctx, c => c.query(`INSERT INTO app_runtime.safety_signals(id,tenant_id,student_id,source,message,created_at) VALUES($1,$2,$3,$4,$5,$6)`, [row.id, row.tenant_id, row.student_id, row.source, row.message, row.created_at]).then(() => undefined)); return row;
  }
  async createAlert(ctx: TenantCtx, input: { signalId: string; studentId: string; level: SupportLevel; source: SignalSource; reason: string; dueAt: string; contactTarget?: string }) {
    const now = new Date().toISOString(); const row: AlertRow = { id: `al-${randomUUID()}`, tenant_id: ctx.tenantId, signal_id: input.signalId, student_id: input.studentId, level: input.level, status: 'open', source: input.source, reason: input.reason, due_at: input.dueAt, created_at: now, contact_target: input.contactTarget }; this.alerts.set(this.k(ctx.tenantId, row.id), row);
    await this.pg(ctx, c => c.query(`INSERT INTO app_runtime.safety_alerts(id,tenant_id,signal_id,student_id,level,status,source,reason,due_at,created_at,contact_target) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`, [row.id,row.tenant_id,row.signal_id,row.student_id,row.level,row.status,row.source,row.reason,row.due_at,row.created_at,row.contact_target ?? null]).then(() => undefined)); return row;
  }
  async listAlerts(ctx: TenantCtx, studentIds?: string[], status?: string) { if (!this.pool) return [...this.alerts.values()].filter(x => x.tenant_id === ctx.tenantId && (!studentIds || studentIds.includes(x.student_id)) && (!status || x.status === status)).sort((a,b) => b.created_at.localeCompare(a.created_at)); return this.pg(ctx, async c => ((await c.query('SELECT * FROM app_runtime.safety_alerts WHERE tenant_id=$1 AND ($2::text[] IS NULL OR student_id=ANY($2)) AND ($3::text IS NULL OR status=$3) ORDER BY created_at DESC',[ctx.tenantId,studentIds?.length ? studentIds : null,status ?? null])) as { rows: AlertRow[] }).rows) ?? []; }
  async findAlert(ctx: TenantCtx, id: string) { if (!this.pool) return this.alerts.get(this.k(ctx.tenantId,id)) ?? null; return this.pg(ctx, async c => ((await c.query('SELECT * FROM app_runtime.safety_alerts WHERE tenant_id=$1 AND id=$2',[ctx.tenantId,id])) as { rows: AlertRow[] }).rows[0] ?? null) ?? null; }
  async updateAlert(ctx: TenantCtx, row: AlertRow) { this.alerts.set(this.k(ctx.tenantId,row.id),row); await this.pg(ctx,c=>c.query(`UPDATE app_runtime.safety_alerts SET level=$3,status=$4,acked_by=$5,acked_at=$6,dismissed_reason=$7,upgraded_at=$8 WHERE tenant_id=$1 AND id=$2`,[ctx.tenantId,row.id,row.level,row.status,row.acked_by ?? null,row.acked_at ?? null,row.dismissed_reason ?? null,row.upgraded_at ?? null]).then(()=>undefined)); return row; }
  async addDelivery(ctx: TenantCtx, input: Omit<DeliveryRow,'id'|'created_at'|'tenant_id'>) { const row: DeliveryRow={...input,id:`dl-${randomUUID()}`,tenant_id:ctx.tenantId,created_at:new Date().toISOString()}; this.deliveries.push(row); await this.pg(ctx,c=>c.query(`INSERT INTO app_runtime.safety_deliveries(id,tenant_id,alert_id,role,channel,status,created_at) VALUES($1,$2,$3,$4,$5,$6,$7)`,[row.id,row.tenant_id,row.alert_id,row.role,row.channel,row.status,row.created_at]).then(()=>undefined)); return row; }
  async deliveriesFor(ctx: TenantCtx, alertId: string) {
    if (!this.pool) return this.deliveries.filter(x=>x.tenant_id===ctx.tenantId&&x.alert_id===alertId);
    return this.pg(ctx, async c => ((await c.query('SELECT * FROM app_runtime.safety_deliveries WHERE tenant_id=$1 AND alert_id=$2 ORDER BY created_at',[ctx.tenantId, alertId])) as { rows: DeliveryRow[] }).rows) ?? [];
  }
  async addObservation(ctx: TenantCtx, input: Omit<ObservationRow,'id'|'tenant_id'|'created_at'|'note_ciphertext'|'note_iv'|'note_tag'> & { note: string }) { const encrypted=this.encrypt(input.note); const row: ObservationRow={...input,id:`ob-${randomUUID()}`,tenant_id:ctx.tenantId,created_at:new Date().toISOString(),note_ciphertext:encrypted.ciphertext,note_iv:encrypted.iv,note_tag:encrypted.tag}; this.observations.set(this.k(ctx.tenantId,row.id),row); await this.pg(ctx,c=>c.query(`INSERT INTO app_runtime.safety_observations(id,tenant_id,student_id,scene,dimensions,note_ciphertext,note_iv,note_tag,next_step,teacher_name,created_at) VALUES($1,$2,$3,$4,$5::jsonb,$6,$7,$8,$9,$10,$11)`,[row.id,row.tenant_id,row.student_id,row.scene,JSON.stringify(row.dimensions),row.note_ciphertext,row.note_iv,row.note_tag,row.next_step,row.teacher_name,row.created_at]).then(()=>undefined)); return row; }
  listObservations(ctx: TenantCtx, studentId?: string) {
    if (!this.pool) return [...this.observations.values()].filter(x=>x.tenant_id===ctx.tenantId&&(!studentId||x.student_id===studentId)).sort((a,b)=>b.created_at.localeCompare(a.created_at));
    return this.pg(ctx, async c => {
      const result = await c.query('SELECT * FROM app_runtime.safety_observations WHERE tenant_id=$1 AND ($2::text IS NULL OR student_id=$2) ORDER BY created_at DESC',[ctx.tenantId,studentId ?? null]);
      return (result.rows as ObservationRow[]).map(row => ({ ...row, dimensions: Array.isArray(row.dimensions) ? row.dimensions : JSON.parse(String(row.dimensions)) }));
    }) ?? [];
  }
  decryptObservation(row: ObservationRow) { return this.decrypt(row.note_ciphertext,row.note_iv,row.note_tag); }
  listRules(ctx: TenantCtx) {
    if (!this.pool) return [...this.rules.values()].filter(x=>x.tenant_id===ctx.tenantId);
    return this.pg(ctx, async c => ((await c.query('SELECT * FROM app_runtime.safety_rules WHERE tenant_id=$1 ORDER BY id',[ctx.tenantId])) as { rows: RuleRow[] }).rows) ?? [];
  }
  async updateRule(ctx: TenantCtx,id:string,enabled:boolean) {
    if (this.pool) {
      const row = await this.pg(ctx, async c => ((await c.query('UPDATE app_runtime.safety_rules SET enabled=$3 WHERE tenant_id=$1 AND id=$2 RETURNING *',[ctx.tenantId,id,enabled])) as { rows: RuleRow[] }).rows[0] ?? null);
      if (row) this.rules.set(this.k(ctx.tenantId,id), row);
      return row;
    }
    const row=this.rules.get(this.k(ctx.tenantId,id)) ?? null;
    if(row) row.enabled=enabled;
    return row;
  }
  async addSupervision(ctx: TenantCtx, alertId: string, reason: string) { const row={id:`sup-${randomUUID()}`,tenant_id:ctx.tenantId,alert_id:alertId,reason,created_at:new Date().toISOString()}; this.supervision.push(row); await this.pg(ctx,c=>c.query(`INSERT INTO app_runtime.safety_supervisions(id,tenant_id,alert_id,reason,created_at) VALUES($1,$2,$3,$4,$5)`,[row.id,row.tenant_id,row.alert_id,row.reason,row.created_at]).then(()=>undefined)); return row; }
  async listSupervisions(ctx: TenantCtx) {
    if (!this.pool) return this.supervision.filter(x=>x.tenant_id===ctx.tenantId);
    return this.pg(ctx, async c => ((await c.query('SELECT * FROM app_runtime.safety_supervisions WHERE tenant_id=$1 ORDER BY created_at',[ctx.tenantId])) as { rows: SupervisionRow[] }).rows) ?? [];
  }
  knownTenants() { return [...new Set(['tenant-demo', ...[...this.alerts.values()].map(x => x.tenant_id)])]; }
}
