# 云岭青心 · 青少年成长学习与资源协同平台

面向县域教体局、团委与学校的青少年成长学习与家校社协同支持平台。学生端与家长端采用 Taro 微信小程序（兼容 H5 竖屏预览），教师端、心理教师端、校外机构端、教体局/团委治理端与独立安全审计端采用 React + Ant Design Web 工作台，后端采用 NestJS + Fastify + PostgreSQL 16 独立领域仓储架构。

| 目录 | 模块定位 | 默认端口 | 当前状态 |
|---|---|---|---|
| `contracts/` | 前后端唯一共享契约：118 个接口、Zod 校验、合成内容库、模拟后端、68 项全链路验收 | `3000`（模拟后端） | 完成 |
| `backend/` | 正式后端（NestJS + Fastify + PostgreSQL 16）：**118/118 接口全部落地独立 PG16 仓储（零 mock 回退）**、`0001–0018` 幂等迁移、全量租户表 `FORCE RLS`、AES-256-GCM 信封加密、SHA-256 哈希审计链 | `3000`（自动避让支持 `3101`） | 完成（真库 68/68 全绿） |
| `frontend/web/` | 教师端 + 心理端 + 治理/运营/审计工作台（React + Ant Design），26 个页面（支持 `If-Match` 乐观锁与单飞续期） | `5173` | 完成 |
| `frontend/miniapp/` | 学生端 + 家长端（Taro 4 微信小程序 + H5），18 个页面（支持 `http` / 微信云托管 `cloudrun` 双模通信） | `10086` | 完成 |

---

## 一、快速启动：两种演示模式按需选择

### 模式 A：本机 PostgreSQL 16 真实数据库 0 元一键演示（答辩汇报 / 评委查验首选）

无需云服务器、域名备案或商业大模型密钥，一条命令自动完成 PG16 迁移校验、合成种子重置、三端拉起与 HTTP `200` 探活（默认使用 `3000 / 5173 / 10086`，若端口被外部项目占用自动切换至空闲隔离端口，绝不误杀外部进程）：

- **完整操作手册、13 角色合成账号速查表与 3 分钟答辩黄金动线**：请阅读 **[docs/LOCAL_DEMO_GUIDE.md](docs/LOCAL_DEMO_GUIDE.md)**

```powershell
# 一键启动三端 PG16 真库演示（或直接双击 scripts\start-local-demo.cmd）
npm.cmd run demo:start

# 演示结束一键停服清场并恢复初始干净种子库（或双击 scripts\stop-local-demo.cmd）
node scripts/stop-local-demo.cjs --reset-db
# 仅停服不重置数据库可使用：npm.cmd run demo:stop
```

### 模式 B：免数据库极速预览（前端日常开发 / 未安装 PostgreSQL 的电脑）

仅需 Node.js >= 22，无需安装数据库、Docker 或配置任何密钥（详见 **[docs/成员上手指南.md](docs/成员上手指南.md)**）：

```bash
npm run setup       # 首次执行：安装依赖并构建共享契约包
npm run demo        # 同时启动内存模拟后端 + Web 工作台 + 小程序 H5 预览，Ctrl+C 一起停止
npm run check       # 全量快速自检：类型检查 + 68 项契约验收
```

Windows 下也可直接双击根目录 `启动演示.bat`。启动后访问：

- **教师端 / 管理工作台**：<http://localhost:5173>（登录页下方直接点击任一角色卡片进入）
- **学生端 / 家长端（H5 预览）**：<http://localhost:10086>（点击“我是学生”或“我是家长”）

---

## 二、118/118 独立 PostgreSQL 16 正式工程架构与安全合规基线

1. **100% 独立领域仓储（零 mock 回退）**：覆盖打卡、身份与日常授权、成长问卷、安全预警、加密个案与转介、科普与生涯、AI 成长助手（无外部密钥自动切换本地 `local-rag-v1` 检索且危机护栏绝对前置）、匿名成长圈、学习计划与五育活动、面谈预约与家校沟通、多校区域治理与运维审计共 **11 大模块 118 个接口**（详见 [`backend/MIGRATION_MATRIX.md`](backend/MIGRATION_MATRIX.md)）。
2. **数据库强隔离（`FORCE RLS` + 非属主最小权限）**：应用运行时使用非属主受限角色 `yunling_app`（`NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS`），事务内通过 `SET LOCAL app.tenant_id` 绑定租户，全部核心多租户表强制开启 `ENABLE + FORCE ROW LEVEL SECURITY`。
3. **信封加密与不可篡改审计链**：高敏字段采用 HKDF 派生密钥 + `AES-256-GCM` 带四元组 `AAD` 信封加密；`aud.audit_event` 对运行账号回收 `UPDATE / DELETE / TRUNCATE`，由 `pg_advisory_xact_lock` 串行生成 SHA-256 防篡改哈希链。
4. **产品伦理与隐私硬红线**：学生端与家长端零风险等级标签（不出现 `L0–L3`、“风险”“高危”等字样）、不计连续打卡天数与排名、所有采集均可跳过并支持随时撤回可选授权；家长摘要绝不含问卷分数、逐日心情或咨询明细；区域统计强制 `<10` 人学校 K-匿名保护防差分反推。

---

## 三、构建、测试与全链路门禁命令

在 Windows PowerShell 5.1 下统一使用 `npm.cmd` / `npx.cmd`：

```powershell
# 1. 静态类型检查、三端构建与小程序传输层单测
npx.cmd tsc --noEmit -p backend/tsconfig.json
npm.cmd run build                 # 编译 contracts + backend + web
npm.cmd run build:weapp           # 编译微信小程序包 frontend/miniapp/dist/weapp
npm.cmd run test:miniapp          # 小程序 http/cloudrun 双模传输层单测（5/5）
npm.cmd run verify:docker         # Dockerfile 与 .dockerignore 多阶段非 root 静态校验

# 2. PostgreSQL 16 幂等迁移、RLS 安全门禁与全链路真库验收
npm.cmd run migrate -w @yunling/backend        # 执行 0001–0018 幂等迁移
npm.cmd run reset -w @yunling/backend          # 重置干净合成演示种子数据
npm.cmd run security:test -w @yunling/backend  # FORCE RLS 与非属主最小权限门禁
npm.cmd run accept                             # 运行 68 项全链路业务与安全红线验收
npm.cmd run smoke:portals                      # 三端（小程序 + Web + PG16）联调冒烟验证
```

---

## 四、跨端核心业务走查动线（6 步联调验证）

1. **学生端自主行动**：小程序点击“我是学生” → 选择今日心情天气 → 完成今日小行动（成长护照新增一枚印记）→ 在“发现”报名一场五育活动。
2. **师长活动见证**：Web 切换“班主任” → 打开“五育活动”查看签到码；学生端输入签到码并写两句感悟；班主任点击“做见证”，学生成长护照实时呈现老师见证记录。
3. **班级内容推荐**：Web“班主任”在“内容与话术”挑一篇文章点击“推荐给全班” → 学生端首页出现“老师推荐”并收到通知。
4. **主动求助闭环**：学生端点击“我想找人说”提交留言 → Web“班主任”首页待办实时出现提醒，点击“我来跟进”后学生端进度更新为“老师看到了”（系统超时上报升级绝不误标为“老师看到了”）。
5. **温和家校沟通**：Web“班主任”向家长发送一张沟通单 → 小程序“我是家长”查收并回复 → 班主任实时收到回执通知。
6. **受控破窗与审计**：Web“校领导”对一条个案发起带理由的限时紧急访问 → Web“安全审计”核验 SHA-256 哈希链审计留痕并完成复核。

---

## 五、文档导航

- **[docs/LOCAL_DEMO_GUIDE.md](docs/LOCAL_DEMO_GUIDE.md)**：本机 0 元 PostgreSQL 16 真实数据库一键启停指南、13 角色合成账号速查与 12.10 答辩 3 分钟动线
- **[docs/成员上手指南.md](docs/成员上手指南.md)**：团队成员分工快速入口（免数据库预览、前端、后端、内容增补、测试走查）
- **[docs/前后端对齐契约.md](docs/前后端对齐契约.md)**：端口、118 接口约定、页面映射、跨端联动表与十条产品红线
- **[docs/CLOUDRUN_DEPLOY_GUIDE.md](docs/CLOUDRUN_DEPLOY_GUIDE.md)**：微信云托管（CloudRun）多阶段非 root 容器 + 腾讯云 PostgreSQL 16（非 SUPERUSER）生产部署手册
- **[backend/MIGRATION_MATRIX.md](backend/MIGRATION_MATRIX.md)**：118 个接口独立 PostgreSQL 16 领域仓储迁移全景矩阵
- **[docs/后端交接说明.md](docs/后端交接说明.md)** 与 **[AGENTS.md](AGENTS.md)**：工程规范与协作约定
- 《云岭青心》产品说明.md、《云岭青心》技术路径.md：需求与架构设计文档
