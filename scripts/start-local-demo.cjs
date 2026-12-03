#!/usr/bin/env node
'use strict';

/**
 * 云岭青心心理健康服务系统 V1.0 · 本机 0 元演示一键启动脚本
 *
 * 安全红线与特性：
 *   1. 绝不无差别强杀 node.exe 或外部项目的端口进程（如 3000 被占用且未指定 --strict-ports 时自动切换到空闲端口如 3101）；
 *   2. 全部采用 process.execPath 直接拉起进程并记录精确 PID 至 artifacts/local-demo/pids.json；
 *   3. 自动执行 PostgreSQL 16 幂等迁移与合成种子重置（可通过 --no-reset-db 跳过）；
 *   4. 可选 --build-weapp 一键编译刷新 frontend/miniapp/dist/weapp/ 供微信开发者工具直接预览；
 *   5. 内置三端 HTTP 实测探活门禁（API /api/v1/health data==="postgres" + Web 200 + H5 200），任一失败自动回滚自身 PID 树。
 */

const { execFileSync, spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const STATE_DIR = path.join(ROOT, 'artifacts', 'local-demo');
const PID_FILE = path.join(STATE_DIR, 'pids.json');

function parseArgs(argv) {
  const opts = {
    apiPort: process.env.API_PORT ? Number(process.env.API_PORT) : null,
    webPort: process.env.WEB_PORT ? Number(process.env.WEB_PORT) : null,
    h5Port: process.env.H5_PORT ? Number(process.env.H5_PORT) : null,
    explicitApi: Boolean(process.env.API_PORT),
    explicitWeb: Boolean(process.env.WEB_PORT),
    explicitH5: Boolean(process.env.H5_PORT),
    buildWeapp: false,
    resetDb: true,
    strictPorts: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--api-port' && argv[i + 1]) {
      opts.apiPort = Number(argv[++i]);
      opts.explicitApi = true;
    } else if (arg.startsWith('--api-port=')) {
      opts.apiPort = Number(arg.split('=')[1]);
      opts.explicitApi = true;
    } else if (arg === '--web-port' && argv[i + 1]) {
      opts.webPort = Number(argv[++i]);
      opts.explicitWeb = true;
    } else if (arg.startsWith('--web-port=')) {
      opts.webPort = Number(arg.split('=')[1]);
      opts.explicitWeb = true;
    } else if (arg === '--h5-port' && argv[i + 1]) {
      opts.h5Port = Number(argv[++i]);
      opts.explicitH5 = true;
    } else if (arg.startsWith('--h5-port=')) {
      opts.h5Port = Number(arg.split('=')[1]);
      opts.explicitH5 = true;
    } else if (arg === '--build-weapp') {
      opts.buildWeapp = true;
    } else if (arg === '--no-reset-db') {
      opts.resetDb = false;
    } else if (arg === '--strict-ports') {
      opts.strictPorts = true;
    }
  }
  return opts;
}

function tryConnectHost(host, port, timeoutMs = 250) {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let settled = false;
    const finish = (connected) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(connected);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
    socket.connect(port, host);
  });
}

function tryBindPort(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.listen(port, '0.0.0.0', () => {
      srv.close(() => resolve(true));
    });
  });
}

async function isPortOccupied(port) {
  if (await tryConnectHost('127.0.0.1', port)) return true;
  if (await tryConnectHost('::1', port)) return true;
  const canBind = await tryBindPort(port);
  return !canBind;
}

async function resolvePort(label, requestedPort, defaultPort, fallbackStart, explicit, strictPorts, reserved) {
  const desired = requestedPort || defaultPort;
  if (!reserved.has(desired) && !(await isPortOccupied(desired))) {
    reserved.add(desired);
    return desired;
  }

  if (strictPorts || explicit) {
    throw new Error(
      `[${label}] 指定端口 ${desired} 已被占用，出于外部进程保护策略拒绝强杀。请改用其他空闲端口或省略端口参数以自动分配。`,
    );
  }

  for (let candidate = fallbackStart; candidate < fallbackStart + 100; candidate += 1) {
    if (reserved.has(candidate)) continue;
    if (!(await isPortOccupied(candidate))) {
      console.log(
        `[demo:start] 检测到默认端口 ${desired} 已被外部进程占用（安全保护跳过），${label} 自动切换至空闲端口 ${candidate}`,
      );
      reserved.add(candidate);
      return candidate;
    }
  }
  throw new Error(`[${label}] 未能在 ${fallbackStart}..${fallbackStart + 99} 范围内找到空闲端口`);
}

function killOwnPidTree(pid) {
  if (!pid || typeof pid !== 'number') return;
  if (process.platform === 'win32') {
    try {
      const out = execFileSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      if (!/node\.exe/i.test(out)) return;
      execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
    } catch {
      // already exited
    }
  } else {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      // ignore
    }
  }
}

function detectLanIp() {
  const nets = os.networkInterfaces();
  const candidates = [];
  for (const [ifName, list] of Object.entries(nets)) {
    if (/clash|mihomo|meta|vethernet|wsl|loopback|tailscale|vmware|vbox/i.test(ifName)) continue;
    for (const iface of list || []) {
      if (iface.family !== 'IPv4' || iface.internal) continue;
      const addr = iface.address;
      if (addr.startsWith('169.254.') || addr.startsWith('198.18.') || addr.startsWith('198.19.')) continue;
      const prio = addr.startsWith('192.168.') ? 1 : addr.startsWith('10.') ? 2 : 3;
      candidates.push({ addr, prio });
    }
  }
  candidates.sort((a, b) => a.prio - b.prio);
  return candidates.length > 0 ? candidates[0].addr : null;
}

function ensureBuildArtifacts() {
  const contractsEntry = path.join(ROOT, 'contracts', 'dist', 'index.js');
  const backendEntry = path.join(ROOT, 'backend', 'dist', 'main.js');
  if (!fs.existsSync(contractsEntry)) {
    console.log('[demo:start] 正在编译 contracts 契约产物...');
    execFileSync(
      process.execPath,
      [path.join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc'), '-p', path.join(ROOT, 'contracts', 'tsconfig.json')],
      { cwd: ROOT, stdio: 'inherit' },
    );
  }
  if (!fs.existsSync(backendEntry)) {
    console.log('[demo:start] 正在编译 backend 服务产物...');
    execFileSync(
      process.execPath,
      [path.join(ROOT, 'node_modules', '@nestjs', 'cli', 'bin', 'nest.js'), 'build'],
      { cwd: path.join(ROOT, 'backend'), stdio: 'inherit' },
    );
  }
}

function spawnDetachedNode(args, cwd, env, logFile) {
  const fd = fs.openSync(logFile, 'w');
  const child = spawn(process.execPath, args, {
    cwd,
    env,
    detached: true,
    windowsHide: true,
    stdio: ['ignore', fd, fd],
  });
  child.unref();
  fs.closeSync(fd);
  return child.pid;
}

async function waitForHttp(url, timeoutMs, validator) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = 'timeout';
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(2500) });
      const text = await res.text();
      const check = validator(res.status, text);
      if (check.ok) return check.detail;
      lastErr = check.reason || `HTTP ${res.status}`;
    } catch (err) {
      lastErr = err?.message || String(err);
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error(`探活超时 (${url})：${lastErr}`);
}

function readLogTail(logPath, lines = 25) {
  if (!fs.existsSync(logPath)) return '';
  const content = fs.readFileSync(logPath, 'utf8');
  return content.split(/\r?\n/).slice(-lines).join('\n');
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  fs.mkdirSync(STATE_DIR, { recursive: true });

  // 若存在上次自己启动的残留演示会话，先安全回收自己的 PID
  if (fs.existsSync(PID_FILE)) {
    console.log('[demo:start] 发现既有本机演示会话记录，正在先清理旧会话...');
    execFileSync(process.execPath, [path.join(__dirname, 'stop-local-demo.cjs')], {
      cwd: ROOT,
      stdio: 'inherit',
    });
  }

  const reserved = new Set();
  const apiPort = await resolvePort('API_PORT', opts.apiPort, 3000, 3101, opts.explicitApi, opts.strictPorts, reserved);
  const webPort = await resolvePort('WEB_PORT', opts.webPort, 5173, 5174, opts.explicitWeb, opts.strictPorts, reserved);
  const h5Port = await resolvePort('H5_PORT', opts.h5Port, 10086, 10087, opts.explicitH5, opts.strictPorts, reserved);

  ensureBuildArtifacts();

  if (opts.resetDb) {
    console.log('[demo:start] 1/4 校验 PostgreSQL 16 迁移并重置干净合成演示种子库...');
    execFileSync(process.execPath, [path.join(ROOT, 'backend', 'scripts', 'migrate.cjs')], {
      cwd: ROOT,
      stdio: 'inherit',
    });
    execFileSync(process.execPath, [path.join(ROOT, 'backend', 'scripts', 'reset-runtime.cjs')], {
      cwd: ROOT,
      stdio: 'inherit',
    });
  }

  const lanIp = detectLanIp();
  const apiBaseLocal = `http://127.0.0.1:${apiPort}`;

  if (opts.buildWeapp) {
    console.log(`[demo:start] 正在构建微信小程序包 dist/weapp（对接 ${apiBaseLocal}）...`);
    execFileSync(
      process.execPath,
      [path.join(ROOT, 'frontend', 'miniapp', 'node_modules', '@tarojs', 'cli', 'bin', 'taro'), 'build', '--type', 'weapp'],
      {
        cwd: path.join(ROOT, 'frontend', 'miniapp'),
        env: {
          ...process.env,
          TARO_APP_TRANSPORT: 'http',
          TARO_APP_API_MODE: 'auto',
          TARO_APP_API_BASE: apiBaseLocal,
          TARO_APP_API_ORIGIN: apiBaseLocal,
        },
        stdio: 'inherit',
      },
    );
  }

  const corsList = [
    `http://localhost:${webPort}`,
    `http://127.0.0.1:${webPort}`,
    `http://localhost:${h5Port}`,
    `http://127.0.0.1:${h5Port}`,
  ];
  if (lanIp) {
    corsList.push(`http://${lanIp}:${webPort}`, `http://${lanIp}:${h5Port}`);
  }

  const apiLog = path.join(STATE_DIR, 'api.log');
  const webLog = path.join(STATE_DIR, 'web.log');
  const h5Log = path.join(STATE_DIR, 'h5.log');

  const spawned = [];
  try {
    console.log(`[demo:start] 2/4 启动 PG16 后端服务（端口 ${apiPort}）...`);
    const apiPid = spawnDetachedNode(
      [path.join(ROOT, 'backend', 'dist', 'main.js')],
      ROOT,
      {
        ...process.env,
        HOST: '0.0.0.0',
        PORT: String(apiPort),
        CORS_ORIGINS: corsList.join(','),
      },
      apiLog,
    );
    spawned.push({ name: 'api', pid: apiPid, port: apiPort, log: apiLog });

    console.log(`[demo:start] 3/4 启动 Web 辅导员/管理工作台（端口 ${webPort}）...`);
    const webPid = spawnDetachedNode(
      [
        path.join(ROOT, 'node_modules', 'vite', 'bin', 'vite.js'),
        '--host',
        '0.0.0.0',
        '--port',
        String(webPort),
        '--strictPort',
      ],
      path.join(ROOT, 'frontend', 'web'),
      {
        ...process.env,
        WEB_PORT: String(webPort),
        API_PORT: String(apiPort),
        VITE_API_PROXY_TARGET: apiBaseLocal,
      },
      webLog,
    );
    spawned.push({ name: 'web', pid: webPid, port: webPort, log: webLog });

    console.log(`[demo:start] 4/4 启动 Taro H5 移动演示端（端口 ${h5Port}，首次编译约需 15–30 秒）...`);
    const h5Pid = spawnDetachedNode(
      [
        path.join(ROOT, 'frontend', 'miniapp', 'node_modules', '@tarojs', 'cli', 'bin', 'taro'),
        'build',
        '--type',
        'h5',
        '--watch',
      ],
      path.join(ROOT, 'frontend', 'miniapp'),
      {
        ...process.env,
        H5_PORT: String(h5Port),
        PORT: String(h5Port),
        TARO_APP_TRANSPORT: 'http',
        TARO_APP_API_MODE: 'auto',
        TARO_APP_API_BASE: apiBaseLocal,
        TARO_APP_API_ORIGIN: apiBaseLocal,
      },
      h5Log,
    );
    spawned.push({ name: 'h5', pid: h5Pid, port: h5Port, log: h5Log });

    const stateRecord = {
      startedAt: new Date().toISOString(),
      services: {
        api: { pid: apiPid, port: apiPort, url: `${apiBaseLocal}/api/v1/health`, log: apiLog },
        web: { pid: webPid, port: webPort, url: `http://127.0.0.1:${webPort}/`, log: webLog },
        h5: { pid: h5Pid, port: h5Port, url: `http://127.0.0.1:${h5Port}/`, log: h5Log },
      },
    };
    fs.writeFileSync(PID_FILE, `${JSON.stringify(stateRecord, null, 2)}\n`, 'utf8');

    const healthJson = await waitForHttp(`${apiBaseLocal}/api/v1/health`, 25000, (status, bodyText) => {
      if (status !== 200) return { ok: false, reason: `HTTP ${status}` };
      try {
        const parsed = JSON.parse(bodyText);
        if (parsed.status === 'ok' && parsed.data === 'postgres') {
          return { ok: true, detail: parsed };
        }
        return { ok: false, reason: `期望 data="postgres"，实际返回 ${bodyText}` };
      } catch {
        return { ok: false, reason: '非 JSON 响应' };
      }
    });

    await waitForHttp(`http://127.0.0.1:${webPort}/`, 30000, (status) => ({
      ok: status === 200,
      reason: `HTTP ${status}`,
    }));

    await waitForHttp(`http://127.0.0.1:${h5Port}/`, 90000, (status) => ({
      ok: status === 200,
      reason: `HTTP ${status}`,
    }));

    const summary = {
      status: 'READY',
      databaseMode: healthJson.data,
      api: { pid: apiPid, port: apiPort, healthUrl: `${apiBaseLocal}/api/v1/health` },
      web: {
        pid: webPid,
        port: webPort,
        localUrl: `http://localhost:${webPort}/`,
        ...(lanIp ? { lanUrl: `http://${lanIp}:${webPort}/` } : {}),
      },
      h5: {
        pid: h5Pid,
        port: h5Port,
        localUrl: `http://localhost:${h5Port}/`,
        ...(lanIp ? { lanUrl: `http://${lanIp}:${h5Port}/` } : {}),
      },
      stopCommand: 'npm.cmd run demo:stop',
      guidePath: 'docs/LOCAL_DEMO_GUIDE.md',
    };

    console.log('\n==================== 云岭青心 V1.0 本机 0 元演示环境已就绪 ====================');
    console.log(`  [后端 API (PG16)]  http://127.0.0.1:${apiPort}/api/v1/health   (PID: ${apiPid}, data=${healthJson.data})`);
    console.log(`  [Web 管理工作台]   http://localhost:${webPort}/                 (PID: ${webPid})`);
    console.log(`  [学生/家长移动端]  http://localhost:${h5Port}/                 (PID: ${h5Pid})`);
    if (lanIp) {
      console.log(`  [局域网手机预览]   http://${lanIp}:${h5Port}/  （手机连接同一 Wi-Fi 扫码/打开即用）`);
    }
    console.log('  [演示指南与账号]   docs/LOCAL_DEMO_GUIDE.md');
    console.log('  [一键停止与清场]   node scripts/stop-local-demo.cjs （或双击 scripts\\stop-local-demo.cmd）');
    console.log('===============================================================================\n');
    console.log(JSON.stringify(summary, null, 2));
  } catch (err) {
    console.error(`\n[demo:start] 启动自检未通过，正在回滚本次启动的自身进程：${err.message}`);
    for (const s of spawned) {
      console.error(`--- [${s.name}] 日志末尾 (${s.log}) ---\n${readLogTail(s.log)}`);
      killOwnPidTree(s.pid);
    }
    try {
      if (fs.existsSync(PID_FILE)) fs.unlinkSync(PID_FILE);
    } catch {
      // ignore
    }
    process.exit(1);
  }
}

main();
