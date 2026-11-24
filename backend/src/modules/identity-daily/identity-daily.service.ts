import { createHash, randomUUID, scryptSync, randomBytes } from 'node:crypto';
import type { Pool } from 'pg';
import { fixtures, type MockRequest, type MockResponse } from '@yunling/contracts/dist/mock';
import type { RouteName, PurposeCode } from '@yunling/contracts';
import { withTenantConnection, type TenantCtx } from '../../infra/db';

type Json = Record<string, unknown>;
export type IdentityRequest = Omit<MockRequest, 'token'>;
export type MockCall = (name: RouteName, request: MockRequest) => MockResponse;

/** Stage-2 persistence boundary. The mock adapter remains a behavior oracle only while
 * DATABASE_URL is absent. Every mutable collection is tenant-keyed and has a PostgreSQL
 * implementation behind the same methods. */
export class IdentityDailyRepository {
  private readonly activations = new Map<string, boolean>();
  private readonly credentials = new Map<string, string>();
  private readonly consents = new Map<string, Map<string, { granted: boolean; version: string; at?: string }>>();
  private readonly privacy = new Map<string, Array<{ at: string; viewer: string; what: string }>>();
  private readonly passports = new Map<string, Json>();

  constructor(private readonly pool: Pool | null) {}

  private key(tenantId: string, account: string) { return `${tenantId}:${account}`; }
  private studentKey(tenantId: string, studentId: string) { return `${tenantId}:${studentId}`; }
  private hashPassword(value: string) {
    const salt = randomBytes(16);
    const hash = scryptSync(value, salt, 32, { N: 16_384, r: 8, p: 1 });
    return `scrypt$${salt.toString('base64')}$${hash.toString('base64')}`;
  }

  async recordLogin(ctx: TenantCtx, account: string, password?: string) {
    if (password && !this.credentials.has(this.key(ctx.tenantId, account))) this.credentials.set(this.key(ctx.tenantId, account), this.hashPassword(password));
    if (!this.pool) return;
    await withTenantConnection(this.pool, ctx, async (client) => {
      if (password) await client.query(`INSERT INTO app_runtime.account_credentials (tenant_id, account, password_hash) VALUES ($1,$2,$3) ON CONFLICT (tenant_id,account) DO NOTHING`, [ctx.tenantId, account, this.hashPassword(password)]);
      await client.query(`INSERT INTO app_runtime.identity_accounts (tenant_id, account) VALUES ($1,$2) ON CONFLICT (tenant_id,account) DO UPDATE SET updated_at=now()`, [ctx.tenantId, account]);
    });
  }

  async activate(ctx: TenantCtx, account: string) {
    this.activations.set(this.key(ctx.tenantId, account), true);
    if (!this.pool) return;
    await withTenantConnection(this.pool, ctx, async (client) => {
      await client.query(`INSERT INTO app_runtime.identity_accounts (tenant_id, account, activated_at) VALUES ($1,$2,now()) ON CONFLICT (tenant_id,account) DO UPDATE SET activated_at=excluded.activated_at, updated_at=now()`, [ctx.tenantId, account]);
      await client.query(`INSERT INTO app_runtime.activation_records (tenant_id, account, method, created_at) VALUES ($1,$2,'school_code',now())`, [ctx.tenantId, account]);
    });
  }

  async bindGuardian(ctx: TenantCtx, guardian: string, studentId: string) {
    await this.activate(ctx, guardian);
    if (!this.pool) return;
    await withTenantConnection(this.pool, ctx, async (client) => {
      await client.query(`INSERT INTO app_runtime.guardian_links (tenant_id, guardian_account, student_id, status) VALUES ($1,$2,$3,'active') ON CONFLICT (tenant_id,guardian_account,student_id) DO UPDATE SET status='active', updated_at=now()`, [ctx.tenantId, guardian, studentId]);
    });
  }

  async saveConsent(ctx: TenantCtx, studentId: string, purpose: string, granted: boolean, version = 'demo-1') {
    const key = this.studentKey(ctx.tenantId, studentId);
    const map = this.consents.get(key) ?? new Map();
    map.set(purpose, { granted, version, at: granted ? new Date().toISOString() : undefined });
    this.consents.set(key, map);
    if (!this.pool) return;
    await withTenantConnection(this.pool, ctx, async (client) => {
      await client.query(`INSERT INTO app_runtime.consent_records (tenant_id, student_id, purpose, granted, version, decided_at) VALUES ($1,$2,$3,$4,$5,now())`, [ctx.tenantId, studentId, purpose, granted, version]);
    });
  }

  async appendPrivacy(ctx: TenantCtx, studentId: string, viewer: string, what: string) {
    const key = this.studentKey(ctx.tenantId, studentId);
    const row = { at: new Date().toISOString(), viewer, what };
    this.privacy.set(key, [row, ...(this.privacy.get(key) ?? [])]);
    if (!this.pool) return;
    await withTenantConnection(this.pool, ctx, async (client) => {
      await client.query(`INSERT INTO app_runtime.privacy_access_logs (tenant_id, student_id, viewer_role, data_domain, purpose, accessed_at) VALUES ($1,$2,$3,$4,$5,now())`, [ctx.tenantId, studentId, viewer, what, null]);
    });
  }

  async savePassport(ctx: TenantCtx, studentId: string, passport: Json) {
    this.passports.set(this.studentKey(ctx.tenantId, studentId), passport);
    if (!this.pool) return;
    await withTenantConnection(this.pool, ctx, async (client) => {
      await client.query(`INSERT INTO app_runtime.growth_passports (tenant_id, student_id, strengths, messages, updated_at) VALUES ($1,$2,$3::jsonb,$4::jsonb,now()) ON CONFLICT (tenant_id,student_id) DO UPDATE SET strengths=excluded.strengths,messages=excluded.messages,updated_at=now()`, [ctx.tenantId, studentId, JSON.stringify(passport.strengths ?? []), JSON.stringify(passport.messages ?? [])]);
      const records = Array.isArray(passport.records) ? passport.records : [];
      for (const record of records) await client.query(`INSERT INTO app_runtime.passport_records (id,tenant_id,student_id,edu,title,reflection,source,recorded_on) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::date) ON CONFLICT (id) DO NOTHING`, [String((record as Json).id), ctx.tenantId, studentId, String((record as Json).edu), String((record as Json).title), (record as Json).reflection ?? null, (record as Json).source ?? 'self', String((record as Json).date ?? new Date().toISOString().slice(0,10))]);
    });
  }
}

export class IdentityDailyService {
  constructor(private readonly repository: IdentityDailyRepository, private readonly fallback: MockCall) {}

  async handle(name: RouteName, request: IdentityRequest, account?: string): Promise<MockResponse> {
    const token = account ? `mock.${account}` : undefined;
    const response = this.fallback(name, { ...request, token });
    if (response.status >= 300) return response;
    const user = account ? fixtures.USERS.find((x) => x.account === account) : this.accountForLogin(name, request.body);
    const tenantId = user?.tenant_id ?? fixtures.TENANT_ID;
    const ctx: TenantCtx = { tenantId, userId: user?.id, studentId: user?.student_id ?? user?.children?.[0]?.id };
    if (name === 'authDevLogin' || name === 'authPasswordLogin' || name === 'authWechatLogin') await this.repository.recordLogin(ctx, user?.account ?? '', name === 'authPasswordLogin' ? String((request.body as Json)?.password ?? '') : undefined);
    if (name === 'authActivate' && account) await this.repository.activate(ctx, account);
    if (name === 'authGuardianBind' && account) await this.repository.bindGuardian(ctx, account, user?.children?.[0]?.id ?? 's1');
    if (name === 'consentGrant' && user) await this.repository.saveConsent(ctx, user.student_id ?? user.children?.[0]?.id ?? '', String((request.body as Json)?.purpose ?? ''), true);
    if (name === 'consentRevoke' && user) await this.repository.saveConsent(ctx, user.student_id ?? user.children?.[0]?.id ?? '', String(request.params?.purpose ?? ''), false);
    if (name === 'passportAddRecord' || name === 'passportUpdate') {
      const passport = response.body as Json;
      if (user?.student_id) await this.repository.savePassport(ctx, user.student_id, passport);
    }
    return response;
  }

  private accountForLogin(name: RouteName, body: unknown) {
    const b = (body ?? {}) as Json;
    if (name === 'authWechatLogin') { const code = String(b.code ?? ''); return fixtures.USERS.find((u) => u.account === (code.startsWith('guardian') ? 'parent01' : code.startsWith('new') ? 'student02' : 'student01')); }
    return fixtures.USERS.find((u) => u.account === String(b.account ?? ''));
  }
}
