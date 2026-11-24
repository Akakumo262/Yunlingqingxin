import assert from 'node:assert/strict';
import test from 'node:test';
import { Pool } from 'pg';
import { AuditService } from '../../common/audit';
import { AssessmentRepository } from './assessment.repository';
import { AssessmentService } from './assessment.service';

const req=(purpose='PUR-01',params:Record<string,string>={},body?:unknown)=>({purpose,params,query:{},body});
test('offline assessment flow encrypts persisted answers and is idempotent', async()=>{
  const repo=new AssessmentRepository(null,'test-key'); const service=new AssessmentService(repo);
  const list=await service.handle('instrumentList',req('PUR-01'),'student01'); assert.equal((list.body as any[]).some(x=>x.kind==='entertainment'),true);
  const start=await service.handle('assessmentStart',req('PUR-01',{}, {instrument_id:'ins2'}),'student01'); assert.equal(start.status,201); const id=(start.body as any).id;
  const first=await service.handle('assessmentSubmit',req('PUR-01',{id},{answers:[3,null,3,3,3,3]}),'student01'); assert.equal(first.status,200);
  const second=await service.handle('assessmentSubmit',req('PUR-01',{id},{answers:[0,0,0,0,0,0]}),'student01'); assert.deepEqual(second.body,first.body);
  const stored=[...(repo as any).sessions.values()][0]; assert.ok(stored.answers_ciphertext&&stored.answers_iv&&stored.answers_tag&&stored.score_ciphertext); assert.equal(stored.answers_ciphertext.includes('[3,null'),false); assert.deepEqual(JSON.parse(repo.decrypt(stored.answers_ciphertext,stored.answers_iv,stored.answers_tag)),[3,null,3,3,3,3]);
  const history=await service.handle('assessmentHistory',req(),'student01'); assert.equal((history.body as any[]).length,1);
  const entertainmentRepo=new AssessmentRepository(null); const entertainmentService=new AssessmentService(entertainmentRepo); const entertainment=await entertainmentService.handle('assessmentStart',req('PUR-01',{}, {instrument_id:'ins3'}),'student01'); const eid=(entertainment.body as any).id;
  const entertainmentReport=await entertainmentService.handle('assessmentSubmit',req('PUR-01',{id:eid},{answers:[1,1,1,1,1,1]}),'student01'); assert.equal((entertainmentReport.body as any).suggest_talk,false); assert.equal(entertainmentRepo.ruleEvents().length,0);
  const er=await entertainmentService.handle('assessmentReport',req('PUR-01',{id:eid}),'student01'); assert.equal(er.status,404);
});
test('consent gate, rule trigger idempotency, audit redaction and tenant isolation',async()=>{
  let granted=true; const repo=new AssessmentRepository(null,'test-key'); const audit=new AuditService(null); const service=new AssessmentService(repo,audit,async()=>granted);
  const started=await service.handle('assessmentStart',req('PUR-01',{}, {instrument_id:'ins2'}),'student01'); assert.equal(started.status,201); const id=(started.body as any).id;
  granted=false; const denied=await service.handle('assessmentStart',req('PUR-01',{}, {instrument_id:'ins1'}),'student01'); assert.equal(denied.status,403); assert.equal((denied.body as any).code,'CONSENT_REQUIRED'); granted=true;
  const restored=await service.handle('assessmentStart',req('PUR-01',{}, {instrument_id:'ins1'}),'student01'); assert.equal(restored.status,201);
  const first=await service.handle('assessmentSubmit',req('PUR-01',{id},{answers:[null,3,3,3,3,3]}),'student01'); assert.equal((first.body as any).suggest_talk,true); assert.equal(repo.ruleEvents().length,1);
  const duplicate=await service.handle('assessmentSubmit',req('PUR-01',{id},{answers:[0,0,0,0,0,0]}),'student01'); assert.deepEqual(duplicate.body,first.body); assert.equal(repo.ruleEvents().length,1); assert.equal(service.consumeNewRuleTrigger(id),true); assert.equal(service.consumeNewRuleTrigger(id),false);
  assert.ok(audit.list().every(x=>!JSON.stringify(x).includes('answers')&&!JSON.stringify(x).includes('score')));
  const a={tenantId:'tenant-a',studentId:'s1'}, b={tenantId:'tenant-b',studentId:'s1'}; const isolated=new AssessmentRepository(null); const row=await isolated.insertSession(a,'s1','ins2'); await isolated.submit(a,row,[1,null],1,{session_id:row.id,kind:'screening'}); assert.ok(await isolated.findSession(a,row.id)); assert.equal(await isolated.findSession(b,row.id),null); assert.equal((await isolated.list(b,'s1')).length,0); assert.equal((await isolated.all(b)).length,0);
});
test('postgres integration is opt-in and always closes its pool',{skip:!process.env.DATABASE_URL},async()=>{const pool=new Pool({connectionString:process.env.DATABASE_URL});try{await pool.query('SELECT 1')}finally{await pool.end()}});
test('role boundaries and small sample suppression',async()=>{const service=new AssessmentService(new AssessmentRepository(null));assert.equal((await service.handle('assessmentOverview',req(),'teacher01')).status,403);const x=await service.handle('assessmentOverview',req(),'psy01');assert.equal((x.body as any).instruments.every((i:any)=>i.low_count===null),true);const l=await service.handle('instrumentList',req(),'psy01');assert.equal((l.body as any[]).some(x=>x.kind==='entertainment'),false);});
