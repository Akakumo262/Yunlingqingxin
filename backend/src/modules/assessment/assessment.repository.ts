import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { fixtures } from '@yunling/contracts/dist/mock';
import { withTenantConnection, type TenantCtx } from '../../infra/db';

export type AssessmentRow = { id: string; tenant_id: string; student_id: string; instrument_id: string; submitted: boolean; answers_ciphertext?: string|null; answers_iv?: string|null; answers_tag?: string|null; score_ciphertext?: string|null; score_iv?: string|null; score_tag?: string|null; report_ciphertext?: string|null; report_iv?: string|null; report_tag?: string|null; created_at: string };
export type AssessmentInstrument = typeof fixtures.INSTRUMENTS[number];

export class AssessmentRepository {
  private readonly sessions = new Map<string, AssessmentRow>();
  private readonly alerts: { tenant_id: string; student_id: string; session_id: string; source: string; level: string; created_at: string }[] = [];
  private readonly key: Buffer;
  constructor(private readonly pool: Pool | null, encryptionKey = 'local-development-data-key-change-me') { this.key = createHash('sha256').update(encryptionKey).digest(); }
  async ensureInstruments(ctx: TenantCtx) { if (!this.pool) return; await withTenantConnection(this.pool, ctx, async c => { for (const i of fixtures.INSTRUMENTS as any[]) await c.query(`INSERT INTO app_runtime.assessment_instruments(id,tenant_id,code,name,kind,minutes,item_count) VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (tenant_id,id) DO NOTHING`, [i.id,ctx.tenantId,i.code,i.name,i.kind,i.minutes,i.items.length]); }); }
  private k(t: string, id: string) { return `${t}:${id}`; }
  encrypt(value: string) { const iv = randomBytes(12); const c = createCipheriv('aes-256-gcm', this.key, iv); return { ciphertext: Buffer.concat([c.update(value, 'utf8'), c.final()]).toString('base64'), iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64') }; }
  decrypt(ciphertext: string, iv: string, tag: string) { const d = createDecipheriv('aes-256-gcm', this.key, Buffer.from(iv, 'base64')); d.setAuthTag(Buffer.from(tag, 'base64')); return Buffer.concat([d.update(Buffer.from(ciphertext, 'base64')), d.final()]).toString('utf8'); }
  async insertSession(ctx: TenantCtx, studentId: string, instrumentId: string) {
    const row: AssessmentRow = { id: `as-${randomUUID()}`, tenant_id: ctx.tenantId, student_id: studentId, instrument_id: instrumentId, submitted: false, created_at: new Date().toISOString() };
    if (!this.pool) { this.sessions.set(this.k(ctx.tenantId, row.id), row); return row; }
    return withTenantConnection(this.pool, ctx, async c => { await c.query(`INSERT INTO app_runtime.assessment_instruments(id,tenant_id,code,name,kind,minutes,item_count) VALUES($1,$2,$1,$1,'development',1,1) ON CONFLICT (tenant_id,id) DO NOTHING`, [instrumentId,ctx.tenantId]); return (await c.query<AssessmentRow>(`INSERT INTO app_runtime.assessment_sessions(id,tenant_id,student_id,instrument_id,submitted,created_at) VALUES($1,$2,$3,$4,false,$5) RETURNING *`, [row.id, row.tenant_id, row.student_id, row.instrument_id, row.created_at])).rows[0]; });
  }
  async findSession(ctx: TenantCtx, id: string) { if (!this.pool) return this.sessions.get(this.k(ctx.tenantId, id)) ?? null; return withTenantConnection(this.pool, ctx, async c => (await c.query<AssessmentRow>('SELECT * FROM app_runtime.assessment_sessions WHERE tenant_id=$1 AND id=$2',[ctx.tenantId,id])).rows[0] ?? null); }
  async submit(ctx: TenantCtx, row: AssessmentRow, answers: (number|null)[], score: number, report: object) {
    const a = this.encrypt(JSON.stringify(answers)), s = this.encrypt(String(score)), r = this.encrypt(JSON.stringify(report));
    const next = { ...row, submitted: true, answers_ciphertext:a.ciphertext, answers_iv:a.iv, answers_tag:a.tag, score_ciphertext:s.ciphertext, score_iv:s.iv, score_tag:s.tag, report_ciphertext:r.ciphertext, report_iv:r.iv, report_tag:r.tag };
    if (!this.pool) { this.sessions.set(this.k(ctx.tenantId,row.id), next); return next; }
    return withTenantConnection(this.pool, ctx, async c => (await c.query<AssessmentRow>(`UPDATE app_runtime.assessment_sessions SET submitted=true,answers_ciphertext=$3,answers_iv=$4,answers_tag=$5,score_ciphertext=$6,score_iv=$7,score_tag=$8,report_ciphertext=$9,report_iv=$10,report_tag=$11 WHERE tenant_id=$1 AND id=$2 RETURNING *`, [ctx.tenantId,row.id,a.ciphertext,a.iv,a.tag,s.ciphertext,s.iv,s.tag,r.ciphertext,r.iv,r.tag])).rows[0]);
  }
  async list(ctx: TenantCtx, studentId: string) { if (!this.pool) return [...this.sessions.values()].filter(x=>x.tenant_id===ctx.tenantId&&x.student_id===studentId&&x.submitted); return withTenantConnection(this.pool,ctx,async c=>(await c.query<AssessmentRow>('SELECT * FROM app_runtime.assessment_sessions WHERE tenant_id=$1 AND student_id=$2 AND submitted=true ORDER BY created_at DESC',[ctx.tenantId,studentId])).rows); }
  async all(ctx: TenantCtx) { if (!this.pool) return [...this.sessions.values()].filter(x=>x.tenant_id===ctx.tenantId&&x.submitted); return withTenantConnection(this.pool,ctx,async c=>(await c.query<AssessmentRow>('SELECT * FROM app_runtime.assessment_sessions WHERE tenant_id=$1 AND submitted=true ORDER BY created_at DESC',[ctx.tenantId])).rows); }
  async addRuleEvent(ctx: TenantCtx, studentId: string, sessionId: string) { const x={tenant_id:ctx.tenantId,student_id:studentId,session_id:sessionId,source:'assessment_rule',level:'L1',created_at:new Date().toISOString()}; this.alerts.push(x); if(this.pool) await withTenantConnection(this.pool,ctx,c=>c.query(`INSERT INTO app_runtime.assessment_rule_events(tenant_id,student_id,session_id,source,level) VALUES($1,$2,$3,$4,$5)`,[ctx.tenantId,studentId,sessionId,x.source,x.level]).then(()=>undefined)); }
  ruleEvents() { return this.alerts.slice(); }
}
