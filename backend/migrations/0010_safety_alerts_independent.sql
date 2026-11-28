CREATE SCHEMA IF NOT EXISTS app_runtime;
CREATE TABLE IF NOT EXISTS app_runtime.safety_signals (
  tenant_id TEXT NOT NULL, id TEXT NOT NULL, student_id TEXT NOT NULL, source TEXT NOT NULL, message TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(), PRIMARY KEY (tenant_id,id)
);
CREATE TABLE IF NOT EXISTS app_runtime.safety_alerts (
  tenant_id TEXT NOT NULL, id TEXT NOT NULL, signal_id TEXT NOT NULL, student_id TEXT NOT NULL,
  level TEXT NOT NULL CHECK (level IN ('L0','L1','L2','L3')), status TEXT NOT NULL,
  source TEXT NOT NULL, reason TEXT NOT NULL, due_at TIMESTAMPTZ NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), contact_target TEXT,
  acked_by TEXT, acked_at TIMESTAMPTZ, dismissed_reason TEXT, upgraded_at TIMESTAMPTZ,
  PRIMARY KEY (tenant_id,id)
);
ALTER TABLE app_runtime.safety_alerts ADD COLUMN IF NOT EXISTS contact_target TEXT;
CREATE TABLE IF NOT EXISTS app_runtime.safety_deliveries (
  tenant_id TEXT NOT NULL, id TEXT NOT NULL, alert_id TEXT NOT NULL, role TEXT NOT NULL, channel TEXT NOT NULL,
  status TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), PRIMARY KEY (tenant_id,id)
);
CREATE TABLE IF NOT EXISTS app_runtime.safety_supervisions (
  tenant_id TEXT NOT NULL, id TEXT NOT NULL, alert_id TEXT NOT NULL, reason TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(), PRIMARY KEY (tenant_id,id)
);
CREATE TABLE IF NOT EXISTS app_runtime.safety_observations (
  tenant_id TEXT NOT NULL, id TEXT NOT NULL, student_id TEXT NOT NULL, scene TEXT NOT NULL, dimensions JSONB NOT NULL,
  note_ciphertext TEXT NOT NULL, note_iv TEXT NOT NULL, note_tag TEXT NOT NULL, next_step TEXT NOT NULL,
  teacher_name TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), PRIMARY KEY (tenant_id,id)
);
CREATE TABLE IF NOT EXISTS app_runtime.safety_rules (
  tenant_id TEXT NOT NULL, id TEXT NOT NULL, name TEXT NOT NULL, description TEXT NOT NULL, source TEXT NOT NULL,
  level TEXT NOT NULL CHECK (level IN ('L0','L1','L2','L3')), enabled BOOLEAN NOT NULL DEFAULT true,
  hits_30d INTEGER NOT NULL DEFAULT 0, dismissed_30d INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (tenant_id,id)
);
SELECT set_config('app.tenant_id', 'tenant-demo', false);
INSERT INTO app_runtime.safety_rules (tenant_id,id,name,description,source,level,enabled)
VALUES
  ('tenant-demo','rr1','学生主动求助','学生主动发起求助，及时联系并完成确认','one_click_help','L3',true),
  ('tenant-demo','rr2','助手安全表达','助手识别到需要人工关注的安全表达','ai_guardrail','L3',true),
  ('tenant-demo','rr3','连续多次心情偏低','连续多次心情偏低，需要老师持续了解','check_in_rule','L1',true),
  ('tenant-demo','rr4','测评结果偏低','状态问卷结果偏低，需要老师及时关注','assessment_rule','L1',true),
  ('tenant-demo','rr5','班主任请求心理老师接手','班主任请求心理老师接手支持','teacher_observation','L1',true),
  ('tenant-demo','rr6','教师主动上报','教师主动上报学生近期状态变化','teacher_observation','L1',true),
  ('tenant-demo','rr7','长时间没有记录','长时间没有记录，用于提示老师主动关心','check_in_rule','L0',false)
ON CONFLICT (tenant_id,id) DO UPDATE SET description = EXCLUDED.description;
DO $$ DECLARE t TEXT; BEGIN
  FOREACH t IN ARRAY ARRAY['safety_signals','safety_alerts','safety_deliveries','safety_supervisions','safety_observations','safety_rules'] LOOP
    EXECUTE format('ALTER TABLE app_runtime.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE app_runtime.%I FORCE ROW LEVEL SECURITY', t);
    BEGIN
      EXECUTE format('CREATE POLICY %I ON app_runtime.%I USING (tenant_id = current_setting(''app.tenant_id'', true)) WITH CHECK (tenant_id = current_setting(''app.tenant_id'', true))', 'tenant_' || t || '_isolated', t);
    EXCEPTION WHEN duplicate_object THEN NULL; END;
  END LOOP;
END $$;
GRANT USAGE ON SCHEMA app_runtime TO yunling_app;
GRANT SELECT, INSERT, UPDATE ON app_runtime.safety_signals, app_runtime.safety_alerts, app_runtime.safety_deliveries, app_runtime.safety_observations, app_runtime.safety_rules TO yunling_app;
GRANT SELECT, INSERT ON app_runtime.safety_supervisions TO yunling_app;
REVOKE DELETE, TRUNCATE ON app_runtime.safety_signals, app_runtime.safety_alerts, app_runtime.safety_deliveries, app_runtime.safety_supervisions, app_runtime.safety_observations, app_runtime.safety_rules FROM yunling_app;
