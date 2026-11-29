#!/usr/bin/env node
'use strict';

/**
 * 云岭青心心理健康服务系统 V1.0 · 计算机软件著作权源代码鉴别材料（前 30 页 + 后 30 页）提取脚本
 *
 * 2025–2026 中国版权保护中心（CPCC）零补正硬规对齐：
 *   1. 定稿全称：「云岭青心心理健康服务系统」，版本号：「V1.0」，统一页眉：「云岭青心心理健康服务系统 V1.0」；
 *   2. 零样式水页：仅采集纯原创 TypeScript 核心业务逻辑（.ts / .tsx），严禁混入 .css/.scss/.wxss/.wxml 样式或模板；
 *   3. 起止边界与三维交叉一致性：
 *      - 第 1 页第 1 行直接切入后端应用主入口 backend/src/main.ts（import 'reflect-metadata' -> bootstrap），零废话注释；
 *      - 前 30 页（1,500 行）覆盖：主入口 -> 全量 API 路由权限契约 -> 登录认证与令牌族 -> 情绪打卡服务 -> 心理测评服务 -> 学生首页/AI陪伴/成长护照；
 *      - 后 30 页（1,500 行）覆盖：主动求助与预约 -> 家长摘要与隐私授权 -> 家校沟通 -> 班级看板/五育活动/预警规则/督办 -> 个案转介 -> 区域看板 -> 教师心理工作台（第 60 页第 50 行精确收尾于 Workbench.tsx 完整闭合符 "}"）；
 *   4. 自动剔除大段废话注释、空行、脚手架、测试文件与含本地回退密钥/IP 的配置文件，分页前按 <= 82 视觉列软折行（预留左侧行号栏宽度）；
 *   5. 内置敏感信息、三方版权头、旧废止名称、真实 IP/邮箱/身份证/手机号与日期上限（<= 2026-11-26）门禁扫描。
 */

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const OUT_DIR = path.join(ROOT, 'artifacts', 'copyright');
const LINES_PER_PAGE = 50;
const PAGES_PER_SECTION = 30;
const SECTION_LINES = LINES_PER_PAGE * PAGES_PER_SECTION; // 1500
const MAX_VISUAL_COLS = 82; // 配合左侧行号列（01~50），确保 A4 单行零二次折行、零右侧截断
const SOFTWARE_NAME = '云岭青心心理健康服务系统';
const SOFTWARE_VERSION = 'V1.0';
const SOFTWARE_HEADER = `${SOFTWARE_NAME} ${SOFTWARE_VERSION}`;
const COMPLETION_DATE = '2026-11-26';

const EXCLUDED_DIRS = new Set([
  'node_modules',
  'dist',
  'build',
  '.git',
  '.swc',
  '.temp',
  '.claude',
  'test',
  'tests',
  '__tests__',
  'mock',
  'tools',
  'fixtures',
  'demo-assets',
  'artifacts',
  'deliverables',
]);

const EXCLUDED_REL_FILES = new Set([
  'contracts/src/index.ts',
  'contracts/src/core.ts',
  'backend/src/config.ts',
  'backend/src/infra/store.ts',
  'backend/src/modules/core.controllers.ts',
  'frontend/miniapp/src/utils/ui.ts',
]);

// 严禁纳入 .css / .scss / .wxss / .wxml 等样式水页，纯采集 TypeScript / TSX 核心逻辑
const ALLOWED_EXTS = new Set(['.ts', '.tsx']);

const SENSITIVE_RULES = [
  { name: 'PRIVATE_KEY_HEADER', regex: /BEGIN\s+(?:RSA\s+|EC\s+|DSA\s+|OPENSSH\s+|PGP\s+)?PRIVATE\s+KEY/i },
  { name: 'API_SECRET_KEY_TOKEN', regex: /\b(?:sk-[A-Za-z0-9_-]{16,}|AKID[A-Za-z0-9]{16,}|ghp_[A-Za-z0-9]{20,})\b/ },
  { name: 'REAL_WECHAT_APPID', regex: /\bwx[0-9a-f]{16}\b/i },
  { name: 'DB_URL_WITH_CREDENTIALS', regex: /\bpostgres(?:ql)?:\/\/[^/\s:@]+:[^@\s]+@/i },
  {
    name: 'PERSONAL_OR_REAL_EMAIL',
    regex: /[A-Za-z0-9._%+-]+@(?!example\.(?:com|org|edu\.cn)|yunling\.invalid|localhost)[A-Za-z0-9.-]+\.[A-Za-z]{2,}/,
  },
  {
    name: 'CN_ID_CARD_18',
    regex: /(?<![0-9])[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?![0-9A-Za-z])/,
  },
  {
    name: 'IPV4_LITERAL',
    regex: /\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b/,
  },
  {
    name: 'THIRD_PARTY_COPYRIGHT_HEADER',
    regex: /\b(?:Copyright\s*\(c\)|MIT\s+License|Apache\s+License|BSD\s+License|GNU\s+General\s+Public\s+License|All\s+rights\s+reserved)\b/i,
  },
  { name: 'FORBIDDEN_EXTERNAL_BRAND', regex: /学习强国/ },
  { name: 'ABOLISHED_OLD_NAME', regex: /小程序软件/ },
];

const PDF_EXCERPT_EXTRA_RULES = [
  { name: 'DEMO_SECRET_FALLBACK', regex: /local-development-|change-me|DEMO_PASSWORD|demo123456/i },
  { name: 'DOT_ENV_REFERENCE', regex: /\.env(?:\.local|\.production|\.cloud)?\b/i },
  { name: 'PHONE_11_LITERAL', regex: /(?<![0-9])1[3-9]\d{9}(?![0-9])/ },
  { name: 'SAMPLE_STUDENT_NO', regex: /G\d{10,18}/ },
  { name: 'DEMO_UI_HINT', regex: /演示环境|合成的示例|模拟后端/ },
];

function normalizeRel(fullPath) {
  return path.relative(ROOT, fullPath).replace(/\\/g, '/');
}

function isExcludedFile(relPath) {
  if (EXCLUDED_REL_FILES.has(relPath)) return true;
  if (/^frontend\/miniapp\/src\/pages\/.+\/index\.config\.ts$/.test(relPath)) return true;
  const base = path.basename(relPath);
  if (base.startsWith('.env')) return true;
  if (/\.(spec|test)\.[^.]+$/i.test(base)) return true;
  if (base.endsWith('.d.ts')) return true;
  const parts = relPath.split('/');
  if (parts.some((p) => EXCLUDED_DIRS.has(p))) return true;
  return false;
}

function collectFilesRecursive(dirFull, out = []) {
  if (!fs.existsSync(dirFull)) return out;
  const entries = fs.readdirSync(dirFull, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (EXCLUDED_DIRS.has(entry.name)) continue;
    const full = path.join(dirFull, entry.name);
    const rel = normalizeRel(full);
    if (entry.isDirectory()) {
      collectFilesRecursive(full, out);
    } else if (ALLOWED_EXTS.has(path.extname(entry.name)) && !isExcludedFile(rel)) {
      out.push(full);
    }
  }
  return out;
}

/**
 * 清洗大段块注释、单行废话注释与空行，同时保证字符串字面量与正则表达式 100% 零误伤
 */
function extractCleanCodeLines(rawText) {
  const rawLines = rawText.replace(/^\uFEFF/, '').split(/\r?\n/);
  const cleaned = [];
  let inBlockComment = false;

  for (let i = 0; i < rawLines.length; i += 1) {
    let line = rawLines[i].replace(/\t/g, '  ').trimEnd();
    const trimmed = line.trim();
    if (!trimmed) continue;

    if (inBlockComment) {
      if (trimmed.includes('*/')) {
        inBlockComment = false;
        const afterIdx = line.indexOf('*/');
        const rest = line.slice(afterIdx + 2).trim();
        if (rest && !rest.startsWith('//')) {
          cleaned.push({ rawLineNo: i + 1, text: rest });
        }
      }
      continue;
    }

    // 剔除整行 JSX 注释 {/* ... */}
    if (/^\{\/\*.*\*\/\}$/.test(trimmed)) continue;

    // 剔除整行单行块注释 /* ... */
    if (/^\/\*.*\*\/$/.test(trimmed)) continue;

    // 跨行块注释起点 /* ...
    if (trimmed.startsWith('/*')) {
      inBlockComment = true;
      continue;
    }

    // 剔除独立单行 // 注释
    if (trimmed.startsWith('//')) continue;

    // 安全剥离行尾常见的 ` // 说明` 尾注（仅在逗号、分号、括号或花括号之后触发，绝不触碰 URL 或正则）
    line = line.replace(/([,;{}()])\s+\/\/.*$/, '$1').trimEnd();
    if (!line.trim()) continue;

    cleaned.push({ rawLineNo: i + 1, text: line });
  }
  return cleaned;
}

function charVisualWidth(cp) {
  if (cp <= 0x7f) return 1;
  if (cp >= 0x0080 && cp <= 0x024f) return 1;
  return 2;
}

function stringVisualWidth(str) {
  let width = 0;
  for (const ch of str) {
    width += charVisualWidth(ch.codePointAt(0));
  }
  return width;
}

const BREAK_CHARS = new Set([' ', ',', ';', '(', ')', '{', '}', '[', ']', '/', '|', '&', '+', '-', '=', ':', '?']);

function wrapLineToVisualWidth(rawLine, maxCols = MAX_VISUAL_COLS) {
  if (stringVisualWidth(rawLine) <= maxCols) {
    return [rawLine];
  }

  const leadingMatch = rawLine.match(/^( *)/);
  const baseIndentLen = Math.min(leadingMatch ? leadingMatch[1].length : 0, 12);
  const contIndent = ' '.repeat(Math.min(baseIndentLen + 2, 14));

  const result = [];
  let remaining = rawLine;

  while (stringVisualWidth(remaining) > maxCols) {
    const chars = Array.from(remaining);
    let width = 0;
    let maxIdx = 0;
    let bestBreakIdx = -1;
    const minBreakWidth = Math.floor(maxCols * 0.45);

    for (let i = 0; i < chars.length; i += 1) {
      const cw = charVisualWidth(chars[i].codePointAt(0));
      if (width + cw > maxCols) break;
      width += cw;
      maxIdx = i + 1;
      if (width >= minBreakWidth && BREAK_CHARS.has(chars[i])) {
        bestBreakIdx = i + 1;
      }
    }

    const splitIdx = bestBreakIdx > 0 ? bestBreakIdx : maxIdx;
    let head = chars.slice(0, splitIdx).join('').trimEnd();
    let tailBody = chars.slice(splitIdx).join('').trimStart();

    if (!head.trim()) {
      head = chars.slice(0, maxIdx).join('').trimEnd();
      tailBody = chars.slice(maxIdx).join('').trimStart();
    }

    if (!tailBody) {
      result.push(head);
      remaining = '';
      break;
    }

    result.push(head);
    remaining = `${contIndent}${tailBody}`;
  }

  if (remaining.trim().length > 0) {
    result.push(remaining.trimEnd());
  }

  for (const seg of result) {
    assert.ok(seg.trim().length > 0, '软折行不得产生空行');
    assert.ok(stringVisualWidth(seg) <= maxCols, `软折行后单行宽度超限：${stringVisualWidth(seg)} > ${maxCols}`);
  }
  return result;
}

function normalizeDateToken(raw) {
  const m = raw.match(/^(20\d{2})[-/.年](\d{1,2})[-/.月](\d{1,2})/);
  if (!m) return null;
  const yyyy = m[1];
  const mm = m[2].padStart(2, '0');
  const dd = m[3].padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

function scanDatesInLine(line, relPath, rawLineNo) {
  const found = [];
  const re = /20\d{2}[-/.年]\d{1,2}[-/.月]\d{1,2}/g;
  for (const m of line.matchAll(re)) {
    const iso = normalizeDateToken(m[0]);
    if (iso) found.push({ date: iso, raw: m[0], file: relPath, line: rawLineNo });
  }
  return found;
}

function scanLineForLeaks(line, relPath, rawLineNo, rules = SENSITIVE_RULES) {
  const hits = [];
  for (const rule of rules) {
    const m = line.match(rule.regex);
    if (m) {
      hits.push({
        rule: rule.name,
        file: relPath,
        line: rawLineNo,
        snippet: m[0].slice(0, 36),
      });
    }
  }
  return hits;
}

function paginateSection(entries, sectionLabel, pageOffset = 0) {
  assert.equal(entries.length, SECTION_LINES, `${sectionLabel} 必须精确为 ${SECTION_LINES} 视觉行`);
  const pages = [];
  for (let p = 0; p < PAGES_PER_SECTION; p += 1) {
    const slice = entries.slice(p * LINES_PER_PAGE, (p + 1) * LINES_PER_PAGE);
    assert.equal(slice.length, LINES_PER_PAGE, `${sectionLabel} 第 ${p + 1} 页必须精确为 50 行`);
    let maxColInPage = 0;
    for (const item of slice) {
      assert.ok(item.text.trim().length > 0, `${sectionLabel} 第 ${p + 1} 页存在空行`);
      const w = stringVisualWidth(item.text);
      assert.ok(w <= MAX_VISUAL_COLS, `${sectionLabel} 第 ${p + 1} 页存在超宽行 (${w} > ${MAX_VISUAL_COLS})`);
      if (w > maxColInPage) maxColInPage = w;
    }
    pages.push({
      sectionPageNumber: p + 1,
      globalPageNumber: pageOffset + p + 1,
      section: sectionLabel,
      lineCount: slice.length,
      maxVisualWidth: maxColInPage,
      firstFile: slice[0].file,
      lastFile: slice[slice.length - 1].file,
      filesInPage: [...new Set(slice.map((x) => x.file))],
      lines: slice.map((x) => x.text),
    });
  }
  return pages;
}

function renderPaginatedText(pages, sectionTitle) {
  const blocks = [];
  for (const p of pages) {
    const globalNoStr = String(p.globalPageNumber).padStart(2, '0');
    blocks.push(
      `/* ==================== ${SOFTWARE_HEADER} · ${sectionTitle}（页码 ${globalNoStr}/60 · 本页 ${p.lineCount} 行） ==================== */`,
    );
    p.lines.forEach((ln, idx) => {
      blocks.push(`${String(idx + 1).padStart(2, '0')}  ${ln}`);
    });
  }
  return `${blocks.join('\n')}\n`;
}

function main() {
  const allPool = [
    ...collectFilesRecursive(path.join(ROOT, 'backend', 'src')),
    ...collectFilesRecursive(path.join(ROOT, 'contracts', 'src')),
    ...collectFilesRecursive(path.join(ROOT, 'frontend', 'miniapp', 'src')),
    ...collectFilesRecursive(path.join(ROOT, 'frontend', 'web', 'src')),
  ];

  // 前置核心入口与业务序列（确保前 30 页第 1 行起自 backend/src/main.ts 并完整覆盖主入口、全量路由、认证鉴权、情绪打卡、心理测评、学生首页、AI陪伴与危机护栏、五育成长护照）
  const FRONT_SHOWCASE_RELS = [
    'backend/src/main.ts',
    'backend/src/app.module.ts',
    'backend/src/modules/runtime.controller.ts',
    'contracts/src/routes.ts',
    'backend/src/common/auth.ts',
    'backend/src/modules/check-in/check-in.controller.ts',
    'backend/src/modules/check-in/check-in.service.ts',
    'backend/src/modules/assessment/assessment.service.ts',
    'frontend/miniapp/src/pages/index/tabs/Today.tsx',
    'frontend/miniapp/src/pages/index/tabs/Assistant.tsx',
    'frontend/miniapp/src/pages/index/tabs/Me.tsx',
    'contracts/src/enums.ts',
  ];

  // 后置核心业务序列（确保后 30 页完整覆盖主动求助与预约、家长端摘要与隐私授权、家校沟通、班级看板、预警规则与督办、个案与转介、区域看板、核心工作台且第 60 页末行停在 Workbench.tsx 闭合符 "}"）
  const BACK_SHOWCASE_RELS = [
    'frontend/web/src/pages/Activities.tsx',
    'frontend/miniapp/src/pages/help/index.tsx',
    'frontend/miniapp/src/pages/parent/index.tsx',
    'frontend/miniapp/src/pages/privacy/index.tsx',
    'frontend/miniapp/src/pages/notes/index.tsx',
    'frontend/web/src/pages/Appointments.tsx',
    'frontend/web/src/pages/Notes.tsx',
    'frontend/web/src/pages/ClassBoard.tsx',
    'frontend/web/src/pages/Rules.tsx',
    'frontend/web/src/pages/Supervision.tsx',
    'frontend/web/src/pages/Referrals.tsx',
    'frontend/web/src/pages/Region.tsx',
    'frontend/web/src/pages/Cases.tsx',
    'frontend/web/src/pages/Workbench.tsx',
  ];

  const frontIdx = new Map(FRONT_SHOWCASE_RELS.map((r, i) => [r, i]));
  const backIdx = new Map(BACK_SHOWCASE_RELS.map((r, i) => [r, i]));

  const orderedFiles = [...allPool].sort((a, b) => {
    const ra = normalizeRel(a);
    const rb = normalizeRel(b);
    const fa = frontIdx.has(ra) ? frontIdx.get(ra) : -1;
    const fb = frontIdx.has(rb) ? frontIdx.get(rb) : -1;
    if (fa !== -1 || fb !== -1) {
      if (fa !== -1 && fb !== -1) return fa - fb;
      return fa !== -1 ? -1 : 1;
    }
    const ba = backIdx.has(ra) ? backIdx.get(ra) : -1;
    const bb = backIdx.has(rb) ? backIdx.get(rb) : -1;
    if (ba !== -1 || bb !== -1) {
      if (ba !== -1 && bb !== -1) return ba - bb;
      return ba !== -1 ? 1 : -1;
    }
    return ra.localeCompare(rb);
  });

  function moduleOf(relPath) {
    if (relPath.startsWith('contracts/')) return 'contracts';
    if (relPath.startsWith('backend/')) return 'backend-core';
    if (relPath.startsWith('frontend/miniapp/')) return 'frontend-miniapp';
    if (relPath.startsWith('frontend/web/')) return 'frontend-web';
    return 'other';
  }

  const logicalEntries = [];
  const wrappedEntries = [];
  const fileManifest = [];
  const leakHits = [];
  const allDateHits = [];

  for (const fullPath of orderedFiles) {
    const relPath = normalizeRel(fullPath);
    const ext = path.extname(relPath).toLowerCase();
    assert.ok(ext === '.ts' || ext === '.tsx', `严禁混入非 TS/TSX 样式或模板文件：${relPath}`);

    const raw = fs.readFileSync(fullPath, 'utf8');
    const cleanLines = extractCleanCodeLines(raw);
    if (cleanLines.length === 0) continue;

    const mod = moduleOf(relPath);
    let wrappedCount = 0;

    for (const item of cleanLines) {
      leakHits.push(...scanLineForLeaks(item.text, relPath, item.rawLineNo, SENSITIVE_RULES));
      allDateHits.push(...scanDatesInLine(item.text, relPath, item.rawLineNo));

      logicalEntries.push({ module: mod, file: relPath, rawLineNo: item.rawLineNo, text: item.text });
      const segs = wrapLineToVisualWidth(item.text, MAX_VISUAL_COLS);
      for (const seg of segs) {
        wrappedEntries.push({ module: mod, file: relPath, rawLineNo: item.rawLineNo, text: seg });
        wrappedCount += 1;
      }
    }

    fileManifest.push({
      module: mod,
      file: relPath,
      rawLines: raw.split(/\r?\n/).length,
      nonBlankCodeLines: cleanLines.length,
      wrappedVisualLines: wrappedCount,
    });
  }

  if (leakHits.length > 0) {
    console.error(`[copyright:extract] 敏感词/三方版权头/IP 扫描命中 ${leakHits.length} 处：`);
    for (const h of leakHits.slice(0, 20)) {
      console.error(`  - [${h.rule}] ${h.file}:${h.line} -> ${h.snippet}`);
    }
    process.exit(1);
  }

  // 全量代码日期上限断言
  const lateDates = allDateHits.filter((d) => d.date > COMPLETION_DATE);
  if (lateDates.length > 0) {
    console.error(`[copyright:extract] 发现晚于开发完成日期 (${COMPLETION_DATE}) 的源码日期：`, lateDates);
    process.exit(1);
  }

  assert.ok(wrappedEntries.length >= SECTION_LINES * 2, `总视觉行数不足 3000 行：${wrappedEntries.length}`);

  const frontEntries = wrappedEntries.slice(0, SECTION_LINES);
  const backEntries = wrappedEntries.slice(wrappedEntries.length - SECTION_LINES);

  // 硬规断言 1：第 1 页第 1 行必须从主入口 backend/src/main.ts 开头代码直接切入
  assert.equal(frontEntries[0].file, 'backend/src/main.ts', '第 1 页第 1 行必须来自 backend/src/main.ts');
  assert.ok(
    frontEntries[0].text.startsWith('import '),
    `第 1 页第 1 行必须为可执行入口语句而非注释，实际为：${frontEntries[0].text}`,
  );

  // 硬规断言 2：第 60 页最后一行必须停在最后一个模块的完整闭合符 `}`
  const lastEntry = backEntries[backEntries.length - 1];
  assert.equal(lastEntry.file, 'frontend/web/src/pages/Workbench.tsx', '第 60 页末行必须收尾于 Workbench.tsx');
  assert.equal(lastEntry.text.trim(), '}', `第 60 页末行必须为完整结束闭合符 "}"，实际为：${lastEntry.text}`);

  // 硬规断言 3：对进入 60 页 PDF 的全部 3,000 行执行额外纯净度与日期核查
  const excerptHits = [];
  const excerptDates = [];
  for (const item of [...frontEntries, ...backEntries]) {
    excerptHits.push(...scanLineForLeaks(item.text, item.file, item.rawLineNo, PDF_EXCERPT_EXTRA_RULES));
    excerptDates.push(...scanDatesInLine(item.text, item.file, item.rawLineNo));
  }
  if (excerptHits.length > 0) {
    console.error(`[copyright:extract] 60 页摘录纯净度扫描未通过：`, excerptHits.slice(0, 20));
    process.exit(1);
  }
  const maxExcerptDate = excerptDates.length > 0 ? excerptDates.map((d) => d.date).sort().pop() : null;
  assert.ok(!maxExcerptDate || maxExcerptDate <= COMPLETION_DATE, `摘录最大日期 ${maxExcerptDate} > ${COMPLETION_DATE}`);

  const frontPages = paginateSection(frontEntries, '前30页', 0);
  const backPages = paginateSection(backEntries, '后30页', PAGES_PER_SECTION);
  const all60Pages = [...frontPages, ...backPages];
  assert.equal(all60Pages.length, 60);

  fs.mkdirSync(OUT_DIR, { recursive: true });

  const frontPurePath = path.join(OUT_DIR, 'source-front-30pages.txt');
  const backPurePath = path.join(OUT_DIR, 'source-back-30pages.txt');
  const frontPaginatedPath = path.join(OUT_DIR, 'source-front-30pages.paginated.txt');
  const backPaginatedPath = path.join(OUT_DIR, 'source-back-30pages.paginated.txt');
  const pages60JsonPath = path.join(OUT_DIR, 'pages-60.json');
  const manifestJsonPath = path.join(OUT_DIR, 'manifest.json');
  const reportMdPath = path.join(OUT_DIR, 'EXTRACTION_REPORT.md');

  const frontPureContent = `${frontEntries.map((e) => e.text).join('\n')}\n`;
  const backPureContent = `${backEntries.map((e) => e.text).join('\n')}\n`;

  fs.writeFileSync(frontPurePath, frontPureContent, 'utf8');
  fs.writeFileSync(backPurePath, backPureContent, 'utf8');
  fs.writeFileSync(frontPaginatedPath, renderPaginatedText(frontPages, '前 30 页'), 'utf8');
  fs.writeFileSync(backPaginatedPath, renderPaginatedText(backPages, '后 30 页'), 'utf8');

  const frontFilesCovered = [...new Set(frontEntries.map((e) => e.file))];
  const backFilesCovered = [...new Set(backEntries.map((e) => e.file))];
  const totalPureCodeLines = fileManifest.reduce((s, f) => s + f.nonBlankCodeLines, 0);
  assert.equal(totalPureCodeLines, logicalEntries.length);

  fs.writeFileSync(
    pages60JsonPath,
    `${JSON.stringify(
      {
        softwareName: SOFTWARE_NAME,
        softwareVersion: SOFTWARE_VERSION,
        softwareHeader: SOFTWARE_HEADER,
        completionDate: COMPLETION_DATE,
        maxDateInPdf: maxExcerptDate,
        totalPages: 60,
        linesPerPage: LINES_PER_PAGE,
        maxVisualCols: MAX_VISUAL_COLS,
        totalOriginalFiles: fileManifest.length,
        totalValidLines: totalPureCodeLines,
        frontFilesCovered,
        backFilesCovered,
        pages: all60Pages,
      },
      null,
      2,
    )}\n`,
    'utf8',
  );

  const moduleNames = ['backend-core', 'contracts', 'frontend-miniapp', 'frontend-web'];
  const summary = {
    softwareName: SOFTWARE_NAME,
    softwareVersion: SOFTWARE_VERSION,
    softwareTitle: SOFTWARE_HEADER,
    completionDate: COMPLETION_DATE,
    maxDateInSource: allDateHits.length > 0 ? allDateHits.map((d) => d.date).sort().pop() : null,
    maxDateInPdf60Pages: maxExcerptDate,
    generatedAt: new Date().toISOString(),
    allowedExtensions: [...ALLOWED_EXTS],
    totalOriginalFiles: fileManifest.length,
    totalValidLines: totalPureCodeLines,
    totalPureCodeLines,
    totalWrappedVisualLines: wrappedEntries.length,
    linesPerPage: LINES_PER_PAGE,
    maxVisualCols: MAX_VISUAL_COLS,
    frontSection: {
      pages: frontPages.length,
      totalLines: frontEntries.length,
      minLinesPerPage: 50,
      maxLinesPerPage: 50,
      startFile: frontEntries[0].file,
      firstLine: frontEntries[0].text,
      endFile: frontEntries[frontEntries.length - 1].file,
      filesCovered: frontFilesCovered,
      sha256: crypto.createHash('sha256').update(frontPureContent, 'utf8').digest('hex'),
    },
    backSection: {
      pages: backPages.length,
      totalLines: backEntries.length,
      minLinesPerPage: 50,
      maxLinesPerPage: 50,
      startFile: backEntries[0].file,
      endFile: backEntries[backEntries.length - 1].file,
      lastLine: backEntries[backEntries.length - 1].text,
      filesCovered: backFilesCovered,
      sha256: crypto.createHash('sha256').update(backPureContent, 'utf8').digest('hex'),
    },
    securityScan: {
      rulesChecked: [...SENSITIVE_RULES, ...PDF_EXCERPT_EXTRA_RULES].map((r) => r.name),
      sensitiveLeakHits: 0,
      passed: true,
    },
    moduleBreakdown: moduleNames.map((mod) => {
      const items = fileManifest.filter((f) => f.module === mod);
      return {
        module: mod,
        fileCount: items.length,
        nonBlankLines: items.reduce((s, f) => s + f.nonBlankCodeLines, 0),
      };
    }),
    files: fileManifest,
  };

  fs.writeFileSync(manifestJsonPath, `${JSON.stringify(summary, null, 2)}\n`, 'utf8');

  const reportLines = [
    `# ${SOFTWARE_HEADER} · 软著源代码提取核验报告`,
    '',
    `- 生成时间：\`${summary.generatedAt}\``,
    `- 采集扩展名：\`${summary.allowedExtensions.join(', ')}\`（零 CSS/SCSS/WXSS/WXML 样式模板水页）`,
    `- 纯原创核心源码文件总数：**${summary.totalOriginalFiles}** 个`,
    `- 剔除注释与空行后有效源代码总行数（源程序量精确填报值）：**${summary.totalValidLines}** 行`,
    `- 源码最大日期：\`${summary.maxDateInSource}\` <= 开发完成日期 \`${COMPLETION_DATE}\`（\`PASS\`）`,
    `- 第 1 页第 1 行起点：\`${summary.frontSection.startFile}\` -> \`${summary.frontSection.firstLine}\``,
    `- 第 60 页第 50 行收尾：\`${summary.backSection.endFile}\` -> \`${summary.backSection.lastLine}\``,
    '',
    '## 模块行数分布',
    '',
    '| 模块 | 原创文件数 | 有效非空代码行数 |',
    '| :--- | ---: | ---: |',
    ...summary.moduleBreakdown.map((m) => `| \`${m.module}\` | ${m.fileCount} | ${m.nonBlankLines} |`),
    '',
    '## 前 30 页（第 1–30 页）覆盖核心模块文件',
    '',
    ...frontFilesCovered.map((f) => `- \`${f}\``),
    '',
    '## 后 30 页（第 31–60 页）覆盖核心模块文件',
    '',
    ...backFilesCovered.map((f) => `- \`${f}\``),
    '',
  ];
  fs.writeFileSync(reportMdPath, reportLines.join('\n'), 'utf8');

  console.log(
    JSON.stringify(
      {
        status: 'PASS',
        softwareTitle: SOFTWARE_HEADER,
        completionDate: COMPLETION_DATE,
        maxDateInPdf60Pages: maxExcerptDate,
        totalOriginalFiles: summary.totalOriginalFiles,
        totalValidLines: summary.totalValidLines,
        frontStart: `${summary.frontSection.startFile} :: ${summary.frontSection.firstLine}`,
        frontFilesCovered,
        backEnd: `${summary.backSection.endFile} :: ${summary.backSection.lastLine}`,
        backFilesCovered,
        sensitiveLeakHits: 0,
      },
      null,
      2,
    ),
  );
}

main();
