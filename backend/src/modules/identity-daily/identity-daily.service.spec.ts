import test from 'node:test';
import assert from 'node:assert/strict';
import { createMock } from '@yunling/contracts/dist/mock';
import { IdentityDailyRepository, IdentityDailyService } from './identity-daily.service';

test('stage2 identity flow persists activation, consent and passport offline', async () => {
  const mock = createMock();
  const service = new IdentityDailyService(new IdentityDailyRepository(null), (name, request) => mock.call(name, request));
  const login = await service.handle('authDevLogin', { body: { account: 'student02' }, params: {}, query: {} });
  assert.equal(login.status, 200);
  const activated = await service.handle('authActivate', { body: { school_code: 'YL2026', sno_last4: '0002' }, params: {}, query: {} }, 'student02');
  assert.equal(activated.status, 200);
  const consent = await service.handle('consentGrant', { body: { purpose: 'community' }, params: {}, query: {} }, 'student02');
  assert.equal(consent.status, 201);
  const passport = await service.handle('passportAddRecord', { purpose: 'PUR-01', body: { edu: 'labor', title: '整理书桌' }, params: {}, query: {} }, 'student01');
  assert.equal(passport.status, 201);
});

test('stage2 revoke keeps required consent protected', async () => {
  const mock = createMock();
  const service = new IdentityDailyService(new IdentityDailyRepository(null), (name, request) => mock.call(name, request));
  const result = await service.handle('consentRevoke', { body: {}, params: { purpose: 'service' }, query: {} }, 'student01');
  assert.equal(result.status, 409);
  assert.equal((result.body as { code: string }).code, 'CONFLICT');
});

