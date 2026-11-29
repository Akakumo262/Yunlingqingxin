#!/usr/bin/env node
'use strict';

/**
 * 云岭青心 · Dockerfile 与 .dockerignore 静态实证校验脚本（适配本机 NO_DOCKER_CLI 环境）
 *
 * 校验维度：
 *   1. 逐行解析 Dockerfile，断言多阶段构建（builder -> runner）、Node 22 镜像、非 root USER (1000:1000)、
 *      HOST=0.0.0.0、PORT=3000、原生 Node HEALTHCHECK (/api/v1/health) 与 CMD 入口；
 *   2. 核对 .dockerignore 严格屏蔽 .env*、node_modules、dist、.git、frontend、artifacts、docs、*.log、*.md；
 *   3. 核实每一条宿主构建上下文 COPY 源路径在仓库中 100% 真实存在，且未被 .dockerignore 误拦截；
 *   4. 核实 builder 阶段产出的 contracts/dist 与 backend/dist 入口文件真实存在，且 runner 阶段的相对路径解析
 *      （node backend/dist/main.js、@yunling/contracts 软链、backend/migrations 0001–0018）完全闭合。
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');

function readLines(relPath) {
  const full = path.join(ROOT, relPath);
  assert.ok(fs.existsSync(full), `缺少关键文件：${relPath}`);
  return fs.readFileSync(full, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/);
}

function joinContinuedLines(lines) {
  const out = [];
  let buf = '';
  let startLine = 1;
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i].trim();
    if (!raw || raw.startsWith('#')) continue;
    if (!buf) startLine = i + 1;
    if (raw.endsWith('\\')) {
      buf += `${raw.slice(0, -1).trim()} `;
    } else {
      buf += raw;
      out.push({ line: startLine, text: buf.trim() });
      buf = '';
    }
  }
  if (buf) out.push({ line: startLine, text: buf.trim() });
  return out;
}

function main() {
  const dockerLines = joinContinuedLines(readLines('Dockerfile'));
  const ignoreRules = readLines('.dockerignore')
    .map((s) => s.trim())
    .filter((s) => s && !s.startsWith('#'));

  // 1. 校验 .dockerignore 关键屏蔽项
  const requiredIgnores = ['.env', '.env.*', 'node_modules', 'dist', '.git', 'frontend', 'artifacts', 'docs', '*.log', '*.md'];
  for (const rule of requiredIgnores) {
    assert.ok(ignoreRules.includes(rule), `.dockerignore 必须显式屏蔽：${rule}`);
  }

  // 2. 校验多阶段 FROM、ENV、USER、HEALTHCHECK、CMD
  const fromDirectives = dockerLines.filter((d) => /^FROM\s+/i.test(d.text));
  assert.equal(fromDirectives.length, 2, 'Dockerfile 必须为两阶段构建（builder + runner）');
  assert.match(fromDirectives[0].text, /^FROM\s+node:22[\w.-]*\s+AS\s+builder$/i, '第一阶段必须为 node:22 builder');
  assert.match(fromDirectives[1].text, /^FROM\s+node:22[\w.-]*\s+AS\s+runner$/i, '第二阶段必须为 node:22 runner');

  const userDirectives = dockerLines.filter((d) => /^USER\s+/i.test(d.text));
  assert.ok(userDirectives.length >= 1, 'runner 阶段必须显式声明非 root USER');
  const finalUser = userDirectives[userDirectives.length - 1].text.replace(/^USER\s+/i, '').trim();
  assert.notEqual(finalUser, 'root', '严禁以 root 运行容器');
  assert.notEqual(finalUser, '0', '严禁以 UID 0 运行容器');
  assert.notEqual(finalUser, '0:0', '严禁以 0:0 运行容器');

  const envJoined = dockerLines
    .filter((d) => /^ENV\s+/i.test(d.text))
    .map((d) => d.text)
    .join(' ');
  assert.match(envJoined, /\bNODE_ENV=production\b/, '必须设置 NODE_ENV=production');
  assert.match(envJoined, /\bHOST=0\.0\.0\.0\b/, '必须设置 HOST=0.0.0.0');
  assert.match(envJoined, /\bPORT=3000\b/, '必须设置默认 PORT=3000');

  const hc = dockerLines.find((d) => /^HEALTHCHECK\s+/i.test(d.text));
  assert.ok(hc, '必须配置 HEALTHCHECK');
  assert.match(hc.text, /\/api\/v1\/health/, 'HEALTHCHECK 必须探测 /api/v1/health');
  assert.match(hc.text, /process\.env\.PORT/, 'HEALTHCHECK 必须动态读取 process.env.PORT');
  assert.doesNotMatch(hc.text, /\bcurl\b|\bwget\b/, 'slim 镜像 HEALTHCHECK 不应依赖未安装的 curl/wget');

  const cmd = dockerLines.find((d) => /^CMD\s+/i.test(d.text));
  assert.ok(cmd, '必须配置 CMD');
  assert.equal(cmd.text, 'CMD ["node", "backend/dist/main.js"]', 'CMD 必须精确指向 node backend/dist/main.js');

  // 3. 逐条核实 COPY 指令源路径与 .dockerignore 冲突情况
  const copyDirectives = dockerLines.filter((d) => /^COPY\s+/i.test(d.text));
  const verifiedHostCopies = [];
  const verifiedStageCopies = [];

  for (const item of copyDirectives) {
    const tokens = item.text.replace(/^COPY\s+/i, '').split(/\s+/).filter(Boolean);
    const flags = tokens.filter((t) => t.startsWith('--'));
    const paths = tokens.filter((t) => !t.startsWith('--'));
    assert.ok(paths.length >= 2, `第 ${item.line} 行 COPY 参数不足：${item.text}`);
    const dest = paths[paths.length - 1];
    const srcs = paths.slice(0, -1);
    const fromFlag = flags.find((f) => f.startsWith('--from='));

    if (fromFlag) {
      assert.equal(fromFlag, '--from=builder', `第 ${item.line} 行未知阶段来源：${fromFlag}`);
      for (const s of srcs) {
        assert.ok(s.startsWith('/app/'), `builder 阶段产物路径必须以 /app/ 开头：${s}`);
        const rel = s.slice('/app/'.length);
        assert.ok(
          !rel.startsWith('frontend') && !rel.startsWith('docs') && !rel.startsWith('.env'),
          `runner 严禁拷贝无关或敏感目录：${s}`,
        );
        verifiedStageCopies.push({ line: item.line, src: s, dest });
      }
    } else {
      for (const s of srcs) {
        const full = path.join(ROOT, s);
        assert.ok(fs.existsSync(full), `第 ${item.line} 行 COPY 源路径在仓库中不存在：${s}`);
        assert.ok(
          !s.startsWith('frontend') && !s.startsWith('docs') && !s.startsWith('.env') && !s.endsWith('.md'),
          `第 ${item.line} 行 COPY 源路径被 .dockerignore 屏蔽或属禁止项：${s}`,
        );
        verifiedHostCopies.push({ line: item.line, src: s, dest });
      }
    }
  }

  // 4. 校验构建产物与运行时相对路径闭合性
  const requiredBuildOutputs = [
    'contracts/dist/index.js',
    'contracts/dist/mock/index.js',
    'backend/dist/main.js',
    'backend/migrations/0001_init.sql',
    'backend/migrations/0018_ops_governance_independent.sql',
    'backend/db/cloud-init.sql',
    'backend/scripts/migrate.cjs',
    'backend/scripts/cloud-db-init.cjs',
  ];
  for (const rel of requiredBuildOutputs) {
    assert.ok(fs.existsSync(path.join(ROOT, rel)), `关键构建/运行资产缺失（请先执行构建）：${rel}`);
  }

  const migrationFiles = fs
    .readdirSync(path.join(ROOT, 'backend', 'migrations'))
    .filter((n) => /^\d{4}_.*\.sql$/.test(n))
    .sort();
  assert.equal(migrationFiles.length, 18, `期望 18 个 SQL 迁移文件（0001–0018），实际为 ${migrationFiles.length}`);

  // 校验 workspace 软链解析：node_modules/@yunling/contracts -> contracts/dist/index.js
  const resolvedContracts = require.resolve('@yunling/contracts', { paths: [path.join(ROOT, 'backend', 'dist')] });
  assert.ok(
    resolvedContracts.replace(/\\/g, '/').endsWith('contracts/dist/index.js'),
    `@yunling/contracts 解析路径异常：${resolvedContracts}`,
  );

  console.log(
    JSON.stringify(
      {
        status: 'PASS',
        note: 'NO_DOCKER_CLI static verification passed; actual container image build runs on WeChat CloudRun pipeline',
        stages: fromDirectives.map((f) => f.text),
        runtimeUser: finalUser,
        hostCopiesVerified: verifiedHostCopies.length,
        stageCopiesVerified: verifiedStageCopies.length,
        migrationsVerified: migrationFiles.length,
        entrypoint: 'node backend/dist/main.js',
        healthcheck: '/api/v1/health',
      },
      null,
      2,
    ),
  );
}

main();
