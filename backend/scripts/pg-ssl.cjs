const fs = require('node:fs');

/**
 * 构建兼容本机 PG16、微信云托管同 VPC 内网 PG16 与腾讯云 PG16 SSL 连接的 Pool 配置。
 * - 默认（未开启 DATABASE_SSL 且 URL 未声明 sslmode）：直连（适用于本地与云托管同 VPC 私有网络）；
 * - DATABASE_SSL=disable：显式关闭 TLS；
 * - DATABASE_SSL=require：启用 TLS（若配置 DATABASE_SSL_CA 或 DATABASE_SSL_CA_FILE 则启用严格 CA 校验，否则兼容云数据库自签证书）；
 * - DATABASE_SSL=verify-full：强制验证服务端证书链与主机名（必须提供 CA 或使用系统受信根证书）。
 */
function buildPgPoolConfig(connectionString, extra = {}, env = process.env) {
  const cfg = { connectionString, ...extra };
  const mode = (env.DATABASE_SSL || '').trim().toLowerCase();
  const inlineCa = env.DATABASE_SSL_CA ? env.DATABASE_SSL_CA.replace(/\\n/g, '\n').trim() : '';
  const caFile = (env.DATABASE_SSL_CA_FILE || '').trim();
  const ca = inlineCa || (caFile && fs.existsSync(caFile) ? fs.readFileSync(caFile, 'utf8') : undefined);

  if (mode === 'disable' || mode === 'false' || mode === '0') {
    cfg.ssl = false;
  } else if (mode === 'verify-full') {
    cfg.ssl = ca ? { rejectUnauthorized: true, ca } : { rejectUnauthorized: true };
  } else if (mode === 'require' || mode === 'true' || mode === '1') {
    cfg.ssl = ca ? { rejectUnauthorized: true, ca } : { rejectUnauthorized: false };
  } else if (ca) {
    cfg.ssl = { rejectUnauthorized: true, ca };
  }
  return cfg;
}

function resolveMigrateDatabaseUrl(env = process.env) {
  return env.MIGRATE_DATABASE_URL || env.DATABASE_MIGRATION_URL || env.DATABASE_URL;
}

module.exports = { buildPgPoolConfig, resolveMigrateDatabaseUrl };
