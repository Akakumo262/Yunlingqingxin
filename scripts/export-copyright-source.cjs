#!/usr/bin/env node
'use strict';

/**
 * 云岭青心 · 计算机软件著作权源代码鉴别材料（前 30 页 + 后 30 页）可复现提取脚本
 *
 * 规范对齐（中国版权保护中心 CPCC 代码鉴别材料要求）：
 *   1. 模块采集顺序：contracts（核心契约入口） -> backend（核心服务与 0001–0018 迁移） -> miniapp（小程序端） -> web（教师与治理端收尾）；
 *   2. 严格剔除：node_modules、dist、build、.git、.swc、.temp、*.spec.*、*.test.*、test/、
 *      contracts/src/mock/**（合成样例数据）、contracts/tools/**、init-roles.sql、.env*、lockfile 及第三方资源；
 *   3. 剔除纯空行，确保每页 50 行均为有效非空源代码行（满足 >= 50 行/页硬要求）：
 *      - 前 30 页 = 精确 1,500 行（第 1 页第 1 行起自程序契约与入口模块）；
 *      - 后 30 页 = 精确 1,500 行（第 30 页第 50 行收尾于 Web 主工作台模块末尾）；
 *   4. 内置敏感信息、密钥、私人邮箱、真实 AppID、三方版权头与禁用词自动扫描器（命中数必须 = 0，否则非零退出码阻断）。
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
const SOFTWARE_HEADER = '云岭青心青少年成长学习与资源协同平台 V1.0';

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
  'fixtures',
  'demo-assets',
  'artifacts',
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
    name: 'THIRD_PARTY_COPYRIGHT_HEADER',
    regex: /\b(?:Copyright\s*\(c\)|MIT\s+License|Apache\s+License|BSD\s+License|GNU\s+General\s+Public\s+License|All\s+rights\s+reserved)\b/i,
  },
  { name: 'FORBIDDEN_EXTERNAL_BRAND', regex: /学习强国/ },
];

function normalizeRel(fullPath) {
  return path.relative(ROOT, fullPath).replace(/\\/g, '/');
}

function isExcludedFile(relPath) {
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

function buildCommentBanner(relPath) {
  if (relPath.endsWith('.sql')) return `-- ===== [Module File: ${relPath}] =====`;
  if (relPath.endsWith('.css')) return `/* ===== [Module File: ${relPath}] ===== */`;
  return `// ===== [Module File: ${relPath}] =====`;
}

function scanLineForLeaks(line, relPath, rawLineNo) {
  const hits = [];
  for (const rule of SENSITIVE_RULES) {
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

function paginateSection(entries, sectionLabel) {
  assert.equal(
    entries.length,
    SECTION_LINES,
    `${sectionLabel} 总行数必须精确为 ${SECTION_LINES} 行，实际为 ${entries.length}`,
  );
  const pages = [];
  for (let p = 0; p < PAGES_PER_SECTION; p += 1) {
    const slice = entries.slice(p * LINES_PER_PAGE, (p + 1) * LINES_PER_PAGE);
    assert.ok(
      slice.length >= LINES_PER_PAGE,
      `${sectionLabel} 第 ${p + 1} 页不足 ${LINES_PER_PAGE} 行（实际 ${slice.length}）`,
    );
    for (const item of slice) {
      assert.ok(item.text.trim().length > 0, `${sectionLabel} 第 ${p + 1} 页存在空行`);
    }
    pages.push({
      pageNumber: p + 1,
      lineCount: slice.length,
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
    const pageNoStr = String(p.pageNumber).padStart(2, '0');
    blocks.push(`/* ==================== ${SOFTWARE_HEADER} · ${sectionTitle} 第 ${pageNoStr}/${PAGES_PER_SECTION} 页（本页 ${p.lineCount} 行） ==================== */`);
    blocks.push(...p.lines);
  }
  return `${blocks.join('\n')}\n`;
}

function main() {
  // 1. 按契约 -> 后端核心与迁移 -> 小程序端 -> Web 端顺序组织原创源码
  const contractsFiles = sortWithPriority(collectFilesRecursive(path.join(ROOT, 'contracts', 'src')), [
    'contracts/src/index.ts',
    'contracts/src/core.ts',
    'contracts/src/enums.ts',
    'contracts/src/routes.ts',
    'contracts/src/dto.ts',
    'contracts/src/dto-more.ts',
    'contracts/src/visual.ts',
  ]);

  const backendSrcFiles = sortWithPriority(collectFilesRecursive(path.join(ROOT, 'backend', 'src')), [
    'backend/src/main.ts',
    'backend/src/app.module.ts',
    'backend/src/config.ts',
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

  const allEntries = [];
  const fileManifest = [];
  const leakHits = [];

  for (const group of moduleGroups) {
    for (const fullPath of group.files) {
      const relPath = normalizeRel(fullPath);
      const raw = fs.readFileSync(fullPath, 'utf8').replace(/^\uFEFF/, '');
      const rawLines = raw.split(/\r?\n/);

      let nonBlankCount = 0;
      const fileLines = [];

      for (let idx = 0; idx < rawLines.length; idx += 1) {
        const line = rawLines[idx].replace(/\t/g, '  ').trimEnd();
        if (!line.trim()) continue;
        const hits = scanLineForLeaks(line, relPath, idx + 1);
        if (hits.length > 0) leakHits.push(...hits);
        fileLines.push(line);
        nonBlankCount += 1;
      }

      if (nonBlankCount === 0) continue;

      const banner = buildCommentBanner(relPath);
      allEntries.push({ module: group.module, file: relPath, text: banner });
      for (const l of fileLines) {
        allEntries.push({ module: group.module, file: relPath, text: l });
      }

      fileManifest.push({
        module: group.module,
        file: relPath,
        rawLines: rawLines.length,
        nonBlankCodeLines: nonBlankCount,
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
    allEntries.length >= SECTION_LINES * 2,
    `纯原创非空源码总行数需 >= ${SECTION_LINES * 2} 行以分别截取前后 30 页，当前为 ${allEntries.length} 行`,
  );

  const frontEntries = allEntries.slice(0, SECTION_LINES);
  const backEntries = allEntries.slice(allEntries.length - SECTION_LINES);

  const frontPages = paginateSection(frontEntries, '前30页');
  const backPages = paginateSection(backEntries, '后30页');

  fs.mkdirSync(OUT_DIR, { recursive: true });

  const frontPurePath = path.join(OUT_DIR, 'source-front-30pages.txt');
  const backPurePath = path.join(OUT_DIR, 'source-back-30pages.txt');
  const frontPaginatedPath = path.join(OUT_DIR, 'source-front-30pages.paginated.txt');
  const backPaginatedPath = path.join(OUT_DIR, 'source-back-30pages.paginated.txt');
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

  const summary = {
    softwareTitle: SOFTWARE_HEADER,
    generatedAt: new Date().toISOString(),
    totalOriginalFiles: fileManifest.length,
    totalNonBlankLinesWithHeaders: allEntries.length,
    totalPureCodeLines: fileManifest.reduce((s, f) => s + f.nonBlankCodeLines, 0),
    linesPerPage: LINES_PER_PAGE,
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
      'contracts/tools/**',
      'backend/migrations/init-roles.sql',
      '.env*',
      'package-lock.json',
    ],
    securityScan: {
      rulesChecked: SENSITIVE_RULES.map((r) => r.name),
      sensitiveLeakHits: leakHits.length,
      passed: leakHits.length === 0,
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
    `- 剔除空行后有效总行数：**${summary.totalNonBlankLinesWithHeaders}** 行（其中纯代码行 **${summary.totalPureCodeLines}** 行）`,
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
        outputDir: normalizeRel(OUT_DIR),
        totalOriginalFiles: summary.totalOriginalFiles,
        totalValidLines: summary.totalNonBlankLinesWithHeaders,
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
