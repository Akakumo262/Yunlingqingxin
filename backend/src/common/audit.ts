import { Injectable } from '@nestjs/common';
import { createCipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import type { AuditEvent, AuditResult } from '@yunling/contracts';
import type { AuthUser } from './auth';

export interface AuditInput {
  user?: AuthUser;
  action: string;
  resourceType: string;
  resourceId?: string;
  result: AuditResult;
  requestId?: string;
}

export interface PersistentAuditContext {
  tenantId: string;
  account?: string;
  detail?: unknown;
}

/** 追加式审计服务。业务明文只会进入加密 detail，不写入审计表明文字段。 */
@Injectable()
export class AuditService {
  private readonly events: AuditEvent[] = [];
  private readonly key: Buffer;

  constructor(private readonly pool?: Pool | null, encryptionKey = 'local-development-data-key-change-me') {
    this.key = createHash('sha256').update(encryptionKey).digest();
  }

  record(input: AuditInput): AuditEvent {
    const prev = this.events[this.events.length - 1]?.hash ?? null;
    const base = {
      id: randomUUID(),
      actor_id: input.user?.sub ?? null,
      actor_role: input.user?.roles[0] ?? null,
      action: input.action,
      resource_type: input.resourceType,
      resource_id: input.resourceId ?? null,
      purpose: input.user?.activePurpose ?? null,
      result: input.result,
      request_id: input.requestId ?? null,
      created_at: new Date().toISOString(),
    };
    const hash = createHash('sha256').update((prev ?? '') + JSON.stringify(base)).digest('hex');
    const event: AuditEvent = { ...base, prev_hash: prev, hash };
    this.events.push(event);
    return event;
  }

  async recordPersistent(input: AuditInput, context: PersistentAuditContext): Promise<AuditEvent> {
    const event = this.record(input);
    if (!this.pool) return event;
    const detail = this.encrypt(JSON.stringify(context.detail ?? {}));
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [context.tenantId]);
      const previous = await client.query<{ hash: string }>(
        `SELECT hash FROM app_runtime.audit_events WHERE tenant_id = $1 ORDER BY created_at DESC, id DESC LIMIT 1`,
        [context.tenantId],
      );
      const previousHash = previous.rows[0]?.hash ?? null;
      if (previousHash !== event.prev_hash) {
        const canonical = { ...event, prev_hash: previousHash, hash: undefined };
        event.prev_hash = previousHash;
        event.hash = createHash('sha256').update((previousHash ?? '') + JSON.stringify(canonical)).digest('hex');
      }
      await client.query(
        `INSERT INTO app_runtime.audit_events
          (id, tenant_id, actor_account, actor_id, actor_role, action, resource_type,
           resource_id, purpose, result, request_id, detail_ciphertext, detail_iv, detail_tag,
           prev_hash, hash, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)`,
        [event.id, context.tenantId, context.account ?? null, event.actor_id, event.actor_role,
          event.action, event.resource_type, event.resource_id, event.purpose, event.result,
          event.request_id, detail.ciphertext, detail.iv, detail.tag, event.prev_hash, event.hash, event.created_at],
      );
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
    return event;
  }

  list(limit = 50): AuditEvent[] {
    return this.events.slice(-Math.min(Math.max(limit, 1), 100)).reverse();
  }

  private encrypt(value: string) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]).toString('base64');
    return { ciphertext, iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64') };
  }
}
