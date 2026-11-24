-- Stage 2 identity, consent, privacy and daily domain persistence.
CREATE SCHEMA IF NOT EXISTS app_runtime;
CREATE TABLE IF NOT EXISTS app_runtime.identity_accounts (
  tenant_id TEXT NOT NULL, account TEXT NOT NULL, activated_at TIMESTAMPTZ, updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, account)
);
CREATE TABLE IF NOT EXISTS app_runtime.account_credentials (
  tenant_id TEXT NOT NULL, account TEXT NOT NULL, password_hash TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, account)
);
CREATE TABLE IF NOT EXISTS app_runtime.activation_records (
  id BIGSERIAL PRIMARY KEY, tenant_id TEXT NOT NULL, account TEXT NOT NULL, method TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS app_runtime.guardian_links (
  tenant_id TEXT NOT NULL, guardian_account TEXT NOT NULL, student_id TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active', updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, guardian_account, student_id)
);
CREATE TABLE IF NOT EXISTS app_runtime.consent_records (
  id BIGSERIAL PRIMARY KEY, tenant_id TEXT NOT NULL, student_id TEXT NOT NULL, purpose TEXT NOT NULL, granted BOOLEAN NOT NULL, version TEXT NOT NULL, decided_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS app_runtime.privacy_access_logs (
  id BIGSERIAL PRIMARY KEY, tenant_id TEXT NOT NULL, student_id TEXT NOT NULL, viewer_role TEXT NOT NULL, data_domain TEXT NOT NULL, purpose TEXT, accessed_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS app_runtime.growth_passports (
  tenant_id TEXT NOT NULL, student_id TEXT NOT NULL, strengths JSONB NOT NULL DEFAULT '[]'::jsonb, messages JSONB NOT NULL DEFAULT '[]'::jsonb, updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, student_id)
);
CREATE TABLE IF NOT EXISTS app_runtime.passport_records (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, student_id TEXT NOT NULL, edu TEXT NOT NULL, title TEXT NOT NULL, reflection TEXT, source TEXT NOT NULL DEFAULT 'self', recorded_on DATE NOT NULL DEFAULT CURRENT_DATE
);

DO $$ DECLARE t TEXT; BEGIN
  FOREACH t IN ARRAY ARRAY['identity_accounts','account_credentials','activation_records','guardian_links','consent_records','privacy_access_logs','growth_passports','passport_records'] LOOP
    EXECUTE format('ALTER TABLE app_runtime.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE app_runtime.%I FORCE ROW LEVEL SECURITY', t);
    BEGIN
      EXECUTE format('CREATE POLICY %I ON app_runtime.%I USING (tenant_id = current_setting(''app.tenant_id'', true)) WITH CHECK (tenant_id = current_setting(''app.tenant_id'', true))', 'tenant_' || t || '_isolated', t);
    EXCEPTION WHEN duplicate_object THEN NULL; END;
  END LOOP;
END $$;
GRANT USAGE ON SCHEMA app_runtime TO yunling_app;
GRANT SELECT, INSERT, UPDATE ON app_runtime.identity_accounts, app_runtime.account_credentials, app_runtime.guardian_links, app_runtime.growth_passports TO yunling_app;
GRANT SELECT, INSERT ON app_runtime.activation_records, app_runtime.consent_records, app_runtime.privacy_access_logs, app_runtime.passport_records TO yunling_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA app_runtime TO yunling_app;
REVOKE UPDATE, DELETE, TRUNCATE ON app_runtime.activation_records, app_runtime.consent_records, app_runtime.privacy_access_logs, app_runtime.passport_records FROM yunling_app;
