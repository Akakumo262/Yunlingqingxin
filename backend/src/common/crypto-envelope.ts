import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from 'node:crypto';

export interface EnvelopeAad {
  tenantId: string;
  table: string;
  recordId: string;
  subjectId: string;
  field: string;
  keyVersion?: number;
}

export interface EncryptedEnvelope {
  ciphertext: string;
  iv: string;
  tag: string;
  keyVersion: number;
}

/**
 * 统一密码学信封底座（ARCH-01 / P0-05）：
 * - HKDF-SHA256 按模块域派生独立 256-bit 子密钥；
 * - AES-256-GCM 强制 setAAD 绑定 (tenantId|table|recordId|subjectId|field|v${keyVersion})，杜绝跨记录/跨字段/跨租户密文移植；
 * - hmacLookup 提供带租户隔离的不可逆检索摘要（学籍号、监护人手机号）。
 */
export class CryptoEnvelopeService {
  private readonly keyRing: Map<number, Buffer>;
  private readonly derivedCache = new Map<string, Buffer>();
  public readonly currentVersion: number;

  constructor(
    masterKey = 'local-development-data-key-change-me',
    currentVersion = 1,
    previousKeys: Record<number, string> = {},
  ) {
    this.currentVersion = currentVersion;
    this.keyRing = new Map<number, Buffer>();
    for (const [ver, raw] of Object.entries(previousKeys)) {
      this.keyRing.set(Number(ver), Buffer.from(raw, 'utf8'));
    }
    this.keyRing.set(currentVersion, Buffer.from(masterKey, 'utf8'));
  }

  private deriveDomainKey(domain: string, keyVersion = this.currentVersion): Buffer {
    const cacheKey = `${keyVersion}:${domain}`;
    const cached = this.derivedCache.get(cacheKey);
    if (cached) return cached;
    const master = this.keyRing.get(keyVersion);
    if (!master) throw new Error(`Unknown encryption key version: v${keyVersion}`);
    const derived = Buffer.from(hkdfSync('sha256', master, 'yunling-v1', domain, 32));
    this.derivedCache.set(cacheKey, derived);
    return derived;
  }

  private serializeAad(aad: EnvelopeAad, keyVersion: number): Buffer {
    if (!aad.tenantId || !aad.table || !aad.recordId || !aad.subjectId || !aad.field) {
      throw new Error('CryptoEnvelope AAD requires non-empty tenantId, table, recordId, subjectId, and field');
    }
    return Buffer.from(
      `${aad.tenantId}|${aad.table}|${aad.recordId}|${aad.subjectId}|${aad.field}|v${keyVersion}`,
      'utf8',
    );
  }

  encrypt(domain: string, plaintext: string, aad: EnvelopeAad): EncryptedEnvelope {
    const keyVersion = aad.keyVersion ?? this.currentVersion;
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.deriveDomainKey(domain, keyVersion), iv);
    cipher.setAAD(this.serializeAad(aad, keyVersion));
    const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]).toString('base64');
    return {
      ciphertext,
      iv: iv.toString('base64'),
      tag: cipher.getAuthTag().toString('base64'),
      keyVersion,
    };
  }

  decrypt(
    domain: string,
    envelope: { ciphertext: string; iv: string; tag: string; keyVersion?: number | null },
    aad: EnvelopeAad,
  ): string {
    const keyVersion = envelope.keyVersion ?? aad.keyVersion ?? 1;
    const decipher = createDecipheriv(
      'aes-256-gcm',
      this.deriveDomainKey(domain, keyVersion),
      Buffer.from(envelope.iv, 'base64'),
    );
    decipher.setAAD(this.serializeAad(aad, keyVersion));
    decipher.setAuthTag(Buffer.from(envelope.tag, 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(envelope.ciphertext, 'base64')), decipher.final()]).toString('utf8');
  }

  hmacLookup(tenantId: string, domain: string, normalized: string): string {
    if (!tenantId) throw new Error('hmacLookup requires tenantId');
    const lookupKey = this.deriveDomainKey(`hmac:${domain}`, this.currentVersion);
    return createHmac('sha256', lookupKey)
      .update(`${tenantId}:${normalized.trim().toLowerCase()}`, 'utf8')
      .digest('hex');
  }
}
