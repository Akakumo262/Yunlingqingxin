-- Stage 5: Independent PostgreSQL Repository for Cases & Referrals (#29-#37)
CREATE SCHEMA IF NOT EXISTS app_runtime;

-- Link safety_alerts -> converted case_id
ALTER TABLE app_runtime.safety_alerts ADD COLUMN IF NOT EXISTS case_id TEXT;

-- 1. Cases table (optimistic lock version + encrypted summary/close_summary triples + key_version)
CREATE TABLE IF NOT EXISTS app_runtime.cases (
  tenant_id TEXT NOT NULL CHECK (btrim(tenant_id) <> ''),
  id TEXT NOT NULL,
  case_no TEXT NOT NULL,
  student_id TEXT NOT NULL,
  school_id TEXT NOT NULL,
  class_id TEXT NOT NULL,
  alert_id TEXT,
  level TEXT NOT NULL CHECK (level IN ('L1', 'L2', 'L3')),
  status TEXT NOT NULL CHECK (status IN ('pending_confirm', 'following', 'referred', 'closed', 'dismissed')),
  owner_id TEXT NOT NULL,
  owner_name TEXT NOT NULL,
  guardian_informed BOOLEAN NOT NULL DEFAULT false,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  summary_ciphertext TEXT NOT NULL,
  summary_iv TEXT NOT NULL,
  summary_tag TEXT NOT NULL,
  close_summary_ciphertext TEXT,
  close_summary_iv TEXT,
  close_summary_tag TEXT,
  key_version SMALLINT NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, case_no)
);
CREATE INDEX IF NOT EXISTS cases_tenant_status_updated_idx
  ON app_runtime.cases (tenant_id, status, updated_at DESC);
CREATE INDEX IF NOT EXISTS cases_tenant_student_idx
  ON app_runtime.cases (tenant_id, student_id);

-- 2. Append-only Case Interventions & Timeline table (encrypted note triple + key_version)
CREATE TABLE IF NOT EXISTS app_runtime.case_interventions (
  tenant_id TEXT NOT NULL CHECK (btrim(tenant_id) <> ''),
  id TEXT NOT NULL,
  case_id TEXT NOT NULL,
  student_id TEXT NOT NULL,
  entry_type TEXT NOT NULL CHECK (entry_type IN ('created', 'status', 'intervention', 'referral', 'feedback')),
  intervention_type TEXT CHECK (intervention_type IS NULL OR intervention_type IN ('talk', 'counseling', 'family', 'other')),
  title TEXT NOT NULL,
  actor_id TEXT,
  actor_role TEXT,
  actor_name TEXT NOT NULL,
  note_ciphertext TEXT,
  note_iv TEXT,
  note_tag TEXT,
  key_version SMALLINT NOT NULL DEFAULT 1,
  seq BIGSERIAL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id)
);
CREATE INDEX IF NOT EXISTS case_interventions_case_seq_idx
  ON app_runtime.case_interventions (tenant_id, case_id, seq ASC);

-- 3. Case Referrals table (optimistic lock version + institution_id + 7-day expires_at + encrypted package/feedback triples + key_version)
CREATE TABLE IF NOT EXISTS app_runtime.case_referrals (
  tenant_id TEXT NOT NULL CHECK (btrim(tenant_id) <> ''),
  id TEXT NOT NULL,
  case_id TEXT NOT NULL,
  case_no TEXT NOT NULL,
  student_id TEXT NOT NULL,
  level TEXT NOT NULL CHECK (level IN ('L1', 'L2', 'L3')),
  institution_id TEXT NOT NULL,
  institution_name TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('sent', 'accepted', 'rejected', 'feedback_received', 'closed', 'revoked')),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  expires_at TIMESTAMPTZ NOT NULL,
  package_ciphertext TEXT NOT NULL,
  package_iv TEXT NOT NULL,
  package_tag TEXT NOT NULL,
  feedback_ciphertext TEXT,
  feedback_iv TEXT,
  feedback_tag TEXT,
  key_version SMALLINT NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id)
);
CREATE INDEX IF NOT EXISTS case_referrals_case_idx
  ON app_runtime.case_referrals (tenant_id, case_id, created_at DESC);
CREATE INDEX IF NOT EXISTS case_referrals_institution_idx
  ON app_runtime.case_referrals (tenant_id, institution_id, created_at DESC);

-- 4. Enforce ENABLE + FORCE RLS and single NULLIF policy (drop prior policies first to prevent permissive OR union)
DO $$
DECLARE
  tbl TEXT;
  pol RECORD;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['cases', 'case_interventions', 'case_referrals'] LOOP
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

-- 5. Least-privilege grants for yunling_app (append-only protection on case_interventions)
GRANT USAGE ON SCHEMA app_runtime TO yunling_app;
GRANT SELECT, INSERT, UPDATE ON app_runtime.cases, app_runtime.case_referrals TO yunling_app;
REVOKE DELETE, TRUNCATE ON app_runtime.cases, app_runtime.case_referrals FROM yunling_app;

GRANT SELECT, INSERT ON app_runtime.case_interventions TO yunling_app;
REVOKE UPDATE, DELETE, TRUNCATE ON app_runtime.case_interventions FROM yunling_app;

GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA app_runtime TO yunling_app;
