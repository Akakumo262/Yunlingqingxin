#!/usr/bin/env node
'use strict';

/**
 * 云岭青心心理健康服务系统 V1.0 · 软著《用户操作说明书》出版级终版 PDF 生成脚本
 *
 * 2025–2026 中国版权保护中心零补正排版规范：
 *   1. 输出文件：deliverables/copyright-v1.0/02-用户操作说明书-云岭青心心理健康服务系统-V1.0.pdf；
 *   2. 严格 A4 单面显式分页（共 26 页，处于 22–35 页黄金区间），体积 2–7 MB（严格 < 10 MB）；
 *   3. 封面（第 1 页）大气规范，正文（第 2–26 页）页眉左侧严格一致标注「云岭青心心理健康服务系统 V1.0」，
 *      右上角标注连续页码「2」~「26」（与 01-源代码 PDF 页眉坐标与字体风格 100% 一致）；
 *   4. 全部纯文字正文页（第 3、4、25、26 页）有效物理行数严格 >= 33 行（高于 30 行红线）；
 *   5. 全部图文页（第 5–24 页）嵌入 26 张真实 PG16 运行界面高清截图（移动端 6 页双图并排共 12 张 +
 *      Web 工作台 14 页全宽呈现共 14 张，均带细边框与规范「图 X-Y」图注，无手机壳、无胶囊、无地址栏）；
 *   6. 与 01-源代码 60 页及 03 填报指南 9 大核心业务模块 100% 三维交叉对齐，全文日期 <= 2026-11-26，
 *      学生端与家长端章节（第 2–7 章）零临床诊断禁用词，全书零「微信/小程序软件/测试/demo/localhost」。
 */

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const ROOT = path.resolve(__dirname, '..');
const SHOT_DIR = path.join(ROOT, 'artifacts', 'copyright-v1.0-screenshots');
const QA_DIR = path.join(ROOT, 'artifacts', 'copyright-v1.0-qa');
const OPT_SHOT_DIR = path.join(QA_DIR, 'optimized-shots');
const HTML_PATH = path.join(QA_DIR, 'operation-manual-v1.0.html');
const DELIVERABLE_DIR = path.join(ROOT, 'deliverables', 'copyright-v1.0');
const OUTPUT_PDF = path.join(DELIVERABLE_DIR, '02-用户操作说明书-云岭青心心理健康服务系统-V1.0.pdf');
const LEGACY_PDF = path.join(DELIVERABLE_DIR, '02-用户操作说明书-云岭青心心理健康服务小程序软件-V1.0.pdf');

const SOFTWARE_NAME = '云岭青心心理健康服务系统';
const SOFTWARE_VERSION = 'V1.0';
const SOFTWARE_HEADER = `${SOFTWARE_NAME} ${SOFTWARE_VERSION}`;

const BROWSER_CANDIDATES = [
  process.env.CHROME_BIN,
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
].filter(Boolean);

function resolveBrowser() {
  for (const p of BROWSER_CANDIDATES) {
    if (fs.existsSync(p)) return p;
  }
  throw new Error('未找到本机 Chrome 或 Edge 可执行文件');
}

function esc(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function optimizeScreenshotsWithPillow() {
  fs.mkdirSync(OPT_SHOT_DIR, { recursive: true });
  const pyCode = `
import json, sys
from pathlib import Path
from PIL import Image

src_dir = Path(sys.argv[1])
dst_dir = Path(sys.argv[2])
dst_dir.mkdir(parents=True, exist_ok=True)

pngs = sorted(src_dir.glob("*.png"))
if len(pngs) < 22:
    raise RuntimeError(f"期望至少 22 张原始 PNG 截图，实际仅发现 {len(pngs)} 张：{src_dir}")

mapping = {}
for p in pngs:
    with Image.open(p) as im:
        rgb = im.convert("RGB")
        w, h = rgb.size
        if w > h:
            # 桌面端 2880x1800 -> 1800x1125（4:4:4 采样，兼顾超清文字与 PDF 体积 < 6MB）
            target_w = 1800
            target_h = round(h * (target_w / w))
        else:
            # 移动端 780x1688 -> 保持原始 2x 超清分辨率
            target_w, target_h = w, h
        if (target_w, target_h) != (w, h):
            rgb = rgb.resize((target_w, target_h), Image.Resampling.LANCZOS)
        out_file = dst_dir / (p.stem + ".jpg")
        rgb.save(out_file, format="JPEG", quality=92, subsampling=0, optimize=True)
        mapping[p.name] = str(out_file)

print(json.dumps(mapping))
`;
  const out = execFileSync('python', ['-c', pyCode, SHOT_DIR, OPT_SHOT_DIR], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  return JSON.parse(out.trim());
}

function shotUrl(optMap, filename) {
  const full = optMap[filename];
  assert.ok(full && fs.existsSync(full), `缺失优化后的截图文件：${filename}`);
  return pathToFileURL(full).href;
}

function wrapSheet(pageNo, totalPages, innerHtml) {
  const isLast = pageNo === totalPages;
  return `
<section class="sheet${isLast ? ' last-sheet' : ''}">
  <header class="hdr">
    <span class="hdr-title">${esc(SOFTWARE_HEADER)}</span>
    <span class="hdr-pno">${pageNo}</span>
  </header>
  <main class="sheet-body">
${innerHtml}
  </main>
</section>`;
}

function renderMobileDualPage({
  pageNo,
  totalPages,
  chapterBadge,
  chapterTitle,
  sec1Title,
  sec1Intro,
  sec1Steps,
  sec2Title,
  sec2Intro,
  sec2Steps,
  noteText,
  leftImgUrl,
  leftFigNo,
  leftCaption,
  rightImgUrl,
  rightFigNo,
  rightCaption,
}) {
  const s1List = sec1Steps.map((s, i) => `<li><b>步骤 ${i + 1}：</b>${esc(s)}</li>`).join('');
  const s2List = sec2Steps.map((s, i) => `<li><b>步骤 ${i + 1}：</b>${esc(s)}</li>`).join('');
  return wrapSheet(
    pageNo,
    totalPages,
    `
    ${chapterTitle ? `<div class="ch-banner"><span class="ch-tag">${esc(chapterBadge)}</span><h1>${esc(chapterTitle)}</h1></div>` : ''}
    <div class="dual-text-grid">
      <div class="text-col">
        <h2>${esc(sec1Title)}</h2>
        <p class="lead-p">${esc(sec1Intro)}</p>
        <ol class="step-list">${s1List}</ol>
      </div>
      <div class="text-col">
        <h2>${esc(sec2Title)}</h2>
        <p class="lead-p">${esc(sec2Intro)}</p>
        <ol class="step-list">${s2List}</ol>
      </div>
    </div>
    <div class="rule-tip"><b>界面与隐私保护要点：</b>${esc(noteText)}</div>
    <div class="fig-dual">
      <figure class="fig-mobile-card">
        <div class="img-frame-mobile"><img src="${leftImgUrl}" alt="${esc(leftCaption)}" /></div>
        <figcaption>${esc(leftFigNo)}　${esc(leftCaption)}</figcaption>
      </figure>
      <figure class="fig-mobile-card">
        <div class="img-frame-mobile"><img src="${rightImgUrl}" alt="${esc(rightCaption)}" /></div>
        <figcaption>${esc(rightFigNo)}　${esc(rightCaption)}</figcaption>
      </figure>
    </div>`,
  );
}

function renderWebSinglePage({
  pageNo,
  totalPages,
  chapterBadge,
  chapterTitle,
  secTitle,
  metaRole,
  metaPurpose,
  metaModule,
  intro,
  steps,
  highlights,
  imgUrl,
  figNo,
  caption,
}) {
  const stepItems = steps.map((s, i) => `<li><b>步骤 ${i + 1}：</b>${esc(s)}</li>`).join('');
  const hiItems = highlights.map((h) => `<li>${esc(h)}</li>`).join('');
  return wrapSheet(
    pageNo,
    totalPages,
    `
    ${chapterTitle ? `<div class="ch-banner"><span class="ch-tag">${esc(chapterBadge)}</span><h1>${esc(chapterTitle)}</h1></div>` : ''}
    <div class="sec-head-row">
      <h2>${esc(secTitle)}</h2>
      <div class="meta-badges">
        <span class="m-badge">适用角色：${esc(metaRole)}</span>
        <span class="m-badge">数据目的码：${esc(metaPurpose)}</span>
        <span class="m-badge">对应源码：${esc(metaModule)}</span>
      </div>
    </div>
    <p class="body-p">${esc(intro)}</p>
    <div class="web-guide-cols">
      <div class="guide-box">
        <h3>标准操作流程</h3>
        <ol class="step-list">${stepItems}</ol>
      </div>
      <div class="guide-box guide-box--tint">
        <h3>核心交互与数据校验机制</h3>
        <ul class="bullet-list">${hiItems}</ul>
      </div>
    </div>
    <figure class="fig-web-card">
      <div class="img-frame-web"><img src="${imgUrl}" alt="${esc(caption)}" /></div>
      <figcaption>${esc(figNo)}　${esc(caption)}</figcaption>
    </figure>`,
  );
}

function buildManualHtml(optMap) {
  const TOTAL_PAGES = 26;
  const pages = [];

  // ==================== 第 1 页：封面页 ====================
  pages.push(`
<section class="sheet cover-sheet">
  <div class="cover-top">
    <div class="cover-kicker">计算机软件著作权登记鉴别材料 · 操作说明书</div>
    <div class="cover-divider"></div>
    <h1 class="cover-title">${esc(SOFTWARE_HEADER)}</h1>
    <h2 class="cover-subtitle">用户操作说明书</h2>
    <p class="cover-desc">面向中小学师生、家长及教育管理部门的校园心理健康成长支持与家校社协同服务系统</p>
  </div>

  <div class="cover-card">
    <table class="cover-meta-table">
      <tbody>
        <tr><th>软件全称</th><td>云岭青心心理健康服务系统</td></tr>
        <tr><th>软件版本号</th><td>V1.0</td></tr>
        <tr><th>软件分类</th><td>应用软件 — 行业应用软件 — 教育软件（30200-8400）</td></tr>
        <tr><th>系统端侧架构</th><td>移动端（学生端 / 家长端）+ Web 工作台（教师 / 心理教师 / 治理端）+ 后端服务</td></tr>
        <tr><th>运行支撑环境</th><td>Node.js 22 运行时、PostgreSQL 16 关系型数据库、跨平台现代 HTML5 浏览器</td></tr>
        <tr><th>文档版本与状态</th><td>V1.0 正式定稿版（全模块真库实测）</td></tr>
        <tr><th>编制完成日期</th><td>2026年11月（开发完成日期：2026-11-26）</td></tr>
      </tbody>
    </table>
  </div>

  <div class="cover-art">
    <svg viewBox="0 0 800 220" preserveAspectRatio="none">
      <circle cx="640" cy="54" r="28" fill="#FFC83D" opacity="0.92" />
      <path d="M0 220V128L110 78L195 112L320 42L435 104L525 70L655 126L735 90L800 118V220Z" fill="#1E3A7B" />
      <path d="M0 220V162L140 108L260 148L390 92L535 152L665 112L800 158V220Z" fill="#1F5FD1" opacity="0.85" />
      <path d="M0 220V188L180 152L350 180L530 140L800 186V220Z" fill="#14264D" />
    </svg>
    <div class="cover-footer-note">云岭青心心理健康服务系统 V1.0 · 操作说明书（共 ${TOTAL_PAGES} 页）</div>
  </div>
</section>`);

  // ==================== 第 2 页：目录页 ====================
  const tocEntries = [
    ['第一章　系统概述、运行环境与角色权限体系', '3', true],
    ['1.1 系统研发背景与总体功能定位 / 1.2 一体化技术架构与数据安全底座', '3', false],
    ['1.3 运行软硬件环境配置要求 / 1.4 十一类业务角色与数据目的码矩阵 / 1.5 启动与登录规程', '4', false],
    ['第二章　登录认证、学籍激活与分项隐私授权模块', '5', true],
    ['2.1 移动端学籍核验激活与首次分项授权 / 2.2 隐私透明访问日志与授权随时撤回', '5', false],
    ['2.3 Web 教师与治理工作台统一认证及外部协作机构入驻申请', '6', false],
    ['第三章　学生首页、心情天气记录与五育成长护照模块', '7', true],
    ['3.1 学生端「今天」首页与心情天气自愿记录 / 3.2 五育成长护照、印章统计与足迹录入', '7', false],
    ['第四章　心理成长与生涯自评及 AI 成长陪伴模块', '8', true],
    ['4.1 心理成长自评问卷与温和调适建议 / 4.2 带安全护栏与内容出处的 AI 成长陪伴问答', '8', false],
    ['第五章　知识科普专栏、匿名成长圈与内容审核模块', '9', true],
    ['5.1 「发现」多频道科普专栏与生涯探索卡 / 5.2 匿名昵称成长圈友善互动与社区公约', '9', false],
    ['5.3 平台科普内容机审初筛与三审三校会签工作台', '10', false],
    ['5.4 匿名成长圈新用户首帖复核与社区举报处置工作台', '11', false],
    ['第六章　五育实践活动、主动求助与心理预约模块', '12', true],
    ['6.1 五育实践活动报名、现场签到与收获反思 / 6.2 「我想找人说」主动求助与面谈时段预约', '12', false],
    ['6.3 学校心理辅导室面谈预约确认管理与结构化面谈指引', '13', false],
    ['第七章　家长端周度温和摘要与家校协同沟通模块', '14', true],
    ['7.1 家长端每周陪伴摘要、亲子微行动与家长课堂 / 7.2 家长端一对一家校沟通单查阅与回复', '14', false],
    ['7.3 班主任端家校沟通单撰写发送、话术模板与家长回复追踪', '15', false],
    ['第八章　教师心理工作台、班级看板与个案转介模块', '16', true],
    ['8.1 班主任与心理教师今日待办协同工作台及分级关注提醒响应', '16', false],
    ['8.2 班级整体关怀看板、全班阅读推送与学生个体观察记录抽屉', '17', false],
    ['8.3 心理教师加密个案管理台账、支持计划制定与干预时间线跟进', '18', false],
    ['8.4 校外专业协同机构加密转介单跟踪与评估支持反馈回传', '19', false],
    ['8.5 校外专业协同服务机构资质核验与公开目录准入管理', '20', false],
    ['第九章　区域 K-匿名统计、提醒规则与安全合规治理模块', '21', true],
    ['9.1 教体局区域匿名聚合统计看板与小样本学校 K-匿名保护', '21', false],
    ['9.2 教体局学校维度工作时效督办 / 9.3 校园关注提醒规则与安全底线锁定', '22–23', false],
    ['9.4 独立安全审计员 SHA-256 防篡改哈希链完整性校验与目的码审计日志', '24', false],
    ['9.5 双人审批水印导出、限时破窗复核与 118 接口权限矩阵操作规程', '25', false],
    ['9.6 数据库行级安全巡检、常见操作故障排查与数据合规边界汇总', '26', false],
  ];

  const tocRowsHtml = tocEntries
    .map(
      ([label, pno, isCh]) => `
      <div class="toc-row${isCh ? ' toc-row--ch' : ''}">
        <span class="toc-label">${esc(label)}</span>
        <span class="toc-dots"></span>
        <span class="toc-pno">${esc(pno)}</span>
      </div>`,
    )
    .join('');

  pages.push(
    wrapSheet(
      2,
      TOTAL_PAGES,
      `
      <div class="toc-head">
        <h1>目　录</h1>
        <p>本说明书严格对应《云岭青心心理健康服务系统 V1.0》源程序九大核心业务模块与 118 个后端服务接口，全部界面配图均采集自 PostgreSQL 16 真实数据库运行环境。</p>
      </div>
      <div class="toc-list">${tocRowsHtml}</div>
      <div class="toc-summary-box">
        <b>全书模块与真实运行界面配图核对说明：</b>正文共设九章，完整涵盖学生移动端（图 2-1、图 2-2、图 3-1、图 3-2、图 4-1、图 4-2、图 5-1、图 5-2、图 6-1、图 6-2 共 10 幅）、家长移动端（图 7-1、图 7-2 共 2 幅）以及教师、心理教师、平台运营、教体局与独立审计员 Web 工作台（图 2-3、图 5-3、图 5-4、图 6-3、图 7-3、图 8-1 至 图 8-5、图 9-1 至 图 9-4 共 14 幅），全书共计嵌入 26 幅高清实机运行截图。文中所涉学校、师生姓名与业务记录均为虚构合成示例数据，不涉及任何真实个人隐私。
      </div>`,
    ),
  );

  // ==================== 第 3 页：纯文字页 1（>= 34 行） ====================
  pages.push(
    wrapSheet(
      3,
      TOTAL_PAGES,
      `
      <div class="ch-banner"><span class="ch-tag">第一章</span><h1>系统概述、运行环境与角色权限体系</h1></div>
      <h2>1.1 系统研发背景与总体功能定位</h2>
      <p class="body-p">《云岭青心心理健康服务系统 V1.0》是一套面向中小学学生、监护人（家长）、班主任、学校心理教师、校领导、学校信息员、教育行政主管部门、共青团及社区协同人员、校外专业服务机构、平台内容运营及独立安全审计员研发的校园心理健康成长支持与家校社协同管理软件系统。系统围绕日常心理健康成长记录、五育实践积累、心理成长与生涯探索自评、带危机安全护栏的智能成长陪伴、家校一对一温和沟通以及多角色分级协同支持等核心场景构建全流程数字化闭环。</p>
      <p class="body-p">在产品交互设计上，系统严格贯彻尊重青少年自主意愿与最小必要知情原则：移动端所有日常记录、自评问卷与活动反思环节均支持随时跳过或中途退出，不设置打卡排行榜、不统计连续打卡天数、不制造倒计时催促压力；所有非必需数据处理均遵循“事先清晰告知、分项自主开启、随时一键撤回、访问留痕可查”的透明治理规范。</p>

      <h2>1.2 一体化技术架构与数据安全底座</h2>
      <p class="body-p">本系统采用跨平台移动端视图、桌面端 Web 管理工作台与后端微服务模块化单体相结合的一体化分层架构，全栈核心代码统一使用 TypeScript 强类型语言编写（源程序有效核心逻辑共计 111 个文件、29,476 行）：</p>
      <ul class="bullet-list dense-list">
        <li><b>契约驱动单向对齐层（contracts）：</b>集中定义全平台 118 个 RESTful 业务接口的路径参数、Zod 输入输出结构校验模型、11 类业务角色枚举及 5 类数据使用目的码（PUR-01 至 PUR-05），从源头消除前后端接口语义偏差。</li>
        <li><b>移动端学生与家长交互层（frontend/miniapp）：</b>基于 React 18 与跨平台现代 HTML5 组件体系构建 18 个移动页面，内置自绘五栏目无闪烁导航外壳、离线弱网草稿暂存补交、程序化确定性矢量封面生成及护眼大字号无障碍切换能力。</li>
        <li><b>桌面端教师与治理工作台（frontend/web）：</b>基于 React 18、React Router、TanStack Query 与 Ant Design 构建 26 个管理端业务视图与全局通知反馈抽屉，支持单飞令牌无感续期（RefreshTokenFamily）与乐观锁并发冲突保护。</li>
        <li><b>高安全级后端与多租户存储层（backend + PostgreSQL 16）：</b>基于 NestJS 11 与 Fastify 构建高性能 API 网关，底层采用 PostgreSQL 16 关系型数据库；对全部业务表强制启用行级安全策略（ENABLE + FORCE ROW LEVEL SECURITY），通过非表属主受限应用账号与事务级租户上下文（SET LOCAL app.tenant_id）实现学校与区域间强隔离。</li>
        <li><b>字段级信封加密与哈希链审计：</b>对谈话观察、个案干预、问卷答案、家校沟通及转介反馈等敏感字段采用 HKDF 域密钥派生与 AES-256-GCM 认证加密（绑定租户、表名、主键、主体与字段五元组 AAD）；所有敏感读写与越权拦截均通过全局事务咨询锁串行写入追加只读审计表，前后事件通过 SHA-256 哈希链紧密咬合，杜绝事后篡改或删除。</li>
      </ul>

      <h2>1.3 系统运行硬件与支撑软件环境要求</h2>
      <table class="spec-table">
        <thead>
          <tr><th style="width:22%">环境维度</th><th style="width:39%">服务器端推荐配置</th><th style="width:39%">客户端访问终端配置</th></tr>
        </thead>
        <tbody>
          <tr><td><b>硬件配置要求</b></td><td>2 核 CPU、4GB 内存、50GB SSD 固态硬盘及以上服务器或本地主机</td><td>4GB 内存及以上的个人电脑（桌面端）或智能移动终端（学生端 / 家长端）</td></tr>
          <tr><td><b>操作系统平台</b></td><td>Linux（Ubuntu 22.04+）或 Windows 10 / 11（64 位）</td><td>Windows 10 / 11、macOS 13+、Android 10+、iOS 15+</td></tr>
          <tr><td><b>运行支撑软件</b></td><td>Node.js v22 运行时环境、PostgreSQL 16 关系型数据库服务</td><td>支持 HTML5 标准的现代跨平台浏览器运行环境（零插件免安装）</td></tr>
          <tr><td><b>网络与安全协议</b></td><td>HTTP/1.1 或 HTTPS（TLS 1.2+），支持局域网离线闭环与专网部署</td><td>标准 TCP/IP 网络连接，会话凭证仅驻留内存、关闭页面即自动销毁</td></tr>
        </tbody>
      </table>`,
    ),
  );

  // ==================== 第 4 页：纯文字页 2（>= 35 行） ====================
  pages.push(
    wrapSheet(
      4,
      TOTAL_PAGES,
      `
      <h2>1.4 十一类业务角色权限边界与数据目的码对照</h2>
      <p class="body-p">系统在网关鉴权守卫层同时核验操作人的角色身份（RBAC）与当前请求携带的数据使用目的码（X-Purpose-Code），任何角色均仅能访问职责最小必要范围内的数据视图。全平台角色与目的码映射关系如下表所示：</p>
      <table class="spec-table compact-table">
        <thead>
          <tr><th style="width:16%">角色名称</th><th style="width:14%">访问端侧</th><th style="width:18%">绑定目的码</th><th style="width:52%">核心业务权限与严格数据隔离边界</th></tr>
        </thead>
        <tbody>
          <tr><td><b>学生</b></td><td>移动端</td><td>PUR-01 / 02</td><td>心情天气记录、五育护照、自评问卷、科普与生涯浏览、匿名成长圈、智能成长助手、主动求助与面谈预约、查看透明访问日志及管理分项授权。</td></tr>
          <tr><td><b>家长（监护人）</b></td><td>移动端</td><td>PUR-01</td><td>查看经授权的周度整体陪伴建议、亲子微行动、家长课堂微课及一对一家校沟通单；严格屏蔽学生问卷得分、逐题答案、逐日记录与校内面谈原文。</td></tr>
          <tr><td><b>班主任</b></td><td>Web 工作台</td><td>PUR-01 / 02</td><td>响应本班学生关注提醒、查看班级整体心情分布、录入加密课堂观察、向全班推送阅读内容、收发一对一家校沟通单、审核本班成长圈发言。</td></tr>
          <tr><td><b>学校心理教师</b></td><td>Web 工作台</td><td>PUR-01 / 02</td><td>确认心理辅导室面谈预约、建立并跟进校内加密支持个案、记录专业面谈干预时间线、发起校外专业机构最小信息转介、查阅已授权问卷概览。</td></tr>
          <tr><td><b>校领导</b></td><td>Web 工作台</td><td>PUR-02 / 03</td><td>审阅本校匿名聚合工作统计、管理提醒规则、审批数据导出申请；平时仅见个案编号与状态，确遇紧急安全情形可发起带审计留痕的限时破窗调阅。</td></tr>
          <tr><td><b>学校信息员</b></td><td>Web 工作台</td><td>PUR-01</td><td>维护学校年级与班级组织架构树，执行学生名册格式预检与脱敏导入（学籍号与监护人联系号码仅保存 HMAC 摘要与后四位，零明文落库）。</td></tr>
          <tr><td><b>教体局管理员</b></td><td>Web 工作台</td><td>PUR-03</td><td>查阅多校匿名聚合统计看板（样本不足 10 人的学校自动启用 K-匿名抑制防差分反推）、汇编月度协同工作报告、开展学校级超时与零记录工作督办。</td></tr>
          <tr><td><b>共青团协同人员</b></td><td>Web 工作台</td><td>PUR-01</td><td>发布校外社区与志愿五育实践活动、核验学生参与反思并加盖师长见证印章、会同平台运营审核校外专业协同机构入驻资质。</td></tr>
          <tr><td><b>专业协同机构</b></td><td>Web 工作台</td><td>PUR-02</td><td>在转介收件箱接收学校发出的 7 天限时加密转介包（学生身份已脱敏，不含校内面谈原文），确认接诊后在线回传学校配合建议。</td></tr>
          <tr><td><b>平台运营</b></td><td>Web 工作台</td><td>PUR-01</td><td>执行科普与生涯内容“机审初筛—团队二审—三方会签”三审流程、维护内容资产库与多租户开通台账、监控数据库连接与迁移运行健康度。</td></tr>
          <tr><td><b>独立安全审计员</b></td><td>Web 工作台</td><td>PUR-05</td><td>只读检索全平台防篡改 SHA-256 哈希链审计日志、逐条校验链条完整性、对校领导或心理教师发起的紧急破窗访问执行事后独立合规复核。</td></tr>
        </tbody>
      </table>

      <h2>1.5 系统服务启动自检与多端登录访问规程</h2>
      <ol class="step-list dense-steps">
        <li><b>数据库迁移与种子自检：</b>管理员在服务器启动前确认 PostgreSQL 16 服务处于在线状态，执行幂等结构迁移脚本校验全部 18 项数据库迁移与 92 张业务表行级安全策略（FORCE RLS）均已就绪。</li>
        <li><b>后端网关探活校验：</b>启动后端 API 服务进程后，访问健康检查端点 <code>/api/v1/health</code>，确认返回状态码 <code>200</code> 且响应体包含 <code>"status": "ok", "data": "postgres"</code>，表明持久层已直连真实关系型数据库。</li>
        <li><b>移动端与管理端角色进入：</b>学生与家长通过移动终端浏览器打开移动端入口完成学籍核验或监护人绑定后进入对应视图；教职工、协同机构、教体局与审计人员通过桌面浏览器打开 Web 工作台输入账号与口令登录，系统依据角色自动装载专属左侧导航栏与工作台首页。</li>
      </ol>`,
    ),
  );

  // ==================== 第 5 页：第 2 章 移动端双图（M01 + M10） ====================
  pages.push(
    renderMobileDualPage({
      pageNo: 5,
      totalPages: TOTAL_PAGES,
      chapterBadge: '第二章',
      chapterTitle: '登录认证、学籍激活与分项隐私授权模块',
      sec1Title: '2.1 学生端学籍核验激活与首次分项授权',
      sec1Intro: '首次进入移动端的学生通过学校编码与学籍号后四位完成班级身份核验，并在全部可选敏感项默认关闭的前提下逐项自主决定开启范围。',
      sec1Steps: [
        '打开移动端欢迎页，首次使用的同学选择新同学激活入口，已激活同学直接选择学生入口。',
        '在班级确认卡片中准确输入所在学校编码（如 YL2026）与本人学籍号后四位数字，点击「下一步」核验 HMAC 学籍摘要。',
        '进入「用之前，先说清楚」知情同意页，基础服务为必需项，成长问卷、AI 成长助手、成长圈、机构转介、向家长开放状态趋势等五项均支持自主拨动开关，确认后点击底部按钮进入首页。',
      ],
      sec2Title: '2.2 隐私透明访问日志与授权随时撤回',
      sec2Intro: '系统在「我的—隐私与授权」中向学生与监护人提供完全透明的数据被访问记录看板，并支持在日常使用中随时一键撤回任意非必需授权。',
      sec2Steps: [
        '在学生端底部导航切换至「我的」栏目，向下滑动点击「隐私与授权」入口打开透明治理中心。',
        '在上方「谁看过我的记录」卡片查阅近期访问明细，系统仅展示访问者角色称谓（如班主任、心理教师）、查看的数据维度与精确时间，不暴露无关信息。',
        '在下方「我同意了什么」卡片拨动任意可选项开关即可即时开启或关闭授权；关闭后对应功能立即停止采集。',
      ],
      noteText: '移动端会话令牌仅驻留运行内存，不写入本地持久化缓存；老师仅可见心情天气图标，无法查看学生私人心情随笔文字。',
      leftImgUrl: shotUrl(optMap, 'm01-student-login-consent.png'),
      leftFigNo: '图 2-1',
      leftCaption: '学生端首次学籍核验激活与分项知情授权界面',
      rightImgUrl: shotUrl(optMap, 'm10-student-privacy-center.png'),
      rightFigNo: '图 2-2',
      rightCaption: '学生端隐私透明访问日志与实时授权管理界面',
    }),
  );

  // ==================== 第 6 页：第 2 章 Web 单图（W01） ====================
  pages.push(
    renderWebSinglePage({
      pageNo: 6,
      totalPages: TOTAL_PAGES,
      chapterBadge: '',
      chapterTitle: '',
      secTitle: '2.3 Web 教师与治理工作台统一登录及协作机构入驻申请',
      metaRole: '全体教职工 / 机构 / 审计',
      metaPurpose: '身份认证与准入核验',
      metaModule: 'Login.tsx / auth.ts',
      intro: '桌面端 Web 登录网关为班主任、心理教师、校领导、学校信息员、教体局管理员、共青团协同人员、已入驻专业机构、平台运营及独立安全审计员提供统一的账号口令认证入口，同时向尚未入驻的社会专业心理服务机构、社工组织和公益基金会提供在线资质入驻申报通道。',
      steps: [
        '教职工或管理人员在桌面浏览器打开 Web 工作台登录页，在右侧表单依次输入分配的教职工账号与登录密码。',
        '点击「登录」按钮，后端通过 Scrypt 慢哈希算法校验口令并签发短效访问令牌（Access Token）与旋转刷新令牌族（RefreshTokenFamily）。',
        '登录成功后系统自动拉取当前账号角色权限集合，动态生成匹配的左侧主导航菜单并跳转至该角色的首选工作页面。',
        '外部专业机构如需加入家校社协同网络，点击表单下方「申请入驻」链接打开申报弹窗，填写机构名称、类别、所在区县、执业或登记证号、服务项目及联系人信息后提交平台与团委联合核验。',
      ],
      highlights: [
        '刷新令牌重放熔断保护：同一令牌族若检测到已失效旧令牌被重复提交，事务内立即整族吊销并记录安全审计事件，防范凭证窃取。',
        '机构申报敏感字段加密落库：机构提交的执业证号采用 AES-256-GCM 信封加密存储，联系电话采用 HMAC-SHA256 摘要索引，未审核通过前绝不对学校或家长公开。',
        '跨角色零冗余导航裁剪：依据前端菜单契约自动过滤无权访问模块，确保不同岗位人员界面专注清晰。',
      ],
      imgUrl: shotUrl(optMap, 'w01-web-login.png'),
      figNo: '图 2-3',
      caption: 'Web 教师与治理工作台统一口令认证及协作机构在线入驻入口界面',
    }),
  );

  // ==================== 第 7 页：第 3 章 移动端双图（M02 + M03） ====================
  pages.push(
    renderMobileDualPage({
      pageNo: 7,
      totalPages: TOTAL_PAGES,
      chapterBadge: '第三章',
      chapterTitle: '学生首页、心情天气记录与五育成长护照模块',
      sec1Title: '3.1 学生端「今天」首页与心情天气记录',
      sec1Intro: '学生登录后默认进入「今天」栏目，通过五种自然天气隐喻（光芒万丈、晴朗、多云、小雨、雷阵雨）轻松表达当日心情，并浏览老师推荐与每日小行动。',
      sec1Steps: [
        '在顶部心情天气卡片点选最贴近当下感受的天气图标，页面天空插画随之平滑切换为对应色彩氛围；若当天不想记录可点击「今天先不记」直接跳过。',
        '选定天气后可按意愿在下方输入框补充一句仅自己可见的心情随笔，点击「存下」完成加密保存；遇到网络波动时自动暂存本机草稿并于联网后静默补交。',
        '向下浏览最近七天天气轨迹、点击「我做完了」完成每日几分钟微行动并自动获得一枚五育成长护照印章，或阅读班主任推送的推荐文章。',
      ],
      sec2Title: '3.2 五育成长护照、印章统计与足迹录入',
      sec2Intro: '「我的」栏目上方呈现属于学生个人的五育成长护照，以德、智、体、美、劳五枚主题印章累计展示日常成长点滴，只记次数与故事、不打分不排名。',
      sec2Steps: [
        '点击底部导航「我的」查看个人成长护照总览卡片，核阅德育、智育、体育、美育、劳育各类印章累计枚数。',
        '在「我擅长的」区域点击「改一改」自主添加或调整个人优势标签（如愿意帮同学、动手能力强、坚持跑步）。',
        '在「这学期的足迹」点击「记一件事」，选择五育分类、填写事件标题与所思所想，点击「记进成长护照」即可生成新的加密成长足迹并盖章确认。',
      ],
      noteText: '成长护照同时汇聚自己记录的小事、每日微行动及经老师或社区协调员见证的五育活动记录，下方还展示老师与家长的温暖寄语。',
      leftImgUrl: shotUrl(optMap, 'm02-student-today-checkin.png'),
      leftFigNo: '图 3-1',
      leftCaption: '学生端「今天」首页、心情天气自愿记录与微行动界面',
      rightImgUrl: shotUrl(optMap, 'm03-student-passport.png'),
      rightFigNo: '图 3-2',
      rightCaption: '学生端五育成长护照、五育印章统计与学期足迹界面',
    }),
  );

  // ==================== 第 8 页：第 4 章 移动端双图（M04 + M05） ====================
  pages.push(
    renderMobileDualPage({
      pageNo: 8,
      totalPages: TOTAL_PAGES,
      chapterBadge: '第四章',
      chapterTitle: '心理成长与生涯自评及 AI 成长陪伴模块',
      sec1Title: '4.1 心理成长自评问卷与温和调适建议',
      sec1Intro: '成长问卷模块将严肃发展自评问卷与纯趣味探索小测在视觉与存储机制上严格区分，不设答题倒计时，任意题目均可跳过，结果仅输出温和调适建议。',
      sec1Steps: [
        '在「我的—成长问卷」浏览在用问卷列表，点选目标问卷阅读题目数量、预计用时、结果可见范围与非诊断知情说明，点击「开始」进入一屏一题作答页。',
        '逐题点选符合近期感受的选项（如几乎没有、有几天、一半以上的日子、几乎每天），不想回答的题目点击「跳过这题」或随时点击「不做了，退出」。',
        '全部题目完成后自动生成温和调适报告页，清晰展示「你做得好的地方」与「可以试试」的具体行动建议；趣味类小测明确标注不保存历史记录。',
      ],
      sec2Title: '4.2 AI 成长陪伴问答与危机安全护栏',
      sec2Intro: '底部「助手」栏目提供身份透明、出处可查的智能成长陪伴问答，覆盖学习方法、生涯规划、资助政策、校园活动与情绪调适五大高频场景。',
      sec2Steps: [
        '切换至底部「助手」栏目，顶部醒目提示助手非真人且不作诊断，所有回答均基于平台已过三审的知识库内容生成。',
        '点选上方分类标签（如学习方法、以后干什么、心里不舒服）下的预设问题卡片，或在底部输入框自由输入问题点击发送。',
        '查阅助手生成的温和解答，点击气泡下方「出处：……」标签可直接打开引用的原创科普文章或生涯卡片；如需真人支持可随时点击左侧「转人工」直达求助页。',
      ],
      noteText: '对话记录最长保留 30 天后自动清理，不对老师与家长开放；若安全护栏识别到紧急无助表达，将立即停止机器生成并弹出校内老师与 12355 热线卡片。',
      leftImgUrl: shotUrl(optMap, 'm04-student-assess-report.png'),
      leftFigNo: '图 4-1',
      leftCaption: '学生端心理成长自评问卷温和调适建议反馈界面',
      rightImgUrl: shotUrl(optMap, 'm05-student-ai-companion.png'),
      rightFigNo: '图 4-2',
      rightCaption: '学生端 AI 成长陪伴问答、知识库出处与转人工护栏界面',
    }),
  );

  // ==================== 第 9 页：第 5 章 移动端双图（M06 + M07） ====================
  pages.push(
    renderMobileDualPage({
      pageNo: 9,
      totalPages: TOTAL_PAGES,
      chapterBadge: '第五章',
      chapterTitle: '知识科普专栏、匿名成长圈与内容审核模块',
      sec1Title: '5.1 「发现」多频道科普专栏与生涯探索',
      sec1Intro: '「发现」栏目整合看看（图文/视频/放松音频）、生涯探索卡、五育实践活动与微习惯学习计划四大子板块，顶部提供跨模块聚合搜索入口。',
      sec1Steps: [
        '点击底部导航「发现」，在「看看」板块横向滑动浏览场景化专题合集（如考前睡眠调适、同伴相处），或按心理、学习、生涯、政策、文化、五育、榜样七大频道筛选内容。',
        '点击任意图文、微课视频或睡前放松音频卡片阅读正文与核心要点，可点亮收藏、标记「看完了」或反馈「这篇对我有用」。',
        '切换顶部标签至「生涯」，按职业、行业、专业、过来人及地区筛选查看「典型的一天」「怎么入门」「现在可以准备」三段式生涯探索卡。',
      ],
      sec2Title: '5.2 匿名昵称成长圈友善互动与社区公约',
      sec2Intro: '「成长圈」是有清晰保护边界的校园友善同伴社区，仅在圈内展示系统分配的自然意象随机昵称（如追云的山雀），不设私信功能，隔绝陌生人社交干扰。',
      sec2Steps: [
        '点击底部导航「成长圈」浏览本人所在班级圈、活动圈及全平台匿名主题圈列表，查阅圈子人数、发言条数与三条友善规矩。',
        '点开目标圈子浏览同学与带班老师的友善分享与跟帖回复，点击帖子下方爱心图标可为同学点赞鼓励。',
        '在底部输入框以随机昵称撰写学习心得或生活小确幸并发布（新同学前三条发言实行先审后发保护）；若发现不当言论可点击右上角小旗子提交举报。',
      ],
      noteText: '「发现」列表不采用无限下拉成瘾机制，浏览十条后温和提示「看了一会儿的话，起来走走」；成长圈严格隐藏真实姓名、学校与班级归属。',
      leftImgUrl: shotUrl(optMap, 'm06-student-discover-feed.png'),
      leftFigNo: '图 5-1',
      leftCaption: '学生端「发现」多频道科普专栏与主题合集浏览界面',
      rightImgUrl: shotUrl(optMap, 'm07-student-circles.png'),
      rightFigNo: '图 5-2',
      rightCaption: '学生端匿名昵称成长圈帖子流与友善互动界面',
    }),
  );

  // ==================== 第 10 页：第 5 章 Web 单图（W08） ====================
  pages.push(
    renderWebSinglePage({
      pageNo: 10,
      totalPages: TOTAL_PAGES,
      chapterBadge: '',
      chapterTitle: '',
      secTitle: '5.3 平台科普内容机审初筛与三审三校会签工作台',
      metaRole: '平台运营（ops01）',
      metaPurpose: 'PUR-01 成长支持',
      metaModule: 'ContentReview.tsx',
      intro: '为确保面向未成年人发布的每一篇心理科普图文、生涯访谈视频与放松引导音频均具备权威来源、合法版权授权与严谨专业表述，系统在 Web 运营端内置强制性“AI 机审一审 -> 内容团队二审 -> 教育/心理/法务三方会签终审”三级状态机审核工作台，未满三审的稿件严禁进入移动端推荐流。',
      steps: [
        '以平台运营身份登录 Web 工作台，点击左侧导航「内容审核」进入左右分栏审稿视图；如需录入新稿件，点击右上角「新建内容」填写频道、体裁、正文、来源、作者及授权类型后提交送审。',
        '在左侧「待审」队列点击任意待办稿件（清晰标注「机审拦截，待人工复核」「待团队二审」或「待三审会签」状态标签），右侧面板实时渲染完整标题、适读学段、正文段落与版权元数据。',
        '核查灰底元数据卡中的来源凭证、机审命中提示（如缺少授权证明拦截）以及历史阶段审核人签批轨迹。',
        '确认内容合规无误后点击「二审通过」或「会签通过并发布」（携带 If-Match 版本号防止多人重复签批）；若需修改则点击「退回」并填写具体修订意见。',
      ],
      highlights: [
        '严格版权与来源白名单门禁：缺少明确来源、作者或授权许可类型的稿件在机审阶段即被自动拦截，杜绝未经授权的外部网络素材直接上架。',
        '全链路签批留痕：每一次通过或驳回操作均写入不可篡改的内容审核日志表（content_review_logs），完整记录阶段、审核人姓名、时间戳与退回原因。',
      ],
      imgUrl: shotUrl(optMap, 'w08-content-tri-review.png'),
      figNo: '图 5-3',
      caption: '平台科普内容机审初筛与三审三校会签发布工作台界面',
    }),
  );

  // ==================== 第 11 页：第 5 章 Web 单图（W09） ====================
  pages.push(
    renderWebSinglePage({
      pageNo: 11,
      totalPages: TOTAL_PAGES,
      chapterBadge: '',
      chapterTitle: '',
      secTitle: '5.4 匿名成长圈首帖复核与社区友善举报队列处置页',
      metaRole: '班主任 / 版主 / 平台运营',
      metaPurpose: 'PUR-01 社区友善守护',
      metaModule: 'Moderation.tsx',
      intro: '针对学生端匿名成长圈，系统采用“新用户前三条发言先审后发 + 敏感词实时拦截 + 同学一键友善举报”三重社区守护机制。班主任与平台版主在成长圈审核工作台中同样只能看到发帖同学的匿名昵称，在保护学生表达隐私的同时及时清理不友善言论。',
      steps: [
        '以班主任或平台运营身份进入左侧导航「成长圈审核」页面，顶部说明栏提示审核人员在圈内同样仅见匿名昵称，若发现令人担忧的求助信号须及时转交心理教师协同跟进。',
        '在「待处理」卡片列表中逐条审阅待审动态，重点核对昵称右侧的状态标签（如黄色「新同学的前三条」待审帖、红色「被同学举报：欺负人」或「命中关键词」拦截帖）及所属圈子名称与发布时间。',
        '对友善合规的新同学分享点击「通过」使其正式展示于对应圈子时间流；对存在排挤他人、泄露个人联系方式或广告性质的发言点击「退回」或「删除」即时下架。',
      ],
      highlights: [
        '双向匿名审核隔离：审核列表接口在服务端投影层自动剥离发帖人真实学号与姓名，防止因日常表达引发不必要的标签化评判。',
        '乐观锁防并发误操作：处置请求强制携带帖子当前版本号（If-Match），多位版主同时在线值守时可精准拦截重复审批冲突并写入社区审核台账。',
      ],
      imgUrl: shotUrl(optMap, 'w09-circle-moderation.png'),
      figNo: '图 5-4',
      caption: 'Web 端匿名成长圈首帖复核与同学友善举报队列处置界面',
    }),
  );

  // ==================== 第 12 页：第 6 章 移动端双图（M08 + M09） ====================
  pages.push(
    renderMobileDualPage({
      pageNo: 12,
      totalPages: TOTAL_PAGES,
      chapterBadge: '第六章',
      chapterTitle: '五育实践活动、主动求助与心理预约模块',
      sec1Title: '6.1 五育实践活动报名、签到与收获反思',
      sec1Intro: '五育实践活动页打通“在线报名 -> 活动现场四位码签到 -> 撰写收获反思 -> 记入五育成长护照”四步完整闭环，鼓励学生在真实校园与社区劳动运动中获得联结。',
      sec1Steps: [
        '在「发现—活动」筛选可报名活动打开详情页，查看五育属性标签、时间地点、组织方、名额进度条、行程安排、需携带物品及安全须知，点击「我要报名」。',
        '到达活动现场后，输入带队老师或志愿者现场公布的 4 位数字签到码点击「签到」完成核验。',
        '活动结束后在「写两句话，这次经历就属于你了」文本框记录真实感受并点击「记进成长护照」，立即点亮对应五育印章；微习惯计划则支持漏做不清零的无压力积累。',
      ],
      sec2Title: '6.2 「我想找人说」主动求助与面谈预约',
      sec2Intro: '「我想找人说」为学生提供两步以内即可触达信任成年人的绿色支持通道，页面仅温和告知响应时限与处理进展，支持即时联系老师与预约心理辅导室时段。',
      sec2Steps: [
        '在「今天」右上角或底部卡片点击「我想找人说」进入专属支持页；若希望尽快沟通，点击「请班主任现在来找我」或「请心理老师现在来找我」，系统承诺 15 分钟内响应并在下方实时展示进度条。',
        '若事项不急，点击「不急，约心理老师一个时间」展开开放时段面板，点选合适的日期与午休或放学后时段，按意愿勾选话题分类并填写简短留言后点击「约这个时间」。',
        '预约提交后在「我约的时间」卡片随时查看老师确认状态与心理辅导室地点，如时间临时冲突可一键取消预约释放名额；页面底部常驻 12355 青少年服务台直拨入口。',
      ],
      noteText: '预约时段在数据库层采用行级锁与活跃态唯一索引保护，杜绝同一时段重复预约冲突；遇到网络不可用时自动弹出离线热线兜底提示。',
      leftImgUrl: shotUrl(optMap, 'm08-student-activity-plan.png'),
      leftFigNo: '图 6-1',
      leftCaption: '学生端五育实践活动四步进度、现场签到与反思入册界面',
      rightImgUrl: shotUrl(optMap, 'm09-student-help-booking.png'),
      rightFigNo: '图 6-2',
      rightCaption: '学生端「我想找人说」主动求助与面谈时段自主预约界面',
    }),
  );

  // ==================== 第 13 页：第 6 章 Web 单图（W06） ====================
  pages.push(
    renderWebSinglePage({
      pageNo: 13,
      totalPages: TOTAL_PAGES,
      chapterBadge: '',
      chapterTitle: '',
      secTitle: '6.3 学校心理辅导室面谈预约确认管理与结构化面谈指引',
      metaRole: '学校心理教师（psy01）',
      metaPurpose: 'PUR-01 成长支持',
      metaModule: 'Appointments.tsx',
      intro: '学生在移动端自主提交心理辅导室面谈预约后，请求实时同步至本校心理教师的 Web「面谈预约」管理页。系统按预约日期分组汇总待确认与已确认时段，并在右侧贴心提供面谈前开场、倾听与结束三阶段温和沟通提示，帮助心理教师高效安排辅导室日程。',
      steps: [
        '以学校心理教师身份登录 Web 工作台，点击左侧导航「面谈预约」（或从工作台「预约待确认」数字卡片一键直达）。',
        '在左侧按日期分组的卡片中查阅每条预约的具体时间段、学生姓名与班级、希望交流的话题分类（如学业压力、同伴相处）、辅导室地点以及学生提前写下的留言引用框。',
        '对待处理状态（「等你确认」）的预约记录点击右侧蓝色「确认」按钮锁定该时段，系统自动向该生移动端发送一条预约确认通知。',
        '面谈结束后，可点击同行的「聊完记一笔」按钮快速滑出学生支持抽屉归档本次沟通要点；右侧统计卡实时更新待确认与已确认总数。',
      ],
      highlights: [
        '严格校际与角色保密隔离：面谈预约列表仅对本校心理教师本人开放，班主任、校领导与家长均无法查看学生的预约备注与面谈记录原文。',
        '时段释放联动机制：若学生因课程调整在移动端主动取消预约，对应时段自动恢复为可预约状态并更新心理教师日程视图。',
      ],
      imgUrl: shotUrl(optMap, 'w06-counseling-appointments.png'),
      figNo: '图 6-3',
      caption: '学校心理教师 Web 端面谈预约确认管理与结构化面谈指引界面',
    }),
  );

  // ==================== 第 14 页：第 7 章 移动端双图（M11 + M12） ====================
  pages.push(
    renderMobileDualPage({
      pageNo: 14,
      totalPages: TOTAL_PAGES,
      chapterBadge: '第七章',
      chapterTitle: '家长端周度温和摘要与家校协同沟通模块',
      sec1Title: '7.1 家长端每周陪伴摘要、微行动与家长课堂',
      sec1Intro: '已绑定孩子的监护人登录后进入家长专属主页，每周末接收一条温和易懂的整体陪伴摘要与一件三分钟亲子小事，赋能家庭高质量倾听陪伴。',
      sec1Steps: [
        '家长在移动端选择家长入口登录后进入「孩子的这一周」专属主页，阅读深蓝色卡片中的本周整体状态摘要与沟通提醒横幅。',
        '浏览「这周可以这样做」具体沟通建议，并在黄色「三分钟的小事」卡片与孩子共同完成一件轻量互动后点击「我们做了」打钩记录。',
        '在「家长课堂」点选专为父母尤其是异地务工家长准备的几分钟音频微课收听学习，或从底部进入监护人授权中心、协同服务机构名录与常见问题解答。',
      ],
      sec2Title: '7.2 家长端一对一家校沟通单查阅与快捷回复',
      sec2Intro: '家校沟通单采用班主任与家长一对一私密留言形式（非班级群聊），专用于传递具体日常表扬、温馨提醒、活动邀请与生活关心，减轻家长群聊焦虑。',
      sec2Steps: [
        '点击家长主页沟通单提醒条或底部「家校沟通单」入口进入沟通列表页，点开班主任发来的沟通单卡片（系统自动回写家长已读时间戳）。',
        '查阅沟通单分类标签（表扬、提醒、邀请、关心）、老师姓名与具体事项描述，点击卡片下方「回一句」展开回复面板。',
        '可直接点选上方快捷短语标签（如「收到，谢谢老师。」「好的，我们会多留意。」）或手动输入家庭近况反馈，点击「回给老师」完成加密发送。',
      ],
      noteText: '家长端严格执行儿童隐私最小披露原则：页面绝不展示孩子问卷具体分数、逐题作答明细、每日心情记录或校内心理辅导内容。',
      leftImgUrl: shotUrl(optMap, 'm11-parent-weekly-summary.png'),
      leftFigNo: '图 7-1',
      leftCaption: '家长端每周温和陪伴摘要、亲子微行动与家长课堂界面',
      rightImgUrl: shotUrl(optMap, 'm12-parent-home-notes.png'),
      rightFigNo: '图 7-2',
      rightCaption: '家长端一对一家校沟通单查阅与快捷回复互动界面',
    }),
  );

  // ==================== 第 15 页：第 7 章 Web 单图（W07） ====================
  pages.push(
    renderWebSinglePage({
      pageNo: 15,
      totalPages: TOTAL_PAGES,
      chapterBadge: '',
      chapterTitle: '',
      secTitle: '7.3 班主任端家校沟通单撰写发送、话术模板与家长回复追踪',
      metaRole: '班主任（teacher01）',
      metaPurpose: 'PUR-01 家校协同',
      metaModule: 'Notes.tsx',
      intro: '班主任在 Web 工作台「家校沟通」页面可向本班任意学生家长发起一对一沟通单。为帮助教师用“具体事实 + 不贴标签”的温和语言开展家校沟通，系统按表扬、提醒、邀请、关心四类场景内置可一键带入的示范表达模板，并实时统计已发出、家长已读与家长已回复数量。',
      steps: [
        '以班主任身份登录 Web 工作台，点击左侧导航「家校沟通」进入左写右查双栏工作页。',
        '在左侧「写一张沟通单」面板第一步下拉搜索或选择目标同学，第二步点选沟通类别（表扬 / 提醒 / 邀请 / 关心）。',
        '在第三步文本框撰写具体沟通事项（可直接点击下方浅蓝色示范话术卡片一键填入并按需微调），确认不含分数排名后点击「发给家长」。',
        '在右侧统计卡与「发出去的」时间流中实时追踪每张沟通单的「家长看过了 / 还没看」状态，并在引用框中查阅家长发回的加密回复内容。',
      ],
      highlights: [
        '端到端信封加密存储：沟通单正文（home_school_notes）与家长回复正文（home_school_note_replies）在数据库均以 AES-256-GCM 密文存储，其他班级教师无权调阅。',
        '双向实时通知闭环：班主任发出沟通单即刻推送至对应监护人移动端通知栏；家长回复后班主任工作台首页「家长回了话」计数器同步更新。',
      ],
      imgUrl: shotUrl(optMap, 'w07-teacher-home-notes.png'),
      figNo: '图 7-3',
      caption: '班主任 Web 端家校沟通单撰写话术辅助与家长已读回复追踪界面',
    }),
  );

  // ==================== 第 16 页：第 8 章 Web 单图（W02） ====================
  pages.push(
    renderWebSinglePage({
      pageNo: 16,
      totalPages: TOTAL_PAGES,
      chapterBadge: '第八章',
      chapterTitle: '教师心理工作台、班级看板与个案转介模块',
      secTitle: '8.1 教师今日待办协同工作台与分级关注提醒响应处置',
      metaRole: '班主任 / 心理教师 / 校领导',
      metaPurpose: 'PUR-02 协同关注响应',
      metaModule: 'Workbench.tsx',
      intro: '「今日待办」是班主任、学校心理教师与校领导登录 Web 工作台后的核心指挥首页。系统自动聚合来自学生主动求助、心情记录规则、成长问卷、课堂观察及助手安全护栏的待确认提醒，按响应剩余时限智能排序，并提供一键接手跟进、升级转交、说明原因关闭误报、建立持续个案及沟通开场话术支持。',
      steps: [
        '以班主任或心理教师身份登录进入「今日待办」工作台，顶部深蓝概览区直观呈现「等你回应」「正在跟进」「这两天要回访」及「家长回了话 / 预约待确认」关键指标。',
        '在左栏「等你回应」卡片审阅每条关注提醒的支持等级标识（L1 留意 / L2 重点支持 / L3 紧急协同）、触发来源、具体可解释原因及右侧剩余响应时限提示。',
        '确认接手时点击蓝色「我来跟进」按钮（若是主动求助，学生端进度条同步点亮为「老师看到了」）；需心理教师介入时点击「升级」；经当面了解确属搬家或换季疲惫等常规情形时，点击「不需要关注」填写说明无责关闭。',
        '对「正在跟进」及「接下来要回访」清单中的同学，可随时点击「记一次谈话」录入回访进展，或由心理教师点击「建立个案」转入长期档案；右栏同步提供场景化「开口的第一句话」参考话术。',
      ],
      highlights: [
        '人机协同确认原则：系统规则仅负责发出可解释提示，绝不自动给学生贴定性标签；必须经真人教师当面了解确认后方进入后续支持环节。',
        '超时自动升级与精准状态区分：未在规定时限内确认的紧急提醒由后台调度器自动升级通知更多协同角色，且严格区分系统自动升级与教师本人已阅状态。',
      ],
      imgUrl: shotUrl(optMap, 'w02-teacher-workbench-alerts.png'),
      figNo: '图 8-1',
      caption: '教师今日待办协同工作台、分级关注提醒响应与沟通话术界面',
    }),
  );

  // ==================== 第 17 页：第 8 章 Web 单图（W03） ====================
  pages.push(
    renderWebSinglePage({
      pageNo: 17,
      totalPages: TOTAL_PAGES,
      chapterBadge: '',
      chapterTitle: '',
      secTitle: '8.2 班级整体关怀看板、全班阅读推送与学生个体观察抽屉',
      metaRole: '班主任 / 心理教师',
      metaPurpose: 'PUR-01 班级关怀支持',
      metaModule: 'ClassBoard.tsx',
      intro: '「我的班级」看板帮助班主任从班级整体氛围与个体关怀两个层面开展日常支持工作：上半部分展示全班自愿记录参与率、近七日班级整体心情天气柱状分布与本周需多留意的同学（上限 5 人），中部管理面向全班推送的精选科普文章及阅读完成人数，底部提供全班同学花名册与右侧滑出式个体关怀记录抽屉。',
      steps: [
        '点击左侧导航「我的班级」进入看板，审阅顶部四项概览指标与「这一周班里的天气」整体分布图（仅作人数聚合，不作个人打卡排名）。',
        '如需考前或换季向全班推荐科普内容，点击右上角「给全班推荐一篇」检索目标文章并附上老师寄语一键推送，在「给全班推荐过的」列表追踪已完成阅读人数比例。',
        '点击「这周多留意」中的「记一次谈话」或下方全班网格中的任意学生卡片，右侧滑出该生个体关怀抽屉，查看其近七天心情天气圆点轨迹与历史沟通记录。',
        '在抽屉表单中选择观察场景（课间、课后、课堂等）、勾选关注维度、填写具体观察或谈话内容，并设定下一步计划（继续留意、几天后再聊或请心理老师协同）加密保存。',
      ],
      highlights: [
        '隐私边界精细守护：抽屉仅展示学生授权可见的心情天气趋势与教师侧工作记录，绝不穿透展示学生在移动端写下的私人随笔与 AI 对话内容。',
        '回访到期自动提醒：观察记录若勾选「几天后再聊」，系统将自动计算回访时间并准时推送至工作台「接下来要回访」队列，防止口头约定遗忘。',
      ],
      imgUrl: shotUrl(optMap, 'w03-class-board-drawer.png'),
      figNo: '图 8-2',
      caption: '班级整体心情分布看板、全班阅读推送与学生个体观察记录抽屉界面',
    }),
  );

  // ==================== 第 18 页：第 8 章 Web 单图（W04） ====================
  pages.push(
    renderWebSinglePage({
      pageNo: 18,
      totalPages: TOTAL_PAGES,
      chapterBadge: '',
      chapterTitle: '',
      secTitle: '8.3 心理教师加密个案管理台账、支持计划与干预时间线跟进',
      metaRole: '心理教师 / 班主任 / 校领导',
      metaPurpose: 'PUR-02 个案持续干预',
      metaModule: 'Cases.tsx',
      intro: '对需要跨周持续关怀支持的学生，学校心理教师建立“一案一码”（如 YL-2026-0001）专属加密个案。个案全生命周期严格遵循状态机流转（待确认 -> 跟进中 -> 已转介 -> 已结案 / 已关闭）与岗位最小知情投影：心理教师可读写完整面谈纪要，班主任仅见协同计划摘要，校领导默认仅见案件编号与状态。',
      steps: [
        '以学校心理教师身份点击左侧导航「个案」，在顶部切换状态筛选器（全部、待确认、跟进中、已转介、已结案）查阅本校个案台账。',
        '点击目标个案行滑出右侧个案详情抽屉，对「待确认」个案点击「填写支持计划并开始跟进」，明确支持目标、主责与配合人员、面谈频次及复盘日期后转入「跟进中」。',
        '每次辅导或沟通后，在抽屉中部「记一笔」区域选择干预类型（谈话、面谈辅导、家庭沟通、其他支持），录入过程纪要并点击「记入时间线」。',
        '如需校外专业力量介入，点击「转介给专业机构」选择已入驻医院或中心发出转介包；当学生状态平稳达到预期目标时，点击「结案」填写结案总结归档闭环。',
      ],
      highlights: [
        '全字段信封加密与默认脱敏投影：支持计划、面谈纪要与结案摘要全部采用 AES-256-GCM 独立加密；非主责心理教师且无有效限时破窗授权时，服务端强制执行 Fail-Closed 脱敏返回。',
        '双渠道乐观锁并发防护：个案状态更新强制校验 HTTP If-Match 头与记录版本号一致性，杜绝多人协同操作时发生静默覆盖。',
      ],
      imgUrl: shotUrl(optMap, 'w04-psychologist-cases.png'),
      figNo: '图 8-3',
      caption: '学校心理教师加密个案管理台账、支持计划与干预时间线抽屉界面',
    }),
  );

  // ==================== 第 19 页：第 8 章 Web 单图（W05） ====================
  pages.push(
    renderWebSinglePage({
      pageNo: 19,
      totalPages: TOTAL_PAGES,
      chapterBadge: '',
      chapterTitle: '',
      secTitle: '8.4 校外专业协同机构加密转介单跟踪与评估反馈回传',
      metaRole: '心理教师 / 协同机构（inst01）',
      metaPurpose: 'PUR-02 医校社转介协同',
      metaModule: 'Referrals.tsx',
      intro: '「转介」模块连接学校心理辅导室与经核准入驻的校外公共心理专科、心理咨询中心及社工服务站，在同一张加密转介单上按角色呈现双端协同视图：学校心理教师跟踪转介包有效期与接诊进展，校外协作机构人员在「转介收件箱」确认接收并回传学校配合建议。',
      steps: [
        '学校心理教师在个案抽屉发起转介后，进入左侧导航「转介」页面，查看每张转介单的案件编号、目标协同机构名称、转介原因、学校前期已开展的支持措施及 7 天转介包有效期。',
        '校外协作机构医生或咨询师使用机构账号登录 Web 工作台进入「转介收件箱」，审阅完成接诊所需的最少脱敏信息（不含校内一对一面谈隐私原文），在 48 小时内点击「确认接收」。',
        '学生完成线下专业评估或咨询支持后，机构人员点击「填写反馈」，勾选是否已到访并填写「给学校的建议」（聚焦学校日常作息与环境配合事项，不回传临床病历标签）提交回传。',
        '学校心理教师在转介页实时收到绿字「已收到反馈」内容并自动归并入个案时间线，实现家校医社无缝闭环。',
      ],
      highlights: [
        '7 天自动过期最小披露机制：转介包自签发之时起严格限定 7 天有效窗口，超期未接收自动失效，且严禁机构端浏览学校花名册或非授权学生信息。',
        '双向状态乐观锁同步：接收确认（referralAccept）与评估反馈回传（referralFeedback）均受 If-Match 版本锁与追加式安全审计全链路保护。',
      ],
      imgUrl: shotUrl(optMap, 'w05-institution-referrals.png'),
      figNo: '图 8-4',
      caption: '校外专业协同机构加密转介进度跟踪与评估反馈回传界面',
    }),
  );

  // ==================== 第 20 页：第 8 章 Web 单图（W10） ====================
  pages.push(
    renderWebSinglePage({
      pageNo: 20,
      totalPages: TOTAL_PAGES,
      chapterBadge: '',
      chapterTitle: '',
      secTitle: '8.5 校外专业协同服务机构资质核验与公开目录准入管理',
      metaRole: '平台运营 / 共青团协同人员',
      metaPurpose: 'PUR-01 资源准入治理',
      metaModule: 'Institutions.tsx',
      intro: '为严把校外心理健康与社会工作协同服务资源质量关，任何外部医院心理门诊、心理咨询机构、青少年事务社工站、高校志愿服务队及公益组织均须经过平台运营或共青团主管部门在线核验执业资质后，方可进入学校转介候选名单及学生、家长可见的公开服务目录。',
      steps: [
        '以平台运营或团委协同人员身份登录 Web 工作台，点击左侧导航「机构入驻」进入准入审核管理页。',
        '在右上角分段控制器切换「待审核」与「已处理」视图，逐条审阅待审机构的名称、机构类别标签、所在区县、服务简介、具体服务项目清单、解密后的登记证号及项目联系人。',
        '线下核实机构执业许可证或民办非企业登记证真实有效后，点击右侧蓝色「资质无误，通过」按钮批准上线；若资质不全或超出公益协同范围则点击红色「不通过」予以驳回。',
        '审核通过的机构即时同步展示于移动端「能帮到你的机构」公共目录页及心理教师个案转介下拉列表中。',
      ],
      highlights: [
        '资质密文与前台公开信息分离：后台审核员按权限解密核验登记证号，而面向学生与家长公开的目录接口自动过滤内部证照号与联系人私密号码。',
        '全生命周期上下架管控：审核操作完整记录审核人、审核时间与决定结果至机构审核日志表（institution_review_logs），支持动态准入监管。',
      ],
      imgUrl: shotUrl(optMap, 'w10-institution-directory.png'),
      figNo: '图 8-5',
      caption: '校外专业协同服务机构入驻资质审核与准入名录管理界面',
    }),
  );

  // ==================== 第 21 页：第 9 章 Web 单图（W11） ====================
  pages.push(
    renderWebSinglePage({
      pageNo: 21,
      totalPages: TOTAL_PAGES,
      chapterBadge: '第九章',
      chapterTitle: '区域 K-匿名统计、提醒规则与安全合规治理模块',
      secTitle: '9.1 教体局区域匿名聚合统计看板与小样本 K-匿名保护',
      metaRole: '教体局管理员 / 校领导',
      metaPurpose: 'PUR-03 区域统计治理',
      metaModule: 'Region.tsx',
      intro: '「区域看板」面向市县教育体育局及校领导提供宏观资源供给与协同响应效能决策视图。看板严格遵守“只看聚合趋势、不展示任何学生个体、不搞校际排名通报”原则，并在数据库聚合层强制实施 K-匿名小样本抑制算法（学生样本不足 10 人的学校自动隐藏指标并从全区分子分母同步剔除，彻底阻断差分反推个人）。',
      steps: [
        '以教体局管理员身份登录 Web 工作台默认进入「区域看板」，在顶部核阅统计周期、数据更新时间，点击右上角「生成月度报告」可一键汇编结构化月度协同工作公文简报。',
        '在第一排四张核心指标卡查阅全区有效支持闭环率（目标 80%）、紧急求助 15 分钟内响应率（目标 98%）、转介 30 天反馈闭环率及本月新确认关注人数。',
        '在中部审阅「近六个月」新识别人数与闭环率双轴趋势图、「五育活动参与」横向比例条及「提醒从哪里来」五大来源构成分布，对照右侧解读提示科学研判校内支持活跃度。',
        '在底部「各校使用情况」表格（按校名拼音排序，绝不按指标高低排名）核查各校学生月活、教师周活与闭环率；验证样本少于 10 人的学校自动合并展示「样本不足 10 人，暂不展示」。',
      ],
      highlights: [
        '防差分反推 SQL 硬约束：后端区域统计查询在计算全区汇总分子、提醒来源与月度趋势时显式限定仅纳入达标规模学校集合（>=10 人），防止通过全区总数减去大校总数反推小校个体。',
      ],
      imgUrl: shotUrl(optMap, 'w11-region-kanonymity.png'),
      figNo: '图 9-1',
      caption: '教体局区域匿名聚合统计看板与小样本学校 K-匿名隐私保护视图',
    }),
  );

  // ==================== 第 22 页：第 9 章 Web 单图（W12） ====================
  pages.push(
    renderWebSinglePage({
      pageNo: 22,
      totalPages: TOTAL_PAGES,
      chapterBadge: '',
      chapterTitle: '',
      secTitle: '9.2 教体局学校维度超期未确认与零记录工作督办页',
      metaRole: '教体局管理员（edu01）',
      metaPurpose: 'PUR-03 工作保障督导',
      metaModule: 'Supervision.tsx',
      intro: '「督办」页面旨在帮助教育行政主管部门及时发现基层学校在心理健康协同支持中可能面临的师资不足或响应堵点，定位为“主动询问学校需要什么支持”，而非简单通报批评。页面严格限定在学校组织维度，零学生姓名、零班级与零个案详情泄露。',
      steps: [
        '以教体局管理员身份在左侧导航点击「督办」进入学校级时效督导列表页。',
        '审阅系统自动识别的需帮扶学校清单，核查每条记录右侧的督办原因分类标签（包括「提醒超时未确认」与「长期没有记录」两类制度运行信号）。',
        '查阅异常情况简要说明（如某校教师端连续两个月无观察或谈话记录，或重点支持提醒超过规定时限未确认）及起始日期。',
        '教体局德育专干据此通过线下电话或入校调研了解学校实际困难并提供师资督导支持，跟进状态由「待联系」更新为「已联系」。',
      ],
      highlights: [
        '学校级颗粒度脱敏红线：后台督办调度器在生成督办记录时自动剥离触发提醒的具体学生 ID，确保主管部门在不接触任何学生个人隐私的前提下履行制度监管职责。',
        '温和管理导向：界面明确提示“先打个电话问问情况”，避免基层教师为应付考核而产生形式化填报负担。',
      ],
      imgUrl: shotUrl(optMap, 'w12-supervision-board.png'),
      figNo: '图 9-2',
      caption: '教体局学校维度超时未确认与长期零记录工作督办界面',
    }),
  );

  // ==================== 第 23 页：第 9 章 Web 单图（W13） ====================
  pages.push(
    renderWebSinglePage({
      pageNo: 23,
      totalPages: TOTAL_PAGES,
      chapterBadge: '',
      chapterTitle: '',
      secTitle: '9.3 校园协同关注提醒规则配置与生命安全底线锁定页',
      metaRole: '校领导 / 心理教师 / 平台运营',
      metaPurpose: '规则透明与灵敏度校准',
      metaModule: 'Rules.tsx',
      intro: '「提醒规则」页面将系统内置的全部 7 条协同关注触发逻辑以通俗易懂的自然语言向学校公开，避免黑箱算法猜测；同时汇总每条规则近 30 天提醒次数与被一线教师标记为“不需要关注”的次数，利用一线教师反馈持续校准规则灵敏度，并对涉及生命安全底线的核心规则实施不可关闭锁定。',
      steps: [
        '以平台运营、校领导或心理教师身份点击左侧导航「提醒规则」进入规则透明治理页，顶部指标卡汇总当前启用规则数、近 30 天提醒总条数、无责排除条数及规则准确率。',
        '逐行审阅各条规则的支持等级标签、规则名称、信号来源（学生主动求助、助手对话、心情记录、成长问卷、老师观察）及详细触发条件说明。',
        '查看每条规则下方的 30 天命中与误报比例进度条；若某条常规规则误报率超过 40%，系统会自动亮起红色「可能太敏感，建议和心理教师一起看看」优化提示。',
        '校领导或平台运营可拨动右侧开关调整常规关怀规则的启停状态；而标注为 L3 的「安全底线，不能关闭」规则（如学生一键求助与助手危机护栏）在前端与数据库后端双重强制锁定常开。',
      ],
      highlights: [
        '生命安全规则不可降级保护：后端服务对涉及紧急求助的底线规则执行硬编码保护校验，任何停用请求均直接拒绝（HTTP 403/422）并记入安全审计日志。',
        '无责误报反馈闭环：一线教师标记误报不作任何负面考核，反而作为检验和调优规则合理性的核心依据。',
      ],
      imgUrl: shotUrl(optMap, 'w13-safety-rules.png'),
      figNo: '图 9-3',
      caption: '校园协同关注提醒规则透明公示、准确率统计与安全底线锁定界面',
    }),
  );

  // ==================== 第 24 页：第 9 章 Web 单图（W14） ====================
  pages.push(
    renderWebSinglePage({
      pageNo: 24,
      totalPages: TOTAL_PAGES,
      chapterBadge: '',
      chapterTitle: '',
      secTitle: '9.4 独立审计员 SHA-256 防篡改哈希链与目的码审计日志页',
      metaRole: '独立安全审计员（audit01）',
      metaPurpose: 'PUR-05 安全合规审计',
      metaModule: 'Audit.tsx / audit.ts',
      intro: '「审计查询」是专供独立安全审计员履职的零业务明文合规监督视图。平台每一次敏感数据读取、业务状态变更以及越权或目的码不符被拦截的拒绝访问，均在数据库内以单租户串行序号追加写入，每条记录的哈希值（hash）由前一条记录哈希（prev_hash）与当前规范化事件字段经 SHA-256 运算生成。',
      steps: [
        '以独立安全审计员身份登录 Web 工作台进入「审计查询」页，首先核查左上角「记录链」完整性状态卡，确认最近批次事件逐条比对 prev_hash 与 hash 结果显示绿色「完整」且零断点。',
        '查看右侧「被拒绝的访问」计数卡，快速掌握近期是否存在跨角色越权请求或缺少合法数据目的码的异常调用尝试。',
        '在下方审计事件明细表中逐行核查操作时间、操作人角色称谓、执行的接口动作标识、声明的数据使用目的（成长支持、危机处置、区域统计、安全审计）、网关判定结果（允许 / 拒绝）及 10 位 SHA-256 哈希指纹前缀。',
      ],
      highlights: [
        '数据库权限级防删改硬隔离：PostgreSQL 16 迁移脚本显式对应用运行账号回收（REVOKE）审计日志表的 UPDATE、DELETE 与 TRUNCATE 权限，从存储引擎根源保证日志只追加不可改。',
        '职责分离零业务内容暴露：独立审计员可核验全平台谁在何时因何目的访问了何种资源，但无权打开任何学生个案、谈话记录或问卷内容本身。',
      ],
      imgUrl: shotUrl(optMap, 'w14-governance-audit.png'),
      figNo: '图 9-4',
      caption: '独立安全审计员 SHA-256 防篡改哈希链完整性校验与目的码审计界面',
    }),
  );

  // ==================== 第 25 页：纯文字页 3（>= 34 行） ====================
  pages.push(
    wrapSheet(
      25,
      TOTAL_PAGES,
      `
      <h2>9.5 数据导出职责分离双人审批、限时破窗复核与权限矩阵规程</h2>
      <p class="body-p">除上述核心看板外，Web 管理端还配套提供数据导出双人审批（<code>/exports</code>）、紧急破窗访问事后复核（<code>/grants</code>）、学校组织与名册脱敏导入（<code>/orgs</code>）、分受众校园公告（<code>/announcements</code>）、全量权限矩阵公示（<code>/matrix</code>）及系统健康监控（<code>/health</code>）等治理工具，具体操作规程如下：</p>

      <h3>（一）职责分离双人审批与数字水印数据导出规程（Exports.tsx）</h3>
      <ol class="step-list dense-steps">
        <li><b>发起导出申请：</b>班主任、心理教师或教体局人员确因家长会汇总或联席会议汇报需导出统计报表时，进入「导出审批」页面选择导出范围（班级周报、个案汇总、区域月报），填写具体用途说明提交申请，申请理由经信封加密落库。</li>
        <li><b>上级异人审批约束：</b>校领导或上级主管进入「导出审批」核查申请理由；系统在服务层与数据库 CHECK 约束双重强制校验申请人与审批人绝不可为同一账号（严禁自申自批）。</li>
        <li><b>限时限次带水印下载：</b>审批通过后系统自动生成嵌有「申请人姓名 · 审批日期」身份数字水印的导出凭证，严格限制有效时间窗口与剩余可下载次数，每一次下载动作均实时扣减配额并记入安全审计链。</li>
      </ol>

      <h3>（二）紧急情形限时破窗调阅与独立审计事后复核规程（Grants.tsx）</h3>
      <ol class="step-list dense-steps">
        <li><b>发起紧急破窗申请：</b>校领导平时在个案台账仅见案件编号与状态；确遇夜间学生未归等需立即协同监护人与专业机构的紧急安全情形时，点击「紧急访问」填写不少于 20 字的具体紧急事由，选择开通时长（30 / 60 / 120 分钟）后立即生效。</li>
        <li><b>到期自动收回机制：</b>破窗授权四元组强绑定租户、个案主键、被授权人账号与精确到期时间戳（expires_at），计时届满服务端立即自动收回详情读取权限，重启服务亦绝不复活已过期授权。</li>
        <li><b>独立审计事后复核：</b>每次破窗开通即时向独立安全审计员推送待复核通知；审计员进入「紧急访问复核」页核查事由合理性，点击「复核确认」归档合规记录，若发现滥用则点击「立即吊销」提前终止访问权限（严禁申请人自审）。</li>
      </ol>

      <h3>（三）组织名册脱敏导入、分受众公告与 118 接口权限矩阵核查规程（Orgs / Announcements / Matrix）</h3>
      <ul class="bullet-list dense-list">
        <li><b>名册格式预检与零明文导入：</b>学校信息员在「学校与班级」（<code>Orgs.tsx</code>）粘贴新生名册文本，先点击「预览校验」自动排查重复学籍号与格式异常行，核对无误后点击「确认导入」；后端仅提取学籍号后四位并将完整学籍号与监护人号码转化为带租户盐值的 HMAC-SHA256 摘要落库，原始号码绝不留存明文。</li>
        <li><b>分受众校园与区域通知公告发布：</b>校领导、教体局与平台运营在「公告」（<code>Announcements.tsx</code>）点击「发布公告」，精准指定受众范围（全体人员、仅学生、仅家长或仅教师），填写标题与正文发布后实时同步至对应群体通知中心。</li>
        <li><b>全量接口权限与目的码实时公示：</b>运营、审计与校领导打开「权限矩阵」（<code>Matrix.tsx</code>），系统直接读取前后端唯一共享契约对象实时渲染全部 118 个业务接口的 HTTP 方法、准入角色列表与强制目的码对照表，确保文档、界面与实际鉴权逻辑零偏差。</li>
      </ul>

      <h3>（四）高敏治理操作权限约束与防越权校验速查表</h3>
      <table class="spec-table compact-table">
        <thead>
          <tr><th style="width:22%">治理业务场景</th><th style="width:24%">发起角色与复核角色</th><th style="width:54%">数据库与服务端强制执行的安全校验规则</th></tr>
        </thead>
        <tbody>
          <tr><td><b>统计报表导出审批</b></td><td>教师/教体局发起 -> 校领导审批</td><td>数据库 CHECK 约束禁止发起人与审批人为同一账号；凭证带身份水印、24 小时有效且限次下载。</td></tr>
          <tr><td><b>个案紧急破窗调阅</b></td><td>校领导发起 -> 独立审计员复核</td><td>事由不少于 20 字，最长开通 120 分钟到期自动收回；事后复核严禁申请人自审，支持随时提前吊销。</td></tr>
          <tr><td><b>多租户单位开通台账</b></td><td>平台运营（Tenants.tsx）</td><td>独立登记各教体局、学校与团委租户编码及开通日期，所有读写自动受 PostgreSQL 行级安全隔离。</td></tr>
        </tbody>
      </table>`,
    ),
  );

  // ==================== 第 26 页：纯文字页 4（尾页，>= 34 行） ====================
  pages.push(
    wrapSheet(
      26,
      TOTAL_PAGES,
      `
      <h2>9.6 系统运行健康巡检、常见操作问题排查与合规边界汇总</h2>
      <p class="body-p">平台运营人员日常通过左侧导航「系统状态」（<code>/health</code> -> <code>Health.tsx</code>）实时巡检基础设施与安全治理运行指标：进入页面后依次核查（1）PostgreSQL 16 数据库连接存活状态与读写响应延迟毫秒数；（2）已执行幂等结构迁移总数（共 18 项迁移与 92 张行级安全表）；（3）当前待上级批准的导出单数与待独立审计复核的破窗单数；（4）超期智能陪伴会话自动清理定时任务状态与全平台关注提醒按时响应达成率；点击左侧栏底部「通知」或「帮助」还可随时唤出全局消息与意见反馈抽屉。</p>

      <h3>（一）日常业务操作常见问题与标准处理对照表</h3>
      <table class="spec-table compact-table">
        <thead>
          <tr><th style="width:27%">常见操作现象或提示</th><th style="width:33%">触发机制与设计原因</th><th style="width:40%">标准排查与处理操作步骤</th></tr>
        </thead>
        <tbody>
          <tr><td><b>学生点击成长助手或成长圈提示“需要先打开这项授权”</b></td><td>系统严格遵循非必需功能默认不收集原则，对应分项知情同意开关当前处于关闭状态。</td><td>点击弹窗中的「去打开」直接跳转至「我的—隐私与授权」页面，自主开启「AI 成长助手」或「成长圈」开关后即可正常使用。</td></tr>
          <tr><td><b>新同学首次激活提示学校编码或学籍后四位未匹配</b></td><td>学校名册尚未导入该班学籍摘要，或输入的学校编码字母大小写及后四位数字有误。</td><td>向班主任核实本校准确学校编码，并请学校信息员在 Web 端「学校与班级」核查该班级名册是否已完成预检与正式导入提交。</td></tr>
          <tr><td><b>教师更新个案或确认预约提示版本冲突（状态码 409/412）</b></td><td>另一位协同教师刚刚更新了同一条记录，If-Match 乐观锁成功拦截了陈旧版本覆盖。</td><td>刷新当前个案抽屉或预约列表获取最新记录状态与版本号，核对同伴最新录入的进展后再补充提交本人操作。</td></tr>
          <tr><td><b>校领导审批导出申请时按钮置灰无法点击批准</b></td><td>触发职责分离硬性安全约束，当前登录账号即为该笔导出申请的发起人本人。</td><td>切换由另一位具备审批权限的校领导或上级教育行政主管部门管理员账号登录「数据导出」页面完成异人复核批准。</td></tr>
          <tr><td><b>区域看板中某所学校各项比率均显示“样本不足 10 人”</b></td><td>该校在册有效学生人数少于 10 人，系统自动启用 K-匿名小样本抑制保护个人隐私。</td><td>属正常隐私保护机制，无需人工干预；对该校的支持保障可通过线下实地教研指导开展，不纳入数字化指标对比。</td></tr>
        </tbody>
      </table>

      <h3>（二）源程序核心模块与操作说明书章节交叉对应汇总</h3>
      <table class="spec-table compact-table">
        <thead>
          <tr><th style="width:26%">核心功能域</th><th style="width:46%">对应源程序代表文件（前 30 页 + 后 30 页）</th><th style="width:28%">对应说明书章节与配图</th></tr>
        </thead>
        <tbody>
          <tr><td><b>认证激活与分项隐私授权</b></td><td><code>main.ts</code>、<code>auth.ts</code>、<code>login/index.tsx</code>、<code>privacy/index.tsx</code></td><td>第二章（图 2-1 至 图 2-3）</td></tr>
          <tr><td><b>心情记录、护照与成长问卷</b></td><td><code>check-in.service.ts</code>、<code>Today.tsx</code>、<code>Me.tsx</code>、<code>assessment.service.ts</code></td><td>第三至四章（图 3-1 至 图 4-1）</td></tr>
          <tr><td><b>智能成长陪伴、科普与成长圈</b></td><td><code>Assistant.tsx</code>、<code>Discover.tsx</code>、<code>ContentReview.tsx</code>、<code>Moderation.tsx</code></td><td>第四至五章（图 4-2 至 图 5-4）</td></tr>
          <tr><td><b>五育活动、主动求助与家校沟通</b></td><td><code>Activities.tsx</code>、<code>help/index.tsx</code>、<code>Appointments.tsx</code>、<code>parent/index.tsx</code>、<code>Notes.tsx</code></td><td>第六至七章（图 6-1 至 图 7-3）</td></tr>
          <tr><td><b>教师工作台、个案转介与治理审计</b></td><td><code>Workbench.tsx</code>、<code>ClassBoard.tsx</code>、<code>Cases.tsx</code>、<code>Referrals.tsx</code>、<code>Region.tsx</code>、<code>Audit.tsx</code></td><td>第八至九章（图 8-1 至 图 9-4）</td></tr>
        </tbody>
      </table>

      <h3>（三）全生命周期数据留存与安全合规边界总结</h3>
      <p class="body-p">本系统在全流程严格执行未成年人去标签化保护与数据最小留存策略：学生端与家长端零临床诊断词汇暴露，趣味问答零落库；智能陪伴会话 30 天到期自动物理清除，校外转介包限定 7 天有效窗口；底层全面贯通 PostgreSQL 16 强制行级安全（FORCE RLS）、HKDF + AES-256-GCM 信封加密与 SHA-256 哈希链审计，构筑完整可信的校园心理健康数字化服务闭环。</p>`,
    ),
  );

  assert.equal(pages.length, TOTAL_PAGES, `说明书构建页数必须精确等于 ${TOTAL_PAGES} 页`);

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<title>${esc(SOFTWARE_HEADER)} - 用户操作说明书</title>
<style>
  @page {
    size: A4 portrait;
    margin: 0;
  }
  * {
    box-sizing: border-box;
    margin: 0;
    padding: 0;
    -webkit-print-color-adjust: exact;
    print-color-adjust: exact;
  }
  html, body {
    width: 210mm;
    background: #ffffff;
    color: #0f172a;
    font-family: "Microsoft YaHei", "PingFang SC", sans-serif;
    font-size: 9.4pt;
    line-height: 1.56;
  }
  .sheet {
    width: 210mm;
    height: 297mm;
    padding: 11mm 13mm 11mm 13mm;
    display: flex;
    flex-direction: column;
    justify-content: flex-start;
    overflow: hidden;
    page-break-after: always;
    break-after: page;
    background: #ffffff;
  }
  .sheet.last-sheet {
    page-break-after: auto;
    break-after: auto;
  }

  /* 与 01-源代码 PDF 100% 像素级对齐的官方公文页眉与右上角连续页码 */
  .hdr {
    height: 8mm;
    padding-bottom: 1.8mm;
    display: flex;
    flex-direction: row;
    align-items: center;
    justify-content: space-between;
    border-bottom: 0.3mm solid #64748b;
    flex-shrink: 0;
  }
  .hdr-title {
    font-family: "Microsoft YaHei", Consolas, sans-serif;
    font-size: 9.5pt;
    font-weight: 600;
    color: #1e293b;
    letter-spacing: 0.15pt;
  }
  .hdr-pno {
    font-family: Consolas, "Microsoft YaHei", monospace;
    font-size: 9.5pt;
    font-weight: 600;
    color: #1e293b;
  }

  .sheet-body {
    flex: 1 1 auto;
    padding-top: 3.2mm;
    display: flex;
    flex-direction: column;
    justify-content: flex-start;
    overflow: hidden;
  }

  /* 封面页专属样式 */
  .cover-sheet {
    padding: 0;
    justify-content: space-between;
    background: linear-gradient(180deg, #f8fafc 0%, #ffffff 55%, #f1f5f9 100%);
  }
  .cover-top {
    padding: 28mm 20mm 0 20mm;
    text-align: center;
  }
  .cover-kicker {
    display: inline-block;
    padding: 1.8mm 5mm;
    border-radius: 99mm;
    background: #e3edfc;
    color: #1e3a7b;
    font-size: 10pt;
    font-weight: 600;
    letter-spacing: 0.8pt;
  }
  .cover-divider {
    width: 24mm;
    height: 1.1mm;
    background: #1f5fd1;
    margin: 7mm auto 7mm;
    border-radius: 1mm;
  }
  .cover-title {
    font-size: 24pt;
    font-weight: 700;
    color: #14264d;
    letter-spacing: 0.6pt;
    line-height: 1.3;
  }
  .cover-subtitle {
    margin: 4.5mm 0 0 0;
    padding-left: 0;
    border-left: none;
    font-size: 18pt;
    font-weight: 600;
    color: #1f5fd1;
    letter-spacing: 3pt;
  }
  .cover-desc {
    margin: 5mm auto 0;
    max-width: 148mm;
    font-size: 10.2pt;
    color: #475569;
    line-height: 1.65;
  }
  .cover-card {
    margin: 0 20mm;
    background: #ffffff;
    border: 0.3mm solid #cbd5e1;
    border-top: 1mm solid #14264d;
    border-radius: 2mm;
    padding: 5mm 7mm;
    box-shadow: 0 2mm 6mm rgba(20, 38, 77, 0.05);
  }
  .cover-meta-table {
    width: 100%;
    border-collapse: collapse;
    font-size: 9.8pt;
  }
  .cover-meta-table th,
  .cover-meta-table td {
    padding: 2.6mm 2mm;
    border-bottom: 0.2mm solid #e2e8f0;
    text-align: left;
    vertical-align: top;
  }
  .cover-meta-table tr:last-child th,
  .cover-meta-table tr:last-child td {
    border-bottom: none;
  }
  .cover-meta-table th {
    width: 34mm;
    color: #1e3a7b;
    font-weight: 700;
  }
  .cover-meta-table td {
    color: #0f172a;
  }
  .cover-art {
    position: relative;
    width: 100%;
    height: 54mm;
  }
  .cover-art svg {
    width: 100%;
    height: 100%;
    display: block;
  }
  .cover-footer-note {
    position: absolute;
    left: 0;
    right: 0;
    bottom: 4.5mm;
    text-align: center;
    color: rgba(255, 255, 255, 0.88);
    font-size: 9pt;
    letter-spacing: 0.5pt;
  }

  /* 目录页样式 */
  .toc-head {
    margin-bottom: 3mm;
  }
  .toc-head h1 {
    font-size: 16pt;
    color: #14264d;
    text-align: center;
    margin-bottom: 2mm;
    letter-spacing: 2pt;
  }
  .toc-head p {
    font-size: 8.8pt;
    color: #475569;
    line-height: 1.5;
  }
  .toc-list {
    display: flex;
    flex-direction: column;
    gap: 1.05mm;
    flex: 1 1 auto;
  }
  .toc-row {
    display: flex;
    align-items: baseline;
    font-size: 8.8pt;
    color: #334155;
    padding-left: 3.5mm;
  }
  .toc-row--ch {
    font-size: 9.5pt;
    font-weight: 700;
    color: #14264d;
    padding-left: 0;
    margin-top: 1.2mm;
  }
  .toc-label {
    flex-shrink: 0;
    max-width: 164mm;
  }
  .toc-dots {
    flex: 1 1 auto;
    border-bottom: 0.25mm dotted #94a3b8;
    margin: 0 2mm;
    height: 1px;
  }
  .toc-pno {
    font-family: Consolas, "Microsoft YaHei", monospace;
    font-weight: 600;
    color: #1e293b;
    flex-shrink: 0;
  }
  .toc-summary-box {
    margin-top: 2.5mm;
    padding: 2.8mm 3.6mm;
    background: #f1f6fe;
    border-left: 0.9mm solid #1f5fd1;
    border-radius: 1.2mm;
    font-size: 8.4pt;
    color: #1e293b;
    line-height: 1.52;
  }

  /* 正文章节横幅与标题 */
  .ch-banner {
    display: flex;
    align-items: center;
    gap: 2.8mm;
    background: #14264d;
    color: #ffffff;
    padding: 2.2mm 3.8mm;
    border-radius: 1.4mm;
    margin-bottom: 2.8mm;
    flex-shrink: 0;
  }
  .ch-tag {
    background: #ffc83d;
    color: #14264d;
    font-size: 8.6pt;
    font-weight: 700;
    padding: 0.5mm 2.2mm;
    border-radius: 1mm;
    flex-shrink: 0;
  }
  .ch-banner h1 {
    font-size: 12.2pt;
    font-weight: 700;
    letter-spacing: 0.3pt;
  }
  h2 {
    font-size: 10.6pt;
    font-weight: 700;
    color: #14264d;
    margin: 1.6mm 0 1.4mm;
    padding-left: 2.4mm;
    border-left: 0.9mm solid #1f5fd1;
    line-height: 1.32;
  }
  h3 {
    font-size: 9.4pt;
    font-weight: 700;
    color: #1e3a7b;
    margin: 1.6mm 0 1mm;
  }
  .body-p {
    font-size: 9.1pt;
    color: #1e293b;
    text-align: justify;
    margin-bottom: 1.8mm;
    line-height: 1.56;
  }
  .lead-p {
    font-size: 8.55pt;
    color: #334155;
    text-align: justify;
    margin-bottom: 1.4mm;
    line-height: 1.46;
  }
  code {
    font-family: Consolas, monospace;
    font-size: 8.4pt;
    background: #f1f5f9;
    padding: 0.2mm 1.2mm;
    border-radius: 0.8mm;
    color: #0f172a;
  }

  /* 列表与步骤 */
  .step-list {
    list-style: none;
    padding-left: 0;
    font-size: 8.65pt;
    color: #1e293b;
    line-height: 1.48;
  }
  .bullet-list {
    padding-left: 4.5mm;
    font-size: 8.65pt;
    color: #1e293b;
    line-height: 1.48;
  }
  .step-list li, .bullet-list li {
    margin-bottom: 1.05mm;
    text-align: justify;
  }
  .dense-list {
    font-size: 8.95pt;
    line-height: 1.54;
  }
  .dense-list li {
    margin-bottom: 1.35mm;
  }
  .dense-steps {
    list-style: decimal;
    padding-left: 4.5mm;
    font-size: 8.95pt;
    line-height: 1.54;
  }
  .dense-steps li {
    margin-bottom: 1.35mm;
  }

  /* 表格 */
  .spec-table {
    width: 100%;
    border-collapse: collapse;
    font-size: 8.55pt;
    margin: 1.4mm 0 2mm;
  }
  .spec-table th, .spec-table td {
    border: 0.22mm solid #cbd5e1;
    padding: 1.6mm 2.2mm;
    text-align: left;
    vertical-align: top;
    line-height: 1.44;
  }
  .spec-table th {
    background: #eef4fc;
    color: #14264d;
    font-weight: 700;
  }
  .compact-table {
    font-size: 8.25pt;
  }
  .compact-table th, .compact-table td {
    padding: 1.25mm 1.8mm;
    line-height: 1.38;
  }

  /* 移动端双图图文页排版 */
  .dual-text-grid {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 4.2mm;
  }
  .text-col h2 {
    font-size: 9.8pt;
    margin-top: 0.5mm;
  }
  .rule-tip {
    margin: 1.8mm 0 2.4mm;
    padding: 1.8mm 3mm;
    background: #fffbeb;
    border: 0.22mm solid #fde68a;
    border-radius: 1.2mm;
    font-size: 8.35pt;
    color: #78350f;
    line-height: 1.42;
    flex-shrink: 0;
  }
  .fig-dual {
    flex: 1 1 auto;
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 5mm;
    align-items: center;
    min-height: 0;
  }
  .fig-mobile-card {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    height: 100%;
    min-height: 0;
  }
  .img-frame-mobile {
    height: 140mm;
    max-height: calc(100% - 6mm);
    display: flex;
    align-items: center;
    justify-content: center;
    background: #f8fafc;
    border: 0.28mm solid #cbd5e1;
    border-radius: 1.6mm;
    padding: 1mm;
    overflow: hidden;
  }
  .img-frame-mobile img {
    height: 100%;
    width: auto;
    max-width: 100%;
    object-fit: contain;
    display: block;
    border-radius: 1mm;
  }

  /* Web 端单图图文页排版 */
  .sec-head-row {
    display: flex;
    flex-direction: column;
    gap: 1.2mm;
    margin-bottom: 1.4mm;
  }
  .meta-badges {
    display: flex;
    flex-wrap: wrap;
    gap: 2mm;
  }
  .m-badge {
    font-size: 8pt;
    padding: 0.4mm 2.2mm;
    border-radius: 99mm;
    background: #eef4fc;
    color: #1e3a7b;
    border: 0.2mm solid #cbd5e1;
  }
  .web-guide-cols {
    display: grid;
    grid-template-columns: 1.22fr 0.98fr;
    gap: 3.6mm;
    margin-bottom: 2.6mm;
  }
  .guide-box {
    border: 0.22mm solid #dbe3ef;
    border-radius: 1.4mm;
    padding: 2.2mm 3mm;
    background: #ffffff;
  }
  .guide-box--tint {
    background: #f8fafc;
  }
  .guide-box h3 {
    margin-top: 0;
    margin-bottom: 1.2mm;
    font-size: 9pt;
    color: #14264d;
  }
  .fig-web-card {
    flex: 1 1 auto;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    min-height: 0;
  }
  .img-frame-web {
    width: 100%;
    height: 122mm;
    max-height: calc(100% - 6mm);
    display: flex;
    align-items: center;
    justify-content: center;
    background: #f8fafc;
    border: 0.28mm solid #cbd5e1;
    border-radius: 1.6mm;
    padding: 1.2mm;
    overflow: hidden;
  }
  .img-frame-web img {
    width: 100%;
    height: 100%;
    object-fit: contain;
    display: block;
    border-radius: 0.8mm;
  }

  figcaption {
    margin-top: 1.6mm;
    font-size: 8.6pt;
    font-weight: 600;
    color: #1e293b;
    text-align: center;
    flex-shrink: 0;
  }
</style>
</head>
<body>
${pages.join('\n')}
</body>
</html>
`;
}

function main() {
  if (fs.existsSync(LEGACY_PDF)) {
    fs.unlinkSync(LEGACY_PDF);
  }
  fs.mkdirSync(QA_DIR, { recursive: true });
  fs.mkdirSync(DELIVERABLE_DIR, { recursive: true });

  console.log('[copyright:manual] 1/4 使用 Pillow 优化压缩 26 张实拍高清界面截图...');
  const optMap = optimizeScreenshotsWithPillow();

  console.log('[copyright:manual] 2/4 生成 A4 26 页显式分页出版级 HTML...');
  const html = buildManualHtml(optMap);
  fs.writeFileSync(HTML_PATH, html, 'utf8');

  const browser = resolveBrowser();
  const profileDir = path.join(QA_DIR, 'chrome-manual-pdf-profile');
  fs.mkdirSync(profileDir, { recursive: true });
  if (fs.existsSync(OUTPUT_PDF)) {
    fs.unlinkSync(OUTPUT_PDF);
  }

  console.log(`[copyright:manual] 3/4 使用 ${path.basename(browser)} 渲染终版 PDF...`);
  const fileUrl = pathToFileURL(HTML_PATH).href;
  execFileSync(
    browser,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-extensions',
      `--user-data-dir=${profileDir}`,
      '--no-pdf-header-footer',
      `--print-to-pdf=${OUTPUT_PDF}`,
      fileUrl,
    ],
    { cwd: ROOT, stdio: 'pipe' },
  );

  try {
    fs.rmSync(profileDir, { recursive: true, force: true });
  } catch {
    // ignore
  }

  assert.ok(fs.existsSync(OUTPUT_PDF), `未成功输出操作说明书 PDF：${OUTPUT_PDF}`);

  console.log('[copyright:manual] 4/4 执行 PyMuPDF 2026 硬门禁校验与关键页 150 DPI 抽样渲染...');
  execFileSync('python', [path.join(__dirname, 'verify-copyright-manual-pdf.py')], {
    cwd: ROOT,
    stdio: 'inherit',
  });
}

main();
