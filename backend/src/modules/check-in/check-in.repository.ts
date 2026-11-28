import { Injectable } from '@nestjs/common';
import { Pool } from 'pg';
import { randomUUID } from 'node:crypto';
import { withTenantConnection, type TenantCtx } from '../../infra/db';

export interface StoredCheckIn {
  id: string;
  tenant_id: string;
  student_id: string;
  account: string;
  client_id?: string | null;
  client_ts?: string | null;
  mood: string;
  note_ciphertext?: string | null;
  note_iv?: string | null;
  note_tag?: string | null;
  created_at: string;
}

export interface CheckInWrite {
  account: string;
  studentId: string;
  clientId?: string;
  clientTs?: string;
  mood: string;
  note?: { ciphertext: string; iv: string; tag: string };
  createdAt: string;
}

export interface CheckInPageQuery {
  limit: number;
  cursor: number;
}

/** PostgreSQL 仓储。无数据库时使用进程内副本，仅用于本地 mock 启动。 */
@Injectable()
export class CheckInRepository {
  private readonly memory = new Map<string, StoredCheckIn[]>();

  constructor(private readonly pool: Pool | null) {}

  async findByClient(ctx: TenantCtx, studentId: string, clientId: string): Promise<StoredCheckIn | null> {
    if (!this.pool) return (this.memory.get(this.key(ctx.tenantId, studentId)) ?? []).find((x) => x.client_id === clientId) ?? null;
    return withTenantConnection(this.pool, ctx, async (client) => {
      const result = await client.query<StoredCheckIn>(
        `SELECT id, tenant_id, student_id, account, client_id, client_ts, mood,
                note_ciphertext, note_iv, note_tag, created_at
           FROM app_runtime.check_ins
          WHERE tenant_id = $1 AND student_id = $2 AND client_id = $3
          LIMIT 1`,
        [ctx.tenantId, studentId, clientId],
      );
      return result.rows[0] ?? null;
    });
  }

  async insert(ctx: TenantCtx, input: CheckInWrite): Promise<StoredCheckIn> {
    const existing = input.clientId ? await this.findByClient(ctx, input.studentId, input.clientId) : null;
    if (existing) return existing;
    const row: StoredCheckIn = {
      id: `ci-${randomUUID()}`,
      tenant_id: ctx.tenantId,
      student_id: input.studentId,
      account: input.account,
      client_id: input.clientId ?? null,
      client_ts: input.clientTs ?? null,
      mood: input.mood,
      note_ciphertext: input.note?.ciphertext ?? null,
      note_iv: input.note?.iv ?? null,
      note_tag: input.note?.tag ?? null,
      created_at: input.createdAt,
    };
    if (!this.pool) {
      const key = this.key(ctx.tenantId, input.studentId);
      this.memory.set(key, [row, ...(this.memory.get(key) ?? [])]);
      return row;
    }
    return withTenantConnection(this.pool, ctx, async (client) => {
      const result = await client.query<StoredCheckIn>(
        `INSERT INTO app_runtime.check_ins
           (id, tenant_id, account, student_id, client_id, client_ts, mood,
            note_ciphertext, note_iv, note_tag, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::timestamptz)
         ON CONFLICT (tenant_id, student_id, client_id)
         DO NOTHING
         RETURNING id, tenant_id, student_id, account, client_id, client_ts, mood,
                   note_ciphertext, note_iv, note_tag, created_at`,
        [row.id, row.tenant_id, row.account, row.student_id, row.client_id, row.client_ts,
          row.mood, row.note_ciphertext, row.note_iv, row.note_tag, row.created_at],
      );
      if (result.rows[0]) return result.rows[0];
      const existing = await client.query<StoredCheckIn>(
        `SELECT id, tenant_id, student_id, account, client_id, client_ts, mood,
                note_ciphertext, note_iv, note_tag, created_at
           FROM app_runtime.check_ins
          WHERE tenant_id = $1 AND student_id = $2 AND client_id = $3
          LIMIT 1`,
        [ctx.tenantId, input.studentId, input.clientId],
      );
      return existing.rows[0];
    });
  }

  async list(ctx: TenantCtx, studentId: string, query: CheckInPageQuery): Promise<{ rows: StoredCheckIn[]; hasMore: boolean }> {
    if (!this.pool) {
      const rows = (this.memory.get(this.key(ctx.tenantId, studentId)) ?? []).slice(query.cursor, query.cursor + query.limit + 1);
      return { rows: rows.slice(0, query.limit), hasMore: rows.length > query.limit };
    }
    return withTenantConnection(this.pool, ctx, async (client) => {
      const result = await client.query<StoredCheckIn>(
        `SELECT id, tenant_id, student_id, account, client_id, client_ts, mood,
                note_ciphertext, note_iv, note_tag, created_at
           FROM app_runtime.check_ins
          WHERE tenant_id = $1 AND student_id = $2
          ORDER BY created_at DESC, id DESC
          LIMIT $3 OFFSET $4`,
        [ctx.tenantId, studentId, query.limit + 1, query.cursor],
      );
      return { rows: result.rows.slice(0, query.limit), hasMore: result.rows.length > query.limit };
    });
  }

  async latest(ctx: TenantCtx, studentId: string): Promise<StoredCheckIn | null> {
    const page = await this.list(ctx, studentId, { limit: 1, cursor: 0 });
    return page.rows[0] ?? null;
  }

  private key(tenantId: string, studentId: string) { return `${tenantId}:${studentId}`; }
}

