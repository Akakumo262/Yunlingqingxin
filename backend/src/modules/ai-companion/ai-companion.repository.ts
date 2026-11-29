import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { fixtures } from '@yunling/contracts/dist/mock';
import { CryptoEnvelopeService } from '../../common/crypto-envelope';
import { Problem } from '../../common/problem';
import { withTenantConnection, type TenantCtx } from '../../infra/db';

export type { TenantCtx } from '../../infra/db';

const THIRTY_DAYS_MS = 30 * 86_400_000;
const AI_DOMAIN = 'ai_companion';

export interface AiSessionRow {
  tenant_id: string;
  id: string;
  user_id: string;
  turn_count: number;
  status: 'active' | 'crisis_stopped';
  created_at: string;
  updated_at: string;
  expires_at: string;
}

export interface AiMessageSource {
  content_id: string;
  title: string;
}

export interface AiMessageStoredRow {
  tenant_id: string;
  id: string;
  session_id: string;
  user_id: string;
  role: 'user' | 'assistant';
  content_ciphertext: string;
  content_iv: string;
  content_tag: string;
  key_version: number;
  crisis_triggered: boolean;
  model: string;
  prompt_version: string;
  sources: AiMessageSource[];
  seq: number;
  created_at: string;
  expires_at: string;
}

export interface DecryptedAiMessage {
  id: string;
  session_id: string;
  user_id: string;
  role: 'user' | 'assistant';
  content: string;
  crisis_triggered: boolean;
  model: string;
  prompt_version: string;
  sources: AiMessageSource[];
  created_at: string;
  expires_at: string;
}

export class AiCompanionRepository {
  public readonly crypto: CryptoEnvelopeService;
  private readonly sessionsMem = new Map<string, AiSessionRow>();
  private readonly messagesMem = new Map<string, AiMessageStoredRow[]>();
  private memSeq = 0;

  constructor(
    private readonly pool: Pool | null,
    crypto?: CryptoEnvelopeService,
  ) {
    this.crypto = crypto ?? new CryptoEnvelopeService();
  }

  private k(tenantId: string, id: string): string {
    return `${tenantId}:${id}`;
  }

  private encryptContent(tenantId: string, recordId: string, userId: string, plaintext: string) {
    return this.crypto.encrypt(AI_DOMAIN, plaintext, {
      tenantId,
      table: 'app_runtime.ai_messages',
      recordId,
      subjectId: userId,
      field: 'content',
    });
  }

  public decryptMessageRow(row: AiMessageStoredRow): string {
    return this.crypto.decrypt(
      AI_DOMAIN,
      {
        ciphertext: row.content_ciphertext,
        iv: row.content_iv,
        tag: row.content_tag,
        keyVersion: row.key_version,
      },
      {
        tenantId: row.tenant_id,
        table: 'app_runtime.ai_messages',
        recordId: row.id,
        subjectId: row.user_id,
        field: 'content',
      },
    );
  }

  /**
   * 查询会话元数据（区分不存在、跨用户越权或已过 30 天有效期）。
   * 返回给业务层的有效会话严格要求 expires_at > now。
   */
  async inspectSession(
    ctx: TenantCtx,
    sessionId: string,
    now = new Date(),
  ): Promise<{ state: 'missing' } | { state: 'expired'; userId: string } | { state: 'active'; session: AiSessionRow }> {
    const nowMs = now.getTime();
    if (!this.pool) {
      const row = this.sessionsMem.get(this.k(ctx.tenantId, sessionId));
      if (!row) return { state: 'missing' };
      if (Date.parse(row.expires_at) <= nowMs) {
        return { state: 'expired', userId: row.user_id };
      }
      return { state: 'active', session: { ...row } };
    }

    return withTenantConnection(this.pool, ctx, async (client) => {
      const activeRes = await client.query(
        `SELECT tenant_id, id, user_id, turn_count, status, created_at, updated_at, expires_at
           FROM app_runtime.ai_sessions
          WHERE tenant_id = $1 AND id = $2 AND expires_at > $3::timestamptz`,
        [ctx.tenantId, sessionId, now.toISOString()],
      );
      if ((activeRes.rowCount ?? 0) > 0) {
        const r = activeRes.rows[0];
        return {
          state: 'active',
          session: {
            tenant_id: String(r.tenant_id),
            id: String(r.id),
            user_id: String(r.user_id),
            turn_count: Number(r.turn_count),
            status: r.status as 'active' | 'crisis_stopped',
            created_at: new Date(r.created_at).toISOString(),
            updated_at: new Date(r.updated_at).toISOString(),
            expires_at: new Date(r.expires_at).toISOString(),
          },
        };
      }

      const rawRes = await client.query<{ user_id: string }>(
        `SELECT user_id FROM app_runtime.ai_sessions WHERE tenant_id = $1 AND id = $2`,
        [ctx.tenantId, sessionId],
      );
      if ((rawRes.rowCount ?? 0) > 0) {
        return { state: 'expired', userId: String(rawRes.rows[0].user_id) };
      }
      return { state: 'missing' };
    });
  }

  async saveTurn(
    ctx: TenantCtx,
    params: {
      sessionId?: string;
      userId: string;
      userMessage: string;
      assistantMessage: string;
      crisisTriggered: boolean;
      model: string;
      promptVersion: string;
      sources: AiMessageSource[];
      now?: Date;
      ttlMs?: number;
    },
  ): Promise<{ sessionId: string; turn: number; userMessageId: string; assistantMessageId: string; expiresAt: string }> {
    const now = params.now ?? new Date();
    const ttlMs = params.ttlMs ?? THIRTY_DAYS_MS;
    const nowIso = now.toISOString();
    const expiresIso = new Date(now.getTime() + ttlMs).toISOString();
    const sessionId = params.sessionId ?? `ai-${randomUUID()}`;
    const userMsgId = `aim-${randomUUID()}`;
    const asstMsgId = `aim-${randomUUID()}`;

    const userEnc = this.encryptContent(ctx.tenantId, userMsgId, params.userId, params.userMessage);
    const asstEnc = this.encryptContent(ctx.tenantId, asstMsgId, params.userId, params.assistantMessage);

    if (!this.pool) {
      const sk = this.k(ctx.tenantId, sessionId);
      const existing = this.sessionsMem.get(sk);
      if (existing && (existing.user_id !== params.userId || Date.parse(existing.expires_at) <= now.getTime())) {
        throw new Problem(404, 'NOT_FOUND', '会话不存在');
      }
      const turn = (existing ? existing.turn_count : 0) + 1;
      const nextStatus: 'active' | 'crisis_stopped' = params.crisisTriggered
        ? 'crisis_stopped'
        : (existing?.status ?? 'active');
      const sessionRow: AiSessionRow = {
        tenant_id: ctx.tenantId,
        id: sessionId,
        user_id: params.userId,
        turn_count: turn,
        status: nextStatus,
        created_at: existing?.created_at ?? nowIso,
        updated_at: nowIso,
        expires_at: existing?.expires_at ?? expiresIso,
      };
      this.sessionsMem.set(sk, sessionRow);

      const list = this.messagesMem.get(sk) ?? [];
      list.push(
        {
          tenant_id: ctx.tenantId,
          id: userMsgId,
          session_id: sessionId,
          user_id: params.userId,
          role: 'user',
          content_ciphertext: userEnc.ciphertext,
          content_iv: userEnc.iv,
          content_tag: userEnc.tag,
          key_version: userEnc.keyVersion,
          crisis_triggered: params.crisisTriggered,
          model: params.model,
          prompt_version: params.promptVersion,
          sources: [],
          seq: ++this.memSeq,
          created_at: nowIso,
          expires_at: expiresIso,
        },
        {
          tenant_id: ctx.tenantId,
          id: asstMsgId,
          session_id: sessionId,
          user_id: params.userId,
          role: 'assistant',
          content_ciphertext: asstEnc.ciphertext,
          content_iv: asstEnc.iv,
          content_tag: asstEnc.tag,
          key_version: asstEnc.keyVersion,
          crisis_triggered: params.crisisTriggered,
          model: params.model,
          prompt_version: params.promptVersion,
          sources: params.sources.map((s) => ({ ...s })),
          seq: ++this.memSeq,
          created_at: nowIso,
          expires_at: expiresIso,
        },
      );
      this.messagesMem.set(sk, list);
      return {
        sessionId,
        turn,
        userMessageId: userMsgId,
        assistantMessageId: asstMsgId,
        expiresAt: sessionRow.expires_at,
      };
    }

    return withTenantConnection(this.pool, ctx, async (client) => {
      const nextStatus = params.crisisTriggered ? 'crisis_stopped' : 'active';
      const sRes = await client.query<{ turn_count: number; expires_at: Date | string }>(
        `INSERT INTO app_runtime.ai_sessions
           (tenant_id, id, user_id, turn_count, status, created_at, updated_at, expires_at)
         VALUES ($1, $2, $3, 1, $4, $5::timestamptz, $5::timestamptz, $6::timestamptz)
         ON CONFLICT (tenant_id, id) DO UPDATE SET
           turn_count = app_runtime.ai_sessions.turn_count + 1,
           status = CASE WHEN $4 = 'crisis_stopped' THEN 'crisis_stopped' ELSE app_runtime.ai_sessions.status END,
           updated_at = $5::timestamptz
         WHERE app_runtime.ai_sessions.user_id = $3
           AND app_runtime.ai_sessions.expires_at > $5::timestamptz
         RETURNING turn_count, expires_at`,
        [ctx.tenantId, sessionId, params.userId, nextStatus, nowIso, expiresIso],
      );
      if ((sRes.rowCount ?? 0) === 0) {
        throw new Problem(404, 'NOT_FOUND', '会话不存在');
      }

      await client.query(
        `INSERT INTO app_runtime.ai_messages
           (tenant_id, id, session_id, user_id, role,
            content_ciphertext, content_iv, content_tag, key_version,
            crisis_triggered, model, prompt_version, sources, created_at, expires_at)
         VALUES ($1, $2, $3, $4, 'user', $5, $6, $7, $8, $9, $10, $11, '[]'::jsonb, $12::timestamptz, $13::timestamptz)`,
        [
          ctx.tenantId,
          userMsgId,
          sessionId,
          params.userId,
          userEnc.ciphertext,
          userEnc.iv,
          userEnc.tag,
          userEnc.keyVersion,
          params.crisisTriggered,
          params.model,
          params.promptVersion,
          nowIso,
          expiresIso,
        ],
      );

      await client.query(
        `INSERT INTO app_runtime.ai_messages
           (tenant_id, id, session_id, user_id, role,
            content_ciphertext, content_iv, content_tag, key_version,
            crisis_triggered, model, prompt_version, sources, created_at, expires_at)
         VALUES ($1, $2, $3, $4, 'assistant', $5, $6, $7, $8, $9, $10, $11, $12::jsonb, $13::timestamptz, $14::timestamptz)`,
        [
          ctx.tenantId,
          asstMsgId,
          sessionId,
          params.userId,
          asstEnc.ciphertext,
          asstEnc.iv,
          asstEnc.tag,
          asstEnc.keyVersion,
          params.crisisTriggered,
          params.model,
          params.promptVersion,
          JSON.stringify(params.sources),
          nowIso,
          expiresIso,
        ],
      );

      return {
        sessionId,
        turn: Number(sRes.rows[0].turn_count),
        userMessageId: userMsgId,
        assistantMessageId: asstMsgId,
        expiresAt: new Date(sRes.rows[0].expires_at).toISOString(),
      };
    });
  }

  /**
   * 读取会话内未过期的消息列表（严格过滤 expires_at > now() 并逐条验证 AAD 解密）。
   */
  async listActiveMessages(
    ctx: TenantCtx,
    userId: string,
    sessionId: string,
    now = new Date(),
  ): Promise<DecryptedAiMessage[]> {
    const nowMs = now.getTime();
    if (!this.pool) {
      const sk = this.k(ctx.tenantId, sessionId);
      const session = this.sessionsMem.get(sk);
      if (!session || session.user_id !== userId || Date.parse(session.expires_at) <= nowMs) {
        return [];
      }
      const rows = (this.messagesMem.get(sk) ?? [])
        .filter((m) => m.user_id === userId && Date.parse(m.expires_at) > nowMs)
        .sort((a, b) => a.seq - b.seq);
      return rows.map((r) => ({
        id: r.id,
        session_id: r.session_id,
        user_id: r.user_id,
        role: r.role,
        content: this.decryptMessageRow(r),
        crisis_triggered: r.crisis_triggered,
        model: r.model,
        prompt_version: r.prompt_version,
        sources: r.sources.map((s) => ({ ...s })),
        created_at: r.created_at,
        expires_at: r.expires_at,
      }));
    }

    return withTenantConnection(this.pool, ctx, async (client) => {
      const res = await client.query(
        `SELECT m.tenant_id, m.id, m.session_id, m.user_id, m.role,
                m.content_ciphertext, m.content_iv, m.content_tag, m.key_version,
                m.crisis_triggered, m.model, m.prompt_version, m.sources,
                m.seq, m.created_at, m.expires_at
           FROM app_runtime.ai_messages m
           JOIN app_runtime.ai_sessions s
             ON s.tenant_id = m.tenant_id AND s.id = m.session_id
          WHERE m.tenant_id = $1
            AND m.session_id = $2
            AND m.user_id = $3
            AND s.user_id = $3
            AND s.expires_at > $4::timestamptz
            AND m.expires_at > $4::timestamptz
          ORDER BY m.seq ASC`,
        [ctx.tenantId, sessionId, userId, now.toISOString()],
      );
      return res.rows.map((r) => {
        const stored: AiMessageStoredRow = {
          tenant_id: String(r.tenant_id),
          id: String(r.id),
          session_id: String(r.session_id),
          user_id: String(r.user_id),
          role: r.role as 'user' | 'assistant',
          content_ciphertext: String(r.content_ciphertext),
          content_iv: String(r.content_iv),
          content_tag: String(r.content_tag),
          key_version: Number(r.key_version),
          crisis_triggered: Boolean(r.crisis_triggered),
          model: String(r.model),
          prompt_version: String(r.prompt_version),
          sources: Array.isArray(r.sources) ? (r.sources as AiMessageSource[]) : [],
          seq: Number(r.seq),
          created_at: new Date(r.created_at).toISOString(),
          expires_at: new Date(r.expires_at).toISOString(),
        };
        return {
          id: stored.id,
          session_id: stored.session_id,
          user_id: stored.user_id,
          role: stored.role,
          content: this.decryptMessageRow(stored),
          crisis_triggered: stored.crisis_triggered,
          model: stored.model,
          prompt_version: stored.prompt_version,
          sources: stored.sources,
          created_at: stored.created_at,
          expires_at: stored.expires_at,
        };
      });
    });
  }

  /**
   * 仅供测试在离线内存态直接读取原始密文行做零明文与 AAD 防移植核验。
   */
  public inspectRawMemoryMessages(tenantId: string, sessionId: string): AiMessageStoredRow[] {
    return (this.messagesMem.get(this.k(tenantId, sessionId)) ?? []).map((m) => ({ ...m }));
  }

  async activeTenants(): Promise<string[]> {
    if (!this.pool) {
      const set = new Set<string>([fixtures.TENANT_ID]);
      for (const s of this.sessionsMem.values()) set.add(s.tenant_id);
      return [...set];
    }
    const r = await this.pool.query<{ tenant_code: string }>(`SELECT tenant_code FROM app_runtime.tenant_registry`);
    return [...new Set([fixtures.TENANT_ID, ...r.rows.map((x) => x.tenant_code)])];
  }

  /**
   * 当用户主动撤回“AI 成长助手”授权时，立即物理删除该用户保存的全部会话与对话密文。
   */
  async purgeUserSessions(
    ctx: TenantCtx,
    userId: string,
  ): Promise<{ deletedMessages: number; deletedSessions: number }> {
    if (!this.pool) {
      let deletedMessages = 0;
      let deletedSessions = 0;
      for (const [sk, list] of this.messagesMem.entries()) {
        const kept = list.filter((m) => !(m.tenant_id === ctx.tenantId && m.user_id === userId));
        deletedMessages += list.length - kept.length;
        if (kept.length > 0) this.messagesMem.set(sk, kept);
        else this.messagesMem.delete(sk);
      }
      for (const [sk, sess] of this.sessionsMem.entries()) {
        if (sess.tenant_id === ctx.tenantId && sess.user_id === userId) {
          this.sessionsMem.delete(sk);
          deletedSessions += 1;
        }
      }
      return { deletedMessages, deletedSessions };
    }

    return withTenantConnection(this.pool, ctx, async (client) => {
      const mRes = await client.query(
        `DELETE FROM app_runtime.ai_messages WHERE tenant_id = $1 AND user_id = $2`,
        [ctx.tenantId, userId],
      );
      const sRes = await client.query(
        `DELETE FROM app_runtime.ai_sessions WHERE tenant_id = $1 AND user_id = $2`,
        [ctx.tenantId, userId],
      );
      return {
        deletedMessages: mRes.rowCount ?? 0,
        deletedSessions: sRes.rowCount ?? 0,
      };
    });
  }

  /**
   * 物理清理所有已过期（expires_at <= now）的 AI 消息与会话密文。
   */
  async purgeExpired(now = new Date()): Promise<{ deletedMessages: number; deletedSessions: number }> {
    const nowMs = now.getTime();
    if (!this.pool) {
      let deletedMessages = 0;
      let deletedSessions = 0;
      for (const [sk, list] of this.messagesMem.entries()) {
        const kept = list.filter((m) => Date.parse(m.expires_at) > nowMs);
        deletedMessages += list.length - kept.length;
        if (kept.length > 0) this.messagesMem.set(sk, kept);
        else this.messagesMem.delete(sk);
      }
      for (const [sk, sess] of this.sessionsMem.entries()) {
        if (Date.parse(sess.expires_at) <= nowMs) {
          this.sessionsMem.delete(sk);
          deletedSessions += 1;
        }
      }
      return { deletedMessages, deletedSessions };
    }

    const nowIso = now.toISOString();
    const tenants = await this.activeTenants();
    let deletedMessages = 0;
    let deletedSessions = 0;

    for (const tenantId of tenants) {
      await withTenantConnection(this.pool, { tenantId }, async (client) => {
        const mRes = await client.query(
          `DELETE FROM app_runtime.ai_messages WHERE tenant_id = $1 AND expires_at <= $2::timestamptz`,
          [tenantId, nowIso],
        );
        const sRes = await client.query(
          `DELETE FROM app_runtime.ai_sessions WHERE tenant_id = $1 AND expires_at <= $2::timestamptz`,
          [tenantId, nowIso],
        );
        deletedMessages += mRes.rowCount ?? 0;
        deletedSessions += sRes.rowCount ?? 0;
      });
    }

    return { deletedMessages, deletedSessions };
  }
}
