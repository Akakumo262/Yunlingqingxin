import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { Problem } from './problem';
import { AuditService } from './audit';
import { DirectoryRepository } from './directory';
import { withTenantConnection, type TenantCtx } from '../infra/db';

interface RefreshTokenRecord {
  id: number;
  tenant_id: string;
  account: string;
  family_id: string;
  token_hash: string;
  expires_at: string;
  revoked_at: string | null;
  replaced_by_hash: string | null;
  created_at: string;
}

function sha256Hex(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/**
 * 刷新令牌家族（ARCH-05 / 底座三）：
 * - 只存储 SHA-256 哈希，每次刷新单事务原子吊销旧令牌并签发同族新令牌；
 * - 一旦检测到已吊销的旧令牌被重放，立即原子吊销整个 family_id 下全部活跃令牌并持久化安全审计告警。
 */
export class RefreshTokenFamily {
  private memSeq = 0;
  private readonly memory = new Map<string, RefreshTokenRecord>();
  private readonly directory: DirectoryRepository;

  constructor(
    private readonly pool: Pool | null,
    private readonly audit?: AuditService,
    directory?: DirectoryRepository,
  ) {
    this.directory = directory ?? new DirectoryRepository(pool);
  }

  private async recordReplayAudit(tenantId: string, account: string, familyId: string): Promise<void> {
    if (!this.audit) return;
    const actor = await this.directory.findUserByAccount({ tenantId }, account).catch(() => null);
    await this.audit.recordPersistent(
      {
        actorId: actor?.id ?? null,
        actorRole: actor?.roles[0] ?? null,
        action: 'auth.refresh_replay_detected',
        resourceType: 'session',
        resourceId: familyId,
        result: 'deny',
      },
      { tenantId, account, detail: { family_id: familyId } },
    );
  }

  private mk(tenantId: string, tokenHash: string): string {
    return `${tenantId}:${tokenHash}`;
  }

  async issue(ctx: TenantCtx, account: string, ttlSec: number, existingFamilyId?: string) {
    const familyId = existingFamilyId ?? `fam-${randomUUID()}`;
    const refreshToken = `rt-${randomUUID()}-${randomBytes(16).toString('hex')}`;
    const tokenHash = sha256Hex(refreshToken);
    const now = new Date();
    const expiresAt = new Date(now.getTime() + ttlSec * 1000).toISOString();

    if (!this.pool) {
      this.memory.set(this.mk(ctx.tenantId, tokenHash), {
        id: ++this.memSeq,
        tenant_id: ctx.tenantId,
        account,
        family_id: familyId,
        token_hash: tokenHash,
        expires_at: expiresAt,
        revoked_at: null,
        replaced_by_hash: null,
        created_at: now.toISOString(),
      });
      return { refreshToken, familyId, tokenHash };
    }

    await withTenantConnection(this.pool, ctx, async (client) => {
      await client.query(
        `INSERT INTO app_runtime.refresh_tokens (tenant_id, account, family_id, token_hash, expires_at)
         VALUES ($1, $2, $3, $4, $5::timestamptz)`,
        [ctx.tenantId, account, familyId, tokenHash, expiresAt],
      );
    });
    return { refreshToken, familyId, tokenHash };
  }

  async rotate(ctx: TenantCtx, rawRefreshToken: string, ttlSec: number): Promise<{ account: string; refreshToken: string; familyId: string }> {
    const oldHash = sha256Hex(rawRefreshToken);
    const nextRefreshToken = `rt-${randomUUID()}-${randomBytes(16).toString('hex')}`;
    const nextHash = sha256Hex(nextRefreshToken);
    const expiresAt = new Date(Date.now() + ttlSec * 1000).toISOString();

    if (!this.pool) {
      const existing = this.memory.get(this.mk(ctx.tenantId, oldHash));
      if (!existing) throw new Problem(401, 'UNAUTHENTICATED', '刷新令牌无效');
      if (existing.revoked_at !== null) {
        const nowIso = new Date().toISOString();
        for (const rec of this.memory.values()) {
          if (rec.tenant_id === ctx.tenantId && rec.family_id === existing.family_id && rec.revoked_at === null) {
            rec.revoked_at = nowIso;
          }
        }
        await this.recordReplayAudit(ctx.tenantId, existing.account, existing.family_id);
        throw new Problem(401, 'UNAUTHENTICATED', '检测到刷新令牌重放，已吊销整族会话');
      }
      if (Date.parse(existing.expires_at) <= Date.now()) {
        throw new Problem(401, 'UNAUTHENTICATED', '刷新令牌已过期');
      }
      existing.revoked_at = new Date().toISOString();
      existing.replaced_by_hash = nextHash;
      this.memory.set(this.mk(ctx.tenantId, nextHash), {
        id: ++this.memSeq,
        tenant_id: ctx.tenantId,
        account: existing.account,
        family_id: existing.family_id,
        token_hash: nextHash,
        expires_at: expiresAt,
        revoked_at: null,
        replaced_by_hash: null,
        created_at: new Date().toISOString(),
      });
      return { account: existing.account, refreshToken: nextRefreshToken, familyId: existing.family_id };
    }

    // 注意：检测到重放时必须先 COMMIT 整族吊销，再抛出 401，防止事务回滚吃掉吊销结果
    const outcome = await withTenantConnection(this.pool, ctx, async (client) => {
      const res = await client.query<RefreshTokenRecord>(
        `SELECT id, tenant_id, account, family_id, token_hash, expires_at, revoked_at, replaced_by_hash, created_at
           FROM app_runtime.refresh_tokens
          WHERE tenant_id = $1 AND token_hash = $2
          FOR UPDATE`,
        [ctx.tenantId, oldHash],
      );
      const row = res.rows[0];
      if (!row) return { kind: 'invalid' as const };
      if (row.revoked_at !== null) {
        await client.query(
          `UPDATE app_runtime.refresh_tokens
              SET revoked_at = now()
            WHERE tenant_id = $1 AND family_id = $2 AND revoked_at IS NULL`,
          [ctx.tenantId, row.family_id],
        );
        return { kind: 'replay' as const, account: row.account, familyId: row.family_id };
      }
      if (new Date(row.expires_at).getTime() <= Date.now()) {
        return { kind: 'expired' as const };
      }
      const updated = await client.query(
        `UPDATE app_runtime.refresh_tokens
            SET revoked_at = now(), replaced_by_hash = $3
          WHERE tenant_id = $1 AND id = $2 AND revoked_at IS NULL`,
        [ctx.tenantId, row.id, nextHash],
      );
      if (!updated.rowCount) {
        await client.query(
          `UPDATE app_runtime.refresh_tokens SET revoked_at = now() WHERE tenant_id = $1 AND family_id = $2 AND revoked_at IS NULL`,
          [ctx.tenantId, row.family_id],
        );
        return { kind: 'replay' as const, account: row.account, familyId: row.family_id };
      }
      await client.query(
        `INSERT INTO app_runtime.refresh_tokens (tenant_id, account, family_id, token_hash, expires_at)
         VALUES ($1, $2, $3, $4, $5::timestamptz)`,
        [ctx.tenantId, row.account, row.family_id, nextHash, expiresAt],
      );
      return { kind: 'rotated' as const, account: row.account, familyId: row.family_id };
    });

    if (outcome.kind === 'invalid') throw new Problem(401, 'UNAUTHENTICATED', '刷新令牌无效');
    if (outcome.kind === 'expired') throw new Problem(401, 'UNAUTHENTICATED', '刷新令牌已过期');
    if (outcome.kind === 'replay') {
      await this.recordReplayAudit(ctx.tenantId, outcome.account, outcome.familyId);
      throw new Problem(401, 'UNAUTHENTICATED', '检测到刷新令牌重放，已吊销整族会话');
    }
    return { account: outcome.account, refreshToken: nextRefreshToken, familyId: outcome.familyId };
  }

  async isActive(ctx: TenantCtx, rawRefreshToken: string): Promise<boolean> {
    const hash = sha256Hex(rawRefreshToken);
    if (!this.pool) {
      const rec = this.memory.get(this.mk(ctx.tenantId, hash));
      return !!rec && rec.revoked_at === null && Date.parse(rec.expires_at) > Date.now();
    }
    return withTenantConnection(this.pool, ctx, async (client) => {
      const r = await client.query(
        `SELECT 1 FROM app_runtime.refresh_tokens WHERE tenant_id = $1 AND token_hash = $2 AND revoked_at IS NULL AND expires_at > now()`,
        [ctx.tenantId, hash],
      );
      return (r.rowCount ?? 0) > 0;
    });
  }
}
