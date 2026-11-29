#!/usr/bin/env node
'use strict';

/**
 * 云岭青心心理健康服务小程序软件 V1.0 · 软著源代码鉴别材料终版 60 页 PDF 生成脚本
 *
 * 流程：
 *   1. 调用 scripts/export-copyright-source.cjs 生成经安全列宽（<=88 视觉列）软折行与零泄漏扫描的 60 页数据；
 *   2. 生成精确 A4 定高分页 HTML（Consolas + Microsoft YaHei 等宽清晰混排，每页精确 50 行代码，
 *      页眉「云岭青心心理健康服务小程序软件 V1.0」，页脚「第 N 页 共 60 页」）；
 *   3. 调用本机 Chrome Headless 渲染矢量可选中文本 PDF 至 deliverables/copyright-v1.0/01-源代码-云岭青心心理健康服务小程序软件-V1.0.pdf；
 *   4. 自动运行 scripts/verify-copyright-code-pdf.py 执行 PyMuPDF 硬指标校验并输出第 1/30/31/60 页 150 DPI PNG 供视觉终检。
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
const OUTPUT_PDF = path.join(
  DELIVERABLE_DIR,
  '01-源代码-云岭青心心理健康服务小程序软件-V1.0.pdf',
);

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
  throw new Error('未找到本机 Chrome 或 Edge 可执行文件，可通过环境变量 CHROME_BIN 指定路径');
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
    assert.equal(p.globalPageNumber, pageNo, `页码顺序异常：期望 ${pageNo}，实际 ${p.globalPageNumber}`);
    assert.equal(p.lines.length, 50, `第 ${pageNo} 页代码行数必须精确为 50 行`);
    const linesHtml = p.lines
      .map((line) => `<div class="cl">${escapeHtml(line)}</div>`)
      .join('\n');
    const isLast = pageNo === 60;
    return [
      `<section class="sheet${isLast ? ' last-sheet' : ''}">`,
      `  <header class="hdr">${escapeHtml(data.softwareHeader)}</header>`,
      `  <main class="code-box">`,
      linesHtml,
      `  </main>`,
      `  <footer class="ftr">第 ${pageNo} 页 共 60 页</footer>`,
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
    color: #111827;
    font-family: Consolas, "Microsoft YaHei", "DengXian", monospace;
  }
  .sheet {
    width: 210mm;
    height: 297mm;
    padding: 11mm 14mm 10mm 14mm;
    display: flex;
    flex-direction: column;
    justify-content: space-between;
    overflow: hidden;
    page-break-after: always;
    break-after: page;
  }
  .sheet.last-sheet {
    page-break-after: auto;
    break-after: auto;
  }
  .hdr {
    height: 7.5mm;
    line-height: 6mm;
    font-family: "Microsoft YaHei", Consolas, sans-serif;
    font-size: 9.5pt;
    font-weight: 600;
    color: #1f2937;
    text-align: center;
    border-bottom: 0.3mm solid #94a3b8;
    letter-spacing: 0.2pt;
    flex-shrink: 0;
  }
  .code-box {
    flex: 1 1 auto;
    padding-top: 2.2mm;
    padding-bottom: 1.5mm;
    display: flex;
    flex-direction: column;
    justify-content: flex-start;
    overflow: hidden;
  }
  .cl {
    height: 4.98mm;
    line-height: 4.98mm;
    font-family: Consolas, "Microsoft YaHei", monospace;
    font-size: 8.5pt;
    color: #0f172a;
    white-space: pre;
    overflow: hidden;
  }
  .ftr {
    height: 7mm;
    line-height: 6.5mm;
    font-family: "Microsoft YaHei", Consolas, sans-serif;
    font-size: 9pt;
    color: #334155;
    text-align: center;
    border-top: 0.25mm solid #cbd5e1;
    flex-shrink: 0;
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
  console.log('[copyright:pdf] 1/4 提取并清洗原创业务源代码...');
  execFileSync(process.execPath, [path.join(__dirname, 'export-copyright-source.cjs')], {
    cwd: ROOT,
    stdio: 'inherit',
  });

  const data = JSON.parse(fs.readFileSync(PAGES_JSON, 'utf8'));
  fs.mkdirSync(QA_DIR, { recursive: true });
  fs.mkdirSync(DELIVERABLE_DIR, { recursive: true });

  console.log('[copyright:pdf] 2/4 生成 A4 60 页定高排版 HTML...');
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
    // ignore cleanup lock
  }

  assert.ok(fs.existsSync(OUTPUT_PDF), `PDF 未生成：${OUTPUT_PDF}`);

  console.log('[copyright:pdf] 4/4 执行 PyMuPDF 硬指标核验与抽页 PNG 渲染...');
  execFileSync('python', [path.join(__dirname, 'verify-copyright-code-pdf.py')], {
    cwd: ROOT,
    stdio: 'inherit',
  });
}

main();
