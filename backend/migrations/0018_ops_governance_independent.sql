-- Stage 11 (118/118 Finale): Independent PostgreSQL Repository for Dual-Person Export Approval (#108-#110),
-- Break-Glass & Emergency Access Grants (#111-#113), System Health (#115), Help FAQs (#116) & User Feedback (#117)
CREATE SCHEMA IF NOT EXISTS app_runtime;

-- 1. Export Requests table (optimistic lock version, duty-separation constraint, AEAD encrypted reason triad, zero plaintext reason)
CREATE TABLE IF NOT EXISTS app_runtime.export_requests (
  tenant_id TEXT NOT NULL CHECK (btrim(tenant_id) <> ''),
  id TEXT NOT NULL CHECK (btrim(id) <> ''),
  scope TEXT NOT NULL CHECK (scope IN ('class_report', 'case_summary', 'region_report')),
  school_id TEXT,
  requester_id TEXT NOT NULL CHECK (btrim(requester_id) <> ''),
  requester_account TEXT NOT NULL CHECK (btrim(requester_account) <> ''),
  requester_name TEXT NOT NULL CHECK (btrim(requester_name) <> ''),
  requester_role TEXT NOT NULL CHECK (btrim(requester_role) <> ''),
  reason_ciphertext TEXT NOT NULL CHECK (btrim(reason_ciphertext) <> ''),
  reason_iv TEXT NOT NULL CHECK (btrim(reason_iv) <> ''),
  reason_tag TEXT NOT NULL CHECK (btrim(reason_tag) <> ''),
  key_version SMALLINT NOT NULL DEFAULT 1 CHECK (key_version >= 1),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'expired')),
  watermark TEXT NOT NULL CHECK (btrim(watermark) <> ''),
  approver_id TEXT,
  approver_name TEXT,
  approved_at TIMESTAMPTZ,
  expires_at TIMESTAMPTZ,
  downloads_left INTEGER CHECK (downloads_left IS NULL OR downloads_left >= 0),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  seq BIGSERIAL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  CONSTRAINT export_requests_no_self_approve_chk CHECK (approver_id IS NULL OR approver_id <> requester_id)
);
CREATE INDEX IF NOT EXISTS export_requests_tenant_created_idx
  ON app_runtime.export_requests (tenant_id, created_at DESC, seq DESC);
CREATE INDEX IF NOT EXISTS export_requests_tenant_requester_idx
  ON app_runtime.export_requests (tenant_id, requester_id, created_at DESC);

-- 2. Export Approval Logs table (strictly append-only; UPDATE/DELETE/TRUNCATE revoked from yunling_app)
CREATE TABLE IF NOT EXISTS app_runtime.export_approval_logs (
  tenant_id TEXT NOT NULL CHECK (btrim(tenant_id) <> ''),
  id TEXT NOT NULL CHECK (btrim(id) <> ''),
  export_id TEXT NOT NULL CHECK (btrim(export_id) <> ''),
  requester_id TEXT NOT NULL CHECK (btrim(requester_id) <> ''),
  approver_id TEXT NOT NULL CHECK (btrim(approver_id) <> ''),
  approver_role TEXT NOT NULL CHECK (btrim(approver_role) <> ''),
  approver_name TEXT NOT NULL CHECK (btrim(approver_name) <> ''),
  approve BOOLEAN NOT NULL,
  from_status TEXT NOT NULL CHECK (from_status IN ('pending', 'approved', 'rejected', 'expired')),
  to_status TEXT NOT NULL CHECK (to_status IN ('approved', 'rejected')),
  prev_version INTEGER NOT NULL CHECK (prev_version >= 1),
  new_version INTEGER NOT NULL CHECK (new_version >= 2),
  seq BIGSERIAL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  CONSTRAINT export_approval_logs_no_self_approve_chk CHECK (approver_id <> requester_id)
);
CREATE INDEX IF NOT EXISTS export_approval_logs_tenant_export_seq_idx
  ON app_runtime.export_approval_logs (tenant_id, export_id, seq DESC);

-- 3. Emergency Break-Glass Access Grants table (4-tuple lookup, optimistic lock version, AEAD encrypted reason triad, zero plaintext reason)
CREATE TABLE IF NOT EXISTS app_runtime.access_grants (
  tenant_id TEXT NOT NULL CHECK (btrim(tenant_id) <> ''),
  id TEXT NOT NULL CHECK (btrim(id) <> ''),
  case_id TEXT NOT NULL CHECK (btrim(case_id) <> ''),
  case_no TEXT NOT NULL CHECK (btrim(case_no) <> ''),
  student_id TEXT NOT NULL CHECK (btrim(student_id) <> ''),
  school_id TEXT,
  grantee_user_id TEXT NOT NULL CHECK (btrim(grantee_user_id) <> ''),
  grantee_account TEXT NOT NULL CHECK (btrim(grantee_account) <> ''),
  grantee_name TEXT NOT NULL CHECK (btrim(grantee_name) <> ''),
  grantee_role TEXT NOT NULL CHECK (btrim(grantee_role) <> ''),
  purpose TEXT NOT NULL DEFAULT 'PUR-02' CHECK (btrim(purpose) <> ''),
  reason_ciphertext TEXT NOT NULL CHECK (btrim(reason_ciphertext) <> ''),
  reason_iv TEXT NOT NULL CHECK (btrim(reason_iv) <> ''),
  reason_tag TEXT NOT NULL CHECK (btrim(reason_tag) <> ''),
  key_version SMALLINT NOT NULL DEFAULT 1 CHECK (key_version >= 1),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'approved', 'revoked', 'rejected', 'expired')),
  expires_at TIMESTAMPTZ NOT NULL,
  reviewed BOOLEAN NOT NULL DEFAULT false,
  reviewed_by TEXT,
  reviewed_by_id TEXT,
  reviewed_at TIMESTAMPTZ,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  seq BIGSERIAL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  CONSTRAINT access_grants_no_self_review_chk CHECK (reviewed_by_id IS NULL OR reviewed_by_id <> grantee_user_id)
);
CREATE INDEX IF NOT EXISTS access_grants_active_quadruple_idx
  ON app_runtime.access_grants (tenant_id, case_id, grantee_user_id, status, expires_at DESC);
CREATE INDEX IF NOT EXISTS access_grants_tenant_created_idx
  ON app_runtime.access_grants (tenant_id, created_at DESC, seq DESC);

-- 4. Access Grant Review Logs table (strictly append-only; UPDATE/DELETE/TRUNCATE revoked from yunling_app)
CREATE TABLE IF NOT EXISTS app_runtime.access_grant_review_logs (
  tenant_id TEXT NOT NULL CHECK (btrim(tenant_id) <> ''),
  id TEXT NOT NULL CHECK (btrim(id) <> ''),
  grant_id TEXT NOT NULL CHECK (btrim(grant_id) <> ''),
  case_id TEXT NOT NULL CHECK (btrim(case_id) <> ''),
  grantee_user_id TEXT NOT NULL CHECK (btrim(grantee_user_id) <> ''),
  reviewer_id TEXT NOT NULL CHECK (btrim(reviewer_id) <> ''),
  reviewer_role TEXT NOT NULL CHECK (btrim(reviewer_role) <> ''),
  reviewer_name TEXT NOT NULL CHECK (btrim(reviewer_name) <> ''),
  decision TEXT NOT NULL CHECK (decision IN ('approve', 'revoke', 'reject')),
  from_status TEXT NOT NULL CHECK (from_status IN ('active', 'approved', 'revoked', 'rejected', 'expired')),
  to_status TEXT NOT NULL CHECK (to_status IN ('approved', 'revoked', 'rejected')),
  note_ciphertext TEXT,
  note_iv TEXT,
  note_tag TEXT,
  key_version SMALLINT NOT NULL DEFAULT 1 CHECK (key_version >= 1),
  prev_version INTEGER NOT NULL CHECK (prev_version >= 1),
  new_version INTEGER NOT NULL CHECK (new_version >= 2),
  seq BIGSERIAL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  CONSTRAINT access_grant_review_logs_no_self_review_chk CHECK (reviewer_id <> grantee_user_id)
);
CREATE INDEX IF NOT EXISTS access_grant_review_logs_tenant_grant_seq_idx
  ON app_runtime.access_grant_review_logs (tenant_id, grant_id, seq DESC);

-- 5. Help Center FAQs table (role-segmented FAQs per tenant)
CREATE TABLE IF NOT EXISTS app_runtime.help_faqs (
  tenant_id TEXT NOT NULL CHECK (btrim(tenant_id) <> ''),
  id TEXT NOT NULL CHECK (btrim(id) <> ''),
  display_id TEXT NOT NULL CHECK (btrim(display_id) <> ''),
  audience TEXT NOT NULL CHECK (audience IN ('student', 'guardian', 'staff')),
  group_name TEXT NOT NULL CHECK (btrim(group_name) <> ''),
  question TEXT NOT NULL CHECK (btrim(question) <> ''),
  answer TEXT NOT NULL CHECK (btrim(answer) <> ''),
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id)
);
CREATE INDEX IF NOT EXISTS help_faqs_tenant_audience_sort_idx
  ON app_runtime.help_faqs (tenant_id, audience, sort_order ASC, id ASC);

-- 6. User Feedbacks table (strictly append-only; AEAD encrypted content triad, zero plaintext content column)
CREATE TABLE IF NOT EXISTS app_runtime.user_feedbacks (
  tenant_id TEXT NOT NULL CHECK (btrim(tenant_id) <> ''),
  id TEXT NOT NULL CHECK (btrim(id) <> ''),
  user_id TEXT NOT NULL CHECK (btrim(user_id) <> ''),
  user_role TEXT NOT NULL CHECK (btrim(user_role) <> ''),
  kind TEXT NOT NULL CHECK (kind IN ('bug', 'idea', 'content', 'other')),
  content_ciphertext TEXT NOT NULL CHECK (btrim(content_ciphertext) <> ''),
  content_iv TEXT NOT NULL CHECK (btrim(content_iv) <> ''),
  content_tag TEXT NOT NULL CHECK (btrim(content_tag) <> ''),
  key_version SMALLINT NOT NULL DEFAULT 1 CHECK (key_version >= 1),
  seq BIGSERIAL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id)
);
CREATE INDEX IF NOT EXISTS user_feedbacks_tenant_created_idx
  ON app_runtime.user_feedbacks (tenant_id, created_at DESC, seq DESC);

-- 7. Read-only count accessor for applied migrations (exposes only integer count to yunling_app without table access)
CREATE OR REPLACE FUNCTION app_runtime.get_applied_migration_count()
RETURNS INTEGER
LANGUAGE sql
SECURITY DEFINER
SET search_path = app_runtime, pg_temp
AS $$
  SELECT count(*)::int FROM app_runtime.schema_migrations;
$$;
REVOKE ALL ON FUNCTION app_runtime.get_applied_migration_count() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_runtime.get_applied_migration_count() TO yunling_app;

-- 8. Enforce ENABLE + FORCE RLS and single NULLIF policy on all 6 new tables (drop existing policies first)
DO $$
DECLARE
  tbl TEXT;
  pol RECORD;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'export_requests',
    'export_approval_logs',
    'access_grants',
    'access_grant_review_logs',
    'help_faqs',
    'user_feedbacks'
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

GRANT SELECT, INSERT, UPDATE ON
  app_runtime.export_requests,
  app_runtime.access_grants,
  app_runtime.help_faqs
TO yunling_app;
REVOKE DELETE, TRUNCATE ON
  app_runtime.export_requests,
  app_runtime.access_grants,
  app_runtime.help_faqs
FROM yunling_app;

GRANT SELECT, INSERT ON
  app_runtime.export_approval_logs,
  app_runtime.access_grant_review_logs,
  app_runtime.user_feedbacks
TO yunling_app;
REVOKE UPDATE, DELETE, TRUNCATE ON
  app_runtime.export_approval_logs,
  app_runtime.access_grant_review_logs,
  app_runtime.user_feedbacks
FROM yunling_app;

GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA app_runtime TO yunling_app;
