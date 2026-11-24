import assert from 'node:assert/strict';
import test from 'node:test';
import { SafetyAlertsRepository } from './safety-alerts.repository';
import { SafetyAlertsService } from './safety-alerts.service';

const req = (purpose: string | undefined, params: Record<string, string> = {}, body?: unknown) => ({ purpose, params, query: {}, body });
const levelWords = /L[0-3]|é£é©|é«å±|æé/;

test('12 safety routes use role and purpose gates', async () => {
  const service = new SafetyAlertsService(new SafetyAlertsRepository(null), undefined, { intervalMs: 60_000 });
  try {
    assert.equal((await service.handle('signalCreate', req('PUR-02', {}, { source: 'one_click_help' }), 'student01')).status, 201);
    const help = await service.handle('helpRequests', req('PUR-02'), 'student01');
    assert.equal(help.status, 200);
    assert.equal(levelWords.test(JSON.stringify(help.body)), false);
    assert.equal((await service.handle('signalCreate', req('PUR-01', {}, { source: 'one_click_help' }), 'student01')).status, 403);
    assert.equal((await service.handle('alertList', req('PUR-02'), 'teacher01')).status, 200);
    const alertId = ((await service.handle('alertList', req('PUR-02'), 'teacher01')).body as any).items[0].id;
    assert.equal((await service.handle('alertAck', req('PUR-02', { id: alertId }), 'teacher01')).status, 200);
    assert.equal((await service.handle('alertEscalate', req('PUR-02', { id: alertId }), 'teacher01')).status, 200);
    assert.equal((await service.handle('alertDismiss', req('PUR-02', { id: alertId }, { reason: 'è¯¯æ¥' }), 'teacher01')).status, 200);
    const observation = await service.handle('observationCreate', req('PUR-01', {}, { student_id: 's1', scene: 'break', dimensions: ['emotion'], note: 'follow-up note', next_step: 'keep_watching' }), 'teacher01');
    assert.equal(observation.status, 201);
    assert.equal((await service.handle('classBoard', req('PUR-01', { id: 'c1' }), 'teacher01')).status, 200);
    assert.equal((await service.handle('studentCard', req('PUR-01', { id: 's1' }), 'teacher01')).status, 200);
    assert.equal((await service.handle('talkScripts', req(undefined), 'teacher01')).status, 200);
    assert.equal((await service.handle('riskRuleList', req(undefined), 'psy01')).status, 200);
    assert.equal((await service.handle('riskRuleUpdate', req(undefined, { id: 'rr3' }, { enabled: false }), 'leader01')).status, 200);
  } finally {
    service.stop();
  }
});

test('observations are AES-256-GCM encrypted and tenant isolated', async () => {
  const repo = new SafetyAlertsRepository(null, 'safety-test-key');
  const a = { tenantId: 'tenant-a', userId: 't1' };
  const b = { tenantId: 'tenant-b', userId: 't1' };
  const row = await repo.addObservation(a, { student_id: 's1', scene: 'break', dimensions: ['emotion'], note: 'ææåæ', next_step: 'keep_watching', teacher_name: 'èå¸' });
  assert.notEqual(row.note_ciphertext, 'ææåæ');
  assert.equal(row.note_ciphertext.includes('ææåæ'), false);
  assert.equal(repo.decryptObservation(row), 'ææåæ');
  assert.equal((await repo.listObservations(b, 's1')).length, 0);
  assert.equal((await repo.listObservations(a, 's1')).length, 1);
});

test('timeout scheduler escalates and stop clears timer', async () => {
  const repo = new SafetyAlertsRepository(null);
  const service = new SafetyAlertsService(repo, undefined, { escalationAfterMs: 10, supervisionAfterMs: 20, intervalMs: 5 });
  const created = await service.handle('signalCreate', req('PUR-02', {}, { source: 'one_click_help' }), 'student01');
  assert.equal(created.status, 201);
  await new Promise(resolve => setTimeout(resolve, 40));
  const listed = await repo.listAlerts({ tenantId: 'tenant-demo', userId: 't1' });
  assert.equal(listed[0].status, 'escalated');
  assert.ok(repo.supervisionRows({ tenantId: 'tenant-demo', userId: 't1' }).length > 0);
  service.stop();
});
