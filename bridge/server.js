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
import { existsSync, readFileSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.WORKBUDDY_PORT || 8096);
// 工具白名单（Claude Code 系工具名）。
// 注意：全量列表会导致 CLI 空输出（某些工具名让 agent 初始化异常），
// 默认只读安全集 Read,Grep,Glob；确认稳定后可逐个加回，或经 WORKBUDDY_TOOLS 覆盖
const TOOLS = process.env.WORKBUDDY_TOOLS || "Read,Grep,Glob";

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
          parts.push(`（调用工具 ${fn.name}，参数: ${fn.arguments}）`);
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

function buildToolPrompt(messages, tools) {
  const toolsJson = JSON.stringify(tools.map((t) => t.function || t).slice(0, 60));
  return `你是运行在 DSH（DeepSeek Harness）里的 agent 助手。你的工具调用由外部宿主（DSH）执行，你只负责输出调用请求，绝不自己执行任何工具。

可用工具定义（JSON，name 即工具名）：
${toolsJson}

规则：
1. 需要调用工具时，只输出如下格式（严格 JSON，禁止 markdown 代码块、禁止任何其他文字）：
<tool_call>[{"id":"call_1","type":"function","function":{"name":"工具名","arguments":"{\\"参数\\":\\"值\\"}"}}]</tool_call>
2. 需要多个工具就放在同一个数组里，一次性输出。
3. 不需要调用工具时，直接输出正常回答文本。
4. 只能使用上面工具定义里出现的 name；arguments 必须是符合该工具 JSON Schema 的字符串化 JSON。
5. 用户要求查看/修改文件、执行命令、搜索、调用技能（skill）时，先输出对应工具调用，拿到结果后再继续回答。
6. 如果历史里已有工具调用和工具结果，基于这些结果继续回答或继续调用。

对话历史：
${flattenMessages(messages)}`;
}

function parseToolCalls(text) {
  if (!text) return null;
  let arr = null;
  const m = text.match(/<tool_call>([\s\S]*?)<\/tool_call>/);
  if (m) {
    try {
      const j = JSON.parse(m[1].trim());
      arr = Array.isArray(j) ? j : [j];
    } catch { /* 继续尝试整体解析 */ }
  }
  if (!arr) {
    try {
      const j = JSON.parse(text.trim());
      arr = Array.isArray(j) ? j : null;
    } catch { /* 非 JSON，视为纯文本回答 */ }
  }
  if (!arr || !arr.length) return null;
  const calls = [];
  for (let i = 0; i < arr.length; i++) {
    const c = arr[i];
    if (!c || typeof c !== "object") return null;
    const fn = c.function || c;
    const name = fn && fn.name;
    if (typeof name !== "string" || !name) return null;
    calls.push({
      id: typeof c.id === "string" && c.id ? c.id : `call_${Date.now()}_${i}`,
      type: "function",
      function: {
        name,
        arguments: typeof fn.arguments === "string" ? fn.arguments : JSON.stringify(fn.arguments ?? {}),
      },
    });
  }
  return calls;
}

async function handleToolChat(res, body, model, stream, toolDefs) {
  // 工具模式省点：历史只保留最近 8 条（过滤噪声），减少每轮输入 token
  const prompt = buildToolPrompt(cleanHistory(body.messages, 8), toolDefs);
  // 纯生成模式：禁用 codebuddy 自身工具（__none__ 不在注册表 → 空工具集），
  // 只取模型文本输出再解析成 tool_calls
  const args = ["-p", "--model", model, "--output-format", "json", "--tools", TOOLS];
  let resultJson = "";
  await runCodebuddy(args, prompt, (line) => { resultJson += line; });
  console.log(`[tool-protocol] model=${model} raw=${resultJson.slice(0, 2000)}`);
  let events = [];
  try {
    const parsed = JSON.parse(resultJson);
    events = Array.isArray(parsed) ? parsed : [parsed];
  } catch { events = []; }
  const resultEv = [...events].reverse().find((e) => e && e.type === "result");
  const text = (resultEv && resultEv.result) || "";
  const calls = parseToolCalls(text);
  const reasoning = extractThinking(resultEv) || (resultEv && (resultEv.reasoning ?? resultEv.thinking)) ||
    events.map((e) => extractThinking(e)).filter(Boolean).join("");
  // 兜底：无文本且无工具调用时，避免 DSH 报 "completed response with no content"
  const fallbackText = (text || "").trim() ||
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
    "NODE_PATH", "WORKBUDDY_PORT", "WORKBUDDY_CLI", "WORKBUDDY_TOOLS",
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
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      // Windows 环境块上限 ~32KB；DSH 宿主注入的超长变量（NODE_OPTIONS、
      // 巨型 PATH、技能/会话路径等）会让 CreateProcess 抛 ENAMETOOLONG，
      // 这里只保留 CLI 必要的最小环境。
      env: sanitizeEnv(process.env),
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

  const model = typeof body.model === "string" ? body.model : "auto";
  if (!MODELS[model]) return json(res, 404, { error: { message: `未知模型: ${model}` } });
  const stream = !!body.stream;
  // DSH agent 循环带 tools（含 skill 插件）时走纯生成器协议：模型输出 tool_calls，DSH 执行
  const toolDefs = (Array.isArray(body.tools) ? body.tools : []).filter((t) => t && t.function && t.function.name);
  const prompt = flattenMessages(cleanMessages(body.messages));
  const baseArgs = ["-p", "--model", model, "--output-format", stream ? "stream-json" : "json", "--tools", TOOLS];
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
  if (req.method === "GET" && url.pathname === "/health") return json(res, 200, { ok: true, cli: CLI, models: Object.keys(MODELS).length });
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
  console.log("[bridge] DSH 配置: baseUrl=http://127.0.0.1:" + PORT + "/v1  apiKey=任意占位（桥接复用 WorkBuddy 登录态）");
});
