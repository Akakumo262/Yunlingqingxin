#!/usr/bin/env node
'use strict';

/**
 * 云岭青心心理健康服务系统 V1.0 · 软著源代码鉴别材料终版 60 页 PDF 生成脚本
 *
 * 2025–2026 版权中心排版规范：
 *   1. 页眉左侧：严格打印「云岭青心心理健康服务系统 V1.0」；
 *   2. 页眉右上角：严格打印连续页码「1」~「60」；
 *   3. 正文左侧带清晰等宽行号「01」~「50」，右侧为 Consolas + Microsoft YaHei 等宽业务代码；
 *   4. 输出新文件名：deliverables/copyright-v1.0/01-源代码-云岭青心心理健康服务系统-V1.0.pdf（自动清理废止旧文件）。
 */

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const ROOT = path.resolve(__dirname, '..');
const PAGES_JSON = path.join(ROOT, 'artifacts', 'copyright', 'pages-60.json');
const QA_DIR = path.join(ROOT, 'artifacts', 'copyright-v1.0-qa');
const HTML_PATH = path.join(QA_DIR, 'source-code-60pages.html');
const DELIVERABLE_DIR = path.join(ROOT, 'deliverables', 'copyright-v1.0');
const OUTPUT_PDF = path.join(DELIVERABLE_DIR, '01-源代码-云岭青心心理健康服务系统-V1.0.pdf');
const LEGACY_PDF = path.join(DELIVERABLE_DIR, '01-源代码-云岭青心心理健康服务小程序软件-V1.0.pdf');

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

function escapeHtml(str) {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function buildHtml(data) {
  assert.equal(data.pages.length, 60, '输入分页数据必须精确包含 60 页');
  const pageSections = data.pages.map((p, idx) => {
    const pageNo = idx + 1;
    assert.equal(p.globalPageNumber, pageNo);
    assert.equal(p.lines.length, 50, `第 ${pageNo} 页代码行数必须精确为 50 行`);
    const linesHtml = p.lines
      .map((line, lineIdx) => {
        const lnStr = String(lineIdx + 1).padStart(2, '0');
        return `<div class="row"><span class="ln">${lnStr}</span><span class="ct">${escapeHtml(line)}</span></div>`;
      })
      .join('\n');
    const isLast = pageNo === 60;
    return [
      `<section class="sheet${isLast ? ' last-sheet' : ''}">`,
      `  <header class="hdr">`,
      `    <span class="hdr-title">${escapeHtml(data.softwareHeader)}</span>`,
      `    <span class="hdr-pno">${pageNo}</span>`,
      `  </header>`,
      `  <main class="code-box">`,
      linesHtml,
      `  </main>`,
      `</section>`,
    ].join('\n');
  });

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<title>${escapeHtml(data.softwareHeader)} - 源代码鉴别材料</title>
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
    font-family: Consolas, "Microsoft YaHei", monospace;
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
  }
  .sheet.last-sheet {
    page-break-after: auto;
    break-after: auto;
  }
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
  .code-box {
    flex: 1 1 auto;
    padding-top: 2.5mm;
    display: flex;
    flex-direction: column;
    justify-content: flex-start;
    overflow: hidden;
  }
  .row {
    height: 5.22mm;
    line-height: 5.22mm;
    display: flex;
    flex-direction: row;
    align-items: baseline;
    overflow: hidden;
  }
  .ln {
    width: 7.5mm;
    padding-right: 2.2mm;
    margin-right: 2.5mm;
    text-align: right;
    font-family: Consolas, monospace;
    font-size: 8pt;
    color: #64748b;
    border-right: 0.2mm solid #cbd5e1;
    flex-shrink: 0;
    user-select: none;
  }
  .ct {
    font-family: Consolas, "Microsoft YaHei", monospace;
    font-size: 8.5pt;
    color: #0f172a;
    white-space: pre;
    overflow: hidden;
  }
</style>
</head>
<body>
${pageSections.join('\n')}
</body>
</html>
`;
}

function main() {
  if (fs.existsSync(LEGACY_PDF)) {
    fs.unlinkSync(LEGACY_PDF);
    console.log('[copyright:pdf] 已删除废止旧文件名 PDF');
  }

  console.log('[copyright:pdf] 1/4 提取并清洗原创 TypeScript 核心源代码...');
  execFileSync(process.execPath, [path.join(__dirname, 'export-copyright-source.cjs')], {
    cwd: ROOT,
    stdio: 'inherit',
  });

  const data = JSON.parse(fs.readFileSync(PAGES_JSON, 'utf8'));
  fs.mkdirSync(QA_DIR, { recursive: true });
  fs.mkdirSync(DELIVERABLE_DIR, { recursive: true });

  console.log('[copyright:pdf] 2/4 生成带左侧行号与右上角连续页码的 A4 60 页 HTML...');
  const html = buildHtml(data);
  fs.writeFileSync(HTML_PATH, html, 'utf8');

  const browser = resolveBrowser();
  const profileDir = path.join(QA_DIR, 'chrome-headless-profile');
  fs.mkdirSync(profileDir, { recursive: true });
  if (fs.existsSync(OUTPUT_PDF)) {
    fs.unlinkSync(OUTPUT_PDF);
  }

  console.log(`[copyright:pdf] 3/4 使用 ${path.basename(browser)} 渲染矢量 PDF...`);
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

  assert.ok(fs.existsSync(OUTPUT_PDF), `PDF 未生成：${OUTPUT_PDF}`);

  console.log('[copyright:pdf] 4/4 执行 PyMuPDF 2026 硬规全量校验与抽页 PNG 渲染...');
  execFileSync('python', [path.join(__dirname, 'verify-copyright-code-pdf.py')], {
    cwd: ROOT,
    stdio: 'inherit',
  });
}

main();
