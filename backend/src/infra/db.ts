import { existsSync, readFileSync } from 'node:fs';
import { Kysely, PostgresDialect, Transaction, sql } from 'kysely';
import { Pool, type PoolClient, type PoolConfig } from 'pg';

/** Kysely 类型在迁移阶段由 kysely-codegen 生成。 */
export type Db = Kysely<any>;

export function buildPgPoolConfig(
  connectionString: string,
  extra: Omit<PoolConfig, 'connectionString'> = {},
  env: NodeJS.ProcessEnv = process.env,
): PoolConfig {
  const cfg: PoolConfig = { connectionString, ...extra };
  const mode = (env.DATABASE_SSL ?? '').trim().toLowerCase();
  const inlineCa = env.DATABASE_SSL_CA ? env.DATABASE_SSL_CA.replace(/\\n/g, '\n').trim() : '';
  const caFile = (env.DATABASE_SSL_CA_FILE ?? '').trim();
  const ca = inlineCa || (caFile && existsSync(caFile) ? readFileSync(caFile, 'utf8') : undefined);

  if (mode === 'disable' || mode === 'false' || mode === '0') {
    cfg.ssl = false;
  } else if (mode === 'verify-full') {
    cfg.ssl = ca ? { rejectUnauthorized: true, ca } : { rejectUnauthorized: true };
  } else if (mode === 'require' || mode === 'true' || mode === '1') {
    cfg.ssl = ca ? { rejectUnauthorized: true, ca } : { rejectUnauthorized: false };
  } else if (ca) {
    cfg.ssl = { rejectUnauthorized: true, ca };
  }
  return cfg;
}

export function createDb(url: string): Db {
  return new Kysely<any>({ dialect: new PostgresDialect({ pool: new Pool(buildPgPoolConfig(url, { max: 10 })) }) });
}

export interface TenantCtx {
  tenantId: string;
  userId?: string;
  studentId?: string;
}

/** 在事务中设置租户上下文，事务结束后 SET LOCAL 自动失效。 */
export function withTenant<T>(db: Db, ctx: TenantCtx, fn: (trx: Transaction<any>) => Promise<T>): Promise<T> {
  return db.transaction().execute(async (trx) => {
    await sql`select set_config('app.tenant_id', ${ctx.tenantId}, true)`.execute(trx);
    if (ctx.userId) await sql`select set_config('app.user_id', ${ctx.userId}, true)`.execute(trx);
    if (ctx.studentId) await sql`select set_config('app.student_id', ${ctx.studentId}, true)`.execute(trx);
    return fn(trx);
  });
}

/** pg 驱动仓储使用的等价事务封装，确保 RLS 上下文不会泄漏到连接池。 */
export async function withTenantConnection<T>(pool: Pool, ctx: TenantCtx, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [ctx.tenantId]);
    if (ctx.userId) await client.query(`SELECT set_config('app.user_id', $1, true)`, [ctx.userId]);
    if (ctx.studentId) await client.query(`SELECT set_config('app.student_id', $1, true)`, [ctx.studentId]);
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
