import assert from 'node:assert/strict';
import test from 'node:test';
import { Pool } from 'pg';
import { AssessmentRepository } from './assessment.repository';
import { AssessmentService } from './assessment.service';

const req=(purpose='PUR-01',params:Record<string,string>={},body?:unknown)=>({purpose,params,query:{},body});
test('offline assessment flow encrypts persisted answers and is idempotent', async()=>{
  const repo=new AssessmentRepository(null,'test-key'); const service=new AssessmentService(repo);
  const list=await service.handle('instrumentList',req('PUR-01'),'student01'); assert.equal((list.body as any[]).some(x=>x.kind==='entertainment'),true);
  const start=await service.handle('assessmentStart',req('PUR-01',{}, {instrument_id:'ins2'}),'student01'); assert.equal(start.status,201); const id=(start.body as any).id;
  const first=await service.handle('assessmentSubmit',req('PUR-01',{id},{answers:[3,null,3,3,3,3]}),'student01'); assert.equal(first.status,200);
  const second=await service.handle('assessmentSubmit',req('PUR-01',{id},{answers:[0,0,0,0,0,0]}),'student01'); assert.deepEqual(second.body,first.body);
  const stored=[...(repo as any).sessions.values()][0]; assert.ok(stored.answers_ciphertext&&stored.score_ciphertext); assert.equal(stored.answers_ciphertext.includes('3'),false);
  const history=await service.handle('assessmentHistory',req(),'student01'); assert.equal((history.body as any[]).length,1);
  const entertainment=await service.handle('assessmentStart',req('PUR-01',{}, {instrument_id:'ins3'}),'student01'); const eid=(entertainment.body as any).id;
  await service.handle('assessmentSubmit',req('PUR-01',{id:eid},{answers:[1,1,1,1,1,1]}),'student01'); const er=await service.handle('assessmentReport',req('PUR-01',{id:eid}),'student01'); assert.equal(er.status,404);
});
test('postgres integration is opt-in and always closes its pool',{skip:!process.env.DATABASE_URL},async()=>{const pool=new Pool({connectionString:process.env.DATABASE_URL});try{await pool.query('SELECT 1')}finally{await pool.end()}});
test('role boundaries and small sample suppression',async()=>{const service=new AssessmentService(new AssessmentRepository(null));assert.equal((await service.handle('assessmentOverview',req(),'teacher01')).status,403);const x=await service.handle('assessmentOverview',req(),'psy01');assert.equal((x.body as any).instruments.every((i:any)=>i.low_count===null),true);const l=await service.handle('instrumentList',req(),'psy01');assert.equal((l.body as any[]).some(x=>x.kind==='entertainment'),false);});
