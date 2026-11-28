import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { fixtures } from '@yunling/contracts/dist/mock';
import { CryptoEnvelopeService } from '../../common/crypto-envelope';
import { withTenantConnection, type TenantCtx } from '../../infra/db';

export type AssessmentRow = {
  id: string;
  tenant_id: string;
  student_id: string;
  instrument_id: string;
  submitted: boolean;
  submitted_at?: string | null;
  suggest_talk?: boolean | null;
  headline?: string | null;
  answers_ciphertext?: string | null;
  answers_iv?: string | null;
  answers_tag?: string | null;
  score_ciphertext?: string | null;
  score_iv?: string | null;
  score_tag?: string | null;
  report_ciphertext?: string | null;
  report_iv?: string | null;
  report_tag?: string | null;
  key_version?: number;
  created_at: string;
};

export type AssessmentInstrument = (typeof fixtures.INSTRUMENTS)[number];

const DAY = 86_400_000;

export class AssessmentRepository {
  private readonly sessions = new Map<string, AssessmentRow>();
  private readonly alerts: { tenant_id: string; student_id: string; session_id: string; source: string; level: string; created_at: string }[] = [];
  public readonly crypto: CryptoEnvelopeService;
  private readonly seededPgTenants = new Set<string>();

  constructor(
    private readonly pool: Pool | null,
    cryptoOrKey: CryptoEnvelopeService | string = 'local-development-data-key-change-me',
  ) {
    this.crypto =
      cryptoOrKey instanceof CryptoEnvelopeService
        ? cryptoOrKey
        : new CryptoEnvelopeService(cryptoOrKey);
  }

  private k(t: string, id: string) {
    return `${t}:${id}`;
  }

  encryptField(tenantId: string, sessionId: string, studentId: string, field: 'answers' | 'score' | 'report', value: string) {
    return this.crypto.encrypt('assessment', value, {
      tenantId,
      table: 'app_runtime.assessment_sessions',
      recordId: sessionId,
      subjectId: studentId,
      field,
    });
  }

  decryptField(row: AssessmentRow, field: 'answers' | 'score' | 'report'): string {
    const cipher =
      field === 'answers'
        ? { ciphertext: row.answers_ciphertext!, iv: row.answers_iv!, tag: row.answers_tag!, keyVersion: row.key_version ?? 1 }
        : field === 'score'
          ? { ciphertext: row.score_ciphertext!, iv: row.score_iv!, tag: row.score_tag!, keyVersion: row.key_version ?? 1 }
          : { ciphertext: row.report_ciphertext!, iv: row.report_iv!, tag: row.report_tag!, keyVersion: row.key_version ?? 1 };
    return this.crypto.decrypt('assessment', cipher, {
      tenantId: row.tenant_id,
      table: 'app_runtime.assessment_sessions',
      recordId: row.id,
      subjectId: row.student_id,
      field,
    });
  }

  async ensureInstruments(ctx: TenantCtx): Promise<void> {
    if (!this.pool) return;
    await withTenantConnection(this.pool, ctx, async (c) => {
      for (const i of fixtures.INSTRUMENTS as any[]) {
        await c.query(
          `INSERT INTO app_runtime.assessment_instruments (id, tenant_id, code, name, kind, minutes, item_count, key_version)
           VALUES ($1, $2, $3, $4, $5, $6, $7, 1)
           ON CONFLICT (tenant_id, id) DO NOTHING`,
          [i.id, ctx.tenantId, i.code, i.name, i.kind, i.minutes, i.items.length],
        );
      }

      if (ctx.tenantId === fixtures.TENANT_ID && !this.seededPgTenants.has(ctx.tenantId)) {
        const countRes = await c.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM app_runtime.assessment_sessions WHERE tenant_id = $1 AND id LIKE 'as-seed%'`,
          [ctx.tenantId],
        );
        if ((countRes.rows[0]?.n ?? 0) < 5) {
          const now = Date.now();
          const seeds: Array<[string, string, string, string, string, string, boolean, number, number]> = [
            ['as-seed1', 's1', 'ins1', '成长状态小问卷', 'development', '最近状态挺稳的', false, 5, 17],
            ['as-seed2', 's3', 'ins2', '睡眠与压力小问卷', 'screening', '最近有些不容易', true, 3, 13],
            ['as-seed3', 's7', 'ins4', '学习习惯小问卷', 'development', '最近状态挺稳的', false, 6, 19],
            ['as-seed4', 's15', 'ins6', '考试心情小问卷', 'screening', '最近有些不容易', true, 2, 12],
            ['as-seed5', 's21', 'ins5', '和同学相处小问卷', 'development', '最近状态挺稳的', false, 8, 16],
          ];
          for (let k = 2; k <= 12; k += 1) {
            const talk = k % 5 === 0;
            seeds.push([`as-seed-ins1-${k}`, `s${k}`, 'ins1', '成长状态小问卷', 'development', talk ? '最近有些不容易' : '最近状态挺稳的', talk, 4, talk ? 9 : 18]);
          }
          for (const [sid, studentId, insId, insName, kind, headline, talk, daysAgo, rawScore] of seeds) {
            const createdAt = new Date(now - daysAgo * DAY).toISOString();
            const ins = fixtures.INSTRUMENTS.find((x: any) => x.id === insId);
            const reportObj = {
              session_id: sid,
              instrument_name: insName,
              kind,
              headline,
              description: talk ? '这段时间你可能压着一些事。可以找信任的人聊聊。' : '你在这方面找到了自己的节奏，保持现在的做法就很好。',
              strengths: ['愿意认真照顾自己'],
              suggestions: talk ? ['今晚试试睡前三分钟放松', '找一个你信任的人说说最近的事'] : ['保持现在的作息', '给自己留一点休息时间'],
              disclaimer: ins?.disclaimer ?? '结果仅供参考，不是诊断。',
              suggest_talk: talk,
              raw_score: rawScore,
              created_at: createdAt,
            };
            const a = this.encryptField(ctx.tenantId, sid, studentId, 'answers', JSON.stringify([]));
            const s = this.encryptField(ctx.tenantId, sid, studentId, 'score', String(rawScore));
            const r = this.encryptField(ctx.tenantId, sid, studentId, 'report', JSON.stringify(reportObj));
            await c.query(
              `INSERT INTO app_runtime.assessment_sessions
                 (id, tenant_id, student_id, instrument_id, submitted, submitted_at, suggest_talk, headline,
                  answers_ciphertext, answers_iv, answers_tag,
                  score_ciphertext, score_iv, score_tag,
                  report_ciphertext, report_iv, report_tag, key_version, created_at)
               VALUES ($1, $2, $3, $4, true, $5::timestamptz, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $5::timestamptz)
               ON CONFLICT (tenant_id, id) DO NOTHING`,
              [sid, ctx.tenantId, studentId, insId, createdAt, talk, headline, a.ciphertext, a.iv, a.tag, s.ciphertext, s.iv, s.tag, r.ciphertext, r.iv, r.tag, r.keyVersion],
            );
          }
        }
        this.seededPgTenants.add(ctx.tenantId);
      }
    });
  }

  async insertSession(ctx: TenantCtx, studentId: string, instrumentId: string): Promise<AssessmentRow> {
    const row: AssessmentRow = {
      id: `as-${randomUUID()}`,
      tenant_id: ctx.tenantId,
      student_id: studentId,
      instrument_id: instrumentId,
      submitted: false,
      key_version: this.crypto.currentVersion,
      created_at: new Date().toISOString(),
    };
    if (!this.pool) {
      this.sessions.set(this.k(ctx.tenantId, row.id), row);
      return row;
    }
    return withTenantConnection(this.pool, ctx, async (c) => {
      await c.query(
        `INSERT INTO app_runtime.assessment_instruments (id, tenant_id, code, name, kind, minutes, item_count, key_version)
         VALUES ($1, $2, $1, $1, 'development', 1, 1, 1)
         ON CONFLICT (tenant_id, id) DO NOTHING`,
        [instrumentId, ctx.tenantId],
      );
      return (
        await c.query<AssessmentRow>(
          `INSERT INTO app_runtime.assessment_sessions (id, tenant_id, student_id, instrument_id, submitted, key_version, created_at)
           VALUES ($1, $2, $3, $4, false, $5, $6::timestamptz)
           RETURNING *`,
          [row.id, row.tenant_id, row.student_id, row.instrument_id, row.key_version, row.created_at],
        )
      ).rows[0];
    });
  }

  async findSession(ctx: TenantCtx, id: string): Promise<AssessmentRow | null> {
    if (!this.pool) return this.sessions.get(this.k(ctx.tenantId, id)) ?? null;
    return withTenantConnection(this.pool, ctx, async (c) => {
      const res = await c.query<AssessmentRow>(
        `SELECT * FROM app_runtime.assessment_sessions WHERE tenant_id = $1 AND id = $2`,
        [ctx.tenantId, id],
      );
      return res.rows[0] ?? null;
    });
  }

  async submit(
    ctx: TenantCtx,
    row: AssessmentRow,
    answers: (number | null)[],
    score: number,
    report: object,
  ): Promise<{ row: AssessmentRow; newlySubmitted: boolean }> {
    const meta = report as { headline?: string; suggest_talk?: boolean };
    const a = this.encryptField(ctx.tenantId, row.id, row.student_id, 'answers', JSON.stringify(answers));
    const s = this.encryptField(ctx.tenantId, row.id, row.student_id, 'score', String(score));
    const r = this.encryptField(ctx.tenantId, row.id, row.student_id, 'report', JSON.stringify(report));

    if (!this.pool) {
      const current = this.sessions.get(this.k(ctx.tenantId, row.id));
      if (current?.submitted) return { row: current, newlySubmitted: false };
      const next: AssessmentRow = {
        ...row,
        submitted: true,
        submitted_at: new Date().toISOString(),
        suggest_talk: Boolean(meta.suggest_talk),
        headline: meta.headline ?? null,
        answers_ciphertext: a.ciphertext,
        answers_iv: a.iv,
        answers_tag: a.tag,
        score_ciphertext: s.ciphertext,
        score_iv: s.iv,
        score_tag: s.tag,
        report_ciphertext: r.ciphertext,
        report_iv: r.iv,
        report_tag: r.tag,
        key_version: r.keyVersion,
      };
      this.sessions.set(this.k(ctx.tenantId, row.id), next);
      return { row: next, newlySubmitted: true };
    }

    return withTenantConnection(this.pool, ctx, async (c) => {
      const updated = await c.query<AssessmentRow>(
        `UPDATE app_runtime.assessment_sessions
            SET submitted = true,
                submitted_at = now(),
                suggest_talk = $13,
                headline = $14,
                answers_ciphertext = $3,
                answers_iv = $4,
                answers_tag = $5,
                score_ciphertext = $6,
                score_iv = $7,
                score_tag = $8,
                report_ciphertext = $9,
                report_iv = $10,
                report_tag = $11,
                key_version = $12
          WHERE tenant_id = $1 AND id = $2 AND submitted = false
          RETURNING *`,
        [
          ctx.tenantId,
          row.id,
          a.ciphertext,
          a.iv,
          a.tag,
          s.ciphertext,
          s.iv,
          s.tag,
          r.ciphertext,
          r.iv,
          r.tag,
          r.keyVersion,
          Boolean(meta.suggest_talk),
          meta.headline ?? null,
        ],
      );
      if (updated.rows[0]) {
        return { row: updated.rows[0], newlySubmitted: true };
      }
      const existing = await c.query<AssessmentRow>(
        `SELECT * FROM app_runtime.assessment_sessions WHERE tenant_id = $1 AND id = $2`,
        [ctx.tenantId, row.id],
      );
      return { row: existing.rows[0]!, newlySubmitted: false };
    });
  }

  async list(ctx: TenantCtx, studentId: string): Promise<AssessmentRow[]> {
    if (!this.pool) {
      return [...this.sessions.values()]
        .filter((x) => x.tenant_id === ctx.tenantId && x.student_id === studentId && x.submitted)
        .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
    }
    return withTenantConnection(this.pool, ctx, async (c) => {
      const res = await c.query<AssessmentRow>(
        `SELECT * FROM app_runtime.assessment_sessions WHERE tenant_id = $1 AND student_id = $2 AND submitted = true ORDER BY created_at DESC`,
        [ctx.tenantId, studentId],
      );
      return res.rows;
    });
  }

  async all(ctx: TenantCtx): Promise<AssessmentRow[]> {
    if (!this.pool) {
      return [...this.sessions.values()]
        .filter((x) => x.tenant_id === ctx.tenantId && x.submitted)
        .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
    }
    return withTenantConnection(this.pool, ctx, async (c) => {
      const res = await c.query<AssessmentRow>(
        `SELECT * FROM app_runtime.assessment_sessions WHERE tenant_id = $1 AND submitted = true ORDER BY created_at DESC`,
        [ctx.tenantId],
      );
      return res.rows;
    });
  }

  /**
   * 标量去重聚合查询（P0-06）：
   * - 按 (instrument_id, student_id) 取每名学生最新一次已提交会话的标量 suggest_talk，避免全表主线程 GCM 解密；
   * - recent 仅取最新 20 条记录。
   */
  async overviewData(ctx: TenantCtx): Promise<{
    latestPerStudent: Array<{ instrument_id: string; student_id: string; suggest_talk: boolean }>;
    recentRows: AssessmentRow[];
  }> {
    if (!this.pool) {
      const submitted = [...this.sessions.values()]
        .filter((x) => x.tenant_id === ctx.tenantId && x.submitted)
        .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
      const seen = new Set<string>();
      const latestPerStudent: Array<{ instrument_id: string; student_id: string; suggest_talk: boolean }> = [];
      for (const row of submitted) {
        const key = `${row.instrument_id}:${row.student_id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const talk =
          row.suggest_talk ??
          (row.report_ciphertext ? Boolean(JSON.parse(this.decryptField(row, 'report')).suggest_talk) : false);
        latestPerStudent.push({ instrument_id: row.instrument_id, student_id: row.student_id, suggest_talk: talk });
      }
      return { latestPerStudent, recentRows: submitted.slice(0, 20) };
    }

    return withTenantConnection(this.pool, ctx, async (c) => {
      const scalarRes = await c.query<{ instrument_id: string; student_id: string; suggest_talk: boolean | null }>(
        `SELECT DISTINCT ON (instrument_id, student_id)
                instrument_id, student_id, suggest_talk
           FROM app_runtime.assessment_sessions
          WHERE tenant_id = $1 AND submitted = true
          ORDER BY instrument_id, student_id, created_at DESC, id DESC`,
        [ctx.tenantId],
      );
      const recentRes = await c.query<AssessmentRow>(
        `SELECT * FROM app_runtime.assessment_sessions
          WHERE tenant_id = $1 AND submitted = true
          ORDER BY created_at DESC, id DESC
          LIMIT 20`,
        [ctx.tenantId],
      );
      return {
        latestPerStudent: scalarRes.rows.map((r) => ({
          instrument_id: r.instrument_id,
          student_id: r.student_id,
          suggest_talk: Boolean(r.suggest_talk),
        })),
        recentRows: recentRes.rows,
      };
    });
  }

  async addRuleEvent(ctx: TenantCtx, studentId: string, sessionId: string): Promise<boolean> {
    if (!this.pool) {
      if (this.alerts.some((x) => x.tenant_id === ctx.tenantId && x.session_id === sessionId)) return false;
      this.alerts.push({
        tenant_id: ctx.tenantId,
        student_id: studentId,
        session_id: sessionId,
        source: 'assessment_rule',
        level: 'L1',
        created_at: new Date().toISOString(),
      });
      return true;
    }
    return withTenantConnection(this.pool, ctx, async (c) => {
      const res = await c.query(
        `INSERT INTO app_runtime.assessment_rule_events (tenant_id, student_id, session_id, source, level)
         VALUES ($1, $2, $3, 'assessment_rule', 'L1')
         ON CONFLICT (tenant_id, session_id) DO NOTHING
         RETURNING id`,
        [ctx.tenantId, studentId, sessionId],
      );
      if ((res.rowCount ?? 0) > 0) {
        this.alerts.push({
          tenant_id: ctx.tenantId,
          student_id: studentId,
          session_id: sessionId,
          source: 'assessment_rule',
          level: 'L1',
          created_at: new Date().toISOString(),
        });
        return true;
      }
      return false;
    });
  }

  ruleEvents() {
    return this.alerts.slice();
  }
}
