# syntax=docker/dockerfile:1
# ==============================================================================
# 云岭青心（@yunling/backend）生产级多阶段非 root 容器构建文件
# 适配平台：微信云托管（WeChat CloudRun）+ 同 VPC 腾讯云 PostgreSQL 16
# ==============================================================================

# ── Stage 1: Builder（安装精准 Workspace 依赖、编译 contracts + backend、剔除测试与开发依赖） ──
FROM node:22-bookworm-slim AS builder

WORKDIR /app

# 仅拷贝后端与契约包清单，最大化利用 Docker 层缓存（frontend/ 已由 .dockerignore 物理隔离）
COPY package.json package-lock.json ./
COPY contracts/package.json ./contracts/package.json
COPY backend/package.json ./backend/package.json

# 仅安装 @yunling/contracts 与 @yunling/backend 所需依赖树，不拉取前端包
RUN npm ci -w @yunling/contracts -w @yunling/backend --include-workspace-root=false

# 先编译前后端唯一契约包 @yunling/contracts -> contracts/dist
COPY contracts/tsconfig.json ./contracts/tsconfig.json
COPY contracts/src ./contracts/src
RUN npm run build -w @yunling/contracts

# 编译后端服务 @yunling/backend -> backend/dist，并物理移除单测编译产物
COPY backend/tsconfig.json backend/nest-cli.json ./backend/
COPY backend/src ./backend/src
RUN npm run build -w @yunling/backend \
  && find backend/dist -type f \( -name "*.spec.js" -o -name "*.spec.js.map" -o -name "*.test.js" -o -name "*.test.js.map" \) -delete

# 裁剪 devDependencies（保留生产 dependencies 及 node_modules/@yunling/contracts 工作区软链）
RUN npm prune --omit=dev -w @yunling/contracts -w @yunling/backend --include-workspace-root=false \
  && npm cache clean --force

# ── Stage 2: Runner（最小化运行时镜像、只读代码属主、非 root UID/GID 1000:1000） ──
FROM node:22-bookworm-slim AS runner

WORKDIR /app

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000 \
    TRUST_PROXY=true

# 代码与依赖文件统一归属 root:node 且对运行态 node 用户只读，防止运行时篡改
COPY --from=builder --chown=root:node /app/package.json ./package.json
COPY --from=builder --chown=root:node /app/node_modules ./node_modules
COPY --from=builder --chown=root:node /app/contracts/package.json ./contracts/package.json
COPY --from=builder --chown=root:node /app/contracts/dist ./contracts/dist
COPY --from=builder --chown=root:node /app/backend/package.json ./backend/package.json
COPY --from=builder --chown=root:node /app/backend/dist ./backend/dist

# 拷贝 SQL 迁移（0001–0018）、云数据库预检 SQL 模板及运维初始化/安全核验脚本
# 注：backend/scripts/migrate.cjs 与 cloud-db-init.cjs 通过 path.join(__dirname, '..', 'migrations') 解析迁移目录
COPY --chown=root:node backend/migrations ./backend/migrations
COPY --chown=root:node backend/db ./backend/db
COPY --chown=root:node \
  backend/scripts/load-env.cjs \
  backend/scripts/pg-ssl.cjs \
  backend/scripts/migrate.cjs \
  backend/scripts/cloud-db-init.cjs \
  backend/scripts/seed-content-sources.cjs \
  backend/scripts/security-check.cjs \
  ./backend/scripts/

# 最小化目录权限：赋予群组读取与目录遍历权限，严禁 node 运行用户写应用目录
RUN chmod -R u=rwX,go=rX /app

# 显式切换至非 root 用户（node:node -> UID 1000 / GID 1000）
USER 1000:1000

EXPOSE 3000

# 使用 Node 22 原生 fetch 探活（零 curl 额外二进制依赖），动态读取云托管注入的 PORT 环境变量
HEALTHCHECK --interval=30s --timeout=4s --start-period=15s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/api/v1/health').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]

CMD ["node", "backend/dist/main.js"]
