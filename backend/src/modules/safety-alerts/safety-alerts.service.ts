import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { fixtures } from '@yunling/contracts/dist/mock';
import { AlertDismissReq, ObservationCreateReq, RiskRuleUpdateReq, SignalCreateReq, type AlertItem, type ClassBoard, type HelpRequest, type ObservationItem, type StudentCard } from '@yunling/contracts';
import { Purpose, Role } from '@yunling/contracts';
import type { AuditService } from '../../common/audit';
import { SafetyAlertsRepository, type AlertRow, type Channel, type SignalSource, type SupportLevel, type TenantCtx } from './safety-alerts.repository';

type Req = { purpose?: string; params: Record<string,string>; query: Record<string,unknown>; body?: unknown };
type Resp = { status: number; body: unknown };
type User = (typeof fixtures.USERS)[number];
export interface SafetySchedulerOptions { escalationAfterMs?: number; supervisionAfterMs?: number; intervalMs?: number; }
const err = (status:number, code:string, title:string): Resp => ({ status, body: { type:`https://errors.yunling.local/${code.toLowerCase()}`, title, status, code, request_id:`req-${Date.now()}` } });
const classId = fixtures.CLASS_ID;
const className = fixtures.CLASS_NAME;

@Injectable()
export class SafetyAlertsService implements OnModuleDestroy {
  private readonly timer: NodeJS.Timeout | null;
  private readonly escalationAfterMs: number;
  private readonly supervisionAfterMs: number;
  private readonly intervalMs: number;
  constructor(private readonly repo: SafetyAlertsRepository, private readonly auditService?: AuditService, options: SafetySchedulerOptions = {}) {
    this.escalationAfterMs = options.escalationAfterMs ?? 30 * 60 * 1000;
    this.supervisionAfterMs = options.supervisionAfterMs ?? 60 * 60 * 1000;
    this.intervalMs = options.intervalMs ?? Math.min(this.escalationAfterMs, 60 * 1000);
    this.timer = setInterval(() => { void this.processTimeouts().catch(() => undefined); }, this.intervalMs);
    this.timer.unref?.();
  }
  stop() { if (this.timer) clearInterval(this.timer); }
  onModuleDestroy() { this.stop(); }
  private user(account?: string) { return fixtures.USERS.find(x => x.account === account); }
  private ctx(u: User): TenantCtx { return { tenantId: u.tenant_id, userId: u.id, studentId: u.student_id }; }
  private brief(studentId: string) { const index = Number(studentId.replace(/^s/,'')) - 1; return { id: studentId, name: fixtures.STUDENT_NAMES[index] ?? studentId, class_name: className }; }
  private studentExists(studentId: string) { const index = Number(studentId.replace(/^s/,'')) - 1; return /^s\d+$/.test(studentId) && index >= 0 && index < fixtures.STUDENT_NAMES.length; }
  private access(account: string|undefined, roles: string[], purpose?: string, requiredPurpose?: string) { const u=this.user(account); if(!u) return { error:err(401,'UNAUTHENTICATED','Not authenticated') }; if(!roles.some(role=>u.roles.includes(role as any))) return { error:err(403,'FORBIDDEN','Forbidden') }; if(requiredPurpose && (purpose!==requiredPurpose || !u.purposes.includes(requiredPurpose as any))) return { error:err(403,'PURPOSE_DENIED','Purpose denied') }; return { u }; }
  private async audit(u: User, action: string, id?: string, detail?: unknown) { await this.auditService?.recordPersistent({ action, resourceType:'safety_alert', resourceId:id, result:'allow' }, { tenantId:u.tenant_id, account:u.account, detail }); }
  private recipients(level: SupportLevel): Array<{role:string; channel:Channel}> { const out:Array<{role:string;channel:Channel}>=[{role:Role.headTeacher,channel:'in_app'}]; if(level==='L2'||level==='L3') out.push({role:Role.psychologist,channel:'in_app'}); if(level==='L3') out.push({role:Role.schoolLeader,channel:'sms'},{role:Role.guardian,channel:'wechat'}); return out; }
  private alertOut(row: AlertRow, ctx: TenantCtx): AlertItem { const result: AlertItem = { id:row.id, level:row.level, status:row.status, source:row.source, student:this.brief(row.student_id), reason:row.reason, due_at:row.due_at, created_at:row.created_at }; if(row.acked_by) { const u=fixtures.USERS.find(x=>x.id===row.acked_by); result.acked_by_name=u?.name ?? row.acked_by; } if(row.acked_at) result.acked_at=row.acked_at; return result; }
  private noLevelNext() { return '已通知老师，老师会在15分钟内联系你。'; }
  async handle(name: string, req: Req, account?: string): Promise<Resp> {
    const purpose = req.purpose;
    if(name==='signalCreate') {
      const a=this.access(account,[Role.student,Role.headTeacher,Role.psychologist,Role.schoolLeader],purpose,Purpose.crisis); if(a.error) return a.error; const u=a.u; const parsed=SignalCreateReq.safeParse(req.body ?? {}); if(!parsed.success) return err(422,'VALIDATION_FAILED','Invalid request'); const input=parsed.data; const studentId=u.roles.includes(Role.student) ? u.student_id! : input.student_id; if(!studentId) return err(422,'VALIDATION_FAILED','Student required');
      const urgent=input.source==='one_click_help'||input.source==='ai_guardrail'; const signal=await this.repo.createSignal(this.ctx(u),{studentId,source:input.source as SignalSource,message:input.message}); const alert=await this.repo.createAlert(this.ctx(u),{signalId:signal.id,studentId,source:input.source as SignalSource,level:urgent?'L3':'L1',reason:urgent?'学生主动求助':(input.message ?? '教师上报'),dueAt:new Date(Date.now()+(urgent?15:24*60)*60*1000).toISOString(),contactTarget:input.contact_preference?.[0]}); const notified=[] as {role: any;channel:Channel;status:'sent'}[]; for(const recipient of this.recipients(alert.level)) { await this.repo.addDelivery(this.ctx(u),{alert_id:alert.id,role:recipient.role,channel:recipient.channel,status:'sent'}); notified.push({role:recipient.role as any,channel:recipient.channel,status:'sent'}); } await this.audit(u,'safety.signal_create',alert.id,{source:input.source}); return {status:201,body:{signal_id:signal.id,alert_id:alert.id,status:'notified',sla:{acknowledge_by:alert.due_at,intervene_by:new Date(Date.now()+120*60*1000).toISOString()},notified,next:this.noLevelNext()}};
    }
    if(name==='helpRequests') { const a=this.access(account,[Role.student],purpose,Purpose.crisis); if(a.error) return a.error; const u=a.u; const rows=await this.repo.listAlerts(this.ctx(u),[u.student_id!]); const observations=await this.repo.listObservations(this.ctx(u),u.student_id); const body:HelpRequest[]=rows.filter(x=>x.source==='one_click_help'||x.source==='ai_guardrail').map(row=>{const acked=['acked','converted'].includes(row.status)||!!row.acked_at;const followed=row.status==='converted'||observations.some(o=>o.created_at>row.created_at);const ackedName=row.acked_by?fixtures.USERS.find(x=>x.id===row.acked_by)?.name:'';return {id:row.id,target:(row.contact_target==='psychologist'?'psychologist':'teacher') as any,created_at:row.created_at,status_text:followed?'老师已经和你聊过了。':acked?`${ackedName||'老师'}已经看到了，会来找你。`:'已经通知老师，正在等老师回应。',steps:[{label:'已通知老师',done:true,at:row.created_at},{label:'老师看到了',done:acked,at:row.acked_at},{label:'老师来找你聊',done:followed}]};}); return {status:200,body}; }
    if(name==='alertList') { const a=this.access(account,[Role.headTeacher,Role.psychologist,Role.schoolLeader],purpose,Purpose.crisis); if(a.error) return a.error; const u=a.u; const studentIds=u.roles.includes(Role.headTeacher)?fixtures.STUDENT_NAMES.map((_,i)=>`s${i+1}`):undefined; const rows=await this.repo.listAlerts(this.ctx(u),studentIds,typeof req.query.status==='string'?req.query.status:undefined); await this.audit(u,'safety.alert_list'); return {status:200,body:{items:rows.map(r=>this.alertOut(r,this.ctx(u))),next_cursor:null}}; }
    if(name==='alertAck'||name==='alertEscalate'||name==='alertDismiss') { const a=this.access(account,[Role.headTeacher,Role.psychologist,Role.schoolLeader],purpose,Purpose.crisis); if(a.error) return a.error; const u=a.u; const ctx=this.ctx(u); const row=await this.repo.findAlert(ctx,req.params.id); if(!row) return err(404,'NOT_FOUND','Alert not found'); if(name==='alertDismiss') { const parsed=AlertDismissReq.safeParse(req.body ?? {}); if(!parsed.success) return err(422,'VALIDATION_FAILED','Dismiss reason required'); row.status='dismissed'; row.dismissed_reason=parsed.data.reason; await this.repo.updateAlert(ctx,row); await this.audit(u,'safety.alert_dismiss',row.id); return {status:200,body:this.alertOut(row,ctx)}; } if(name==='alertAck') { if(row.status==='open'||row.status==='escalated') {row.status='acked';row.acked_by=u.id;row.acked_at=new Date().toISOString();await this.repo.updateAlert(ctx,row);await this.audit(u,'safety.alert_ack',row.id);} return {status:200,body:this.alertOut(row,ctx)}; } row.status='escalated'; row.level=row.level==='L0'?'L1':row.level==='L1'?'L2':'L3'; row.upgraded_at=new Date().toISOString(); await this.repo.updateAlert(ctx,row); for(const recipient of this.recipients(row.level)) await this.repo.addDelivery(ctx,{alert_id:row.id,role:recipient.role,channel:recipient.channel,status:'sent'}); await this.audit(u,'safety.alert_escalate',row.id); return {status:200,body:this.alertOut(row,ctx)}; }
    if(name==='observationCreate') { const a=this.access(account,[Role.headTeacher,Role.psychologist],purpose,Purpose.growth); if(a.error) return a.error; const u=a.u; const parsed=ObservationCreateReq.safeParse(req.body ?? {}); if(!parsed.success) return err(422,'VALIDATION_FAILED','Invalid request'); if(!this.studentExists(parsed.data.student_id)) return err(404,'NOT_FOUND','Student not found'); const o=await this.repo.addObservation(this.ctx(u),{student_id:parsed.data.student_id,scene:parsed.data.scene,dimensions:parsed.data.dimensions,note:parsed.data.note,next_step:parsed.data.next_step,teacher_name:u.name}); if(parsed.data.next_step==='refer_psychologist') { const signal=await this.repo.createSignal(this.ctx(u),{studentId:parsed.data.student_id,source:'teacher_observation',message:'教师观察记录'}); const alert=await this.repo.createAlert(this.ctx(u),{signalId:signal.id,studentId:parsed.data.student_id,source:'teacher_observation',level:'L1',reason:'班主任谈话后请心理老师接手',dueAt:new Date(Date.now()+24*60*60*1000).toISOString()}); for(const recipient of this.recipients('L1')) await this.repo.addDelivery(this.ctx(u),{alert_id:alert.id,role:recipient.role,channel:recipient.channel,status:'sent'}); } await this.audit(u,'safety.observation_create',o.id,{student_id:o.student_id}); const body:ObservationItem={id:o.id,scene:o.scene as any,dimensions:o.dimensions as any,note:parsed.data.note,next_step:o.next_step as any,teacher_name:o.teacher_name,created_at:o.created_at}; return {status:201,body}; }
    if(name==='classBoard') { const a=this.access(account,[Role.headTeacher,Role.psychologist],purpose,Purpose.growth); if(a.error) return a.error; const u=a.u; if(req.params.id!==classId) return err(404,'NOT_FOUND','Class not found'); if(u.roles.includes(Role.headTeacher)&&u.class_id!==classId) return err(403,'FORBIDDEN','Forbidden'); const rows=await this.repo.listAlerts(this.ctx(u)); const levelBy=new Map<string,SupportLevel>(); for(const row of rows.filter(x=>x.status!=='dismissed')) levelBy.set(row.student_id,row.level); const students=fixtures.STUDENT_NAMES.map((_,i)=>{const id=`s${i+1}`;return {...this.brief(id),level:levelBy.get(id)??'L0' as SupportLevel};}); const focus=students.filter(x=>x.level!=='L0').slice(0,5).map(x=>({...x,reason:rows.find(r=>r.student_id===x.id&&r.status!=='dismissed')?.reason??'持续留意'})); const moodNames=['great','good','okay','low','hard']; const mood_trend=Array.from({length:7},(_,i)=>{const date=new Date(Date.now()-(6-i)*86400000).toISOString().slice(0,10);return {date,counts:Object.fromEntries(moodNames.map(m=>[m,0])) as Record<any,number>};}); const body:ClassBoard={class_id:classId,class_name:className,student_count:students.length,focus,students,week_check_in_rate:0,mood_trend}; await this.audit(u,'safety.class_board'); return {status:200,body}; }
    if(name==='studentCard') { const a=this.access(account,[Role.headTeacher,Role.psychologist],purpose,Purpose.growth); if(a.error) return a.error; const u=a.u; const studentId=req.params.id; if(!this.studentExists(studentId)) return err(404,'NOT_FOUND','Student not found'); if(u.roles.includes(Role.headTeacher)&&u.class_id!==classId) return err(403,'FORBIDDEN','Forbidden'); const rows=await this.repo.listAlerts(this.ctx(u),[studentId]); const observations=await this.repo.listObservations(this.ctx(u),studentId); const body:StudentCard={student:this.brief(studentId),level:rows.find(x=>x.status!=='dismissed')?.level??'L0',mood_week:Array.from({length:7},(_,i)=>({date:new Date(Date.now()-(6-i)*86400000).toISOString().slice(0,10),mood:null})),observations:observations.map(o=>({id:o.id,scene:o.scene as any,dimensions:o.dimensions as any,note:this.repo.decryptObservation(o),next_step:o.next_step as any,teacher_name:o.teacher_name,created_at:o.created_at})),scripts:fixtures.TALK_SCRIPTS}; await this.audit(u,'safety.student_card',studentId); return {status:200,body}; }
    if(name==='talkScripts') { const a=this.access(account,[Role.headTeacher,Role.psychologist,Role.schoolLeader]); if(a.error) return a.error; return {status:200,body:fixtures.TALK_SCRIPTS}; }
    if(name==='riskRuleList') { const a=this.access(account,[Role.psychologist,Role.schoolLeader,Role.operator]); if(a.error) return a.error; return {status:200,body:await this.repo.listRules(this.ctx(a.u))}; }
    if(name==='riskRuleUpdate') { const a=this.access(account,[Role.schoolLeader,Role.operator]); if(a.error) return a.error; const parsed=RiskRuleUpdateReq.safeParse(req.body ?? {}); if(!parsed.success) return err(422,'VALIDATION_FAILED','Invalid request'); const rule=(await this.repo.listRules(this.ctx(a.u))).find(x=>x.id===req.params.id); if(!rule) return err(404,'NOT_FOUND','Rule not found'); if(rule.level==='L3'&&!parsed.data.enabled) return err(409,'CONFLICT','底线规则不能关闭'); const updated=await this.repo.updateRule(this.ctx(a.u),rule.id,parsed.data.enabled); return {status:200,body:updated}; }
    return err(404,'NOT_FOUND','Route not found');
  }
  private async processTimeouts() {
    const tenants = [...new Set([...fixtures.USERS.map(user => user.tenant_id), ...fixtures.TENANTS.map(t => t.id), ...this.repo.knownTenants()])];
    for (const tenantId of tenants) {
      const actor = fixtures.USERS.find(user => user.tenant_id === tenantId && user.roles.includes(Role.schoolLeader))
        ?? fixtures.USERS.find(user => user.tenant_id === tenantId)
        ?? ({ id: `system-${tenantId}`, account: 'system', name: '系统调度', tenant_id: tenantId, roles: [Role.schoolLeader], purposes: [Purpose.crisis] } as unknown as User);
      const ctx = this.ctx(actor);
      const rows = await this.repo.listAlerts(ctx);
      const supervisions = await this.repo.listSupervisions(ctx);
      const now = Date.now();
      for (const row of rows) {
        if (row.status === 'open' && now - Date.parse(row.created_at) >= this.escalationAfterMs && !row.upgraded_at) {
          row.status = 'escalated';
          row.level = row.level === 'L0' ? 'L1' : row.level === 'L1' ? 'L2' : 'L3';
          row.upgraded_at = new Date().toISOString();
          await this.repo.updateAlert(ctx, row);
          await this.repo.addDelivery(ctx, { alert_id: row.id, role: Role.schoolLeader, channel: 'sms', status: 'sent' });
          await this.audit(actor, 'safety.alert_auto_escalate', row.id, { level: row.level });
        }
        if (['open', 'escalated'].includes(row.status) && now - Date.parse(row.created_at) >= this.supervisionAfterMs && !supervisions.some(item => item.alert_id === row.id)) {
          await this.repo.addSupervision(ctx, row.id, '提示超过确认时限，进入督办队列');
          await this.audit(actor, 'safety.alert_supervision', row.id);
        }
      }
    }
  }
}
