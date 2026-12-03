-- ============================================================================
-- 云岭青心 · 腾讯云托管 PostgreSQL 16（非 SUPERUSER 权限模型）幂等预初始化 SQL 模板
-- ============================================================================
-- 安全约定：
--   1. 本文件严禁硬编码任何密码、密钥或真实连接信息。
--   2. 生产推荐优先使用自动化脚本 `npm.cmd run db:cloud-init -w @yunling/backend`
--      （即 `backend/scripts/cloud-db-init.cjs`），它会完成本预初始化 + 0001–0018 全量迁移 + 92 表 FORCE RLS 自检。
--   3. 如需在具备 psql 客户端的运维跳板机手工执行本 SQL，请先通过环境变量注入密码：
--        export YUNLING_APP_PASSWORD='<至少24位随机高熵密码>'
--        psql "$MIGRATE_DATABASE_URL" -v ON_ERROR_STOP=1 -f backend/db/cloud-init.sql
-- ============================================================================

\getenv app_password YUNLING_APP_PASSWORD

-- 1. 启用 PostgreSQL 16 trusted 扩展（腾讯云 PG16 初始托管管理员默认具备权限；若已在控制台启用则幂等跳过）
DO $$ BEGIN
  CREATE EXTENSION IF NOT EXISTS pgcrypto;
EXCEPTION
  WHEN insufficient_privilege OR undefined_file THEN
    RAISE NOTICE 'pgcrypto 未能由当前账号创建，请在腾讯云控制台「插件管理」确认或继续使用内置 gen_random_uuid()：%', SQLERRM;
END $$;

DO $$ BEGIN
  CREATE EXTENSION IF NOT EXISTS pg_trgm;
EXCEPTION
  WHEN insufficient_privilege OR undefined_file THEN
    RAISE NOTICE 'pg_trgm 未能由当前账号创建，可忽略或由控制台插件管理启用：%', SQLERRM;
END $$;

-- 2. 幂等创建或核验非属主最小权限运行账号 yunling_app（严禁 SUPERUSER / BYPASSRLS / CREATEROLE / CREATEDB）
--    注意：PostgreSQL 16 收紧了 CREATEROLE 模型的 ADMIN OPTION；若 yunling_app 已在腾讯云控制台预先创建，
--    此处仅做安全属性断言而不强行 ALTER ROLE，避免触发 42501 permission denied to alter role。
SELECT set_config('yunling.bootstrap_app_pwd', :'app_password', false);

DO $$
DECLARE
  v_pwd text := NULLIF(current_setting('yunling.bootstrap_app_pwd', true), '');
  v_rec record;
BEGIN
  SELECT rolname, rolsuper, rolcreatedb, rolcreaterole, rolbypassrls, rolcanlogin
    INTO v_rec
    FROM pg_roles
   WHERE rolname = 'yunling_app';

  IF NOT FOUND THEN
    IF v_pwd IS NULL OR v_pwd = ':app_password' OR length(v_pwd) < 16 THEN
      RAISE EXCEPTION '首次创建 yunling_app 必须通过环境变量 YUNLING_APP_PASSWORD 提供 >=16 字符随机强口令';
    END IF;
    EXECUTE format(
      'CREATE ROLE yunling_app WITH LOGIN PASSWORD %L NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS',
      v_pwd
    );
    RAISE NOTICE '已创建非属主最小权限角色 yunling_app';
  ELSE
    IF v_rec.rolsuper OR v_rec.rolbypassrls OR v_rec.rolcreatedb OR v_rec.rolcreaterole THEN
      RAISE EXCEPTION '安全阻断：已存在的 yunling_app 角色含高危权限 (super=%, bypassrls=%, createdb=%, createrole=%)，必须降权为普通最小权限账号',
        v_rec.rolsuper, v_rec.rolbypassrls, v_rec.rolcreatedb, v_rec.rolcreaterole;
    END IF;
    IF NOT v_rec.rolcanlogin THEN
      RAISE EXCEPTION '安全阻断：yunling_app 未启用 LOGIN 权限';
    END IF;
    RAISE NOTICE '已核验既有 yunling_app 角色满足 NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS';
  END IF;
END $$;

SELECT set_config('yunling.bootstrap_app_pwd', '', false);

-- 3. 授予数据库连接权限，并显式回收 public Schema 及数据库级 CREATE 权限（防止 SECURITY DEFINER search_path 劫持）
DO $$
BEGIN
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO yunling_app', current_database());
  BEGIN
    EXECUTE format('REVOKE CREATE ON DATABASE %I FROM yunling_app', current_database());
  EXCEPTION WHEN insufficient_privilege THEN
    RAISE NOTICE '当前账号非数据库属主，跳过数据库级 REVOKE CREATE（将在自检阶段校验实际权限）';
  END;
  BEGIN
    REVOKE CREATE ON SCHEMA public FROM yunling_app;
  EXCEPTION WHEN insufficient_privilege THEN
    RAISE NOTICE '当前账号非 public schema 属主，跳过 public REVOKE CREATE（PG16 默认已对 PUBLIC 回收）';
  END;
END $$;
