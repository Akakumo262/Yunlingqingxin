#!/usr/bin/env node
'use strict';

/**
 * 云岭青心心理健康服务小程序软件 V1.0 · 计算机软件著作权源代码鉴别材料提取脚本
 *
 * 规范对齐（中国版权保护中心 ccopyright.com.cn 零补正要求）：
 *   1. 定稿申报口径：软件全称「云岭青心心理健康服务小程序软件」、版本号「V1.0」、简称「云岭青心」；
 *   2. 模块采集顺序：contracts（核心契约定义） -> backend（核心服务与 0001–0018 迁移） -> miniapp（小程序端） -> web（教师与管理工作台收尾）；
 *   3. 严格剔除：node_modules、dist、build、.git、.swc、.temp、测试文件（spec/test）、
 *      contracts/src/mock 目录（合成样例数据）、contracts/src/index.ts（mock 重导出入口）、contracts/tools 目录、
 *      backend/src/config.ts（本地环境与开发态回退密钥样例）、backend/src/infra/store.ts 与 core.controllers.ts（G0 起步脚手架）、
 *      frontend/miniapp/src/pages 下各页面单行 index.config.ts、init-roles.sql、.env 系列、lockfile 及第三方资源；
 *   4. 分页前按安全列宽（<= 88 视觉字符列，ASCII 计 1 列、中文/全角计 2 列）软折行并剔除空行，
 *      再严格按 50 行/页切分前连续 30 页（1,500 视觉行）与后连续 30 页（1,500 视觉行，第 60 页第 50 行精确收尾于最末源文件末尾）；
 *   5. 内置敏感信息、真实个人信息、密钥、私人邮箱、真实 AppID、三方版权头与禁用词扫描器（命中数必须 === 0）。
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
const MAX_VISUAL_COLS = 88;
const SOFTWARE_NAME = '云岭青心心理健康服务小程序软件';
const SOFTWARE_VERSION = 'V1.0';
const SOFTWARE_HEADER = `${SOFTWARE_NAME} ${SOFTWARE_VERSION}`;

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
  'backend/src/config.ts',
  'backend/src/infra/store.ts',
  'backend/src/modules/core.controllers.ts',
]);

const ALLOWED_EXTS = new Set(['.ts', '.tsx', '.sql', '.scss', '.css']);

const SENSITIVE_RULES = [
  { name: 'PRIVATE_KEY_HEADER', regex: /BEGIN\s+(?:RSA\s+|EC\s+|DSA\s+|OPENSSH\s+|PGP\s+)?PRIVATE\s+KEY/i },
  { name: 'API_SECRET_KEY_TOKEN', regex: /\b(?:sk-[A-Za-z0-9_-]{16,}|AKID[A-Za-z0-9]{16,}|ghp_[A-Za-z0-9]{20,})\b/ },
  { name: 'REAL_WECHAT_APPID', regex: /\bwx[0-9a-f]{16}\b/i },
  { name: 'DB_URL_WITH_CREDENTIALS', regex: /\bpostgres(?:ql)?:\/\/[^/\s:@]+:[^@\s]+@/i },
  { name: 'SQL_HARDCODED_ROLE_PASSWORD', regex: /CREATE\s+ROLE\s+\w+[^\n;]*PASSWORD\s+'[^']+'/i },
  {
    name: 'PERSONAL_OR_REAL_EMAIL',
    regex: /[A-Za-z0-9._%+-]+@(?!example\.(?:com|org|edu\.cn)|yunling\.invalid|localhost)[A-Za-z0-9.-]+\.[A-Za-z]{2,}/,
  },
  {
    name: 'CN_ID_CARD_18',
    regex: /\b[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx]\b/,
  },
  {
    name: 'THIRD_PARTY_COPYRIGHT_HEADER',
    regex: /\b(?:Copyright\s*\(c\)|MIT\s+License|Apache\s+License|BSD\s+License|GNU\s+General\s+Public\s+License|All\s+rights\s+reserved)\b/i,
  },
  { name: 'FORBIDDEN_EXTERNAL_BRAND', regex: /学习强国/ },
];

const PDF_EXCERPT_EXTRA_RULES = [
  { name: 'DEMO_SECRET_FALLBACK', regex: /local-development-|change-me|DEMO_PASSWORD|demo123456/i },
  { name: 'DOT_ENV_REFERENCE', regex: /\.env(?:\.local|\.production|\.cloud)?\b/i },
  { name: 'PHONE_11_LITERAL', regex: /(?<![0-9])1[3-9]\d{9}(?![0-9])/ },
  { name: 'SAMPLE_STUDENT_NO', regex: /G\d{10,18}/ },
  { name: 'DEMO_UI_HINT', regex: /演示环境|合成的示例/ },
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
  if (base === 'init-roles.sql') return true;
  if (base === 'package-lock.json' || base === 'yarn.lock' || base === 'pnpm-lock.yaml') return true;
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

function sortWithPriority(files, priorityRels, tailRels = []) {
  const prioMap = new Map(priorityRels.map((r, i) => [r, i]));
  const tailMap = new Map(tailRels.map((r, i) => [r, i]));
  return [...files].sort((a, b) => {
    const ra = normalizeRel(a);
    const rb = normalizeRel(b);
    const ta = tailMap.has(ra) ? tailMap.get(ra) : -1;
    const tb = tailMap.has(rb) ? tailMap.get(rb) : -1;
    if (ta !== -1 || tb !== -1) {
      if (ta !== -1 && tb !== -1) return ta - tb;
      return ta !== -1 ? 1 : -1;
    }
    const pa = prioMap.has(ra) ? prioMap.get(ra) : Number.MAX_SAFE_INTEGER;
    const pb = prioMap.has(rb) ? prioMap.get(rb) : Number.MAX_SAFE_INTEGER;
    if (pa !== pb) return pa - pb;
    return ra.localeCompare(rb);
  });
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
  const baseIndentLen = Math.min(leadingMatch ? leadingMatch[1].length : 0, 14);
  const contIndent = ' '.repeat(Math.min(baseIndentLen + 2, 16));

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
        // Prefer breaking right after delimiter (or at space)
        bestBreakIdx = i + 1;
      }
    }

    let splitIdx = bestBreakIdx > 0 ? bestBreakIdx : maxIdx;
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
    assert.ok(
      stringVisualWidth(seg) <= maxCols,
      `软折行后单行视觉宽度超限：${stringVisualWidth(seg)} > ${maxCols}`,
    );
  }
  return result;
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
        snippet: m[0].slice(0, 32),
      });
    }
  }
  return hits;
}

function paginateSection(entries, sectionLabel, pageOffset = 0) {
  assert.equal(
    entries.length,
    SECTION_LINES,
    `${sectionLabel} 总视觉行数必须精确为 ${SECTION_LINES} 行，实际为 ${entries.length}`,
  );
  const pages = [];
  for (let p = 0; p < PAGES_PER_SECTION; p += 1) {
    const slice = entries.slice(p * LINES_PER_PAGE, (p + 1) * LINES_PER_PAGE);
    assert.equal(
      slice.length,
      LINES_PER_PAGE,
      `${sectionLabel} 第 ${p + 1} 页必须精确为 ${LINES_PER_PAGE} 行（实际 ${slice.length}）`,
    );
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
      lines: slice.map((x) => x.text),
    });
  }
  assert.equal(pages.length, PAGES_PER_SECTION, `${sectionLabel} 页数必须精确为 ${PAGES_PER_SECTION} 页`);
  return pages;
}

function renderPaginatedText(pages, sectionTitle) {
  const blocks = [];
  for (const p of pages) {
    const globalNoStr = String(p.globalPageNumber).padStart(2, '0');
    blocks.push(
      `/* ==================== ${SOFTWARE_HEADER} · ${sectionTitle}（第 ${globalNoStr} 页 共 60 页 · 本页 ${p.lineCount} 行） ==================== */`,
    );
    blocks.push(...p.lines);
  }
  return `${blocks.join('\n')}\n`;
}

function main() {
  // 1. 按契约 -> 后端核心与迁移 -> 小程序端 -> Web 工作台顺序采集纯原创业务源码
  const contractsFiles = sortWithPriority(collectFilesRecursive(path.join(ROOT, 'contracts', 'src')), [
    'contracts/src/enums.ts',
    'contracts/src/routes.ts',
    'contracts/src/dto.ts',
    'contracts/src/dto-more.ts',
    'contracts/src/visual.ts',
    'contracts/src/core.ts',
  ]);

  const backendSrcFiles = sortWithPriority(collectFilesRecursive(path.join(ROOT, 'backend', 'src')), [
    'backend/src/main.ts',
    'backend/src/app.module.ts',
    'backend/src/modules/runtime.controller.ts',
    'backend/src/infra/db.ts',
    'backend/src/infra/runtime.ts',
  ]);

  const backendMigrationFiles = collectFilesRecursive(path.join(ROOT, 'backend', 'migrations')).filter((f) =>
    /^\d{4}_.*\.sql$/.test(path.basename(f)),
  );

  const miniappFiles = sortWithPriority(collectFilesRecursive(path.join(ROOT, 'frontend', 'miniapp', 'src')), [
    'frontend/miniapp/src/app.ts',
    'frontend/miniapp/src/app.config.ts',
    'frontend/miniapp/src/services/transport.ts',
    'frontend/miniapp/src/services/api.ts',
  ]);

  const webFiles = sortWithPriority(
    collectFilesRecursive(path.join(ROOT, 'frontend', 'web', 'src')),
    [
      'frontend/web/src/main.tsx',
      'frontend/web/src/App.tsx',
      'frontend/web/src/pages/Login.tsx',
      'frontend/web/src/pages/Orgs.tsx',
      'frontend/web/src/pages/Exports.tsx',
      'frontend/web/src/layout/menus.tsx',
      'frontend/web/src/api/client.ts',
    ],
    [
      'frontend/web/src/pages/Region.tsx',
      'frontend/web/src/pages/Cases.tsx',
      'frontend/web/src/pages/Workbench.tsx',
    ],
  );

  const moduleGroups = [
    { module: 'contracts', files: contractsFiles },
    { module: 'backend-core', files: backendSrcFiles },
    { module: 'backend-migrations', files: backendMigrationFiles },
    { module: 'frontend-miniapp', files: miniappFiles },
    { module: 'frontend-web', files: webFiles },
  ];

  const logicalEntries = [];
  const wrappedEntries = [];
  const fileManifest = [];
  const leakHits = [];

  for (const group of moduleGroups) {
    for (const fullPath of group.files) {
      const relPath = normalizeRel(fullPath);
      const raw = fs.readFileSync(fullPath, 'utf8').replace(/^\uFEFF/, '');
      const rawLines = raw.split(/\r?\n/);

      let nonBlankCount = 0;
      let wrappedCount = 0;

      for (let idx = 0; idx < rawLines.length; idx += 1) {
        const line = rawLines[idx].replace(/\t/g, '  ').trimEnd();
        if (!line.trim()) continue;
        const hits = scanLineForLeaks(line, relPath, idx + 1, SENSITIVE_RULES);
        if (hits.length > 0) leakHits.push(...hits);

        logicalEntries.push({ module: group.module, file: relPath, rawLineNo: idx + 1, text: line });
        nonBlankCount += 1;

        const segments = wrapLineToVisualWidth(line, MAX_VISUAL_COLS);
        for (const seg of segments) {
          wrappedEntries.push({ module: group.module, file: relPath, rawLineNo: idx + 1, text: seg });
          wrappedCount += 1;
        }
      }

      if (nonBlankCount === 0) continue;

      fileManifest.push({
        module: group.module,
        file: relPath,
        rawLines: rawLines.length,
        nonBlankCodeLines: nonBlankCount,
        wrappedVisualLines: wrappedCount,
      });
    }
  }

  if (leakHits.length > 0) {
    console.error(`[copyright:extract] 敏感信息/三方版权头自检未通过，命中 ${leakHits.length} 处：`);
    for (const h of leakHits.slice(0, 20)) {
      console.error(`  - [${h.rule}] ${h.file}:${h.line} -> ${h.snippet}`);
    }
    process.exit(1);
  }

  assert.ok(
    wrappedEntries.length >= SECTION_LINES * 2,
    `纯原创非空源码总视觉行数需 >= ${SECTION_LINES * 2} 行以分别截取前后 30 页，当前为 ${wrappedEntries.length} 行`,
  );

  const frontEntries = wrappedEntries.slice(0, SECTION_LINES);
  const backEntries = wrappedEntries.slice(wrappedEntries.length - SECTION_LINES);

  // 对最终进入 60 页 PDF 的 3,000 行执行额外严格审查（零开发态回退密钥样例、零 .env 字样、零 11 位号码字面量）
  const excerptHits = [];
  for (const item of [...frontEntries, ...backEntries]) {
    excerptHits.push(...scanLineForLeaks(item.text, item.file, item.rawLineNo, PDF_EXCERPT_EXTRA_RULES));
  }
  if (excerptHits.length > 0) {
    console.error(`[copyright:extract] 60 页鉴别材料摘录额外纯净度审查未通过，命中 ${excerptHits.length} 处：`);
    for (const h of excerptHits.slice(0, 20)) {
      console.error(`  - [${h.rule}] ${h.file}:${h.line} -> ${h.snippet}`);
    }
    process.exit(1);
  }

  const frontPages = paginateSection(frontEntries, '前30页', 0);
  const backPages = paginateSection(backEntries, '后30页', PAGES_PER_SECTION);
  const all60Pages = [...frontPages, ...backPages];
  assert.equal(all60Pages.length, 60, '合并总页数必须严格等于 60 页');

  const lastFileInRepo = fileManifest[fileManifest.length - 1].file;
  assert.equal(
    backEntries[backEntries.length - 1].file,
    lastFileInRepo,
    `第 60 页必须收尾于最后一个原创源文件 (${lastFileInRepo})`,
  );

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
  fs.writeFileSync(
    pages60JsonPath,
    `${JSON.stringify(
      {
        softwareName: SOFTWARE_NAME,
        softwareVersion: SOFTWARE_VERSION,
        softwareHeader: SOFTWARE_HEADER,
        totalPages: 60,
        linesPerPage: LINES_PER_PAGE,
        maxVisualCols: MAX_VISUAL_COLS,
        totalOriginalFiles: fileManifest.length,
        totalValidLines: logicalEntries.length,
        pages: all60Pages,
      },
      null,
      2,
    )}\n`,
    'utf8',
  );

  const frontFilesCovered = [...new Set(frontEntries.map((e) => e.file))];
  const backFilesCovered = [...new Set(backEntries.map((e) => e.file))];
  const totalPureCodeLines = fileManifest.reduce((s, f) => s + f.nonBlankCodeLines, 0);
  assert.equal(totalPureCodeLines, logicalEntries.length, '有效非空总行数核算必须完全一致');

  const summary = {
    softwareName: SOFTWARE_NAME,
    softwareVersion: SOFTWARE_VERSION,
    softwareTitle: SOFTWARE_HEADER,
    generatedAt: new Date().toISOString(),
    totalOriginalFiles: fileManifest.length,
    totalValidLines: totalPureCodeLines,
    totalPureCodeLines,
    totalWrappedVisualLines: wrappedEntries.length,
    linesPerPage: LINES_PER_PAGE,
    maxVisualCols: MAX_VISUAL_COLS,
    frontSection: {
      pages: frontPages.length,
      totalLines: frontEntries.length,
      minLinesPerPage: Math.min(...frontPages.map((p) => p.lineCount)),
      maxLinesPerPage: Math.max(...frontPages.map((p) => p.lineCount)),
      startFile: frontEntries[0].file,
      endFile: frontEntries[frontEntries.length - 1].file,
      filesCovered: frontFilesCovered,
      sha256: crypto.createHash('sha256').update(frontPureContent, 'utf8').digest('hex'),
    },
    backSection: {
      pages: backPages.length,
      totalLines: backEntries.length,
      minLinesPerPage: Math.min(...backPages.map((p) => p.lineCount)),
      maxLinesPerPage: Math.max(...backPages.map((p) => p.lineCount)),
      startFile: backEntries[0].file,
      endFile: backEntries[backEntries.length - 1].file,
      filesCovered: backFilesCovered,
      sha256: crypto.createHash('sha256').update(backPureContent, 'utf8').digest('hex'),
    },
    excludedPatterns: [
      'node_modules/**',
      'dist/**',
      '.git/**',
      '.swc/**',
      '.temp/**',
      '**/*.spec.*',
      '**/*.test.*',
      '**/test/**',
      'contracts/src/mock/**',
      'contracts/src/index.ts',
      'contracts/tools/**',
      'backend/src/config.ts',
      'backend/src/infra/store.ts',
      'backend/src/modules/core.controllers.ts',
      'frontend/miniapp/src/pages/**/index.config.ts',
      'backend/migrations/init-roles.sql',
      '.env*',
      'package-lock.json',
    ],
    securityScan: {
      rulesChecked: [...SENSITIVE_RULES, ...PDF_EXCERPT_EXTRA_RULES].map((r) => r.name),
      sensitiveLeakHits: leakHits.length + excerptHits.length,
      passed: leakHits.length === 0 && excerptHits.length === 0,
    },
    moduleBreakdown: moduleGroups.map((g) => {
      const items = fileManifest.filter((f) => f.module === g.module);
      return {
        module: g.module,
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
    `- 纯原创源码文件总数：**${summary.totalOriginalFiles}** 个`,
    `- 剔除空行后有效源代码总行数（源程序量填报口径）：**${summary.totalValidLines}** 行`,
    `- 安全列宽（<= ${MAX_VISUAL_COLS} 视觉列）软折行后总行数：**${summary.totalWrappedVisualLines}** 行`,
    `- 前 30 页规格：**${summary.frontSection.pages} 页** × **${summary.linesPerPage} 行/页** = **${summary.frontSection.totalLines} 行**（起点：\`${summary.frontSection.startFile}\` -> 终点：\`${summary.frontSection.endFile}\`）`,
    `- 后 30 页规格：**${summary.backSection.pages} 页** × **${summary.linesPerPage} 行/页** = **${summary.backSection.totalLines} 行**（起点：\`${summary.backSection.startFile}\` -> 收尾：\`${summary.backSection.endFile}\`）`,
    `- 敏感词 / 密钥 / 私人邮箱 / 三方版权头扫描命中：**${summary.securityScan.sensitiveLeakHits}** 处（\`PASS\`）`,
    '',
    '## 模块行数分布',
    '',
    '| 模块 | 原创文件数 | 有效非空代码行数 |',
    '| :--- | ---: | ---: |',
    ...summary.moduleBreakdown.map((m) => `| \`${m.module}\` | ${m.fileCount} | ${m.nonBlankLines} |`),
    '',
    '## 前 30 页覆盖模块文件',
    '',
    ...frontFilesCovered.map((f) => `- \`${f}\``),
    '',
    '## 后 30 页覆盖模块文件',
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
        outputDir: normalizeRel(OUT_DIR),
        totalOriginalFiles: summary.totalOriginalFiles,
        totalValidLines: summary.totalValidLines,
        totalWrappedVisualLines: summary.totalWrappedVisualLines,
        maxVisualCols: MAX_VISUAL_COLS,
        front30Pages: {
          pages: summary.frontSection.pages,
          lines: summary.frontSection.totalLines,
          minLinesPerPage: summary.frontSection.minLinesPerPage,
          startFile: summary.frontSection.startFile,
          endFile: summary.frontSection.endFile,
        },
        back30Pages: {
          pages: summary.backSection.pages,
          lines: summary.backSection.totalLines,
          minLinesPerPage: summary.backSection.minLinesPerPage,
          startFile: summary.backSection.startFile,
          endFile: summary.backSection.endFile,
        },
        sensitiveLeakHits: summary.securityScan.sensitiveLeakHits,
      },
      null,
      2,
    ),
  );
}

main();
