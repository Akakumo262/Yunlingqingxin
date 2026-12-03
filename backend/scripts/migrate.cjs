require('./load-env.cjs');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { Pool } = require('pg');

const { buildPgPoolConfig } = require('./pg-ssl.cjs');

const url = process.env.MIGRATE_DATABASE_URL || process.env.DATABASE_MIGRATION_URL || process.env.DATABASE_URL;
const appRole = process.env.YUNLING_APP_ROLE || 'yunling_app';
if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(appRole)) {
  console.error(`非法角色标识符 YUNLING_APP_ROLE=${appRole}`);
  process.exit(1);
}
if (!url) {
  console.error('缺少 MIGRATE_DATABASE_URL / DATABASE_MIGRATION_URL（建议使用数据库属主账号执行迁移）');
  process.exit(1);
}

const migrationsDir = path.join(__dirname, '..', 'migrations');
const files = fs
  .readdirSync(migrationsDir)
  .filter((name) => /^\d{4}_.*\.sql$/.test(name))
  .sort();

const pool = new Pool(buildPgPoolConfig(url));

(async () => {
  const client = await pool.connect();
  try {
    await client.query(`CREATE SCHEMA IF NOT EXISTS app_runtime`);
    await client.query(`
      CREATE TABLE IF NOT EXISTS app_runtime.schema_migrations (
        filename TEXT PRIMARY KEY,
        checksum TEXT NOT NULL,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);
    await client.query(`REVOKE ALL ON app_runtime.schema_migrations FROM "${appRole}"`).catch(() => undefined);

    const appliedRes = await client.query(`SELECT filename, checksum FROM app_runtime.schema_migrations`);
    const applied = new Map(appliedRes.rows.map((r) => [r.filename, r.checksum]));

    let newlyApplied = 0;
    let skipped = 0;
    let cascadeReplay = false;
    for (const file of files) {
      const raw = fs
        .readFileSync(path.join(migrationsDir, file), 'utf8')
        .replace(/^\uFEFF/, '')
        .replace(/\r\n/g, '\n');
      const checksum = crypto.createHash('sha256').update(raw, 'utf8').digest('hex');
      if (!cascadeReplay && applied.get(file) === checksum) {
        skipped += 1;
        continue;
      }
      if (applied.has(file) && applied.get(file) !== checksum) {
        cascadeReplay = true;
      }
      await client.query('BEGIN');
      try {
        await client.query(raw);
        await client.query(
          `INSERT INTO app_runtime.schema_migrations (filename, checksum, applied_at)
           VALUES ($1, $2, now())
           ON CONFLICT (filename) DO UPDATE SET checksum = EXCLUDED.checksum, applied_at = now()`,
          [file, checksum],
        );
        await client.query('COMMIT');
        newlyApplied += 1;
      } catch (err) {
        await client.query('ROLLBACK');
        throw new Error(`迁移文件 ${file} 执行失败：${err.message}`);
      }
    }
    console.log(`数据库迁移完成：共 ${files.length} 个迁移（新执行 ${newlyApplied}，幂等跳过 ${skipped}）`);
  } finally {
    client.release();
    await pool.end();
  }
})().catch((error) => {
  console.error('数据库迁移失败：', error.message);
  process.exit(1);
});
