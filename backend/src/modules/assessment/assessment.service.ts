import { randomUUID } from 'node:crypto';
import { fixtures } from '@yunling/contracts/dist/mock';
import {
  AssessmentStartReq,
  AssessmentSubmitReq,
  type AssessmentReport,
  type AssessmentSession,
  type InstrumentBrief,
  type RouteName,
  type Role,
} from '@yunling/contracts';
import { Purpose, Role as Roles } from '@yunling/contracts';
import { handleServiceError, parseZod, Problem } from '../../common/problem';
import { AuditService } from '../../common/audit';
import { DirectoryRepository, type DirectoryUserRow } from '../../common/directory';
import type { TenantCtx } from '../../infra/db';
import { AssessmentRepository, type AssessmentRow } from './assessment.repository';

type Req = {
  purpose?: string;
  params: Record<string, string>;
  query: Record<string, unknown>;
  body?: unknown;
  requestId?: string;
};
type Resp = { status: number; body: unknown };

const safe = (i: any): InstrumentBrief => ({
  id: i.id,
  code: i.code,
  name: i.name,
  kind: i.kind,
  minutes: i.minutes,
  item_count: i.items.length,
  intro: i.intro,
  disclaimer: i.disclaimer,
});

export class AssessmentService {
  private readonly newRuleTriggers = new Set<string>();
  private readonly directory: DirectoryRepository;

  constructor(
    private readonly repo: AssessmentRepository,
    private readonly audit = new AuditService(null),
    private readonly consent?: (ctx: TenantCtx, sid: string) => Promise<boolean>,
    directory?: DirectoryRepository,
  ) {
    this.directory = directory ?? new DirectoryRepository(null, repo.crypto);
  }

  private ctx(u: DirectoryUserRow): TenantCtx {
    return { tenantId: u.tenant_id, userId: u.id, studentId: u.student_id };
  }

  private async requireUser(
    account: string | undefined,
    roles: Role[],
    purpose: string | undefined,
    action: string,
    requestId?: string,
    tenantId = fixtures.TENANT_ID,
  ): Promise<DirectoryUserRow> {
    const u = await this.directory.findUserByAccount({ tenantId }, account);
    if (!u) throw new Problem(401, 'UNAUTHENTICATED', '未登录或登录已过期');
    if (!roles.some((r) => u.roles.includes(r))) {
      await this.audit.recordPersistent(
        {
          actorId: u.id,
          actorRole: u.roles[0],
          purpose: purpose ?? null,
          action,
          resourceType: 'assessment',
          result: 'deny',
          requestId,
        },
        { tenantId: u.tenant_id, account: u.account },
      );
      throw new Problem(403, 'FORBIDDEN', '当前角色无权访问');
    }
    if (purpose !== Purpose.growth || !u.purposes.includes(Purpose.growth)) {
      await this.audit.recordPersistent(
        {
          actorId: u.id,
          actorRole: u.roles[0],
          purpose: purpose ?? null,
          action,
          resourceType: 'assessment',
          result: 'deny',
          requestId,
        },
        { tenantId: u.tenant_id, account: u.account },
      );
      throw new Problem(403, 'PURPOSE_DENIED', '目的码不允许', `该接口要求 ${Purpose.growth}，当前为 ${purpose ?? '未携带'}`);
    }
    return u;
  }

  private async auditedAllow(u: DirectoryUserRow, action: string, id?: string, requestId?: string) {
    await this.audit.recordPersistent(
      {
        actorId: u.id,
        actorRole: u.roles[0],
        purpose: Purpose.growth,
        action,
        resourceType: 'assessment',
        resourceId: id ?? null,
        result: 'allow',
        requestId,
      },
      { tenantId: u.tenant_id, account: u.account },
    );
  }

  private async assessmentConsent(ctx: TenantCtx, sid: string): Promise<boolean> {
    if (this.consent) return this.consent(ctx, sid);
    return fixtures.CONSENTS.some((x: any) => x.purpose === 'assessment' && x.granted);
  }

  async handle(name: RouteName, req: Req, account?: string, tenantId = fixtures.TENANT_ID): Promise<Resp> {
    try {
      const allowedRoles =
        name === 'instrumentList' || name === 'assessmentReport'
          ? [Roles.student, Roles.psychologist]
          : name === 'assessmentOverview'
            ? [Roles.psychologist]
            : [Roles.student];
      const u = await this.requireUser(account, allowedRoles, req.purpose, `assessment.${name}`, req.requestId, tenantId);
      const ctx = this.ctx(u);
      const sid = u.student_id;
      await this.repo.ensureInstruments(ctx);

      if (name === 'instrumentList') {
        const list = fixtures.INSTRUMENTS.filter((x: any) => u.roles.includes(Roles.student) || x.kind !== 'entertainment').map((x: any) => safe(x));
        if (sid) {
          const rows = await this.repo.list(ctx, sid);
          for (const x of list) {
            const row = rows.find((r) => r.instrument_id === x.id);
            if (row) x.last_done_at = new Date(row.created_at).toISOString();
          }
        }
        return { status: 200, body: list };
      }

      if (name === 'assessmentStart') {
        if (!sid) throw new Problem(403, 'FORBIDDEN', '仅限学生本人开始问卷');
        const b = parseZod(AssessmentStartReq, req.body);
        const ins: any = fixtures.INSTRUMENTS.find((x: any) => x.id === b.instrument_id);
        if (!ins) throw new Problem(404, 'NOT_FOUND', '问卷不存在');
        if (ins.kind !== 'entertainment') {
          const granted = await this.assessmentConsent(ctx, sid);
          if (!granted) {
            await this.audit.recordPersistent(
              {
                actorId: u.id,
                actorRole: u.roles[0],
                purpose: Purpose.growth,
                action: 'assessment.start',
                resourceType: 'assessment',
                resourceId: ins.id,
                result: 'deny',
                requestId: req.requestId,
              },
              { tenantId: u.tenant_id, account: u.account },
            );
            throw new Problem(403, 'CONSENT_REQUIRED', '需要先同意“成长问卷”', '可以在“我的—隐私与授权”里打开');
          }
        }
        const id =
          ins.kind === 'entertainment'
            ? `ent-${ins.id}-${randomUUID()}`
            : (await this.repo.insertSession(ctx, sid, ins.id)).id;
        await this.auditedAllow(u, 'assessment.start', id, req.requestId);
        const sessionBody: AssessmentSession = {
          id,
          instrument: safe(ins),
          items: ins.items.map((text: string, i: number) => ({ id: `${ins.id}-${i + 1}`, text })),
          options: ins.options,
        };
        return { status: 201, body: sessionBody };
      }

      if (name === 'assessmentSubmit') {
        if (!sid) throw new Problem(403, 'FORBIDDEN', '仅限学生本人提交问卷');
        const b = parseZod(AssessmentSubmitReq, req.body);
        const id = req.params.id;
        const ent = id.startsWith('ent-');
        let row: AssessmentRow | null = null;
        let ins: any;

        if (ent) {
          ins = fixtures.INSTRUMENTS.find((x: any) => id.startsWith(`ent-${x.id}-`));
          // P0-05：严格校验 ent-* 会话对应的问卷必须为 entertainment，杜绝伪造 ent-ins2-* 绕过同意门禁
          if (!ins || ins.kind !== 'entertainment') {
            throw new Problem(404, 'NOT_FOUND', '测评会话不存在');
          }
        } else {
          row = await this.repo.findSession(ctx, id);
          if (!row || row.student_id !== sid) throw new Problem(404, 'NOT_FOUND', '测评会话不存在');
          ins = fixtures.INSTRUMENTS.find((x: any) => x.id === row!.instrument_id);
          if (!ins) throw new Problem(404, 'NOT_FOUND', '问卷不存在');
          if (row.submitted && row.report_ciphertext) {
            return { status: 200, body: JSON.parse(this.repo.decryptField(row, 'report')) };
          }
        }

        // P0-05：严格校验答案数组长度与合法选项分值域
        if (b.answers.length !== ins.items.length) {
          throw new Problem(422, 'VALIDATION_FAILED', '提交题数与问卷不一致');
        }
        const allowedOptionValues = new Set<number>(ins.options.map((o: { value: number }) => o.value));
        if (b.answers.some((v) => v !== null && (!Number.isFinite(v) || !allowedOptionValues.has(v)))) {
          throw new Problem(422, 'VALIDATION_FAILED', '存在超出问卷选项范围的分值');
        }

        const answered = b.answers.filter((x): x is number => x !== null);
        const score = answered.reduce((a, x) => a + x, 0);
        const maxOption = Math.max(...ins.options.map((o: { value: number }) => o.value));
        const max = answered.length * maxOption;
        const ratio = max > 0 ? score / max : 0;
        // P0-05：全跳过（answered.length === 0）绝不误判为偏低，分母按已作答题数归一化
        const low =
          ins.kind === 'entertainment' || answered.length === 0
            ? false
            : ins.positive
              ? ratio < 0.5
              : ratio >= 0.45;

        const report: AssessmentReport = {
          session_id: id,
          instrument_name: ins.name,
          kind: ins.kind,
          headline: low ? '最近有些不容易' : '最近状态挺稳的',
          description: low
            ? '这段时间你可能压着一些事。可以找信任的人聊聊。'
            : '你在这方面找到了自己的节奏，保持现在的做法就很好。',
          strengths: ['愿意认真照顾自己'],
          suggestions: low
            ? ['今晚试试睡前三分钟放松', '找一个你信任的人说说最近的事']
            : ['保持现在的作息', '给自己留一点休息时间'],
          disclaimer: ins.disclaimer,
          suggest_talk: ins.kind === 'entertainment' ? false : low,
          ...(ins.kind === 'entertainment' ? {} : { raw_score: score }),
          created_at: new Date().toISOString(),
        };

        if (ent) {
          await this.auditedAllow(u, 'assessment.submit', id, req.requestId);
          return { status: 200, body: report };
        }

        const { row: savedRow, newlySubmitted } = await this.repo.submit(ctx, row!, b.answers, score, report);
        if (!newlySubmitted && savedRow.report_ciphertext) {
          return { status: 200, body: JSON.parse(this.repo.decryptField(savedRow, 'report')) };
        }

        if (low && ins.kind === 'screening') {
          const inserted = await this.repo.addRuleEvent(ctx, sid, id);
          if (inserted) this.newRuleTriggers.add(id);
        }
        await this.auditedAllow(u, 'assessment.submit', id, req.requestId);
        return { status: 200, body: report };
      }

      if (name === 'assessmentReport') {
        const id = req.params.id;
        const row = await this.repo.findSession(ctx, id);
        if (!row || !row.submitted || (u.roles.includes(Roles.student) && row.student_id !== sid)) {
          throw new Problem(404, 'NOT_FOUND', '报告不存在');
        }
        if (!row.report_ciphertext) throw new Problem(404, 'NOT_FOUND', '报告不存在');
        const parsed = JSON.parse(this.repo.decryptField(row, 'report')) as AssessmentReport;
        await this.auditedAllow(u, 'assessment.report', id, req.requestId);
        return { status: 200, body: parsed };
      }

      if (name === 'assessmentHistory') {
        if (!sid) throw new Problem(403, 'FORBIDDEN', '仅限学生查看本人历史');
        const rows = await this.repo.list(ctx, sid);
        const body = rows.map((r) => {
          const report = JSON.parse(this.repo.decryptField(r, 'report')) as AssessmentReport;
          return {
            session_id: r.id,
            instrument_name: report.instrument_name,
            kind: report.kind,
            headline: report.headline,
            created_at: report.created_at,
          };
        });
        return { status: 200, body };
      }

      // assessmentOverview：按去重学生数 < 10 执行 K-匿名小样本抑制（P0-06）
      const { latestPerStudent, recentRows } = await this.repo.overviewData(ctx);
      const instruments = fixtures.INSTRUMENTS.filter((x: any) => x.kind !== 'entertainment').map((ins: any) => {
        const perStudent = latestPerStudent.filter((r) => r.instrument_id === ins.id);
        const uniqueStudents = perStudent.length;
        return {
          instrument_id: ins.id,
          name: ins.name,
          done_count: uniqueStudents,
          low_count: uniqueStudents < 10 ? null : perStudent.filter((r) => r.suggest_talk).length,
        };
      });

      const recent = [];
      for (const r of recentRows) {
        const report = JSON.parse(this.repo.decryptField(r, 'report')) as AssessmentReport;
        const stu = await this.directory.findStudent(ctx, r.student_id);
        const idx = Number(r.student_id.replace(/^s/, '')) - 1;
        recent.push({
          session_id: r.id,
          student: {
            id: r.student_id,
            name: stu?.name ?? fixtures.STUDENT_NAMES[idx] ?? r.student_id,
            class_name: stu?.class_name ?? fixtures.CLASS_NAME,
          },
          instrument_name: report.instrument_name,
          headline: report.headline,
          suggest_talk: report.suggest_talk,
          created_at: report.created_at,
        });
      }
      await this.auditedAllow(u, 'assessment.overview', undefined, req.requestId);
      return { status: 200, body: { instruments, recent } };
    } catch (e) {
      return handleServiceError(e, req.requestId);
    }
  }

  async studentIdFor(account: string | undefined, sessionId: string, tenantId = fixtures.TENANT_ID): Promise<string | undefined> {
    const u = await this.directory.findUserByAccount({ tenantId }, account);
    if (!u) return undefined;
    const row = await this.repo.findSession(this.ctx(u), sessionId);
    return row?.student_id;
  }

  consumeNewRuleTrigger(sessionId: string): boolean {
    const fresh = this.newRuleTriggers.has(sessionId);
    if (fresh) this.newRuleTriggers.delete(sessionId);
    return fresh;
  }
}
