require('./load-env.cjs');
const crypto = require('node:crypto');
const { Pool } = require('pg');
const { fixtures } = require('@yunling/contracts/dist/mock');
const { buildPgPoolConfig, resolveMigrateDatabaseUrl } = require('./pg-ssl.cjs');

const url = resolveMigrateDatabaseUrl();
if (!url) throw new Error('缺少 MIGRATE_DATABASE_URL / DATABASE_MIGRATION_URL');

const masterKey = process.env.DATA_ENCRYPTION_KEY || 'local-development-data-key-change-me';

function deriveDomainKey(domain) {
  return Buffer.from(crypto.hkdfSync('sha256', Buffer.from(masterKey, 'utf8'), 'yunling-v1', domain, 32));
}

function encryptEnvelope(domain, plaintext, aad) {
  const keyVersion = aad.keyVersion || 1;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', deriveDomainKey(domain), iv);
  const aadStr = `${aad.tenantId}|${aad.table}|${aad.recordId}|${aad.subjectId}|${aad.field}|v${keyVersion}`;
  cipher.setAAD(Buffer.from(aadStr, 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]).toString('base64');
  return { ciphertext, iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), keyVersion };
}

function hmacLookup(tenantId, domain, normalized) {
  const key = deriveDomainKey(`hmac:${domain}`);
  return crypto.createHmac('sha256', key).update(`${tenantId}:${String(normalized).trim().toLowerCase()}`, 'utf8').digest('hex');
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const derived = crypto.scryptSync(password, salt, 32, { N: 16384, r: 8, p: 1 });
  return `scrypt$${salt.toString('base64')}$${derived.toString('base64')}`;
}

const pool = new Pool(buildPgPoolConfig(url));

(async () => {
  const client = await pool.connect();
  try {
    await client.query(`TRUNCATE TABLE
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
      app_runtime.assessment_instruments,
      app_runtime.assessment_sessions,
      app_runtime.assessment_rule_events,
      app_runtime.safety_signals,
      app_runtime.safety_alerts,
      app_runtime.safety_deliveries,
      app_runtime.safety_supervisions,
      app_runtime.safety_observations,
      app_runtime.cases,
      app_runtime.case_interventions,
      app_runtime.case_referrals,
      app_runtime.contents,
      app_runtime.content_review_logs,
      app_runtime.career_cards,
      app_runtime.content_collections,
      app_runtime.content_favorites,
      app_runtime.content_completions,
      app_runtime.content_feedbacks,
      app_runtime.ai_sessions,
      app_runtime.ai_messages,
      app_runtime.circles,
      app_runtime.circle_posts,
      app_runtime.circle_post_likes,
      app_runtime.circle_post_reports,
      app_runtime.circle_moderation_logs,
      app_runtime.growth_plans,
      app_runtime.plan_enrollments,
      app_runtime.plan_step_completions,
      app_runtime.micro_action_completions,
      app_runtime.activities,
      app_runtime.activity_signups,
      app_runtime.activity_witness_logs,
      app_runtime.appointment_slots,
      app_runtime.appointments,
      app_runtime.home_school_notes,
      app_runtime.home_school_note_replies,
      app_runtime.class_pushes,
      app_runtime.institutions,
      app_runtime.institution_review_logs,
      app_runtime.roster_import_batches,
      app_runtime.announcements,
      app_runtime.export_requests,
      app_runtime.export_approval_logs,
      app_runtime.access_grants,
      app_runtime.access_grant_review_logs,
      app_runtime.help_faqs,
      app_runtime.user_feedbacks,
      app_runtime.notifications,
      app_runtime.guardian_task_progress,
      app_runtime.tenant_registry,
      app_runtime.directory_orgs,
      app_runtime.directory_users,
      app_runtime.directory_students
      RESTART IDENTITY`);

    await client.query('BEGIN');
    const tid = 'tenant-demo';
    const tenantSeeds = [
      ['tn1', 'education', '演示市教育体育局', 'active', 3460, '2026-11-01', 1],
      ['tn2', 'school', '云岭演示中学', 'active', 1180, '2026-11-02', 2],
      ['tn3', 'school', '演示第二中学', 'active', 1024, '2026-11-02', 3],
      ['tn4', 'committee', '共青团演示市委', 'active', 0, '2026-11-05', 4],
      ['tn5', 'school', '演示乡镇中学', 'pending', 8, '2026-11-10', 5],
    ];
    for (const [tnId, tnType, tnName, tnStatus, tnCount, tnOpened, tnSort] of tenantSeeds) {
      await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [tnId]);
      await client.query(`INSERT INTO app_runtime.tenant_registry (tenant_code) VALUES ($1) ON CONFLICT (tenant_code) DO NOTHING`, [tnId]);
      await client.query(
        `INSERT INTO iam.tenant (id, type, name, status, student_count, opened_at, sort_order)
         VALUES ($1, $2, $3, $4, $5, $6::date, $7)
         ON CONFLICT (id) DO UPDATE SET
           type = EXCLUDED.type, name = EXCLUDED.name, status = EXCLUDED.status,
           student_count = EXCLUDED.student_count, opened_at = EXCLUDED.opened_at, sort_order = EXCLUDED.sort_order`,
        [tnId, tnType, tnName, tnStatus, tnCount, tnOpened, tnSort],
      );
    }

    await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [tid]);
    await client.query(`INSERT INTO app_runtime.tenant_registry (tenant_code) VALUES ($1) ON CONFLICT (tenant_code) DO NOTHING`, [tid]);

    await client.query(
      `INSERT INTO iam.tenant (id, type, name, status, student_count, opened_at, sort_order, config)
       VALUES ($1, 'education', '演示市教育体育局', 'active', 3460, DATE '2026-11-01', 0, '{"is_workspace_root": true}'::jsonb)
       ON CONFLICT (id) DO UPDATE SET
         student_count = EXCLUDED.student_count, opened_at = EXCLUDED.opened_at,
         sort_order = EXCLUDED.sort_order, config = iam.tenant.config || '{"is_workspace_root": true}'::jsonb`,
      [tid],
    );

    // 1. Safety rules (rr1-rr7)
    for (const r of fixtures.RISK_RULES) {
      await client.query(
        `INSERT INTO app_runtime.safety_rules (tenant_id, id, name, description, source, level, enabled, hits_30d, dismissed_30d)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         ON CONFLICT (tenant_id, id) DO UPDATE SET
           name = EXCLUDED.name, description = EXCLUDED.description, source = EXCLUDED.source,
           level = EXCLUDED.level, enabled = EXCLUDED.enabled, hits_30d = EXCLUDED.hits_30d, dismissed_30d = EXCLUDED.dismissed_30d`,
        [tid, r.id, r.name, r.description, r.source, r.level, r.enabled, r.hits_30d, r.dismissed_30d],
      );
    }

    // 2. Supervisions (sv1, sv2)
    for (const sv of fixtures.SUPERVISIONS) {
      await client.query(
        `INSERT INTO app_runtime.safety_supervisions (tenant_id, id, alert_id, school_name, kind, detail, reason, since, status)
         VALUES ($1, $2, NULL, $3, $4, $5, $5, $6::date, $7)`,
        [tid, sv.id, sv.school_name, sv.kind, sv.detail, sv.since, sv.status],
      );
    }

    // 3. Directory orgs (o-b, o-s1..o-s4, o-g7..o-g9, c1, c2, c-os4-1)
    const orgSeeds = [
      ['o-b', 'bureau', null, '演示市教育体育局', null, 3460, true, 1],
      ['o-s1', 'school', 'o-b', '云岭演示中学', 'YL2026', 1180, true, 2],
      ['o-g7', 'grade', 'o-s1', '七年级', null, 402, true, 3],
      ['o-g8', 'grade', 'o-s1', '八年级', null, 396, true, 4],
      ['c1', 'class', 'o-g8', '八年级（3）班', null, 36, true, 5],
      ['o-g9', 'grade', 'o-s1', '九年级', null, 382, true, 6],
      ['o-s2', 'school', 'o-b', '演示第二中学', 'YL2026-S2', 1024, true, 7],
      ['o-s3', 'school', 'o-b', '演示第三中学', 'YL2026-S3', 1248, true, 8],
      ['o-s4', 'school', 'o-b', '演示乡镇中学', 'YL2026-S4', 8, true, 9],
      ['c2', 'class', 'o-s2', '八年级（4）班', null, 35, false, 10],
      ['c-os4-1', 'class', 'o-s4', '八年级（1）班', null, 8, false, 11],
      ['c-os2-1', 'class', 'o-s2', '七年级（1）班', null, 12, false, 12],
      ['c-os3-1', 'class', 'o-s3', '九年级（2）班', null, 12, false, 13],
    ];
    for (const [id, type, parentId, name, code, count, inTree, order] of orgSeeds) {
      await client.query(
        `INSERT INTO app_runtime.directory_orgs (tenant_id, id, type, parent_id, name, code, student_count, in_tree, sort_order)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [tid, id, type, parentId, name, code, count, inTree, order],
      );
    }

    // 4. Directory users + credentials + activations + initial guardian link (parent01 -> s1)
    const demoPasswordHash = hashPassword(fixtures.DEMO_PASSWORD);
    const extraUsers = [
      {
        account: 'teacher02', id: 't5', name: '张老师', roles: ['head_teacher'], purposes: ['PUR-01', 'PUR-02'],
        tenant_id: tid, school_name: '演示第二中学', class_id: 'c2', class_name: '八年级（4）班',
      },
      {
        account: 'psy02', id: 't6', name: '林老师', roles: ['psychologist'], purposes: ['PUR-01', 'PUR-02'],
        tenant_id: tid, school_name: '演示第二中学',
      },
      {
        account: 'teacher03', id: 't7', name: '赵老师', roles: ['head_teacher'], purposes: ['PUR-01', 'PUR-02'],
        tenant_id: tid, school_name: '演示第三中学', class_id: 'c-os3-1', class_name: '九年级（2）班',
      },
      {
        account: 'inst02', id: 'i2', name: '陈主任', roles: ['institution'], purposes: ['PUR-02'],
        tenant_id: tid, institution_name: '演示心理咨询中心',
      },
    ];
    for (const u of [...fixtures.USERS, ...extraUsers]) {
      const schoolId =
        u.school_name === '演示第二中学'
          ? 'o-s2'
          : u.school_name === '演示第三中学'
            ? 'o-s3'
            : u.school_name
              ? 'o-s1'
              : null;
      await client.query(
        `INSERT INTO app_runtime.directory_users
           (tenant_id, id, account, name, roles, purposes, school_id, school_name, class_id, class_name, student_id, nickname, institution_name, status)
         VALUES ($1, $2, $3, $4, $5::text[], $6::text[], $7, $8, $9, $10, $11, $12, $13, 'active')`,
        [tid, u.id, u.account, u.name, u.roles, u.purposes, schoolId, u.school_name ?? null, u.class_id ?? null, u.class_name ?? null, u.student_id ?? null, u.nickname ?? null, u.institution_name ?? null],
      );
      await client.query(
        `INSERT INTO app_runtime.account_credentials (tenant_id, account, password_hash) VALUES ($1, $2, $3)`,
        [tid, u.account, demoPasswordHash],
      );
      if (!fixtures.UNACTIVATED.includes(u.account)) {
        await client.query(
          `INSERT INTO app_runtime.identity_accounts (tenant_id, account, activated_at) VALUES ($1, $2, now())`,
          [tid, u.account],
        );
      }
    }
    await client.query(
      `INSERT INTO app_runtime.guardian_links (tenant_id, guardian_account, student_id, status) VALUES ($1, 'parent01', 's1', 'active')`,
      [tid],
    );

    // 5. Directory students: 36 students in c1 (o-s1) + 8 students in c-os4-1 (o-s4 small-sample school)
    for (let i = 0; i < fixtures.STUDENT_NAMES.length; i += 1) {
      const sid = `s${i + 1}`;
      const snoLast4 = String(i + 1).padStart(4, '0');
      const fullSno = `G530402${snoLast4}`;
      const guardianPhone = `1380000${String(i).padStart(4, '0')}`;
      await client.query(
        `INSERT INTO app_runtime.directory_students
           (tenant_id, id, school_id, school_code, class_id, class_name, name, nickname, sno_last4, sno_hmac, guardian_phone_hmac, status)
         VALUES ($1, $2, 'o-s1', $3, $4, $5, $6, $7, $8, $9, $10, 'active')`,
        [
          tid, sid, fixtures.DEMO_SCHOOL_CODE, fixtures.CLASS_ID, fixtures.CLASS_NAME,
          fixtures.STUDENT_NAMES[i], fixtures.NICKNAMES[i] ?? `同学${i + 1}`,
          snoLast4, hmacLookup(tid, 'sno', fullSno), hmacLookup(tid, 'guardian_phone', guardianPhone),
        ],
      );
    }
    for (let j = 0; j < 8; j += 1) {
      const sid = `s-os4-${j + 1}`;
      const snoLast4 = String(1001 + j);
      const fullSno = `G530499${snoLast4}`;
      const guardianPhone = `1390000${String(1000 + j)}`;
      await client.query(
        `INSERT INTO app_runtime.directory_students
           (tenant_id, id, school_id, school_code, class_id, class_name, name, nickname, sno_last4, sno_hmac, guardian_phone_hmac, status)
         VALUES ($1, $2, 'o-s4', 'YL2026-S4', 'c-os4-1', '八年级（1）班', $3, $4, $5, $6, $7, 'active')`,
        [tid, sid, `乡镇生${j + 1}`, `山风${j + 1}`, snoLast4, hmacLookup(tid, 'sno', fullSno), hmacLookup(tid, 'guardian_phone', guardianPhone)],
      );
    }
    for (let k = 0; k < 12; k += 1) {
      const sid2 = `s-os2-${k + 1}`;
      const sno2 = String(2001 + k);
      await client.query(
        `INSERT INTO app_runtime.directory_students
           (tenant_id, id, school_id, school_code, class_id, class_name, name, nickname, sno_last4, sno_hmac, guardian_phone_hmac, status)
         VALUES ($1, $2, 'o-s2', 'YL2026-S2', 'c-os2-1', '七年级（1）班', $3, $4, $5, $6, $7, 'active')`,
        [tid, sid2, `二中生${k + 1}`, `松涛${k + 1}`, sno2, hmacLookup(tid, 'sno', `G530422${sno2}`), hmacLookup(tid, 'guardian_phone', `1370000${sno2}`)],
      );
      const sid3 = `s-os3-${k + 1}`;
      const sno3 = String(3001 + k);
      await client.query(
        `INSERT INTO app_runtime.directory_students
           (tenant_id, id, school_id, school_code, class_id, class_name, name, nickname, sno_last4, sno_hmac, guardian_phone_hmac, status)
         VALUES ($1, $2, 'o-s3', 'YL2026-S3', 'c-os3-1', '九年级（2）班', $3, $4, $5, $6, $7, 'active')`,
        [tid, sid3, `三中生${k + 1}`, `云杉${k + 1}`, sno3, hmacLookup(tid, 'sno', `G530433${sno3}`), hmacLookup(tid, 'guardian_phone', `1360000${sno3}`)],
      );
    }

    // 6. Seed notifications for demo users
    const DAY = 86_400_000, HOUR = 3_600_000, MIN = 60_000;
    const now = Date.now();
    const noticeSeeds = [
      ['n-seed-1', 's1', 'content', '李老师给全班推荐了一篇内容', '《考试时一紧张就大脑空白》：下周月考，考前可以看看这篇。', { page: 'content', id: 'lrn12' }, -1 * DAY],
      ['n-seed-2', 's1', 'activity', '扎染体验课后天开始', '周四 14:00，美术教室。记得穿不怕染色的旧衣服。', { page: 'activity', id: 'a04' }, -3 * HOUR],
      ['n-seed-3', 's1', 'circle', '有人回复了你', '“歪掉的云最好看。”', { page: 'circle', id: 'cr5' }, -14 * HOUR],
      ['n-seed-4', 'g1', 'note', '李老师发来一张沟通单', '青禾这周主动帮同学讲了一道数学题……', { page: 'notes' }, -1 * DAY],
      ['n-seed-5', 'g1', 'activity', '环湖健步走开始报名', '欢迎和孩子一起参加。校外活动需要您确认后才算报名成功。', { page: 'summary' }, -2 * DAY],
      ['n-seed-6', 't1', 'alert', '有一条需要你留意的提醒', '小满：连续 5 天心情偏低，另有 1 次课堂观察记录', { page: 'today', id: 'al1' }, -4 * HOUR],
      ['n-seed-7', 't1', 'note', '小满的家长回复了沟通单', '“他这几天确实睡得晚……”', { page: 'notes' }, -2 * DAY + 4 * HOUR],
      ['n-seed-8', 't2', 'appointment', '有同学预约了面谈', '晚风预约了明天 16:40 的时间，想聊“和同学的事”。', { page: 'appointments' }, -1 * DAY],
      ['n-seed-9', 't3', 'system', '有一条导出申请等你批准', '李老师申请导出“班级周报”。', { page: 'exports' }, -5 * HOUR],
      ['n-seed-10', 'e1', 'system', '有一条导出申请等你批准', '李老师申请导出“班级周报”。', { page: 'exports' }, -5 * HOUR],
      ['n-seed-11', 'o1', 'content', '有 3 条内容等待审核', '其中 1 条被机审拦截，需要人工复核。', { page: 'contents' }, -3 * HOUR],
      ['n-seed-12', 'i1', 'system', '欢迎使用协作端', '学校发来转介时，会出现在“转介收件箱”。', { page: 'referrals' }, -6 * DAY],
    ];
    for (const [id, uid, kind, title, body, link, offset] of noticeSeeds) {
      await client.query(
        `INSERT INTO app_runtime.notifications (tenant_id, id, user_id, kind, title, body, link, read, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, false, $8::timestamptz)`,
        [tid, id, uid, kind, title, body, JSON.stringify(link), new Date(now + offset).toISOString()],
      );
    }

    // 7. Seed s1 Growth Passport & Passport Records (encrypted reflection, real witness)
    await client.query(
      `INSERT INTO app_runtime.growth_passports (tenant_id, student_id, strengths, messages)
       VALUES ($1, 's1', $2::jsonb, $3::jsonb)`,
      [tid, JSON.stringify(fixtures.PASSPORT.strengths), JSON.stringify(fixtures.PASSPORT.messages)],
    );
    for (const rec of fixtures.PASSPORT.records) {
      const enc = rec.reflection
        ? encryptEnvelope('passport', rec.reflection, {
            tenantId: tid, table: 'app_runtime.passport_records', recordId: rec.id, subjectId: 's1', field: 'reflection',
          })
        : null;
      await client.query(
        `INSERT INTO app_runtime.passport_records
           (tenant_id, id, student_id, edu, title, witness, source, source_ref_id, reflection_ciphertext, reflection_iv, reflection_tag, key_version, recorded_on)
         VALUES ($1, $2, 's1', $3, $4, $5, $6, $7, $8, $9, $10, 1, $11::date)`,
        [tid, rec.id, rec.edu, rec.title, rec.witness ?? null, rec.source ?? 'self', `seed:${rec.id}`, enc?.ciphertext ?? null, enc?.iv ?? null, enc?.tag ?? null, rec.date],
      );
    }

    // 8. Seed past 6 days check-ins (d = 6..1, never d = 0 so today_check_in starts null)
    const pattern = ['good', 'great', 'okay', 'good', 'low', 'good', 'great', 'good', 'okay'];
    for (let i = 0; i < fixtures.STUDENT_NAMES.length; i += 1) {
      const sid = `s${i + 1}`;
      for (let d = 6; d >= 1; d -= 1) {
        if ((i * 5 + d * 3) % 7 < 2 && sid !== 's3') continue;
        const mood = sid === 's3' ? (d <= 5 ? (d % 2 ? 'low' : 'hard') : 'okay') : pattern[(i * 3 + d * 2) % pattern.length];
        const cid = `ci-seed-${sid}-d${d}`;
        const createdAt = new Date(now - d * DAY + (i % 5) * HOUR).toISOString();
        await client.query(
          `INSERT INTO app_runtime.check_ins (id, tenant_id, account, student_id, mood, created_at, key_version)
           VALUES ($1, $2, $3, $4, $5, $6::timestamptz, 1)`,
          [cid, tid, sid === 's1' ? 'student01' : sid === 's2' ? 'student02' : `seed-${sid}`, sid, mood, createdAt],
        );
      }
    }

    // 9. Seed Assessment Instruments & Seed Sessions (as-seed1..5 + ins1 >=10 cohort for K-anonymity contrast)
    for (const ins of fixtures.INSTRUMENTS) {
      await client.query(
        `INSERT INTO app_runtime.assessment_instruments (id, tenant_id, code, name, kind, minutes, item_count, key_version)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 1)`,
        [ins.id, tid, ins.code, ins.name, ins.kind, ins.minutes, ins.items.length],
      );
    }
    const seedSessions = [
      ['as-seed1', 's1', 'ins1', '成长状态小问卷', 'development', '最近状态挺稳的', false, 5, 17],
      ['as-seed2', 's3', 'ins2', '睡眠与压力小问卷', 'screening', '最近有些不容易', true, 3, 13],
      ['as-seed3', 's7', 'ins4', '学习习惯小问卷', 'development', '最近状态挺稳的', false, 6, 19],
      ['as-seed4', 's15', 'ins6', '考试心情小问卷', 'screening', '最近有些不容易', true, 2, 12],
      ['as-seed5', 's21', 'ins5', '和同学相处小问卷', 'development', '最近状态挺稳的', false, 8, 16],
    ];
    for (let k = 2; k <= 12; k += 1) {
      const talk = k % 5 === 0;
      seedSessions.push([`as-seed-ins1-${k}`, `s${k}`, 'ins1', '成长状态小问卷', 'development', talk ? '最近有些不容易' : '最近状态挺稳的', talk, 4, talk ? 9 : 18]);
    }
    for (const [sessionId, studentId, insId, insName, kind, headline, talk, daysAgo, rawScore] of seedSessions) {
      const createdAt = new Date(now - daysAgo * DAY).toISOString();
      const ins = fixtures.INSTRUMENTS.find((x) => x.id === insId);
      const reportObj = {
        session_id: sessionId,
        instrument_name: insName,
        kind,
        headline,
        description: talk ? '这段时间你可能压着一些事。可以找信任的人聊聊。' : '你在这方面找到了自己的节奏，保持现在的做法就很好。',
        strengths: ['愿意认真照顾自己'],
        suggestions: talk ? ['今晚试试睡前三分钟放松', '找一个你信任的人说说最近的事'] : ['保持现在的作息', '给自己留一点休息时间'],
        disclaimer: ins?.disclaimer || '结果仅供参考，不是诊断。',
        suggest_talk: talk,
        raw_score: rawScore,
        created_at: createdAt,
      };
      const aadBase = { tenantId: tid, table: 'app_runtime.assessment_sessions', recordId: sessionId, subjectId: studentId };
      const ansEnc = encryptEnvelope('assessment', JSON.stringify([]), { ...aadBase, field: 'answers' });
      const scoreEnc = encryptEnvelope('assessment', String(rawScore), { ...aadBase, field: 'score' });
      const repEnc = encryptEnvelope('assessment', JSON.stringify(reportObj), { ...aadBase, field: 'report' });
      await client.query(
        `INSERT INTO app_runtime.assessment_sessions
           (id, tenant_id, student_id, instrument_id, submitted, submitted_at, suggest_talk, headline,
            answers_ciphertext, answers_iv, answers_tag,
            score_ciphertext, score_iv, score_tag,
            report_ciphertext, report_iv, report_tag, key_version, created_at)
         VALUES ($1, $2, $3, $4, true, $5::timestamptz, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, 1, $5::timestamptz)`,
        [
          sessionId, tid, studentId, insId, createdAt, talk, headline,
          ansEnc.ciphertext, ansEnc.iv, ansEnc.tag,
          scoreEnc.ciphertext, scoreEnc.iv, scoreEnc.tag,
          repEnc.ciphertext, repEnc.iv, repEnc.tag,
        ],
      );
    }

    // 10. Seed Cases, Interventions & Referrals (all sensitive fields encrypted via CryptoEnvelopeService)
    const reviewDate = new Date(now - 11 * DAY).toISOString().slice(0, 10);
    const ca1CreatedAt = new Date(now - 3 * DAY + HOUR).toISOString();
    const ca1UpdatedAt = new Date(now - 1 * DAY).toISOString();
    const ca1SummaryEnc = encryptEnvelope(
      'cases_referrals',
      JSON.stringify({
        plan: {
          goal: '两周内恢复规律作息，能和同桌正常相处',
          owner: '周老师（主责）、李老师（日常观察）',
          frequency: '每周一次面谈，班主任每日留意',
          review_at: reviewDate,
        },
      }),
      { tenantId: tid, table: 'app_runtime.cases', recordId: 'ca1', subjectId: 's5', field: 'summary' },
    );
    await client.query(
      `INSERT INTO app_runtime.cases
         (tenant_id, id, case_no, student_id, school_id, class_id, alert_id, level, status, owner_id, owner_name,
          guardian_informed, version, summary_ciphertext, summary_iv, summary_tag, key_version, created_at, updated_at)
       VALUES ($1, 'ca1', 'YL-2026-0001', 's5', 'o-s1', $2, 'al2', 'L2', 'following', 't2', '周老师',
               true, 1, $3, $4, $5, 1, $6::timestamptz, $7::timestamptz)`,
      [tid, fixtures.CLASS_ID, ca1SummaryEnc.ciphertext, ca1SummaryEnc.iv, ca1SummaryEnc.tag, ca1CreatedAt, ca1UpdatedAt],
    );

    const ca1Entries = [
      ['ev1', 'created', null, '建立个案', 't2', 'psychologist', '周老师', '由班主任谈话记录转入', new Date(now - 3 * DAY + HOUR).toISOString()],
      ['ev2', 'status', null, '进入跟进中', 't2', 'psychologist', '周老师', '已制定支持计划，已告知监护人', new Date(now - 3 * DAY + 90 * MIN).toISOString()],
      ['ev3', 'intervention', 'counseling', '面谈辅导', 't2', 'psychologist', '周老师', '愿意表达，主要困扰是睡眠和同伴关系。约定睡前不看手机。', ca1UpdatedAt],
    ];
    for (const [evId, entryType, intType, title, actorId, actorRole, actorName, noteText, atIso] of ca1Entries) {
      const noteEnc = encryptEnvelope('cases_referrals', noteText, {
        tenantId: tid,
        table: 'app_runtime.case_interventions',
        recordId: evId,
        subjectId: 's5',
        field: 'note',
      });
      await client.query(
        `INSERT INTO app_runtime.case_interventions
           (tenant_id, id, case_id, student_id, entry_type, intervention_type, title, actor_id, actor_role, actor_name,
            note_ciphertext, note_iv, note_tag, key_version, created_at)
         VALUES ($1, $2, 'ca1', 's5', $3, $4, $5, $6, $7, $8, $9, $10, $11, 1, $12::timestamptz)`,
        [tid, evId, entryType, intType, title, actorId, actorRole, actorName, noteEnc.ciphertext, noteEnc.iv, noteEnc.tag, atIso],
      );
    }

    // Seed historical closed case ca2 + completed referral rf1 (encrypted package + feedback)
    const ca2CreatedAt = new Date(now - 14 * DAY).toISOString();
    const ca2ClosedAt = new Date(now - 8 * DAY).toISOString();
    const ca2SummaryEnc = encryptEnvelope(
      'cases_referrals',
      JSON.stringify({
        plan: {
          goal: '缓解考前紧张与入睡困难',
          owner: '周老师',
          frequency: '每周一次',
          review_at: new Date(now - 9 * DAY).toISOString().slice(0, 10),
        },
      }),
      { tenantId: tid, table: 'app_runtime.cases', recordId: 'ca2', subjectId: 's12', field: 'summary' },
    );
    const ca2CloseEnc = encryptEnvelope('cases_referrals', '已完成支持闭环并恢复正常作息，转为日常观察。', {
      tenantId: tid,
      table: 'app_runtime.cases',
      recordId: 'ca2',
      subjectId: 's12',
      field: 'close_summary',
    });
    await client.query(
      `INSERT INTO app_runtime.cases
         (tenant_id, id, case_no, student_id, school_id, class_id, level, status, owner_id, owner_name,
          guardian_informed, version, summary_ciphertext, summary_iv, summary_tag,
          close_summary_ciphertext, close_summary_iv, close_summary_tag, key_version, created_at, updated_at)
       VALUES ($1, 'ca2', 'YL-2026-0002', 's12', 'o-s1', $2, 'L2', 'closed', 't2', '周老师',
               true, 4, $3, $4, $5, $6, $7, $8, 1, $9::timestamptz, $10::timestamptz)`,
      [
        tid, fixtures.CLASS_ID,
        ca2SummaryEnc.ciphertext, ca2SummaryEnc.iv, ca2SummaryEnc.tag,
        ca2CloseEnc.ciphertext, ca2CloseEnc.iv, ca2CloseEnc.tag,
        ca2CreatedAt, ca2ClosedAt,
      ],
    );
    const rf1CreatedAt = new Date(now - 12 * DAY).toISOString();
    const rf1ExpiresAt = new Date(now - 5 * DAY).toISOString();
    const rf1PkgEnc = encryptEnvelope(
      'cases_referrals',
      JSON.stringify({
        reason: '建议睡眠门诊做非药物作息评估',
        done_interventions: ['面谈辅导', '家庭沟通'],
      }),
      { tenantId: tid, table: 'app_runtime.case_referrals', recordId: 'rf1', subjectId: 's12', field: 'package' },
    );
    const rf1FbEnc = encryptEnvelope(
      'cases_referrals',
      JSON.stringify({
        visited: true,
        advice: '已完成睡眠卫生指导，建议学校维持日常关怀即可。',
      }),
      { tenantId: tid, table: 'app_runtime.case_referrals', recordId: 'rf1', subjectId: 's12', field: 'feedback' },
    );
    await client.query(
      `INSERT INTO app_runtime.case_referrals
         (tenant_id, id, case_id, case_no, student_id, level, institution_id, institution_name, status, version,
          expires_at, package_ciphertext, package_iv, package_tag,
          feedback_ciphertext, feedback_iv, feedback_tag, key_version, created_at, updated_at)
       VALUES ($1, 'rf1', 'ca2', 'YL-2026-0002', 's12', 'L2', 'in1', '演示区妇幼保健院临床心理科', 'feedback_received', 3,
               $2::timestamptz, $3, $4, $5, $6, $7, $8, 1, $9::timestamptz, $10::timestamptz)`,
      [
        tid, rf1ExpiresAt,
        rf1PkgEnc.ciphertext, rf1PkgEnc.iv, rf1PkgEnc.tag,
        rf1FbEnc.ciphertext, rf1FbEnc.iv, rf1FbEnc.tag,
        rf1CreatedAt, ca2ClosedAt,
      ],
    );

    // 11. Seed Contents, Review Logs, Career Cards, Collections & Initial Student Interactions (never touch cnt.content_source / cnt.content_discovery)
    for (let idx = 0; idx < fixtures.CONTENTS.length; idx += 1) {
      const c = fixtures.CONTENTS[idx];
      const createdAt = c.published_at || new Date(now - (idx + 1) * HOUR).toISOString();
      await client.query(
        `INSERT INTO app_runtime.contents
           (tenant_id, id, channel, type, title, summary, body, cover_url, video_url, duration, minutes,
            source, author, license, age_label, status, tags, takeaways, reviewed_by, published_at,
            version, sort_order, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11,
                 $12, $13, $14, $15, $16, $17::text[], $18::text[], $19, $20::timestamptz,
                 1, $21, $22::timestamptz, $22::timestamptz)
         ON CONFLICT (tenant_id, id) DO UPDATE SET
           channel = EXCLUDED.channel, type = EXCLUDED.type, title = EXCLUDED.title,
           summary = EXCLUDED.summary, body = EXCLUDED.body, cover_url = EXCLUDED.cover_url,
           video_url = EXCLUDED.video_url, duration = EXCLUDED.duration, minutes = EXCLUDED.minutes,
           source = EXCLUDED.source, author = EXCLUDED.author, license = EXCLUDED.license,
           age_label = EXCLUDED.age_label, status = EXCLUDED.status, tags = EXCLUDED.tags,
           takeaways = EXCLUDED.takeaways, reviewed_by = EXCLUDED.reviewed_by,
           published_at = EXCLUDED.published_at, version = 1, sort_order = EXCLUDED.sort_order,
           updated_at = EXCLUDED.updated_at`,
        [
          tid,
          c.id,
          c.channel,
          c.type,
          c.title,
          c.summary ?? '',
          c.body,
          c.cover_url ?? null,
          c.video_url ?? null,
          c.duration ?? null,
          c.minutes,
          c.source,
          c.author,
          c.license,
          c.age_label ?? '初中—高中',
          c.status,
          c.tags ?? [],
          c.takeaways ?? [],
          c.reviewed_by ?? null,
          c.published_at ?? null,
          idx + 1,
          createdAt,
        ],
      );
    }

    const reviewSeeds = [
      ['crl-seed-1', 'ct11', 'ai', 'pass', null, 'AI 机审', null, new Date(now - 5 * HOUR).toISOString()],
      ['crl-seed-2', 'ct12', 'ai', 'pass', null, 'AI 机审', null, new Date(now - 2 * DAY).toISOString()],
      ['crl-seed-3', 'ct12', 'team', 'pass', 'o1', '平台运营', null, new Date(now - 1 * DAY).toISOString()],
      ['crl-seed-4', 'ct13', 'ai', 'reject', null, 'AI 机审', '缺少授权证明', new Date(now - 3 * HOUR).toISOString()],
    ];
    for (const [rid, cid, stage, res, revId, revName, reason, atIso] of reviewSeeds) {
      await client.query(
        `INSERT INTO app_runtime.content_review_logs
           (tenant_id, id, content_id, stage, result, reviewer_id, reviewer_name, reason, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::timestamptz)
         ON CONFLICT (tenant_id, id) DO NOTHING`,
        [tid, rid, cid, stage, res, revId, revName, reason, atIso],
      );
    }

    for (let idx = 0; idx < fixtures.CAREER_CARDS.length; idx += 1) {
      const cc = fixtures.CAREER_CARDS[idx];
      await client.query(
        `INSERT INTO app_runtime.career_cards
           (tenant_id, id, type, title, tagline, region, sections, source, updated_at, sort_order)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10)
         ON CONFLICT (tenant_id, id) DO UPDATE SET
           type = EXCLUDED.type, title = EXCLUDED.title, tagline = EXCLUDED.tagline,
           region = EXCLUDED.region, sections = EXCLUDED.sections, source = EXCLUDED.source,
           updated_at = EXCLUDED.updated_at, sort_order = EXCLUDED.sort_order`,
        [tid, cc.id, cc.type, cc.title, cc.tagline, cc.region, JSON.stringify(cc.sections ?? []), cc.source, cc.updated_at, idx + 1],
      );
    }

    for (let idx = 0; idx < fixtures.COLLECTIONS.length; idx += 1) {
      const col = fixtures.COLLECTIONS[idx];
      await client.query(
        `INSERT INTO app_runtime.content_collections
           (tenant_id, id, title, intro, channel, content_ids, sort_order)
         VALUES ($1, $2, $3, $4, $5, $6::text[], $7)
         ON CONFLICT (tenant_id, id) DO UPDATE SET
           title = EXCLUDED.title, intro = EXCLUDED.intro, channel = EXCLUDED.channel,
           content_ids = EXCLUDED.content_ids, sort_order = EXCLUDED.sort_order`,
        [tid, col.id, col.title, col.intro, col.channel, col.ids ?? [], idx + 1],
      );
    }

    for (const favId of ['psy14', 'lrn01', 'car01']) {
      await client.query(
        `INSERT INTO app_runtime.content_favorites (tenant_id, user_id, content_id)
         VALUES ($1, 's1', $2)
         ON CONFLICT (tenant_id, user_id, content_id) DO NOTHING`,
        [tid, favId],
      );
    }
    for (const doneId of ['ct1', 'psy14', 'lrn01']) {
      await client.query(
        `INSERT INTO app_runtime.content_completions (tenant_id, user_id, content_id)
         VALUES ($1, 's1', $2)
         ON CONFLICT (tenant_id, user_id, content_id) DO NOTHING`,
        [tid, doneId],
      );
    }

    // 12. Seed Growth Circles & Initial Posts (preserve cnt.content_source & cnt.content_discovery untouched)
    for (let idx = 0; idx < fixtures.CIRCLES.length; idx += 1) {
      const cr = fixtures.CIRCLES[idx];
      const classId = cr.type === 'class' ? fixtures.CLASS_ID : null;
      await client.query(
        `INSERT INTO app_runtime.circles
           (tenant_id, id, type, name, intro, class_id, member_count, rules, sort_order)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::text[], $9)
         ON CONFLICT (tenant_id, id) DO UPDATE SET
           type = EXCLUDED.type, name = EXCLUDED.name, intro = EXCLUDED.intro,
           class_id = EXCLUDED.class_id, member_count = EXCLUDED.member_count,
           rules = EXCLUDED.rules, sort_order = EXCLUDED.sort_order`,
        [tid, cr.id, cr.type, cr.name, cr.intro, classId, cr.member_count, cr.rules ?? [], idx + 1],
      );
    }

    const resolvePostAuthor = (who) => {
      if (typeof who === 'number') {
        return {
          id: `s${who + 1}`,
          nickname: fixtures.NICKNAMES[who] ?? `同学${who + 1}`,
          seed: who,
          teacher: false,
        };
      }
      const staff = fixtures.STAFF_AUTHORS[who] ?? { name: String(who), seed: 0 };
      return { id: String(who), nickname: staff.name, seed: staff.seed, teacher: true };
    };

    for (let i = 0; i < fixtures.POSTS.length; i += 1) {
      const [circleId, who, content, hoursAgo, replies] = fixtures.POSTS[i];
      const author = resolvePostAuthor(who);
      const pid = `p${i + 1}`;
      const createdAt = new Date(now - hoursAgo * HOUR).toISOString();
      const baseLikes = (i * 7 + 3) % 23;
      await client.query(
        `INSERT INTO app_runtime.circle_posts
           (tenant_id, id, circle_id, parent_id, author_id, nickname, avatar_seed, is_teacher,
            content, status, moderation_why, report_reason, likes_count, version, created_at, updated_at)
         VALUES ($1, $2, $3, NULL, $4, $5, $6, $7, $8, 'published', NULL, NULL, $9, 1, $10::timestamptz, $10::timestamptz)
         ON CONFLICT (tenant_id, id) DO UPDATE SET
           circle_id = EXCLUDED.circle_id, parent_id = NULL, author_id = EXCLUDED.author_id,
           nickname = EXCLUDED.nickname, avatar_seed = EXCLUDED.avatar_seed, is_teacher = EXCLUDED.is_teacher,
           content = EXCLUDED.content, status = 'published', moderation_why = NULL, report_reason = NULL,
           likes_count = EXCLUDED.likes_count, version = 1, created_at = EXCLUDED.created_at, updated_at = EXCLUDED.updated_at`,
        [tid, pid, circleId, author.id, author.nickname, author.seed, author.teacher, content, baseLikes, createdAt],
      );
      const replyList = replies ?? [];
      for (let j = 0; j < replyList.length; j += 1) {
        const [rWho, rText] = replyList[j];
        const rAuthor = resolvePostAuthor(rWho);
        const rid = `${pid}r${j + 1}`;
        const replyAt = new Date(now - hoursAgo * HOUR + (j + 1) * 25 * MIN).toISOString();
        await client.query(
          `INSERT INTO app_runtime.circle_posts
             (tenant_id, id, circle_id, parent_id, author_id, nickname, avatar_seed, is_teacher,
              content, status, moderation_why, report_reason, likes_count, version, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'published', NULL, NULL, 0, 1, $10::timestamptz, $10::timestamptz)
           ON CONFLICT (tenant_id, id) DO UPDATE SET
             circle_id = EXCLUDED.circle_id, parent_id = EXCLUDED.parent_id, author_id = EXCLUDED.author_id,
             nickname = EXCLUDED.nickname, avatar_seed = EXCLUDED.avatar_seed, is_teacher = EXCLUDED.is_teacher,
             content = EXCLUDED.content, status = 'published', moderation_why = NULL, report_reason = NULL,
             likes_count = 0, version = 1, created_at = EXCLUDED.created_at, updated_at = EXCLUDED.updated_at`,
          [tid, rid, circleId, pid, rAuthor.id, rAuthor.nickname, rAuthor.seed, rAuthor.teacher, rText, replyAt],
        );
      }
    }

    const pm1At = new Date(now - 50 * MIN).toISOString();
    const pm2At = new Date(now - 90 * MIN).toISOString();
    await client.query(
      `INSERT INTO app_runtime.circle_posts
         (tenant_id, id, circle_id, parent_id, author_id, nickname, avatar_seed, is_teacher,
          content, status, moderation_why, report_reason, likes_count, version, created_at, updated_at)
       VALUES ($1, 'pm1', 'cr2', NULL, 's10', $2, 9, false,
               '我整理了一份物理公式小抄，想要的同学可以在这里说一声。', 'pending_review', 'new_user', NULL, 0, 1, $3::timestamptz, $3::timestamptz)
       ON CONFLICT (tenant_id, id) DO UPDATE SET
         status = 'pending_review', moderation_why = 'new_user', report_reason = NULL,
         likes_count = 0, version = 1, created_at = EXCLUDED.created_at, updated_at = EXCLUDED.updated_at`,
      [tid, fixtures.NICKNAMES[9] ?? '同学10', pm1At],
    );
    await client.query(
      `INSERT INTO app_runtime.circle_posts
         (tenant_id, id, circle_id, parent_id, author_id, nickname, avatar_seed, is_teacher,
          content, status, moderation_why, report_reason, likes_count, version, created_at, updated_at)
       VALUES ($1, 'pm2', 'cr2', NULL, 's11', $2, 10, false,
               '某某班那个谁真的很讨厌，大家别理他。', 'published', 'reported', 'bullying', 0, 1, $3::timestamptz, $3::timestamptz)
       ON CONFLICT (tenant_id, id) DO UPDATE SET
         status = 'published', moderation_why = 'reported', report_reason = 'bullying',
         likes_count = 0, version = 1, created_at = EXCLUDED.created_at, updated_at = EXCLUDED.updated_at`,
      [tid, fixtures.NICKNAMES[10] ?? '同学11', pm2At],
    );
    await client.query(
      `INSERT INTO app_runtime.circle_post_reports (tenant_id, id, post_id, reporter_id, reason, created_at)
       VALUES ($1, 'cpr-seed-pm2', 'pm2', 's3', 'bullying', $2::timestamptz)
       ON CONFLICT (tenant_id, id) DO NOTHING`,
      [tid, pm2At],
    );

    // 13. Seed Growth Plans, Initial Enrollment (s1 -> pl1 days 1..3), Activities & Encrypted Activity Signups (preserve cnt.* untouched)
    for (let idx = 0; idx < fixtures.PLANS.length; idx += 1) {
      const pl = fixtures.PLANS[idx];
      const stepsJson = pl.steps.map(([title, action, content_id], sIdx) => ({
        day: sIdx + 1,
        title,
        action,
        ...(content_id ? { content_id } : {}),
      }));
      await client.query(
        `INSERT INTO app_runtime.growth_plans
           (tenant_id, id, title, intro, channel, minutes_per_day, base_joined_count, steps, sort_order)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9)
         ON CONFLICT (tenant_id, id) DO UPDATE SET
           title = EXCLUDED.title, intro = EXCLUDED.intro, channel = EXCLUDED.channel,
           minutes_per_day = EXCLUDED.minutes_per_day, base_joined_count = EXCLUDED.base_joined_count,
           steps = EXCLUDED.steps, sort_order = EXCLUDED.sort_order`,
        [tid, pl.id, pl.title, pl.intro, pl.channel, pl.minutes_per_day, pl.joined_count, JSON.stringify(stepsJson), idx + 1],
      );
    }

    await client.query(
      `INSERT INTO app_runtime.plan_enrollments (tenant_id, user_id, plan_id, student_id, joined_at, updated_at)
       VALUES ($1, 's1', 'pl1', 's1', now() - interval '3 days', now() - interval '1 day')
       ON CONFLICT (tenant_id, user_id, plan_id) DO NOTHING`,
      [tid],
    );
    for (const stepDay of [1, 2, 3]) {
      await client.query(
        `INSERT INTO app_runtime.plan_step_completions (tenant_id, user_id, plan_id, step_day, completed_on, created_at)
         VALUES ($1, 's1', 'pl1', $2, CURRENT_DATE - $3::int, now() - ($3::text || ' days')::interval)
         ON CONFLICT (tenant_id, user_id, plan_id, step_day) DO NOTHING`,
        [tid, stepDay, 4 - stepDay],
      );
    }

    const activitySeedSignups = new Map();
    const addSeedSignup = (aid, sid, status, witnessed, reflection) => {
      if (!activitySeedSignups.has(aid)) activitySeedSignups.set(aid, []);
      activitySeedSignups.get(aid).push({ sid, status, witnessed, reflection });
    };
    addSeedSignup('a04', 's1', 'signed', false, null);
    addSeedSignup('a13', 's1', 'checked_in', false, null);
    addSeedSignup('a15', 's1', 'reflected', true, '把书按颜色排完才发现应该按类别排，又重排了一遍。');
    for (const s of ['s2', 's4', 's6', 's9', 's12', 's17', 's20']) {
      addSeedSignup('a01', s, 'signed', false, null);
    }
    for (const s of ['s2', 's7', 's8', 's13', 's16', 's23']) {
      addSeedSignup('a02', s, 'signed', false, null);
    }
    const a15Peers = [
      ['s4', 'reflected', true, '原来班里有这么多我没看过的书。'],
      ['s8', 'reflected', false, '修了三本掉页的书，胶水粘了一手。'],
      ['s11', 'reflected', false, '登记的时候发现少了两本，后来在讲台下面找到了。'],
      ['s19', 'checked_in', false, null],
    ];
    for (const [s, st, wit, refl] of a15Peers) {
      addSeedSignup('a15', s, st, wit, refl);
    }

    for (const a of fixtures.ACTIVITIES) {
      const startBase = now + a.day * DAY;
      const startAt = new Date(new Date(startBase).setHours(a.hour, 0, 0, 0));
      const endAt = new Date(startAt.getTime() + a.hours * HOUR);
      const ownerRoles =
        a.organizer_type === 'school'
          ? ['head_teacher', 'psychologist']
          : a.organizer_type === 'committee'
            ? ['committee']
            : ['committee', 'community'];
      const schoolId = a.organizer_type === 'school' ? 'o-s1' : null;
      const classId = a.id === 'a15' || a.id === 'a16' ? fixtures.CLASS_ID : null;
      const seededRows = activitySeedSignups.get(a.id) ?? [];

      await client.query(
        `INSERT INTO app_runtime.activities
           (tenant_id, id, school_id, class_id, creator_id, edu, title, organizer, organizer_type, owner_roles,
            place, start_at, end_at, capacity, base_signed, signup_count, audience, intro, schedule, bring,
            safety, check_in_code, cancelled, version)
         VALUES ($1, $2, $3, $4, NULL, $5, $6, $7, $8, $9::text[],
                 $10, $11::timestamptz, $12::timestamptz, $13, $14, $15, $16, $17, $18::text[], $19::text[],
                 $20, $21, false, 1)
         ON CONFLICT (tenant_id, id) DO UPDATE SET
           school_id = EXCLUDED.school_id, class_id = EXCLUDED.class_id, edu = EXCLUDED.edu,
           title = EXCLUDED.title, organizer = EXCLUDED.organizer, organizer_type = EXCLUDED.organizer_type,
           owner_roles = EXCLUDED.owner_roles, place = EXCLUDED.place, start_at = EXCLUDED.start_at,
           end_at = EXCLUDED.end_at, capacity = EXCLUDED.capacity, base_signed = EXCLUDED.base_signed,
           signup_count = EXCLUDED.signup_count, audience = EXCLUDED.audience, intro = EXCLUDED.intro,
           schedule = EXCLUDED.schedule, bring = EXCLUDED.bring, safety = EXCLUDED.safety,
           check_in_code = EXCLUDED.check_in_code, cancelled = false, version = 1`,
        [
          tid,
          a.id,
          schoolId,
          classId,
          a.edu,
          a.title,
          a.organizer,
          a.organizer_type,
          ownerRoles,
          a.place,
          startAt.toISOString(),
          endAt.toISOString(),
          a.capacity,
          a.signed,
          seededRows.length,
          a.audience,
          a.intro,
          a.schedule ?? [],
          a.bring ?? [],
          a.safety,
          a.code,
        ],
      );

      for (const item of seededRows) {
        const sigId = `asig-seed-${a.id}-${item.sid}`;
        const enc = item.reflection
          ? encryptEnvelope('plans_activities', item.reflection, {
              tenantId: tid,
              table: 'app_runtime.activity_signups',
              recordId: sigId,
              subjectId: item.sid,
              field: 'reflection',
            })
          : null;
        await client.query(
          `INSERT INTO app_runtime.activity_signups
             (tenant_id, id, activity_id, student_id, status, witnessed, witnessed_by, witnessed_at,
              reflection_ciphertext, reflection_iv, reflection_tag, key_version)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 1)
           ON CONFLICT (tenant_id, activity_id, student_id) DO UPDATE SET
             status = EXCLUDED.status, witnessed = EXCLUDED.witnessed,
             witnessed_by = EXCLUDED.witnessed_by, witnessed_at = EXCLUDED.witnessed_at,
             reflection_ciphertext = EXCLUDED.reflection_ciphertext,
             reflection_iv = EXCLUDED.reflection_iv, reflection_tag = EXCLUDED.reflection_tag,
             key_version = EXCLUDED.key_version`,
          [
            tid,
            sigId,
            a.id,
            item.sid,
            item.status,
            item.witnessed,
            item.witnessed ? 't1' : null,
            item.witnessed ? new Date(now - 4 * DAY).toISOString() : null,
            enc?.ciphertext ?? null,
            enc?.iv ?? null,
            enc?.tag ?? null,
          ],
        );
      }
    }

    // 14. Seed Safety Observations (ob1..ob3, encrypted via safety_alerts + AAD) for followUps & studentCard
    const observationSeeds = [
      ['ob1', 's3', 'break', ['emotion', 'study'], '课间一个人坐在座位上，作业连续三天晚交。', 'talk_again', '李老师', new Date(now - 2 * DAY).toISOString()],
      ['ob2', 's5', 'after_class', ['emotion', 'relationship'], '和同桌起了冲突后两天没说话，自述晚上睡不好。', 'refer_psychologist', '李老师', new Date(now - 3 * DAY).toISOString()],
      ['ob3', 's12', 'break', ['study'], '最近数学作业正确率明显提高，主动来问了两次题。', 'keep_watching', '李老师', new Date(now - 4 * DAY).toISOString()],
    ];
    for (const [obId, sid, scene, dims, noteText, nextStep, tName, atIso] of observationSeeds) {
      const obEnc = encryptEnvelope('safety_alerts', noteText, {
        tenantId: tid,
        table: 'app_runtime.safety_observations',
        recordId: obId,
        subjectId: sid,
        field: 'note',
      });
      await client.query(
        `INSERT INTO app_runtime.safety_observations
           (tenant_id, id, student_id, scene, dimensions, note_ciphertext, note_iv, note_tag, key_version, next_step, teacher_name, created_at)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, 1, $9, $10, $11::timestamptz)
         ON CONFLICT (tenant_id, id) DO UPDATE SET
           student_id = EXCLUDED.student_id, scene = EXCLUDED.scene, dimensions = EXCLUDED.dimensions,
           note_ciphertext = EXCLUDED.note_ciphertext, note_iv = EXCLUDED.note_iv, note_tag = EXCLUDED.note_tag,
           key_version = 1, next_step = EXCLUDED.next_step, teacher_name = EXCLUDED.teacher_name, created_at = EXCLUDED.created_at`,
        [tid, obId, sid, scene, JSON.stringify(dims), obEnc.ciphertext, obEnc.iv, obEnc.tag, nextStep, tName, atIso],
      );
    }

    // 15. Seed Stage 9 Appointments, Home-School Notes & Class Pushes (zero plaintext sensitive columns; preserve cnt.*)
    const slotSeeds = [];
    for (let d = 1; slotSeeds.length < 8; d += 1) {
      const day = new Date(now + d * DAY);
      if (day.getDay() === 0 || day.getDay() === 6) continue;
      const dateStr = day.toISOString().slice(0, 10);
      for (const slotTime of ['12:30—13:00', '16:40—17:10']) {
        slotSeeds.push({
          id: `sl${slotSeeds.length + 1}`,
          schoolId: 'o-s1',
          counselorId: 't2',
          counselorName: '周老师',
          slotDate: dateStr,
          slotTime,
          place: '综合楼二楼 心理辅导室',
          available: slotSeeds.length !== 1,
        });
      }
    }
    slotSeeds.push({
      id: 'sl-os2-1',
      schoolId: 'o-s2',
      counselorId: 't6',
      counselorName: '林老师',
      slotDate: slotSeeds[0].slotDate,
      slotTime: '12:30—13:00',
      place: '二中办公楼三楼 心理室',
      available: true,
    });

    for (const sl of slotSeeds) {
      await client.query(
        `INSERT INTO app_runtime.appointment_slots
           (tenant_id, id, school_id, counselor_id, counselor_name, slot_date, slot_time, place, available, version)
         VALUES ($1, $2, $3, $4, $5, $6::date, $7, $8, $9, 1)
         ON CONFLICT (tenant_id, id) DO UPDATE SET
           school_id = EXCLUDED.school_id, counselor_id = EXCLUDED.counselor_id, counselor_name = EXCLUDED.counselor_name,
           slot_date = EXCLUDED.slot_date, slot_time = EXCLUDED.slot_time, place = EXCLUDED.place,
           available = EXCLUDED.available, version = 1, updated_at = now()`,
        [tid, sl.id, sl.schoolId, sl.counselorId, sl.counselorName, sl.slotDate, sl.slotTime, sl.place, sl.available],
      );
    }

    const ap1NoteEnc = encryptEnvelope('collab_followup', '想聊聊和同桌的事', {
      tenantId: tid,
      table: 'app_runtime.appointments',
      recordId: 'ap1',
      subjectId: 's8',
      field: 'note',
    });
    const ap1CreatedAt = new Date(now - 1 * DAY).toISOString();
    const ap1ConfirmedAt = new Date(now - 1 * DAY + HOUR).toISOString();
    await client.query(
      `INSERT INTO app_runtime.appointments
         (tenant_id, id, slot_id, school_id, counselor_id, student_id, topic, status,
          note_ciphertext, note_iv, note_tag, key_version, version, confirmed_at, created_at, updated_at)
       VALUES ($1, 'ap1', 'sl2', 'o-s1', 't2', 's8', 'peer', 'confirmed',
               $2, $3, $4, 1, 1, $5::timestamptz, $6::timestamptz, $5::timestamptz)
       ON CONFLICT (tenant_id, id) DO UPDATE SET
         slot_id = EXCLUDED.slot_id, status = EXCLUDED.status,
         note_ciphertext = EXCLUDED.note_ciphertext, note_iv = EXCLUDED.note_iv, note_tag = EXCLUDED.note_tag,
         key_version = 1, version = 1, confirmed_at = EXCLUDED.confirmed_at, cancelled_at = NULL`,
      [tid, ap1NoteEnc.ciphertext, ap1NoteEnc.iv, ap1NoteEnc.tag, ap1ConfirmedAt, ap1CreatedAt],
    );

    const no1Enc = encryptEnvelope(
      'collab_followup',
      '青禾这周主动帮同学讲了一道数学题，讲得很清楚。想让您也知道。',
      { tenantId: tid, table: 'app_runtime.home_school_notes', recordId: 'no1', subjectId: 's1', field: 'content' },
    );
    const no1At = new Date(now - 1 * DAY).toISOString();
    await client.query(
      `INSERT INTO app_runtime.home_school_notes
         (tenant_id, id, school_id, class_id, student_id, teacher_id, from_name, kind,
          content_ciphertext, content_iv, content_tag, key_version, read_at, replied_at, version, created_at, updated_at)
       VALUES ($1, 'no1', 'o-s1', $2, 's1', 't1', '李老师', 'praise',
               $3, $4, $5, 1, NULL, NULL, 1, $6::timestamptz, $6::timestamptz)
       ON CONFLICT (tenant_id, id) DO UPDATE SET
         content_ciphertext = EXCLUDED.content_ciphertext, content_iv = EXCLUDED.content_iv, content_tag = EXCLUDED.content_tag,
         read_at = NULL, replied_at = NULL, version = 1, updated_at = EXCLUDED.updated_at`,
      [tid, fixtures.CLASS_ID, no1Enc.ciphertext, no1Enc.iv, no1Enc.tag, no1At],
    );

    const no2Enc = encryptEnvelope(
      'collab_followup',
      '小满最近上课容易走神。想了解一下他在家里睡觉、吃饭有没有变化。',
      { tenantId: tid, table: 'app_runtime.home_school_notes', recordId: 'no2', subjectId: 's3', field: 'content' },
    );
    const no2At = new Date(now - 2 * DAY).toISOString();
    const no2ReadAt = new Date(now - 2 * DAY + 3 * HOUR).toISOString();
    const no2ReplyAt = new Date(now - 2 * DAY + 4 * HOUR).toISOString();
    await client.query(
      `INSERT INTO app_runtime.home_school_notes
         (tenant_id, id, school_id, class_id, student_id, teacher_id, from_name, kind,
          content_ciphertext, content_iv, content_tag, key_version, read_at, replied_at, version, created_at, updated_at)
       VALUES ($1, 'no2', 'o-s1', $2, 's3', 't1', '李老师', 'care',
               $3, $4, $5, 1, $6::timestamptz, $7::timestamptz, 2, $8::timestamptz, $7::timestamptz)
       ON CONFLICT (tenant_id, id) DO UPDATE SET
         content_ciphertext = EXCLUDED.content_ciphertext, content_iv = EXCLUDED.content_iv, content_tag = EXCLUDED.content_tag,
         read_at = EXCLUDED.read_at, replied_at = EXCLUDED.replied_at, version = 2, updated_at = EXCLUDED.updated_at`,
      [tid, fixtures.CLASS_ID, no2Enc.ciphertext, no2Enc.iv, no2Enc.tag, no2ReadAt, no2ReplyAt, no2At],
    );

    const nr2Enc = encryptEnvelope(
      'collab_followup',
      '老师好，他这几天确实睡得晚，我们在外地，晚上打电话多问问。',
      { tenantId: tid, table: 'app_runtime.home_school_note_replies', recordId: 'nr-seed-no2', subjectId: 's3', field: 'body' },
    );
    await client.query(
      `INSERT INTO app_runtime.home_school_note_replies
         (tenant_id, id, note_id, student_id, guardian_id, body_ciphertext, body_iv, body_tag, key_version, created_at)
       VALUES ($1, 'nr-seed-no2', 'no2', 's3', 'g-seed-s3', $2, $3, $4, 1, $5::timestamptz)
       ON CONFLICT (tenant_id, id) DO NOTHING`,
      [tid, nr2Enc.ciphertext, nr2Enc.iv, nr2Enc.tag, no2ReplyAt],
    );

    await client.query(
      `INSERT INTO app_runtime.class_pushes
         (tenant_id, id, school_id, class_id, content_id, teacher_id, teacher_name, message, base_completed_count, created_at)
       VALUES ($1, 'pu1', 'o-s1', $2, 'lrn12', 't1', '李老师', '下周月考，考前可以看看这篇。', 14, $3::timestamptz)
       ON CONFLICT (tenant_id, id) DO NOTHING`,
      [tid, fixtures.CLASS_ID, new Date(now - 1 * DAY).toISOString()],
    );

    // 16. Seed Stage 10 Multi-School Check-ins (including o-s4 <10 cohort to prove active K-anonymity suppression), Institutions & Announcements
    for (let k = 1; k <= 6; k += 1) {
      await client.query(
        `INSERT INTO app_runtime.check_ins (id, tenant_id, account, student_id, mood, created_at, key_version)
         VALUES ($1, $2, $3, $4, 'good', $5::timestamptz, 1)
         ON CONFLICT (tenant_id, id) DO NOTHING`,
        [`ci-seed-os2-${k}`, tid, `seed-os2-${k}`, `s-os2-${k}`, new Date(now - 2 * DAY).toISOString()],
      );
    }
    for (let k = 1; k <= 5; k += 1) {
      await client.query(
        `INSERT INTO app_runtime.check_ins (id, tenant_id, account, student_id, mood, created_at, key_version)
         VALUES ($1, $2, $3, $4, 'okay', $5::timestamptz, 1)
         ON CONFLICT (tenant_id, id) DO NOTHING`,
        [`ci-seed-os3-${k}`, tid, `seed-os3-${k}`, `s-os3-${k}`, new Date(now - 3 * DAY).toISOString()],
      );
    }
    for (let k = 1; k <= 3; k += 1) {
      await client.query(
        `INSERT INTO app_runtime.check_ins (id, tenant_id, account, student_id, mood, created_at, key_version)
         VALUES ($1, $2, $3, $4, 'good', $5::timestamptz, 1)
         ON CONFLICT (tenant_id, id) DO NOTHING`,
        [`ci-seed-os4-${k}`, tid, `seed-os4-${k}`, `s-os4-${k}`, new Date(now - 2 * DAY).toISOString()],
      );
    }

    for (let idx = 0; idx < fixtures.INSTITUTIONS.length; idx += 1) {
      const inst = fixtures.INSTITUTIONS[idx];
      const hasQual = Boolean(inst.license_no || inst.contact_name);
      const qualEnc = hasQual
        ? encryptEnvelope(
            'gov_org_region',
            JSON.stringify({ license_no: inst.license_no ?? null, contact_name: inst.contact_name ?? null }),
            {
              tenantId: tid,
              table: 'app_runtime.institutions',
              recordId: inst.id,
              subjectId: inst.id,
              field: 'qualification',
            },
          )
        : null;
      const phoneHmac = hasQual ? hmacLookup(tid, 'institution_contact_phone', `1388800000${idx + 1}`) : null;
      await client.query(
        `INSERT INTO app_runtime.institutions
           (tenant_id, id, type, name, intro, services, district, status,
            qualification_ciphertext, qualification_iv, qualification_tag, contact_phone_hmac,
            key_version, version, sort_order, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6::text[], $7, $8, $9, $10, $11, $12, 1, 1, $13, $14::timestamptz, $14::timestamptz)
         ON CONFLICT (tenant_id, id) DO UPDATE SET
           type = EXCLUDED.type, name = EXCLUDED.name, intro = EXCLUDED.intro,
           services = EXCLUDED.services, district = EXCLUDED.district, status = EXCLUDED.status,
           qualification_ciphertext = EXCLUDED.qualification_ciphertext,
           qualification_iv = EXCLUDED.qualification_iv, qualification_tag = EXCLUDED.qualification_tag,
           contact_phone_hmac = EXCLUDED.contact_phone_hmac,
           key_version = 1, version = 1, reviewed_by = NULL, reviewed_at = NULL, review_reason = NULL,
           sort_order = EXCLUDED.sort_order`,
        [
          tid,
          inst.id,
          inst.type,
          inst.name,
          inst.intro,
          inst.services ?? [],
          inst.district,
          inst.status,
          qualEnc?.ciphertext ?? null,
          qualEnc?.iv ?? null,
          qualEnc?.tag ?? null,
          phoneHmac,
          idx + 1,
          new Date(now - (10 - idx) * DAY).toISOString(),
        ],
      );
    }

    for (const an of fixtures.ANNOUNCEMENTS) {
      const pubAt = new Date(now - an.daysAgo * DAY).toISOString();
      await client.query(
        `INSERT INTO app_runtime.announcements
           (tenant_id, id, scope, school_id, audience, title, body, author_id, author_name, published_at, created_at)
         VALUES ($1, $2, 'region', NULL, $3, $4, $5, NULL, $6, $7::timestamptz, $7::timestamptz)
         ON CONFLICT (tenant_id, id) DO UPDATE SET
           scope = 'region', school_id = NULL, audience = EXCLUDED.audience,
           title = EXCLUDED.title, body = EXCLUDED.body, author_name = EXCLUDED.author_name,
           published_at = EXCLUDED.published_at`,
        [tid, an.id, an.audience, an.title, an.body, an.author, pubAt],
      );
    }

    // 17. Seed Stage 11 Exports (ex1, ex2), Historical Break-Glass Access Grant (ag1) & Role-Segmented Help FAQs
    const ex1Enc = encryptEnvelope(
      'ops_governance',
      '家长会前打印本班本月的活动参与情况（不含个人心理数据）。',
      {
        tenantId: tid,
        table: 'app_runtime.export_requests',
        recordId: 'ex1',
        subjectId: 't1',
        field: 'reason',
      },
    );
    const ex1At = new Date(now - 5 * HOUR).toISOString();
    await client.query(
      `INSERT INTO app_runtime.export_requests
         (tenant_id, id, scope, school_id, requester_id, requester_account, requester_name, requester_role,
          reason_ciphertext, reason_iv, reason_tag, key_version, status, watermark, version, created_at, updated_at)
       VALUES ($1, 'ex1', 'class_report', 'o-s1', 't1', 'teacher01', '李老师', 'head_teacher',
               $2, $3, $4, 1, 'pending', '李老师 · 待批准', 1, $5::timestamptz, $5::timestamptz)
       ON CONFLICT (tenant_id, id) DO UPDATE SET
         status = 'pending', watermark = EXCLUDED.watermark,
         reason_ciphertext = EXCLUDED.reason_ciphertext, reason_iv = EXCLUDED.reason_iv, reason_tag = EXCLUDED.reason_tag,
         approver_id = NULL, approver_name = NULL, approved_at = NULL, expires_at = NULL, downloads_left = NULL,
         version = 1, updated_at = EXCLUDED.updated_at`,
      [tid, ex1Enc.ciphertext, ex1Enc.iv, ex1Enc.tag, ex1At],
    );

    const ex2Enc = encryptEnvelope(
      'ops_governance',
      '提交市联席会议的月度报告。',
      {
        tenantId: tid,
        table: 'app_runtime.export_requests',
        recordId: 'ex2',
        subjectId: 'e1',
        field: 'reason',
      },
    );
    const ex2CreatedAt = new Date(now - 2 * DAY).toISOString();
    const ex2ApprovedAt = new Date(now - 2 * DAY + HOUR).toISOString();
    const ex2ExpiresAt = new Date(now - 1 * DAY).toISOString();
    const ex2DateLabel = new Date(now - 2 * DAY).toISOString().slice(0, 10);
    await client.query(
      `INSERT INTO app_runtime.export_requests
         (tenant_id, id, scope, school_id, requester_id, requester_account, requester_name, requester_role,
          reason_ciphertext, reason_iv, reason_tag, key_version, status, watermark,
          approver_id, approver_name, approved_at, expires_at, downloads_left, version, created_at, updated_at)
       VALUES ($1, 'ex2', 'region_report', NULL, 'e1', 'edu01', '教体局德育科', 'edu_admin',
               $2, $3, $4, 1, 'approved', $5,
               't3', '杨校长', $6::timestamptz, $7::timestamptz, 1, 1, $8::timestamptz, $6::timestamptz)
       ON CONFLICT (tenant_id, id) DO UPDATE SET
         status = 'approved', watermark = EXCLUDED.watermark,
         reason_ciphertext = EXCLUDED.reason_ciphertext, reason_iv = EXCLUDED.reason_iv, reason_tag = EXCLUDED.reason_tag,
         approver_id = EXCLUDED.approver_id, approver_name = EXCLUDED.approver_name,
         approved_at = EXCLUDED.approved_at, expires_at = EXCLUDED.expires_at, downloads_left = 1,
         version = 1, updated_at = EXCLUDED.updated_at`,
      [tid, ex2Enc.ciphertext, ex2Enc.iv, ex2Enc.tag, `教体局德育科 · ${ex2DateLabel}`, ex2ApprovedAt, ex2ExpiresAt, ex2CreatedAt],
    );

    const ag1Enc = encryptEnvelope(
      'ops_governance',
      '学生深夜求助，需立即查看既往干预记录以判断是否联系监护人与医院。',
      {
        tenantId: tid,
        table: 'app_runtime.access_grants',
        recordId: 'ag1',
        subjectId: 's5',
        field: 'reason',
      },
    );
    const ag1CreatedAt = new Date(now - 3 * DAY + 20 * 60_000).toISOString();
    const ag1ExpiresAt = new Date(now - 3 * DAY + 140 * 60_000).toISOString();
    const ag1ReviewedAt = new Date(now - 2 * DAY).toISOString();
    await client.query(
      `INSERT INTO app_runtime.access_grants
         (tenant_id, id, case_id, case_no, student_id, school_id, grantee_user_id, grantee_account, grantee_name, grantee_role,
          purpose, reason_ciphertext, reason_iv, reason_tag, key_version,
          status, expires_at, reviewed, reviewed_by, reviewed_by_id, reviewed_at, version, created_at, updated_at)
       VALUES ($1, 'ag1', 'ca1', 'YL-2026-0001', 's5', 'o-s1', 't2', 'psy01', '周老师', 'psychologist',
               'PUR-02', $2, $3, $4, 1,
               'approved', $5::timestamptz, true, '审计员', 'a1', $6::timestamptz, 1, $7::timestamptz, $6::timestamptz)
       ON CONFLICT (tenant_id, id) DO UPDATE SET
         reason_ciphertext = EXCLUDED.reason_ciphertext, reason_iv = EXCLUDED.reason_iv, reason_tag = EXCLUDED.reason_tag,
         status = 'approved', expires_at = EXCLUDED.expires_at,
         reviewed = true, reviewed_by = '审计员', reviewed_by_id = 'a1', reviewed_at = EXCLUDED.reviewed_at,
         version = 1, updated_at = EXCLUDED.updated_at`,
      [tid, ag1Enc.ciphertext, ag1Enc.iv, ag1Enc.tag, ag1ExpiresAt, ag1ReviewedAt, ag1CreatedAt],
    );

    const faqBuckets = [
      ['student', fixtures.FAQS_STUDENT],
      ['guardian', fixtures.FAQS_GUARDIAN],
      ['staff', fixtures.FAQS_STAFF],
    ];
    for (const [audience, entries] of faqBuckets) {
      for (let i = 0; i < entries.length; i += 1) {
        const [groupName, question, answer] = entries[i];
        const rowId = `faq-${audience}-${i + 1}`;
        const displayId = `faq${i + 1}`;
        await client.query(
          `INSERT INTO app_runtime.help_faqs
             (tenant_id, id, display_id, audience, group_name, question, answer, sort_order)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
           ON CONFLICT (tenant_id, id) DO UPDATE SET
             display_id = EXCLUDED.display_id, audience = EXCLUDED.audience,
             group_name = EXCLUDED.group_name, question = EXCLUDED.question,
             answer = EXCLUDED.answer, sort_order = EXCLUDED.sort_order`,
          [tid, rowId, displayId, audience, groupName, question, answer, i + 1],
        );
      }
    }

    await client.query('COMMIT');
    console.log('运行期全表已清空并重灌权威演示种子（118/118 全模块：多租户、机构、名册、公告、导出审批、破窗授权、帮助中心、通知、护照、打卡、测评样本、安全规则、督办、观察、个案转介、内容生涯、成长圈、计划活动与协同回访）');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
    await pool.end();
  }
})().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
