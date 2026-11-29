# 云岭青心 · 微信云托管（CloudRun）+ 腾讯云 PostgreSQL 16 生产部署手册

> **环境诚实声明（`NO_DOCKER_CLI`）**：当前本地开发机（Windows 16 GB）未安装 Docker CLI，严禁伪造本地 `docker build` 日志。根目录 `Dockerfile` 与 `.dockerignore` 已通过逐行静态语法、npm workspace 依赖树隔离模拟（`npm ci --dry-run -w @yunling/contracts -w @yunling/backend`）及构建产物相对路径实证（可随时运行 `npm.cmd run verify:docker` 复验）；**真实容器镜像构建由微信云托管云端 CI/CD 流水线执行**。

---

## 1. 部署拓扑概览

```text
微信小程序（新个人主体 AppID）                教师 / 管理 Web 端
   │  wx.cloud.callContainer（免备案内网通道）      │  HTTPS + CORS 白名单
   │  timeout=14s, 读<=1000KiB / 写<=100KiB        │
   ▼                                              ▼
┌──────────────────────────────────────────────────────────────────┐
│ 微信云托管服务（WeChat CloudRun · 服务名示例：yunling-api）        │
│ - 多阶段镜像 node:22-bookworm-slim，非 root 运行（USER 1000:1000） │
│ - 监听 0.0.0.0:${PORT:-3000}，TRUST_PROXY=true                   │
│ - HEALTHCHECK: GET http://127.0.0.1:${PORT:-3000}/api/v1/health  │
│ - 外发国产大模型硬超时 <= 12000ms（未配密钥自动走本地检索）         │
└───────────────────────────────┬──────────────────────────────────┘
                                │ 同地域同 VPC 私有网络（10.x.x.x:5432）
                                ▼
┌──────────────────────────────────────────────────────────────────┐
│ 腾讯云托管 PostgreSQL 16（TencentDB for PostgreSQL 16，无 SUPERUSER）│
│ - 迁移/属主账号（MIGRATE_DATABASE_URL）：仅在初始化与发版迁移时使用  │
│ - 应用运行账号（DATABASE_URL = yunling_app）：NOSUPERUSER          │
│   NOCREATEDB NOCREATEROLE NOBYPASSRLS，全量业务租户表 FORCE RLS     │
└──────────────────────────────────────────────────────────────────┘
```

---

## 2. 腾讯云托管 PostgreSQL 16（非 SUPERUSER）逐项兼容审计结论

腾讯云托管 PostgreSQL 16 不向用户开放底层 `postgres` `SUPERUSER`，控制台初始高权限账号为托管管理员（`rolsuper = false`，具备数据库属主与 `CREATEROLE` / `CREATEDB` 权限）。我们对 `backend/migrations/0001–0018`、`backend/migrations/init-roles.sql` 及 `backend/scripts/*` 全部权限敏感语句完成了逐文件审计与本机非 `SUPERUSER` 实测（本机 PG 16.15 迁移账号 `yunling` 本身即为 `rolsuper = false, rolbypassrls = false`）：

### 2.1 权限敏感语法与脚本逐项审计表

| 审计编号 | 涉及文件与位置 | 权限敏感操作 / SQL | 腾讯云 PG16（无 SUPERUSER）兼容性结论 | Slice B 处置与加固措施 |
| :--- | :--- | :--- | :--- | :--- |
| **AUD-01** | `backend/migrations/init-roles.sql` | `CREATE ROLE yunling_app LOGIN PASSWORD '...'`（原仅供本地 Docker 初始化） | **云端不自动执行**；若未先建 `yunling_app` 即跑 `0001_init.sql`，第 316 行 `GRANT ... TO yunling_app` 会报 `42704 role does not exist`；且 PG16 收紧了 `CREATEROLE` 的 `ADMIN OPTION`（若在云控制台预建账号，SQL 跑 `ALTER ROLE` 可能报 `42501`）。 | 新增零硬编码密码的 `backend/scripts/cloud-db-init.cjs`（`npm.cmd run db:cloud-init -w @yunling/backend`）与 `backend/db/cloud-init.sql`：不存在时安全创建最小权限账号，已存在时只读断言 `rolsuper/rolbypassrls/rolcreatedb/rolcreaterole = false` 而不盲目 `ALTER ROLE`。 |
| **AUD-02** | `backend/migrations/0001_init.sql` (L5–L18) | `CREATE EXTENSION IF NOT EXISTS pgcrypto; CREATE EXTENSION IF NOT EXISTS pg_trgm;` | **完全兼容（已加防呆保护）**：`pgcrypto` (1.3) 与 `pg_trgm` (1.6) 在 PG16 均为 `trusted = true` 扩展，非 `SUPERUSER` 库属主可直接创建；且全库 UUID 默认值均采用 PG13+ 原生 `pg_catalog.gen_random_uuid()`，应用层加解密采用 Node `crypto`（AES-256-GCM + HKDF）。 | 在 `0001_init.sql` 外包 `DO $$ ... EXCEPTION WHEN insufficient_privilege OR undefined_file` 容错块：托管管理员执行时正常装齐扩展；受限子账号（无 `public` `CREATE`）执行时亦不报错阻断。 |
| **AUD-03** | `0001`–`0018` 各文件顶部 | `CREATE SCHEMA IF NOT EXISTS iam, org, asm, rsk, col, cnt, com, ai, aud, app_runtime` | **完全兼容**：数据库属主（托管管理员）拥有本库 `CREATE` 权限，无需 `SUPERUSER`；严禁使用 `yunling_app` 执行迁移。 | `cloud-db-init.cjs` 启动即校验迁移账号 ≠ `yunling_app`，并在迁移后对 `public` 与全部 10 个业务 Schema 执行 `REVOKE CREATE ... FROM yunling_app`。 |
| **AUD-04** | `0001_init.sql` (L262–L272) | `aud.audit_event PARTITION BY RANGE (created_at)` + `aud.audit_event_default` | **完全兼容**：PG16 原生声明式分区属标准 DDL，表属主即可创建并开启子表 `FORCE ROW LEVEL SECURITY`。 | 保持 `REVOKE ALL ON aud.audit_event_default FROM yunling_app` 与父表追加只读约束不变。 |
| **AUD-05** | `0011_security_foundations_and_redteam.sql` (L263–L296) & `security-check.cjs` | 遍历 `pg_class` 批量执行 `ALTER TABLE ... ENABLE/FORCE ROW LEVEL SECURITY` 与 `pg_policies` `DROP POLICY` | **发现潜在云端越界风险并已修复**：原条件 `nspname NOT IN ('pg_catalog','information_schema')` 在腾讯云 PG16 上若遇到云厂商内置非属主监控/插件 Schema（如 `tencentdb`、`cron`、`repack`）含同名列，非 `SUPERUSER` 执行 `ALTER TABLE` 会报 `42501 must be owner of table`。 | 精准收敛至 10 个自有业务 Schema（`iam, org, asm, rsk, col, cnt, com, ai, aud, app_runtime`）及 `c.relowner = current_user` 的自有表，既 100% 覆盖全部业务表，又绝不触碰云厂商内置 Schema。 |
| **AUD-06** | `0018_ops_governance_independent.sql` (L157–L166) | `CREATE OR REPLACE FUNCTION app_runtime.get_applied_migration_count() ... LANGUAGE sql SECURITY DEFINER SET search_path = app_runtime, pg_temp` | **完全兼容**：`LANGUAGE sql` 为 `lanpltrusted = true` 可信语言，非 `SUPERUSER` 属主可直接创建 `SECURITY DEFINER` 函数；要求 `migrate.cjs` 与 `0018` 由同一属主账号执行，且调用方无 Schema `CREATE` 权限。 | 保持 `SET search_path = app_runtime, pg_temp` + `REVOKE ALL FROM PUBLIC`；在 `cloud-db-init.cjs` 与 `security-check.cjs` 中增加 `yunling_app` 实调该函数及 `has_schema_privilege(..., 'CREATE') = false` 强校验。 |
| **AUD-07** | `backend/src/infra/db.ts` & `0010` / `0011` / `0017` | `SELECT set_config('app.tenant_id', $1, true)`（事务级 `SET LOCAL` 等价调用） | **完全兼容**：PG16 允许任意普通角色（含 `yunling_app`）在会话/事务内设置带命名空间前缀的自定义 GUC（`app.tenant_id`、`app.user_id`、`app.student_id`），无需修改实例参数表。 | 保持事务内 `set_config(..., true)` 与 RLS 策略 `NULLIF(current_setting('app.tenant_id', true), '')` 双保险不变。 |
| **AUD-08** | `backend/src/common/audit.ts` (L123) | `SELECT pg_advisory_xact_lock(hashtext('audit:' \|\| $1))` | **完全兼容**：`pg_advisory_xact_lock` 与 `hashtext` 默认对 `PUBLIC` 授予 `EXECUTE`，`yunling_app` 在无特权下可正常串行化单租户审计哈希链。 | 无需改动，真库并发审计单测已验证通过。 |
| **AUD-09** | 全量 `0001`–`0018` | `ALTER SYSTEM`、`ALTER DATABASE ... SET`、`EVENT TRIGGER`、`TABLESPACE`、`COPY ... FROM PROGRAM`、`BYPASSRLS`、`OWNER TO postgres` | **零命中（0 处使用）**：仓库无任何依赖底层宿主机文件系统或超级管理员特权的 SQL。 | 保持零特权依赖。 |

> **表数量精确基准说明（`89` vs `92`）**：
> - 在**全新初始化的腾讯云 PostgreSQL 16 实例**上执行 `0001–0018`，10 个自有业务 Schema 共创建 **97 张表**，其中全部多租户表 + `iam.tenant` + `aud.audit_event_default` 共计 **89 张核心表 100% 开启 `ENABLE + FORCE ROW LEVEL SECURITY` 与 `NULLIF` 策略**（其余 8 张为无租户列平台/元数据表：`app_runtime.schema_migrations`、`app_runtime.tenant_registry`、`asm.instrument`、`col.institution`、`cnt.career_card`、`cnt.content_discovery`、`cnt.content_item`、`cnt.content_review`，均已按最小权限显式回收 `yunling_app` 写权限）。
> - 在**本机持久化开发库**上，由于早期历史分支曾遗留 `runtime` Schema 下的 3 张旧表（`demo_user`、`domain_command`、`request_event`），总受控 `FORCE RLS` 表数为 `89 + 3 = 92` 张。`cloud-db-init.cjs` 与 `security-check.cjs` 同时兼容全新云库（精确核验 `>= 89` 张核心表）与本机开发库（核验全部 `92` 张表）。

---

## 3. Dockerfile 静态逐行与路径实证清单

仓库已内置静态校验脚本 `scripts/verify-dockerfile-static.cjs`（执行 `npm.cmd run verify:docker`）：

1. **构建上下文隔离（`.dockerignore`）**：物理屏蔽 `.env`、`.env.*`、`project.private.config.json`、`node_modules`、`dist`、`.git`、`frontend`、`artifacts`、`docs`、`demo-assets`、`*.md`、`*.log`、`**/*.spec.ts`，确保敏感配置与前端工程零字节进入镜像。
2. **Stage 1（`builder`，`node:22-bookworm-slim`）**：
   - `npm ci -w @yunling/contracts -w @yunling/backend --include-workspace-root=false`：已在剔除 `frontend/` 的隔离目录实测退出码 `0`，不拉取 React/Antd/Taro 依赖。
   - 依序构建 `@yunling/contracts`（产出 `contracts/dist/index.js` 与 `contracts/dist/mock/index.js`）与 `@yunling/backend`（产出 `backend/dist/main.js`），随后删除 `backend/dist` 下全部 `*.spec.js*` 单测产物并执行 `npm prune --omit=dev`。
3. **Stage 2（`runner`，`node:22-bookworm-slim`）**：
   - 仅拷贝生产 `node_modules`（保留 `@yunling/contracts -> ../../contracts` 工作区软链）、`contracts/dist`、`backend/dist`、`backend/migrations`（真实迁移目录，含 `0001–0018`）、`backend/db/cloud-init.sql` 及 6 个运维脚本（不含破坏性 `reset-runtime.cjs`）。
   - 文件属主设为 `root:node` + `chmod -R u=rwX,go=rX /app`，并以 `USER 1000:1000` 非 root 身份运行。
   - `ENV HOST=0.0.0.0 PORT=3000 TRUST_PROXY=true`，`HEALTHCHECK` 使用 Node 22 原生 `fetch` 请求 `http://127.0.0.1:${PORT:-3000}/api/v1/health`。

---

## 4. 微信云托管容器参数与超时/冷启动治理

在微信云托管控制台创建服务（建议服务名：`yunling-api`）时，按以下生产基线配置：

| 配置项 | 推荐值 | 说明与约束依据 |
| :--- | :--- | :--- |
| **代码源 / 构建目录** | GitHub 仓库根目录，`Dockerfile` 路径 `./Dockerfile` | 根目录作为构建上下文，才能同时读取 `contracts/` 与 `backend/` |
| **监听端口（目标端口）** | `3000` | 代码无条件优先读取云托管注入的 `process.env.PORT` 并绑定 `0.0.0.0` |
| **规格与实例副本数** | `0.5 核 1 GB`（或 `1 核 2 GB`）；正式演示/评审期设 **`最小副本数 = 1`** | `wx.cloud.callContainer` 网关硬超时为 **`15s`**；若缩容到 `0`，冷启动拉镜像+建连易逼近超时线，关键演示期务必保持 `minNum >= 1` |
| **健康检查路径** | HTTP `GET /api/v1/health`（端口 `3000`，启动宽限 `15s`） | 真库连通时返回 `200 {"status":"ok","data":"postgres",...}`（单次 DB 探活限时 `2s`） |
| **VPC 网络互通** | 绑定与腾讯云 PostgreSQL 16 **同一地域、同一私有网络（VPC）** | 容器通过 `10.x.x.x:5432` 内网直连 PG16，无需开启云数据库公网长期暴露 |
| **网关与外发超时预算** | 云托管网关 `15s` > 小程序端 `14s` > 后端 `AI_TIMEOUT_MS <= 12000ms` | 后端 `LLMProviderAdapter` 已硬夹紧 `<= 12s`，超时或未配密钥自动降级本地知识库检索（`local-rag-v1`） |
| **请求/响应包体预算** | 请求 `<= 100 KiB`、响应 `<= 1000 KiB` | 小程序 `transport.ts` 已内置发送前 UTF-8 字节守卫，超限本地即时友好拦截 |
| **环境变量注入** | 严格参照根目录 `.env.cloud.example` 在控制台注入 | 日常运行容器**只注入 `DATABASE_URL`（`yunling_app`）**，不注入管理员 `DATABASE_MIGRATION_URL` |

---

## 5. 拿到「新个人主体 AppID + 云托管环境」后的最短上线操作步骤

当准备好新个人主体微信小程序 `AppID`、微信云托管环境 ID（如 `prod-xxxx`）与同 VPC 腾讯云 PostgreSQL 16 实例后，按以下 **6 步最短路径** 即可上线：

### 第 1 步：生成高熵生产密钥与数据库双账号口令（本机终端执行，勿入库）

```powershell
node -e "console.log('JWT_SECRET=' + require('crypto').randomBytes(48).toString('base64url'))"
node -e "console.log('DATA_ENCRYPTION_KEY=' + require('crypto').randomBytes(48).toString('base64url'))"
node -e "console.log('YUNLING_APP_PASSWORD=' + require('crypto').randomBytes(24).toString('base64url'))"
```

### 第 2 步：执行腾讯云 PostgreSQL 16 幂等初始化与线上 RLS 自检

在腾讯云 PostgreSQL 控制台创建业务库 `yunling`（UTF8），临时开启带当前出口 IP 白名单的外网地址（或在同 VPC 云主机/Cloud Studio 内网执行），先跑 `--dry-run` 核对脱敏计划，再正式初始化并立即关闭云库外网入口：

```powershell
$env:DATABASE_MIGRATION_URL = "postgres://<云库管理员>:<管理员强密码>@<云库地址>:5432/yunling"
$env:DATABASE_URL = "postgres://yunling_app:<第1步生成的YUNLING_APP_PASSWORD>@<云库地址>:5432/yunling"
$env:DATABASE_SSL = "require"

# 1) 预演检查（零写库、密码自动脱敏）
npm.cmd run db:cloud-init -w @yunling/backend -- --dry-run
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

# 2) 正式执行：创建/核验非属主 yunling_app + 执行 0001–0018 迁移 + 种子官方来源 + 89 核心表 FORCE RLS 端到端自检
npm.cmd run db:cloud-init -w @yunling/backend -- --seed-sources
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

# 3) （可选演示环境）如需灌入脱敏合成演示数据（切勿用于存放真实学生数据的生产库）
# $env:DATA_ENCRYPTION_KEY = "<第1步生成的DATA_ENCRYPTION_KEY>"
# npm.cmd run reset -w @yunling/backend
```

> 完成后，立即在腾讯云 PostgreSQL 控制台**关闭外网地址**，仅保留同 VPC 内网地址 `10.x.x.x:5432` 供微信云托管访问。

### 第 3 步：微信云托管配置环境变量并触发云端镜像部署

1. 进入「微信云托管控制台 -> 服务管理 -> `yunling-api` -> 服务设置 -> 环境变量」，对照 `.env.cloud.example` 填入：
   - `NODE_ENV=production`
   - `HOST=0.0.0.0`
   - `PORT=3000`
   - `TRUST_PROXY=true`
   - `ENABLE_DEV_LOGIN=false`（若为合成数据评审演示环境需体验一键演示身份，可临时显式观察或走正式微信登录绑定）
   - `DATABASE_URL=postgres://yunling_app:<强密码>@<云库内网IP>:5432/yunling`
   - `JWT_SECRET=<第1步生成值>`
   - `DATA_ENCRYPTION_KEY=<第1步生成值>`
   - `CORS_ORIGINS=https://<Web管理端域名>`
2. 在「发布管理」选择目标分支、Dockerfile 路径 `./Dockerfile`、端口 `3000` 点击发布；待流水线构建成功且容器日志打印 `[api] http://0.0.0.0:3000/api/v1  数据：PostgreSQL`、云托管控制台「云调用 / 内网调试」请求 `GET /api/v1/health` 返回 `{"status":"ok","data":"postgres"}` 即表示后端就绪。

### 第 4 步：使用 `cloudrun` 模式编译微信小程序包 `frontend/miniapp/dist`

在本机仓库根目录注入云托管编译期参数并构建微信小程序产物（无需配置服务器合法域名备案）：

```powershell
$env:TARO_APP_TRANSPORT = "cloudrun"
$env:TARO_APP_CLOUD_ENV = "prod-xxxxxxxxxxxxxxxx"   # 替换为真实云托管环境 ID
$env:TARO_APP_CLOUD_SERVICE = "yunling-api"         # 替换为真实云托管服务名
$env:TARO_APP_API_BASE = "/api/v1"

npm.cmd run build:weapp
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
```

### 第 5 步：写入本地忽略的私有 `AppID` 配置（严禁入库）

`frontend/miniapp/project.config.json` 已固定使用安全占位 `"appid": "touristappid"`；请在受 `.gitignore` 忽略的 `frontend/miniapp/project.private.config.json` 中填入新个人主体 `AppID`：

```json
{
  "appid": "wx替换为主人新申请的个人主体AppID",
  "projectname": "yunling-qingxin-miniapp",
  "setting": {
    "urlCheck": true
  }
}
```

### 第 6 步：通过微信开发者工具上传体验版并真机验绿

- 本机微信开发者工具参考路径：`D:\Basical App\Work App\微信web开发者工具\微信开发者工具.exe`（命令行工具位于同目录 `cli.bat`）。
- 导入目录：`D:\Orca\workspaces\Yunlingqingxin\feat-checkin-pg-repo\frontend\miniapp`（`miniprogramRoot` 自动指向 `dist/`）。
- 在微信公众平台「开发管理 -> 云托管」确认该新 `AppID` 已关联上述 `TARO_APP_CLOUD_ENV` 环境（若跨账号使用环境共享，确认授权已生效）。
- 点击开发者工具顶部「上传」发布体验版（例如版本号 `0.1.0-rc1`），用手机微信扫码打开体验版：
  1. 进入登录/激活页，验证无 `localhost` 请求报错、请求经 `wx.cloud.callContainer` 正常返回；
  2. 完成学生心情记录、发现内容浏览、AI 成长助手对话与家长端周摘要查看，并在云托管日志中确认状态码 `200` 且响应耗时 `< 3s`。
