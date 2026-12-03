import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadEnvFile } from 'node:process';
import { PORTS } from '@yunling/contracts';

for (const file of [
  resolve(process.cwd(), '.env.local'),
  resolve(process.cwd(), 'backend', '.env.local'),
  resolve(__dirname, '../../.env.local'),
  resolve(__dirname, '../.env.local'),
]) {
  if (existsSync(file)) {
    loadEnvFile(file);
    break;
  }
}

const DEV_JWT_FALLBACK = 'local-development-jwt-secret-change-me';
const DEV_DATA_FALLBACK = 'local-development-data-key-change-me';
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

export function isRemoteDatabaseUrl(databaseUrl?: string): boolean {
  if (!databaseUrl) return false;
  try {
    const parsed = new URL(databaseUrl);
    return !LOCAL_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return true;
  }
}

export function assertHighEntropySecret(name: string, value: string | undefined, disallowedFallback: string): string {
  if (!value || value === disallowedFallback) {
    throw new Error(`${name} must be explicitly configured with a non-default high-entropy secret (>= 32 bytes)`);
  }
  if (Buffer.byteLength(value, 'utf8') < 32 || new Set(value).size < 8) {
    throw new Error(`${name} entropy is insufficient (requires >= 32 bytes and diverse character set)`);
  }
  return value;
}

export function validateRuntimeConfig(env: NodeJS.ProcessEnv = process.env) {
  const strict = env.NODE_ENV === 'production' || isRemoteDatabaseUrl(env.DATABASE_URL);
  const jwtSecret = strict
    ? assertHighEntropySecret('JWT_SECRET', env.JWT_SECRET, DEV_JWT_FALLBACK)
    : (env.JWT_SECRET || DEV_JWT_FALLBACK);
  const dataEncryptionKey = strict
    ? assertHighEntropySecret('DATA_ENCRYPTION_KEY', env.DATA_ENCRYPTION_KEY, DEV_DATA_FALLBACK)
    : (env.DATA_ENCRYPTION_KEY || DEV_DATA_FALLBACK);
  if (env.NODE_ENV === 'production' && !env.DATABASE_URL) {
    throw new Error('DATABASE_URL must be configured in production');
  }
  const rawPort = env.PORT?.trim();
  const parsedPort = rawPort ? Number(rawPort) : PORTS.api;
  const port = Number.isInteger(parsedPort) && parsedPort > 0 && parsedPort <= 65535 ? parsedPort : PORTS.api;
  const host = env.HOST?.trim() || '0.0.0.0';
  const trustProxy = env.TRUST_PROXY === 'true' || env.TRUST_PROXY === '1' || env.NODE_ENV === 'production';
  return {
    host,
    port,
    trustProxy,
    jwtSecret,
    accessTtlSec: 15 * 60,
    refreshTtlSec: 7 * 24 * 3600,
    databaseUrl: env.DATABASE_URL,
    dataEncryptionKey,
    corsOrigins: (env.CORS_ORIGINS ?? `http://localhost:${PORTS.web},http://localhost:${PORTS.miniappH5}`).split(',').map((s) => s.trim()).filter(Boolean),
    enableDevLogin: env.ENABLE_DEV_LOGIN !== 'false' && env.NODE_ENV !== 'production',
  };
}

export const config = validateRuntimeConfig(process.env);

export function isDevLoginEnabled(): boolean {
  return config.enableDevLogin && process.env.ENABLE_DEV_LOGIN !== 'false' && process.env.NODE_ENV !== 'production';
}
