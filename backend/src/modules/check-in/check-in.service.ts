import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import type { CheckIn, CheckInCreateReq, Mood, Page } from '@yunling/contracts';
import { Role, Purpose } from '@yunling/contracts';
import { Problem } from '../../common/problem';
import { AuditService } from '../../common/audit';
import { CryptoEnvelopeService } from '../../common/crypto-envelope';
import type { TenantCtx } from '../../infra/db';
import { CheckInRepository, type StoredCheckIn } from './check-in.repository';

export interface CheckInActor extends TenantCtx {
  account: string;
  roles: Role[];
  purposes: string[];
  activePurpose?: string;
  requestId?: string;
}

@Injectable()
export class CheckInService {
  private readonly crypto: CryptoEnvelopeService;
  private readonly repository: CheckInRepository;

  constructor(
    pool: Pool | null,
    cryptoOrKey: CryptoEnvelopeService | string,
    private readonly audit = new AuditService(pool, cryptoOrKey),
    private readonly onConsecutiveLowMood?: (ctx: TenantCtx, studentId: string) => Promise<void>,
    existingRepo?: CheckInRepository,
  ) {
    this.crypto =
      cryptoOrKey instanceof CryptoEnvelopeService
        ? cryptoOrKey
        : new CryptoEnvelopeService(cryptoOrKey);
    this.repository = existingRepo ?? new CheckInRepository(pool);
  }

  getRepository(): CheckInRepository {
    return this.repository;
  }

  async create(actor: CheckInActor, input: CheckInCreateReq): Promise<CheckIn> {
    await this.authorize(actor, 'check_in.create');
    const studentId = actor.studentId ?? actor.userId ?? '';
    const id = `ci-${randomUUID()}`;
    const createdAt = new Date().toISOString();
    const note =
      input.note == null
        ? undefined
        : this.crypto.encrypt('check_in', input.note, {
            tenantId: actor.tenantId,
            table: 'app_runtime.check_ins',
            recordId: id,
            subjectId: studentId,
            field: 'note',
          });

    const { row, created } = await this.repository.insert(actor, {
      id,
      account: actor.account,
      studentId,
      clientId: input.client_id,
      clientTs: input.client_ts,
      mood: input.mood,
      note,
      createdAt,
    });

    if (created && this.onConsecutiveLowMood) {
      const recent5 = await this.repository.list(actor, studentId, { limit: 5, cursor: 0 });
      if (
        recent5.rows.length === 5 &&
        recent5.rows.every((item) => item.mood === 'low' || item.mood === 'hard')
      ) {
        await this.onConsecutiveLowMood(actor, studentId);
      }
    }

    await this.audit.recordPersistent(
      {
        actorId: actor.userId ?? studentId,
        actorRole: actor.roles[0] ?? Role.student,
        purpose: Purpose.growth,
        action: 'check_in.create',
        resourceType: 'check_in',
        resourceId: row.id,
        result: 'allow',
        requestId: actor.requestId,
      },
      { tenantId: actor.tenantId, account: actor.account },
    );
    return this.toPublic(row);
  }

  async list(actor: CheckInActor, query: Record<string, unknown> = {}): Promise<Page<CheckIn>> {
    await this.authorize(actor, 'check_in.list');
    const studentId = actor.studentId ?? actor.userId ?? '';
    const limit = Math.min(Math.max(Number(query.limit) || 20, 1), 100);
    const rawCursor = Number(query.cursor);
    const cursor = Number.isInteger(rawCursor) && rawCursor > 0 ? rawCursor : 0;
    const page = await this.repository.list(actor, studentId, { limit, cursor });
    await this.audit.recordPersistent(
      {
        actorId: actor.userId ?? studentId,
        actorRole: actor.roles[0] ?? Role.student,
        purpose: Purpose.growth,
        action: 'check_in.list',
        resourceType: 'check_in',
        result: 'allow',
        requestId: actor.requestId,
      },
      { tenantId: actor.tenantId, account: actor.account },
    );
    return {
      items: page.rows.map((row) => this.toPublic(row)),
      next_cursor: page.hasMore ? String(cursor + limit) : null,
    };
  }

  async latest(actor: CheckInActor): Promise<CheckIn | null> {
    await this.authorize(actor, 'check_in.latest');
    const row = await this.repository.latest(actor, actor.studentId ?? actor.userId ?? '');
    return row ? this.toPublic(row) : null;
  }

  async todayLatest(actor: CheckInActor, todayDate = new Date().toISOString().slice(0, 10)): Promise<CheckIn | null> {
    await this.authorize(actor, 'check_in.today');
    const row = await this.repository.todayLatest(actor, actor.studentId ?? actor.userId ?? '', todayDate);
    return row ? this.toPublic(row) : null;
  }

  async week(actor: CheckInActor, dates: string[]): Promise<{ date: string; mood: Mood | null }[]> {
    await this.authorize(actor, 'check_in.week');
    return this.repository.weekMoods(actor, actor.studentId ?? actor.userId ?? '', dates);
  }

  private async authorize(actor: CheckInActor, action: string) {
    if (!actor.roles.includes(Role.student)) {
      await this.audit.recordPersistent(
        {
          actorId: actor.userId ?? null,
          actorRole: actor.roles[0] ?? null,
          purpose: actor.activePurpose ?? null,
          action,
          resourceType: 'check_in',
          result: 'deny',
          requestId: actor.requestId,
        },
        { tenantId: actor.tenantId, account: actor.account },
      );
      throw new Problem(403, 'FORBIDDEN', '当前角色无权访问');
    }
    if (!actor.purposes.includes(Purpose.growth)) {
      await this.audit.recordPersistent(
        {
          actorId: actor.userId ?? null,
          actorRole: actor.roles[0] ?? null,
          purpose: actor.activePurpose ?? null,
          action,
          resourceType: 'check_in',
          result: 'deny',
          requestId: actor.requestId,
        },
        { tenantId: actor.tenantId, account: actor.account },
      );
      throw new Problem(403, 'PURPOSE_DENIED', '目的码不允许');
    }
    if (!actor.studentId && !actor.userId) {
      throw new Problem(422, 'VALIDATION_FAILED', '缺少学生');
    }
  }

  private toPublic(row: StoredCheckIn): CheckIn {
    const note =
      row.note_ciphertext && row.note_iv && row.note_tag
        ? this.crypto.decrypt(
            'check_in',
            {
              ciphertext: row.note_ciphertext,
              iv: row.note_iv,
              tag: row.note_tag,
              keyVersion: row.key_version ?? 1,
            },
            {
              tenantId: row.tenant_id,
              table: 'app_runtime.check_ins',
              recordId: row.id,
              subjectId: row.student_id,
              field: 'note',
            },
          )
        : undefined;
    return {
      id: row.id,
      mood: row.mood,
      ...(note === undefined ? {} : { note }),
      created_at: new Date(row.created_at).toISOString(),
    };
  }
}
