import assert from 'node:assert/strict';
import test from 'node:test';
import { Pool } from 'pg';
import { AuditService } from '../../common/audit';
import { SafetyAlertsRepository } from './safety-alerts.repository';
import { SafetyAlertsService } from './safety-alerts.service';

const req = (purpose: string | undefined, params: Record<string, string> = {}, body?: unknown) => ({ purpose, params, query: {}, body });
const levelWords = /L[0-3]|风险|高危|抑郁/;

test('safety routes enforce roles, purpose codes, and student redaction', async () => {
  const audit = new AuditService(null, 'safety-test-key');
  const repo = new SafetyAlertsRepository(null, 'safety-test-key');
  const service = new SafetyAlertsService(repo, audit, { intervalMs: 60_000 });
  try {
    const signal = await service.handle('signalCreate', req('PUR-02', {}, { source: 'one_click_help', contact_preference: ['teacher'] }), 'student01');
    assert.equal(signal.status, 201);
    assert.equal(levelWords.test(JSON.stringify(signal.body)), false);
    const help = await service.handle('helpRequests', req('PUR-02'), 'student01');
    assert.equal(help.status, 200);
    assert.equal(levelWords.test(JSON.stringify(help.body)), false);
    assert.equal((await service.handle('signalCreate', req('PUR-01', {}, { source: 'one_click_help' }), 'student01')).status, 403);
    assert.equal((await service.handle('alertList', req('PUR-02'), 'student01')).status, 403);
    assert.equal((await service.handle('riskRuleUpdate', req(undefined, { id: 'rr1' }, { enabled: false }), 'psy01')).status, 403);
    const teacherList = await service.handle('alertList', req('PUR-02'), 'teacher01');
    const alertId = (teacherList.body as any).items[0].id;
    assert.equal((await service.handle('alertAck', req('PUR-02', { id: alertId }), 'teacher01')).status, 200);
    assert.equal((await service.handle('alertEscalate', req('PUR-02', { id: alertId }), 'teacher01')).status, 200);
    assert.equal((await service.handle('alertDismiss', req('PUR-02', { id: alertId }, { reason: '误报' }), 'teacher01')).status, 200);
    const observation = await service.handle('observationCreate', req('PUR-01', {}, { student_id: 's1', scene: 'break', dimensions: ['emotion'], note: '敏感观察原文', next_step: 'refer_psychologist' }), 'teacher01');
    const l1Alert = ((await service.handle('alertList', req('PUR-02'), 'teacher01')).body as any).items.find((x: any) => x.source === 'teacher_observation');
    assert.equal(l1Alert.level, 'L1');
    assert.equal(((await service.handle('alertEscalate', req('PUR-02', { id: l1Alert.id }), 'teacher01')).body as any).level, 'L2');
    assert.equal(((await service.handle('alertEscalate', req('PUR-02', { id: l1Alert.id }), 'teacher01')).body as any).level, 'L3');
    assert.equal(observation.status, 201);
    assert.equal(JSON.stringify(audit.list()).includes('敏感观察原文'), false);
    assert.equal((await service.handle('observationCreate', req('PUR-01', {}, { student_id: 's999', scene: 'break', dimensions: ['emotion'], note: 'x' }), 'teacher01')).status, 404);
    assert.equal((await service.handle('studentCard', req('PUR-01', { id: 's999' }), 'teacher01')).status, 404);
    assert.ok(((await service.handle('talkScripts', req(undefined), 'teacher01')).body as any[]).length > 3);
    assert.equal((await service.handle('riskRuleUpdate', req(undefined, { id: 'rr1' }, { enabled: false }), 'leader01')).status, 409);
  } finally { service.stop(); }
});

test('AES-GCM observations, alerts, and signals remain isolated per tenant', async () => {
  const repo = new SafetyAlertsRepository(null, 'safety-test-key');
  const a = { tenantId: 'tenant-a', userId: 't1' };
  const b = { tenantId: 'tenant-b', userId: 't1' };
  const signal = await repo.createSignal(a, { studentId: 's1', source: 'teacher_observation', message: 'signal-a' });
  const alert = await repo.createAlert(a, { signalId: signal.id, studentId: 's1', source: 'teacher_observation', level: 'L1', reason: 'reason-a', dueAt: new Date().toISOString() });
  const row = await repo.addObservation(a, { student_id: 's1', scene: 'break', dimensions: ['emotion'], note: '敏感原文', next_step: 'keep_watching', teacher_name: '老师' });
  assert.notEqual(row.note_ciphertext, '敏感原文');
  assert.equal(row.note_ciphertext.includes('敏感原文'), false);
  assert.equal(repo.decryptObservation(row), '敏感原文');
  assert.equal((await repo.listAlerts(b)).length, 0);
  assert.equal(await repo.findAlert(b, alert.id), null);
  assert.equal((await repo.listAlerts(a)).length, 1);
  assert.equal((await repo.listObservations(b, 's1')).length, 0);
});

test('timeouts escalate without claiming acknowledgement and stop clears timer', async () => {
  const audit = new AuditService(null, 'safety-test-key');
  const repo = new SafetyAlertsRepository(null, 'safety-test-key');
  const service = new SafetyAlertsService(repo, audit, { escalationAfterMs: 10, supervisionAfterMs: 20, intervalMs: 5 });
  try {
    const created = await service.handle('signalCreate', req('PUR-02', {}, { source: 'one_click_help' }), 'student01');
    assert.equal(created.status, 201);
    const otherSig = await repo.createSignal({ tenantId: 'tenant-b', userId: 'u-b' }, { studentId: 's1', source: 'one_click_help', message: 'b' });
    await repo.createAlert({ tenantId: 'tenant-b', userId: 'u-b' }, { signalId: otherSig.id, studentId: 's1', source: 'one_click_help', level: 'L3', reason: 'b', dueAt: new Date().toISOString() });
    const l1Sig = await repo.createSignal({ tenantId: 'tenant-b', userId: 'u-b' }, { studentId: 's2', source: 'teacher_observation', message: 'l1' });
    await repo.createAlert({ tenantId: 'tenant-b', userId: 'u-b' }, { signalId: l1Sig.id, studentId: 's2', source: 'teacher_observation', level: 'L1', reason: 'l1', dueAt: new Date().toISOString() });
    await new Promise(resolve => setTimeout(resolve, 55));
    const listed = await repo.listAlerts({ tenantId: 'tenant-demo', userId: 't1' });
    assert.equal(listed[0].status, 'escalated');
    assert.equal(listed[0].acked_at, undefined);
    const help = await service.handle('helpRequests', req('PUR-02'), 'student01');
    const mine = (help.body as any[]).find((item: any) => item.id === (created.body as any).alert_id);
    assert.equal(mine.steps[1].done, false);
    assert.equal(String(mine.status_text).includes('看到了'), false);
    assert.ok((await repo.listSupervisions({ tenantId: 'tenant-demo', userId: 't1' })).some((s) => s.alert_id === (created.body as any).alert_id));
    const otherAlerts = await repo.listAlerts({ tenantId: 'tenant-b', userId: 'u-b' });
    const otherL3 = otherAlerts.find((a) => a.student_id === 's1')!;
    const otherL1 = otherAlerts.find((a) => a.student_id === 's2')!;
    assert.equal(otherL3.status, 'escalated');
    assert.equal(otherL3.level, 'L3');
    assert.equal(otherL1.status, 'open');
    assert.equal(otherL1.level, 'L1');
    const actions = audit.list().map((e: any) => e.action);
    assert.ok(actions.includes('safety.alert_auto_escalate'));
    assert.ok(actions.includes('safety.alert_supervision'));
  } finally { service.stop(); }
});

test('PostgreSQL non-owner RLS isolates safety rows across tenants', { skip: !process.env.DATABASE_URL }, async () => {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const client = await pool.connect();
  const suffix = Date.now().toString(36);
  try {
    const identity = await client.query('SELECT current_user');
    assert.equal(identity.rows[0].current_user, 'yunling_app');
    await client.query('BEGIN');
    await client.query(`SELECT set_config('app.tenant_id', $1, true)`, ['tenant-rls-a']);
    await client.query(
      `INSERT INTO app_runtime.safety_signals (id, tenant_id, student_id, source, message_ciphertext, message_iv, message_tag)
       VALUES ($1, 'tenant-rls-a', 's1', 'teacher_observation', 'cipher', 'iv', 'tag')`,
      [`rls-signal-a-${suffix}`],
    );
    await client.query(
      `INSERT INTO app_runtime.safety_alerts (id, tenant_id, signal_id, student_id, level, status, source, reason_ciphertext, reason_iv, reason_tag, due_at)
       VALUES ($1, 'tenant-rls-a', $2, 's1', 'L1', 'open', 'teacher_observation', 'cipher', 'iv', 'tag', now())`,
      [`rls-alert-a-${suffix}`, `rls-signal-a-${suffix}`],
    );
    await client.query(
      `INSERT INTO app_runtime.safety_observations
       (id, tenant_id, student_id, scene, dimensions, note_ciphertext, note_iv, note_tag, next_step, teacher_name)
       VALUES ($1, 'tenant-rls-a', 's1', 'break', '[]'::jsonb, 'cipher', 'iv', 'tag', 'keep_watching', 'teacher')`,
      [`rls-observation-a-${suffix}`],
    );
    await client.query(`SELECT set_config('app.tenant_id', $1, true)`, ['tenant-rls-b']);
    assert.equal((await client.query(`SELECT id FROM app_runtime.safety_signals WHERE tenant_id = 'tenant-rls-a'`)).rowCount, 0);
    assert.equal((await client.query(`SELECT id FROM app_runtime.safety_alerts WHERE tenant_id = 'tenant-rls-a'`)).rowCount, 0);
    assert.equal((await client.query(`SELECT id FROM app_runtime.safety_observations WHERE tenant_id = 'tenant-rls-a'`)).rowCount, 0);
  } finally {
    await client.query('ROLLBACK').catch(() => undefined);
    client.release();
    await pool.end();
  }
});
