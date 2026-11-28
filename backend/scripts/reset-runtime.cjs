require('./load-env.cjs');
const { Pool } = require('pg');
const url = process.env.MIGRATE_DATABASE_URL || process.env.DATABASE_URL;
if (!url) throw new Error('缺少 MIGRATE_DATABASE_URL');
const pool = new Pool({ connectionString: url });
(async () => {
  try {
    await pool.query(`TRUNCATE TABLE
      app_runtime.events,
      app_runtime.refresh_tokens,
      app_runtime.check_ins,
      app_runtime.audit_events,
      app_runtime.identity_accounts,
      app_runtime.account_credentials,
      app_runtime.activation_records,
      app_runtime.guardian_links,
      app_runtime.consent_records,
      app_runtime.privacy_access_logs,
      app_runtime.growth_passports,
      app_runtime.passport_records,
      app_runtime.assessment_sessions,
      app_runtime.assessment_rule_events,
      app_runtime.safety_signals,
      app_runtime.safety_alerts,
      app_runtime.safety_deliveries,
      app_runtime.safety_supervisions,
      app_runtime.safety_observations
      RESTART IDENTITY`);
    await pool.query("SELECT set_config('app.tenant_id', 'tenant-demo', false)");
    await pool.query("UPDATE app_runtime.safety_rules SET enabled = CASE id WHEN 'rr1' THEN true WHEN 'rr2' THEN true WHEN 'rr3' THEN true WHEN 'rr4' THEN true WHEN 'rr5' THEN true WHEN 'rr6' THEN true WHEN 'rr7' THEN false ELSE enabled END WHERE tenant_id = 'tenant-demo'");
    console.log('运行期事件、刷新令牌与打卡记录已清空');
  } finally {
    await pool.end();
  }
})().catch((error) => { console.error(error.message); process.exit(1); });
