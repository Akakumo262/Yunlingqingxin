require('./load-env.cjs');
const assert = require('node:assert/strict');
const { Pool } = require('pg');
const { buildPgPoolConfig } = require('./pg-ssl.cjs');

const appUrl = process.env.DATABASE_URL;
const ownerUrl = process.env.MIGRATE_DATABASE_URL || process.env.DATABASE_MIGRATION_URL || process.env.DATABASE_URL;
const expectedAppRole = process.env.YUNLING_APP_ROLE || 'yunling_app';
if (!appUrl) {
  console.error('缺少 DATABASE_URL（必须使用非属主账号 yunling_app 进行真库安全核验）');
  process.exit(1);
}

const appPool = new Pool(buildPgPoolConfig(appUrl));
const ownerPool = new Pool(buildPgPoolConfig(ownerUrl));

async function expectPgDenied(fn, label) {
  let failed = false;
  try {
    await fn();
  } catch (err) {
    if (err && (err.code === '42501' || /permission denied|row-level security/i.test(err.message))) {
      failed = true;
    } else {
      throw new Error(`${label} 抛出了非权限类异常：${err.code || ''} ${err.message}`);
    }
  }
  if (!failed) throw new Error(`${label} 未被拒绝，存在越权风险`);
}

(async () => {
  try {
    // 1. 显式校验 DATABASE_URL 运行身份为非特权 yunling_app
    const roleRes = await appPool.query(`
      SELECT current_user, rolsuper, rolbypassrls
      FROM pg_roles
      WHERE rolname = current_user
    `);
    const role = roleRes.rows[0];
    assert.ok(role, '无法读取当前数据库角色');
    assert.equal(role.current_user, expectedAppRole, `DATABASE_URL 必须以 ${expectedAppRole} 连接，实际为 ${role.current_user}`);
    assert.equal(role.rolsuper, false, 'yunling_app 严禁拥有 SUPERUSER 权限');
    assert.equal(role.rolbypassrls, false, 'yunling_app 严禁拥有 BYPASSRLS 权限');

    const schemaCreateRes = await ownerPool.query(
      `SELECT nspname
       FROM pg_namespace
       WHERE nspname IN ('public', 'iam', 'org', 'asm', 'rsk', 'col', 'cnt', 'com', 'ai', 'aud', 'app_runtime')
         AND has_schema_privilege($1, oid, 'CREATE')`,
      [expectedAppRole],
    );
    assert.equal(
      schemaCreateRes.rowCount,
      0,
      `${expectedAppRole} 严禁拥有业务或 public Schema 的 CREATE 权限（防 SECURITY DEFINER 路径劫持）：${JSON.stringify(schemaCreateRes.rows)}`,
    );

    const migCountRes = await appPool.query(`SELECT app_runtime.get_applied_migration_count() AS cnt`);
    assert.ok(
      Number(migCountRes.rows[0]?.cnt) >= 18,
      `SECURITY DEFINER 函数 get_applied_migration_count() 返回异常：${migCountRes.rows[0]?.cnt}`,
    );

    const strayPublicTenantTables = await ownerPool.query(`
      SELECT c.relname AS table_name
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'tenant_id' AND a.attnum > 0 AND NOT a.attisdropped
      WHERE n.nspname = 'public'
        AND c.relkind IN ('r', 'p')
        AND NOT EXISTS (
          SELECT 1 FROM pg_depend d WHERE d.objid = c.oid AND d.deptype = 'e'
        )
    `);
    assert.equal(strayPublicTenantTables.rowCount, 0, `public schema 严禁存放业务租户表：${JSON.stringify(strayPublicTenantTables.rows)}`);

    // 2. 遍历全库 10 个业务 Schema（及当前属主名下历史兼容 Schema，排除腾讯云内部非属主扩展 Schema）所有带 tenant_id 的基表/分区表 + iam.tenant + aud.audit_event_default，断言 ENABLE + FORCE RLS 与 NULLIF 策略
    const tablesRes = await ownerPool.query(`
      SELECT n.nspname AS schema_name,
             c.relname AS table_name,
             c.relkind,
             c.relispartition,
             c.relrowsecurity,
             c.relforcerowsecurity,
             EXISTS (
               SELECT 1 FROM pg_attribute a
               WHERE a.attrelid = c.oid AND a.attname = 'tenant_id' AND a.attnum > 0 AND NOT a.attisdropped
             ) AS has_tenant_col
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE (
              n.nspname IN ('iam', 'org', 'asm', 'rsk', 'col', 'cnt', 'com', 'ai', 'aud', 'app_runtime')
              OR (n.nspname NOT IN ('pg_catalog', 'information_schema', 'public') AND n.nspname NOT LIKE 'pg_%' AND c.relowner = (SELECT oid FROM pg_roles WHERE rolname = current_user))
            )
        AND c.relkind IN ('r', 'p')
        AND (
          EXISTS (
            SELECT 1 FROM pg_attribute a
            WHERE a.attrelid = c.oid AND a.attname = 'tenant_id' AND a.attnum > 0 AND NOT a.attisdropped
          )
          OR (n.nspname = 'iam' AND c.relname = 'tenant')
          OR (n.nspname = 'aud' AND c.relname = 'audit_event_default')
        )
      ORDER BY 1, 2
    `);

    const mustInclude = new Set([
      'iam.tenant',
      'aud.audit_event',
      'aud.audit_event_default',
      'app_runtime.check_ins',
      'app_runtime.audit_events',
      'app_runtime.refresh_tokens',
      'app_runtime.passport_records',
      'app_runtime.assessment_sessions',
      'app_runtime.safety_signals',
      'app_runtime.safety_alerts',
      'app_runtime.safety_supervisions',
      'app_runtime.cases',
      'app_runtime.case_interventions',
      'app_runtime.case_referrals',
      'app_runtime.contents',
      'app_runtime.content_review_logs',
      'app_runtime.career_cards',
      'app_runtime.content_collections',
      'app_runtime.content_favorites',
      'app_runtime.content_completions',
      'app_runtime.content_feedbacks',
      'app_runtime.ai_sessions',
      'app_runtime.ai_messages',
      'app_runtime.circles',
      'app_runtime.circle_posts',
      'app_runtime.circle_post_likes',
      'app_runtime.circle_post_reports',
      'app_runtime.circle_moderation_logs',
      'app_runtime.growth_plans',
      'app_runtime.plan_enrollments',
      'app_runtime.plan_step_completions',
      'app_runtime.micro_action_completions',
      'app_runtime.activities',
      'app_runtime.activity_signups',
      'app_runtime.activity_witness_logs',
      'app_runtime.appointment_slots',
      'app_runtime.appointments',
      'app_runtime.home_school_notes',
      'app_runtime.home_school_note_replies',
      'app_runtime.class_pushes',
      'app_runtime.institutions',
      'app_runtime.institution_review_logs',
      'app_runtime.roster_import_batches',
      'app_runtime.announcements',
      'app_runtime.export_requests',
      'app_runtime.export_approval_logs',
      'app_runtime.access_grants',
      'app_runtime.access_grant_review_logs',
      'app_runtime.help_faqs',
      'app_runtime.user_feedbacks',
      'app_runtime.directory_orgs',
      'app_runtime.directory_users',
      'app_runtime.directory_students',
      'app_runtime.notifications',
    ]);
    const seen = new Set(tablesRes.rows.map((r) => `${r.schema_name}.${r.table_name}`));
    for (const required of mustInclude) {
      assert.ok(seen.has(required), `缺少关键安全表：${required}`);
    }

    for (const t of tablesRes.rows) {
      const fq = `${t.schema_name}.${t.table_name}`;
      assert.equal(t.relrowsecurity, true, `${fq} 未开启 ENABLE ROW LEVEL SECURITY`);
      assert.equal(t.relforcerowsecurity, true, `${fq} 未开启 FORCE ROW LEVEL SECURITY`);

      const polRes = await ownerPool.query(
        `SELECT policyname, qual, with_check FROM pg_policies WHERE schemaname = $1 AND tablename = $2`,
        [t.schema_name, t.table_name],
      );
      assert.ok(polRes.rowCount >= 1, `${fq} 缺少 RLS Policy`);
      for (const p of polRes.rows) {
        assert.match(String(p.qual || ''), /nullif/i, `${fq}.${p.policyname} USING 未使用 NULLIF 防空串回退`);
        assert.match(String(p.with_check || ''), /nullif/i, `${fq}.${p.policyname} WITH CHECK 未使用 NULLIF 防空串回退`);
      }
    }

    // 3. 校验复合主键与敏感字段密文三元组（零明文列）
    for (const tbl of [
      'passport_records',
      'check_ins',
      'audit_events',
      'assessment_sessions',
      'cases',
      'case_interventions',
      'case_referrals',
      'contents',
      'content_review_logs',
      'career_cards',
      'content_collections',
      'ai_sessions',
      'ai_messages',
      'circles',
      'circle_posts',
      'circle_post_reports',
      'circle_moderation_logs',
      'growth_plans',
      'activities',
      'activity_signups',
      'activity_witness_logs',
      'appointment_slots',
      'appointments',
      'home_school_notes',
      'home_school_note_replies',
      'class_pushes',
      'institutions',
      'institution_review_logs',
      'roster_import_batches',
      'announcements',
      'export_requests',
      'export_approval_logs',
      'access_grants',
      'access_grant_review_logs',
      'help_faqs',
      'user_feedbacks',
    ]) {
      const pkRes = await ownerPool.query(`
        SELECT array_agg(a.attname::text ORDER BY u.ord) AS cols
        FROM pg_constraint con
        CROSS JOIN LATERAL unnest(con.conkey) WITH ORDINALITY AS u(attnum, ord)
        JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = u.attnum
        WHERE con.conrelid = format('app_runtime.%I', $1::text)::regclass AND con.contype = 'p'
      `, [tbl]);
      assert.deepEqual(pkRes.rows[0]?.cols, ['tenant_id', 'id'], `app_runtime.${tbl} 主键必须为 (tenant_id, id)`);
    }
    for (const tbl of ['content_favorites', 'content_completions', 'content_feedbacks']) {
      const pkRes = await ownerPool.query(`
        SELECT array_agg(a.attname::text ORDER BY u.ord) AS cols
        FROM pg_constraint con
        CROSS JOIN LATERAL unnest(con.conkey) WITH ORDINALITY AS u(attnum, ord)
        JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = u.attnum
        WHERE con.conrelid = format('app_runtime.%I', $1::text)::regclass AND con.contype = 'p'
      `, [tbl]);
      assert.deepEqual(pkRes.rows[0]?.cols, ['tenant_id', 'user_id', 'content_id'], `app_runtime.${tbl} 主键必须为 (tenant_id, user_id, content_id)`);
    }
    {
      const pkRes = await ownerPool.query(`
        SELECT array_agg(a.attname::text ORDER BY u.ord) AS cols
        FROM pg_constraint con
        CROSS JOIN LATERAL unnest(con.conkey) WITH ORDINALITY AS u(attnum, ord)
        JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = u.attnum
        WHERE con.conrelid = 'app_runtime.circle_post_likes'::regclass AND con.contype = 'p'
      `);
      assert.deepEqual(pkRes.rows[0]?.cols, ['tenant_id', 'post_id', 'user_id'], 'app_runtime.circle_post_likes 主键必须为 (tenant_id, post_id, user_id)');
    }
    for (const [tbl, expectedCols] of [
      ['plan_enrollments', ['tenant_id', 'user_id', 'plan_id']],
      ['plan_step_completions', ['tenant_id', 'user_id', 'plan_id', 'step_day']],
      ['micro_action_completions', ['tenant_id', 'user_id', 'action_date']],
    ]) {
      const pkRes = await ownerPool.query(`
        SELECT array_agg(a.attname::text ORDER BY u.ord) AS cols
        FROM pg_constraint con
        CROSS JOIN LATERAL unnest(con.conkey) WITH ORDINALITY AS u(attnum, ord)
        JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = u.attnum
        WHERE con.conrelid = format('app_runtime.%I', $1::text)::regclass AND con.contype = 'p'
      `, [tbl]);
      assert.deepEqual(pkRes.rows[0]?.cols, expectedCols, `app_runtime.${tbl} 主键必须为 (${expectedCols.join(', ')})`);
    }

    const forbiddenPlainCols = await ownerPool.query(`
      SELECT table_name, column_name
      FROM information_schema.columns
      WHERE table_schema = 'app_runtime'
        AND (
          (table_name = 'check_ins' AND column_name = 'note')
          OR (table_name = 'safety_signals' AND column_name = 'message')
          OR (table_name = 'safety_alerts' AND column_name IN ('reason', 'dismissed_reason'))
          OR (table_name = 'passport_records' AND column_name = 'reflection')
          OR (table_name = 'cases' AND column_name IN ('summary', 'plan', 'close_summary'))
          OR (table_name = 'case_interventions' AND column_name = 'note')
          OR (table_name = 'case_referrals' AND column_name IN ('package', 'reason', 'assessment_summary', 'feedback', 'advice'))
          OR (table_name = 'ai_messages' AND column_name IN ('content', 'message', 'text', 'prompt', 'answer'))
          OR (table_name = 'activity_signups' AND column_name IN ('reflection', 'text', 'note', 'content'))
          OR (table_name = 'appointments' AND column_name IN ('note', 'text', 'content', 'remark', 'message'))
          OR (table_name = 'home_school_notes' AND column_name IN ('content', 'text', 'body', 'reply', 'message', 'note'))
          OR (table_name = 'home_school_note_replies' AND column_name IN ('body', 'text', 'content', 'reply', 'message', 'note'))
          OR (table_name = 'institutions' AND column_name IN ('license_no', 'contact_name', 'contact_phone', 'phone'))
          OR (table_name = 'roster_import_batches' AND column_name IN ('sno', 'phone', 'guardian_phone', 'raw_rows'))
          OR (table_name = 'export_requests' AND column_name IN ('reason', 'text', 'content', 'note'))
          OR (table_name = 'access_grants' AND column_name IN ('reason', 'text', 'content', 'note'))
          OR (table_name = 'access_grant_review_logs' AND column_name IN ('note', 'reason', 'text', 'content'))
          OR (table_name = 'user_feedbacks' AND column_name IN ('content', 'text', 'body', 'message', 'note'))
        )
    `);
    assert.equal(forbiddenPlainCols.rowCount, 0, `发现未清除的敏感明文列：${JSON.stringify(forbiddenPlainCols.rows)}`);

    // 4. 实测无 GUC 裸查 = 0 行，跨租户 SELECT / UPDATE / DELETE = 0 行，复合主键跨租户同 ID 不冲突
    const bareClient = await appPool.connect();
    try {
      assert.equal((await bareClient.query(`SELECT * FROM app_runtime.safety_rules`)).rowCount, 0, '无 GUC 裸查 safety_rules 必须返回 0 行');
      assert.equal((await bareClient.query(`SELECT * FROM app_runtime.directory_users`)).rowCount, 0, '无 GUC 裸查 directory_users 必须返回 0 行');
      assert.equal((await bareClient.query(`SELECT * FROM app_runtime.cases`)).rowCount, 0, '无 GUC 裸查 cases 必须返回 0 行');
      assert.equal((await bareClient.query(`SELECT * FROM app_runtime.case_referrals`)).rowCount, 0, '无 GUC 裸查 case_referrals 必须返回 0 行');
      assert.equal((await bareClient.query(`SELECT * FROM app_runtime.contents`)).rowCount, 0, '无 GUC 裸查 contents 必须返回 0 行');
      assert.equal((await bareClient.query(`SELECT * FROM app_runtime.career_cards`)).rowCount, 0, '无 GUC 裸查 career_cards 必须返回 0 行');
      assert.equal((await bareClient.query(`SELECT * FROM app_runtime.content_collections`)).rowCount, 0, '无 GUC 裸查 content_collections 必须返回 0 行');
      assert.equal((await bareClient.query(`SELECT * FROM app_runtime.ai_sessions`)).rowCount, 0, '无 GUC 裸查 ai_sessions 必须返回 0 行');
      assert.equal((await bareClient.query(`SELECT * FROM app_runtime.ai_messages`)).rowCount, 0, '无 GUC 裸查 ai_messages 必须返回 0 行');
      assert.equal((await bareClient.query(`SELECT * FROM app_runtime.circles`)).rowCount, 0, '无 GUC 裸查 circles 必须返回 0 行');
      assert.equal((await bareClient.query(`SELECT * FROM app_runtime.circle_posts`)).rowCount, 0, '无 GUC 裸查 circle_posts 必须返回 0 行');
      assert.equal((await bareClient.query(`SELECT * FROM app_runtime.circle_moderation_logs`)).rowCount, 0, '无 GUC 裸查 circle_moderation_logs 必须返回 0 行');
      assert.equal((await bareClient.query(`SELECT * FROM app_runtime.growth_plans`)).rowCount, 0, '无 GUC 裸查 growth_plans 必须返回 0 行');
      assert.equal((await bareClient.query(`SELECT * FROM app_runtime.activities`)).rowCount, 0, '无 GUC 裸查 activities 必须返回 0 行');
      assert.equal((await bareClient.query(`SELECT * FROM app_runtime.activity_signups`)).rowCount, 0, '无 GUC 裸查 activity_signups 必须返回 0 行');
      assert.equal((await bareClient.query(`SELECT * FROM app_runtime.activity_witness_logs`)).rowCount, 0, '无 GUC 裸查 activity_witness_logs 必须返回 0 行');
      assert.equal((await bareClient.query(`SELECT * FROM app_runtime.appointment_slots`)).rowCount, 0, '无 GUC 裸查 appointment_slots 必须返回 0 行');
      assert.equal((await bareClient.query(`SELECT * FROM app_runtime.appointments`)).rowCount, 0, '无 GUC 裸查 appointments 必须返回 0 行');
      assert.equal((await bareClient.query(`SELECT * FROM app_runtime.home_school_notes`)).rowCount, 0, '无 GUC 裸查 home_school_notes 必须返回 0 行');
      assert.equal((await bareClient.query(`SELECT * FROM app_runtime.home_school_note_replies`)).rowCount, 0, '无 GUC 裸查 home_school_note_replies 必须返回 0 行');
      assert.equal((await bareClient.query(`SELECT * FROM app_runtime.class_pushes`)).rowCount, 0, '无 GUC 裸查 class_pushes 必须返回 0 行');
      assert.equal((await bareClient.query(`SELECT * FROM app_runtime.institutions`)).rowCount, 0, '无 GUC 裸查 institutions 必须返回 0 行');
      assert.equal((await bareClient.query(`SELECT * FROM app_runtime.institution_review_logs`)).rowCount, 0, '无 GUC 裸查 institution_review_logs 必须返回 0 行');
      assert.equal((await bareClient.query(`SELECT * FROM app_runtime.roster_import_batches`)).rowCount, 0, '无 GUC 裸查 roster_import_batches 必须返回 0 行');
      assert.equal((await bareClient.query(`SELECT * FROM app_runtime.announcements`)).rowCount, 0, '无 GUC 裸查 announcements 必须返回 0 行');
      assert.equal((await bareClient.query(`SELECT * FROM app_runtime.export_requests`)).rowCount, 0, '无 GUC 裸查 export_requests 必须返回 0 行');
      assert.equal((await bareClient.query(`SELECT * FROM app_runtime.export_approval_logs`)).rowCount, 0, '无 GUC 裸查 export_approval_logs 必须返回 0 行');
      assert.equal((await bareClient.query(`SELECT * FROM app_runtime.access_grants`)).rowCount, 0, '无 GUC 裸查 access_grants 必须返回 0 行');
      assert.equal((await bareClient.query(`SELECT * FROM app_runtime.access_grant_review_logs`)).rowCount, 0, '无 GUC 裸查 access_grant_review_logs 必须返回 0 行');
      assert.equal((await bareClient.query(`SELECT * FROM app_runtime.help_faqs`)).rowCount, 0, '无 GUC 裸查 help_faqs 必须返回 0 行');
      assert.equal((await bareClient.query(`SELECT * FROM app_runtime.user_feedbacks`)).rowCount, 0, '无 GUC 裸查 user_feedbacks 必须返回 0 行');
      assert.equal((await bareClient.query(`SELECT * FROM iam.tenant`)).rowCount, 0, '无 GUC 裸查 iam.tenant 必须返回 0 行');
    } finally {
      bareClient.release();
    }

    const rlsClient = await appPool.connect();
    try {
      await ownerPool.query(`
        SELECT set_config('app.tenant_id', 'tenant-sec-check-a', false);
        INSERT INTO iam.tenant (id, type, name, status) VALUES ('tenant-sec-check-a', 'school', 'SecA', 'active') ON CONFLICT (id) DO NOTHING;
        SELECT set_config('app.tenant_id', 'tenant-sec-check-b', false);
        INSERT INTO iam.tenant (id, type, name, status) VALUES ('tenant-sec-check-b', 'school', 'SecB', 'active') ON CONFLICT (id) DO NOTHING;
      `);
      await rlsClient.query('BEGIN');
      await rlsClient.query(`SELECT set_config('app.tenant_id', 'tenant-sec-check-a', true)`);
      await rlsClient.query(`
        INSERT INTO app_runtime.check_ins (id, tenant_id, account, student_id, mood, created_at)
        VALUES ('ci-shared-seed', 'tenant-sec-check-a', 'student01', 's1', 'good', now())
      `);
      await rlsClient.query(`
        INSERT INTO app_runtime.passport_records (id, tenant_id, student_id, edu, title, source, recorded_on)
        VALUES ('pr1', 'tenant-sec-check-a', 's1', 'labor', 'A租户记录', 'self', CURRENT_DATE)
      `);
      await rlsClient.query(`
        INSERT INTO app_runtime.notifications (id, tenant_id, user_id, kind, title, body, read)
        VALUES ('n-sec-1', 'tenant-sec-check-a', 's1', 'system', 't', 'b', false)
      `);
      await rlsClient.query(`
        INSERT INTO com.circle (id, tenant_id, type, name, owner_id)
        VALUES ('cr-sec-1', 'tenant-sec-check-a', 'topic', 'A圈子', 't1')
      `);
      await rlsClient.query(`
        INSERT INTO app_runtime.cases
          (id, tenant_id, case_no, student_id, school_id, class_id, level, status, owner_id, owner_name, summary_ciphertext, summary_iv, summary_tag)
        VALUES ('ca-sec-1', 'tenant-sec-check-a', 'YL-2026-9901', 's1', 'o-s1', 'c1', 'L1', 'pending_confirm', 't2', '周老师', 'c', 'i', 't')
      `);
      await rlsClient.query(`
        INSERT INTO app_runtime.case_interventions
          (id, tenant_id, case_id, student_id, entry_type, title, actor_name, note_ciphertext, note_iv, note_tag)
        VALUES ('ev-sec-1', 'tenant-sec-check-a', 'ca-sec-1', 's1', 'intervention', '面谈辅导', '周老师', 'c', 'i', 't')
      `);
      await rlsClient.query(`
        INSERT INTO app_runtime.case_referrals
          (id, tenant_id, case_id, case_no, student_id, level, institution_id, institution_name, status, expires_at, package_ciphertext, package_iv, package_tag)
        VALUES ('rf-sec-1', 'tenant-sec-check-a', 'ca-sec-1', 'YL-2026-9901', 's1', 'L1', 'in1', '机构', 'sent', now() + interval '7 days', 'c', 'i', 't')
      `);
      await rlsClient.query(`
        INSERT INTO app_runtime.contents
          (id, tenant_id, channel, type, title, summary, body, minutes, source, author, license, status)
        VALUES ('ct-sec-1', 'tenant-sec-check-a', 'learning', 'article', 'A租户内容', '摘要', '正文', 3, '自有', '作者', '自有内容', 'published')
      `);
      await rlsClient.query(`
        INSERT INTO app_runtime.content_favorites (tenant_id, user_id, content_id)
        VALUES ('tenant-sec-check-a', 's1', 'ct-sec-1')
      `);
      await rlsClient.query(`
        INSERT INTO app_runtime.ai_sessions (tenant_id, id, user_id)
        VALUES ('tenant-sec-check-a', 'ai-sec-1', 's1')
      `);
      await rlsClient.query(`
        INSERT INTO app_runtime.ai_messages (tenant_id, id, session_id, user_id, role, content_ciphertext, content_iv, content_tag)
        VALUES ('tenant-sec-check-a', 'aim-sec-1', 'ai-sec-1', 's1', 'user', 'c', 'i', 't')
      `);
      await rlsClient.query(`
        INSERT INTO app_runtime.circles (tenant_id, id, type, name, intro, member_count)
        VALUES ('tenant-sec-check-a', 'cr-sec-1', 'topic', 'A租户圈子', '简介', 10)
      `);
      await rlsClient.query(`
        INSERT INTO app_runtime.circle_posts (tenant_id, id, circle_id, author_id, nickname, content, status)
        VALUES ('tenant-sec-check-a', 'cp-sec-1', 'cr-sec-1', 's1', '山雀', 'A租户发言', 'published')
      `);
      await rlsClient.query(`
        INSERT INTO app_runtime.circle_post_likes (tenant_id, post_id, user_id)
        VALUES ('tenant-sec-check-a', 'cp-sec-1', 's1')
      `);
      await rlsClient.query(`
        INSERT INTO app_runtime.circle_post_reports (tenant_id, id, post_id, reporter_id, reason)
        VALUES ('tenant-sec-check-a', 'cpr-sec-1', 'cp-sec-1', 's2', 'other')
      `);
      await rlsClient.query(`
        INSERT INTO app_runtime.circle_moderation_logs
          (tenant_id, id, post_id, moderator_id, moderator_role, action, from_status, to_status, prev_version, new_version)
        VALUES ('tenant-sec-check-a', 'cml-sec-1', 'cp-sec-1', 't1', 'head_teacher', 'approve', 'pending_review', 'published', 1, 2)
      `);
      await rlsClient.query(`
        INSERT INTO app_runtime.growth_plans
          (tenant_id, id, title, intro, channel, minutes_per_day, base_joined_count, steps)
        VALUES ('tenant-sec-check-a', 'pl-sec-1', 'A租户计划', '简介', 'learning', 5, 10, '[]'::jsonb)
      `);
      await rlsClient.query(`
        INSERT INTO app_runtime.plan_enrollments (tenant_id, user_id, plan_id, student_id)
        VALUES ('tenant-sec-check-a', 's1', 'pl-sec-1', 's1')
      `);
      await rlsClient.query(`
        INSERT INTO app_runtime.plan_step_completions (tenant_id, user_id, plan_id, step_day)
        VALUES ('tenant-sec-check-a', 's1', 'pl-sec-1', 1)
      `);
      await rlsClient.query(`
        INSERT INTO app_runtime.micro_action_completions (tenant_id, user_id, action_date, student_id, action_id, edu, title)
        VALUES ('tenant-sec-check-a', 's1', CURRENT_DATE, 's1', 'ma0', 'physical', '小行动')
      `);
      await rlsClient.query(`
        INSERT INTO app_runtime.activities
          (tenant_id, id, school_id, edu, title, organizer, organizer_type, owner_roles, place, start_at, end_at, capacity, intro, check_in_code)
        VALUES ('tenant-sec-check-a', 'act-sec-1', 'o-s1', 'labor', 'A租户活动', '学校', 'school', ARRAY['head_teacher'], '操场', now() + interval '1 day', now() + interval '2 days', 20, '简介', '1234')
      `);
      await rlsClient.query(`
        INSERT INTO app_runtime.activity_signups
          (tenant_id, id, activity_id, student_id, status, reflection_ciphertext, reflection_iv, reflection_tag)
        VALUES ('tenant-sec-check-a', 'asig-sec-1', 'act-sec-1', 's1', 'reflected', 'c', 'i', 't')
      `);
      await rlsClient.query(`
        INSERT INTO app_runtime.activity_witness_logs
          (tenant_id, id, activity_id, student_id, witness_user_id, witness_role, witness_label)
        VALUES ('tenant-sec-check-a', 'awl-sec-1', 'act-sec-1', 's1', 't1', 'head_teacher', '李老师（班主任）')
      `);
      await rlsClient.query(`
        INSERT INTO app_runtime.appointment_slots
          (tenant_id, id, school_id, counselor_id, counselor_name, slot_date, slot_time, place, available)
        VALUES ('tenant-sec-check-a', 'sl-sec-1', 'o-s1', 't2', '周老师', CURRENT_DATE + 1, '12:30—13:00', '心理室', false)
      `);
      await rlsClient.query(`
        INSERT INTO app_runtime.appointments
          (tenant_id, id, slot_id, school_id, counselor_id, student_id, topic, status, note_ciphertext, note_iv, note_tag)
        VALUES ('tenant-sec-check-a', 'ap-sec-1', 'sl-sec-1', 'o-s1', 't2', 's1', 'study', 'pending', 'c', 'i', 't')
      `);
      await rlsClient.query(`
        INSERT INTO app_runtime.home_school_notes
          (tenant_id, id, school_id, class_id, student_id, teacher_id, from_name, kind, content_ciphertext, content_iv, content_tag)
        VALUES ('tenant-sec-check-a', 'no-sec-1', 'o-s1', 'c1', 's1', 't1', '李老师', 'praise', 'c', 'i', 't')
      `);
      await rlsClient.query(`
        INSERT INTO app_runtime.home_school_note_replies
          (tenant_id, id, note_id, student_id, guardian_id, body_ciphertext, body_iv, body_tag)
        VALUES ('tenant-sec-check-a', 'nr-sec-1', 'no-sec-1', 's1', 'g1', 'c', 'i', 't')
      `);
      await rlsClient.query(`
        INSERT INTO app_runtime.class_pushes
          (tenant_id, id, school_id, class_id, content_id, teacher_id, teacher_name, message)
        VALUES ('tenant-sec-check-a', 'pu-sec-1', 'o-s1', 'c1', 'ct-sec-1', 't1', '李老师', '推荐阅读')
      `);
      await rlsClient.query(`
        INSERT INTO app_runtime.institutions
          (tenant_id, id, type, name, intro, services, district, status, qualification_ciphertext, qualification_iv, qualification_tag, contact_phone_hmac)
        VALUES ('tenant-sec-check-a', 'in-sec-1', 'counseling', 'A机构', '简介', ARRAY['家长课堂'], '红塔区', 'applied', 'c', 'i', 't', 'h')
      `);
      await rlsClient.query(`
        INSERT INTO app_runtime.institution_review_logs
          (tenant_id, id, institution_id, reviewer_id, reviewer_role, reviewer_name, approve, from_status, to_status, prev_version, new_version)
        VALUES ('tenant-sec-check-a', 'irl-sec-1', 'in-sec-1', 'o1', 'operator', '平台运营', true, 'applied', 'approved', 1, 2)
      `);
      await rlsClient.query(`
        INSERT INTO app_runtime.roster_import_batches
          (tenant_id, id, school_id, operator_id, operator_role, operator_name, total_rows, valid_rows, imported_count, error_count)
        VALUES ('tenant-sec-check-a', 'rib-sec-1', 'o-s1', 't4', 'school_admin', '学校信息员', 2, 1, 1, 1)
      `);
      await rlsClient.query(`
        INSERT INTO app_runtime.announcements
          (tenant_id, id, scope, school_id, audience, title, body, author_id, author_name)
        VALUES ('tenant-sec-check-a', 'an-sec-1', 'school', 'o-s1', 'all', 'A校公告', '正文', 't3', '杨校长')
      `);
      await rlsClient.query(`
        INSERT INTO app_runtime.export_requests
          (tenant_id, id, scope, school_id, requester_id, requester_account, requester_name, requester_role, reason_ciphertext, reason_iv, reason_tag, status, watermark)
        VALUES ('tenant-sec-check-a', 'ex-sec-1', 'class_report', 'o-s1', 't1', 'teacher01', '李老师', 'head_teacher', 'c', 'i', 't', 'pending', '李老师 · 待批准')
      `);
      await rlsClient.query(`
        INSERT INTO app_runtime.export_approval_logs
          (tenant_id, id, export_id, requester_id, approver_id, approver_role, approver_name, approve, from_status, to_status, prev_version, new_version)
        VALUES ('tenant-sec-check-a', 'eal-sec-1', 'ex-sec-1', 't1', 't3', 'school_leader', '杨校长', true, 'pending', 'approved', 1, 2)
      `);
      await rlsClient.query(`
        INSERT INTO app_runtime.access_grants
          (tenant_id, id, case_id, case_no, student_id, school_id, grantee_user_id, grantee_account, grantee_name, grantee_role, purpose, reason_ciphertext, reason_iv, reason_tag, status, expires_at)
        VALUES ('tenant-sec-check-a', 'ag-sec-1', 'ca-sec-1', 'YL-2026-9901', 's1', 'o-s1', 't2', 'psy01', '周老师', 'psychologist', 'PUR-02', 'c', 'i', 't', 'active', now() + interval '1 hour')
      `);
      await rlsClient.query(`
        INSERT INTO app_runtime.access_grant_review_logs
          (tenant_id, id, grant_id, case_id, grantee_user_id, reviewer_id, reviewer_role, reviewer_name, decision, from_status, to_status, prev_version, new_version)
        VALUES ('tenant-sec-check-a', 'agrl-sec-1', 'ag-sec-1', 'ca-sec-1', 't2', 'a1', 'auditor', '审计员', 'approve', 'active', 'approved', 1, 2)
      `);
      await rlsClient.query(`
        INSERT INTO app_runtime.help_faqs
          (tenant_id, id, display_id, audience, group_name, question, answer, sort_order)
        VALUES ('tenant-sec-check-a', 'faq-sec-1', 'faq1', 'student', '关于记录', 'A问', 'A答', 1)
      `);
      await rlsClient.query(`
        INSERT INTO app_runtime.user_feedbacks
          (tenant_id, id, user_id, user_role, kind, content_ciphertext, content_iv, content_tag)
        VALUES ('tenant-sec-check-a', 'fb-sec-1', 's1', 'student', 'idea', 'c', 'i', 't')
      `);

      await rlsClient.query(`SELECT set_config('app.tenant_id', 'tenant-sec-check-b', true)`);
      // 跨租户同 ID 写入不冲突
      await rlsClient.query(`
        INSERT INTO app_runtime.export_requests
          (tenant_id, id, scope, school_id, requester_id, requester_account, requester_name, requester_role, reason_ciphertext, reason_iv, reason_tag, status, watermark)
        VALUES ('tenant-sec-check-b', 'ex-sec-1', 'class_report', 'o-s1', 't1', 'teacher01', '李老师', 'head_teacher', 'c', 'i', 't', 'pending', '李老师 · 待批准')
      `);
      await rlsClient.query(`
        INSERT INTO app_runtime.export_approval_logs
          (tenant_id, id, export_id, requester_id, approver_id, approver_role, approver_name, approve, from_status, to_status, prev_version, new_version)
        VALUES ('tenant-sec-check-b', 'eal-sec-1', 'ex-sec-1', 't1', 't3', 'school_leader', '杨校长', true, 'pending', 'approved', 1, 2)
      `);
      await rlsClient.query(`
        INSERT INTO app_runtime.access_grants
          (tenant_id, id, case_id, case_no, student_id, school_id, grantee_user_id, grantee_account, grantee_name, grantee_role, purpose, reason_ciphertext, reason_iv, reason_tag, status, expires_at)
        VALUES ('tenant-sec-check-b', 'ag-sec-1', 'ca-sec-1', 'YL-2026-9901', 's1', 'o-s1', 't2', 'psy01', '周老师', 'psychologist', 'PUR-02', 'c', 'i', 't', 'active', now() + interval '1 hour')
      `);
      await rlsClient.query(`
        INSERT INTO app_runtime.access_grant_review_logs
          (tenant_id, id, grant_id, case_id, grantee_user_id, reviewer_id, reviewer_role, reviewer_name, decision, from_status, to_status, prev_version, new_version)
        VALUES ('tenant-sec-check-b', 'agrl-sec-1', 'ag-sec-1', 'ca-sec-1', 't2', 'a1', 'auditor', '审计员', 'approve', 'active', 'approved', 1, 2)
      `);
      await rlsClient.query(`
        INSERT INTO app_runtime.help_faqs
          (tenant_id, id, display_id, audience, group_name, question, answer, sort_order)
        VALUES ('tenant-sec-check-b', 'faq-sec-1', 'faq1', 'student', '关于记录', 'B问', 'B答', 1)
      `);
      await rlsClient.query(`
        INSERT INTO app_runtime.user_feedbacks
          (tenant_id, id, user_id, user_role, kind, content_ciphertext, content_iv, content_tag)
        VALUES ('tenant-sec-check-b', 'fb-sec-1', 's1', 'student', 'idea', 'c', 'i', 't')
      `);
      await rlsClient.query(`
        INSERT INTO app_runtime.institutions
          (tenant_id, id, type, name, intro, services, district, status)
        VALUES ('tenant-sec-check-b', 'in-sec-1', 'hospital', 'B机构', '简介', ARRAY['心理评估'], '江川区', 'approved')
      `);
      await rlsClient.query(`
        INSERT INTO app_runtime.institution_review_logs
          (tenant_id, id, institution_id, reviewer_id, reviewer_role, reviewer_name, approve, from_status, to_status, prev_version, new_version)
        VALUES ('tenant-sec-check-b', 'irl-sec-1', 'in-sec-1', 'o1', 'operator', '平台运营', true, 'applied', 'approved', 1, 2)
      `);
      await rlsClient.query(`
        INSERT INTO app_runtime.roster_import_batches
          (tenant_id, id, school_id, operator_id, operator_role, operator_name, total_rows, valid_rows, imported_count, error_count)
        VALUES ('tenant-sec-check-b', 'rib-sec-1', 'o-s1', 't4', 'school_admin', '学校信息员', 1, 1, 1, 0)
      `);
      await rlsClient.query(`
        INSERT INTO app_runtime.announcements
          (tenant_id, id, scope, school_id, audience, title, body, author_id, author_name)
        VALUES ('tenant-sec-check-b', 'an-sec-1', 'region', NULL, 'all', 'B区公告', '正文', 'e1', '教体局')
      `);
      await rlsClient.query(`
        INSERT INTO app_runtime.appointment_slots
          (tenant_id, id, school_id, counselor_id, counselor_name, slot_date, slot_time, place, available)
        VALUES ('tenant-sec-check-b', 'sl-sec-1', 'o-s1', 't2', '周老师', CURRENT_DATE + 1, '12:30—13:00', '心理室', false)
      `);
      await rlsClient.query(`
        INSERT INTO app_runtime.appointments
          (tenant_id, id, slot_id, school_id, counselor_id, student_id, topic, status, note_ciphertext, note_iv, note_tag)
        VALUES ('tenant-sec-check-b', 'ap-sec-1', 'sl-sec-1', 'o-s1', 't2', 's1', 'study', 'pending', 'c', 'i', 't')
      `);
      await rlsClient.query(`
        INSERT INTO app_runtime.home_school_notes
          (tenant_id, id, school_id, class_id, student_id, teacher_id, from_name, kind, content_ciphertext, content_iv, content_tag)
        VALUES ('tenant-sec-check-b', 'no-sec-1', 'o-s1', 'c1', 's1', 't1', '李老师', 'praise', 'c', 'i', 't')
      `);
      await rlsClient.query(`
        INSERT INTO app_runtime.home_school_note_replies
          (tenant_id, id, note_id, student_id, guardian_id, body_ciphertext, body_iv, body_tag)
        VALUES ('tenant-sec-check-b', 'nr-sec-1', 'no-sec-1', 's1', 'g1', 'c', 'i', 't')
      `);
      await rlsClient.query(`
        INSERT INTO app_runtime.class_pushes
          (tenant_id, id, school_id, class_id, content_id, teacher_id, teacher_name, message)
        VALUES ('tenant-sec-check-b', 'pu-sec-1', 'o-s1', 'c1', 'ct-sec-1', 't1', '李老师', 'B租户推荐')
      `);
      await rlsClient.query(`
        INSERT INTO app_runtime.growth_plans
          (tenant_id, id, title, intro, channel, minutes_per_day, base_joined_count, steps)
        VALUES ('tenant-sec-check-b', 'pl-sec-1', 'B租户计划', '简介', 'learning', 5, 10, '[]'::jsonb)
      `);
      await rlsClient.query(`
        INSERT INTO app_runtime.activities
          (tenant_id, id, school_id, edu, title, organizer, organizer_type, owner_roles, place, start_at, end_at, capacity, intro, check_in_code)
        VALUES ('tenant-sec-check-b', 'act-sec-1', 'o-s1', 'labor', 'B租户活动', '学校', 'school', ARRAY['head_teacher'], '操场', now() + interval '1 day', now() + interval '2 days', 20, '简介', '5678')
      `);
      await rlsClient.query(`
        INSERT INTO app_runtime.activity_signups
          (tenant_id, id, activity_id, student_id, status)
        VALUES ('tenant-sec-check-b', 'asig-sec-1', 'act-sec-1', 's1', 'signed')
      `);
      await rlsClient.query(`
        INSERT INTO app_runtime.passport_records (id, tenant_id, student_id, edu, title, source, recorded_on)
        VALUES ('pr1', 'tenant-sec-check-b', 's1', 'labor', 'B租户记录', 'self', CURRENT_DATE)
      `);
      await rlsClient.query(`
        INSERT INTO app_runtime.cases
          (id, tenant_id, case_no, student_id, school_id, class_id, level, status, owner_id, owner_name, summary_ciphertext, summary_iv, summary_tag)
        VALUES ('ca-sec-1', 'tenant-sec-check-b', 'YL-2026-9901', 's1', 'o-s1', 'c1', 'L1', 'pending_confirm', 't2', '周老师', 'c', 'i', 't')
      `);
      await rlsClient.query(`
        INSERT INTO app_runtime.contents
          (id, tenant_id, channel, type, title, summary, body, minutes, source, author, license, status)
        VALUES ('ct-sec-1', 'tenant-sec-check-b', 'learning', 'article', 'B租户内容', '摘要', '正文', 3, '自有', '作者', '自有内容', 'published')
      `);
      await rlsClient.query(`
        INSERT INTO app_runtime.ai_sessions (tenant_id, id, user_id)
        VALUES ('tenant-sec-check-b', 'ai-sec-1', 's1')
      `);
      await rlsClient.query(`
        INSERT INTO app_runtime.circles (tenant_id, id, type, name, intro, member_count)
        VALUES ('tenant-sec-check-b', 'cr-sec-1', 'topic', 'B租户圈子', '简介', 10)
      `);
      await rlsClient.query(`
        INSERT INTO app_runtime.circle_posts (tenant_id, id, circle_id, author_id, nickname, content, status)
        VALUES ('tenant-sec-check-b', 'cp-sec-1', 'cr-sec-1', 's1', '山雀', 'B租户发言', 'published')
      `);
      assert.equal((await rlsClient.query(`SELECT 1 FROM app_runtime.check_ins WHERE tenant_id = 'tenant-sec-check-a'`)).rowCount, 0, '跨租户 SELECT check_ins 必须为 0 行');
      assert.equal((await rlsClient.query(`SELECT 1 FROM app_runtime.cases WHERE tenant_id = 'tenant-sec-check-a'`)).rowCount, 0, '跨租户 SELECT cases 必须为 0 行');
      assert.equal((await rlsClient.query(`SELECT 1 FROM app_runtime.case_interventions WHERE tenant_id = 'tenant-sec-check-a'`)).rowCount, 0, '跨租户 SELECT case_interventions 必须为 0 行');
      assert.equal((await rlsClient.query(`SELECT 1 FROM app_runtime.case_referrals WHERE tenant_id = 'tenant-sec-check-a'`)).rowCount, 0, '跨租户 SELECT case_referrals 必须为 0 行');
      assert.equal((await rlsClient.query(`SELECT 1 FROM app_runtime.contents WHERE tenant_id = 'tenant-sec-check-a'`)).rowCount, 0, '跨租户 SELECT contents 必须为 0 行');
      assert.equal((await rlsClient.query(`SELECT 1 FROM app_runtime.ai_sessions WHERE tenant_id = 'tenant-sec-check-a'`)).rowCount, 0, '跨租户 SELECT ai_sessions 必须为 0 行');
      assert.equal((await rlsClient.query(`SELECT 1 FROM app_runtime.ai_messages WHERE tenant_id = 'tenant-sec-check-a'`)).rowCount, 0, '跨租户 SELECT ai_messages 必须为 0 行');
      assert.equal((await rlsClient.query(`DELETE FROM app_runtime.ai_messages WHERE id = 'aim-sec-1' AND tenant_id = 'tenant-sec-check-a'`)).rowCount, 0, '跨租户 DELETE ai_messages 必须为 0 行');
      assert.equal((await rlsClient.query(`SELECT 1 FROM app_runtime.circles WHERE tenant_id = 'tenant-sec-check-a'`)).rowCount, 0, '跨租户 SELECT circles 必须为 0 行');
      assert.equal((await rlsClient.query(`SELECT 1 FROM app_runtime.circle_posts WHERE tenant_id = 'tenant-sec-check-a'`)).rowCount, 0, '跨租户 SELECT circle_posts 必须为 0 行');
      assert.equal((await rlsClient.query(`UPDATE app_runtime.circle_posts SET status = 'removed' WHERE id = 'cp-sec-1' AND tenant_id = 'tenant-sec-check-a'`)).rowCount, 0, '跨租户 UPDATE circle_posts 必须为 0 行');
      assert.equal((await rlsClient.query(`DELETE FROM app_runtime.circle_post_likes WHERE post_id = 'cp-sec-1' AND tenant_id = 'tenant-sec-check-a'`)).rowCount, 0, '跨租户 DELETE circle_post_likes 必须为 0 行');
      assert.equal((await rlsClient.query(`SELECT 1 FROM app_runtime.circle_post_reports WHERE tenant_id = 'tenant-sec-check-a'`)).rowCount, 0, '跨租户 SELECT circle_post_reports 必须为 0 行');
      assert.equal((await rlsClient.query(`SELECT 1 FROM app_runtime.circle_moderation_logs WHERE tenant_id = 'tenant-sec-check-a'`)).rowCount, 0, '跨租户 SELECT circle_moderation_logs 必须为 0 行');
      assert.equal((await rlsClient.query(`SELECT 1 FROM app_runtime.growth_plans WHERE tenant_id = 'tenant-sec-check-a'`)).rowCount, 0, '跨租户 SELECT growth_plans 必须为 0 行');
      assert.equal((await rlsClient.query(`SELECT 1 FROM app_runtime.plan_enrollments WHERE tenant_id = 'tenant-sec-check-a'`)).rowCount, 0, '跨租户 SELECT plan_enrollments 必须为 0 行');
      assert.equal((await rlsClient.query(`DELETE FROM app_runtime.plan_enrollments WHERE plan_id = 'pl-sec-1' AND tenant_id = 'tenant-sec-check-a'`)).rowCount, 0, '跨租户 DELETE plan_enrollments 必须为 0 行');
      assert.equal((await rlsClient.query(`SELECT 1 FROM app_runtime.plan_step_completions WHERE tenant_id = 'tenant-sec-check-a'`)).rowCount, 0, '跨租户 SELECT plan_step_completions 必须为 0 行');
      assert.equal((await rlsClient.query(`SELECT 1 FROM app_runtime.micro_action_completions WHERE tenant_id = 'tenant-sec-check-a'`)).rowCount, 0, '跨租户 SELECT micro_action_completions 必须为 0 行');
      assert.equal((await rlsClient.query(`SELECT 1 FROM app_runtime.activities WHERE tenant_id = 'tenant-sec-check-a'`)).rowCount, 0, '跨租户 SELECT activities 必须为 0 行');
      assert.equal((await rlsClient.query(`UPDATE app_runtime.activities SET cancelled = true WHERE id = 'act-sec-1' AND tenant_id = 'tenant-sec-check-a'`)).rowCount, 0, '跨租户 UPDATE activities 必须为 0 行');
      assert.equal((await rlsClient.query(`SELECT 1 FROM app_runtime.activity_signups WHERE tenant_id = 'tenant-sec-check-a'`)).rowCount, 0, '跨租户 SELECT activity_signups 必须为 0 行');
      assert.equal((await rlsClient.query(`DELETE FROM app_runtime.activity_signups WHERE id = 'asig-sec-1' AND tenant_id = 'tenant-sec-check-a'`)).rowCount, 0, '跨租户 DELETE activity_signups 必须为 0 行');
      assert.equal((await rlsClient.query(`SELECT 1 FROM app_runtime.activity_witness_logs WHERE tenant_id = 'tenant-sec-check-a'`)).rowCount, 0, '跨租户 SELECT activity_witness_logs 必须为 0 行');
      assert.equal((await rlsClient.query(`SELECT 1 FROM app_runtime.appointment_slots WHERE tenant_id = 'tenant-sec-check-a'`)).rowCount, 0, '跨租户 SELECT appointment_slots 必须为 0 行');
      assert.equal((await rlsClient.query(`UPDATE app_runtime.appointment_slots SET available = true WHERE id = 'sl-sec-1' AND tenant_id = 'tenant-sec-check-a'`)).rowCount, 0, '跨租户 UPDATE appointment_slots 必须为 0 行');
      assert.equal((await rlsClient.query(`SELECT 1 FROM app_runtime.appointments WHERE tenant_id = 'tenant-sec-check-a'`)).rowCount, 0, '跨租户 SELECT appointments 必须为 0 行');
      assert.equal((await rlsClient.query(`UPDATE app_runtime.appointments SET status = 'cancelled' WHERE id = 'ap-sec-1' AND tenant_id = 'tenant-sec-check-a'`)).rowCount, 0, '跨租户 UPDATE appointments 必须为 0 行');
      assert.equal((await rlsClient.query(`SELECT 1 FROM app_runtime.home_school_notes WHERE tenant_id = 'tenant-sec-check-a'`)).rowCount, 0, '跨租户 SELECT home_school_notes 必须为 0 行');
      assert.equal((await rlsClient.query(`UPDATE app_runtime.home_school_notes SET read_at = now() WHERE id = 'no-sec-1' AND tenant_id = 'tenant-sec-check-a'`)).rowCount, 0, '跨租户 UPDATE home_school_notes 必须为 0 行');
      assert.equal((await rlsClient.query(`SELECT 1 FROM app_runtime.home_school_note_replies WHERE tenant_id = 'tenant-sec-check-a'`)).rowCount, 0, '跨租户 SELECT home_school_note_replies 必须为 0 行');
      assert.equal((await rlsClient.query(`SELECT 1 FROM app_runtime.class_pushes WHERE tenant_id = 'tenant-sec-check-a'`)).rowCount, 0, '跨租户 SELECT class_pushes 必须为 0 行');
      assert.equal((await rlsClient.query(`SELECT 1 FROM app_runtime.institutions WHERE tenant_id = 'tenant-sec-check-a'`)).rowCount, 0, '跨租户 SELECT institutions 必须为 0 行');
      assert.equal((await rlsClient.query(`UPDATE app_runtime.institutions SET status = 'rejected' WHERE id = 'in-sec-1' AND tenant_id = 'tenant-sec-check-a'`)).rowCount, 0, '跨租户 UPDATE institutions 必须为 0 行');
      assert.equal((await rlsClient.query(`SELECT 1 FROM app_runtime.institution_review_logs WHERE tenant_id = 'tenant-sec-check-a'`)).rowCount, 0, '跨租户 SELECT institution_review_logs 必须为 0 行');
      assert.equal((await rlsClient.query(`SELECT 1 FROM app_runtime.roster_import_batches WHERE tenant_id = 'tenant-sec-check-a'`)).rowCount, 0, '跨租户 SELECT roster_import_batches 必须为 0 行');
      assert.equal((await rlsClient.query(`SELECT 1 FROM app_runtime.announcements WHERE tenant_id = 'tenant-sec-check-a'`)).rowCount, 0, '跨租户 SELECT announcements 必须为 0 行');
      assert.equal((await rlsClient.query(`UPDATE app_runtime.announcements SET title = 'tamper' WHERE id = 'an-sec-1' AND tenant_id = 'tenant-sec-check-a'`)).rowCount, 0, '跨租户 UPDATE announcements 必须为 0 行');
      assert.equal((await rlsClient.query(`SELECT 1 FROM app_runtime.export_requests WHERE tenant_id = 'tenant-sec-check-a'`)).rowCount, 0, '跨租户 SELECT export_requests 必须为 0 行');
      assert.equal((await rlsClient.query(`UPDATE app_runtime.export_requests SET status = 'approved' WHERE id = 'ex-sec-1' AND tenant_id = 'tenant-sec-check-a'`)).rowCount, 0, '跨租户 UPDATE export_requests 必须为 0 行');
      assert.equal((await rlsClient.query(`SELECT 1 FROM app_runtime.export_approval_logs WHERE tenant_id = 'tenant-sec-check-a'`)).rowCount, 0, '跨租户 SELECT export_approval_logs 必须为 0 行');
      assert.equal((await rlsClient.query(`SELECT 1 FROM app_runtime.access_grants WHERE tenant_id = 'tenant-sec-check-a'`)).rowCount, 0, '跨租户 SELECT access_grants 必须为 0 行');
      assert.equal((await rlsClient.query(`UPDATE app_runtime.access_grants SET status = 'revoked' WHERE id = 'ag-sec-1' AND tenant_id = 'tenant-sec-check-a'`)).rowCount, 0, '跨租户 UPDATE access_grants 必须为 0 行');
      assert.equal((await rlsClient.query(`SELECT 1 FROM app_runtime.access_grant_review_logs WHERE tenant_id = 'tenant-sec-check-a'`)).rowCount, 0, '跨租户 SELECT access_grant_review_logs 必须为 0 行');
      assert.equal((await rlsClient.query(`SELECT 1 FROM app_runtime.help_faqs WHERE tenant_id = 'tenant-sec-check-a'`)).rowCount, 0, '跨租户 SELECT help_faqs 必须为 0 行');
      assert.equal((await rlsClient.query(`UPDATE app_runtime.help_faqs SET answer = 'tamper' WHERE id = 'faq-sec-1' AND tenant_id = 'tenant-sec-check-a'`)).rowCount, 0, '跨租户 UPDATE help_faqs 必须为 0 行');
      assert.equal((await rlsClient.query(`SELECT 1 FROM app_runtime.user_feedbacks WHERE tenant_id = 'tenant-sec-check-a'`)).rowCount, 0, '跨租户 SELECT user_feedbacks 必须为 0 行');
      assert.equal((await rlsClient.query(`SELECT 1 FROM iam.tenant WHERE id = 'tenant-sec-check-a'`)).rowCount, 0, '跨租户 SELECT iam.tenant 必须为 0 行');
      assert.equal((await rlsClient.query(`UPDATE app_runtime.contents SET status = 'offline' WHERE id = 'ct-sec-1' AND tenant_id = 'tenant-sec-check-a'`)).rowCount, 0, '跨租户 UPDATE contents 必须为 0 行');
      assert.equal((await rlsClient.query(`DELETE FROM app_runtime.content_favorites WHERE content_id = 'ct-sec-1'`)).rowCount, 0, '跨租户 DELETE content_favorites 必须为 0 行');
      assert.equal((await rlsClient.query(`UPDATE app_runtime.cases SET status = 'dismissed' WHERE id = 'ca-sec-1' AND tenant_id = 'tenant-sec-check-a'`)).rowCount, 0, '跨租户 UPDATE cases 必须为 0 行');
      assert.equal((await rlsClient.query(`UPDATE app_runtime.case_referrals SET status = 'accepted' WHERE id = 'rf-sec-1'`)).rowCount, 0, '跨租户 UPDATE case_referrals 必须为 0 行');
      assert.equal((await rlsClient.query(`SELECT 1 FROM app_runtime.notifications WHERE tenant_id = 'tenant-sec-check-a'`)).rowCount, 0, '跨租户 SELECT notifications 必须为 0 行');
      assert.equal((await rlsClient.query(`UPDATE app_runtime.notifications SET read = true WHERE id = 'n-sec-1'`)).rowCount, 0, '跨租户 UPDATE notifications 必须为 0 行');
      assert.equal((await rlsClient.query(`DELETE FROM com.circle WHERE id = 'cr-sec-1'`)).rowCount, 0, '跨租户 DELETE com.circle 必须为 0 行');

      // GUC 置空串回退也必须返回 0 行
      await rlsClient.query(`SELECT set_config('app.tenant_id', '', true)`);
      assert.equal((await rlsClient.query(`SELECT 1 FROM app_runtime.check_ins`)).rowCount, 0, '空串 GUC 查询必须返回 0 行');
      assert.equal((await rlsClient.query(`SELECT 1 FROM app_runtime.notifications`)).rowCount, 0, '空串 GUC 查询 notifications 必须返回 0 行');
    } finally {
      await rlsClient.query('ROLLBACK').catch(() => undefined);
      rlsClient.release();
      await ownerPool.query(`
        SELECT set_config('app.tenant_id', 'tenant-sec-check-a', false);
        DELETE FROM iam.tenant WHERE id = 'tenant-sec-check-a';
        SELECT set_config('app.tenant_id', 'tenant-sec-check-b', false);
        DELETE FROM iam.tenant WHERE id = 'tenant-sec-check-b';
      `).catch(() => undefined);
    }

    // 5. 实测直查分区子表 aud.audit_event_default 被拒、审计表 UPDATE/DELETE 被拒、iam.tenant 写被拒
    await expectPgDenied(() => appPool.query(`SELECT * FROM aud.audit_event_default LIMIT 1`), '直查分区子表 aud.audit_event_default');
    await expectPgDenied(() => appPool.query(`UPDATE app_runtime.audit_events SET result = 'allow'`), 'UPDATE app_runtime.audit_events');
    await expectPgDenied(() => appPool.query(`DELETE FROM app_runtime.audit_events`), 'DELETE app_runtime.audit_events');
    await expectPgDenied(() => appPool.query(`UPDATE aud.audit_event SET result = 'allow'`), 'UPDATE aud.audit_event');
    await expectPgDenied(() => appPool.query(`DELETE FROM aud.audit_event`), 'DELETE aud.audit_event');
    await expectPgDenied(() => appPool.query(`DELETE FROM iam.tenant`), 'DELETE iam.tenant');
    await expectPgDenied(() => appPool.query(`UPDATE app_runtime.case_interventions SET title = 'tamper'`), 'UPDATE app_runtime.case_interventions');
    await expectPgDenied(() => appPool.query(`DELETE FROM app_runtime.case_interventions`), 'DELETE app_runtime.case_interventions');
    await expectPgDenied(() => appPool.query(`DELETE FROM app_runtime.cases`), 'DELETE app_runtime.cases');
    await expectPgDenied(() => appPool.query(`DELETE FROM app_runtime.case_referrals`), 'DELETE app_runtime.case_referrals');
    await expectPgDenied(() => appPool.query(`DELETE FROM app_runtime.contents`), 'DELETE app_runtime.contents');
    await expectPgDenied(() => appPool.query(`UPDATE app_runtime.content_review_logs SET result = 'pass'`), 'UPDATE app_runtime.content_review_logs');
    await expectPgDenied(() => appPool.query(`DELETE FROM app_runtime.content_review_logs`), 'DELETE app_runtime.content_review_logs');
    await expectPgDenied(() => appPool.query(`DELETE FROM app_runtime.career_cards`), 'DELETE app_runtime.career_cards');
    await expectPgDenied(() => appPool.query(`DELETE FROM app_runtime.content_collections`), 'DELETE app_runtime.content_collections');
    await expectPgDenied(() => appPool.query(`UPDATE app_runtime.content_completions SET content_id = 'tamper'`), 'UPDATE app_runtime.content_completions');
    await expectPgDenied(() => appPool.query(`DELETE FROM app_runtime.content_completions`), 'DELETE app_runtime.content_completions');
    await expectPgDenied(() => appPool.query(`DELETE FROM app_runtime.content_feedbacks`), 'DELETE app_runtime.content_feedbacks');
    await expectPgDenied(() => appPool.query(`UPDATE app_runtime.circle_moderation_logs SET action = 'approve'`), 'UPDATE app_runtime.circle_moderation_logs');
    await expectPgDenied(() => appPool.query(`DELETE FROM app_runtime.circle_moderation_logs`), 'DELETE app_runtime.circle_moderation_logs');
    await expectPgDenied(() => appPool.query(`DELETE FROM app_runtime.circles`), 'DELETE app_runtime.circles');
    await expectPgDenied(() => appPool.query(`DELETE FROM app_runtime.circle_posts`), 'DELETE app_runtime.circle_posts');
    await expectPgDenied(() => appPool.query(`DELETE FROM app_runtime.circle_post_reports`), 'DELETE app_runtime.circle_post_reports');
    await expectPgDenied(() => appPool.query(`UPDATE app_runtime.circle_post_likes SET user_id = 'tamper'`), 'UPDATE app_runtime.circle_post_likes');
    await expectPgDenied(() => appPool.query(`DELETE FROM app_runtime.growth_plans`), 'DELETE app_runtime.growth_plans');
    await expectPgDenied(() => appPool.query(`DELETE FROM app_runtime.activities`), 'DELETE app_runtime.activities');
    await expectPgDenied(() => appPool.query(`UPDATE app_runtime.micro_action_completions SET title = 'tamper'`), 'UPDATE app_runtime.micro_action_completions');
    await expectPgDenied(() => appPool.query(`DELETE FROM app_runtime.micro_action_completions`), 'DELETE app_runtime.micro_action_completions');
    await expectPgDenied(() => appPool.query(`UPDATE app_runtime.activity_witness_logs SET witness_label = 'tamper'`), 'UPDATE app_runtime.activity_witness_logs');
    await expectPgDenied(() => appPool.query(`DELETE FROM app_runtime.activity_witness_logs`), 'DELETE app_runtime.activity_witness_logs');
    await expectPgDenied(() => appPool.query(`DELETE FROM app_runtime.appointment_slots`), 'DELETE app_runtime.appointment_slots');
    await expectPgDenied(() => appPool.query(`DELETE FROM app_runtime.appointments`), 'DELETE app_runtime.appointments');
    await expectPgDenied(() => appPool.query(`DELETE FROM app_runtime.home_school_notes`), 'DELETE app_runtime.home_school_notes');
    await expectPgDenied(() => appPool.query(`UPDATE app_runtime.home_school_note_replies SET guardian_id = 'tamper'`), 'UPDATE app_runtime.home_school_note_replies');
    await expectPgDenied(() => appPool.query(`DELETE FROM app_runtime.home_school_note_replies`), 'DELETE app_runtime.home_school_note_replies');
    await expectPgDenied(() => appPool.query(`UPDATE app_runtime.class_pushes SET teacher_name = 'tamper'`), 'UPDATE app_runtime.class_pushes');
    await expectPgDenied(() => appPool.query(`DELETE FROM app_runtime.class_pushes`), 'DELETE app_runtime.class_pushes');
    await expectPgDenied(() => appPool.query(`DELETE FROM app_runtime.institutions`), 'DELETE app_runtime.institutions');
    await expectPgDenied(() => appPool.query(`UPDATE app_runtime.institution_review_logs SET approve = false`), 'UPDATE app_runtime.institution_review_logs');
    await expectPgDenied(() => appPool.query(`DELETE FROM app_runtime.institution_review_logs`), 'DELETE app_runtime.institution_review_logs');
    await expectPgDenied(() => appPool.query(`UPDATE app_runtime.roster_import_batches SET imported_count = 0`), 'UPDATE app_runtime.roster_import_batches');
    await expectPgDenied(() => appPool.query(`DELETE FROM app_runtime.roster_import_batches`), 'DELETE app_runtime.roster_import_batches');
    await expectPgDenied(() => appPool.query(`DELETE FROM app_runtime.announcements`), 'DELETE app_runtime.announcements');
    await expectPgDenied(() => appPool.query(`DELETE FROM app_runtime.export_requests`), 'DELETE app_runtime.export_requests');
    await expectPgDenied(() => appPool.query(`UPDATE app_runtime.export_approval_logs SET approve = false`), 'UPDATE app_runtime.export_approval_logs');
    await expectPgDenied(() => appPool.query(`DELETE FROM app_runtime.export_approval_logs`), 'DELETE app_runtime.export_approval_logs');
    await expectPgDenied(() => appPool.query(`DELETE FROM app_runtime.access_grants`), 'DELETE app_runtime.access_grants');
    await expectPgDenied(() => appPool.query(`UPDATE app_runtime.access_grant_review_logs SET decision = 'revoke'`), 'UPDATE app_runtime.access_grant_review_logs');
    await expectPgDenied(() => appPool.query(`DELETE FROM app_runtime.access_grant_review_logs`), 'DELETE app_runtime.access_grant_review_logs');
    await expectPgDenied(() => appPool.query(`DELETE FROM app_runtime.help_faqs`), 'DELETE app_runtime.help_faqs');
    await expectPgDenied(() => appPool.query(`UPDATE app_runtime.user_feedbacks SET kind = 'other'`), 'UPDATE app_runtime.user_feedbacks');
    await expectPgDenied(() => appPool.query(`DELETE FROM app_runtime.user_feedbacks`), 'DELETE app_runtime.user_feedbacks');
    await expectPgDenied(() => appPool.query(`SELECT * FROM app_runtime.schema_migrations LIMIT 1`), '直查 app_runtime.schema_migrations');
    await expectPgDenied(() => appPool.query(`INSERT INTO iam.tenant (id, type, name, status) VALUES ('tamper-tn', 'school', 'Tamper', 'active')`), 'INSERT iam.tenant');
    await expectPgDenied(() => appPool.query(`UPDATE iam.tenant SET name = 'tamper'`), 'UPDATE iam.tenant');
    await expectPgDenied(
      () => appPool.query(`INSERT INTO cnt.content_source (name, canonical_url, source_kind) VALUES ('tamper', 'https://tamper.invalid/', 'manual')`),
      'INSERT cnt.content_source',
    );
    await expectPgDenied(() => appPool.query(`UPDATE cnt.content_source SET active = false`), 'UPDATE cnt.content_source');
    await expectPgDenied(() => appPool.query(`DELETE FROM cnt.content_source`), 'DELETE cnt.content_source');
    await expectPgDenied(
      () => appPool.query(`INSERT INTO cnt.content_discovery (content_id, source_id, external_url, discover_kind) VALUES ('tamper', gen_random_uuid(), 'https://tamper.invalid/1', 'other')`),
      'INSERT cnt.content_discovery',
    );
    await expectPgDenied(() => appPool.query(`UPDATE cnt.content_discovery SET source_verified = true`), 'UPDATE cnt.content_discovery');
    await expectPgDenied(() => appPool.query(`DELETE FROM cnt.content_discovery`), 'DELETE cnt.content_discovery');

    // 6. 校验已存在的 refresh_tokens 哈希格式合法（兼容非 BYPASSRLS 托管管理员按 tenant_registry 逐租户核验）
    const rtClient = await ownerPool.connect();
    try {
      await rtClient.query('BEGIN');
      const tenantsRes = await rtClient.query(`SELECT tenant_code FROM app_runtime.tenant_registry ORDER BY 1`);
      for (const row of tenantsRes.rows) {
        await rtClient.query(`SELECT set_config('app.tenant_id', $1, true)`, [row.tenant_code]);
        const rtCheck = await rtClient.query(`SELECT 1 FROM app_runtime.refresh_tokens WHERE token_hash !~ '^[0-9a-f]{64}$' LIMIT 1`);
        assert.equal(rtCheck.rowCount, 0, `租户 ${row.tenant_code} 的 refresh_tokens 必须保存 SHA-256 十六进制哈希`);
      }
      await rtClient.query('ROLLBACK');
    } finally {
      rtClient.release();
    }

    console.log(`安全核验全部通过：共校验 ${tablesRes.rowCount} 张表 FORCE RLS + NULLIF 策略、非属主 yunling_app 跨租户隔离、零明文列、分区子表封锁与追加式审计不可篡改`);
  } finally {
    await appPool.end();
    await ownerPool.end();
  }
})().catch((error) => {
  console.error('安全核验失败：', error.message);
  process.exit(1);
});
