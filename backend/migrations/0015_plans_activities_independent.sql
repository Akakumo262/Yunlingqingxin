-- Stage 8: Independent PostgreSQL Repository for Plans & Micro-Actions (#68-#72) + Five-Edu Activities & Witnessing (#73-#81)
CREATE SCHEMA IF NOT EXISTS app_runtime;

-- 1. Growth Plans catalog table
CREATE TABLE IF NOT EXISTS app_runtime.growth_plans (
  tenant_id TEXT NOT NULL CHECK (btrim(tenant_id) <> ''),
  id TEXT NOT NULL,
  title TEXT NOT NULL,
  intro TEXT NOT NULL,
  channel TEXT NOT NULL CHECK (channel IN ('psychology', 'learning', 'career', 'policy', 'culture', 'five_edu', 'role_model', 'parent', 'teacher')),
  minutes_per_day INTEGER NOT NULL CHECK (minutes_per_day > 0),
  base_joined_count INTEGER NOT NULL DEFAULT 0 CHECK (base_joined_count >= 0),
  steps JSONB NOT NULL DEFAULT '[]'::jsonb,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id)
);
CREATE INDEX IF NOT EXISTS growth_plans_tenant_sort_idx
  ON app_runtime.growth_plans (tenant_id, sort_order ASC, id ASC);

-- 2. Plan Enrollments table (students can join/quit freely without streak pressure)
CREATE TABLE IF NOT EXISTS app_runtime.plan_enrollments (
  tenant_id TEXT NOT NULL CHECK (btrim(tenant_id) <> ''),
  user_id TEXT NOT NULL,
  plan_id TEXT NOT NULL,
  student_id TEXT,
  joined_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, user_id, plan_id)
);
CREATE INDEX IF NOT EXISTS plan_enrollments_tenant_plan_idx
  ON app_runtime.plan_enrollments (tenant_id, plan_id);
CREATE INDEX IF NOT EXISTS plan_enrollments_tenant_user_updated_idx
  ON app_runtime.plan_enrollments (tenant_id, user_id, updated_at DESC);

-- 3. Plan Step Completions table (no streak column; missing a day never resets progress)
CREATE TABLE IF NOT EXISTS app_runtime.plan_step_completions (
  tenant_id TEXT NOT NULL CHECK (btrim(tenant_id) <> ''),
  user_id TEXT NOT NULL,
  plan_id TEXT NOT NULL,
  step_day INTEGER NOT NULL CHECK (step_day >= 1),
  completed_on DATE NOT NULL DEFAULT CURRENT_DATE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, user_id, plan_id, step_day)
);
CREATE INDEX IF NOT EXISTS plan_step_completions_tenant_user_plan_idx
  ON app_runtime.plan_step_completions (tenant_id, user_id, plan_id, completed_on DESC);

-- 4. Daily Micro-Action Completions table (idempotent per user per day; append-only)
CREATE TABLE IF NOT EXISTS app_runtime.micro_action_completions (
  tenant_id TEXT NOT NULL CHECK (btrim(tenant_id) <> ''),
  user_id TEXT NOT NULL,
  action_date DATE NOT NULL,
  student_id TEXT NOT NULL,
  action_id TEXT NOT NULL,
  edu TEXT NOT NULL CHECK (edu IN ('moral', 'intellectual', 'physical', 'aesthetic', 'labor')),
  title TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, user_id, action_date)
);
CREATE INDEX IF NOT EXISTS micro_action_completions_tenant_student_idx
  ON app_runtime.micro_action_completions (tenant_id, student_id, action_date DESC);

-- 5. Five-Edu Activities table (with capacity, signup_count, school/class scope & version for row-locked concurrency control)
CREATE TABLE IF NOT EXISTS app_runtime.activities (
  tenant_id TEXT NOT NULL CHECK (btrim(tenant_id) <> ''),
  id TEXT NOT NULL,
  school_id TEXT,
  class_id TEXT,
  creator_id TEXT,
  edu TEXT NOT NULL CHECK (edu IN ('moral', 'intellectual', 'physical', 'aesthetic', 'labor')),
  title TEXT NOT NULL,
  organizer TEXT NOT NULL,
  organizer_type TEXT NOT NULL CHECK (organizer_type IN ('school', 'committee', 'community', 'institution')),
  owner_roles TEXT[] NOT NULL DEFAULT '{}',
  place TEXT NOT NULL,
  start_at TIMESTAMPTZ NOT NULL,
  end_at TIMESTAMPTZ NOT NULL,
  capacity INTEGER NOT NULL CHECK (capacity >= 1 AND capacity <= 5000),
  base_signed INTEGER NOT NULL DEFAULT 0 CHECK (base_signed >= 0),
  signup_count INTEGER NOT NULL DEFAULT 0 CHECK (signup_count >= 0),
  audience TEXT NOT NULL DEFAULT '初中',
  intro TEXT NOT NULL,
  schedule TEXT[] NOT NULL DEFAULT '{}',
  bring TEXT[] NOT NULL DEFAULT '{}',
  safety TEXT NOT NULL DEFAULT '全程有老师或志愿者陪同。',
  check_in_code TEXT NOT NULL,
  cancelled BOOLEAN NOT NULL DEFAULT false,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id)
);
CREATE INDEX IF NOT EXISTS activities_tenant_start_idx
  ON app_runtime.activities (tenant_id, start_at ASC, id ASC);
CREATE INDEX IF NOT EXISTS activities_tenant_edu_start_idx
  ON app_runtime.activities (tenant_id, edu, start_at ASC);
CREATE INDEX IF NOT EXISTS activities_tenant_school_idx
  ON app_runtime.activities (tenant_id, school_id);

-- 6. Activity Signups table (zero plaintext reflection columns; AES-256-GCM envelope + HKDF domain plans_activities + mandatory AAD)
CREATE TABLE IF NOT EXISTS app_runtime.activity_signups (
  tenant_id TEXT NOT NULL CHECK (btrim(tenant_id) <> ''),
  id TEXT NOT NULL,
  activity_id TEXT NOT NULL,
  student_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('signed', 'checked_in', 'reflected')),
  witnessed BOOLEAN NOT NULL DEFAULT false,
  witnessed_by TEXT,
  witnessed_at TIMESTAMPTZ,
  reflection_ciphertext TEXT,
  reflection_iv TEXT,
  reflection_tag TEXT,
  key_version SMALLINT NOT NULL DEFAULT 1 CHECK (key_version >= 1),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, activity_id, student_id)
);
CREATE INDEX IF NOT EXISTS activity_signups_tenant_activity_created_idx
  ON app_runtime.activity_signups (tenant_id, activity_id, created_at ASC);
CREATE INDEX IF NOT EXISTS activity_signups_tenant_student_idx
  ON app_runtime.activity_signups (tenant_id, student_id);

-- 7. Activity Witness Logs table (append-only; UPDATE/DELETE/TRUNCATE revoked from yunling_app)
CREATE TABLE IF NOT EXISTS app_runtime.activity_witness_logs (
  tenant_id TEXT NOT NULL CHECK (btrim(tenant_id) <> ''),
  id TEXT NOT NULL,
  activity_id TEXT NOT NULL,
  student_id TEXT NOT NULL,
  witness_user_id TEXT NOT NULL,
  witness_role TEXT NOT NULL,
  witness_label TEXT NOT NULL,
  seq BIGSERIAL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id)
);
CREATE INDEX IF NOT EXISTS activity_witness_logs_tenant_activity_seq_idx
  ON app_runtime.activity_witness_logs (tenant_id, activity_id, seq ASC);

-- 8. Enforce ENABLE + FORCE RLS and single NULLIF policy on all 7 new tables (drop existing policies first)
DO $$
DECLARE
  tbl TEXT;
  pol RECORD;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'growth_plans',
    'plan_enrollments',
    'plan_step_completions',
    'micro_action_completions',
    'activities',
    'activity_signups',
    'activity_witness_logs'
  ] LOOP
    EXECUTE format('ALTER TABLE app_runtime.%I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE app_runtime.%I FORCE ROW LEVEL SECURITY', tbl);

    FOR pol IN
      SELECT policyname FROM pg_policies
      WHERE schemaname = 'app_runtime' AND tablename = tbl
    LOOP
      EXECUTE format('DROP POLICY IF EXISTS %I ON app_runtime.%I', pol.policyname, tbl);
    END LOOP;

    EXECUTE format(
      $p$CREATE POLICY p_tenant_isolation ON app_runtime.%I
         USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), ''))
         WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), ''))$p$,
      tbl
    );
  END LOOP;
END $$;

-- 9. Least-privilege grants for yunling_app
GRANT USAGE ON SCHEMA app_runtime TO yunling_app;

-- Catalog & activity definitions forbid DELETE/TRUNCATE
GRANT SELECT, INSERT, UPDATE ON
  app_runtime.growth_plans,
  app_runtime.activities
TO yunling_app;
REVOKE DELETE, TRUNCATE ON
  app_runtime.growth_plans,
  app_runtime.activities
FROM yunling_app;

-- Enrollments, step completions & signups allow DELETE for planQuit / activityCancel, but forbid TRUNCATE
GRANT SELECT, INSERT, UPDATE, DELETE ON
  app_runtime.plan_enrollments,
  app_runtime.plan_step_completions,
  app_runtime.activity_signups
TO yunling_app;
REVOKE TRUNCATE ON
  app_runtime.plan_enrollments,
  app_runtime.plan_step_completions,
  app_runtime.activity_signups
FROM yunling_app;

-- Micro-action completions & witness logs are strictly append-only
GRANT SELECT, INSERT ON
  app_runtime.micro_action_completions,
  app_runtime.activity_witness_logs
TO yunling_app;
REVOKE UPDATE, DELETE, TRUNCATE ON
  app_runtime.micro_action_completions,
  app_runtime.activity_witness_logs
FROM yunling_app;

GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA app_runtime TO yunling_app;
