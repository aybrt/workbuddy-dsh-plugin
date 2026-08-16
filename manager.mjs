#!/usr/bin/env node
/**
 * workbuddy-dsh-plugin 常驻管理器（全自动）
 *
 * 职责：
 *   1. 杀掉历史遗留的桥接进程（按命令行匹配，绝不误杀其他 node）
 *   2. 自动挑选空闲端口（默认从 8096 起，被占则顺延）
 *   3. 以该端口运行 install.mjs（自动同步 DSH settings.yaml 的 baseURL）
 *   4. 启动桥接并验证 /health 与 /v1/models
 *   5. 看门狗：桥接崩溃自动重启；当前端口被抢则自动换端口重配
 *   6. 把当前端口写入 bridge/port.txt 便于查看
 *
 * 用法：
 *   node manager.mjs            # 常驻（默认）
 *   node manager.mjs --once     # 只跑一轮后退出（供安装/排障）
 */
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:net";
import { writeFileSync } from "node:fs";
import { createWriteStream } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const INSTALLER = join(__dirname, "install.mjs");
const BRIDGE = join(__dirname, "bridge", "server.js");
const PORT_FILE = join(__dirname, "bridge", "port.txt");
const LOG = join(__dirname, "bridge.log");
const LOG_ERR = LOG + ".err";
const ONCE = process.argv.includes("--once");
const START_PORT = Number(process.env.WORKBUDDY_PORT || 8096);
const MAX_PORT = 8190;

const PS_KILL = [
  "-NoProfile", "-Command",
  "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" -ErrorAction SilentlyContinue | " +
  "Where-Object { $_.CommandLine -like '*workbuddy-plugin*bridge*server.js*' } | " +
  "ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }",
];

// 单实例锁：杀掉其他 manager 实例（排除自身 PID），避免多个 watchdog 混战抢端口。
// 注意：manager 常以 `node manager.mjs` 启动（命令行不含插件目录），
// 所以按 `manager.mjs` 匹配即可，不能要求 workbuddy-plugin 路径前缀。
const PS_KILL_MANAGERS = [
  "-NoProfile", "-Command",
  `Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue | ` +
  `Where-Object { $_.CommandLine -like '*manager.mjs*' -and $_.CommandLine -notlike '*node_modules*' -and $_.ProcessId -ne ${process.pid} } | ` +
  `ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`,
];

function log(msg) {
  console.log(`[manager] ${msg}`);
}

/** 裁剪环境变量：Windows 环境块上限 ~32KB，超长变量会导致 spawn ENAMETOOLONG。 */
function sanitizeEnv(env) {
  const keep = new Set([
    "PATH", "SystemRoot", "windir", "TEMP", "TMP", "USERPROFILE",
    "LOCALAPPDATA", "APPDATA", "HOMEDRIVE", "HOMEPATH", "COMSPEC",
    "PATHEXT", "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE",
    "PROCESSOR_IDENTIFIER", "COMPUTERNAME", "USERNAME", "SESSIONNAME",
    "NODE_PATH", "WORKBUDDY_PORT", "WORKBUDDY_INSTALL_DIR", "DSH_ROOT",
  ]);
  const out = {};
  for (const [k, v] of Object.entries(env || {})) {
    if (v === undefined) continue;
    if (!keep.has(k) && v.length > 2000) continue;
    out[k] = v;
  }
  return out;
}

function killOldBridges() {
  log("killing stale bridge processes (by command line)...");
  const r = spawnSync("powershell", PS_KILL, { encoding: "utf8", windowsHide: true, timeout: 30000 });
  if (r.error) log(`warn: kill command failed: ${r.error.message}`);
  else log("stale bridges cleaned");
}

function killOtherManagers() {
  log("killing other manager instances (single-instance lock)...");
  const r = spawnSync("powershell", PS_KILL_MANAGERS, { encoding: "utf8", windowsHide: true, timeout: 30000 });
  if (r.error) log(`warn: kill managers failed: ${r.error.message}`);
  else log("other managers cleaned");
}

function portFree(port) {
  return new Promise((resolve) => {
    const srv = createServer();
    srv.once("error", () => resolve(false));
    srv.once("listening", () => srv.close(() => resolve(true)));
    srv.listen(port, "127.0.0.1");
  });
}

async function findFreePort() {
  for (let p = START_PORT; p <= MAX_PORT; p++) {
    if (await portFree(p)) return p;
  }
  throw new Error(`no free port in ${START_PORT}..${MAX_PORT}`);
}

function runInstall(port) {
  log(`running install.mjs with WORKBUDDY_PORT=${port} ...`);
  const r = spawnSync(process.execPath, [INSTALLER], {
    encoding: "utf8", windowsHide: true, timeout: 120000,
    env: { ...sanitizeEnv(process.env), WORKBUDDY_PORT: String(port) },
  });
  if (r.status !== 0) {
    throw new Error(`install.mjs failed:\n${r.stdout}\n${r.stderr}`);
  }
  const lines = r.stdout.split("\n").filter((l) => l.includes("[install]"));
  log(lines.join(" | ") || "install done");
}

function startBridge(port) {
  log(`starting bridge on :${port} ...`);
  const out = createWriteStream(LOG, { flags: "a" });
  const err = createWriteStream(LOG_ERR, { flags: "a" });
  const child = spawn(process.execPath, [BRIDGE], {
    env: { ...sanitizeEnv(process.env), WORKBUDDY_PORT: String(port) },
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.pipe(out);
  child.stderr.pipe(err);
  child.on("exit", (code, sig) => {
    log(`bridge exited (code=${code}, sig=${sig})`);
  });
  return child;
}

async function verify(port, child) {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`bridge exited early (code=${child.exitCode})`);
    try {
      const h = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(3000) });
      if (h.ok) {
        const j = await h.json();
        const m = await (await fetch(`http://127.0.0.1:${port}/v1/models`, { signal: AbortSignal.timeout(3000) })).json();
        const count = (m.data || []).length;
        log(`verify OK: /health ok=${j.ok}, models=${count}`);
        if (count === 0) throw new Error("bridge reports 0 models");
        return count;
      }
    } catch (e) {
      if (/0 models/.test(e.message)) throw e;
      // not up yet — retry
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`bridge did not become healthy on :${port}`);
}

async function main() {
  killOtherManagers(); // 先单实例锁：杀掉其他 manager，再杀桥接
  killOldBridges();
  let port = await findFreePort();
  log(`selected port :${port}`);
  writeFileSync(PORT_FILE, String(port), "utf8");
  runInstall(port);

  let child = startBridge(port);
  try {
    await verify(port, child);
  } catch (e) {
    log(`verify failed: ${e.message}; trying next port...`);
    child.kill();
    if (ONCE) throw e;
    return await main(); // 换端口重来
  }
  log(`READY: http://127.0.0.1:${port}/v1`);

  if (ONCE) {
    await new Promise((r) => child.on("exit", r));
    return;
  }

  log("watchdog armed: will restart bridge on crash");
  while (true) {
    await new Promise((r) => child.on("exit", r));
    log("bridge died; restarting...");
    await new Promise((r) => setTimeout(r, 1500));
    if (!(await portFree(port))) {
      log(`port :${port} taken; re-selecting...`);
      port = await findFreePort();
      writeFileSync(PORT_FILE, String(port), "utf8");
      runInstall(port);
    }
    child = startBridge(port);
    try {
      await verify(port, child);
    } catch (e) {
      log(`restart verify failed: ${e.message}; re-selecting port...`);
      child.kill();
      port = await findFreePort();
      writeFileSync(PORT_FILE, String(port), "utf8");
      runInstall(port);
      child = startBridge(port);
      await verify(port, child);
    }
    log(`READY (restarted): :${port}`);
  }
}

main().catch((e) => {
  console.error(`[manager] FATAL: ${e.message}`);
  process.exit(1);
});
