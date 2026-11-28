-- 独立打卡仓储补丁。保留不透明字符串 ID，避免与 UUID 种子主键冲突。
CREATE SCHEMA IF NOT EXISTS app_runtime;

ALTER TABLE app_runtime.check_ins ADD COLUMN IF NOT EXISTS client_ts TIMESTAMPTZ;
ALTER TABLE app_runtime.check_ins ALTER COLUMN created_at SET DEFAULT now();

-- 旧版本使用部分唯一索引。独立仓储使用显式约束支持 ON CONFLICT 幂等写入。
DROP INDEX IF EXISTS app_runtime.check_ins_tenant_student_client_idx;
DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'check_ins_tenant_student_client_uniq'
      AND conrelid = 'app_runtime.check_ins'::regclass
  ) THEN
    ALTER TABLE app_runtime.check_ins
      ADD CONSTRAINT check_ins_tenant_student_client_uniq UNIQUE (tenant_id, student_id, client_id);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS check_ins_tenant_student_created_idx
  ON app_runtime.check_ins (tenant_id, student_id, created_at DESC, id DESC);

ALTER TABLE app_runtime.check_ins ENABLE ROW LEVEL SECURITY;
ALTER TABLE app_runtime.check_ins FORCE ROW LEVEL SECURITY;
DO $$ BEGIN
  CREATE POLICY tenant_check_ins_isolated ON app_runtime.check_ins
    USING (tenant_id = current_setting('app.tenant_id', true))
    WITH CHECK (tenant_id = current_setting('app.tenant_id', true));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
GRANT USAGE ON SCHEMA app_runtime TO yunling_app;
GRANT SELECT, INSERT ON app_runtime.check_ins TO yunling_app;

CREATE TABLE IF NOT EXISTS app_runtime.audit_events (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  actor_account TEXT,
  actor_id TEXT,
  actor_role TEXT,
  action TEXT NOT NULL,
  resource_type TEXT NOT NULL,
  resource_id TEXT,
  purpose TEXT,
  result TEXT NOT NULL CHECK (result IN ('allow', 'deny', 'error')),
  request_id TEXT,
  detail_ciphertext TEXT NOT NULL,
  detail_iv TEXT NOT NULL,
  detail_tag TEXT NOT NULL,
  prev_hash TEXT,
  hash TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE app_runtime.audit_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE app_runtime.audit_events FORCE ROW LEVEL SECURITY;
DO $$ BEGIN
  CREATE POLICY tenant_audit_events_isolated ON app_runtime.audit_events
    USING (tenant_id = current_setting('app.tenant_id', true))
    WITH CHECK (tenant_id = current_setting('app.tenant_id', true));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
GRANT SELECT, INSERT ON app_runtime.audit_events TO yunling_app;
REVOKE UPDATE, DELETE, TRUNCATE ON app_runtime.audit_events FROM yunling_app;

-- Down Migration
-- DROP TABLE IF EXISTS app_runtime.audit_events;
