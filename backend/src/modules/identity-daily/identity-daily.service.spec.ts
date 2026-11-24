import test from 'node:test';
import assert from 'node:assert/strict';
import { IdentityDailyRepository, IdentityDailyService } from './identity-daily.service';
import { Pool } from 'pg';

test('offline login, activation, consent and passport use independent repository', async () => {
  const s = new IdentityDailyService(new IdentityDailyRepository(null));
  assert.equal((await s.handle('authDevLogin',{params:{},query:{},body:{account:'student02'}})).status,200);
  assert.equal((await s.handle('authPasswordLogin',{params:{},query:{},body:{account:'student01',password:'badbad'}})).status,401);
  assert.equal((await s.handle('authPasswordLogin',{params:{},query:{},body:{account:'student01',password:'demo123456'}})).status,200);
  assert.equal((await s.handle('authWechatLogin',{params:{},query:{},body:{code:'guardian-demo'}})).status,200);
  assert.equal((await s.handle('authActivate',{params:{},query:{},body:{school_code:'YL2026',sno_last4:'0002'}},'student02')).status,200);
  assert.equal((await s.handle('consentRevoke',{params:{purpose:'service'},query:{},body:{}},'student01')).status,409);
  assert.equal((await s.handle('consentRevoke',{params:{purpose:'assessment'},query:{},body:{}},'student01')).status,201);
  assert.equal((await s.handle('consentGrant',{params:{},query:{},body:{purpose:'assessment'}},'student01')).status,201);
  assert.equal((await s.handle('passportAddRecord',{params:{},query:{},purpose:'PUR-01',body:{edu:'labor',title:'Desk'}},'student01')).status,201);
  const p=(await s.handle('passportGet',{params:{},query:{},purpose:'PUR-01'},'student01')).body as any;
  assert.ok(p.records.some((x:any)=>x.title==='Desk')); assert.equal('streak_days' in p,false);
});

test('guardian binding, privacy and tenant keys are isolated', async () => {
  const repo = new IdentityDailyRepository(null); const s = new IdentityDailyService(repo);
  assert.equal((await s.handle('authGuardianBind',{params:{},query:{},body:{school_code:'YL2026',sno_last4:'0001',phone:'13800000000',sms_code:'123456'}},'parent02')).status,200);
  assert.equal(((await s.handle('me',{params:{},query:{},body:{}},'parent02')).body as any).children.length,1);
  const privacy=(await s.handle('mePrivacy',{params:{},query:{},purpose:'PUR-01'},'student01')).body as any;
  assert.ok(Array.isArray(privacy.access_logs)); assert.equal(JSON.stringify(privacy).includes('李老师'),false);
  const same = new IdentityDailyRepository(null);
  await same.activate({tenantId:'tenant-a'},'student01'); await same.saveConsent({tenantId:'tenant-a'},'s1','community',false); await same.appendLog({tenantId:'tenant-a'},'s1','班主任','成长状态');
  assert.equal(await same.isActivated({tenantId:'tenant-b'},'student01'),false); assert.equal((await same.consents({tenantId:'tenant-a'},'s1')).find((x:any)=>x.purpose==='community')?.granted,false); assert.equal((await same.consents({tenantId:'tenant-b'},'s1')).find((x:any)=>x.purpose==='community')?.granted,true); assert.equal((await same.privacy({tenantId:'tenant-b'},'s1')).length,0);
});

test('route role boundaries match contracts', async () => {
  const s = new IdentityDailyService(new IdentityDailyRepository(null));
  assert.equal((await s.handle('me',{params:{},query:{}},'teacher01')).status,200);
  assert.equal((await s.handle('me',{params:{},query:{}},'audit01')).status,200);
  assert.equal((await s.handle('homeGet',{params:{},query:{},purpose:'PUR-01'},'parent01')).status,403);
  assert.equal((await s.handle('passportGet',{params:{},query:{},purpose:'PUR-01'},'parent01')).status,403);
});

test('real PostgreSQL migration and RLS assertions run only with DATABASE_URL', {skip:!process.env.DATABASE_URL}, async () => {
  const pool = new Pool({connectionString:process.env.DATABASE_URL});
  try {
    const repo = new IdentityDailyRepository(pool);
    await repo.activate({tenantId:'tenant-a'},'student02');
    assert.equal(await repo.isActivated({tenantId:'tenant-a'},'student02'),true);
    assert.equal(await repo.isActivated({tenantId:'tenant-b'},'student02'),false);
  } finally { await pool.end(); }
});
