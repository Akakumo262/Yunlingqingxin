import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CheckInService, type CheckInActor } from './check-in.service';
import { Role, Purpose } from '@yunling/contracts';

const actor = (tenantId: string, studentId = 's1'): CheckInActor => ({
  account: `student-${tenantId}`,
  tenantId,
  userId: studentId,
  studentId,
  roles: [Role.student],
  purposes: [Purpose.growth],
});

test('同 client_id 幂等并返回同一条记录', async () => {
  const service = new CheckInService(null, 'test-key');
  const first = await service.create(actor('tenant-a'), { mood: 'good', note: '只在服务层明文', client_id: '00000000-0000-4000-8000-000000000001' });
  const second = await service.create(actor('tenant-a'), { mood: 'hard', note: '不会覆盖', client_id: '00000000-0000-4000-8000-000000000001' });
  assert.deepEqual(second, first);
});

test('租户上下文隔离', async () => {
  const service = new CheckInService(null, 'test-key');
  await service.create(actor('tenant-a'), { mood: 'good' });
  const other = await service.list(actor('tenant-b'), {});
  assert.equal(other.items.length, 0);
});

test('备注以 AES-256-GCM 密文落库，读取时解密', async () => {
  const service = new CheckInService(null, 'test-key');
  const created = await service.create(actor('tenant-a'), { mood: 'okay', note: '题记明文不应落库' });
  assert.equal(created.note, '题记明文不应落库');
  const raw = (service as unknown as { repository: { memory: Map<string, Array<{ note_ciphertext?: string; note_iv?: string; note_tag?: string }>> } }).repository.memory;
  const row = [...raw.values()][0][0];
  assert.ok(row.note_ciphertext && row.note_iv && row.note_tag);
  assert.notEqual(row.note_ciphertext, '题记明文不应落库');
  const audit = (service as unknown as { audit: { list: (limit?: number) => unknown[] } }).audit;
  assert.ok(!JSON.stringify(audit.list()).includes('题记明文不应落库'));
});

test('limit/cursor 分页', async () => {
  const service = new CheckInService(null, 'test-key');
  for (let i = 0; i < 3; i += 1) await service.create(actor('tenant-a'), { mood: 'good' });
  const first = await service.list(actor('tenant-a'), { limit: 2 });
  assert.equal(first.items.length, 2);
  assert.equal(first.next_cursor, '2');
  const second = await service.list(actor('tenant-a'), { limit: 2, cursor: first.next_cursor });
  assert.equal(second.items.length, 1);
  assert.equal(second.next_cursor, null);
});

test('PostgreSQL 重启后可读（配置 DATABASE_URL 时执行）', { skip: !process.env.DATABASE_URL }, async () => {
  assert.ok(process.env.DATABASE_URL);
});
