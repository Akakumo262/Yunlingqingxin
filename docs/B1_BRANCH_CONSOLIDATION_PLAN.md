# 云岭青心 · B-1 分支整合、历史资产处置与 PR 合并预案

> **只读核查声明**：本预案全部基于只读 Git / 远端引用查询（`git show-ref`、`git log`、`git diff --name-status`、`git ls-remote origin` 及 GitHub 只读 Commit 元数据）生成，**零切换分支、零修改 `main` 或 `origin/main`、零删除任何分支**。

---

## 1. 全仓分支精确拓扑与成因诊断

截至 Slice B 执行时刻，仓库本地与远端 5 条关键引用的精确提交拓扑如下：

```text
[根 A: 701af9a（2026-11-12 G0 59接口初始交接包）]
 ├──► backend/dev & origin/backend/dev & backup/backend-dev-8f76fec @ 8f76fec（5 commits，停留在旧 59 接口契约）
 │      └── 5c4bd70 -> e5f00f1 -> e24309f -> 5062e2d -> 8f76fec (feat: add discover integration and cloud handoff)
 │
 ├──► backend/rework & origin/backend/rework & backup/main-before-ynugyz @ 397effb（11 commits，118 接口早期后端草稿）
 │      └── f0d0c5a -> ec62532 -> 74b3ef6 -> 1929291..397effb (feat: load local environment automatically)
 │
 └──► GitHub 远端 origin/main @ d7bf0f0（15 commits，远端真实主线！）
        └── f0d0c5a -> ec62532 -> 74b3ef6 -> 98fe68e..977ba9f（与 cc11e59 内容等价的 8 个提交）
            └── 77b939c (工程：面向全体成员的一键安装、演示、自检、打包与上手指南)
                └── 6accbda (工程：恢复换行设置，构建缓存不再入库)
                    └── d7bf0f0 (工程：一键演示固定后端端口，不受外部 PORT 变量影响)

[根 B: b3235dd（本地执行邮箱清洗重写后的等价根提交，对应原 701af9a）]
 └──► 本地 main & 本地缓存 refs/remotes/origin/main @ cc11e59（12 commits，内容等价于远端 977ba9f）
        └── bef6fc0 -> 8b3c35d -> ... -> db7cae3（118/118 独立 PG16 仓储大圆满，已推 origin/ynugyz/feat-checkin-pg-repo）
            └── eecac0f（Slice A：小程序双模 cloudrun 适配 + 三端 PG16 联调对齐）
                └── <Slice B HEAD>（Dockerfile + 云 PG16 兼容初始化 + 软著提取/说明书大纲 + B-1 预案）
```

### 关键拓扑发现（PR 合并前必知！）

1. **本地 `remotes/origin/main` 缓存滞后与根提交重写分叉**：
   - 本地仓库尚未执行 `git fetch origin main`，因此本地缓存的 `refs/remotes/origin/main` 仍显示 `cc11e59`，而 GitHub 远端真实 `refs/heads/main` 已前进至 **`d7bf0f0`**。
   - 因本地曾对 `main` 做过历史作者邮箱脱敏重写（由根 `701af9a` 重写为根 `b3235dd` -> `cc11e59`），`ynugyz/feat-checkin-pg-repo` 与远端 `origin/main` (`d7bf0f0`) 在 Git DAG 上属于不同根 SHA；但 **`cc11e59` 与远端 `977ba9f` 的代码树等价**。
   - 远端 `origin/main` 在 `977ba9f` 之后新增了前端/工程协作者提交的 **3 个纯工程化提交**（`77b939c`、`6accbda`、`d7bf0f0`），新增了 `docs/成员上手指南.md`、`tools/setup.cjs`、`tools/demo.cjs`、`tools/check.cjs`、`tools/pack.cjs`、`启动演示.bat`、`启动演示.sh`、`.claude/launch.json` 并移除了误入库的 `backend/tsconfig.tsbuildinfo`。
2. **早期分支作者头风险**：
   - `backend/dev` (`8f76fec`) 中间提交（`e5f00f1`、`e24309f`、`5062e2d`）及 `refs/original/refs/heads/main` (`178838f`) 含有历史非 `noreply` 个人邮箱头，**严禁直接 `git merge backend/dev` 或原样 `cherry-pick` 保留旧作者头推向主线**（会触发 GitHub `GH007` 隐私拦截或污染主线历史）。

---

## 2. `backend/dev`（`8f76fec`）相对主线全部差异资产逐项处置清单

通过 `git diff --name-status 701af9a..8f76fec` 全量盘点，`backend/dev` 共涉及 **41 个文件变更**，按模块分类给出明确处置建议：

| 资产分组 | 涉及路径（`backend/dev @ 8f76fec`） | 与当前 `ynugyz/feat-checkin-pg-repo` 对比现状 | 处置决策 | 处置理由与执行方式 |
| :--- | :--- | :--- | :--- | :--- |
| **A. 离线静态评审原型包** | `分享评审版-学生端-家长端/README.md`<br>`分享评审版-学生端-家长端/index.html`<br>`分享评审版-学生端-家长端/student.html`<br>`分享评审版-学生端-家长端/parent.html`<br>`分享评审版-学生端-家长端/app.js`<br>`分享评审版-学生端-家长端/styles.css`<br>`分享评审版-学生端-家长端/评审意见模板.md`（共 7 个文件） | 主线无此目录；属于早期无后端依赖的纯静态双端汇报页 | **归档备份（不合入 `main` 代码树）** | 该目录与正式 Taro 小程序（18 页）存在双份 UI 维护分叉，且合入仓库会干扰软著代码扫描与工程结构；建议导出到本地非入库归档目录（如 `D:\Research Data\...\archive\share-review-html-8f76fec\`）并在远端短期保留只读标签或 `backup/backend-dev-8f76fec` 本地备份引用。 |
| **B. 小程序发现页外链扩展** | `frontend/miniapp/src/pages/external/index.tsx`<br>`frontend/miniapp/src/pages/external/index.config.ts`<br>`frontend/miniapp/src/pages/index/tabs/Discover.tsx`<br>`frontend/miniapp/src/pages/content/index.tsx`<br>`frontend/miniapp/src/components/ContentRow.tsx`<br>`frontend/miniapp/src/app.config.ts`<br>`frontend/miniapp/src/pages/login/index.tsx`（共 7 个文件） | 主线小程序固定为 **18 个页面**（契约 `fd13f54` + 68 项验收 + 本轮软著说明书大纲均严格锁定 18 页）；且个人主体小程序**不支持配置 `<WebView>` 业务域名白名单**！ | **废弃不合入（核心元数据能力已被主线吸收）** | 1) 个人主体微信小程序后台无法配置 `WebView` 业务域名，`pages/external` 在真机必被微信拦截；<br>2) 外部权威来源白名单、URL+SHA-256 去重与 `robots.txt` 校验已由主线 `0006_content_discovery.sql` + `seed-content-sources.cjs` + `import:content` 完整实现；<br>3) 不新增第 19 页可保持 `contracts` 与 18 页契约 100% 稳定。 |
| **C. 旧版 59 接口契约微调** | `contracts/src/dto.ts`<br>`contracts/src/enums.ts`<br>`contracts/src/mock/data.ts`<br>`docs/前后端对齐契约.md`（共 4 个文件） | 基于 `ecec898` 之前的 **59 接口旧版契约**修改；当前主线已升级为 **118 接口 + 68 项验收** | **废弃丢弃** | 直接合入会回退 59 个新增接口定义并破坏前端与 `accept` 68/68；发现流元数据已在主线 `0006` 与 `ContentCareerService` 独立演进。 |
| **D. 交接提示词文档** | `docs/CLOUD_优化任务提示词.md`（1 个文件） | 早期面向 59 接口阶段的 AI 任务提示词草稿，目标已被 `118/118` 独立 PG16 仓储 + Slice A/B 全面超越完成 | **归档备份（不合入 `main`）** | 文中写有“保留 59 个接口”等过时口径，合入 `docs/` 会误导后续协作者；本地留存 `backup/backend-dev-8f76fec` 备查即可。 |
| **E. Windows 本地一键启动脚本** | `启动云岭青心.cmd`（1 个文件） | 内含硬编码本机绝对路径 `D:\Research Data\2026yunlingqinxing\...`；且远端 `origin/main` (`77b939c` + `d7bf0f0`) 已正式合入跨平台相对路径版 `启动演示.bat` + `tools/demo.cjs` | **废弃丢弃** | 含个人电脑目录硬编码，其他成员无法运行；直接使用 `origin/main` 已有的 `启动演示.bat` / `tools/demo.cjs`。 |
| **F. 早期过渡态后端与旧迁移** | `backend/.env.example`, `backend/README.md`, `backend/package.json`, `backend/tsconfig.json`, `backend/migrations/0001_init.sql`, `0002_runtime_seed.sql`, `0003_domain_commands.sql`, `0004_discover_fields.sql`, `backend/scripts/migrate.cjs`, `security-check.cjs`, `backend/src/app.module.ts`, `common/*`, `config.ts`, `infra/*`, `modules/*`（共 21 个文件） | 采用旧 `runtime` Schema 单控制器事件回放模型；当前分支已完成 `0001–0018` 全量 **118/118 独立领域 Service/Repository**、信封加密 AAD、串行哈希审计链与真库 `accept 68/68` | **废弃丢弃（已被主线 100% 替代超越）** | 包括此前在开发机遗留 `runtime.*` 3 张旧表的 `0002_runtime_seed` / `0003_domain_commands` 均属过渡方案，已被 `app_runtime.*` 11 大独立模块彻底取代。 |

> **结论汇总**：`backend/dev @ 8f76fec` 的 **41 个差异文件无需向 `ynugyz/feat-checkin-pg-repo` 或 `main` 合入任何代码行**；仅需在清理远端旧分支前将 `分享评审版-学生端-家长端/` 离线 HTML 原型导出至本地网盘/归档目录留存备查。

---

## 3. `ynugyz/feat-checkin-pg-repo` -> `main` 安全对齐与 PR 合并分步预案

> **红线重申**：以下步骤仅供主人在独立盲审 `PASS` 后按序执行；**当前 Slice B 阶段严禁执行 `checkout main`、`merge`、`push` 或分支删除**。

### 阶段一：推送 Slice A + Slice B 到远端特性分支（过推前三检后执行）

1. 确认盲审 `PASS`、`git status -s` 为空、`git ls-files` 无 `.env*`/`dist/`/`artifacts/`、`PORT_3000 = 0`、提交作者为 `gyz <306051001+ynugyz@users.noreply.github.com>`。
2. 仅推送 `ynugyz/feat-checkin-pg-repo`：
   ```powershell
   git -c http.proxy= -c https.proxy= push origin ynugyz/feat-checkin-pg-repo
   ```

### 阶段二：安全对齐 `origin/main`（`d7bf0f0`）并构建无冲突 PR 源分支（零 `--force` 改写 `main`！）

由于远端 `origin/main` (`d7bf0f0`) 根为 `701af9a` 且比 `cc11e59` 多出 `77b939c..d7bf0f0` 3 个协作者工程提交，而 `ynugyz/feat-checkin-pg-repo` 根为 `b3235dd`，**严禁强推覆盖 `origin/main`**。标准零破坏对齐流程如下：

1. **刷新远端引用（只读更新 `remotes/origin/*`）**：
   ```powershell
   git -c http.proxy= -c https.proxy= fetch origin
   ```
2. **基于远端真实 `origin/main`（`d7bf0f0`）切出干净 PR 整合分支 `ynugyz/release-pg16-cloudrun`**，将 `cc11e59..ynugyz/feat-checkin-pg-repo` 的全部增量提交（`bef6fc0..HEAD`，全部已是 `ynugyz` noreply 作者！）线性重放上去：
   ```powershell
   git checkout -b ynugyz/release-pg16-cloudrun origin/main
   git cherry-pick cc11e59..ynugyz/feat-checkin-pg-repo
   ```
3. **预设冲突点精准消解指南**（仅 3 个根级工程文件与 `77b939c..d7bf0f0` 有交集）：
   - `package.json`：**双边保留合并**——同时保留 `origin/main` 新增的 `setup` / `demo` / `check` / `pack` 脚本，以及本分支新增的 `build:weapp` / `test:miniapp` / `smoke:portals` / `verify:docker` / `copyright:extract` 脚本。
   - `.gitignore`：**双边并集保留**——保留 `origin/main` 对 `*.tsbuildinfo` 的忽略，同时保留本分支新增的 `project.private.config.json` 与 `artifacts/` 忽略项；并执行 `git rm --cached backend/tsconfig.tsbuildinfo`（若被带入）。
   - `.claude/launch.json` / `tools/*` / `docs/成员上手指南.md` / `启动演示.*`：完全保留 `origin/main` (`d7bf0f0`) 版本。
4. **对齐主工作区本地 `main`（在主工作区 `D:\Research Data\...\Yunlingqingxin` 干净后执行）**：
   - 先备份原本地重写引用（已有 `backup/main-before-ynugyz`），待 PR 合入远端 `origin/main` 后，在主工作区使用 `git fetch origin && git reset --hard origin/main`（仅对齐本地 `main` 指针至远端真实 `origin/main`，绝不向远端 `--force` 推送！）。

### 阶段三：PR 合并前强制门禁清单（CI / 真库验收 Checklist）

在 GitHub 发起 `ynugyz/release-pg16-cloudrun -> main` Pull Request 后，合并前逐项打钩：

- [ ] **契约与三端构建零错**：`npm.cmd run build`（contracts + backend + web）与 `npm.cmd run build:weapp`（miniapp）均 `0 error`。
- [ ] **数据库幂等与云兼容自检**：`npm.cmd run db:cloud-init -w @yunling/backend`、`migrate` 连续执行 2 次零报错、`npm.cmd run security:test -w @yunling/backend` 全绿。
- [ ] **全量单测与三端真库验收**：小程序 `test:miniapp` 全绿、后端 13 套串行单测 + `test:redteam` 零失败、真库 `npm.cmd run accept` **68/68 全绿**（且 `app_runtime.events = 0`）、`npm.cmd run smoke:portals` 三端真接口全绿。
- [ ] **上云与软著产物门禁**：`npm.cmd run verify:docker` `PASS`、`npm.cmd run copyright:extract` `PASS`（`30+30` 页、`sensitiveLeakHits = 0`）。
- [ ] **隐私、编码与作者合规**：`git log origin/main..HEAD --format="%an <%ae>"` 100% 为 `noreply` 邮箱（零私人邮箱）；`git ls-files` 零 `.env*` / `project.private.config.json` / `artifacts/` / `*.tsbuildinfo`；全部变更文本文件 UTF-8 无 BOM（`BOM = 0`）。
- [ ] **推荐合并方式**：在 GitHub PR 页面采用 **Create a merge commit**（保留清晰阶段演进记录）或 **Squash and merge**（确保合并提交邮箱设为 GitHub `users.noreply.github.com`）。

### 阶段四：PR 合入 `main` 后的历史分支归档与清理步骤

1. 先将 `backend/dev` (`8f76fec`) 中的 `分享评审版-学生端-家长端/` 归档到本地非仓库目录。
2. 保留本地只读归档标签（不推敏感分支）：`git tag archive/backend-dev-20261113 8f76fec`。
3. 经主人确认后，再清理已废弃的远端历史分支 `origin/backend/dev`、`origin/backend/rework` 与已合并临时分支，使远端仓库仅保留干净唯一的 `main` 主干。
