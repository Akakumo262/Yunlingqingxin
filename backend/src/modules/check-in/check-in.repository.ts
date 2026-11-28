import { Injectable } from '@nestjs/common';
import { Pool } from 'pg';
import { randomUUID } from 'node:crypto';
import { MOODS, type Mood } from '@yunling/contracts';
import { withTenantConnection, type TenantCtx } from '../../infra/db';

export interface StoredCheckIn {
  id: string;
  tenant_id: string;
  student_id: string;
  account: string;
  client_id?: string | null;
  client_ts?: string | null;
  mood: Mood;
  note_ciphertext?: string | null;
  note_iv?: string | null;
  note_tag?: string | null;
  key_version?: number;
  created_at: string;
}

export interface CheckInWrite {
  id?: string;
  account: string;
  studentId: string;
  clientId?: string;
  clientTs?: string;
  mood: Mood;
  note?: { ciphertext: string; iv: string; tag: string; keyVersion: number };
  createdAt: string;
}

export interface CheckInPageQuery {
  limit: number;
  cursor: number;
}

@Injectable()
export class CheckInRepository {
  private readonly memory = new Map<string, StoredCheckIn[]>();

  constructor(private readonly pool: Pool | null) {}

  async findByClient(ctx: TenantCtx, studentId: string, clientId: string): Promise<StoredCheckIn | null> {
    if (!this.pool) {
      return (this.memory.get(this.key(ctx.tenantId, studentId)) ?? []).find((x) => x.client_id === clientId) ?? null;
    }
    return withTenantConnection(this.pool, ctx, async (client) => {
      const result = await client.query<StoredCheckIn>(
        `SELECT id, tenant_id, student_id, account, client_id, client_ts, mood,
                note_ciphertext, note_iv, note_tag, key_version, created_at
           FROM app_runtime.check_ins
          WHERE tenant_id = $1 AND student_id = $2 AND client_id = $3
          LIMIT 1`,
        [ctx.tenantId, studentId, clientId],
      );
      return result.rows[0] ?? null;
    });
  }

  async insert(ctx: TenantCtx, input: CheckInWrite): Promise<{ row: StoredCheckIn; created: boolean }> {
    const existing = input.clientId ? await this.findByClient(ctx, input.studentId, input.clientId) : null;
    if (existing) return { row: existing, created: false };

    const row: StoredCheckIn = {
      id: input.id ?? `ci-${randomUUID()}`,
      tenant_id: ctx.tenantId,
      student_id: input.studentId,
      account: input.account,
      client_id: input.clientId ?? null,
      client_ts: input.clientTs ?? null,
      mood: input.mood,
      note_ciphertext: input.note?.ciphertext ?? null,
      note_iv: input.note?.iv ?? null,
      note_tag: input.note?.tag ?? null,
      key_version: input.note?.keyVersion ?? 1,
      created_at: input.createdAt,
    };

    if (!this.pool) {
      const key = this.key(ctx.tenantId, input.studentId);
      this.memory.set(key, [row, ...(this.memory.get(key) ?? [])]);
      return { row, created: true };
    }

    return withTenantConnection(this.pool, ctx, async (client) => {
      const result = await client.query<StoredCheckIn>(
        `INSERT INTO app_runtime.check_ins
           (id, tenant_id, account, student_id, client_id, client_ts, mood,
            note_ciphertext, note_iv, note_tag, key_version, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::timestamptz)
         ON CONFLICT (tenant_id, student_id, client_id)
         DO NOTHING
         RETURNING id, tenant_id, student_id, account, client_id, client_ts, mood,
                   note_ciphertext, note_iv, note_tag, key_version, created_at`,
        [
          row.id,
          row.tenant_id,
          row.account,
          row.student_id,
          row.client_id,
          row.client_ts,
          row.mood,
          row.note_ciphertext,
          row.note_iv,
          row.note_tag,
          row.key_version,
          row.created_at,
        ],
      );
      if (result.rows[0]) return { row: result.rows[0], created: true };
      const dup = await client.query<StoredCheckIn>(
        `SELECT id, tenant_id, student_id, account, client_id, client_ts, mood,
                note_ciphertext, note_iv, note_tag, key_version, created_at
           FROM app_runtime.check_ins
          WHERE tenant_id = $1 AND student_id = $2 AND client_id = $3
          LIMIT 1`,
        [ctx.tenantId, input.studentId, input.clientId],
      );
      return { row: dup.rows[0], created: false };
    });
  }

  async list(ctx: TenantCtx, studentId: string, query: CheckInPageQuery): Promise<{ rows: StoredCheckIn[]; hasMore: boolean }> {
    if (!this.pool) {
      const sorted = [...(this.memory.get(this.key(ctx.tenantId, studentId)) ?? [])].sort((a, b) =>
        String(b.created_at).localeCompare(String(a.created_at)) || b.id.localeCompare(a.id),
      );
      const rows = sorted.slice(query.cursor, query.cursor + query.limit + 1);
      return { rows: rows.slice(0, query.limit), hasMore: rows.length > query.limit };
    }
    return withTenantConnection(this.pool, ctx, async (client) => {
      const result = await client.query<StoredCheckIn>(
        `SELECT id, tenant_id, student_id, account, client_id, client_ts, mood,
                note_ciphertext, note_iv, note_tag, key_version, created_at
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

  async todayLatest(ctx: TenantCtx, studentId: string, todayDate = new Date().toISOString().slice(0, 10)): Promise<StoredCheckIn | null> {
    if (!this.pool) {
      const rows = (this.memory.get(this.key(ctx.tenantId, studentId)) ?? [])
        .filter((x) => new Date(x.created_at).toISOString().slice(0, 10) === todayDate)
        .sort((a, b) => new Date(b.created_at).toISOString().localeCompare(new Date(a.created_at).toISOString()));
      return rows[0] ?? null;
    }
    return withTenantConnection(this.pool, ctx, async (client) => {
      const result = await client.query<StoredCheckIn>(
        `SELECT id, tenant_id, student_id, account, client_id, client_ts, mood,
                note_ciphertext, note_iv, note_tag, key_version, created_at
           FROM app_runtime.check_ins
          WHERE tenant_id = $1 AND student_id = $2
            AND to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') = $3
          ORDER BY created_at DESC, id DESC
          LIMIT 1`,
        [ctx.tenantId, studentId, todayDate],
      );
      return result.rows[0] ?? null;
    });
  }

  async weekMoods(ctx: TenantCtx, studentId: string, dates: string[]): Promise<{ date: string; mood: Mood | null }[]> {
    if (!dates.length) return [];
    if (!this.pool) {
      const rows = this.memory.get(this.key(ctx.tenantId, studentId)) ?? [];
      return dates.map((d) => {
        const hit = rows
          .filter((x) => new Date(x.created_at).toISOString().slice(0, 10) === d)
          .sort((a, b) => new Date(b.created_at).toISOString().localeCompare(new Date(a.created_at).toISOString()))[0];
        return { date: d, mood: (hit?.mood as Mood) ?? null };
      });
    }
    return withTenantConnection(this.pool, ctx, async (client) => {
      const r = await client.query<{ day: string; mood: Mood }>(
        `SELECT DISTINCT ON (to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD'))
                to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day,
                mood
           FROM app_runtime.check_ins
          WHERE tenant_id = $1 AND student_id = $2
            AND to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') = ANY($3::text[])
          ORDER BY to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD'), created_at DESC, id DESC`,
        [ctx.tenantId, studentId, dates],
      );
      const byDay = new Map(r.rows.map((x) => [x.day, x.mood]));
      return dates.map((d) => ({ date: d, mood: byDay.get(d) ?? null }));
    });
  }

  async classStats(
    ctx: TenantCtx,
    studentIds: string[],
    dates: string[],
  ): Promise<{ activeStudentCount: number; moodTrend: { date: string; counts: Record<Mood, number> }[] }> {
    const zeroTrend = () =>
      dates.map((date) => ({
        date,
        counts: Object.fromEntries(MOODS.map((m) => [m, 0])) as Record<Mood, number>,
      }));
    if (!studentIds.length || !dates.length) {
      return { activeStudentCount: 0, moodTrend: zeroTrend() };
    }

    if (!this.pool) {
      const dateSet = new Set(dates);
      const active = new Set<string>();
      const trend = zeroTrend();
      const trendMap = new Map(trend.map((t) => [t.date, t.counts]));
      for (const sid of studentIds) {
        for (const row of this.memory.get(this.key(ctx.tenantId, sid)) ?? []) {
          const day = new Date(row.created_at).toISOString().slice(0, 10);
          if (dateSet.has(day)) {
            active.add(sid);
            const bucket = trendMap.get(day);
            if (bucket && row.mood in bucket) bucket[row.mood] += 1;
          }
        }
      }
      return { activeStudentCount: active.size, moodTrend: trend };
    }

    return withTenantConnection(this.pool, ctx, async (client) => {
      const activeRes = await client.query<{ n: number }>(
        `SELECT count(DISTINCT student_id)::int AS n
           FROM app_runtime.check_ins
          WHERE tenant_id = $1 AND student_id = ANY($2::text[])
            AND created_at >= now() - interval '7 days'`,
        [ctx.tenantId, studentIds],
      );
      const countsRes = await client.query<{ day: string; mood: Mood; n: number }>(
        `SELECT to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day,
                mood,
                count(*)::int AS n
           FROM app_runtime.check_ins
          WHERE tenant_id = $1 AND student_id = ANY($2::text[])
            AND to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') = ANY($3::text[])
          GROUP BY 1, 2`,
        [ctx.tenantId, studentIds, dates],
      );
      const trend = zeroTrend();
      const trendMap = new Map(trend.map((t) => [t.date, t.counts]));
      for (const row of countsRes.rows) {
        const bucket = trendMap.get(row.day);
        if (bucket && row.mood in bucket) bucket[row.mood] = row.n;
      }
      return { activeStudentCount: activeRes.rows[0]?.n ?? 0, moodTrend: trend };
    });
  }

  private key(tenantId: string, studentId: string) {
    return `${tenantId}:${studentId}`;
  }
}
