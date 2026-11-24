CREATE SCHEMA IF NOT EXISTS app_runtime;
CREATE TABLE IF NOT EXISTS app_runtime.assessment_instruments (
  id TEXT NOT NULL, tenant_id TEXT NOT NULL, code TEXT NOT NULL, name TEXT NOT NULL, kind TEXT NOT NULL,
  minutes INTEGER NOT NULL, item_count INTEGER NOT NULL, definition_ciphertext TEXT, definition_iv TEXT, definition_tag TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(), PRIMARY KEY (tenant_id,id)
);
CREATE TABLE IF NOT EXISTS app_runtime.assessment_sessions (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, student_id TEXT NOT NULL, instrument_id TEXT NOT NULL,
  submitted BOOLEAN NOT NULL DEFAULT false, answers_ciphertext TEXT, answers_iv TEXT, answers_tag TEXT,
  score_ciphertext TEXT, score_iv TEXT, score_tag TEXT, report_ciphertext TEXT, report_iv TEXT, report_tag TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(), FOREIGN KEY (tenant_id,instrument_id) REFERENCES app_runtime.assessment_instruments(tenant_id,id)
);
CREATE TABLE IF NOT EXISTS app_runtime.assessment_rule_events (
  id BIGSERIAL PRIMARY KEY, tenant_id TEXT NOT NULL, student_id TEXT NOT NULL, session_id TEXT NOT NULL,
  source TEXT NOT NULL, level TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
DO $$ DECLARE t TEXT; BEGIN
  FOREACH t IN ARRAY ARRAY['assessment_instruments','assessment_sessions','assessment_rule_events'] LOOP
    EXECUTE format('ALTER TABLE app_runtime.%I ENABLE ROW LEVEL SECURITY',t);
    EXECUTE format('ALTER TABLE app_runtime.%I FORCE ROW LEVEL SECURITY',t);
    BEGIN EXECUTE format('CREATE POLICY %I ON app_runtime.%I USING (tenant_id = current_setting(''app.tenant_id'',true)) WITH CHECK (tenant_id = current_setting(''app.tenant_id'',true))','tenant_'||t||'_isolated',t); EXCEPTION WHEN duplicate_object THEN NULL; END;
  END LOOP;
END $$;
GRANT USAGE ON SCHEMA app_runtime TO yunling_app;
GRANT SELECT, INSERT, UPDATE ON app_runtime.assessment_instruments, app_runtime.assessment_sessions TO yunling_app;
GRANT SELECT, INSERT ON app_runtime.assessment_rule_events TO yunling_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA app_runtime TO yunling_app;
REVOKE DELETE, TRUNCATE ON app_runtime.assessment_instruments, app_runtime.assessment_sessions, app_runtime.assessment_rule_events FROM yunling_app;
