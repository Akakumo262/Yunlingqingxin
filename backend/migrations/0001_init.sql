-- Up Migration
-- G0 核心表。约定见《技术路径》6.2：text 主键、timestamptz、tenant_id NOT NULL、枚举用 CHECK、
-- 敏感文本存 *_enc bytea（应用层信封加密）。枚举取值与 contracts/src/enums.ts 保持一致。

-- pgcrypto / pg_trgm 在 PostgreSQL 16 均为 trusted 扩展；若云托管使用受限 schema 属主（无 public CREATE）且控制台未预装，
-- 允许降级跳过（本库 UUID 默认值统一使用 PG16 内建 pg_catalog.gen_random_uuid()，应用层加密使用 Node AES-256-GCM）。
DO $$ BEGIN
  CREATE EXTENSION IF NOT EXISTS pgcrypto;
EXCEPTION
  WHEN insufficient_privilege OR undefined_file THEN
    RAISE NOTICE 'skipping pgcrypto extension creation under restricted cloud role (%)', SQLERRM;
END $$;

DO $$ BEGIN
  CREATE EXTENSION IF NOT EXISTS pg_trgm;
EXCEPTION
  WHEN insufficient_privilege OR undefined_file THEN
    RAISE NOTICE 'skipping pg_trgm extension creation under restricted cloud role (%)', SQLERRM;
END $$;

-- 兼容早期 bef6fc0 之前在本地手工执行过的旧版 UUID 草案空表（严格保留 cnt.content_source / cnt.content_discovery）
DO $$ BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'iam' AND table_name = 'tenant' AND column_name = 'id' AND data_type = 'uuid'
  ) THEN
    DROP SCHEMA IF EXISTS aud, ai, com, col, rsk, asm, org, iam CASCADE;
    DROP TABLE IF EXISTS cnt.content_review, cnt.content_item, cnt.career_card CASCADE;
  END IF;
END $$;

CREATE SCHEMA IF NOT EXISTS iam; CREATE SCHEMA IF NOT EXISTS org; CREATE SCHEMA IF NOT EXISTS asm; CREATE SCHEMA IF NOT EXISTS rsk;
CREATE SCHEMA IF NOT EXISTS col; CREATE SCHEMA IF NOT EXISTS cnt; CREATE SCHEMA IF NOT EXISTS com; CREATE SCHEMA IF NOT EXISTS ai; CREATE SCHEMA IF NOT EXISTS aud;

-- ── iam ──
CREATE TABLE IF NOT EXISTS iam.tenant (
  id text PRIMARY KEY DEFAULT gen_random_uuid()::text CHECK (btrim(id) <> ''),
  type text NOT NULL CHECK (type IN ('platform','committee','education','school','institution')),
  name text NOT NULL,
  parent_id text REFERENCES iam.tenant(id),
  status text NOT NULL DEFAULT 'active',
  config jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS iam.app_user (
  id text PRIMARY KEY DEFAULT gen_random_uuid()::text,
  tenant_id text NOT NULL REFERENCES iam.tenant(id) CHECK (btrim(tenant_id) <> ''),
  account text,
  password_hash text,
  wechat_openid text,
  name_enc bytea, phone_enc bytea, phone_hash text,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled')),
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), deleted_at timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_user_account ON iam.app_user (tenant_id, account) WHERE deleted_at IS NULL;
DROP INDEX IF EXISTS iam.ux_user_openid;
CREATE UNIQUE INDEX IF NOT EXISTS ux_user_openid ON iam.app_user (tenant_id, wechat_openid) WHERE deleted_at IS NULL;
CREATE TABLE IF NOT EXISTS iam.user_role (
  id text PRIMARY KEY DEFAULT gen_random_uuid()::text,
  tenant_id text NOT NULL REFERENCES iam.tenant(id) CHECK (btrim(tenant_id) <> ''),
  user_id text NOT NULL REFERENCES iam.app_user(id),
  role text NOT NULL,
  org_id text,
  valid_from timestamptz NOT NULL DEFAULT now(), valid_to timestamptz
);
CREATE INDEX IF NOT EXISTS ix_user_role ON iam.user_role (user_id, org_id);
CREATE TABLE IF NOT EXISTS iam.consent (
  id text PRIMARY KEY DEFAULT gen_random_uuid()::text,
  tenant_id text NOT NULL REFERENCES iam.tenant(id) CHECK (btrim(tenant_id) <> ''),
  subject_id text NOT NULL,
  granted_by text NOT NULL,
  purpose text NOT NULL,
  version text NOT NULL,
  granted_at timestamptz NOT NULL DEFAULT now(), revoked_at timestamptz
);
CREATE INDEX IF NOT EXISTS ix_consent ON iam.consent (subject_id, purpose);

-- ── org ──
CREATE TABLE IF NOT EXISTS org.org_unit (
  id text PRIMARY KEY DEFAULT gen_random_uuid()::text,
  tenant_id text NOT NULL REFERENCES iam.tenant(id) CHECK (btrim(tenant_id) <> ''),
  type text NOT NULL CHECK (type IN ('bureau','school','grade','class')),
  parent_id text REFERENCES org.org_unit(id),
  name text NOT NULL, code text
);
CREATE INDEX IF NOT EXISTS ix_org_parent ON org.org_unit (tenant_id, parent_id);
CREATE TABLE IF NOT EXISTS org.student (
  id text PRIMARY KEY DEFAULT gen_random_uuid()::text,
  tenant_id text NOT NULL REFERENCES iam.tenant(id) CHECK (btrim(tenant_id) <> ''),
  user_id text REFERENCES iam.app_user(id),
  school_id text NOT NULL REFERENCES org.org_unit(id),
  class_id text REFERENCES org.org_unit(id),
  name_enc bytea NOT NULL, name_hash text NOT NULL,
  sno_token text NOT NULL,
  birth_year int,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','graduated','transferred','inactive')),
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), deleted_at timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_student_sno ON org.student (tenant_id, sno_token) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS ix_student_class ON org.student (tenant_id, class_id) WHERE deleted_at IS NULL;
CREATE TABLE IF NOT EXISTS org.guardian_relation (
  id text PRIMARY KEY DEFAULT gen_random_uuid()::text,
  tenant_id text NOT NULL REFERENCES iam.tenant(id) CHECK (btrim(tenant_id) <> ''),
  student_id text NOT NULL REFERENCES org.student(id),
  guardian_id text NOT NULL REFERENCES iam.app_user(id),
  relation text NOT NULL, verified boolean NOT NULL DEFAULT false
);

-- ── 日常与测评 ──
CREATE TABLE IF NOT EXISTS asm.check_in (
  id text PRIMARY KEY DEFAULT gen_random_uuid()::text,
  tenant_id text NOT NULL REFERENCES iam.tenant(id) CHECK (btrim(tenant_id) <> ''),
  student_id text NOT NULL REFERENCES org.student(id),
  mood text NOT NULL CHECK (mood IN ('great','good','okay','low','hard')),
  note_enc bytea,
  client_id text, client_ts timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ix_check_in ON asm.check_in (tenant_id, student_id, created_at DESC);
DROP INDEX IF EXISTS asm.ux_check_in_client;
CREATE UNIQUE INDEX IF NOT EXISTS ux_check_in_client ON asm.check_in (tenant_id, student_id, client_id) WHERE client_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS asm.instrument (
  id text PRIMARY KEY DEFAULT gen_random_uuid()::text,
  code text NOT NULL UNIQUE, name text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('screening','development','career','entertainment')),
  age_min int, age_max int, license text NOT NULL,
  items jsonb NOT NULL, scoring jsonb NOT NULL, disclaimer text NOT NULL,
  status text NOT NULL DEFAULT 'draft'
);
CREATE TABLE IF NOT EXISTS asm.assessment_session (
  id text PRIMARY KEY DEFAULT gen_random_uuid()::text,
  tenant_id text NOT NULL REFERENCES iam.tenant(id) CHECK (btrim(tenant_id) <> ''),
  student_id text NOT NULL REFERENCES org.student(id),
  instrument_id text NOT NULL REFERENCES asm.instrument(id),
  status text NOT NULL DEFAULT 'started' CHECK (status IN ('started','submitted','abandoned')),
  answers_enc bytea, score_enc bytea,
  created_at timestamptz NOT NULL DEFAULT now(), submitted_at timestamptz
);
CREATE INDEX IF NOT EXISTS ix_asm_session ON asm.assessment_session (tenant_id, student_id, created_at DESC);

-- ── 风险与个案 ──
CREATE TABLE IF NOT EXISTS rsk.observation (
  id text PRIMARY KEY DEFAULT gen_random_uuid()::text,
  tenant_id text NOT NULL REFERENCES iam.tenant(id) CHECK (btrim(tenant_id) <> ''),
  student_id text NOT NULL REFERENCES org.student(id),
  teacher_id text NOT NULL REFERENCES iam.app_user(id),
  scene text NOT NULL, dimensions text[] NOT NULL, note_enc bytea NOT NULL, next_step text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS rsk.risk_signal (
  id text PRIMARY KEY DEFAULT gen_random_uuid()::text,
  tenant_id text NOT NULL REFERENCES iam.tenant(id) CHECK (btrim(tenant_id) <> ''),
  student_id text NOT NULL REFERENCES org.student(id),
  source text NOT NULL, rule_code text, level_hint text NOT NULL CHECK (level_hint IN ('L0','L1','L2','L3')),
  message_enc bytea, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS rsk.alert (
  id text PRIMARY KEY DEFAULT gen_random_uuid()::text,
  tenant_id text NOT NULL REFERENCES iam.tenant(id) CHECK (btrim(tenant_id) <> ''),
  signal_id text NOT NULL REFERENCES rsk.risk_signal(id),
  student_id text NOT NULL REFERENCES org.student(id),
  level text NOT NULL CHECK (level IN ('L0','L1','L2','L3')),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','acked','escalated','converted','dismissed')),
  reason text NOT NULL, assignee_id text, due_at timestamptz NOT NULL,
  acked_by text, acked_at timestamptz, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ix_alert ON rsk.alert (tenant_id, status, due_at);
CREATE TABLE IF NOT EXISTS rsk.case_record (
  id text PRIMARY KEY DEFAULT gen_random_uuid()::text,
  tenant_id text NOT NULL REFERENCES iam.tenant(id) CHECK (btrim(tenant_id) <> ''),
  case_no text NOT NULL, student_id text NOT NULL REFERENCES org.student(id),
  level text NOT NULL CHECK (level IN ('L1','L2','L3')),
  status text NOT NULL DEFAULT 'pending_confirm' CHECK (status IN ('pending_confirm','following','referred','closed','dismissed')),
  owner_id text NOT NULL REFERENCES iam.app_user(id),
  plan jsonb,
  close_summary_enc bytea, version int NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_case_no ON rsk.case_record (tenant_id, case_no);
CREATE TABLE IF NOT EXISTS rsk.intervention (
  id text PRIMARY KEY DEFAULT gen_random_uuid()::text,
  tenant_id text NOT NULL REFERENCES iam.tenant(id) CHECK (btrim(tenant_id) <> ''),
  case_id text NOT NULL REFERENCES rsk.case_record(id),
  actor_id text NOT NULL, type text NOT NULL, note_enc bytea NOT NULL, outcome text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS col.institution (
  id text PRIMARY KEY DEFAULT gen_random_uuid()::text,
  type text NOT NULL, name text NOT NULL, intro text, services jsonb NOT NULL DEFAULT '[]',
  license_object_key text, contact_enc bytea,
  status text NOT NULL DEFAULT 'applied' CHECK (status IN ('applied','approved','rejected','offline')),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS col.referral (
  id text PRIMARY KEY DEFAULT gen_random_uuid()::text,
  tenant_id text NOT NULL REFERENCES iam.tenant(id) CHECK (btrim(tenant_id) <> ''),
  case_id text NOT NULL REFERENCES rsk.case_record(id),
  to_institution_id text NOT NULL REFERENCES col.institution(id),
  package_enc bytea NOT NULL, package_hash text NOT NULL,
  status text NOT NULL DEFAULT 'sent' CHECK (status IN ('sent','accepted','rejected','feedback_received','closed','revoked')),
  feedback_enc bytea, expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);

-- ── 内容（平台级，公开数据） ──
CREATE TABLE IF NOT EXISTS cnt.content_item (
  id text PRIMARY KEY DEFAULT gen_random_uuid()::text,
  channel text NOT NULL, type text NOT NULL CHECK (type IN ('article','video','audio')),
  title text NOT NULL, summary text NOT NULL DEFAULT '', body text,
  asset_object_key text, cover_object_key text, duration int,
  age_min int, age_max int,
  source text NOT NULL, author text NOT NULL, license text NOT NULL,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','ai_pending','ai_passed','ai_blocked','team_review','tri_party_review','published','rejected','offline')),
  embedding jsonb,
  created_by text, published_at timestamptz, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ix_content_feed ON cnt.content_item (status, channel, published_at DESC);
CREATE TABLE IF NOT EXISTS cnt.content_review (
  id text PRIMARY KEY DEFAULT gen_random_uuid()::text,
  content_id text NOT NULL REFERENCES cnt.content_item(id),
  stage text NOT NULL CHECK (stage IN ('ai','team','tri_party')),
  reviewer_id text, result text NOT NULL CHECK (result IN ('pass','reject','conditional')), reason text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS cnt.career_card (
  id text PRIMARY KEY DEFAULT gen_random_uuid()::text,
  type text NOT NULL CHECK (type IN ('industry','job','major','person')),
  title text NOT NULL, body jsonb NOT NULL, region text, source text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- ── 成长圈 ──
CREATE TABLE IF NOT EXISTS com.circle (
  id text PRIMARY KEY DEFAULT gen_random_uuid()::text,
  tenant_id text NOT NULL REFERENCES iam.tenant(id) CHECK (btrim(tenant_id) <> ''),
  type text NOT NULL CHECK (type IN ('class','topic','activity')),
  name text NOT NULL, org_id text, owner_id text NOT NULL, status text NOT NULL DEFAULT 'active'
);
CREATE TABLE IF NOT EXISTS com.post (
  id text PRIMARY KEY DEFAULT gen_random_uuid()::text,
  tenant_id text NOT NULL REFERENCES iam.tenant(id) CHECK (btrim(tenant_id) <> ''),
  circle_id text NOT NULL REFERENCES com.circle(id),
  parent_id text REFERENCES com.post(id),
  author_id text NOT NULL, nickname text NOT NULL,
  content text NOT NULL,
  status text NOT NULL DEFAULT 'pending_review' CHECK (status IN ('pending_review','published','rejected','removed')),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ix_post ON com.post (tenant_id, circle_id, status, created_at DESC);
CREATE TABLE IF NOT EXISTS com.report (
  id text PRIMARY KEY DEFAULT gen_random_uuid()::text,
  tenant_id text NOT NULL REFERENCES iam.tenant(id) CHECK (btrim(tenant_id) <> ''),
  post_id text NOT NULL REFERENCES com.post(id),
  reporter_id text NOT NULL, reason text NOT NULL,
  status text NOT NULL DEFAULT 'open', handled_by text, created_at timestamptz NOT NULL DEFAULT now()
);

-- ── AI（会话 30 天，BR-41） ──
CREATE TABLE IF NOT EXISTS ai.session (
  id text PRIMARY KEY DEFAULT gen_random_uuid()::text,
  tenant_id text NOT NULL REFERENCES iam.tenant(id) CHECK (btrim(tenant_id) <> ''),
  user_id text NOT NULL, status text NOT NULL DEFAULT 'active',
  started_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS ai.message (
  id text PRIMARY KEY DEFAULT gen_random_uuid()::text,
  tenant_id text NOT NULL REFERENCES iam.tenant(id) CHECK (btrim(tenant_id) <> ''),
  session_id text NOT NULL REFERENCES ai.session(id) ON DELETE CASCADE,
  role text NOT NULL CHECK (role IN ('user','assistant')),
  content_enc bytea NOT NULL, model text, prompt_version text, sources jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- ── 审计（追加式，按月分区） ──
CREATE TABLE IF NOT EXISTS aud.audit_event (
  id text NOT NULL, tenant_id text NOT NULL CHECK (btrim(tenant_id) <> ''),
  actor_id text, actor_role text, action text NOT NULL,
  resource_type text NOT NULL, resource_id text, purpose text,
  result text NOT NULL CHECK (result IN ('allow','deny','error')),
  ip inet, request_id text, detail jsonb,
  prev_hash text, hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (id, created_at)
) PARTITION BY RANGE (created_at);
CREATE TABLE IF NOT EXISTS aud.audit_event_default PARTITION OF aud.audit_event DEFAULT;
CREATE INDEX IF NOT EXISTS ix_audit ON aud.audit_event (tenant_id, created_at DESC);
CREATE TABLE IF NOT EXISTS aud.outbox (
  id text PRIMARY KEY DEFAULT gen_random_uuid()::text,
  tenant_id text NOT NULL CHECK (btrim(tenant_id) <> ''), event_type text NOT NULL, version int NOT NULL DEFAULT 1,
  payload jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), sent_at timestamptz
);
CREATE TABLE IF NOT EXISTS aud.idempotency_key (
  key text PRIMARY KEY, tenant_id text NOT NULL CHECK (btrim(tenant_id) <> ''), response jsonb, created_at timestamptz NOT NULL DEFAULT now()
);

-- ── 租户隔离：所有带 tenant_id 的表（含分区子表）及 iam.tenant 启用并强制 RLS ──
DO $$
DECLARE t record;
BEGIN
  FOR t IN
    SELECT n.nspname AS table_schema, c.relname AS table_name
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'tenant_id' AND a.attnum > 0 AND NOT a.attisdropped
    WHERE n.nspname IN ('iam','org','asm','rsk','col','com','ai','aud')
      AND c.relkind IN ('r','p')
  LOOP
    EXECUTE format('ALTER TABLE %I.%I ENABLE ROW LEVEL SECURITY', t.table_schema, t.table_name);
    EXECUTE format('ALTER TABLE %I.%I FORCE ROW LEVEL SECURITY', t.table_schema, t.table_name);
    BEGIN
      EXECUTE format(
        $p$CREATE POLICY p_tenant ON %I.%I USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')) WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), ''))$p$,
        t.table_schema, t.table_name
      );
    EXCEPTION WHEN duplicate_object THEN NULL;
    END;
  END LOOP;
END $$;

ALTER TABLE iam.tenant ENABLE ROW LEVEL SECURITY;
ALTER TABLE iam.tenant FORCE ROW LEVEL SECURITY;
DO $$ BEGIN
  CREATE POLICY p_tenant_self ON iam.tenant
    USING (id = NULLIF(current_setting('app.tenant_id', true), ''))
    WITH CHECK (id = NULLIF(current_setting('app.tenant_id', true), ''));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- 应用账号权限：审计表只允许经父表追加，回收分区子表与租户写权限
GRANT USAGE ON SCHEMA iam, org, asm, rsk, col, cnt, com, ai, aud TO yunling_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA iam, org, asm, rsk, col, cnt, com, ai TO yunling_app;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON iam.tenant FROM yunling_app;
GRANT SELECT ON iam.tenant TO yunling_app;
DO $$ BEGIN
  IF to_regclass('cnt.content_source') IS NOT NULL THEN
    REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON cnt.content_source FROM yunling_app;
    GRANT SELECT ON cnt.content_source TO yunling_app;
  END IF;
  IF to_regclass('cnt.content_discovery') IS NOT NULL THEN
    REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON cnt.content_discovery FROM yunling_app;
    GRANT SELECT ON cnt.content_discovery TO yunling_app;
  END IF;
END $$;
GRANT SELECT, INSERT ON aud.audit_event TO yunling_app;
REVOKE UPDATE, DELETE, TRUNCATE ON aud.audit_event FROM yunling_app;
REVOKE ALL ON aud.audit_event_default FROM yunling_app;
GRANT SELECT, INSERT, UPDATE ON aud.outbox, aud.idempotency_key TO yunling_app;

-- Down Migration (disabled in forward-only SQL runner to prevent accidental schema destruction)
-- DROP SCHEMA IF EXISTS aud, ai, com, cnt, col, rsk, asm, org, iam CASCADE;
