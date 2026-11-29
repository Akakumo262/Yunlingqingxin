import { randomBytes, scrypt, scryptSync, timingSafeEqual } from 'node:crypto';
import type { Pool } from 'pg';
import { fixtures } from '@yunling/contracts/dist/mock';
import {
  ActivateReq,
  ConsentGrantReq,
  DevLoginReq,
  GuardianBindReq,
  PassportRecordReq,
  PassportUpdateReq,
  PasswordLoginReq,
  WechatLoginReq,
  type ActivityCard,
  type ClassPush,
  type ConsentItem,
  type ContentCard,
  type GuardianSummary,
  type HomeFeed,
  type Me,
  type RouteName,
  type Role,
  type StudentBrief,
} from '@yunling/contracts';
import { Role as Roles, Purpose } from '@yunling/contracts';
import { isDevLoginEnabled } from '../../config';
import { withTenantConnection, type TenantCtx } from '../../infra/db';
import { handleServiceError, parseZod, Problem } from '../../common/problem';
import { AuditService } from '../../common/audit';
import { CryptoEnvelopeService } from '../../common/crypto-envelope';
import { DirectoryRepository, type DirectoryUserRow } from '../../common/directory';
import { NotificationService } from '../../common/notifications';
import { PassportStampService } from '../../common/passport-stamp';
import type { CheckInService } from '../check-in/check-in.service';

type Req = {
  purpose?: string;
  params: Record<string, string>;
  query: Record<string, unknown>;
  body?: unknown;
  requestId?: string;
};
type Resp = { status: number; body: unknown };
type PrivacyLogItem = { at: string; viewer: string; what: string };

const DAY = 86_400_000;
const iso = () => new Date().toISOString();

function scryptAsync(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, 32, { N: 16384, r: 8, p: 1 }, (err, derivedKey) => {
      if (err) reject(err);
      else resolve(derivedKey as Buffer);
    });
  });
}

function encodeScryptSync(password: string): string {
  const salt = randomBytes(16);
  const derived = scryptSync(password, salt, 32, { N: 16384, r: 8, p: 1 });
  return `scrypt$${salt.toString('base64')}$${derived.toString('base64')}`;
}

async function encodeScryptAsync(password: string): Promise<string> {
  const salt = randomBytes(16);
  const derived = await scryptAsync(password, salt);
  return `scrypt$${salt.toString('base64')}$${derived.toString('base64')}`;
}

async function verifyScryptAsync(stored: string, password: string): Promise<boolean> {
  const [, saltB64, hashB64] = stored.split('$');
  if (!saltB64 || !hashB64) return false;
  const salt = Buffer.from(saltB64, 'base64');
  const expected = Buffer.from(hashB64, 'base64');
  const actual = await scryptAsync(password, salt);
  if (actual.byteLength !== expected.byteLength) return false;
  return timingSafeEqual(actual, expected);
}

// 模块初始化一次生成演示口令哈希与虚拟防侧信道哈希，请求期全程异步非阻塞校验
const DEMO_SCRYPT_HASH = encodeScryptSync(fixtures.DEMO_PASSWORD);
const DUMMY_SCRYPT_HASH = encodeScryptSync('__yunling_dummy_constant_time_guard__');

function toContentCard(c: any): ContentCard {
  const { body: _b, video_url: _v, author: _a, license: _l, reviewed_by: _r, takeaways: _t, related: _rel, ...rest } = c;
  return rest as ContentCard;
}

export class IdentityDailyRepository {
  public readonly crypto: CryptoEnvelopeService;
  public readonly directory: DirectoryRepository;
  public readonly passportStamp: PassportStampService;
  public readonly notifications: NotificationService;

  private readonly activated = new Map<string, boolean>();
  private readonly hashes = new Map<string, string>();
  private readonly consent = new Map<string, ConsentItem[]>();
  private readonly logs = new Map<string, PrivacyLogItem[]>();
  private readonly guardianChildren = new Map<string, string[]>();
  private readonly guardianTasksDone = new Set<string>();
  private readonly seededPgTenants = new Set<string>();

  constructor(
    private readonly pool: Pool | null,
    crypto?: CryptoEnvelopeService,
    directory?: DirectoryRepository,
    passportStamp?: PassportStampService,
    notifications?: NotificationService,
  ) {
    this.crypto = crypto ?? new CryptoEnvelopeService();
    this.directory = directory ?? new DirectoryRepository(pool, this.crypto);
    this.passportStamp = passportStamp ?? new PassportStampService(pool, this.crypto);
    this.notifications = notifications ?? new NotificationService(pool);

    for (const u of fixtures.USERS) {
      const k = this.ak(u.tenant_id, u.account);
      this.activated.set(k, !fixtures.UNACTIVATED.includes(u.account));
      this.hashes.set(k, DEMO_SCRYPT_HASH);
    }
    this.guardianChildren.set(this.ak(fixtures.TENANT_ID, 'parent01'), ['s1']);
  }

  private ak(t: string, a: string) {
    return `${t}:${a}`;
  }
  private sk(t: string, s: string) {
    return `${t}:${s}`;
  }

  async ensureSeeded(ctx: TenantCtx): Promise<void> {
    await this.directory.ensureSeeded(ctx);
    if (!this.pool || ctx.tenantId !== fixtures.TENANT_ID || this.seededPgTenants.has(ctx.tenantId)) return;
    await withTenantConnection(this.pool, ctx, async (client) => {
      for (const u of fixtures.USERS) {
        await client.query(
          `INSERT INTO app_runtime.account_credentials (tenant_id, account, password_hash)
           VALUES ($1, $2, $3)
           ON CONFLICT (tenant_id, account) DO NOTHING`,
          [ctx.tenantId, u.account, DEMO_SCRYPT_HASH],
        );
        if (!fixtures.UNACTIVATED.includes(u.account)) {
          await client.query(
            `INSERT INTO app_runtime.identity_accounts (tenant_id, account, activated_at)
             VALUES ($1, $2, now())
             ON CONFLICT (tenant_id, account) DO NOTHING`,
            [ctx.tenantId, u.account],
          );
        }
      }
      await client.query(
        `INSERT INTO app_runtime.guardian_links (tenant_id, guardian_account, student_id, status)
         VALUES ($1, 'parent01', 's1', 'active')
         ON CONFLICT (tenant_id, guardian_account, student_id) DO NOTHING`,
        [ctx.tenantId],
      );
      this.seededPgTenants.add(ctx.tenantId);
    });
  }

  async verifyDummyPassword(password: string): Promise<void> {
    await verifyScryptAsync(DUMMY_SCRYPT_HASH, password);
  }

  async passwordMatches(ctx: TenantCtx, account: string, password: string): Promise<boolean> {
    await this.ensureSeeded(ctx);
    if (!this.pool) {
      const stored = this.hashes.get(this.ak(ctx.tenantId, account));
      if (!stored) {
        await verifyScryptAsync(DUMMY_SCRYPT_HASH, password);
        return false;
      }
      return verifyScryptAsync(stored, password);
    }
    return withTenantConnection(this.pool, ctx, async (c) => {
      const r = await c.query<{ password_hash: string }>(
        `SELECT password_hash FROM app_runtime.account_credentials WHERE tenant_id = $1 AND account = $2`,
        [ctx.tenantId, account],
      );
      if (!r.rows[0]?.password_hash) {
        await verifyScryptAsync(DUMMY_SCRYPT_HASH, password);
        return false;
      }
      return verifyScryptAsync(r.rows[0].password_hash, password);
    });
  }

  async credential(ctx: TenantCtx, account: string, password: string): Promise<void> {
    const k = this.ak(ctx.tenantId, account);
    let encoded = this.hashes.get(k);
    if (!encoded) {
      encoded = await encodeScryptAsync(password);
      this.hashes.set(k, encoded);
    }
    if (this.pool) {
      await withTenantConnection(this.pool, ctx, async (c) => {
        await c.query(
          `INSERT INTO app_runtime.account_credentials (tenant_id, account, password_hash)
           VALUES ($1, $2, $3)
           ON CONFLICT (tenant_id, account) DO NOTHING`,
          [ctx.tenantId, account, encoded],
        );
      });
    }
  }

  async isActivated(ctx: TenantCtx, account: string): Promise<boolean> {
    await this.ensureSeeded(ctx);
    if (!this.pool) return this.activated.get(this.ak(ctx.tenantId, account)) ?? false;
    return withTenantConnection(this.pool, ctx, async (c) => {
      const r = await c.query<{ activated_at: string | null }>(
        `SELECT activated_at FROM app_runtime.identity_accounts WHERE tenant_id = $1 AND account = $2`,
        [ctx.tenantId, account],
      );
      return Boolean(r.rows[0]?.activated_at);
    });
  }

  async activate(ctx: TenantCtx, account: string): Promise<void> {
    this.activated.set(this.ak(ctx.tenantId, account), true);
    if (this.pool) {
      await withTenantConnection(this.pool, ctx, async (c) => {
        await c.query(
          `INSERT INTO app_runtime.identity_accounts (tenant_id, account, activated_at)
           VALUES ($1, $2, now())
           ON CONFLICT (tenant_id, account) DO UPDATE SET activated_at = now(), updated_at = now()`,
          [ctx.tenantId, account],
        );
        await c.query(
          `INSERT INTO app_runtime.activation_records (tenant_id, account, method) VALUES ($1, $2, 'school_code')`,
          [ctx.tenantId, account],
        );
      });
    }
  }

  async bind(ctx: TenantCtx, guardianAccount: string, studentId: string): Promise<void> {
    const k = this.ak(ctx.tenantId, guardianAccount);
    const existing = this.guardianChildren.get(k) ?? [];
    if (!existing.includes(studentId)) this.guardianChildren.set(k, [...existing, studentId]);
    await this.activate(ctx, guardianAccount);
    if (this.pool) {
      await withTenantConnection(this.pool, ctx, async (c) => {
        await c.query(
          `INSERT INTO app_runtime.guardian_links (tenant_id, guardian_account, student_id, status)
           VALUES ($1, $2, $3, 'active')
           ON CONFLICT (tenant_id, guardian_account, student_id) DO UPDATE SET status = 'active', updated_at = now()`,
          [ctx.tenantId, guardianAccount, studentId],
        );
      });
    }
  }

  async getGuardianChildren(ctx: TenantCtx, guardianAccount: string): Promise<StudentBrief[]> {
    await this.ensureSeeded(ctx);
    let ids: string[];
    if (this.pool) {
      const q = await withTenantConnection(this.pool, ctx, (c) =>
        c.query<{ student_id: string }>(
          `SELECT student_id FROM app_runtime.guardian_links WHERE tenant_id = $1 AND guardian_account = $2 AND status = 'active' ORDER BY student_id`,
          [ctx.tenantId, guardianAccount],
        ),
      );
      ids = q.rows.map((x) => x.student_id);
    } else {
      ids = this.guardianChildren.get(this.ak(ctx.tenantId, guardianAccount)) ?? [];
    }
    const out: StudentBrief[] = [];
    for (const id of ids) {
      const stu = await this.directory.findStudent(ctx, id);
      if (stu) out.push({ id: stu.id, name: stu.name, class_name: stu.class_name });
      else {
        const idx = Number(id.replace(/^s/, '')) - 1;
        out.push({ id, name: fixtures.STUDENT_NAMES[idx] ?? id, class_name: fixtures.CLASS_NAME });
      }
    }
    return out;
  }

  async guardianUserIdsForStudent(ctx: TenantCtx, studentId: string): Promise<string[]> {
    await this.ensureSeeded(ctx);
    let accounts: string[];
    if (this.pool) {
      const q = await withTenantConnection(this.pool, ctx, (c) =>
        c.query<{ guardian_account: string }>(
          `SELECT guardian_account FROM app_runtime.guardian_links WHERE tenant_id = $1 AND student_id = $2 AND status = 'active'`,
          [ctx.tenantId, studentId],
        ),
      );
      accounts = q.rows.map((r) => r.guardian_account);
    } else {
      accounts = [];
      for (const [k, sids] of this.guardianChildren.entries()) {
        if (k.startsWith(`${ctx.tenantId}:`) && sids.includes(studentId)) {
          accounts.push(k.slice(ctx.tenantId.length + 1));
        }
      }
    }
    const ids: string[] = [];
    for (const acc of accounts) {
      const u = await this.directory.findUserByAccount(ctx, acc);
      if (u) ids.push(u.id);
    }
    return ids;
  }

  async consents(ctx: TenantCtx, studentId: string): Promise<ConsentItem[]> {
    // 严格从不可变 fixtures.CONSENTS 深拷贝基线，杜绝跨租户内存污染（P0-04）
    const baseline: ConsentItem[] = fixtures.CONSENTS.map((x) => ({
      ...x,
      ...(x.granted ? { granted_at: '2026-11-01T00:00:00.000Z' } : {}),
    }));
    if (this.pool) {
      const q = await withTenantConnection(this.pool, ctx, (c) =>
        c.query<{ purpose: ConsentItem['purpose']; granted: boolean; version: string; granted_at: Date | string }>(
          `SELECT DISTINCT ON (purpose) purpose, granted, version, decided_at AS granted_at
             FROM app_runtime.consent_records
            WHERE tenant_id = $1 AND student_id = $2
            ORDER BY purpose, decided_at DESC, id DESC`,
          [ctx.tenantId, studentId],
        ),
      );
      const state = new Map(
        q.rows.map((x) => [
          x.purpose,
          {
            granted: x.granted,
            version: x.version,
            granted_at: x.granted ? new Date(x.granted_at).toISOString() : undefined,
          },
        ]),
      );
      return baseline.map((x) => {
        const override = state.get(x.purpose);
        if (!override) return x;
        const merged: ConsentItem = { ...x, granted: override.granted, version: override.version };
        if (override.granted_at) merged.granted_at = override.granted_at;
        else delete merged.granted_at;
        return merged;
      });
    }
    const mem = this.consent.get(this.sk(ctx.tenantId, studentId));
    return mem ? mem.map((x) => ({ ...x })) : baseline;
  }

  async saveConsent(ctx: TenantCtx, studentId: string, purpose: string, granted: boolean): Promise<ConsentItem | undefined> {
    const list = await this.consents(ctx, studentId);
    const target = list.find((v) => v.purpose === purpose);
    if (!target) return undefined;
    target.granted = granted;
    if (granted) target.granted_at = iso();
    else delete target.granted_at;

    if (!this.pool) {
      this.consent.set(this.sk(ctx.tenantId, studentId), list.map((x) => ({ ...x })));
    } else {
      await withTenantConnection(this.pool, ctx, async (c) => {
        await c.query(
          `INSERT INTO app_runtime.consent_records (tenant_id, student_id, purpose, granted, version)
           VALUES ($1, $2, $3, $4, 'demo-1')`,
          [ctx.tenantId, studentId, purpose, granted],
        );
      });
    }
    return target;
  }

  async appendLog(ctx: TenantCtx, studentId: string, viewer: string, what: string, purpose?: string): Promise<void> {
    if (!studentId) return;
    const entry = { at: iso(), viewer, what };
    const k = this.sk(ctx.tenantId, studentId);
    this.logs.set(k, [entry, ...(this.logs.get(k) ?? [])]);
    if (this.pool) {
      await withTenantConnection(this.pool, ctx, async (c) => {
        await c.query(
          `INSERT INTO app_runtime.privacy_access_logs (tenant_id, student_id, viewer_role, data_domain, purpose)
           VALUES ($1, $2, $3, $4, $5)`,
          [ctx.tenantId, studentId, viewer, what, purpose ?? null],
        );
      });
    }
  }

  async privacy(ctx: TenantCtx, studentId: string): Promise<PrivacyLogItem[]> {
    if (!studentId) return [];
    if (this.pool) {
      const q = await withTenantConnection(this.pool, ctx, (c) =>
        c.query<{ at: Date | string; viewer: string; what: string }>(
          `SELECT accessed_at AS at, viewer_role AS viewer, data_domain AS what
             FROM app_runtime.privacy_access_logs
            WHERE tenant_id = $1 AND student_id = $2
            ORDER BY accessed_at DESC, id DESC`,
          [ctx.tenantId, studentId],
        ),
      );
      return q.rows.map((r) => ({ at: new Date(r.at).toISOString(), viewer: r.viewer, what: r.what }));
    }
    return [...(this.logs.get(this.sk(ctx.tenantId, studentId)) ?? [])];
  }

  async markGuardianTaskDone(ctx: TenantCtx, userId: string, weekKey: number): Promise<void> {
    this.guardianTasksDone.add(`${ctx.tenantId}:${userId}:${weekKey}`);
    if (this.pool) {
      await withTenantConnection(this.pool, ctx, async (c) => {
        await c.query(
          `INSERT INTO app_runtime.guardian_task_progress (tenant_id, user_id, week_key)
           VALUES ($1, $2, $3)
           ON CONFLICT (tenant_id, user_id, week_key) DO NOTHING`,
          [ctx.tenantId, userId, weekKey],
        );
      });
    }
  }

  async isGuardianTaskDone(ctx: TenantCtx, userId: string, weekKey: number): Promise<boolean> {
    if (!this.pool) return this.guardianTasksDone.has(`${ctx.tenantId}:${userId}:${weekKey}`);
    return withTenantConnection(this.pool, ctx, async (c) => {
      const r = await c.query(
        `SELECT 1 FROM app_runtime.guardian_task_progress WHERE tenant_id = $1 AND user_id = $2 AND week_key = $3`,
        [ctx.tenantId, userId, weekKey],
      );
      return (r.rowCount ?? 0) > 0;
    });
  }
}

export interface IdentityDailyDeps {
  checkInService?: CheckInService;
  hasActiveL3Alert?: (ctx: TenantCtx, studentId: string) => Promise<boolean>;
  recommendContentsForHome?: (ctx: TenantCtx, user: DirectoryUserRow) => Promise<ContentCard[]>;
  listParentCourses?: (ctx: TenantCtx, user: DirectoryUserRow) => Promise<ContentCard[]>;
  getPlansActivitiesForHome?: (
    ctx: TenantCtx,
    user: DirectoryUserRow,
  ) => Promise<{
    micro_action: HomeFeed['micro_action'];
    plan: HomeFeed['plan'];
    activities: ActivityCard[];
  }>;
  listClassPushesForHome?: (ctx: TenantCtx, user: DirectoryUserRow) => Promise<ClassPush[]>;
  countUnreadNotesForGuardian?: (ctx: TenantCtx, studentId: string) => Promise<number>;
}

export class IdentityDailyService {
  constructor(
    private readonly repo: IdentityDailyRepository,
    private readonly audit = new AuditService(null),
    private readonly deps: IdentityDailyDeps = {},
  ) {}

  private defaultTenantCtx(): TenantCtx {
    return { tenantId: fixtures.TENANT_ID };
  }

  private userCtx(u: DirectoryUserRow, studentId?: string): TenantCtx {
    return { tenantId: u.tenant_id, userId: u.id, studentId: studentId ?? u.student_id };
  }

  private toMe(u: DirectoryUserRow, children?: StudentBrief[]): Me {
    const out: Me = {
      id: u.id,
      tenant_id: u.tenant_id,
      name: u.name,
      roles: u.roles,
      purposes: u.purposes,
      ...(u.school_name ? { school_name: u.school_name } : {}),
      ...(u.class_id ? { class_id: u.class_id } : {}),
      ...(u.class_name ? { class_name: u.class_name } : {}),
      ...(u.student_id ? { student_id: u.student_id } : {}),
      ...(u.nickname ? { nickname: u.nickname } : {}),
      ...(u.institution_name ? { institution_name: u.institution_name } : {}),
      ...(u.roles.includes(Roles.guardian) ? { children: children ?? [] } : {}),
    };
    return out;
  }

  private async requireUser(
    account: string | undefined,
    roles: Role[],
    purpose: string | undefined,
    expectedPurpose: string | undefined,
    action: string,
    requestId?: string,
    tenantId = fixtures.TENANT_ID,
  ): Promise<DirectoryUserRow> {
    const u = await this.repo.directory.findUserByAccount({ tenantId }, account);
    if (!u) throw new Problem(401, 'UNAUTHENTICATED', '未登录或登录已过期');
    if (roles.length && !roles.some((r) => u.roles.includes(r))) {
      await this.audit.recordPersistent(
        {
          actorId: u.id,
          actorRole: u.roles[0],
          purpose: purpose ?? null,
          action,
          resourceType: 'identity_daily',
          result: 'deny',
          requestId,
        },
        { tenantId: u.tenant_id, account: u.account },
      );
      throw new Problem(403, 'FORBIDDEN', '当前角色无权访问');
    }
    if (expectedPurpose && (purpose !== expectedPurpose || !u.purposes.includes(expectedPurpose as any))) {
      await this.audit.recordPersistent(
        {
          actorId: u.id,
          actorRole: u.roles[0],
          purpose: purpose ?? null,
          action,
          resourceType: 'identity_daily',
          result: 'deny',
          requestId,
        },
        { tenantId: u.tenant_id, account: u.account },
      );
      throw new Problem(403, 'PURPOSE_DENIED', '目的码不允许', `该接口要求 ${expectedPurpose}，当前为 ${purpose ?? '未携带'}`);
    }
    return u;
  }

  private async auditedAllow(u: DirectoryUserRow, action: string, purpose?: string, resourceId?: string, requestId?: string) {
    await this.audit.recordPersistent(
      {
        actorId: u.id,
        actorRole: u.roles[0],
        purpose: purpose ?? null,
        action,
        resourceType: 'identity_daily',
        resourceId: resourceId ?? null,
        result: 'allow',
        requestId,
      },
      { tenantId: u.tenant_id, account: u.account },
    );
  }

  async isActivated(ctx: TenantCtx, account: string): Promise<boolean> {
    return this.repo.isActivated(ctx, account);
  }

  async resolveSubjectStudentIds(ctx: TenantCtx, user: DirectoryUserRow): Promise<string[]> {
    const out = new Set<string>();
    if (user.student_id) out.add(user.student_id);
    if (user.roles.includes(Roles.guardian)) {
      const boundChildren = await this.repo.getGuardianChildren(ctx, user.account);
      if (boundChildren[0]?.id) out.add(boundChildren[0].id);
    }
    return [...out];
  }

  async recordSensitive(
    account: string,
    route: RouteName,
    studentId: string | undefined | null,
    options: { instrumentName?: string; tenantId?: string; purpose?: string; requestId?: string } = {},
  ): Promise<void> {
    // 严禁任何 || 's1' 回退或对列表接口误刷单生隐私日志（P0-06）
    if (!studentId || route === 'caseList') return;
    const tenantId = options.tenantId ?? fixtures.TENANT_ID;
    const u = await this.repo.directory.findUserByAccount({ tenantId }, account);
    if (!u) return;
    if (!u.roles.some((r) => [Roles.headTeacher, Roles.psychologist, Roles.schoolLeader].includes(r as any))) return;
    if (u.student_id && u.student_id === studentId) return;

    const viewer = u.roles.includes(Roles.headTeacher)
      ? '班主任'
      : u.roles.includes(Roles.psychologist)
        ? '心理老师'
        : '校领导';
    const domain =
      route === 'studentCard'
        ? '心情趋势'
        : route === 'assessmentReport'
          ? options.instrumentName
            ? `《${options.instrumentName}》的结果`
            : '测评报告'
          : route === 'caseGet'
            ? '个案记录目录'
            : '成长资料';

    await this.repo.appendLog(this.userCtx(u, studentId), studentId, viewer, domain, options.purpose);
    await this.auditedAllow(u, `privacy.${route}`, options.purpose, studentId, options.requestId);
  }

  async handle(name: RouteName, r: Req, account?: string, tenantId = fixtures.TENANT_ID): Promise<Resp> {
    try {
      const baseCtx: TenantCtx = { tenantId };

      if (name === 'authDevLogin') {
        if (!isDevLoginEnabled()) {
          throw new Problem(404, 'NOT_FOUND', '未开启演示登录');
        }
        const b = parseZod(DevLoginReq, r.body);
        const u = await this.repo.directory.findUserByAccount(baseCtx, b.account);
        if (!u) throw new Problem(401, 'UNAUTHENTICATED', '账号不存在');
        const ctx = this.userCtx(u);
        await this.repo.credential(ctx, u.account, fixtures.DEMO_PASSWORD);
        await this.auditedAllow(u, 'auth.dev_login', undefined, u.id, r.requestId);
        return { status: 200, body: { activated: await this.repo.isActivated(ctx, u.account) } };
      }

      if (name === 'authPasswordLogin') {
        const b = parseZod(PasswordLoginReq, r.body);
        const u = await this.repo.directory.findUserByAccount(baseCtx, b.account);
        if (!u) {
          await this.repo.verifyDummyPassword(b.password);
          throw new Problem(401, 'UNAUTHENTICATED', '账号或密码不正确');
        }
        const ctx = this.userCtx(u);
        if (!(await this.repo.passwordMatches(ctx, u.account, b.password))) {
          throw new Problem(401, 'UNAUTHENTICATED', '账号或密码不正确');
        }
        await this.auditedAllow(u, 'auth.password_login', undefined, u.id, r.requestId);
        return { status: 200, body: { activated: await this.repo.isActivated(ctx, u.account) } };
      }

      if (name === 'authWechatLogin') {
        const b = parseZod(WechatLoginReq, r.body);
        const mappedAccount = b.code.startsWith('guardian')
          ? 'parent01'
          : b.code.startsWith('new')
            ? 'student02'
            : 'student01';
        const u = await this.repo.directory.findUserByAccount(baseCtx, mappedAccount);
        if (!u) throw new Problem(401, 'UNAUTHENTICATED', '账号不存在');
        const ctx = this.userCtx(u);
        await this.auditedAllow(u, 'auth.wechat_login', undefined, u.id, r.requestId);
        return { status: 200, body: { activated: await this.repo.isActivated(ctx, u.account) } };
      }

      if (name === 'authActivate') {
        const u = await this.requireUser(account, [Roles.student], r.purpose, undefined, 'auth.activate', r.requestId, tenantId);
        const b = parseZod(ActivateReq, r.body);
        const ctx = this.userCtx(u);
        await this.repo.directory.verifyStudentSnoLast4(ctx, u.student_id, b.school_code, b.sno_last4);
        await this.repo.activate(ctx, u.account);
        await this.auditedAllow(u, 'auth.activate', undefined, u.student_id, r.requestId);
        return { status: 200, body: this.toMe(u) };
      }

      if (name === 'authGuardianBind') {
        const u = await this.requireUser(account, [Roles.guardian], r.purpose, undefined, 'auth.guardian_bind', r.requestId, tenantId);
        const b = parseZod(GuardianBindReq, r.body);
        if (b.sms_code !== fixtures.DEMO_SMS_CODE) {
          throw new Problem(422, 'VALIDATION_FAILED', '短信验证码不正确');
        }
        const ctx = this.userCtx(u);
        const matched = await this.repo.directory.matchStudentForGuardianBind(ctx, b.school_code, b.sno_last4, b.phone);
        await this.repo.bind(ctx, u.account, matched.id);
        const children = await this.repo.getGuardianChildren(ctx, u.account);
        await this.auditedAllow(u, 'auth.guardian_bind', undefined, matched.id, r.requestId);
        return { status: 200, body: this.toMe(u, children) };
      }

      if (name === 'noticeList' || name === 'noticeRead' || name === 'noticeReadAll') {
        const u = await this.requireUser(account, [], r.purpose, undefined, `notice.${name}`, r.requestId, tenantId);
        const ctx = this.userCtx(u);
        if (name === 'noticeList') {
          return { status: 200, body: await this.repo.notifications.list(ctx, u.id) };
        }
        if (name === 'noticeRead') {
          const item = await this.repo.notifications.markRead(ctx, u.id, r.params.id);
          await this.auditedAllow(u, 'notice.read', undefined, r.params.id, r.requestId);
          return { status: 200, body: item };
        }
        const res = await this.repo.notifications.markAllRead(ctx, u.id);
        await this.auditedAllow(u, 'notice.read_all', undefined, undefined, r.requestId);
        return { status: 200, body: res };
      }

      if (name === 'guardianTaskDone') {
        const u = await this.requireUser(account, [Roles.guardian], r.purpose, Purpose.growth, 'guardian.task_done', r.requestId, tenantId);
        const ctx = this.userCtx(u);
        const weekKey = Math.floor(Date.now() / (7 * DAY));
        await this.repo.markGuardianTaskDone(ctx, u.id, weekKey);
        await this.auditedAllow(u, 'guardian.task_done', Purpose.growth, u.id, r.requestId);
        return { status: 200, body: { done: true } };
      }

      const roles: Role[] =
        name === 'me'
          ? []
          : name === 'guardianSummary'
            ? [Roles.guardian]
            : name === 'mePrivacy' || name === 'consentGrant' || name === 'consentRevoke'
              ? [Roles.student, Roles.guardian]
              : [Roles.student];
      const expected = ['homeGet', 'passportGet', 'passportAddRecord', 'passportUpdate', 'guardianSummary'].includes(name)
        ? Purpose.growth
        : undefined;

      const u = await this.requireUser(account, roles, r.purpose, expected, `identity_daily.${name}`, r.requestId, tenantId);
      const ctx = this.userCtx(u);
      const boundChildren = u.roles.includes(Roles.guardian) ? await this.repo.getGuardianChildren(ctx, u.account) : [];

      if (name === 'me') {
        return { status: 200, body: this.toMe(u, boundChildren) };
      }

      if (name === 'guardianSummary') {
        if (!boundChildren.length) {
          throw new Problem(409, 'CONFLICT', '还没有绑定孩子');
        }
        const requestedChildId = typeof r.query.student_id === 'string' && r.query.student_id ? r.query.student_id : undefined;
        const child = requestedChildId ? boundChildren.find((c) => c.id === requestedChildId) : boundChildren[0];
        if (!child) {
          await this.audit.recordPersistent(
            { actorId: u.id, actorRole: u.roles[0], purpose: expected ?? null, action: 'guardian.summary', resourceType: 'student', resourceId: requestedChildId, result: 'deny', requestId: r.requestId },
            { tenantId: u.tenant_id, account: u.account },
          );
          throw new Problem(403, 'FORBIDDEN', '无权查看非绑定孩子的摘要');
        }
        const childCtx = this.userCtx(u, child.id);
        const consents = await this.repo.consents(childCtx, child.id);
        const trendOpen = consents.some((c) => c.purpose === 'guardian_trend' && c.granted);
        const hasCrisis = (await this.deps.hasActiveL3Alert?.(childCtx, child.id)) ?? false;
        const weekKey = Math.floor(Date.now() / (7 * DAY));
        const tasks = [
          '和孩子一起走路去买一次菜，路上聊聊学校里好玩的事',
          '让孩子教您一样他会而您不会的事',
          '一起翻翻老照片，讲讲他小时候的事',
          '饭桌上每人说一件今天的小事，您先说',
        ];
        const taskDone = await this.repo.isGuardianTaskDone(ctx, u.id, weekKey);
        const unread = await this.repo.notifications.unreadCount(ctx, u.id);
        const notesUnread = this.deps.countUnreadNotesForGuardian
          ? await this.deps.countUnreadNotesForGuardian(childCtx, child.id)
          : 0;
        const courses = this.deps.listParentCourses
          ? await this.deps.listParentCourses(ctx, u)
          : fixtures.CONTENTS.filter((x: any) => x.status === 'published' && x.channel === 'parent').map((x: any) => toContentCard(x));

        const summary: GuardianSummary = {
          child,
          week_text: trendOpen
            ? '这一周孩子整体平稳，日常学习与活动节奏正常。感谢您的耐心倾听与陪伴。'
            : '孩子这周在正常使用平台。具体的心情记录由孩子自己决定是否向您开放。',
          suggestions: [
            '晚饭后留十分钟，只听不评价',
            '问一句“这周有什么事让你笑了”',
            '周末一起做一件不看手机的事',
          ],
          task: {
            title: tasks[weekKey % tasks.length],
            minutes: 3,
            done: taskDone,
          },
          courses,
          crisis_notice: hasCrisis
            ? {
                text: '孩子刚才主动向老师求助，老师已经在跟进。',
                steps: [
                  '先别追问原因，告诉孩子“我在”',
                  '保持电话畅通，班主任会联系您',
                  '今晚尽量有人陪在孩子身边',
                ],
              }
            : null,
          notes_unread: notesUnread,
          unread,
        };
        await this.auditedAllow(u, 'guardian.summary', expected, child.id, r.requestId);
        return { status: 200, body: summary };
      }

      if (u.roles.includes(Roles.guardian) && !boundChildren.length) {
        throw new Problem(409, 'CONFLICT', '还没有绑定孩子');
      }
      const sid = u.student_id ?? boundChildren[0]?.id ?? '';
      const studentCtx = this.userCtx(u, sid);

      if (name === 'mePrivacy') {
        return {
          status: 200,
          body: {
            access_logs: await this.repo.privacy(studentCtx, sid),
            consents: await this.repo.consents(studentCtx, sid),
          },
        };
      }

      if (name === 'consentGrant' || name === 'consentRevoke') {
        const p = name === 'consentGrant' ? parseZod(ConsentGrantReq, r.body).purpose : r.params.purpose;
        if (u.roles.includes(Roles.guardian) && p === 'guardian_trend') {
          await this.audit.recordPersistent(
            {
              actorId: u.id,
              actorRole: u.roles[0],
              purpose: r.purpose ?? null,
              action: `consent.${name === 'consentGrant' ? 'grant' : 'revoke'}`,
              resourceType: 'consent',
              resourceId: p,
              result: 'deny',
              requestId: r.requestId,
            },
            { tenantId: u.tenant_id, account: u.account },
          );
          throw new Problem(403, 'FORBIDDEN', '具体的心情记录由孩子自己决定是否向家长开放');
        }
        const list = await this.repo.consents(studentCtx, sid);
        const current = list.find((x) => x.purpose === p);
        if (!current) throw new Problem(404, 'NOT_FOUND', '同意项不存在');
        if (name === 'consentRevoke' && current.required) {
          throw new Problem(409, 'CONFLICT', '基础服务的同意不能单独撤回', '如需停止使用，请联系学校注销账号');
        }
        const item = await this.repo.saveConsent(studentCtx, sid, p, name === 'consentGrant');
        await this.auditedAllow(u, `consent.${name === 'consentGrant' ? 'grant' : 'revoke'}`, r.purpose, p, r.requestId);
        return { status: 201, body: item };
      }

      if (name === 'passportGet') {
        return { status: 200, body: await this.repo.passportStamp.getPassport(studentCtx, sid) };
      }

      if (name === 'passportUpdate') {
        const b = parseZod(PassportUpdateReq, r.body);
        const updated = await this.repo.passportStamp.updateStrengths(studentCtx, sid, b.strengths);
        await this.auditedAllow(u, 'passport.update', expected, sid, r.requestId);
        return { status: 200, body: updated };
      }

      if (name === 'passportAddRecord') {
        const b = parseZod(PassportRecordReq, r.body);
        const updated = await this.repo.passportStamp.stamp(studentCtx, sid, {
          edu: b.edu,
          title: b.title,
          reflection: b.reflection,
          source: 'self',
        });
        await this.auditedAllow(u, 'passport.add_record', expected, sid, r.requestId);
        return { status: 201, body: updated };
      }

      if (name === 'homeGet') {
        const dates = [6, 5, 4, 3, 2, 1, 0].map((d) => new Date(Date.now() - d * DAY).toISOString().slice(0, 10));
        const checkInActor = {
          tenantId: u.tenant_id,
          userId: u.id,
          studentId: sid,
          account: u.account,
          roles: u.roles,
          purposes: u.purposes,
          activePurpose: expected,
          requestId: r.requestId,
        };
        const todayCheckIn = this.deps.checkInService
          ? await this.deps.checkInService.todayLatest(checkInActor, dates[6])
          : null;
        const week = this.deps.checkInService
          ? await this.deps.checkInService.week(checkInActor, dates)
          : dates.map((date) => ({ date, mood: null }));
        const unread = await this.repo.notifications.unreadCount(ctx, u.id);

        let recommended: ContentCard[] = [];
        if (this.deps.recommendContentsForHome) {
          recommended = await this.deps.recommendContentsForHome(ctx, u);
        } else {
          for (const item of fixtures.CONTENTS) {
            if (item.status !== 'published' || item.channel === 'parent' || item.channel === 'teacher') continue;
            if (!recommended.some((x) => x.channel === item.channel)) {
              recommended.push(toContentCard(item));
            }
            if (recommended.length >= 4) break;
          }
        }
        const dayIdx = Math.floor(Date.now() / DAY) % fixtures.MICRO_ACTIONS.length;
        const actionSeed = fixtures.MICRO_ACTIONS[dayIdx];
        const plansActivities = this.deps.getPlansActivitiesForHome
          ? await this.deps.getPlansActivitiesForHome(ctx, u)
          : {
              micro_action: { id: `ma${dayIdx}`, title: actionSeed.title, minutes: 3, edu: actionSeed.edu, done: false },
              plan: null,
              activities: [],
            };
        const fromTeacher = this.deps.listClassPushesForHome
          ? await this.deps.listClassPushesForHome(ctx, u)
          : [];
        const home: HomeFeed = {
          today_check_in: todayCheckIn,
          week,
          micro_action: plansActivities.micro_action,
          recommended,
          from_teacher: fromTeacher,
          plan: plansActivities.plan,
          activities: plansActivities.activities,
          unread,
        };
        return { status: 200, body: home };
      }

      throw new Problem(404, 'NOT_FOUND', '接口不存在');
    } catch (e) {
      return handleServiceError(e, r.requestId);
    }
  }
}
