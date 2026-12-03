-- Stage 5 Pre-Foundations & Redteam P0/P1 Security Hardening
CREATE SCHEMA IF NOT EXISTS app_runtime;

-- 1. Fix missing tenant_id in 0001 unique indexes
DROP INDEX IF EXISTS iam.ux_user_openid;
CREATE UNIQUE INDEX IF NOT EXISTS ux_user_openid ON iam.app_user (tenant_id, wechat_openid) WHERE deleted_at IS NULL;
DROP INDEX IF EXISTS asm.ux_check_in_client;
CREATE UNIQUE INDEX IF NOT EXISTS ux_check_in_client ON asm.check_in (tenant_id, student_id, client_id) WHERE client_id IS NOT NULL;

-- 2. Harden iam.tenant and aud.audit_event_default RLS + privileges
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'iam.tenant'::regclass AND conname = 'tenant_id_nonempty_chk') THEN
    ALTER TABLE iam.tenant ADD CONSTRAINT tenant_id_nonempty_chk CHECK (btrim(id) <> '');
  END IF;
END $$;
ALTER TABLE iam.tenant ENABLE ROW LEVEL SECURITY;
ALTER TABLE iam.tenant FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS p_tenant_self ON iam.tenant;
CREATE POLICY p_tenant_self ON iam.tenant
  USING (id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (id = NULLIF(current_setting('app.tenant_id', true), ''));
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON iam.tenant FROM yunling_app;
GRANT SELECT ON iam.tenant TO yunling_app;

ALTER TABLE aud.audit_event_default ENABLE ROW LEVEL SECURITY;
ALTER TABLE aud.audit_event_default FORCE ROW LEVEL SECURITY;
REVOKE ALL ON aud.audit_event_default FROM yunling_app;
REVOKE UPDATE, DELETE, TRUNCATE ON aud.audit_event FROM yunling_app;

-- 3. Clear legacy pre-v1 unencrypted/no-AAD runtime rows once when upgrading from 0010
DO $$ BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'app_runtime' AND table_name = 'safety_alerts' AND column_name = 'reason'
  ) THEN
    TRUNCATE TABLE
      app_runtime.events,
      app_runtime.check_ins,
      app_runtime.audit_events,
      app_runtime.passport_records,
      app_runtime.assessment_sessions,
      app_runtime.assessment_rule_events,
      app_runtime.safety_signals,
      app_runtime.safety_alerts,
      app_runtime.safety_deliveries,
      app_runtime.safety_supervisions,
      app_runtime.safety_observations
      RESTART IDENTITY;
  END IF;
END $$;

-- 4. Upgrade global single-column PKs to composite PRIMARY KEY (tenant_id, id)
DO $$
DECLARE
  tbl TEXT;
  pk_name TEXT;
  pk_cols INT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['passport_records', 'check_ins', 'audit_events', 'assessment_sessions'] LOOP
    SELECT con.conname, array_length(con.conkey, 1)
      INTO pk_name, pk_cols
      FROM pg_constraint con
     WHERE con.conrelid = format('app_runtime.%I', tbl)::regclass
       AND con.contype = 'p';
    IF pk_name IS NOT NULL AND pk_cols = 1 THEN
      EXECUTE format('ALTER TABLE app_runtime.%I DROP CONSTRAINT %I', tbl, pk_name);
      EXECUTE format('ALTER TABLE app_runtime.%I ADD PRIMARY KEY (tenant_id, id)', tbl);
    ELSIF pk_name IS NULL THEN
      EXECUTE format('ALTER TABLE app_runtime.%I ADD PRIMARY KEY (tenant_id, id)', tbl);
    END IF;
  END LOOP;
END $$;

-- 5. CryptoEnvelope columns (key_version + encrypted triples, zero plaintext crisis/reflection)
ALTER TABLE app_runtime.events ADD COLUMN IF NOT EXISTS key_version SMALLINT NOT NULL DEFAULT 1;
ALTER TABLE app_runtime.check_ins ADD COLUMN IF NOT EXISTS key_version SMALLINT NOT NULL DEFAULT 1;
ALTER TABLE app_runtime.audit_events ADD COLUMN IF NOT EXISTS key_version SMALLINT NOT NULL DEFAULT 1;
ALTER TABLE app_runtime.assessment_instruments ADD COLUMN IF NOT EXISTS key_version SMALLINT NOT NULL DEFAULT 1;
ALTER TABLE app_runtime.assessment_sessions ADD COLUMN IF NOT EXISTS key_version SMALLINT NOT NULL DEFAULT 1;
ALTER TABLE app_runtime.safety_observations ADD COLUMN IF NOT EXISTS key_version SMALLINT NOT NULL DEFAULT 1;

ALTER TABLE app_runtime.safety_signals
  ADD COLUMN IF NOT EXISTS message_ciphertext TEXT,
  ADD COLUMN IF NOT EXISTS message_iv TEXT,
  ADD COLUMN IF NOT EXISTS message_tag TEXT,
  ADD COLUMN IF NOT EXISTS key_version SMALLINT NOT NULL DEFAULT 1;
ALTER TABLE app_runtime.safety_signals DROP COLUMN IF EXISTS message;

ALTER TABLE app_runtime.safety_alerts
  ADD COLUMN IF NOT EXISTS rule_id TEXT,
  ADD COLUMN IF NOT EXISTS reason_ciphertext TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS reason_iv TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS reason_tag TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS dismissed_reason_ciphertext TEXT,
  ADD COLUMN IF NOT EXISTS dismissed_reason_iv TEXT,
  ADD COLUMN IF NOT EXISTS dismissed_reason_tag TEXT,
  ADD COLUMN IF NOT EXISTS key_version SMALLINT NOT NULL DEFAULT 1;
ALTER TABLE app_runtime.safety_alerts ALTER COLUMN reason_ciphertext DROP DEFAULT;
ALTER TABLE app_runtime.safety_alerts ALTER COLUMN reason_iv DROP DEFAULT;
ALTER TABLE app_runtime.safety_alerts ALTER COLUMN reason_tag DROP DEFAULT;
ALTER TABLE app_runtime.safety_alerts DROP COLUMN IF EXISTS reason;
ALTER TABLE app_runtime.safety_alerts DROP COLUMN IF EXISTS dismissed_reason;

ALTER TABLE app_runtime.passport_records
  ADD COLUMN IF NOT EXISTS witness TEXT,
  ADD COLUMN IF NOT EXISTS source_ref_id TEXT,
  ADD COLUMN IF NOT EXISTS reflection_ciphertext TEXT,
  ADD COLUMN IF NOT EXISTS reflection_iv TEXT,
  ADD COLUMN IF NOT EXISTS reflection_tag TEXT,
  ADD COLUMN IF NOT EXISTS key_version SMALLINT NOT NULL DEFAULT 1;
ALTER TABLE app_runtime.passport_records DROP COLUMN IF EXISTS reflection;
DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'app_runtime.passport_records'::regclass AND conname = 'passport_records_source_ref_uniq'
  ) THEN
    ALTER TABLE app_runtime.passport_records
      ADD CONSTRAINT passport_records_source_ref_uniq UNIQUE (tenant_id, student_id, source, source_ref_id);
  END IF;
END $$;

-- 6. Serial audit hash chain, RefreshTokenFamily, Assessment scalar/unique, Supervision unique
ALTER TABLE app_runtime.audit_events ADD COLUMN IF NOT EXISTS seq BIGSERIAL;
CREATE UNIQUE INDEX IF NOT EXISTS audit_events_tenant_prev_hash_uniq
  ON app_runtime.audit_events (tenant_id, prev_hash)
  WHERE prev_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS audit_events_tenant_seq_idx
  ON app_runtime.audit_events (tenant_id, seq DESC);

ALTER TABLE app_runtime.refresh_tokens
  ADD COLUMN IF NOT EXISTS family_id TEXT NOT NULL DEFAULT gen_random_uuid()::text,
  ADD COLUMN IF NOT EXISTS revoked_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS replaced_by_hash TEXT;
CREATE INDEX IF NOT EXISTS refresh_tokens_family_idx ON app_runtime.refresh_tokens (tenant_id, family_id);

ALTER TABLE app_runtime.assessment_sessions
  ADD COLUMN IF NOT EXISTS suggest_talk BOOLEAN,
  ADD COLUMN IF NOT EXISTS headline TEXT,
  ADD COLUMN IF NOT EXISTS submitted_at TIMESTAMPTZ;

DELETE FROM app_runtime.assessment_rule_events a
 USING app_runtime.assessment_rule_events b
 WHERE a.tenant_id = b.tenant_id AND a.session_id = b.session_id AND a.id > b.id;
DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'app_runtime.assessment_rule_events'::regclass AND conname = 'assessment_rule_events_tenant_session_uniq'
  ) THEN
    ALTER TABLE app_runtime.assessment_rule_events
      ADD CONSTRAINT assessment_rule_events_tenant_session_uniq UNIQUE (tenant_id, session_id);
  END IF;
END $$;

ALTER TABLE app_runtime.safety_supervisions ALTER COLUMN alert_id DROP NOT NULL;
ALTER TABLE app_runtime.safety_supervisions
  ADD COLUMN IF NOT EXISTS school_name TEXT NOT NULL DEFAULT '云岭演示中学',
  ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'overdue_alert',
  ADD COLUMN IF NOT EXISTS detail TEXT NOT NULL DEFAULT '1 条需重点支持的提醒超过确认时限',
  ADD COLUMN IF NOT EXISTS since DATE NOT NULL DEFAULT CURRENT_DATE,
  ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'open';
DELETE FROM app_runtime.safety_supervisions a
 USING app_runtime.safety_supervisions b
 WHERE a.tenant_id = b.tenant_id AND a.alert_id IS NOT NULL AND a.alert_id = b.alert_id AND a.ctid > b.ctid;
DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'app_runtime.safety_supervisions'::regclass AND conname = 'safety_supervisions_tenant_alert_uniq'
  ) THEN
    ALTER TABLE app_runtime.safety_supervisions
      ADD CONSTRAINT safety_supervisions_tenant_alert_uniq UNIQUE (tenant_id, alert_id);
  END IF;
END $$;

-- 7. Public Foundations: Directory, Notifications, GuardianTaskProgress
CREATE TABLE IF NOT EXISTS app_runtime.directory_orgs (
  tenant_id TEXT NOT NULL,
  id TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('bureau', 'school', 'grade', 'class')),
  parent_id TEXT,
  name TEXT NOT NULL,
  code TEXT,
  student_count INTEGER NOT NULL DEFAULT 0,
  in_tree BOOLEAN NOT NULL DEFAULT true,
  sort_order INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, id)
);

CREATE TABLE IF NOT EXISTS app_runtime.directory_users (
  tenant_id TEXT NOT NULL,
  id TEXT NOT NULL,
  account TEXT NOT NULL,
  name TEXT NOT NULL,
  roles TEXT[] NOT NULL,
  purposes TEXT[] NOT NULL,
  school_id TEXT,
  school_name TEXT,
  class_id TEXT,
  class_name TEXT,
  student_id TEXT,
  nickname TEXT,
  institution_name TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, account)
);

CREATE TABLE IF NOT EXISTS app_runtime.directory_students (
  tenant_id TEXT NOT NULL,
  id TEXT NOT NULL,
  school_id TEXT NOT NULL,
  school_code TEXT NOT NULL,
  class_id TEXT NOT NULL,
  class_name TEXT NOT NULL,
  name TEXT NOT NULL,
  nickname TEXT NOT NULL,
  sno_last4 TEXT NOT NULL,
  sno_hmac TEXT NOT NULL,
  guardian_phone_hmac TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'graduated', 'transferred', 'inactive')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id)
);
CREATE INDEX IF NOT EXISTS directory_students_bind_idx
  ON app_runtime.directory_students (tenant_id, school_code, sno_last4, guardian_phone_hmac);
CREATE INDEX IF NOT EXISTS directory_students_class_idx
  ON app_runtime.directory_students (tenant_id, class_id);

CREATE TABLE IF NOT EXISTS app_runtime.notifications (
  tenant_id TEXT NOT NULL,
  id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  link JSONB,
  read BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id)
);
CREATE INDEX IF NOT EXISTS notifications_user_created_idx
  ON app_runtime.notifications (tenant_id, user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS app_runtime.guardian_task_progress (
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  week_key INTEGER NOT NULL,
  done_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, user_id, week_key)
);

CREATE TABLE IF NOT EXISTS app_runtime.tenant_registry (
  tenant_code TEXT PRIMARY KEY CHECK (btrim(tenant_code) <> ''),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 8. Universal tenant_id CHECK (btrim <> '') + ENABLE/FORCE RLS + single NULLIF policy across ALL schemas
DO $$
DECLARE
  t RECORD;
  pol RECORD;
BEGIN
  FOR t IN
    SELECT n.nspname AS schema_name, c.relname AS table_name, c.relkind, c.relispartition, c.oid AS rel_oid
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'tenant_id' AND a.attnum > 0 AND NOT a.attisdropped
    WHERE (
            n.nspname IN ('iam', 'org', 'asm', 'rsk', 'col', 'cnt', 'com', 'ai', 'aud', 'app_runtime')
            OR (n.nspname NOT IN ('pg_catalog', 'information_schema', 'public') AND n.nspname NOT LIKE 'pg_%' AND c.relowner = (SELECT oid FROM pg_roles WHERE rolname = current_user))
          )
      AND c.relkind IN ('r', 'p')
  LOOP
    IF NOT t.relispartition AND NOT EXISTS (
      SELECT 1 FROM pg_constraint con
      WHERE con.conrelid = t.rel_oid AND con.contype = 'c'
        AND pg_get_constraintdef(con.oid) ILIKE '%btrim(tenant_id)%'
    ) THEN
      EXECUTE format('ALTER TABLE %I.%I ADD CONSTRAINT %I CHECK (btrim(tenant_id) <> '''')',
        t.schema_name, t.table_name, t.table_name || '_tenant_nonempty_chk');
    END IF;

    EXECUTE format('ALTER TABLE %I.%I ENABLE ROW LEVEL SECURITY', t.schema_name, t.table_name);
    EXECUTE format('ALTER TABLE %I.%I FORCE ROW LEVEL SECURITY', t.schema_name, t.table_name);

    FOR pol IN
      SELECT policyname FROM pg_policies
      WHERE schemaname = t.schema_name AND tablename = t.table_name
    LOOP
      EXECUTE format('DROP POLICY IF EXISTS %I ON %I.%I', pol.policyname, t.schema_name, t.table_name);
    END LOOP;

    EXECUTE format(
      $p$CREATE POLICY p_tenant_isolation ON %I.%I
         USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), ''))
         WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), ''))$p$,
      t.schema_name, t.table_name
    );
  END LOOP;
END $$;

-- 9. Privileges for yunling_app
GRANT USAGE ON SCHEMA app_runtime TO yunling_app;
GRANT SELECT, INSERT, UPDATE ON
  app_runtime.directory_orgs,
  app_runtime.directory_users,
  app_runtime.directory_students,
  app_runtime.notifications,
  app_runtime.passport_records,
  app_runtime.guardian_task_progress,
  app_runtime.safety_supervisions
TO yunling_app;
REVOKE DELETE, TRUNCATE ON
  app_runtime.directory_orgs,
  app_runtime.directory_users,
  app_runtime.directory_students,
  app_runtime.notifications,
  app_runtime.passport_records,
  app_runtime.guardian_task_progress,
  app_runtime.safety_supervisions
FROM yunling_app;
REVOKE UPDATE, DELETE, TRUNCATE ON app_runtime.audit_events FROM yunling_app;
GRANT SELECT, INSERT ON app_runtime.tenant_registry TO yunling_app;
REVOKE UPDATE, DELETE, TRUNCATE ON app_runtime.tenant_registry FROM yunling_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA app_runtime TO yunling_app;

-- 10. Seed baseline tenant-demo records (under transaction-local GUC for FORCE RLS)
SELECT set_config('app.tenant_id', 'tenant-demo', true);

INSERT INTO app_runtime.tenant_registry (tenant_code) VALUES ('tenant-demo') ON CONFLICT (tenant_code) DO NOTHING;

INSERT INTO iam.tenant (id, type, name, status)
VALUES ('tenant-demo', 'education', '演示市教育体育局', 'active')
ON CONFLICT (id) DO NOTHING;

INSERT INTO app_runtime.safety_rules (tenant_id, id, name, description, source, level, enabled, hits_30d, dismissed_30d)
VALUES
  ('tenant-demo', 'rr1', '学生主动求助', '学生点了“我想找人说”。按最高时限处理：15 分钟内要有人回应，同时通知班主任、心理老师、校领导和家长。', 'one_click_help', 'L3', true, 4, 0),
  ('tenant-demo', 'rr2', '助手或圈子里出现危险表达', '学生在成长助手对话或成长圈发言里，出现想伤害自己或不想活的表达。按最高时限处理，助手会停止对话。', 'ai_guardrail', 'L3', true, 1, 0),
  ('tenant-demo', 'rr3', '连续多次心情偏低', '学生最近 5 次心情记录都是“小雨”或“雷阵雨”。提示班主任留意，同类提示 7 天内不重复。', 'check_in_rule', 'L1', true, 11, 3),
  ('tenant-demo', 'rr4', '状态问卷结果偏低', '学生的睡眠与压力、考试心情等问卷结果提示近期状态偏低。提示班主任和心理老师，不向学生和家长显示等级。', 'assessment_rule', 'L1', true, 7, 2),
  ('tenant-demo', 'rr5', '班主任请心理老师接手', '班主任在谈话记录里选了“请心理老师接手”。提示心理老师在 24 小时内接收。', 'teacher_observation', 'L1', true, 5, 0),
  ('tenant-demo', 'rr6', '教师主动上报', '教师在课堂或课后发现需要关注的情况并上报。提示班主任和心理老师。', 'teacher_observation', 'L1', true, 6, 1),
  ('tenant-demo', 'rr7', '长时间没有任何记录', '学生连续 30 天没有打卡、没有参加活动、没有打开内容。只提示班主任“可以问一句”，不代表有问题。', 'check_in_rule', 'L0', false, 0, 0)
ON CONFLICT (tenant_id, id) DO UPDATE SET
  name = EXCLUDED.name,
  description = EXCLUDED.description;

INSERT INTO app_runtime.safety_supervisions (tenant_id, id, alert_id, school_name, kind, detail, reason, since, status)
VALUES
  ('tenant-demo', 'sv1', NULL, '演示第三中学', 'zero_record', '教师端连续两个月没有观察或谈话记录', '教师端连续两个月没有观察或谈话记录', DATE '2026-09-01', 'open'),
  ('tenant-demo', 'sv2', NULL, '演示第二中学', 'overdue_alert', '1 条需重点支持的提醒超过 24 小时未确认', '1 条需重点支持的提醒超过 24 小时未确认', DATE '2026-11-09', 'followed')
ON CONFLICT (tenant_id, id) DO NOTHING;

INSERT INTO app_runtime.directory_orgs (tenant_id, id, type, parent_id, name, code, student_count, in_tree, sort_order)
VALUES
  ('tenant-demo', 'o-b', 'bureau', NULL, '演示市教育体育局', NULL, 3460, true, 1),
  ('tenant-demo', 'o-s1', 'school', 'o-b', '云岭演示中学', 'YL2026', 1180, true, 2),
  ('tenant-demo', 'o-g7', 'grade', 'o-s1', '七年级', NULL, 402, true, 3),
  ('tenant-demo', 'o-g8', 'grade', 'o-s1', '八年级', NULL, 396, true, 4),
  ('tenant-demo', 'c1', 'class', 'o-g8', '八年级（3）班', NULL, 36, true, 5),
  ('tenant-demo', 'o-g9', 'grade', 'o-s1', '九年级', NULL, 382, true, 6),
  ('tenant-demo', 'o-s2', 'school', 'o-b', '演示第二中学', 'YL2026-S2', 1024, true, 7),
  ('tenant-demo', 'o-s3', 'school', 'o-b', '演示第三中学', 'YL2026-S3', 1248, true, 8),
  ('tenant-demo', 'o-s4', 'school', 'o-b', '演示乡镇中学', 'YL2026-S4', 8, true, 9),
  ('tenant-demo', 'c2', 'class', 'o-s2', '八年级（4）班', NULL, 35, false, 10),
  ('tenant-demo', 'c-os4-1', 'class', 'o-s4', '八年级（1）班', NULL, 8, false, 11)
ON CONFLICT (tenant_id, id) DO UPDATE SET
  name = EXCLUDED.name,
  code = EXCLUDED.code,
  student_count = EXCLUDED.student_count;
