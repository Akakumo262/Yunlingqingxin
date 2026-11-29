#!/usr/bin/env node
'use strict';

/**
 * 云岭青心心理健康服务小程序软件 V1.0 · 本机 0 元演示一键停止与清场脚本
 *
 * 安全红线：
 *   1. 严格只读取 artifacts/local-demo/pids.json 中记录的本软件派生 PID，校验进程映像为 node.exe 后执行 taskkill /PID <pid> /T /F；
 *   2. 严禁无差别 kill node.exe，严禁触碰任何外部项目占用的端口（如外部 3000 端口进程）；
 *   3. 终止后自动轮询验证本次演示自用端口（API / Web / H5）全部归零（0 监听）；
 *   4. 支持可选参数 --reset-db 同步将本机 PostgreSQL 16 恢复至干净合成种子态。
 */

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const PID_FILE = path.join(ROOT, 'artifacts', 'local-demo', 'pids.json');

function tryConnectHost(host, port, timeoutMs = 200) {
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

async function isPortOccupied(port) {
  if (await tryConnectHost('127.0.0.1', port)) return true;
  if (await tryConnectHost('::1', port)) return true;
  return false;
}

function killRecordedNodePid(pid) {
  if (!pid || typeof pid !== 'number' || pid <= 0) return { killed: false, reason: 'invalid_pid' };
  if (process.platform === 'win32') {
    try {
      const out = execFileSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      if (!/node\.exe/i.test(out)) {
        return { killed: false, reason: 'already_exited_or_not_node' };
      }
      execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
      return { killed: true };
    } catch {
      return { killed: false, reason: 'already_exited' };
    }
  } else {
    try {
      process.kill(pid, 'SIGTERM');
      return { killed: true };
    } catch {
      return { killed: false, reason: 'already_exited' };
    }
  }
}

async function waitForPortsZero(ports, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    let busy = false;
    for (const p of ports) {
      if (await isPortOccupied(p)) {
        busy = true;
        break;
      }
    }
    if (!busy) return true;
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}

async function main() {
  const resetDb = process.argv.includes('--reset-db');

  if (!fs.existsSync(PID_FILE)) {
    if (resetDb) {
      execFileSync(process.execPath, [path.join(ROOT, 'backend', 'scripts', 'reset-runtime.cjs')], {
        cwd: ROOT,
        stdio: 'inherit',
      });
    }
    console.log(JSON.stringify({ status: 'CLEAN_NO_ACTIVE_SESSION', pidFileFound: false, dbReset: resetDb }, null, 2));
    return;
  }

  const record = JSON.parse(fs.readFileSync(PID_FILE, 'utf8'));
  const services = record.services || {};
  const results = {};
  const portsToCheck = [];

  for (const [name, info] of Object.entries(services)) {
    if (!info) continue;
    results[name] = {
      pid: info.pid,
      port: info.port,
      ...killRecordedNodePid(info.pid),
    };
    if (info.port) portsToCheck.push(Number(info.port));
  }

  const allReleased = await waitForPortsZero(portsToCheck, 8000);
  const portListeners = {};
  for (const p of portsToCheck) {
    portListeners[p] = (await isPortOccupied(p)) ? 1 : 0;
  }

  if (resetDb) {
    console.log('[demo:stop] 正在将本机 PostgreSQL 16 恢复至干净合成种子态...');
    execFileSync(process.execPath, [path.join(ROOT, 'backend', 'scripts', 'reset-runtime.cjs')], {
      cwd: ROOT,
      stdio: 'inherit',
    });
  }

  if (!allReleased) {
    console.error('[demo:stop] 警告：部分自用端口尚未完全释放：', portListeners);
    process.exit(1);
  }

  fs.unlinkSync(PID_FILE);
  console.log(
    JSON.stringify(
      {
        status: 'STOPPED_CLEAN',
        terminated: results,
        portListeners,
        dbReset: resetDb,
      },
      null,
      2,
    ),
  );
}

main();
