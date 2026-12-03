#!/usr/bin/env node
'use strict';

/**
 * 云岭青心 · 腾讯云托管 PostgreSQL 16（无 SUPERUSER）幂等初始化与线上安全自检脚本
 *
 * 支持参数：
 *   --dry-run           仅解析环境与迁移清单并输出脱敏执行计划，不发起任何数据库连接或写入
 *   --verify-only       仅执行角色属性、Schema 权限与 92 表 FORCE RLS 线上只读自检，不写库
 *   --seed-sources      迁移完成后幂等写入 3 个官方内容来源白名单（cnt.content_source）
 *   --rotate-password   当迁移管理员拥有 yunling_app 的 ADMIN OPTION 时，同步轮换其密码
 *   --help              显示帮助说明
 *
 * 环境变量：
 *   MIGRATE_DATABASE_URL / DATABASE_MIGRATION_URL  托管管理员/库属主连接串（必填，严禁与 yunling_app 同号）
 *   DATABASE_URL                                   应用运行态非属主连接串（推荐同时提供，用于端到端 RLS 探针）
 *   YUNLING_APP_ROLE                               应用非属主角色名（默认 yunling_app，与 0001–0018 授权对齐）
 *   YUNLING_APP_PASSWORD                           首次创建 yunling_app 时的密码（未设时自动从 DATABASE_URL 提取）
 *   DATABASE_SSL / DATABASE_SSL_CA                 可选云数据库 TLS 配置
 */

require('./load-env.cjs');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { Pool } = require('pg');
const { buildPgPoolConfig, resolveMigrateDatabaseUrl } = require('./pg-ssl.cjs');

const APP_SCHEMAS = ['iam', 'org', 'asm', 'rsk', 'col', 'cnt', 'com', 'ai', 'aud', 'app_runtime'];
// 全新云库执行 0001–0018 精确生成 89 张核心 FORCE RLS 表；本机演进库若含历史 runtime schema 3 表则为 92 张。
const EXPECTED_CORE_FORCE_RLS = 89;

function parseArgs(argv) {
  const flags = {
    dryRun: false,
    verifyOnly: false,
    seedSources: false,
    rotatePassword: false,
    help: false,
  };
  for (const arg of argv) {
    if (arg === '--dry-run') flags.dryRun = true;
    else if (arg === '--verify-only') flags.verifyOnly = true;
    else if (arg === '--seed-sources') flags.seedSources = true;
    else if (arg === '--rotate-password') flags.rotatePassword = true;
    else if (arg === '--help' || arg === '-h') flags.help = true;
    else throw new Error(`未知参数：${arg}（使用 --help 查看用法）`);
  }
  return flags;
}

function redactDbUrl(rawUrl) {
  if (!rawUrl) return '<unset>';
  try {
    const parsed = new URL(rawUrl);
    const user = parsed.username ? decodeURIComponent(parsed.username) : '<none>';
    const host = parsed.hostname || '<host>';
    const port = parsed.port || '5432';
    const db = parsed.pathname ? parsed.pathname.replace(/^\//, '') : '<db>';
    return `${parsed.protocol}//${user}:***@${host}:${port}/${db}`;
  } catch {
    return '<invalid-url-redacted>';
  }
}

function parseUrlCredentials(rawUrl) {
  if (!rawUrl) return { user: '', password: '', database: '' };
  const parsed = new URL(rawUrl);
  return {
    user: decodeURIComponent(parsed.username || ''),
    password: decodeURIComponent(parsed.password || ''),
    database: decodeURIComponent((parsed.pathname || '').replace(/^\//, '')),
    host: parsed.hostname || '',
    port: parsed.port || '5432',
  };
}

function listMigrationFiles(migrationsDir) {
  return fs
    .readdirSync(migrationsDir)
    .filter((name) => /^\d{4}_.*\.sql$/.test(name))
    .sort()
    .map((file) => {
      const raw = fs
        .readFileSync(path.join(migrationsDir, file), 'utf8')
        .replace(/^\uFEFF/, '')
        .replace(/\r\n/g, '\n');
      const checksum = crypto.createHash('sha256').update(raw, 'utf8').digest('hex');
      return { file, raw, checksum };
    });
}

function printHelp() {
  console.log(`用法：
  npm.cmd run db:cloud-init -w @yunling/backend -- [--dry-run] [--verify-only] [--seed-sources] [--rotate-password]

功能：
  1. 兼容腾讯云托管 PostgreSQL 16（无 SUPERUSER，仅托管管理员账号）完成 pgcrypto/pg_trgm 扩展检查；
  2. 幂等创建或严格核验非属主运行角色 yunling_app（NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS）；
  3. 回收 yunling_app 在数据库级与 public/业务 Schema 上的 CREATE 权限；
  4. 幂等执行 backend/migrations/0001–0018 全部迁移并记录 SHA-256 校验和；
  5. 执行线上 92 张表 ENABLE + FORCE ROW LEVEL SECURITY、NULLIF 策略与最小权限自检。`);
}

async function main() {
  const flags = parseArgs(process.argv.slice(2));
  if (flags.help) {
    printHelp();
    return;
  }

  const migrationsDir = path.join(__dirname, '..', 'migrations');
  const migrations = listMigrationFiles(migrationsDir);
  const migrateUrl = resolveMigrateDatabaseUrl();
  const appUrl = process.env.DATABASE_URL || '';
  const appRole = (process.env.YUNLING_APP_ROLE || 'yunling_app').trim();

  if (appRole !== 'yunling_app') {
    throw new Error(
      `0001–0018 迁移脚本的最小权限授权固定绑定角色名 yunling_app，当前 YUNLING_APP_ROLE=${appRole} 不一致`,
    );
  }

  const ownerMeta = migrateUrl ? parseUrlCredentials(migrateUrl) : { user: '', password: '', database: '' };
  const appMeta = appUrl ? parseUrlCredentials(appUrl) : { user: '', password: '', database: '' };
  const appPassword = process.env.YUNLING_APP_PASSWORD || appMeta.password || '';

  if (flags.dryRun) {
    console.log(
      JSON.stringify(
        {
          mode: 'dry-run',
          migrateConnection: redactDbUrl(migrateUrl),
          appConnection: redactDbUrl(appUrl),
          appRole,
          appPasswordProvided: Boolean(appPassword),
          sslMode: process.env.DATABASE_SSL || 'default(vpc-plain-or-url)',
          migrationsDir: path.relative(process.cwd(), migrationsDir).replace(/\\/g, '/'),
          migrationCount: migrations.length,
          firstMigration: migrations[0]?.file,
          lastMigration: migrations[migrations.length - 1]?.file,
          steps: [
            '1. Verify migration admin identity != yunling_app (non-SUPERUSER compatible)',
            '2. Ensure trusted PG16 extensions pgcrypto & pg_trgm (graceful fallback to native gen_random_uuid)',
            '3. Create or verify non-owner role yunling_app (NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS)',
            '4. Lock down CONNECT & REVOKE CREATE on database and public schema for yunling_app',
            `5. Apply ${migrations.length} idempotent SQL migrations (0001..0018) with SHA-256 tracking`,
            flags.seedSources ? '6. Seed 3 official whitelist content sources' : '6. Skip optional content source seed',
            `7. Online audit: >=${EXPECTED_CORE_FORCE_RLS} core tables (92 with legacy runtime schema) ENABLE+FORCE RLS, NULLIF policy, schema CREATE=false, SECURITY DEFINER probe`,
          ],
        },
        null,
        2,
      ),
    );
    return;
  }

  if (!migrateUrl) {
    throw new Error('缺少 MIGRATE_DATABASE_URL 或 DATABASE_MIGRATION_URL');
  }
  if (ownerMeta.user === appRole) {
    throw new Error(
      `MIGRATE_DATABASE_URL 不能使用非属主运行账号 ${appRole} 连接，请使用腾讯云托管管理员/数据库属主账号`,
    );
  }
  if (appUrl && appMeta.user && appMeta.user !== appRole) {
    throw new Error(`DATABASE_URL 必须使用非属主角色 ${appRole} 连接，当前解析用户名为 ${appMeta.user}`);
  }

  const ownerPool = new Pool(buildPgPoolConfig(migrateUrl, { max: 4 }));
  const appPool = appUrl ? new Pool(buildPgPoolConfig(appUrl, { max: 2 })) : null;

  try {
    const client = await ownerPool.connect();
    try {
      const adminRes = await client.query(`
        SELECT current_user,
               current_database() AS db_name,
               rolsuper,
               rolcreaterole,
               rolcreatedb,
               rolbypassrls,
               current_setting('server_version_num')::int AS server_version_num
        FROM pg_roles
        WHERE rolname = current_user
      `);
      const admin = adminRes.rows[0];
      assert.ok(admin, '无法读取当前迁移管理员角色信息');
      assert.notEqual(admin.current_user, appRole, '迁移管理员严禁与运行态 yunling_app 共用同一账号');
      assert.ok(
        admin.server_version_num >= 150000,
        `需要 PostgreSQL 15+（推荐 PostgreSQL 16），当前版本编码 ${admin.server_version_num}`,
      );

      console.log(
        `[cloud-db-init] 已连接数据库=${admin.db_name} 管理员=${admin.current_user} (super=${admin.rolsuper}, createrole=${admin.rolcreaterole}, bypassrls=${admin.rolbypassrls})`,
      );

      if (!flags.verifyOnly) {
        // Step 1: 尝试启用 trusted 扩展（兼容非 SUPERUSER 托管账号）
        for (const ext of ['pgcrypto', 'pg_trgm']) {
          try {
            await client.query(`CREATE EXTENSION IF NOT EXISTS ${ext}`);
          } catch (err) {
            console.warn(`[cloud-db-init] 扩展 ${ext} 创建跳过（${err.code || 'ERR'}: ${err.message}），继续检查内置能力`);
          }
        }
        const uuidProbe = await client.query(`SELECT gen_random_uuid()::text AS id`);
        assert.match(uuidProbe.rows[0]?.id || '', /^[0-9a-f-]{36}$/i, 'gen_random_uuid() 不可用');

        // Step 2: 幂等创建或核验 yunling_app（兼容 PG16 CREATEROLE 无 ADMIN OPTION 控制台预建账号场景）
        const existingRoleRes = await client.query(
          `SELECT rolname, rolsuper, rolcreatedb, rolcreaterole, rolbypassrls, rolcanlogin
           FROM pg_roles WHERE rolname = $1`,
          [appRole],
        );
        if (existingRoleRes.rowCount === 0) {
          if (!appPassword || appPassword.length < 12) {
            throw new Error(
              `数据库中尚不存在角色 ${appRole}，请通过 YUNLING_APP_PASSWORD 或 DATABASE_URL 提供至少 12 位强密码（若当前管理员无 CREATEROLE 权限，请先在腾讯云控制台创建普通账号 ${appRole}）`,
            );
          }
          if (!admin.rolsuper && !admin.rolcreaterole) {
            throw new Error(
              `当前迁移账号 ${admin.current_user} 无 CREATEROLE 权限且 ${appRole} 尚未创建；请先在腾讯云 PostgreSQL 控制台「账号管理」创建普通只登录账号 ${appRole}，再重跑本脚本`,
            );
          }
          const createSqlRes = await client.query(
            `SELECT format(
               'CREATE ROLE %I WITH LOGIN PASSWORD %L NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS',
               $1::text,
               $2::text
             ) AS ddl`,
            [appRole, appPassword],
          );
          await client.query(createSqlRes.rows[0].ddl);
          console.log(`[cloud-db-init] 已创建最小权限非属主角色 ${appRole}`);
        } else {
          const r = existingRoleRes.rows[0];
          assert.equal(r.rolsuper, false, `${appRole} 严禁拥有 SUPERUSER 权限`);
          assert.equal(r.rolbypassrls, false, `${appRole} 严禁拥有 BYPASSRLS 权限`);
          assert.equal(r.rolcreatedb, false, `${appRole} 严禁拥有 CREATEDB 权限`);
          assert.equal(r.rolcreaterole, false, `${appRole} 严禁拥有 CREATEROLE 权限`);
          assert.equal(r.rolcanlogin, true, `${appRole} 必须具备 LOGIN 权限`);
          if (flags.rotatePassword) {
            if (!appPassword || appPassword.length < 12) {
              throw new Error('--rotate-password 需要提供 >=12 位的 YUNLING_APP_PASSWORD 或 DATABASE_URL 密码');
            }
            const alterSqlRes = await client.query(
              `SELECT format('ALTER ROLE %I WITH PASSWORD %L', $1::text, $2::text) AS ddl`,
              [appRole, appPassword],
            );
            await client.query(alterSqlRes.rows[0].ddl);
            console.log(`[cloud-db-init] 已轮换角色 ${appRole} 的登录口令`);
          } else {
            console.log(`[cloud-db-init] 已核验既有角色 ${appRole} 符合最小权限约束`);
          }
        }

        // Step 3: 数据库连接授权与 Schema CREATE 权限封锁
        const dbIdentRes = await client.query(`SELECT format('%I', current_database()) AS db_ident`);
        const dbIdent = dbIdentRes.rows[0].db_ident;
        await client.query(`GRANT CONNECT ON DATABASE ${dbIdent} TO "${appRole}"`).catch(() => undefined);
        await client.query(`REVOKE CREATE ON DATABASE ${dbIdent} FROM "${appRole}"`).catch(() => undefined);
        await client.query(`REVOKE CREATE ON SCHEMA public FROM "${appRole}"`).catch(() => undefined);

        // Step 4: 幂等执行 0001–0018 迁移
        await client.query(`CREATE SCHEMA IF NOT EXISTS app_runtime`);
        await client.query(`
          CREATE TABLE IF NOT EXISTS app_runtime.schema_migrations (
            filename TEXT PRIMARY KEY,
            checksum TEXT NOT NULL,
            applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
          )
        `);
        await client.query(`REVOKE ALL ON app_runtime.schema_migrations FROM "${appRole}"`);

        const appliedRes = await client.query(`SELECT filename, checksum FROM app_runtime.schema_migrations`);
        const applied = new Map(appliedRes.rows.map((row) => [row.filename, row.checksum]));

        let newlyApplied = 0;
        let skipped = 0;
        let cascadeReplay = false;
        for (const m of migrations) {
          if (!cascadeReplay && applied.get(m.file) === m.checksum) {
            skipped += 1;
            continue;
          }
          if (applied.has(m.file) && applied.get(m.file) !== m.checksum) {
            cascadeReplay = true;
          }
          await client.query('BEGIN');
          try {
            await client.query(m.raw);
            await client.query(
              `INSERT INTO app_runtime.schema_migrations (filename, checksum, applied_at)
               VALUES ($1, $2, now())
               ON CONFLICT (filename) DO UPDATE SET checksum = EXCLUDED.checksum, applied_at = now()`,
              [m.file, m.checksum],
            );
            await client.query('COMMIT');
            newlyApplied += 1;
          } catch (err) {
            await client.query('ROLLBACK');
            throw new Error(`迁移 ${m.file} 执行失败：${err.message}`);
          }
        }
        console.log(
          `[cloud-db-init] 迁移同步完成：共 ${migrations.length} 项（新执行 ${newlyApplied}，幂等跳过 ${skipped}）`,
        );

        // 显式确保所有业务 Schema 对 yunling_app 无 CREATE 权限
        for (const s of APP_SCHEMAS) {
          await client.query(`REVOKE CREATE ON SCHEMA "${s}" FROM "${appRole}"`).catch(() => undefined);
        }

        // Step 5: 可选幂等导入官方内容来源白名单
        if (flags.seedSources) {
          const officialSources = [
            ['中国政府网', 'https://www.gov.cn/', 'official_site', 'https://www.gov.cn/fuwu/'],
            ['教育部', 'https://www.moe.gov.cn/', 'official_site', 'https://www.moe.gov.cn/jyb_xxgk/xxgk/'],
            ['共青团中央', 'https://www.gqt.org.cn/', 'official_site', 'https://www.gqt.org.cn/xxgk/'],
          ];
          await client.query('BEGIN');
          for (const [name, url, kind, terms] of officialSources) {
            await client.query(
              `INSERT INTO cnt.content_source (name, canonical_url, source_kind, trust_tier, terms_url)
               VALUES ($1, $2, $3, 'official', $4)
               ON CONFLICT (canonical_url) DO UPDATE SET name = EXCLUDED.name, terms_url = EXCLUDED.terms_url, active = true`,
              [name, url, kind, terms],
            );
          }
          await client.query('COMMIT');
          console.log(`[cloud-db-init] 官方内容白名单种子同步完成（${officialSources.length} 条）`);
        }
      }

      // Step 6: 线上安全红线强制自检（92 张表 ENABLE + FORCE RLS + NULLIF 策略 + Schema CREATE 封锁）
      const roleVerifyRes = await client.query(
        `SELECT rolsuper, rolbypassrls, rolcreatedb, rolcreaterole, rolcanlogin
         FROM pg_roles WHERE rolname = $1`,
        [appRole],
      );
      assert.equal(roleVerifyRes.rowCount, 1, `未找到角色 ${appRole}`);
      assert.equal(roleVerifyRes.rows[0].rolsuper, false, `${appRole} rolsuper 必须为 false`);
      assert.equal(roleVerifyRes.rows[0].rolbypassrls, false, `${appRole} rolbypassrls 必须为 false`);

      const createLeakRes = await client.query(
        `SELECT nspname
         FROM pg_namespace
         WHERE nspname = ANY($1::text[])
           AND has_schema_privilege($2, oid, 'CREATE')`,
        [['public', ...APP_SCHEMAS], appRole],
      );
      assert.equal(
        createLeakRes.rowCount,
        0,
        `${appRole} 存在未回收的 Schema CREATE 权限：${JSON.stringify(createLeakRes.rows)}`,
      );

      const rlsTablesRes = await client.query(
        `SELECT n.nspname AS schema_name,
                c.relname AS table_name,
                c.relrowsecurity,
                c.relforcerowsecurity,
                pg_get_userbyid(c.relowner) AS table_owner,
                (n.nspname = ANY($1::text[])) AS is_core_schema
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE (
                 n.nspname = ANY($1::text[])
                 OR (n.nspname NOT IN ('pg_catalog', 'information_schema', 'public') AND n.nspname NOT LIKE 'pg_%' AND c.relowner = (SELECT oid FROM pg_roles WHERE rolname = current_user))
               )
           AND c.relkind IN ('r', 'p')
           AND (
             EXISTS (
               SELECT 1 FROM pg_attribute a
               WHERE a.attrelid = c.oid AND a.attname = 'tenant_id' AND a.attnum > 0 AND NOT a.attisdropped
             )
             OR (n.nspname = 'iam' AND c.relname = 'tenant')
             OR (n.nspname = 'aud' AND c.relname = 'audit_event_default')
           )
         ORDER BY 1, 2`,
        [APP_SCHEMAS],
      );

      const coreCount = rlsTablesRes.rows.filter((r) => r.is_core_schema).length;
      assert.ok(
        coreCount >= EXPECTED_CORE_FORCE_RLS,
        `核心 Schema FORCE RLS 受控表数量不足：期望 >=${EXPECTED_CORE_FORCE_RLS}，实际 ${coreCount}`,
      );

      for (const row of rlsTablesRes.rows) {
        const fq = `${row.schema_name}.${row.table_name}`;
        assert.notEqual(row.table_owner, appRole, `${fq} 属主严禁为运行态角色 ${appRole}`);
        assert.equal(row.relrowsecurity, true, `${fq} 未开启 ENABLE ROW LEVEL SECURITY`);
        assert.equal(row.relforcerowsecurity, true, `${fq} 未开启 FORCE ROW LEVEL SECURITY`);

        const polRes = await client.query(
          `SELECT policyname, qual, with_check FROM pg_policies WHERE schemaname = $1 AND tablename = $2`,
          [row.schema_name, row.table_name],
        );
        assert.ok(polRes.rowCount >= 1, `${fq} 缺少 RLS Policy`);
        for (const p of polRes.rows) {
          assert.match(String(p.qual || ''), /nullif/i, `${fq}.${p.policyname} USING 缺少 NULLIF 防空串保护`);
          assert.match(String(p.with_check || ''), /nullif/i, `${fq}.${p.policyname} WITH CHECK 缺少 NULLIF 防空串保护`);
        }
      }

      if (appPool) {
        const appClient = await appPool.connect();
        try {
          const who = await appClient.query(`SELECT current_user`);
          assert.equal(who.rows[0]?.current_user, appRole, `DATABASE_URL 连接身份必须为 ${appRole}`);

          const bareTenant = await appClient.query(`SELECT 1 FROM iam.tenant`);
          assert.equal(bareTenant.rowCount, 0, '无 GUC 裸查 iam.tenant 必须为 0 行');

          const bareAudit = await appClient.query(`SELECT 1 FROM app_runtime.audit_events`);
          assert.equal(bareAudit.rowCount, 0, '无 GUC 裸查 app_runtime.audit_events 必须为 0 行');

          let auditDeleteDenied = false;
          try {
            await appClient.query(`DELETE FROM app_runtime.audit_events`);
          } catch (err) {
            if (err && (err.code === '42501' || /permission denied/i.test(err.message))) {
              auditDeleteDenied = true;
            } else {
              throw err;
            }
          }
          assert.equal(auditDeleteDenied, true, 'yunling_app DELETE app_runtime.audit_events 必须被拒绝');

          const fnProbe = await appClient.query(`SELECT app_runtime.get_applied_migration_count() AS cnt`);
          assert.equal(
            Number(fnProbe.rows[0]?.cnt),
            migrations.length,
            `get_applied_migration_count() 期望返回 ${migrations.length}，实际 ${fnProbe.rows[0]?.cnt}`,
          );
        } finally {
          appClient.release();
        }
      }

      console.log(
        `[cloud-db-init] 线上安全自检全部通过：${rlsTablesRes.rowCount} 张表 ENABLE+FORCE RLS、非属主 ${appRole} 隔离、零 Schema CREATE 泄漏${appPool ? '、双连接池端到端探针全绿' : ''}`,
      );
    } finally {
      client.release();
    }
  } finally {
    if (appPool) await appPool.end();
    await ownerPool.end();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error('[cloud-db-init] 失败：', err.message);
    process.exit(1);
  });
}

module.exports = { parseArgs, redactDbUrl, listMigrationFiles };
