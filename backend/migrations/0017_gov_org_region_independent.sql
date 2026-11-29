-- Stage 10: Independent PostgreSQL Repository for Collaborative Institutions (#51-#54),
-- Regional Dashboard & Document (#56, #114), Multi-Tenant Directory (#58),
-- Roster Preview/Commit (#104-#105) & Announcements (#106-#107)
CREATE SCHEMA IF NOT EXISTS app_runtime;

-- 1. Extend iam.tenant metadata columns while strictly preserving ENABLE + FORCE RLS and NULLIF self-isolation policy
ALTER TABLE iam.tenant
  ADD COLUMN IF NOT EXISTS student_count INTEGER NOT NULL DEFAULT 0 CHECK (student_count >= 0),
  ADD COLUMN IF NOT EXISTS opened_at DATE NOT NULL DEFAULT CURRENT_DATE,
  ADD COLUMN IF NOT EXISTS sort_order INTEGER NOT NULL DEFAULT 0;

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

-- Index on directory_students(tenant_id, sno_hmac) for O(log N) roster deduplication & cross-school conflict checks
CREATE INDEX IF NOT EXISTS directory_students_sno_hmac_idx
  ON app_runtime.directory_students (tenant_id, sno_hmac);

-- 2. Collaborative Institutions table (optimistic lock version, encrypted qualification/contact, HMAC phone, zero plaintext PII)
CREATE TABLE IF NOT EXISTS app_runtime.institutions (
  tenant_id TEXT NOT NULL CHECK (btrim(tenant_id) <> ''),
  id TEXT NOT NULL CHECK (btrim(id) <> ''),
  type TEXT NOT NULL CHECK (type IN ('hospital', 'counseling', 'social_work', 'charity', 'university')),
  name TEXT NOT NULL CHECK (btrim(name) <> ''),
  intro TEXT NOT NULL CHECK (btrim(intro) <> ''),
  services TEXT[] NOT NULL DEFAULT '{}'::text[],
  district TEXT NOT NULL CHECK (btrim(district) <> ''),
  status TEXT NOT NULL CHECK (status IN ('applied', 'approved', 'rejected', 'offline')),
  qualification_ciphertext TEXT,
  qualification_iv TEXT,
  qualification_tag TEXT,
  contact_phone_hmac TEXT,
  key_version SMALLINT NOT NULL DEFAULT 1 CHECK (key_version >= 1),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  reviewed_by TEXT,
  reviewed_at TIMESTAMPTZ,
  review_reason TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id)
);
CREATE INDEX IF NOT EXISTS institutions_tenant_status_sort_idx
  ON app_runtime.institutions (tenant_id, status, sort_order ASC, created_at ASC, id ASC);

-- 3. Institution Review Logs table (strictly append-only; UPDATE/DELETE/TRUNCATE revoked from yunling_app)
CREATE TABLE IF NOT EXISTS app_runtime.institution_review_logs (
  tenant_id TEXT NOT NULL CHECK (btrim(tenant_id) <> ''),
  id TEXT NOT NULL CHECK (btrim(id) <> ''),
  institution_id TEXT NOT NULL,
  reviewer_id TEXT NOT NULL,
  reviewer_role TEXT NOT NULL,
  reviewer_name TEXT NOT NULL,
  approve BOOLEAN NOT NULL,
  from_status TEXT NOT NULL CHECK (from_status IN ('applied', 'approved', 'rejected', 'offline')),
  to_status TEXT NOT NULL CHECK (to_status IN ('approved', 'rejected')),
  reason TEXT,
  prev_version INTEGER NOT NULL CHECK (prev_version >= 1),
  new_version INTEGER NOT NULL CHECK (new_version >= 2),
  seq BIGSERIAL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id)
);
CREATE INDEX IF NOT EXISTS institution_review_logs_tenant_inst_seq_idx
  ON app_runtime.institution_review_logs (tenant_id, institution_id, seq DESC);

-- 4. Roster Import Batches table (strictly append-only; zero plaintext sno/phone; UPDATE/DELETE/TRUNCATE revoked from yunling_app)
CREATE TABLE IF NOT EXISTS app_runtime.roster_import_batches (
  tenant_id TEXT NOT NULL CHECK (btrim(tenant_id) <> ''),
  id TEXT NOT NULL CHECK (btrim(id) <> ''),
  school_id TEXT NOT NULL,
  operator_id TEXT NOT NULL,
  operator_role TEXT NOT NULL,
  operator_name TEXT NOT NULL,
  total_rows INTEGER NOT NULL CHECK (total_rows >= 0),
  valid_rows INTEGER NOT NULL CHECK (valid_rows >= 0),
  imported_count INTEGER NOT NULL CHECK (imported_count >= 0),
  error_count INTEGER NOT NULL CHECK (error_count >= 0),
  errors_summary JSONB NOT NULL DEFAULT '[]'::jsonb,
  seq BIGSERIAL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id)
);
CREATE INDEX IF NOT EXISTS roster_import_batches_tenant_school_seq_idx
  ON app_runtime.roster_import_batches (tenant_id, school_id, seq DESC);

-- 5. Announcements table (enforces region vs school scope invariant at DB constraint level)
CREATE TABLE IF NOT EXISTS app_runtime.announcements (
  tenant_id TEXT NOT NULL CHECK (btrim(tenant_id) <> ''),
  id TEXT NOT NULL CHECK (btrim(id) <> ''),
  scope TEXT NOT NULL CHECK (scope IN ('region', 'school')),
  school_id TEXT,
  audience TEXT NOT NULL CHECK (audience IN ('all', 'students', 'guardians', 'teachers')),
  title TEXT NOT NULL CHECK (btrim(title) <> ''),
  body TEXT NOT NULL CHECK (btrim(body) <> ''),
  author_id TEXT,
  author_name TEXT NOT NULL CHECK (btrim(author_name) <> ''),
  published_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  seq BIGSERIAL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  CONSTRAINT announcements_scope_school_chk CHECK (
    (scope = 'region' AND school_id IS NULL)
    OR (scope = 'school' AND school_id IS NOT NULL AND btrim(school_id) <> '')
  )
);
CREATE INDEX IF NOT EXISTS announcements_tenant_scope_pub_idx
  ON app_runtime.announcements (tenant_id, scope, school_id, published_at DESC, seq DESC);

-- 6. Enforce ENABLE + FORCE RLS and single NULLIF policy on all 4 new tables (drop existing policies first)
DO $$
DECLARE
  tbl TEXT;
  pol RECORD;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'institutions',
    'institution_review_logs',
    'roster_import_batches',
    'announcements'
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

-- 7. Least-privilege grants for yunling_app
GRANT USAGE ON SCHEMA app_runtime TO yunling_app;

GRANT SELECT, INSERT, UPDATE ON
  app_runtime.institutions,
  app_runtime.announcements
TO yunling_app;
REVOKE DELETE, TRUNCATE ON
  app_runtime.institutions,
  app_runtime.announcements
FROM yunling_app;

GRANT SELECT, INSERT ON
  app_runtime.institution_review_logs,
  app_runtime.roster_import_batches
TO yunling_app;
REVOKE UPDATE, DELETE, TRUNCATE ON
  app_runtime.institution_review_logs,
  app_runtime.roster_import_batches
FROM yunling_app;

GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA app_runtime TO yunling_app;

-- 8. Seed baseline multi-tenant metadata into tenant_registry & iam.tenant (under per-tenant local GUC for FORCE RLS)
SELECT set_config('app.tenant_id', 'tenant-demo', true);
INSERT INTO app_runtime.tenant_registry (tenant_code) VALUES ('tenant-demo') ON CONFLICT (tenant_code) DO NOTHING;
INSERT INTO iam.tenant (id, type, name, status, student_count, opened_at, sort_order, config)
VALUES ('tenant-demo', 'education', '演示市教育体育局', 'active', 3460, DATE '2026-11-01', 0, '{"is_workspace_root": true}'::jsonb)
ON CONFLICT (id) DO UPDATE SET
  student_count = EXCLUDED.student_count,
  opened_at = EXCLUDED.opened_at,
  sort_order = EXCLUDED.sort_order,
  config = iam.tenant.config || '{"is_workspace_root": true}'::jsonb;

SELECT set_config('app.tenant_id', 'tn1', true);
INSERT INTO app_runtime.tenant_registry (tenant_code) VALUES ('tn1') ON CONFLICT (tenant_code) DO NOTHING;
INSERT INTO iam.tenant (id, type, name, status, student_count, opened_at, sort_order)
VALUES ('tn1', 'education', '演示市教育体育局', 'active', 3460, DATE '2026-11-01', 1)
ON CONFLICT (id) DO UPDATE SET
  type = EXCLUDED.type, name = EXCLUDED.name, status = EXCLUDED.status,
  student_count = EXCLUDED.student_count, opened_at = EXCLUDED.opened_at, sort_order = EXCLUDED.sort_order;

SELECT set_config('app.tenant_id', 'tn2', true);
INSERT INTO app_runtime.tenant_registry (tenant_code) VALUES ('tn2') ON CONFLICT (tenant_code) DO NOTHING;
INSERT INTO iam.tenant (id, type, name, status, student_count, opened_at, sort_order)
VALUES ('tn2', 'school', '云岭演示中学', 'active', 1180, DATE '2026-11-02', 2)
ON CONFLICT (id) DO UPDATE SET
  type = EXCLUDED.type, name = EXCLUDED.name, status = EXCLUDED.status,
  student_count = EXCLUDED.student_count, opened_at = EXCLUDED.opened_at, sort_order = EXCLUDED.sort_order;

SELECT set_config('app.tenant_id', 'tn3', true);
INSERT INTO app_runtime.tenant_registry (tenant_code) VALUES ('tn3') ON CONFLICT (tenant_code) DO NOTHING;
INSERT INTO iam.tenant (id, type, name, status, student_count, opened_at, sort_order)
VALUES ('tn3', 'school', '演示第二中学', 'active', 1024, DATE '2026-11-02', 3)
ON CONFLICT (id) DO UPDATE SET
  type = EXCLUDED.type, name = EXCLUDED.name, status = EXCLUDED.status,
  student_count = EXCLUDED.student_count, opened_at = EXCLUDED.opened_at, sort_order = EXCLUDED.sort_order;

SELECT set_config('app.tenant_id', 'tn4', true);
INSERT INTO app_runtime.tenant_registry (tenant_code) VALUES ('tn4') ON CONFLICT (tenant_code) DO NOTHING;
INSERT INTO iam.tenant (id, type, name, status, student_count, opened_at, sort_order)
VALUES ('tn4', 'committee', '共青团演示市委', 'active', 0, DATE '2026-11-05', 4)
ON CONFLICT (id) DO UPDATE SET
  type = EXCLUDED.type, name = EXCLUDED.name, status = EXCLUDED.status,
  student_count = EXCLUDED.student_count, opened_at = EXCLUDED.opened_at, sort_order = EXCLUDED.sort_order;

SELECT set_config('app.tenant_id', 'tn5', true);
INSERT INTO app_runtime.tenant_registry (tenant_code) VALUES ('tn5') ON CONFLICT (tenant_code) DO NOTHING;
INSERT INTO iam.tenant (id, type, name, status, student_count, opened_at, sort_order)
VALUES ('tn5', 'school', '演示乡镇中学', 'pending', 8, DATE '2026-11-10', 5)
ON CONFLICT (id) DO UPDATE SET
  type = EXCLUDED.type, name = EXCLUDED.name, status = EXCLUDED.status,
  student_count = EXCLUDED.student_count, opened_at = EXCLUDED.opened_at, sort_order = EXCLUDED.sort_order;

SELECT set_config('app.tenant_id', 'tenant-demo', true);
