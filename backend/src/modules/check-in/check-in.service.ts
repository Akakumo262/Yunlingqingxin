import { Injectable } from '@nestjs/common';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { Pool } from 'pg';
import type { CheckIn, CheckInCreateReq, Page } from '@yunling/contracts';
import { Role, Purpose } from '@yunling/contracts';
import { Problem } from '../../common/problem';
import { AuditService } from '../../common/audit';
import type { TenantCtx } from '../../infra/db';
import { CheckInRepository, type StoredCheckIn } from './check-in.repository';

export interface CheckInActor extends TenantCtx {
  account: string;
  roles: Role[];
  purposes: string[];
}

@Injectable()
export class CheckInService {
  private readonly key: Buffer;
  private readonly repository: CheckInRepository;

  constructor(pool: Pool | null, encryptionKey: string, private readonly audit = new AuditService(pool, encryptionKey)) {
    this.key = createHash('sha256').update(encryptionKey).digest();
    this.repository = new CheckInRepository(pool);
  }

  async create(actor: CheckInActor, input: CheckInCreateReq): Promise<CheckIn> {
    this.authorize(actor);
    const createdAt = new Date().toISOString();
    const row = await this.repository.insert(actor, {
      account: actor.account,
      studentId: actor.studentId ?? actor.userId ?? '',
      clientId: input.client_id,
      clientTs: input.client_ts,
      mood: input.mood,
      note: input.note == null ? undefined : this.encrypt(input.note),
      createdAt,
    });
    await this.audit.recordPersistent({
      action: 'check_in.create', resourceType: 'check_in', resourceId: row.id, result: 'allow',
    }, { tenantId: actor.tenantId, account: actor.account });
    return this.toPublic(row);
  }

  async list(actor: CheckInActor, query: Record<string, unknown> = {}): Promise<Page<CheckIn>> {
    this.authorize(actor);
    const limit = Math.min(Math.max(Number(query.limit) || 20, 1), 100);
    const rawCursor = Number(query.cursor);
    const cursor = Number.isInteger(rawCursor) && rawCursor > 0 ? rawCursor : 0;
    const page = await this.repository.list(actor, actor.studentId ?? actor.userId ?? '', { limit, cursor });
    await this.audit.recordPersistent({ action: 'check_in.list', resourceType: 'check_in', result: 'allow' }, {
      tenantId: actor.tenantId, account: actor.account,
    });
    return { items: page.rows.map((row) => this.toPublic(row)), next_cursor: page.hasMore ? String(cursor + limit) : null };
  }

  async latest(actor: CheckInActor): Promise<CheckIn | null> {
    this.authorize(actor);
    const row = await this.repository.latest(actor, actor.studentId ?? actor.userId ?? '');
    return row ? this.toPublic(row) : null;
  }

  private authorize(actor: CheckInActor) {
    if (!actor.roles.includes(Role.student)) throw new Problem(403, 'FORBIDDEN', '当前角色无权访问');
    if (!actor.purposes.includes(Purpose.growth)) {
      throw new Problem(403, 'PURPOSE_DENIED', '目的码不允许');
    }
    if (!actor.studentId && !actor.userId) throw new Problem(422, 'VALIDATION_FAILED', '缺少学生');
  }

  private toPublic(row: StoredCheckIn): CheckIn {
    const note = row.note_ciphertext && row.note_iv && row.note_tag ? this.decrypt(row.note_ciphertext, row.note_iv, row.note_tag) : undefined;
    return { id: row.id, mood: row.mood as CheckIn['mood'], ...(note === undefined ? {} : { note }), created_at: new Date(row.created_at).toISOString() };
  }

  private encrypt(value: string) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]).toString('base64');
    return { ciphertext, iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64') };
  }

  private decrypt(ciphertext: string, iv: string, tag: string) {
    const decipher = createDecipheriv('aes-256-gcm', this.key, Buffer.from(iv, 'base64'));
    decipher.setAuthTag(Buffer.from(tag, 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(ciphertext, 'base64')), decipher.final()]).toString('utf8');
  }
}

