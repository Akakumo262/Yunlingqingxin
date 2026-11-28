import { Injectable } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import type { AuditEvent, AuditResult, Page, PurposeCode, Role } from '@yunling/contracts';
import type { AuthUser } from './auth';
import { CryptoEnvelopeService } from './crypto-envelope';
import { withTenantConnection, type TenantCtx } from '../infra/db';

export interface AuditInput {
  user?: Pick<AuthUser, 'sub' | 'roles' | 'activePurpose'> | null;
  actorId?: string | null;
  actorRole?: Role | string | null;
  purpose?: PurposeCode | string | null;
  action: string;
  resourceType: string;
  resourceId?: string | null;
  result: AuditResult;
  requestId?: string | null;
}

export interface PersistentAuditContext {
  tenantId: string;
  account?: string;
  detail?: unknown;
}

interface CanonicalAuditPayload {
  id: string;
  actor_id: string | null;
  actor_role: string | null;
  action: string;
  resource_type: string;
  resource_id: string | null;
  purpose: string | null;
  result: AuditResult;
  request_id: string | null;
  created_at: string;
}

function computeAuditHash(prevHash: string | null, payload: CanonicalAuditPayload): string {
  return createHash('sha256').update((prevHash ?? '') + JSON.stringify(payload)).digest('hex');
}

/**
 * 追加式串行审计哈希链服务（ARCH-05 / P1-03）：
 * - 业务明文仅经 CryptoEnvelopeService（带 AAD）加密写入 detail_*，绝不出现在返回体或明文字段；
 * - PostgreSQL 态使用 pg_advisory_xact_lock + 单调 seq BIGSERIAL + UNIQUE (tenant_id, prev_hash) 保证单租户严格线性无分叉；
 * - 内存态按租户 Promise 队列串行化，保证离线并发同样无分叉。
 */
@Injectable()
export class AuditService {
  private readonly eventsByTenant = new Map<string, AuditEvent[]>();
  private readonly allMemoryEvents: AuditEvent[] = [];
  private readonly locks = new Map<string, Promise<unknown>>();
  private readonly crypto: CryptoEnvelopeService;

  constructor(
    private readonly pool?: Pool | null,
    cryptoOrKey: CryptoEnvelopeService | string = 'local-development-data-key-change-me',
  ) {
    this.crypto =
      cryptoOrKey instanceof CryptoEnvelopeService
        ? cryptoOrKey
        : new CryptoEnvelopeService(cryptoOrKey);
  }

  private buildCanonical(input: AuditInput, createdAt = new Date().toISOString(), id = randomUUID()): CanonicalAuditPayload {
    const actorId = input.actorId ?? input.user?.sub ?? null;
    const actorRole = (input.actorRole ?? input.user?.roles?.[0] ?? null) as string | null;
    const purpose = (input.purpose ?? input.user?.activePurpose ?? null) as string | null;
    return {
      id,
      actor_id: actorId,
      actor_role: actorRole,
      action: input.action,
      resource_type: input.resourceType,
      resource_id: input.resourceId ?? null,
      purpose,
      result: input.result,
      request_id: input.requestId ?? null,
      created_at: createdAt,
    };
  }

  private appendMemory(tenantId: string, canonical: CanonicalAuditPayload): AuditEvent {
    const chain = this.eventsByTenant.get(tenantId) ?? [];
    const prevHash = chain[chain.length - 1]?.hash ?? null;
    const hash = computeAuditHash(prevHash, canonical);
    const event: AuditEvent = {
      ...(canonical as unknown as Omit<AuditEvent, 'prev_hash' | 'hash'>),
      prev_hash: prevHash,
      hash,
    };
    chain.push(event);
    this.eventsByTenant.set(tenantId, chain);
    this.allMemoryEvents.push(event);
    return event;
  }

  record(input: AuditInput, tenantId = 'tenant-demo'): AuditEvent {
    return this.appendMemory(tenantId, this.buildCanonical(input));
  }

  async recordPersistent(input: AuditInput, context: PersistentAuditContext): Promise<AuditEvent> {
    const tenantId = context.tenantId || 'tenant-demo';
    if (!this.pool) {
      return this.enqueueMemory(tenantId, async () => this.appendMemory(tenantId, this.buildCanonical(input)));
    }

    const id = randomUUID();
    const actorId = input.actorId ?? input.user?.sub ?? null;
    const detail = this.crypto.encrypt('audit', JSON.stringify(context.detail ?? {}), {
      tenantId,
      table: 'app_runtime.audit_events',
      recordId: id,
      subjectId: actorId ?? context.account ?? 'anonymous',
      field: 'detail',
    });

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT pg_advisory_xact_lock(hashtext('audit:' || $1))`, [tenantId]);
      await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenantId]);

      const nowRes = await client.query<{ now: Date | string }>(`SELECT clock_timestamp() AS now`);
      const createdAt = new Date(nowRes.rows[0].now).toISOString();
      const canonical = this.buildCanonical(input, createdAt, id);

      const previous = await client.query<{ hash: string }>(
        `SELECT hash FROM app_runtime.audit_events WHERE tenant_id = $1 ORDER BY seq DESC LIMIT 1`,
        [tenantId],
      );
      const prevHash = previous.rows[0]?.hash ?? null;
      const hash = computeAuditHash(prevHash, canonical);

      await client.query(
        `INSERT INTO app_runtime.audit_events
          (id, tenant_id, actor_account, actor_id, actor_role, action, resource_type,
           resource_id, purpose, result, request_id,
           detail_ciphertext, detail_iv, detail_tag, key_version,
           prev_hash, hash, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18::timestamptz)`,
        [
          canonical.id,
          tenantId,
          context.account ?? null,
          canonical.actor_id,
          canonical.actor_role,
          canonical.action,
          canonical.resource_type,
          canonical.resource_id,
          canonical.purpose,
          canonical.result,
          canonical.request_id,
          detail.ciphertext,
          detail.iv,
          detail.tag,
          detail.keyVersion,
          prevHash,
          hash,
          canonical.created_at,
        ],
      );
      await client.query('COMMIT');

      const event: AuditEvent = {
        ...(canonical as unknown as Omit<AuditEvent, 'prev_hash' | 'hash'>),
        prev_hash: prevHash,
        hash,
      };
      this.allMemoryEvents.push(event);
      return event;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  list(limit = 50, tenantId?: string): AuditEvent[] {
    const cap = Math.min(Math.max(limit, 1), 100);
    const source = tenantId ? (this.eventsByTenant.get(tenantId) ?? []) : this.allMemoryEvents;
    return source.slice(-cap).reverse();
  }

  async listPersistent(ctx: TenantCtx, query: Record<string, unknown> = {}): Promise<Page<AuditEvent>> {
    const limit = Math.min(Math.max(Number(query.limit) || 20, 1), 100);
    const rawCursor = Number(query.cursor);
    const cursor = Number.isInteger(rawCursor) && rawCursor > 0 ? rawCursor : 0;

    if (!this.pool) {
      const reversed = [...(this.eventsByTenant.get(ctx.tenantId) ?? [])].reverse();
      const slice = reversed.slice(cursor, cursor + limit + 1);
      return {
        items: slice.slice(0, limit),
        next_cursor: slice.length > limit ? String(cursor + limit) : null,
      };
    }

    return withTenantConnection(this.pool, ctx, async (client) => {
      const res = await client.query<{
        id: string;
        actor_id: string | null;
        actor_role: Role | null;
        action: string;
        resource_type: string;
        resource_id: string | null;
        purpose: PurposeCode | null;
        result: AuditResult;
        request_id: string | null;
        prev_hash: string | null;
        hash: string;
        created_at: Date | string;
      }>(
        `SELECT id, actor_id, actor_role, action, resource_type, resource_id, purpose, result, request_id, prev_hash, hash, created_at
           FROM app_runtime.audit_events
          WHERE tenant_id = $1
          ORDER BY seq DESC
          LIMIT $2 OFFSET $3`,
        [ctx.tenantId, limit + 1, cursor],
      );
      const mapped: AuditEvent[] = res.rows.slice(0, limit).map((row) => ({
        id: row.id,
        actor_id: row.actor_id,
        actor_role: row.actor_role,
        action: row.action,
        resource_type: row.resource_type,
        resource_id: row.resource_id,
        purpose: row.purpose,
        result: row.result,
        request_id: row.request_id,
        prev_hash: row.prev_hash,
        hash: row.hash,
        created_at: new Date(row.created_at).toISOString(),
      }));
      return {
        items: mapped,
        next_cursor: res.rows.length > limit ? String(cursor + limit) : null,
      };
    });
  }

  async verifyChain(ctx: TenantCtx): Promise<{ valid: boolean; count: number; brokenAtIndex?: number }> {
    const events: AuditEvent[] = this.pool
      ? await withTenantConnection(this.pool, ctx, async (client) => {
          const r = await client.query<any>(
            `SELECT id, actor_id, actor_role, action, resource_type, resource_id, purpose, result, request_id, prev_hash, hash, created_at
               FROM app_runtime.audit_events
              WHERE tenant_id = $1
              ORDER BY seq ASC`,
            [ctx.tenantId],
          );
          return r.rows.map((row) => ({
            ...row,
            created_at: new Date(row.created_at).toISOString(),
          }));
        })
      : [...(this.eventsByTenant.get(ctx.tenantId) ?? [])];

    let expectedPrev: string | null = null;
    for (let i = 0; i < events.length; i += 1) {
      const ev = events[i];
      if (ev.prev_hash !== expectedPrev) {
        return { valid: false, count: events.length, brokenAtIndex: i };
      }
      const canonical: CanonicalAuditPayload = {
        id: ev.id,
        actor_id: ev.actor_id,
        actor_role: ev.actor_role,
        action: ev.action,
        resource_type: ev.resource_type,
        resource_id: ev.resource_id,
        purpose: ev.purpose,
        result: ev.result,
        request_id: ev.request_id ?? null,
        created_at: ev.created_at,
      };
      if (computeAuditHash(expectedPrev, canonical) !== ev.hash) {
        return { valid: false, count: events.length, brokenAtIndex: i };
      }
      expectedPrev = ev.hash;
    }
    return { valid: true, count: events.length };
  }

  private enqueueMemory<T>(tenantId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(tenantId) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    this.locks.set(tenantId, next.catch(() => undefined));
    return next;
  }
}
