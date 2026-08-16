#!/usr/bin/env node
/**
 * workbuddy-dsh-plugin 安装/生成脚本
 * 读取 WorkBuddy(CodeBuddy Code 桌面版) 的模型注册表，生成：
 *   1. bridge/workbuddy-models.json —— 桥接服务 /v1/models 使用的模型表
 *   2. 注册到 DSH 的 pi-ai provider 数据（dist/providers/data/workbuddy.json）
 *
 * 模型来源：
 *   - WorkBuddy 内置 product.json 的 models 数组（腾讯网关模型，无法用 API Key 直连）
 *   - 用户自定义模型 ~/.workbuddy/models.json（custom-local:*，含本地 LM Studio 等）
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync, copyFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_DIR = __dirname; // install.mjs 位于插件根目录
const BRIDGE_DIR = join(PLUGIN_DIR, "bridge");

// 默认安装位置（可用 WORKBUDDY_INSTALL_DIR 覆盖；按 %LOCALAPPDATA% 推导，不硬编码用户名）
const INSTALL_DIR = process.env.WORKBUDDY_INSTALL_DIR ||
  join(process.env.LOCALAPPDATA || "C:\\Program Files", "Programs", "WorkBuddy");
// DSH 安装目录（可用 DSH_ROOT 覆盖；按 %APPDATA%\npm 推导，不硬编码用户名）
const DSH_ROOT = process.env.DSH_ROOT ||
  join(process.env.APPDATA || "", "npm", "node_modules", "@deepseek-ai", "dsh");
const PI_AI_DATA = join(DSH_ROOT, "node_modules", "@earendil-works", "pi-ai", "dist", "providers", "data");
const PORT = Number(process.env.WORKBUDDY_PORT || 8096);
const BRIDGE_BASE = `http://127.0.0.1:${PORT}/v1`;

// 账号实际支持的模型（来自 codebuddy CLI 400 报错里的支持清单，唯一权威来源）
// [id, 显示名, contextWindow, maxTokens]
const SUPPORTED_MODELS = [
  ["auto", "Auto", 168000, 32000],
  ["hy3", "Hy3", 192000, 64000],
  ["glm-5.2", "GLM-5.2", 200000, 48000],
  ["glm-5.1", "GLM-5.1", 200000, 48000],
  ["glm-5v-turbo", "GLM-5V-Turbo", 200000, 38000],
  ["minimax-m3", "MiniMax-M3", 200000, 48000],
  ["kimi-k3-1", "Kimi-K3.1", 256000, 32000],
  ["kimi-k2.7", "Kimi-K2.7", 256000, 32000],
  ["kimi-k2.6", "Kimi-K2.6", 256000, 32000],
  ["deepseek-v4-flash", "DeepSeek-V4-Flash", 168000, 32000],
  ["deepseek-v4-pro", "DeepSeek-V4-Pro", 168000, 32000],
  ["glm-5.0-turbo", "GLM-5.0-Turbo", 200000, 48000],
  ["kimi-k2.5", "Kimi-K2.5", 256000, 32000],
  ["minimax-m2.7", "MiniMax-M2.7", 200000, 48000],
  ["deepseek-v3-2-volc", "DeepSeek-V3.2", 96000, 32000],
  ["custom-local:agnes-2.0-flash", "agnes-2.0-flash", 131072, 8192],
  ["custom-local:google/gemma-4-e4b", "google/gemma-4-e4b", 131072, 8192],
  ["custom-local:qwen3.6-35b-a3b-uncensored-hauhaucs-aggressive", "qwen3.6-35b-a3b-uncensored-hauhaucs-aggressive", 131072, 8192],
];

console.log("[install] workbuddy-dsh-plugin（WorkBuddy = CodeBuddy Code 桌面版）");

// 1. 收集模型（以账号支持清单为准，不再用 product.json 全量表）
const models = new Map();
for (const [id, name, contextWindow, maxTokens] of SUPPORTED_MODELS) {
  models.set(id, {
    id, name, contextWindow, maxTokens,
    reasoning: true, toolCall: true, images: id === "glm-5v-turbo",
  });
}
console.log(`[install] 账号支持模型: ${models.size}`);

// 2. 写桥接模型表
mkdirSync(BRIDGE_DIR, { recursive: true });
const bridgeModels = Object.fromEntries(
  [...models.values()].map((m) => [m.id, m])
);
writeFileSync(join(BRIDGE_DIR, "workbuddy-models.json"), JSON.stringify(bridgeModels, null, 2), "utf8");
console.log(`[install] 桥接模型表 -> ${join(BRIDGE_DIR, "workbuddy-models.json")}`);

// 3. 生成 pi-ai provider 数据
const piData = { "openai-completions": {} };
for (const m of models.values()) {
  piData["openai-completions"][m.id] = {
    id: m.id,
    name: m.name,
    api: "openai-completions",
    provider: "workbuddy",
    baseUrl: BRIDGE_BASE,
    reasoning: m.reasoning,
    input: m.images ? ["text", "image"] : ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: m.contextWindow,
    maxTokens: m.maxTokens,
    compat: { supportsStore: false, supportsDeveloperRole: false, supportsReasoningEffort: false },
  };
}
const piFile = join(PI_AI_DATA, "workbuddy.json");
mkdirSync(PI_AI_DATA, { recursive: true });
writeFileSync(piFile, JSON.stringify(piData, null, 2), "utf8");
console.log(`[install] pi-ai provider 数据 -> ${piFile}`);

// 4. 合并到用户 models.json（pi-ai 自定义 provider 入口）
const profileModels = join(homedir(), ".dsh", "profiles", "web", "models.json");
if (existsSync(dirname(profileModels))) {
  try {
    const prev = existsSync(profileModels) ? JSON.parse(readFileSync(profileModels, "utf8")) : {};
    const merged = { ...prev };
    merged["openai-completions"] = { ...(merged["openai-completions"] || {}), ...piData["openai-completions"] };
    writeFileSync(profileModels, JSON.stringify(merged, null, 2), "utf8");
    console.log(`[install] 已合并 -> ${profileModels}`);
  } catch (e) {
    console.warn(`[install] 合并用户 models.json 失败（可忽略）: ${e.message}`);
  }
}

// 5. 把 workbuddy provider 注册进 DSH 设置（dsh-llm-pi-ai 的 llm-pi-ai 段）
//    独立路由 "workbuddy" -> 与 deepseek-official 完全分开
const q = (s) => JSON.stringify(String(s ?? ""));
const modelLines = [...models.values()].map((m) =>
  `        - id: ${q(m.id)}\n          name: ${q(m.name)}\n          contextWindow: ${m.contextWindow}\n          maxTokens: ${m.maxTokens}`
).join("\n");
const llmSection = `llm-pi-ai:
  providers:
    workbuddy:
      displayName: WorkBuddy
      api: openai-completions
      baseURL: ${q(BRIDGE_BASE)}
      apiKeyEnv: WORKBUDDY_API_KEY
      defaultContextWindow: 131072
      defaultMaxTokens: 8192
      models:
${modelLines}
`;

// 5b. 把 WORKBUDDY_API_KEY 写入 DSH 凭据文件（pi-ai 适配器经 apiKeyEnv 解析；
//     桥接不校验 key，占位即可）
const credFile = join(homedir(), ".dsh", ".credentials.yaml");
const CRED_KEY = "WORKBUDDY_API_KEY";
const CRED_VALUE = "wb-dsh-bridge-key";
try {
  let credText = existsSync(credFile) ? readFileSync(credFile, "utf8") : "";
  const credLines = credText.split(/\r?\n/);
  const credIdx = credLines.findIndex((l) => /^WORKBUDDY_API_KEY\s*:/.test(l));
  if (credIdx >= 0) {
    credLines[credIdx] = `${CRED_KEY}: ${CRED_VALUE}`;
  } else {
    credLines.push(`${CRED_KEY}: ${CRED_VALUE}`);
  }
  writeFileSync(credFile, credLines.join("\n").replace(/\n{3,}/g, "\n\n"), "utf8");
  console.log(`[install] 已写入凭据 ${CRED_KEY} -> ${credFile}`);
} catch (e) {
  console.warn(`[install] 写凭据失败（请手动在 ${credFile} 加 ${CRED_KEY}: <任意值>）: ${e.message}`);
}

const settingsFile = process.env.WORKBUDDY_SETTINGS || join(homedir(), ".dsh", "settings.yaml");
if (existsSync(settingsFile)) {
  let text = readFileSync(settingsFile, "utf8");
  const lines = text.split(/\r?\n/);
  const idx = lines.findIndex((l) => /^llm-pi-ai\s*:/.test(l));
  if (idx >= 0) {
    // 替换该顶层段（直到下一个顶层级键/注释/空行后的顶层级键）
    let end = idx + 1;
    while (end < lines.length && (/^\s/.test(lines[end]) || lines[end].trim() === "")) end++;
    lines.splice(idx, end - idx, llmSection.trimEnd());
    text = lines.join("\n").replace(/\n{3,}/g, "\n\n");
  } else {
    text = text.replace(/\s*$/, "\n") + "\n" + llmSection.trimEnd() + "\n";
  }
  writeFileSync(settingsFile, text, "utf8");
  console.log(`[install] 已注册 provider "workbuddy" -> ${settingsFile}`);
  console.log("[install] DSH 模型选择器将出现独立分组 WorkBuddy（与 deepseek-official 分开）");
} else {
  console.warn(`[install] 未找到 DSH settings.yaml（${settingsFile}），请手动添加 llm-pi-ai 段`);
}

console.log("\n[install] 完成。若 DSH 仍报 No API key，请重启 DeepSeek Harness（凭据文件在启动时加载）后再试。");
