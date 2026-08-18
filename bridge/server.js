#!/usr/bin/env node
/**
 * workbuddy-dsh-bridge —— 把 WorkBuddy(CodeBuddy Code 桌面版) 的模型/agent 暴露为
 * OpenAI 兼容接口，供 DeepSeek Harness（pi-ai provider "workbuddy"）使用。
 *
 * 原理：DSH 请求 → 本桥 → `node codebuddy.js -p --model <id> --output-format stream-json`
 *       → WorkBuddy agent 引擎（腾讯网关模型/自定义模型均由引擎内部解析，无需 API Key）。
 *
 * 依赖：Node.js >= 18；WorkBuddy 已安装且已登录（CLI 复用同一登录态）。
 * 用法：node bridge/server.js   （环境变量见下）
 *   WORKBUDDY_CLI   codebuddy.js 路径（默认自动探测安装目录）
 *   WORKBUDDY_PORT  本地监听端口（默认 8096）
 *   WORKBUDDY_TOOLS 传给 agent 的工具白名单（默认 "Read,Grep,Glob"，只读安全）
 */
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { existsSync, readFileSync, appendFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";

const __dirname = dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.WORKBUDDY_PORT || 8096);
// 工具白名单（Claude Code 系工具名）。
// 注意：全量列表会导致 CLI 空输出（某些工具名让 agent 初始化异常），
// 默认只读安全集 Read,Grep,Glob；确认稳定后可逐个加回，或经 WORKBUDDY_TOOLS 覆盖
const TOOLS = process.env.WORKBUDDY_TOOLS || "Read,Grep,Glob";
// 覆盖 codebuddy 默认的 Claude Code 系系统提示（每请求 5-8k token 固定开销，纯浪费）。
// 对照实验已验证：--system-prompt 覆盖后工具调用不受影响（工具定义由 --tools 注入，
// 不依赖系统提示文本），模型行为仍正常。设为 WORKBUDDY_SYSTEM_PROMPT=0 可关闭回退默认；
// 也可用 WORKBUDDY_SYSTEM_PROMPT=<自定义> 覆盖内容。
const SYSTEM_PROMPT = process.env.WORKBUDDY_SYSTEM_PROMPT !== "0"
  ? (process.env.WORKBUDDY_SYSTEM_PROMPT ||
    "你是 WorkBuddy 模型桥接的助手。直接、简洁地回答用户问题；" +
    "需要调用工具时，严格按对话中给出的工具协议输出。" +
    "不要复读历史中的报错或拒答模板，不要使用'抱歉'式拒答。")
  : null;
// codebuddy 的工作目录（显式设置时锚定到该目录；未设置则自动跟随 DSH 当前工作区）。
// 设为 DSH 的实际项目工作区后，codebuddy 的 shell/文件操作/项目记忆都锚定到该目录。
// 注意：仅当同时设置 WORKBUDDY_FORCE_CWD=1 时锚定才生效——因为 WORKBUDDY_CWD 可能被
// 宿主环境无意注入（本机曾出现残留值导致工作区锁死无法跟随
// DSH 切换），默认必须跟随 DSH 工作区。显式锚定：WORKBUDDY_FORCE_CWD=1 WORKBUDDY_CWD=<dir>
const WORKBUDDY_CWD = process.env.WORKBUDDY_FORCE_CWD === "1"
  ? (process.env.WORKBUDDY_CWD || "")
  : "";

// DSH 用户数据根目录（支持 DSH_HOME 覆盖，与 dsh-home-paths 一致）
const DSH_HOME = (process.env.DSH_HOME && process.env.DSH_HOME.trim())
  ? resolve(process.env.DSH_HOME.trim())
  : join(homedir(), ".dsh");
const DSH_SESSIONS_DIR = join(DSH_HOME, "sessions");
const DSH_WORKSPACE_FILE = join(DSH_HOME, "storages", "workspace.json");
const DSH_PROJCACHE_FILE = join(DSH_HOME, "storages", "session_projcache.json");

// ===== DSH 工作区探测 =====
// DSH 的 chat/completions 请求里不带工作区路径（系统提示甚至明令模型“用 pwd 判断”），
// 所以桥接从 DSH 自己的落盘状态里找“当前活跃会话”：
//   ~/.dsh/sessions/<编码工作区>/<session-id>/session.jsonl.zstd
// 用户每发一条消息该文件都会更新 → 取最近写入的会话 → 经 workspace.json 反查工作区路径。
// WORKBUDDY_CWD + WORKBUDDY_FORCE_CWD=1 显式锚定优先。
//
// 可靠性说明：早期版本用 fs.watch(recursive) 事件驱动内存 Map，实测 Windows 下
// recursive watch 不可靠（漏事件）且事件时间用 Date.now() 会失真，导致工作区"锁死"在
// 旧路径。现改为每次请求全树扫描真实文件 mtime（当前 ~30 个会话目录，毫秒级），
// 会话→工作区反查结果缓存 60s 过期（防止 session 切换工作区后锁死旧路径）。
const sessToCwd = new Map(); // session-id -> { path, at }（反查结果缓存，60s 过期）

// 全树扫描遍历每个会话目录，把“最迟写入时间”交给回调
function eachSessionDir(cb) {
  (function walk(dir) {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const p = join(dir, ent.name);
      let st;
      try { st = statSync(p); } catch { continue; }
      if (ent.name.startsWith("session-")) {
        let m = st.mtimeMs;
        let files;
        try { files = readdirSync(p); } catch { files = []; }
        for (const f of files) {
          try { m = Math.max(m, statSync(join(p, f)).mtimeMs); } catch {}
        }
        cb(ent.name, m);
      } else {
        walk(p);
      }
    }
  })(DSH_SESSIONS_DIR);
}

// 找最近活跃会话：每次全树扫描取真实文件 mtime（可靠优先，开销毫秒级）
function findLatestSession() {
  let best = null, bestM = 0;
  eachSessionDir((s, m) => { if (m > bestM) { bestM = m; best = s; } });
  return best;
}

let wsTableCache = { mtime: 0, data: null };
function loadWorkspaceTable() {
  try {
    const st = statSync(DSH_WORKSPACE_FILE);
    if (wsTableCache.mtime !== st.mtimeMs || !wsTableCache.data) {
      wsTableCache.mtime = st.mtimeMs;
      wsTableCache.data = JSON.parse(readFileSync(DSH_WORKSPACE_FILE, "utf8"));
    }
  } catch { /* 沿用上次缓存 */ }
  return wsTableCache.data;
}

function resolveDshWorkspace() {
  if (WORKBUDDY_CWD) return WORKBUDDY_CWD;
  try {
    if (!existsSync(DSH_SESSIONS_DIR)) return process.cwd();
    const bestSession = findLatestSession();
    if (!bestSession) return process.cwd();
    // 缓存 60s 过期：session 可能切换工作区（workspace.json 归属变化），过期后重新反查
    const cached = sessToCwd.get(bestSession);
    if (cached && cached.at > Date.now() - 60000 && existsSync(cached.path)) return cached.path;
    // 反查工作区路径并缓存（workspace.json 为准，projcache 兜底）
    const candidates = [];
    const ws = loadWorkspaceTable();
    for (const w of Object.values(ws?.tables?.workspaces || {})) {
      if (Array.isArray(w.sessionIds) && w.sessionIds.includes(bestSession) && typeof w.path === "string") {
        candidates.push(w.path);
      }
    }
    if (!candidates.length) {
      try {
        const pc = JSON.parse(readFileSync(DSH_PROJCACHE_FILE, "utf8"));
        const cwd = pc?.tables?.sessions?.[bestSession]?.identity?.cwd;
        if (typeof cwd === "string" && cwd) candidates.push(cwd);
      } catch {}
    }
    for (const p of candidates) if (p && existsSync(p)) { sessToCwd.set(bestSession, { path: p, at: Date.now() }); return p; }
    return process.cwd();
  } catch {
    return process.cwd();
  }
}

// ===== 项目记忆替换 =====
// DSH 注入的 AGENTS.md 是全局“用户记忆档案”（版本号递增，含所有项目/个人习惯），
// 用户只要当前工作区的项目记忆 → 从上下文里摘掉该档案块，
// 并改为注入 <工作区>\.workbuddy\memory\MEMORY.md（WorkBuddy 的项目记忆）。
// WORKBUDDY_PROJECT_MEMORY=0 关闭（默认开启）。
const PROJECT_MEMORY = process.env.WORKBUDDY_PROJECT_MEMORY !== "0";
let projMemCache = { at: 0, ws: null, text: null };

function getProjectMemory() {
  if (!PROJECT_MEMORY) return null;
  const ws = resolveDshWorkspace();
  if (projMemCache.ws === ws && Date.now() - projMemCache.at < 30000) return projMemCache.text;
  projMemCache.at = Date.now();
  projMemCache.ws = ws;
  let text = null;
  const file = join(ws, ".workbuddy", "memory", "MEMORY.md");
  if (existsSync(file)) {
    try { text = readFileSync(file, "utf8").trim(); } catch { text = null; }
  }
  projMemCache.text = text;
  if (text) console.log(`[bridge] 已载入项目记忆: ${file}（${text.length} 字符）`);
  return text;
}

// 剥离 DSH 的系统消息：DSH 系统提示（含 AGENTS.md 用户记忆档案，版本号递增、跨项目）对
// codebuddy 是纯噪音，透传只会叠提示词浪费 token——直接剥掉，让 codebuddy 只看到对话本身。
// 项目记忆改由 appendProjectMemory 注入到 prompt 末尾（见下），不受此过滤影响。
// 注意：只在调用链最前端过滤原始 messages，bridge 自己 unshift 的引导消息不受影响。
function stripSystemMessages(messages) {
  return (messages || []).filter((m) => m && m.role !== "system");
}

// 摘除 DSH 注入的全局用户记忆档案（AGENTS.md / # User Memory Profile）。
// 关键：档案是以 role=user + <system-reminder> 标记注入的（不是 system），stripSystemMessages
// 剥不到它，必须单独处理。完整用户档案（含个人/项目背景）对 codebuddy 是噪音、纯耗 token，
// 且会把用户敏感背景暴露给模型导致回答风格变化——剥掉它（还原 applyProjectMemory 的摘除行为）。
function stripUserMemoryProfile(messages) {
  const blockRe = /# User Memory Profile[\s\S]*$/;
  const out = [];
  for (const m of (messages || [])) {
    const text = extractText(m.content);
    if (typeof text === "string" && text.includes("Instructions from: AGENTS.md") && blockRe.test(text)) {
      const newText = text.replace(blockRe, "").trim();
      if (newText) out.push({ ...m, content: typeof m.content === "string" ? newText : m.content });
      continue; // 摘掉档案块后为空的消息直接丢弃
    }
    out.push(m);
  }
  return out;
}

// 项目记忆文本（.workbuddy\memory\MEMORY.md）：存在时追加到 prompt 末尾。
// 追加在 flatten 之后的纯文本层，不经过 flatten/cleanHistory 裁剪，保证一定到达模型。
function appendProjectMemory(prompt) {
  const proj = getProjectMemory();
  if (!proj) return prompt;
  return `${prompt}\n\n# 项目记忆（来自 .workbuddy\\memory\\MEMORY.md）\n\n${proj}`;
}

// 探测 codebuddy.js（CLI agent 引擎）
const INSTALL_CANDIDATES = [
  process.env.WORKBUDDY_CLI,
  join(process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local"), "Programs", "WorkBuddy",
    "resources", "app.asar.unpacked", "cli", "dist", "codebuddy.js"),
  "C:\\Program Files\\WorkBuddy\\resources\\app.asar.unpacked\\cli\\dist\\codebuddy.js",
];
const CLI = INSTALL_CANDIDATES.find((p) => p && existsSync(p));
if (!CLI) {
  console.error("[bridge] 未找到 codebuddy.js，请设置 WORKBUDDY_CLI 指向 WorkBuddy 的 cli/dist/codebuddy.js");
  process.exit(1);
}

// 模型表（install.mjs 生成）
const MODELS_FILE = join(__dirname, "workbuddy-models.json");
let MODELS = {};
if (existsSync(MODELS_FILE)) {
  try { MODELS = JSON.parse(readFileSync(MODELS_FILE, "utf8")); } catch { MODELS = {}; }
}

function json(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Access-Control-Allow-Origin": "*" });
  res.end(body);
}

function flattenMessages(messages) {
  const roleLabel = { system: "系统指令", user: "用户", assistant: "助手" };
  return (messages || [])
    .map((m) => {
      const role = roleLabel[m.role] || m.role;
      if (m.role === "tool") return `[工具结果]\n${extractText(m.content)}`;
      const parts = [];
      const content = extractText(m.content);
      if (content) parts.push(content);
      if (Array.isArray(m.tool_calls)) {
        for (const tc of m.tool_calls) {
          const fn = tc.function || {};
          parts.push(`<tool_call>[{"name":"${fn.name}","arguments":${fn.arguments || "{}"}}]</tool_call>`);
        }
      }
      return `[${role}]\n${parts.join("\n")}`;
    })
    .join("\n\n");
}

// 清洗历史：过滤 harness 注入的报错/拒答类消息 + 裁剪到最近 N 条
function cleanHistory(messages, max) {
  const noise = /本轮运行失败|PI_AI_ERROR|抱歉，系统检测|无法响应|敏感内容|No API key/i;
  const list = (messages || []).filter((m) => {
    const text = extractText(m);
    return !(m.role === "assistant" && noise.test(text));
  });
  return list.slice(-(max || 12));
}

// 普通聊天模式：清洗 + 前置引导指令（避免复读历史拒答）
function cleanMessages(messages) {
  const tail = cleanHistory(messages, 12);
  tail.unshift({
    role: "system",
    content:
      "你是 WorkBuddy 的 agent 助手。直接、简洁地回答用户问题。" +
      "如果用户只发测试消息（如 test），正常回应一句即可。" +
      "不要复读历史中的报错或拒答模板，不要说自己无法响应、不要使用任何'抱歉'式拒答。",
  });
  return tail;
}

function extractText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.filter((p) => p.type === "text").map((p) => p.text || "").join("");
  }
  return "";
}

// 从 CLI stream-json 事件里抽取思考链文本（reasoning/thinking 字段形态不唯一，全部兜底）
function extractThinking(ev) {
  if (!ev || typeof ev !== "object") return "";
  const pick = (v) => {
    if (typeof v === "string") return v;
    if (Array.isArray(v)) return v.map((p) => p?.thinking ?? p?.text ?? "").join("");
    if (v && typeof v === "object") {
      for (const k of ["thinking", "thinkingText", "content", "text"]) {
        if (typeof v[k] === "string" && v[k]) return v[k];
        if (Array.isArray(v[k])) {
          const t = v[k].map((p) => p?.thinking ?? p?.text ?? "").join("");
          if (t) return t;
        }
      }
    }
    return "";
  };
  for (const k of ["thinkingText", "thinking", "reasoning", "reasoning_text", "reasoningContent"]) {
    if (ev[k] !== undefined) {
      const t = pick(ev[k]);
      if (t) return t;
    }
  }
  const mc = ev.message?.content;
  if (Array.isArray(mc)) {
    const t = mc.filter((p) => p?.type === "thinking").map((p) => p?.thinking ?? p?.text ?? "").join("");
    if (t) return t;
  }
  return "";
}

// ===== DSH 工具调用协议（纯生成器模式）=====
// DSH 的 agent 循环带 tools 请求时，模型只负责输出工具调用请求 JSON，
// 工具（含 skill 插件）由 DSH 宿主执行——与 deepseek 原生模型同一链路。

// 工具定义瘦身：插件工具（mcp__*）不进 prompt（DSH 侧的微信支付/腾讯文档/表格等外部服务
// 在 bridge 场景用不到，全量 JSON Schema 每次请求 ~3.5k token 纯浪费）。
// 核心工具定义只保留 name + description(截断 80) + required 字段名，丢掉完整 JSON Schema。
// 实测：45 个工具全量 13998 字符(~3.5k tok) → 瘦身后 ~1.5k 字符(~0.4k tok)。
// 模型缺参调用由 parseToolCalls 的 description 兜底 + invalid tool_call 重试机制处理。
function slimTools(tools) {
  const out = [];
  for (const t of tools) {
    const fn = (t && (t.function || t)) || {};
    const name = fn.name;
    if (!name || name.startsWith("mcp__")) continue; // 插件/外部服务工具不进 prompt
    const params = fn.parameters && typeof fn.parameters === "object" ? fn.parameters : {};
    const required = Array.isArray(params.required) ? params.required.slice(0, 6) : [];
    out.push({
      name,
      description: String(fn.description || name).slice(0, 80),
      ...(required.length ? { required } : {}),
    });
  }
  return out;
}

function buildToolPrompt(messages, tools) {
  const toolsJson = JSON.stringify(slimTools(tools));
  console.log(`[tool-protocol] tools=${tools.length} slimTools=${toolsJson.length} chars (~${Math.round(toolsJson.length / 4)} tok)`);
  return `你是运行在 DSH（DeepSeek Harness）里的 agent 助手。你的工具调用由外部宿主（DSH）执行，你只负责输出调用请求，绝不自己执行任何工具。

可用工具定义（JSON，name 即工具名）：
${toolsJson}

规则：
1. 需要调用工具时，只输出如下格式（严格 JSON，禁止 markdown 代码块、禁止任何其他文字）：
<tool_call>[{"id":"call_1","type":"function","function":{"name":"工具名","arguments":{"参数":"值"}}}]</tool_call>
2. 需要多个工具就放在同一个数组里，一次性输出。
3. 不需要调用工具时，直接输出正常回答文本。
4. 只能使用上面工具定义里出现的 name；arguments 直接写成 JSON 对象（不要写成字符串，不要转义双引号），字段必须符合该工具 JSON Schema。
5. **arguments 必须包含该工具 schema 中标为 required 的所有字段**。DSH 工具普遍要求 description 字段（如 pwsh/Bash 需 command+description，Read 需 file_path+description，Grep 需 pattern+description），缺字段 DSH 会直接报错 missing required property "description" 导致执行失败——务必补全 description。
6. 用户要求查看/修改文件、执行命令、搜索、调用技能（skill）时，先输出对应工具调用，拿到结果后再继续回答。
7. 如果历史里已有工具调用和工具结果，基于这些结果继续回答或继续调用。
8. 禁止用文字描述工具调用（不要写"将调用工具""我会调用工具""需要调用 X 工具"这类话）。还需要调用工具就必须输出 <tool_call>；已经能回答就直接用文字回答。

对话历史：
${flattenMessages(messages)}`;
}

// 模型手写 JSON 常有两类低级错误，这里做容错修复（仅在不破坏合法 JSON 时生效）：
// 1) 反斜杠转义：Windows 路径常写成 C:\Program（\P 非法转义）→ 补成 C:\\Program
// 2) 花括号：元素对象常漏掉收尾 }，写成 "}},{" 而非 "}}},{" → 在数组元素边界补 }
const repairBackslash = (s) => s.replace(/\\([^"\\/bfnrtu])/g, "\\\\$1");
function repairBalanced(s) {
  let out = "", depth = 0, inStr = false, esc = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inStr) {
      out += ch;
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; out += ch; continue; }
    if (ch === "{") { depth++; out += ch; continue; }
    if (ch === "}") { if (depth > 0) depth--; out += ch; continue; }
    if (ch === "," && depth === 1) {
      let j = i + 1; while (j < s.length && /\s/.test(s[j])) j++;
      if (s[j] === "{") { out += "}"; depth = 0; }
      out += ch; continue;
    }
    if (ch === "]" && depth === 1) { out += "}"; depth = 0; out += ch; continue; }
    out += ch;
  }
  return out;
}

// 全局单调递增的工具调用序号：DSH 会话内以 (kind+tool-call-id) 建上下文，
// 同一 id 出现两次会导致 "received more than one start Match" 加载失败。
// 模型常从历史 <tool_call> 文本里照抄 call_1 这类 id，所以一律用插件生成的全新唯一 id。
let toolCallSeq = 0;
function nextToolCallId() {
  return `call_${Date.now().toString(36)}_${(toolCallSeq++).toString(36)}`;
}

function parseToolCalls(text) {
  if (!text) return null;
  const tryParse = (s) => {
    try {
      const j = JSON.parse(s.trim());
      return Array.isArray(j) ? j : (j ? [j] : null);
    } catch { return null; }
  };
  const candidates = (s) => {
    const r1 = repairBackslash(s);
    const r2 = repairBalanced(s);
    const r3 = repairBalanced(r1);
    return [s, r1, r2, r3];
  };
  let arr = null;
  const matches = text.matchAll(/<tool_call>([\s\S]*?)<\/tool_call>/g);
  for (const m of matches) {
    for (const c of candidates(m[1])) {
      arr = tryParse(c);
      if (arr) break;
    }
    if (arr) break;
  }
  if (!arr) {
    const li = text.lastIndexOf("<tool_call>");
    if (li >= 0) {
      for (const c of candidates(text.slice(li + "<tool_call>".length))) {
        arr = tryParse(c);
        if (arr) break;
      }
    }
  }
  if (!arr) {
    for (const c of candidates(text)) {
      arr = tryParse(c);
      if (arr) break;
    }
  }
  if (!arr || !arr.length) return null;
  const calls = [];
  for (let i = 0; i < arr.length; i++) {
    const c = arr[i];
    if (!c || typeof c !== "object") return null;
    const fn = c.function || c;
    const name = fn && fn.name;
    if (typeof name !== "string" || !name) return null;
    let argsObj = {};
    if (fn.arguments && typeof fn.arguments === "object" && !Array.isArray(fn.arguments)) {
      argsObj = fn.arguments;
    } else if (typeof fn.arguments === "string" && fn.arguments.trim()) {
      try { argsObj = JSON.parse(fn.arguments); } catch { argsObj = {}; }
    }
    if (!argsObj || typeof argsObj !== "object" || Array.isArray(argsObj)) argsObj = {};
    // 模型偶发把工具参数扁平化到 function 的兄弟字段（{name,command,description} 而非
    // 嵌套在 arguments 里），上面解析不到 arguments → 把这些字段收集进参数，
    // 否则会被判定为"空参数调用"而跳过，最终整条只剩 （完成）
    if (!Object.keys(argsObj).length) {
      for (const k of Object.keys(fn)) {
        if (k === "name" || k === "id" || k === "type" || k === "arguments") continue;
        if (fn[k] !== undefined) argsObj[k] = fn[k];
      }
    }
    // DSH 工具 schema 普遍要求 description 字段，模型偶发省略会导致
    // "missing required property \"description\"" 执行失败 → 兜底补上
    if (argsObj.description === undefined) argsObj.description = `执行工具 ${name}`;
    // 空参数调用（模型只给了 description，没给任何真实参数，如 pwsh 缺 command）
    // 会被 DSH 拒绝执行 → 跳过该调用，全空则整体视为解析失败，交给重试修正
    const hasReal = Object.keys(argsObj).some((k) => k !== "description" && argsObj[k] !== undefined && argsObj[k] !== null && argsObj[k] !== "");
    if (!hasReal) continue;
    calls.push({
      id: nextToolCallId(),
      type: "function",
      function: {
        name,
        arguments: JSON.stringify(argsObj),
      },
    });
  }
  return calls.length ? calls : null;
}

async function runToolGen(model, prompt) {
  // 纯生成模式：禁用 codebuddy 自身工具（__none__ 不在注册表 → 空工具集），
  // 只取模型文本输出再解析成 tool_calls（工具由 DSH 宿主执行，codebuddy 绝不执行）
  const args = ["-p", "--model", model, "--output-format", "json", "--tools", "__none__"];
  if (SYSTEM_PROMPT) args.push("--system-prompt", SYSTEM_PROMPT);
  let resultJson = "";
  await runCodebuddy(args, prompt, (line) => { resultJson += line; });
  console.log(`[tool-protocol] model=${model} raw=${resultJson.slice(0, 6000)}`);
  let events = [];
  try {
    const parsed = JSON.parse(resultJson);
    events = Array.isArray(parsed) ? parsed : [parsed];
  } catch { events = []; }
  const resultEv = [...events].reverse().find((e) => e && e.type === "result");
  const text = (resultEv && resultEv.result) || "";
  const calls = parseToolCalls(text);
  if (!calls && /<tool_call>|"name"/.test(text)) {
    const hasBlock = /<\/tool_call>/.test(text);
    console.log(`[tool-protocol] model=${model} PARSE_FAIL hasClose=${hasBlock} len=${text.length} text=${JSON.stringify(text)}`);
  }
  const reasoning = extractThinking(resultEv) || (resultEv && (resultEv.reasoning ?? resultEv.thinking)) ||
    events.map((e) => extractThinking(e)).filter(Boolean).join("");
  return { text, calls, reasoning };
}

async function handleToolChat(res, body, model, stream, toolDefs) {
  // 工具模式省点：历史只保留最近 8 条（过滤噪声），减少每轮输入 token；
  // DSH system 消息与 AGENTS.md 用户档案已剥离，项目记忆追加到 prompt 末尾
  const prompt = appendProjectMemory(
    buildToolPrompt(cleanHistory(stripUserMemoryProfile(stripSystemMessages(body.messages)), 8), toolDefs)
  );
  let { text, calls, reasoning } = await runToolGen(model, prompt);
  // 兜底重试：codebuddy 偶发“引擎因空工具集无法执行工具而短路”返回空结果，
  // 再跑一次并强制模型直接输出文字，避免 DSH 端只显示 （完成）
  if (!(text || "").trim() && !calls) {
    console.log("[tool-protocol] empty result, retry with text-answer instruction");
    const retry = await runToolGen(model, prompt + "\n\n注意：如果还需要调用工具，请正常输出 <tool_call>；如果上面的工具结果/上下文已经足够回答用户，请直接用文字给出最终回答。");
    text = retry.text; calls = retry.calls; reasoning = reasoning || retry.reasoning;
  }
  // 兜底：模型输出了 <tool_call> 但参数为空/解析失败（如 pwsh 缺 command），
  // 定向重试一次让模型补全必填字段，而不是把原始 <tool_call> 文本漏给用户
  if (!calls && /<tool_call>/.test(text || "")) {
    console.log("[tool-protocol] invalid tool_call, retry with full-args instruction");
    const retry = await runToolGen(model, prompt + "\n\n注意：你上一次输出的 <tool_call> 参数为空或缺少必填字段（如 pwsh/Bash 必须提供 command 参数），DSH 已拒绝执行。请重新输出 <tool_call>，arguments 必须包含该工具 schema 中标为 required 的所有字段；若已能回答用户，请直接用文字回答。");
    if (retry.calls || (retry.text || "").trim()) { text = retry.text; calls = retry.calls; reasoning = reasoning || retry.reasoning; }
  }
  // 兜底：无文本且无工具调用时，避免 DSH 报 "completed response with no content"
  const stripToolCall = (s) => (s || "").replace(/<tool_call>[\s\S]*?(?:<\/tool_call>|$)/g, "").trim();
  const fallbackText = stripToolCall(text) ||
    (reasoning ? "（已完成推理，无文本输出）" : "（完成）");

  const send = stream
    ? (obj) => { if (stream) res.write(`data: ${JSON.stringify(obj)}\n\n`); }
    : null;

  if (stream) {
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });
    send({ id: `wb-${Date.now()}`, object: "chat.completion.chunk", model, choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] });
    if (reasoning) {
      send({ id: `wb-${Date.now()}`, object: "chat.completion.chunk", model, choices: [{ index: 0, delta: { reasoning_content: reasoning }, finish_reason: null }] });
    }
    if (calls) {
      calls.forEach((c, i) => {
        send({ id: `wb-${Date.now()}`, object: "chat.completion.chunk", model, choices: [{ index: 0, delta: { tool_calls: [{ index: i, id: c.id, type: "function", function: { name: c.function.name, arguments: c.function.arguments } }] }, finish_reason: null }] });
      });
      send({ id: `wb-${Date.now()}`, object: "chat.completion.chunk", model, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] });
    } else {
      send({ id: `wb-${Date.now()}`, object: "chat.completion.chunk", model, choices: [{ index: 0, delta: { content: fallbackText }, finish_reason: null }] });
      send({ id: `wb-${Date.now()}`, object: "chat.completion.chunk", model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
    }
    res.write("data: [DONE]\n\n");
    res.end();
    return;
  }

  const msg = { role: "assistant", content: calls ? null : fallbackText };
  if (calls) msg.tool_calls = calls;
  if (reasoning) msg.reasoning_content = reasoning;
  return json(res, 200, {
    id: `wb-${Date.now()}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, message: msg, finish_reason: calls ? "tool_calls" : "stop" }],
    usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
  });
}

// 裁剪环境变量：保留工作必需项，丢弃超长条目（Windows CreateProcess 环境块
// 上限约 32767 字符，超长即 ENAMETOOLONG）。
function sanitizeEnv(env, extraKeys = []) {
  const keep = new Set([
    "PATH", "SystemRoot", "windir", "TEMP", "TMP", "USERPROFILE",
    "LOCALAPPDATA", "APPDATA", "HOMEDRIVE", "HOMEPATH", "COMSPEC",
    "PATHEXT", "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE",
    "PROCESSOR_IDENTIFIER", "COMPUTERNAME", "USERNAME", "SESSIONNAME",
    "NODE_PATH", "WORKBUDDY_PORT", "WORKBUDDY_CLI", "WORKBUDDY_TOOLS", "WORKBUDDY_CWD",
    "WORKBUDDY_PROJECT_MEMORY", "DSH_HOME",
    ...extraKeys,
  ]);
  const out = {};
  for (const [k, v] of Object.entries(env || {})) {
    if (v === undefined) continue;
    if (!keep.has(k) && v.length > 2000) continue; // 丢弃超长噪音变量
    out[k] = v;
  }
  return out;
}

function runCodebuddy(args, input, onLine) {
  const runCwd = resolveDshWorkspace();
  console.log(`[bridge] spawn codebuddy cwd=${runCwd} args=${args.join(" ").slice(0, 400)}`);
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      cwd: runCwd,
      // Windows 环境块上限 ~32KB；DSH 宿主注入的超长变量（NODE_OPTIONS、
      // 巨型 PATH、技能/会话路径等）会让 CreateProcess 抛 ENAMETOOLONG，
      // 这里只保留 CLI 必要的最小环境。
      // 另：关闭 codebuddy 的 auto-memory 注入——bridge 场景（--tools __none__/只读工具）
      // 用不到其记忆系统，每次 spawn 注入的记忆系统说明是纯 token 浪费。
      // CODEBUDDY_DISABLE_AUTO_MEMORY 是 per-process 环境变量，只影响本子进程，
      // 不影响 WorkBuddy 桌面端；WORKBUDDY_AUTO_MEMORY=1 可恢复。
      env: sanitizeEnv({
        ...process.env,
        CODEBUDDY_DISABLE_AUTO_MEMORY: process.env.WORKBUDDY_AUTO_MEMORY === "1" ? "0" : "1",
      }),
    });
    let stderr = "";
    const timer = setTimeout(() => { child.kill(); rejectRun(new Error("codebuddy 超时（300s）")); }, 300000);
    // 提示词走 stdin（避免 Windows 命令行长度限制 ENAMETOOLONG）
    child.stdin.on("error", () => {});
    child.stdin.end(input);
    child.stderr.on("data", (d) => {
      const s = d.toString();
      stderr += s;
      console.error(`[codebuddy stderr] ${s.trim().slice(0, 2000)}`);
    });
    child.stdout.on("data", (d) => {
      const text = d.toString();
      for (const line of text.split(/\r?\n/)) {
        const t = line.trim();
        if (t) onLine(t);
      }
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0 && stderr.trim()) rejectRun(new Error(stderr.trim().slice(0, 500)));
      else resolveRun();
    });
    child.on("error", rejectRun);
  });
}

async function handleChat(req, res) {
  let raw = "";
  for await (const chunk of req) raw += chunk;
  let body;
  try { body = JSON.parse(raw || "{}"); } catch { return json(res, 400, { error: { message: "Invalid JSON body" } }); }
  if (process.env.WORKBUDDY_DEBUG_DUMP) {
    try {
      appendFileSync(join(__dirname, "..", "req-dump.log"), JSON.stringify({
        t: new Date().toISOString(),
        model: body.model,
        stream: !!body.stream,
        toolDefs: (body.tools || []).length,
        keys: Object.keys(body),
        messages: (body.messages || []).map((m) => ({
          role: m.role,
          s: typeof m.content === "string" ? m.content.slice(0, 400) : JSON.stringify(m.content).slice(0, 400),
        })),
      }) + "\n", "utf8");
    } catch (e) { console.error("[bridge] debug dump failed:", e.message); }
  }

  const model = typeof body.model === "string" ? body.model : "auto";
  if (!MODELS[model]) return json(res, 404, { error: { message: `未知模型: ${model}` } });
  const stream = !!body.stream;
  // DSH agent 循环带 tools（含 skill 插件）时走纯生成器协议：模型输出 tool_calls，DSH 执行
  const toolDefs = (Array.isArray(body.tools) ? body.tools : []).filter((t) => t && t.function && t.function.name);
  // DSH system 消息与 AGENTS.md 用户档案剥离，项目记忆追加到 prompt 末尾
  let prompt = appendProjectMemory(flattenMessages(cleanMessages(stripUserMemoryProfile(stripSystemMessages(body.messages)))));
  const baseArgs = ["-p", "--model", model, "--output-format", stream ? "stream-json" : "json", "--tools", TOOLS];
  if (SYSTEM_PROMPT) baseArgs.push("--system-prompt", SYSTEM_PROMPT);
  if (!prompt.trim()) return json(res, 400, { error: { message: "empty messages" } });

  try {
    if (toolDefs.length) return await handleToolChat(res, body, model, stream, toolDefs);
    if (stream) {
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      const send = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
      send({ id: `wb-${Date.now()}`, object: "chat.completion.chunk", model, choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] });
      let full = "";
      let fullReasoning = "";
      await runCodebuddy(baseArgs, prompt, (line) => {
        let ev;
        try { ev = JSON.parse(line); } catch { return; }
        if (ev.type === "reasoning") {
          // 思考链：转发为 reasoning_content（DeepSeek 兼容字段，DSH 会渲染）
          const rt = extractThinking(ev);
          if (rt) {
            fullReasoning += rt;
            send({ id: `wb-${Date.now()}`, object: "chat.completion.chunk", model, choices: [{ index: 0, delta: { reasoning_content: rt }, finish_reason: null }] });
          }
        } else if (ev.type === "assistant") {
          // assistant 消息里可能混着 thinking 块
          const rt = extractThinking(ev);
          if (rt) {
            fullReasoning += rt;
            send({ id: `wb-${Date.now()}`, object: "chat.completion.chunk", model, choices: [{ index: 0, delta: { reasoning_content: rt }, finish_reason: null }] });
          }
          const text = extractText(ev.message?.content);
          if (text) {
            full += text;
            send({ id: `wb-${Date.now()}`, object: "chat.completion.chunk", model, choices: [{ index: 0, delta: { content: text }, finish_reason: null }] });
          }
        } else if (ev.type === "function_call") {
          // agent 正在调用工具：转成可见文本，避免最终空输出
          const fn = ev.name || ev.function?.name || ev.message?.tool_use?.name || "";
          const line = fn ? `[正在调用工具 ${fn}...]` : "[正在调用工具...]";
          full += line;
          send({ id: `wb-${Date.now()}`, object: "chat.completion.chunk", model, choices: [{ index: 0, delta: { content: line }, finish_reason: null }] });
        } else if (ev.type === "result") {
          // 兜底：agent 只调了工具没输出文本时，避免 DSH 报 "no content"
          if (!full && fullReasoning) {
            const line = "（已完成推理，无文本输出）";
            full += line;
            send({ id: `wb-${Date.now()}`, object: "chat.completion.chunk", model, choices: [{ index: 0, delta: { content: line }, finish_reason: null }] });
          } else if (!full) {
            const line = "（完成）";
            full += line;
            send({ id: `wb-${Date.now()}`, object: "chat.completion.chunk", model, choices: [{ index: 0, delta: { content: line }, finish_reason: null }] });
          }
          send({ id: `wb-${Date.now()}`, object: "chat.completion.chunk", model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
          res.write("data: [DONE]\n\n");
        }
      }).catch((e) => {
        send({ id: "wb-err", object: "chat.completion.chunk", model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
        res.write(`data: ${JSON.stringify({ error: { message: e.message } })}\n\n`);
        res.write("data: [DONE]\n\n");
      });
      res.end();
      return;
    }

    // 非流式：--output-format json，CLI 输出为事件数组（最后一项 type:"result"）。
    // 从事件流里抽取最终 result 与思考链，而不是对数组整体取 .result。
    let resultJson = "";
    await runCodebuddy(baseArgs, prompt, (line) => { resultJson += line; });
    let events = [];
    try {
      const parsed = JSON.parse(resultJson);
      events = Array.isArray(parsed) ? parsed : [parsed];
    } catch { events = []; }
    const resultEv = [...events].reverse().find((e) => e && e.type === "result");
    const text = (resultEv && resultEv.result) || "";
    const msg = { role: "assistant", content: String(text).trim() || "（完成）" };
    const thinkingParts = [];
    for (const ev of events) {
      if (ev && (ev.type === "reasoning" || ev.type === "assistant")) {
        const rt = extractThinking(ev);
        if (rt) thinkingParts.push(rt);
      }
    }
    if (thinkingParts.length) msg.reasoning_content = thinkingParts.join("");
    return json(res, 200, {
      id: (resultEv && resultEv.session_id) || `wb-${Date.now()}`,
      object: "chat.completion",
      created: Math.floor(Date.now() / 1000),
      model,
      choices: [{ index: 0, message: msg, finish_reason: "stop" }],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    });
  } catch (e) {
    return json(res, 502, { error: { message: `WorkBuddy agent 调用失败: ${e.message}` } });
  }
}

function handleModels(req, res) {
  const data = Object.values(MODELS).map((m) => ({
    id: m.id, object: "model", owned_by: "workbuddy", name: m.name,
    contextWindow: m.contextWindow, maxTokens: m.maxTokens, reasoning: m.reasoning,
  }));
  return json(res, 200, { object: "list", data });
}

const server = createServer((req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
  if (req.method === "POST" && url.pathname === "/v1/chat/completions") return handleChat(req, res);
  if (req.method === "GET" && url.pathname === "/v1/models") return handleModels(req, res);
  if (req.method === "GET" && url.pathname === "/health") return json(res, 200, { ok: true, cli: CLI, models: Object.keys(MODELS).length, cwd: resolveDshWorkspace() });
  return json(res, 404, { error: { message: "not found" } });
});

server.on("error", (e) => {
  if (e.code === "EADDRINUSE") {
    console.error(`[bridge] 端口 ${PORT} 已被占用。请先结束占用进程（或运行 setup.ps1 自动清理）后重试。`);
    process.exit(1);
  }
  console.error(`[bridge] 启动失败: ${e.message}`);
  process.exit(1);
});
server.listen(PORT, "127.0.0.1", () => {
  console.log(`[bridge] WorkBuddy agent 桥接就绪: http://127.0.0.1:${PORT}/v1`);
  console.log(`[bridge] CLI: ${CLI}`);
  console.log(`[bridge] 模型数: ${Object.keys(MODELS).length}（工具白名单: ${TOOLS}）`);
  console.log(`[bridge] codebuddy 工作目录: ${resolveDshWorkspace()}（WORKBUDDY_CWD 显式设置时优先）`);
  console.log("[bridge] DSH 配置: baseUrl=http://127.0.0.1:" + PORT + "/v1  apiKey=任意占位（桥接复用 WorkBuddy 登录态）");
});
