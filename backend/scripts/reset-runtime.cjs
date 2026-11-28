require('./load-env.cjs');
const crypto = require('node:crypto');
const { Pool } = require('pg');
const { fixtures } = require('@yunling/contracts/dist/mock');

const url = process.env.MIGRATE_DATABASE_URL || process.env.DATABASE_URL;
if (!url) throw new Error('缺少 MIGRATE_DATABASE_URL');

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

const pool = new Pool({ connectionString: url });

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
      app_runtime.notifications,
      app_runtime.guardian_task_progress,
      app_runtime.tenant_registry,
      app_runtime.directory_orgs,
      app_runtime.directory_users,
      app_runtime.directory_students
      RESTART IDENTITY`);

    await client.query('BEGIN');
    const tid = 'tenant-demo';
    await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [tid]);
    await client.query(`INSERT INTO app_runtime.tenant_registry (tenant_code) VALUES ($1) ON CONFLICT (tenant_code) DO NOTHING`, [tid]);

    await client.query(
      `INSERT INTO iam.tenant (id, type, name, status) VALUES ($1, 'education', '演示市教育体育局', 'active') ON CONFLICT (id) DO NOTHING`,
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
    ];
    for (const u of [...fixtures.USERS, ...extraUsers]) {
      const schoolId = u.school_name === '演示第二中学' ? 'o-s2' : u.school_name ? 'o-s1' : null;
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

    await client.query('COMMIT');
    console.log('运行期全表已清空并重灌权威演示种子（名册、通知、护照、打卡、测评样本、安全规则与督办）');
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
