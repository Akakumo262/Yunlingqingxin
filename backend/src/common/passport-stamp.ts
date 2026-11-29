import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { fixtures } from '@yunling/contracts/dist/mock';
import type { FiveEdu, Passport } from '@yunling/contracts';
import { CryptoEnvelopeService } from './crypto-envelope';
import { withTenantConnection, type TenantCtx } from '../infra/db';

const FIVE_EDUS: FiveEdu[] = ['moral', 'intellectual', 'physical', 'aesthetic', 'labor'];

interface StoredPassportRecord {
  id: string;
  tenant_id: string;
  student_id: string;
  edu: FiveEdu;
  title: string;
  date: string;
  witness?: string | null;
  source: 'self' | 'activity' | 'action';
  source_ref_id?: string | null;
  reflection_ciphertext?: string | null;
  reflection_iv?: string | null;
  reflection_tag?: string | null;
  key_version?: number;
}

export interface StampInput {
  edu: FiveEdu;
  title: string;
  reflection?: string;
  witness?: string;
  source: 'self' | 'activity' | 'action';
  sourceRefId?: string;
  date?: string;
}

/**
 * 权威成长护照与五育盖章底座（ARCH-02 / P0-03 / P0-05 / P1-05）：
 * - 复合主键 (tenant_id, id) + pr-${randomUUID()} 杜绝跨租户种子冲突与同毫秒撞键；
 * - reflection 经 CryptoEnvelopeService（带 AAD）密文存储，库中零明文反思；
 * - 完整持久化 witness 列，查询采用 to_char(recorded_on, 'YYYY-MM-DD') 输出标准日期字符串；
 * - UNIQUE (tenant_id, student_id, source, source_ref_id) 保证小行动/活动盖章天然幂等。
 */
export class PassportStampService {
  private readonly metaMem = new Map<string, { strengths: string[]; messages: { from: string; text: string }[] }>();
  private readonly recordsMem = new Map<string, StoredPassportRecord[]>();
  private readonly seededPgKeys = new Set<string>();

  constructor(
    private readonly pool: Pool | null,
    private readonly crypto: CryptoEnvelopeService = new CryptoEnvelopeService(),
  ) {
    this.seedMemoryS1(fixtures.TENANT_ID);
  }

  private sk(tenantId: string, studentId: string): string {
    return `${tenantId}:${studentId}`;
  }

  private seedMemoryS1(tenantId: string) {
    const key = this.sk(tenantId, 's1');
    if (this.metaMem.has(key)) return;
    this.metaMem.set(key, {
      strengths: [...fixtures.PASSPORT.strengths],
      messages: fixtures.PASSPORT.messages.map((m) => ({ ...m })),
    });
    const recs: StoredPassportRecord[] = fixtures.PASSPORT.records.map((r) => {
      const enc = r.reflection
        ? this.crypto.encrypt('passport', r.reflection, {
            tenantId,
            table: 'app_runtime.passport_records',
            recordId: r.id,
            subjectId: 's1',
            field: 'reflection',
          })
        : null;
      return {
        id: r.id,
        tenant_id: tenantId,
        student_id: 's1',
        edu: r.edu,
        title: r.title,
        date: r.date,
        witness: r.witness ?? null,
        source: r.source ?? 'self',
        source_ref_id: `seed:${r.id}`,
        reflection_ciphertext: enc?.ciphertext ?? null,
        reflection_iv: enc?.iv ?? null,
        reflection_tag: enc?.tag ?? null,
        key_version: enc?.keyVersion ?? 1,
      };
    });
    this.recordsMem.set(key, recs);
  }

  private async ensureSeeded(ctx: TenantCtx, studentId: string): Promise<void> {
    if (studentId !== 's1') return;
    const key = this.sk(ctx.tenantId, studentId);
    if (!this.pool) {
      if (ctx.tenantId === fixtures.TENANT_ID) this.seedMemoryS1(ctx.tenantId);
      return;
    }
    if (ctx.tenantId !== fixtures.TENANT_ID || this.seededPgKeys.has(key)) return;
    await withTenantConnection(this.pool, ctx, async (client) => {
      await client.query(
        `INSERT INTO app_runtime.growth_passports (tenant_id, student_id, strengths, messages)
         VALUES ($1, 's1', $2::jsonb, $3::jsonb)
         ON CONFLICT (tenant_id, student_id) DO NOTHING`,
        [ctx.tenantId, JSON.stringify(fixtures.PASSPORT.strengths), JSON.stringify(fixtures.PASSPORT.messages)],
      );
      for (const r of fixtures.PASSPORT.records) {
        const enc = r.reflection
          ? this.crypto.encrypt('passport', r.reflection, {
              tenantId: ctx.tenantId,
              table: 'app_runtime.passport_records',
              recordId: r.id,
              subjectId: 's1',
              field: 'reflection',
            })
          : null;
        await client.query(
          `INSERT INTO app_runtime.passport_records
             (tenant_id, id, student_id, edu, title, witness, source, source_ref_id,
              reflection_ciphertext, reflection_iv, reflection_tag, key_version, recorded_on)
           VALUES ($1, $2, 's1', $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::date)
           ON CONFLICT (tenant_id, id) DO NOTHING`,
          [
            ctx.tenantId,
            r.id,
            r.edu,
            r.title,
            r.witness ?? null,
            r.source ?? 'self',
            `seed:${r.id}`,
            enc?.ciphertext ?? null,
            enc?.iv ?? null,
            enc?.tag ?? null,
            enc?.keyVersion ?? 1,
            r.date,
          ],
        );
      }
      this.seededPgKeys.add(key);
    });
  }

  private toPublicRecord(row: StoredPassportRecord): Passport['records'][number] {
    const reflection =
      row.reflection_ciphertext && row.reflection_iv && row.reflection_tag
        ? this.crypto.decrypt(
            'passport',
            {
              ciphertext: row.reflection_ciphertext,
              iv: row.reflection_iv,
              tag: row.reflection_tag,
              keyVersion: row.key_version ?? 1,
            },
            {
              tenantId: row.tenant_id,
              table: 'app_runtime.passport_records',
              recordId: row.id,
              subjectId: row.student_id,
              field: 'reflection',
            },
          )
        : undefined;
    return {
      id: row.id,
      edu: row.edu,
      title: row.title,
      date: row.date,
      ...(reflection !== undefined ? { reflection } : {}),
      ...(row.witness ? { witness: row.witness } : {}),
      ...(row.source ? { source: row.source } : {}),
    };
  }

  async getPassport(ctx: TenantCtx, studentId: string): Promise<Passport> {
    await this.ensureSeeded(ctx, studentId);
    const key = this.sk(ctx.tenantId, studentId);

    if (!this.pool) {
      const meta = this.metaMem.get(key) ?? { strengths: [], messages: [] };
      const rows = this.recordsMem.get(key) ?? [];
      const records = rows.map((r) => this.toPublicRecord(r));
      return {
        strengths: [...meta.strengths],
        messages: meta.messages.map((m) => ({ ...m })),
        stamps: FIVE_EDUS.map((edu) => ({ edu, count: records.filter((x) => x.edu === edu).length })),
        records,
      };
    }

    return withTenantConnection(this.pool, ctx, async (client) => {
      const metaRes = await client.query<{ strengths: string[]; messages: { from: string; text: string }[] }>(
        `SELECT strengths, messages FROM app_runtime.growth_passports WHERE tenant_id = $1 AND student_id = $2`,
        [ctx.tenantId, studentId],
      );
      const recRes = await client.query<StoredPassportRecord>(
        `SELECT id, tenant_id, student_id, edu, title, witness, source, source_ref_id,
                reflection_ciphertext, reflection_iv, reflection_tag, key_version,
                to_char(recorded_on, 'YYYY-MM-DD') AS date
           FROM app_runtime.passport_records
          WHERE tenant_id = $1 AND student_id = $2
          ORDER BY recorded_on DESC, id DESC`,
        [ctx.tenantId, studentId],
      );
      const records = recRes.rows.map((r) => this.toPublicRecord(r));
      return {
        strengths: metaRes.rows[0]?.strengths ?? [],
        messages: metaRes.rows[0]?.messages ?? [],
        stamps: FIVE_EDUS.map((edu) => ({ edu, count: records.filter((x) => x.edu === edu).length })),
        records,
      };
    });
  }

  async updateStrengths(ctx: TenantCtx, studentId: string, strengths: string[]): Promise<Passport> {
    await this.ensureSeeded(ctx, studentId);
    const key = this.sk(ctx.tenantId, studentId);
    if (!this.pool) {
      const prev = this.metaMem.get(key) ?? { strengths: [], messages: [] };
      this.metaMem.set(key, { ...prev, strengths: [...strengths] });
      return this.getPassport(ctx, studentId);
    }
    await withTenantConnection(this.pool, ctx, async (client) => {
      await client.query(
        `INSERT INTO app_runtime.growth_passports (tenant_id, student_id, strengths, messages)
         VALUES ($1, $2, $3::jsonb, '[]'::jsonb)
         ON CONFLICT (tenant_id, student_id)
         DO UPDATE SET strengths = EXCLUDED.strengths, updated_at = now()`,
        [ctx.tenantId, studentId, JSON.stringify(strengths)],
      );
    });
    return this.getPassport(ctx, studentId);
  }

  async stamp(ctx: TenantCtx, studentId: string, input: StampInput): Promise<Passport> {
    await this.ensureSeeded(ctx, studentId);
    const date = input.date ?? new Date().toISOString().slice(0, 10);
    const sourceRefId = input.sourceRefId ?? `${input.source}:${input.edu}:${input.title}:${date}`;
    const recordId = `pr-${randomUUID()}`;
    const enc = input.reflection
      ? this.crypto.encrypt('passport', input.reflection, {
          tenantId: ctx.tenantId,
          table: 'app_runtime.passport_records',
          recordId,
          subjectId: studentId,
          field: 'reflection',
        })
      : null;

    if (!this.pool) {
      const key = this.sk(ctx.tenantId, studentId);
      const list = this.recordsMem.get(key) ?? [];
      const existing = list.find((x) => x.source === input.source && x.source_ref_id === sourceRefId);
      if (!existing) {
        list.unshift({
          id: recordId,
          tenant_id: ctx.tenantId,
          student_id: studentId,
          edu: input.edu,
          title: input.title,
          date,
          witness: input.witness ?? null,
          source: input.source,
          source_ref_id: sourceRefId,
          reflection_ciphertext: enc?.ciphertext ?? null,
          reflection_iv: enc?.iv ?? null,
          reflection_tag: enc?.tag ?? null,
          key_version: enc?.keyVersion ?? 1,
        });
        this.recordsMem.set(key, list);
      } else if (input.reflection !== undefined) {
        const updatedEnc = this.crypto.encrypt('passport', input.reflection, {
          tenantId: ctx.tenantId,
          table: 'app_runtime.passport_records',
          recordId: existing.id,
          subjectId: studentId,
          field: 'reflection',
        });
        existing.reflection_ciphertext = updatedEnc.ciphertext;
        existing.reflection_iv = updatedEnc.iv;
        existing.reflection_tag = updatedEnc.tag;
        existing.key_version = updatedEnc.keyVersion;
      }
      return this.getPassport(ctx, studentId);
    }

    await withTenantConnection(this.pool, ctx, async (client) => {
      await client.query(
        `INSERT INTO app_runtime.growth_passports (tenant_id, student_id, strengths, messages)
         VALUES ($1, $2, '[]'::jsonb, '[]'::jsonb)
         ON CONFLICT (tenant_id, student_id) DO NOTHING`,
        [ctx.tenantId, studentId],
      );
      const existingRes = await client.query<{ id: string }>(
        `SELECT id FROM app_runtime.passport_records
          WHERE tenant_id = $1 AND student_id = $2 AND source = $3 AND source_ref_id = $4
          LIMIT 1`,
        [ctx.tenantId, studentId, input.source, sourceRefId],
      );
      let existingId = existingRes.rows[0]?.id;
      if (!existingId) {
        const inserted = await client.query<{ id: string }>(
          `INSERT INTO app_runtime.passport_records
             (tenant_id, id, student_id, edu, title, witness, source, source_ref_id,
              reflection_ciphertext, reflection_iv, reflection_tag, key_version, recorded_on)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::date)
           ON CONFLICT (tenant_id, student_id, source, source_ref_id) DO NOTHING
           RETURNING id`,
          [
            ctx.tenantId,
            recordId,
            studentId,
            input.edu,
            input.title,
            input.witness ?? null,
            input.source,
            sourceRefId,
            enc?.ciphertext ?? null,
            enc?.iv ?? null,
            enc?.tag ?? null,
            enc?.keyVersion ?? 1,
            date,
          ],
        );
        if ((inserted.rowCount ?? 0) === 0 && input.reflection !== undefined) {
          const raceRes = await client.query<{ id: string }>(
            `SELECT id FROM app_runtime.passport_records
              WHERE tenant_id = $1 AND student_id = $2 AND source = $3 AND source_ref_id = $4
              LIMIT 1`,
            [ctx.tenantId, studentId, input.source, sourceRefId],
          );
          existingId = raceRes.rows[0]?.id;
        }
      }
      if (existingId && input.reflection !== undefined) {
        const updatedEnc = this.crypto.encrypt('passport', input.reflection, {
          tenantId: ctx.tenantId,
          table: 'app_runtime.passport_records',
          recordId: existingId,
          subjectId: studentId,
          field: 'reflection',
        });
        await client.query(
          `UPDATE app_runtime.passport_records
              SET reflection_ciphertext = $3,
                  reflection_iv = $4,
                  reflection_tag = $5,
                  key_version = $6
            WHERE tenant_id = $1 AND id = $2`,
          [ctx.tenantId, existingId, updatedEnc.ciphertext, updatedEnc.iv, updatedEnc.tag, updatedEnc.keyVersion],
        );
      }
    });
    return this.getPassport(ctx, studentId);
  }

  async witnessActivity(
    ctx: TenantCtx,
    studentId: string,
    input: { activityId: string; edu: FiveEdu; title: string; witnessName: string; reflection?: string },
  ): Promise<void> {
    await this.ensureSeeded(ctx, studentId);
    const sourceRefId = `activity:${input.activityId}`;
    if (!this.pool) {
      const key = this.sk(ctx.tenantId, studentId);
      const list = this.recordsMem.get(key) ?? [];
      const existing = list.find(
        (r) => r.source === 'activity' && (r.source_ref_id === sourceRefId || (!r.source_ref_id && r.title === input.title)),
      );
      if (existing) {
        existing.witness = input.witnessName;
        return;
      }
      await this.stamp(ctx, studentId, {
        edu: input.edu,
        title: input.title,
        reflection: input.reflection,
        witness: input.witnessName,
        source: 'activity',
        sourceRefId,
      });
      return;
    }

    await withTenantConnection(this.pool, ctx, async (client) => {
      const updated = await client.query(
        `UPDATE app_runtime.passport_records
            SET witness = $4
          WHERE tenant_id = $1 AND student_id = $2 AND source = 'activity'
            AND (source_ref_id = $3 OR (source_ref_id IS NULL AND title = $5))`,
        [ctx.tenantId, studentId, sourceRefId, input.witnessName, input.title],
      );
      if (!updated.rowCount) {
        const recordId = `pr-${randomUUID()}`;
        const enc = input.reflection
          ? this.crypto.encrypt('passport', input.reflection, {
              tenantId: ctx.tenantId,
              table: 'app_runtime.passport_records',
              recordId,
              subjectId: studentId,
              field: 'reflection',
            })
          : null;
        await client.query(
          `INSERT INTO app_runtime.growth_passports (tenant_id, student_id, strengths, messages)
           VALUES ($1, $2, '[]'::jsonb, '[]'::jsonb)
           ON CONFLICT (tenant_id, student_id) DO NOTHING`,
          [ctx.tenantId, studentId],
        );
        const inserted = await client.query<{ id: string }>(
          `INSERT INTO app_runtime.passport_records
             (tenant_id, id, student_id, edu, title, witness, source, source_ref_id,
              reflection_ciphertext, reflection_iv, reflection_tag, key_version, recorded_on)
           VALUES ($1, $2, $3, $4, $5, $6, 'activity', $7, $8, $9, $10, $11, CURRENT_DATE)
           ON CONFLICT (tenant_id, student_id, source, source_ref_id) DO NOTHING
           RETURNING id`,
          [
            ctx.tenantId,
            recordId,
            studentId,
            input.edu,
            input.title,
            input.witnessName,
            sourceRefId,
            enc?.ciphertext ?? null,
            enc?.iv ?? null,
            enc?.tag ?? null,
            enc?.keyVersion ?? 1,
          ],
        );
        if ((inserted.rowCount ?? 0) === 0) {
          const conflictRes = await client.query<{ id: string; reflection_ciphertext: string | null }>(
            `SELECT id, reflection_ciphertext
               FROM app_runtime.passport_records
              WHERE tenant_id = $1 AND student_id = $2 AND source = 'activity' AND source_ref_id = $3
              LIMIT 1`,
            [ctx.tenantId, studentId, sourceRefId],
          );
          const conflictRow = conflictRes.rows[0];
          if (conflictRow) {
            if (input.reflection !== undefined && !conflictRow.reflection_ciphertext) {
              const reEnc = this.crypto.encrypt('passport', input.reflection, {
                tenantId: ctx.tenantId,
                table: 'app_runtime.passport_records',
                recordId: conflictRow.id,
                subjectId: studentId,
                field: 'reflection',
              });
              await client.query(
                `UPDATE app_runtime.passport_records
                    SET witness = $3,
                        reflection_ciphertext = $4,
                        reflection_iv = $5,
                        reflection_tag = $6,
                        key_version = $7
                  WHERE tenant_id = $1 AND id = $2`,
                [ctx.tenantId, conflictRow.id, input.witnessName, reEnc.ciphertext, reEnc.iv, reEnc.tag, reEnc.keyVersion],
              );
            } else {
              await client.query(
                `UPDATE app_runtime.passport_records
                    SET witness = $3
                  WHERE tenant_id = $1 AND id = $2`,
                [ctx.tenantId, conflictRow.id, input.witnessName],
              );
            }
          }
        }
      }
    });
  }
}
