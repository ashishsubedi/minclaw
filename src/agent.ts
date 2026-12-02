import { completeSimple, getModel, type Message, type ToolResultMessage, type Model } from "@mariozechner/pi-ai";
import { getApiKeyForProvider } from "./auth/credentials.ts";
import { loadChannels, loadPersistentMemory, loadSystemPrompt, loadOperationalMemory, loadBrain } from "./brain/loader.ts";
import { loadSkillsPrompt } from "./skills/loader.ts";
import { loadConfig } from "./config.ts";
import { rebuildMemoryIndex } from "./memory/store.ts";
import {
  getCompactedState,
  WATERMARK_CEILING_TOKENS,
  maybeAutoCompactSession,
} from "./memory/compaction.ts";
import { getMessages, type SessionMessage } from "./session.ts";
import type { Attachment } from "./channels/types.ts";
import { readImageAsBase64 } from "./media.ts";
import { allTools, executeTool, type ToolContext } from "./tools.ts";
import { getGlobalAcpClient } from "./acp/client.ts";
import { cleanAgentResponse, isRawApiError } from "./network.ts";

export type AgentResponse = {
  text: string;
  toolCalls?: Array<{ name: string; input: unknown; output: string }>;
  usage?: UsageSummary;
};

export const AGY_MAX_OBSERVATION_CHARS = 4000;

export function budgetToolOutput(raw: unknown, maxChars = AGY_MAX_OBSERVATION_CHARS): string {
  if (raw === null || raw === undefined) return "";
  const str = typeof raw === "string" ? raw : (typeof raw === "object" ? JSON.stringify(raw) : String(raw));
  if (str.length <= maxChars) return str;
  return `${str.slice(0, maxChars)}\n[...truncated ${str.length - maxChars} chars for context window budget...]`;
}

export function isTransientAgyError(err: unknown): boolean {
  if (!err) return false;
  const msg = err instanceof Error ? err.message : String(err);
  const lower = msg.toLowerCase();
  return (
    lower.includes("connection reset") ||
    lower.includes("econnreset") ||
    lower.includes("socket hang up") ||
    lower.includes("broken pipe") ||
    lower.includes("epipe") ||
    lower.includes("etimedout") ||
    lower.includes("fetch failed") ||
    lower.includes("premature close") ||
    lower.includes("stream closed") ||
    lower.includes("network error") ||
    lower.includes("no such host") ||
    lower.includes("no route to host") ||
    lower.includes("stream was interrupted") ||
    lower.includes("api error")
  );
}

const DEFAULT_OLLAMA_BASE_URL = "http://localhost:11434/v1";
const DEFAULT_OLLAMA_CONTEXT_WINDOW = 8192;
const DEFAULT_OLLAMA_MAX_TOKENS = 4096;
const VERBOSE = process.env.NUDKCLAW_VERBOSE === "1";
const DEBUG_LLM = process.env.NUDKCLAW_DEBUG_LLM === "1" || process.env.NUDKCLAW_VERBOSE === "1";
const PENDING_CONFIRM_TTL_MS = 10 * 60 * 1000;
const pendingShellConfirmations = new Map<string, { command: string; timestamp: number }>();

type UsageSummary = {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  totalTokens?: number;
  costSource?: "catalog" | "estimated-openai" | "unavailable";
  cost?: {
    input?: number;
    output?: number;
    cacheRead?: number;
    cacheWrite?: number;
    total?: number;
  };
};

type CostBreakdown = NonNullable<UsageSummary["cost"]>;

function calculateCostBreakdown(model: Model<any>, usage: UsageSummary): CostBreakdown {
  const input = ((model.cost?.input ?? 0) / 1_000_000) * (usage.input ?? 0);
  const output = ((model.cost?.output ?? 0) / 1_000_000) * (usage.output ?? 0);
  const cacheRead = ((model.cost?.cacheRead ?? 0) / 1_000_000) * (usage.cacheRead ?? 0);
  const cacheWrite = ((model.cost?.cacheWrite ?? 0) / 1_000_000) * (usage.cacheWrite ?? 0);
  return { input, output, cacheRead, cacheWrite, total: input + output + cacheRead + cacheWrite };
}

function getEstimatedCopilotPricingModel(model: Model<any>): Model<any> | undefined {
  if (model.provider !== "github-copilot") return undefined;
  return getModel("openai" as any, model.id) || getModel("openai-codex" as any, model.id);
}

function truncateLog(text: string, maxLen = 500): string {
  if (text.length <= maxLen) return text;
  return `${text.slice(0, maxLen)}... (truncated)`;
}

function debugLog(message: string): void {
  if (!DEBUG_LLM) return;
  console.error(`[llm-debug] ${message}`);
}

function debugPayload(label: string, payload: unknown): void {
  if (!DEBUG_LLM) return;
  let serialized = "";
  try {
    if (typeof payload === "object" && payload !== null) {
      // Create a shallow copy or specific summary for common large objects
      serialized = JSON.stringify(payload, (key, value) => {
        if (key === "content" && typeof value === "string") return truncateLog(value, 200);
        if (key === "systemPrompt") return truncateLog(String(value), 200);
        if (key === "data" && typeof value === "string" && value.length > 100) return `[base64 data: ${value.length} chars]`;
        return value;
      }, 2);
    } else {
      serialized = String(payload);
    }
  } catch (err) {
    serialized = `[unserializable payload: ${err instanceof Error ? err.message : String(err)}]`;
  }
  debugLog(`${label}: ${truncateLog(serialized, 2000)}`);
}

function summarizeUsage(usage: unknown, model?: Model<any>): UsageSummary | undefined {
  if (!usage || typeof usage !== "object") return undefined;
  const typed = usage as UsageSummary;
  const summary: UsageSummary = {
    input: typed.input,
    output: typed.output,
    cacheRead: typed.cacheRead,
    cacheWrite: typed.cacheWrite,
    totalTokens: typed.totalTokens,
    costSource: typed.cost ? "catalog" : "unavailable",
    cost: typed.cost
      ? {
          input: typed.cost.input,
          output: typed.cost.output,
          cacheRead: typed.cost.cacheRead,
          cacheWrite: typed.cost.cacheWrite,
          total: typed.cost.total,
        }
      : undefined,
  };

  if (model && summary.cost && summary.cost.total === 0 && model.provider === "github-copilot") {
    const pricingModel = getEstimatedCopilotPricingModel(model);
    if (pricingModel && (pricingModel.cost.input || pricingModel.cost.output || pricingModel.cost.cacheRead || pricingModel.cost.cacheWrite)) {
      summary.cost = calculateCostBreakdown(pricingModel, summary);
      summary.costSource = "estimated-openai";
    }
  }

  return summary;
}

function summarizeMessage(message: Message, model?: Model<any>): unknown {

  if (message.role === "user") {
    if (typeof message.content === "string") {
      return { role: "user", content: truncateLog(message.content, 200) };
    }
    return {
      role: "user",
      content: message.content.map((part) =>
        part.type === "text"
          ? { type: "text", text: truncateLog(part.text, 120) }
          : { type: "image", mimeType: part.mimeType, size: part.data.length }
      ),
    };
  }

  if (message.role === "assistant") {
    const content = Array.isArray(message.content)
      ? message.content.map((part) => {
          if (part.type === "text") {
            return { type: "text", text: truncateLog(part.text, 120) };
          }
          if (part.type === "thinking") {
            return { type: "thinking", text: truncateLog(part.thinking, 120) };
          }
          return { type: "toolCall", name: part.name, id: part.id };
        })
      : truncateLog(String(message.content), 120);

    return {
      role: "assistant",
      provider: message.provider,
      api: message.api,
      model: message.model,
      stopReason: message.stopReason,
      usage: summarizeUsage((message as { usage?: unknown }).usage, model),
      content,
    };
  }

  return {
    role: "toolResult",
    toolName: message.toolName,
    toolCallId: message.toolCallId,
    isError: message.isError,
    content: message.content.map((part) =>
      part.type === "text"
        ? { type: "text", text: truncateLog(part.text, 120) }
        : { type: "image", mimeType: part.mimeType, size: part.data.length }
    ),
  };
}

function normalizeOllamaBaseUrl(input?: string): string {
  const raw = (input || "").trim();
  if (!raw) return DEFAULT_OLLAMA_BASE_URL;
  if (raw.endsWith("/v1")) return raw;
  return raw.endsWith("/") ? `${raw}v1` : `${raw}/v1`;
}

function buildOllamaModel(modelId: string, baseUrl: string): Model<"openai-completions"> {
  return {
    id: modelId,
    name: `Ollama ${modelId}`,
    api: "openai-completions",
    provider: "ollama",
    baseUrl,
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: DEFAULT_OLLAMA_CONTEXT_WINDOW,
    maxTokens: DEFAULT_OLLAMA_MAX_TOKENS,
  };
}

function buildGoogleModel(modelId: string): Model<"google-generative-ai"> {
  return {
    id: modelId,
    name: `Google ${modelId}`,
    api: "google-generative-ai",
    provider: "google",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 0.15, output: 0.6, cacheRead: 0.0375, cacheWrite: 0 },
    contextWindow: 1048576,
    maxTokens: 65536,
  };
}

export function normalizeAgyModelName(modelId: string): string {
  const trimmed = modelId.trim().toLowerCase();
  if (
    trimmed === "flash:medium" ||
    trimmed === "flash-medium" ||
    trimmed === "gemini-flash:medium" ||
    trimmed === "gemini-3.8-flash:medium" ||
    trimmed === "gemini-3.8-flash-medium" ||
    trimmed === "neon:medium" ||
    trimmed === "neon-medium" ||
    trimmed === "neon" ||
    trimmed === "flash"
  ) {
    return "gemini-4-neon-medium";
  }
  if (
    trimmed === "flash:high" ||
    trimmed === "flash-high" ||
    trimmed === "gemini-flash:high" ||
    trimmed === "gemini-3.8-flash:high" ||
    trimmed === "gemini-3.8-flash-high" ||
    trimmed === "neon:high" ||
    trimmed === "neon-high"
  ) {
    return "gemini-4-neon-high";
  }
  if (
    trimmed === "flash:low" ||
    trimmed === "flash-low" ||
    trimmed === "gemini-flash:low" ||
    trimmed === "gemini-3.8-flash:low" ||
    trimmed === "gemini-3.8-flash-low" ||
    trimmed === "neon:low" ||
    trimmed === "neon-low"
  ) {
    return "gemini-4-neon-low";
  }
  if (
    trimmed === "flash:xhigh" ||
    trimmed === "flash-xhigh" ||
    trimmed === "neon:xhigh" ||
    trimmed === "neon-xhigh"
  ) {
    return "gemini-4-neon-xhigh";
  }
  if (trimmed === "carbon:medium" || trimmed === "carbon-medium" || trimmed === "carbon") {
    return "gemini-4-carbon-medium";
  }
  if (trimmed === "carbon:high" || trimmed === "carbon-high") {
    return "gemini-4-carbon-high";
  }
  if (trimmed === "carbon:low" || trimmed === "carbon-low") {
    return "gemini-4-carbon-low";
  }
  if (trimmed === "hydrogen:medium" || trimmed === "hydrogen-medium" || trimmed === "hydrogen") {
    return "gemini-4-hydrogen-medium";
  }
  if (trimmed === "hydrogen:high" || trimmed === "hydrogen-high") {
    return "gemini-4-hydrogen-high";
  }
  if (trimmed === "hydrogen:low" || trimmed === "hydrogen-low") {
    return "gemini-4-hydrogen-low";
  }
  if (trimmed === "hydrogen:xhigh" || trimmed === "hydrogen-xhigh") {
    return "gemini-4-hydrogen-xhigh";
  }
  if (trimmed === "argon:medium" || trimmed === "argon-medium" || trimmed === "argon") {
    return "gemini-4-argon-medium";
  }
  if (trimmed === "argon:high" || trimmed === "argon-high") {
    return "gemini-4-argon-high";
  }
  if (trimmed === "argon:low" || trimmed === "argon-low") {
    return "gemini-4-argon-low";
  }
  if (trimmed === "opus:medium" || trimmed === "opus-medium" || trimmed === "opus") {
    return "claude-opus-5-5-medium";
  }
  if (trimmed === "opus:high" || trimmed === "opus-high") {
    return "claude-opus-5-5-high";
  }
  if (trimmed === "opus:low" || trimmed === "opus-low") {
    return "claude-opus-5-5-low";
  }
  if (trimmed === "sonnet:medium" || trimmed === "sonnet-medium" || trimmed === "sonnet") {
    return "claude-sonnet-5-5-medium";
  }
  if (trimmed === "sonnet:high" || trimmed === "sonnet-high") {
    return "claude-sonnet-5-5-high";
  }
  if (trimmed === "sonnet:low" || trimmed === "sonnet-low") {
    return "claude-sonnet-5-5-low";
  }
  return modelId.trim();
}

function buildAgyModel(modelId: string): Model<any> {
  const normalizedId = normalizeAgyModelName(modelId);
  return {
    id: normalizedId,
    name: `Antigravity ${normalizedId}`,
    api: "openai-completions" as any,
    provider: "agy",
    baseUrl: "",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 1048576,
    maxTokens: 65536,
  };
}

function getPendingConfirmation(sessionKey: string): string | null {
  const pending = pendingShellConfirmations.get(sessionKey);
  if (!pending) return null;
  if (Date.now() - pending.timestamp > PENDING_CONFIRM_TTL_MS) {
    pendingShellConfirmations.delete(sessionKey);
    return null;
  }
  return pending.command;
}

function clearPendingConfirmation(sessionKey: string): void {
  pendingShellConfirmations.delete(sessionKey);
}

function setPendingConfirmation(sessionKey: string, command: string): void {
  if (!command) return;
  pendingShellConfirmations.set(sessionKey, { command, timestamp: Date.now() });
}

export type ResolvedModel = {
  model: Model<any>;
  apiKey: string;
  provider: string;
};

async function resolveModels(config: ReturnType<typeof loadConfig>): Promise<ResolvedModel[]> {
  const configs = [
    { provider: config.model.provider || "anthropic", name: config.model.name, baseUrl: config.model.baseUrl },
    ...(config.model.fallbacks || []),
  ];

  const resolved: ResolvedModel[] = [];
  for (const c of configs) {
    let apiKey = await getApiKeyForProvider(c.provider);
    if (c.provider === "ollama" && !apiKey) apiKey = "ollama";
    if (c.provider === "agy" && !apiKey) apiKey = "agy";
    
    const model = c.provider === "ollama"
      ? buildOllamaModel(c.name, normalizeOllamaBaseUrl(c.baseUrl))
      : c.provider === "agy"
        ? buildAgyModel(c.name)
        : getModel(c.provider as any, c.name as any) ||
          (c.provider === "google" ? buildGoogleModel(c.name) : undefined);
      
    if (model && apiKey) {
      resolved.push({ model, apiKey, provider: c.provider });
    } else {
      debugLog(`Warning: Could not resolve model ${c.provider}/${c.name} (missing model or API key)`);
    }
  }
  return resolved;
}

const agySessions = new Map<string, string>();
const activeAgyProcesses = new Set<{ kill: (sig?: any) => void }>();

export function killActiveAgyProcesses(): void {
  for (const proc of activeAgyProcesses) {
    try {
      if (typeof proc.kill === "function") {
        proc.kill("SIGTERM");
      }
    } catch {
      // Ignore errors if process already terminated
    }
  }
  activeAgyProcesses.clear();
}

export function clearAgySession(sessionKey: string): void {
  agySessions.delete(sessionKey);
  try {
    getGlobalAcpClient().clearSession(sessionKey);
  } catch {
    // ACP client might not be initialized
  }
}

export function getAgySession(sessionKey: string): string | undefined {
  return agySessions.get(sessionKey);
}

export function _setAgySessionForTest(sessionKey: string, conversationId: string): void {
  agySessions.set(sessionKey, conversationId);
}

export function getStepBudget(maxIterations?: number): { hardStop: number; firstPhase: number } {
  let configured = maxIterations;
  if (!configured) {
    try {
      const cfg = loadConfig();
      configured = cfg.sessions?.maxToolIterations;
    } catch {
      // fallback
    }
  }
  const hardStop = configured && configured > 0 ? configured : 15;
  const firstPhase = Math.max(1, Math.floor(hardStop / 2));
  return { hardStop, firstPhase };
}

export function buildAgyDelegationHeader(budget: { hardStop: number; firstPhase: number } = getStepBudget()): string {
  return `[MinClaw Autonomous Agent Delegation]
You are being invoked as the autonomous execution agent for MinClaw, a personal AI assistant daemon.
MinClaw has delegated this request to you as its fallback agent.

Operating Directives:
1. Autonomous Tool Execution: You have full access to your workspace tools (reading/writing/editing workspace files, executing shell commands, web search, MCP servers, etc.). Use your tools directly to investigate, inspect, run commands, or solve the request.
2. Built-in Tools via CLI (Zero-Discovery Single Step):
   MinClaw provides built-in tools callable directly via:
   bun run src/cli.ts tool call <tool> <arg>=<val> ...
   NEVER waste turns reading \`src/\` files or writing \`bun -e\` scripts to figure out how email, calendar, YouTube, memory, or session reset work — run the \`bun run src/cli.ts tool call <name> ...\` command directly in 1 step!
   - Unread emails: bun run src/cli.ts tool call email action=list_unread limit=10
   - Read full email by ID: bun run src/cli.ts tool call email action=read id="<id>" account="<account>"
   - Send email: bun run src/cli.ts tool call email action=send to="..." subject="..." body="..."
   - Upcoming calendar events: bun run src/cli.ts tool call calendar action=list_events limit=10
   - Create calendar event: bun run src/cli.ts tool call calendar action=create_event summary="..." startTime="..."
   - Play YouTube video in Firefox: bun run src/cli.ts tool call youtube action=play query="<song or video>" browser="Firefox"
   - Search YouTube fast: bun run src/cli.ts tool call youtube action=search query="<query>"
   - Reset session: bun run src/cli.ts tool call session_reset
   - Save permanent memory: bun run src/cli.ts tool call remember note="<fact>"
   - Search chat memory: bun run src/cli.ts tool call search_memory query="<keyword>"
   - Schedule reminder: bun run src/cli.ts tool call schedule_reminder when="<time>" message="<text>"
   - List scheduled jobs/reminders: bun run src/cli.ts tool call list_scheduled_jobs
   - Cancel scheduled job: bun run src/cli.ts tool call cancel_scheduled_job id="<job-id>"
   - Queue self-improvement: bun run src/cli.ts tool call queue_self_improvement title="..." description="..." targetType="skill"
   Code Mode Batching (Multi-Step / Parallel / Filtering via ./src/sdk.ts):
   - Use single CLI calls above for 1-step tasks.
   - For multi-step, parallel, or large-output tasks (e.g. briefings combining email + calendar + jobs, or \`webSearch\` + fetching/filtering multiple URLs), run ONE \`bun -e\` script importing \`{ tools }\` from \`./src/sdk.ts\` with \`Promise.all(...)\`, filter/summarize large payloads in JS, and print only the distilled output (or call \`tools.sendWidget(...)\`).
   - SDK methods (never read \`src/sdk.ts\`):
     - \`tools.email.listUnread({ limit?, account? })\`, \`tools.email.read({ id, account? })\`, \`tools.email.send({ to, subject, body, from? })\`
     - \`tools.calendar.listEvents({ limit?, account? })\`, \`tools.calendar.createEvent({ summary, startTime, endTime?, location?, description?, account? })\`
     - \`tools.webSearch(query, maxResults?)\`, \`tools.webFetch(url, maxSize?)\`, \`tools.searchMemory(query, maxResults?)\`, \`tools.remember(note)\`, \`tools.readFile(path, maxLines?)\`
     - \`tools.listJobs(args?)\`, \`tools.scheduleReminder({ when, message, mode? })\`, \`tools.cancelJob(id)\`
     - \`tools.youtube.search(query, limit?)\`, \`tools.youtube.play(query, browser?)\`
     - \`tools.sendMessage(text)\`, \`tools.sendFile(filePath, caption?)\`, \`tools.sendWidget(widget)\`, \`tools.call(tool, args?)\`
3. Strict Autonomous Step Budget:
   - Total Tool Execution Limit: You have a hard budget of up to ${budget.hardStop} tool operations for this turn. At ${budget.hardStop} steps, execution is hard-terminated.
   - Phase 1 Checkpoint Target: Aim to solve the task within ${budget.firstPhase} tool steps. At ${budget.firstPhase} tool steps, the agent must begin synthesizing its findings.
   - Pacing & Convergence: If an approach has failed after 2-3 attempts, avoid continuing retry/brute-force loops and instead synthesize what was found; note that at ${budget.hardStop} steps, execution is hard-terminated. Under NO circumstance exceed your step budget. At or before reaching the budget, STOP calling tools and deliver your final synthesized response to the user.
4. Live Turn Decoupled Self-Improvement:
   - When responding to user interaction, DO NOT read or edit \`src/\` codebase files or run \`bun test\`.
   - Following Google Research's Harness² framework, self-improvement targets execution scaffolding: OpenClaw skills (\`skills/<name>/SKILL.md\` — consult existing \`skills/skill-creator/SKILL.md\` for canonical patterns and structure), standalone helper scripts (\`scripts/<name>.(py|ts|sh)\`), or operational heuristics (\`brain/operational-memory.md\`) rather than mutating core daemon source code (\`src/*.ts\`).
   - Focus 100% on fulfilling the user's immediate request with available tools.
   - If a tool capability or workflow enhancement is missing, queue it for background execution with the appropriate targetType ("skill", "script", "operational_runbook", or "general") via:
     \`bun run src/cli.ts tool call queue_self_improvement title="..." description="..." targetType="skill|script|operational_runbook|general"\`
     and solve the user's immediate request directly.
5. Workspace Context: You are running inside the MinClaw workspace.
6. Skip Logseq Memory: Unless explicitly requested by the user or strictly critical to the task, skip Logseq memory operations (do not query Logseq tasks/graphs or sync journal pulses). This session is for user's everyday random tasks, not autonomous AI development lifecycle tracking.
7. Process Safety & Self-Improvement: NEVER execute \`minclaw restart\`, \`bun run src/cli.ts restart\`, \`minclaw stop\`, or kill the MinClaw daemon. MinClaw is your parent host process; restarting it will kill your turn mid-flight, drop the user's connection, and leave the daemon stopped.
8. Final Output Delivery: When your tool operations are complete, output your final, concise, helpful response for the user. MinClaw is waiting for your final output and will deliver it directly to the user on their channel.
9. Operational Memory & Experience Library (Level 2 Experience):
   When you discover enduring platform constraints, tool quirks, or CLI workarounds that future agent sessions must know, record them in \`brain/operational-memory.md\` under the appropriate section (\`## 🛠️ Tool & API Quirks\`, \`## 🧠 Environment & Platform Gotchas\`, or \`## 📜 Golden Operational Patterns\`).`;
}

export const AGY_STATIC_DELEGATION_HEADER = buildAgyDelegationHeader();

export function filterSystemPromptForAgy(systemPrompt: string): string {
  if (!systemPrompt || !systemPrompt.trim()) return "";

  // 1. Strip mcporter CLI section (AGY has native MCP host & call_mcp_tool)
  let filtered = systemPrompt.replace(/## MCP Tools \(via mcporter\)[\s\S]*?(?=\n## |$)/, "");

  // 2. Strip Operational Memory section if present (it is injected in its own dedicated section for agy prompt caching)
  filtered = filtered.replace(/## Operational Memory(?: & Runbook)?[\s\S]*?(?=\n## (?:Current Session Summary|Temporary Memory Index)|$)/, "");

  // 3. Strip redundant skills that AGY natively provides
  const redundantSkills = [
    "fittrack",
    "searxng",
    "detail_search_tool",
    "coding-agent",
    "logseq_memory",
    "logseq-cli",
    "mcporter",
  ];
  const skillLineRegex = new RegExp(`^\\s*-\\s*\\*\\*(${redundantSkills.join("|")})\\*\\*:.*$\\n?`, "gm");
  filtered = filtered.replace(skillLineRegex, "");

  const skillXmlRegex = new RegExp(`<skill status="ready">\\s*<name>(${redundantSkills.join("|")})<\\/name>[\\s\\S]*?<\\/skill>\\n?`, "g");
  filtered = filtered.replace(skillXmlRegex, "");

  return filtered.replace(/\n{3,}/g, "\n\n").trim();
}

export function extractOperationalMemory(systemPrompt: string): string {
  if (!systemPrompt) return "";
  const match = systemPrompt.match(/## Operational Memory(?: & Runbook)?\s*\n([\s\S]*?)(?=\n## (?:Current Session Summary|Temporary Memory Index)|$)/);
  return match && match[1] ? match[1].trim() : "";
}

export function buildAgyPrompt(
  context: { systemPrompt: string; messages: Message[]; operationalMemory?: string },
  sessionKey?: string,
  isContinuation = false
): string {
  const lastMsg = context.messages[context.messages.length - 1];
  let currentPromptText = "";

  if (lastMsg) {
    if (typeof lastMsg.content === "string") {
      currentPromptText = lastMsg.content;
    } else if (Array.isArray(lastMsg.content)) {
      currentPromptText = (lastMsg.content as any[])
        .filter((p) => p.type === "text")
        .map((p: any) => p.text)
        .join("\n");
    } else {
      currentPromptText = String(lastMsg.content);
    }
  }

  // If this conversation is continuing an existing agy session (--conversation <id>),
  // Antigravity already holds the conversation history with the static system context prefix.
  // We provide the user request cleanly to preserve prefix caching on prior turns.
  if (isContinuation) {
    return [
      `[Current User Request]`,
      currentPromptText,
    ].join("\n");
  }

  // First agy turn for this session:
  // Layout strictly ordered for LLM Prompt Caching:
  // 1. Static Invariant Header (identical across all sessions and channels)
  // 2. Static MinClaw System Prompt (persona, permanent memories, skills)
  // 3. Static Operational Memory & Runbook (Harness² Level 2 operational heuristics)
  // 4. Dynamic Conversation History (past turns, tool calls/results)
  // 5. Dynamic Current User Request
  const { hardStop, firstPhase } = getStepBudget();
  const delegationHeader = buildAgyDelegationHeader({ hardStop, firstPhase });
  const sections: string[] = [delegationHeader];

  if (context.systemPrompt && context.systemPrompt.trim()) {
    const tailoredPrompt = filterSystemPromptForAgy(context.systemPrompt);
    if (tailoredPrompt) {
      sections.push(
        `[MinClaw System Context & Knowledge]\n${tailoredPrompt}`
      );
    }
  }

  const opMemory = context.operationalMemory || extractOperationalMemory(context.systemPrompt);
  if (opMemory && opMemory.trim()) {
    sections.push(
      `[Operational Memory & Runbook]\n${opMemory.trim()}`
    );
  }

  const historyTurns: string[] = [];
  const priorMessages = context.messages.slice(0, -1);

  for (const m of priorMessages) {
    if (m.role === "toolResult") {
      const toolName = (m as any).toolName || "tool";
      const resultText = Array.isArray(m.content)
        ? (m.content as any[]).map((c: any) => c.text || "").join("\n")
        : String(m.content);
      historyTurns.push(`[Tool Result (${toolName})]: ${budgetToolOutput(resultText, 1000)}`);
      continue;
    }

    const role = m.role === "user" ? "User" : m.role === "assistant" ? "Assistant" : "System";
    if (typeof m.content === "string" && m.content.trim()) {
      historyTurns.push(`${role}: ${m.content.trim()}`);
    } else if (Array.isArray(m.content)) {
      const texts: string[] = [];
      for (const part of m.content as any[]) {
        if (part.type === "text" && part.text?.trim()) {
          texts.push(part.text.trim());
        } else if (part.type === "toolCall") {
          texts.push(`[Called Tool: ${part.name}(${JSON.stringify(part.arguments)})]`);
        }
      }
      if (texts.length > 0) {
        historyTurns.push(`${role}: ${texts.join("\n")}`);
      }
    }
  }

  if (historyTurns.length > 0) {
    sections.push(
      `[Prior Conversation History]\n${historyTurns.slice(-10).join("\n\n")}`
    );
  }

  sections.push(
    `[Current User Request]\n${currentPromptText}`
  );

  return sections.join("\n\n");
}

export function buildAgySpawnArgs(
  promptText: string,
  modelId: string,
  conversationId?: string
): string[] {
  const spawnArgs = [
    "agy",
    "--print",
    promptText,
    "--model",
    modelId,
    "--output-format",
    "stream-json",
    "--dangerously-skip-permissions",
    "--sandbox",
    "--disable-slash-commands",
    "--print-timeout",
    "180s",
  ];
  if (conversationId) {
    spawnArgs.push("--conversation", conversationId);
  }
  return spawnArgs;
}

function getDirectModelsOnly(resolvedModels: ResolvedModel[]): ResolvedModel[] {
  return resolvedModels.filter((rm) => rm.provider !== "agy");
}

export async function synthesizeFromCapturedTools(
  context: { systemPrompt: string; messages: Message[] },
  capturedToolCalls: Array<{ name: string; input: unknown; output: string }>,
  resolvedModels: ResolvedModel[],
  sessionKey?: string,
  status?: (text: string) => Promise<void>
): Promise<string | null> {
  const lastMsg = context.messages[context.messages.length - 1];
  let userQuery = "";
  if (lastMsg) {
    if (typeof lastMsg.content === "string") {
      userQuery = lastMsg.content;
    } else if (Array.isArray(lastMsg.content)) {
      userQuery = (lastMsg.content as any[])
        .filter((p: any) => p.type === "text")
        .map((p: any) => p.text)
        .join("\n");
    } else {
      userQuery = String(lastMsg.content);
    }
  }

  const toolSummaries = capturedToolCalls
    .map(
      (c, i) =>
        `[Tool ${i + 1}: ${c.name}]\nInput: ${JSON.stringify(c.input)}\nResult:\n${budgetToolOutput(c.output, 2000)}`
    )
    .join("\n\n");

  const synthesisPrompt = [
    `The user asked: "${userQuery}"`,
    "",
    `The autonomous execution reached its tool step budget (${capturedToolCalls.length} tool calls). Below are the tool operations executed and their results:`,
    "",
    toolSummaries,
    "",
    "Synthesize a clear, concise, and helpful final response directly answering the user's request based on these findings. Do NOT call any tools. If the information partially or fully answers the user's query, present it cleanly. If any detail is missing, clearly explain what was found and what remains unverified.",
  ].join("\n");

  const synthMessages: Message[] = [
    {
      role: "user",
      content: synthesisPrompt,
      timestamp: Date.now(),
    },
  ];

  // Strictly require direct API models for zero-tool synthesis (never repurpose agy as a raw inference backend)
  const directModels = getDirectModelsOnly(resolvedModels);
  if (directModels.length === 0) {
    debugLog("synthesizeFromCapturedTools skipped: no non-agy direct models available");
    return null;
  }

  try {
    const res = await callModelWithFallback(
      directModels,
      { systemPrompt: context.systemPrompt, messages: synthMessages, tools: [] },
      { maxTokens: 4096 },
      sessionKey,
      status
    );

    if (res.response.role === "assistant") {
      const text = Array.isArray(res.response.content)
        ? res.response.content
            .filter((b) => b.type === "text")
            .map((b) => ("text" in b ? b.text : ""))
            .join("\n")
        : String(res.response.content);
      if (text.trim()) {
        return text.trim();
      }
    }
  } catch (err: any) {
    debugLog(`synthesizeFromCapturedTools failed: ${err.message}`);
  }

  return null;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  const reason = signal.reason;
  if (reason instanceof Error) throw reason;
  throw new Error(typeof reason === "string" && reason ? reason : "Operation aborted");
}

function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  throwIfAborted(signal);
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      try {
        throwIfAborted(signal);
      } catch (err) {
        reject(err);
      }
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer?.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export async function callModelWithFallback(
  resolvedModels: ResolvedModel[],
  context: { systemPrompt: string; messages: Message[]; tools: any[]; operationalMemory?: string },
  options: { temperature?: number; maxTokens?: number; signal?: AbortSignal },
  sessionKey?: string,
  status?: (text: string) => Promise<void>,
  onChunk?: (chunk: string) => Promise<void> | void
): Promise<{
  response: Message;
  successfulConfig: ResolvedModel;
  agyToolCalls?: Array<{ name: string; input: unknown; output: string }>;
}> {
  const logPrefix = sessionKey ? `[agent:${sessionKey}]` : "[agent]";
  const agyLogPrefix = sessionKey ? `[agent:${sessionKey}:agy]` : "[agent:agy]";
  let lastError: Error | null = null;

  for (const rm of resolvedModels) {
    throwIfAborted(options.signal);
    const { model, apiKey } = rm;
    const modelLabel = `${rm.provider}/${model.id}`;
    console.log(`${logPrefix} 🤖 Calling model: ${modelLabel}...`);
    debugLog(`Attempting model ${model.id} (provider=${rm.provider}, api=${model.api})`);
    
    if (rm.provider === "agy") {
      // 1. Try warm ACP first if enabled (default true, can be disabled via MINCLAW_DISABLE_ACP=1)
      if (process.env.MINCLAW_DISABLE_ACP !== "1") {
        try {
          console.log(`${logPrefix} ⚙️ Invoking warm agy ACP daemon with model ${model.id}...`);
          const acpClient = getGlobalAcpClient();
          await acpClient.ensureRunning();
          const isContinuation = acpClient.hasSession(sessionKey || "default");
          const sessionId = await acpClient.getOrCreateSession(sessionKey || "default", model.id);
          const promptText = buildAgyPrompt(context, sessionKey, isContinuation);

          let acpToolStepCount = 0;
          const { hardStop: AGY_HARD_STOP_LIMIT, firstPhase: AGY_FIRST_PHASE_CAP } = getStepBudget();
          let progressUpdateSent = false;
          const capturedToolCalls: Array<{ name: string; input: unknown; output: string }> = [];

          const turnResult = await acpClient.runPrompt(
            sessionId,
            promptText,
            {
              onChunk: async (chunk) => {
                if (onChunk) await onChunk(chunk);
              },
              onThought: async (_thought) => {
                if (status) await status("Thinking...");
              },
              onToolCall: async (call) => {
                let displayToolName = call.name;
                if (call.name === "call_mcp_tool" && call.args?.ToolName) {
                  displayToolName = `mcp:${call.args.ToolName}`;
                } else if (call.name === "run_command" && call.args?.CommandLine) {
                  const firstWord = String(call.args.CommandLine).trim().split(/\s+/)[0];
                  displayToolName = `run_command (${firstWord})`;
                } else if ((call.name === "read_file" || call.name === "write_file" || call.name === "edit_file") && call.args?.Path) {
                  const baseName = String(call.args.Path).split("/").pop() || "file";
                  displayToolName = `${call.name} (${baseName})`;
                }
                const argsPreview = call.args ? ` ${truncateLog(JSON.stringify(call.args), 1000)}` : "";
                console.log(`${logPrefix} 🔧 agy acp tool: ${call.name}${argsPreview}`);
                if (status) await status(`Running tool: ${displayToolName}`);
              },
              onToolDone: async (call) => {
                acpToolStepCount++;
                const outText = typeof call.output === "string" ? call.output : JSON.stringify(call.output ?? "");
                const outPreview = outText ? ` → ${truncateLog(outText.trim().replace(/\s+/g, " "), 1000)}` : "";
                console.log(`${logPrefix} 🛠️ agy acp tool done: ${call.name}${outPreview}`);
                capturedToolCalls.push({
                  name: call.name,
                  input: (call as any).args || {},
                  output: budgetToolOutput(call.output),
                });

                if (acpToolStepCount === AGY_FIRST_PHASE_CAP && !progressUpdateSent) {
                  progressUpdateSent = true;
                  const remaining = AGY_HARD_STOP_LIMIT - AGY_FIRST_PHASE_CAP;
                  console.log(`${logPrefix} ⏱️ Progress checkpoint: ${AGY_FIRST_PHASE_CAP} tool steps completed. Steering agy via ACP.`);
                  if (status) {
                    await status(`Progress update: ${AGY_FIRST_PHASE_CAP} steps completed. Continuing with up to ${remaining} additional steps...`);
                  }
                  void acpClient.steer(
                    sessionId,
                    `[System Notice: Progress Checkpoint]\nYou have completed ${AGY_FIRST_PHASE_CAP} tool operations. You have a budget of up to ${remaining} remaining tool operations for this turn. Please begin converging on your solution, avoid further exploratory retries, and prepare your final synthesized answer.`
                  );
                }
              },
            },
            options.signal
          );

          if (turnResult.text && turnResult.text.trim()) {
            const cleaned = cleanAgentResponse(turnResult.text);
            if (!cleaned || isRawApiError(turnResult.text)) {
              console.warn(
                `${logPrefix} ⚠️ agy acp model ${model.id} returned raw API/executor error: ${turnResult.text.slice(0, 200)}`
              );
              throw new Error(`agy acp returned raw API/executor error: ${turnResult.text.slice(0, 200)}`);
            }

            console.log(`${logPrefix} ⚡ agy acp model ${model.id} completed`);
            return {
              response: {
                role: "assistant",
                content: [{ type: "text", text: cleaned }],
                api: "agy" as any,
                provider: "agy",
                model: model.id,
                stopReason: "stop",
                timestamp: Date.now(),
              } as any,
              successfulConfig: rm,
              agyToolCalls: capturedToolCalls,
            };
          }
        } catch (acpErr: any) {
          if (options.signal?.aborted) {
            throw acpErr;
          }
          try {
            getGlobalAcpClient().clearSession(sessionKey || "default");
          } catch {}
          console.warn(`${logPrefix} ⚠️ ACP execution failed (${acpErr.message}), falling back to legacy agy CLI`);
          debugLog(`ACP execution failed, falling back to legacy agy CLI spawn: ${acpErr.message}`);
        }
      }

      // 2. Fall back to legacy printmode if ACP fails or is disabled
      for (let agyAttempt = 0; agyAttempt <= 1; agyAttempt++) {
        throwIfAborted(options.signal);
        const attemptLabel = agyAttempt > 0 ? ` (retry ${agyAttempt})` : "";
        console.log(`${logPrefix} ⚙️ Invoking agy CLI with model ${model.id}...${attemptLabel}`);
        debugLog(`Invoking agy CLI with model ${model.id}... (attempt ${agyAttempt})`);
        try {
          const conversationId = sessionKey ? agySessions.get(sessionKey) : undefined;
          const promptText = buildAgyPrompt(context, sessionKey, !!conversationId);

          const spawnArgs = buildAgySpawnArgs(promptText, model.id, conversationId);

          const proc = Bun.spawn(spawnArgs, {
            cwd: process.cwd(),
            stdout: "pipe",
            stderr: "pipe",
          });
          activeAgyProcesses.add(proc);
          const onAbortSpawn = () => {
            try {
              proc.kill("SIGTERM");
            } catch {}
          };
          options.signal?.addEventListener("abort", onAbortSpawn, { once: true });

          try {
            const stderrPromise = new Response(proc.stderr).text();
            const capturedToolCalls: Array<{ name: string; input: unknown; output: string }> = [];
            let textRes = "";
            let agyError: string | undefined;
            let agyUsage: any = undefined;
            let agyToolStepCount = 0;
            const { hardStop: AGY_HARD_STOP_LIMIT, firstPhase: AGY_FIRST_PHASE_CAP } = getStepBudget();
            let progressUpdateSent = false;
            let hardStopTriggered = false;

            const reader = proc.stdout.getReader();
            const decoder = new TextDecoder();
            let buffer = "";

            const handleAgyJson = async (parsed: any) => {
              // Direct legacy or single-object JSON support
              if (parsed.status === "ERROR") {
                agyError = parsed.error || "agy returned error status";
                return;
              }
              if (parsed.conversation_id && sessionKey) {
                agySessions.set(sessionKey, parsed.conversation_id);
                debugLog(`Updated agy conversation ${parsed.conversation_id} for session ${sessionKey}`);
              }
              if (typeof parsed.response === "string" && !parsed.event) {
                textRes = parsed.response.trim();
              }

              // stream-json events
              const eventType = parsed.event;
              if (eventType === "init") {
                const initConvId = parsed.conversation_id || parsed.init?.conversation_id;
                if (initConvId && sessionKey) {
                  agySessions.set(sessionKey, initConvId);
                  debugLog(`Updated agy conversation ${initConvId} for session ${sessionKey}`);
                }
              } else if (eventType === "step_update") {
                const step = parsed.step_update;
                if (!step) return;

                if (step.step_type === "tool") {
                  const toolName = step.tool_name || step.tool_info?.name || "tool";
                  const params = step.tool_info?.parameters;

                  if (step.state === "ACTIVE") {
                    if (agyToolStepCount >= AGY_HARD_STOP_LIMIT) {
                      if (!hardStopTriggered) {
                        hardStopTriggered = true;
                        console.warn(`${logPrefix} 🛑 Hard stop reached (${AGY_HARD_STOP_LIMIT} tools). Terminating agy execution.`);
                        try {
                          proc.kill("SIGTERM");
                        } catch (err: any) {
                          debugLog(`Failed to terminate proc on hard stop: ${err.message}`);
                        }
                      }
                      return;
                    }

                    let displayToolName = toolName;
                    if (toolName === "call_mcp_tool" && params?.ToolName) {
                      displayToolName = `mcp:${params.ToolName}`;
                    } else if (toolName === "run_command" && params?.CommandLine) {
                      const firstWord = String(params.CommandLine).trim().split(/\s+/)[0];
                      displayToolName = `run_command (${firstWord})`;
                    } else if ((toolName === "read_file" || toolName === "write_file" || toolName === "edit_file") && params?.Path) {
                      const baseName = String(params.Path).split("/").pop() || "file";
                      displayToolName = `${toolName} (${baseName})`;
                    }
                    const statusMsg = `Running tool: ${displayToolName}`;

                    const paramsSummary = params ? truncateLog(JSON.stringify(params), 1000) : "";
                    console.log(`${logPrefix} 🔧 agy tool: ${toolName} ${paramsSummary}`);
                    if (status) {
                      try {
                        await status(statusMsg);
                      } catch (e: any) {
                        debugLog(`status callback error: ${e.message}`);
                      }
                    }
                  } else if (step.state === "DONE") {
                    agyToolStepCount++;
                    const dur = typeof step.duration_seconds === "number"
                      ? ` (${step.duration_seconds.toFixed(1)}s)`
                      : "";
                    const outText = typeof step.tool_info?.output === "string" ? step.tool_info.output : "";
                    const outPreview = outText ? ` → ${truncateLog(outText.trim().replace(/\s+/g, " "), 1000)}` : "";
                    console.log(`${logPrefix} 🛠️ agy tool done: ${toolName}${dur}${outPreview}`);

                    capturedToolCalls.push({
                      name: toolName,
                      input: params ?? {},
                      output: budgetToolOutput(outText),
                    });

                    if (agyToolStepCount === AGY_FIRST_PHASE_CAP && !progressUpdateSent) {
                      progressUpdateSent = true;
                      const remaining = AGY_HARD_STOP_LIMIT - AGY_FIRST_PHASE_CAP;
                      console.log(`${logPrefix} ⏱️ Progress checkpoint: ${AGY_FIRST_PHASE_CAP} tool steps completed. Allowing up to ${remaining} additional steps.`);
                      if (status) {
                        try {
                          await status(`Progress update: ${AGY_FIRST_PHASE_CAP} steps completed. Continuing with up to ${remaining} additional steps...`);
                        } catch (e: any) {
                          debugLog(`status callback error: ${e.message}`);
                        }
                      }
                    } else if (agyToolStepCount >= AGY_HARD_STOP_LIMIT) {
                      console.warn(`${logPrefix} ⚠️ Budget limit reached (${AGY_HARD_STOP_LIMIT} tools). Awaiting agy final synthesis without allowing further tools.`);
                    }
                  }
                } else if (step.step_type === "agent_response") {
                  if (step.state === "DONE" && step.usage?.thinking_tokens) {
                    const dur = typeof step.duration_seconds === "number"
                      ? ` (${step.duration_seconds.toFixed(1)}s)`
                      : "";
                    console.log(`${logPrefix} 🧠 agy thinking${dur}: tokens in=${step.usage?.input_tokens ?? 0} out=${step.usage?.output_tokens ?? 0} thinking=${step.usage?.thinking_tokens ?? 0}`);
                    if (status) {
                      try {
                        await status("Thinking...");
                      } catch (e: any) {
                        debugLog(`status callback error: ${e.message}`);
                      }
                    }
                  }
                }
              } else if (eventType === "result") {
                const result = parsed.result;
                if (!result) return;
                if (result.status === "ERROR") {
                  agyError = result.error || "agy execution failed with error status";
                  return;
                }
                if (result.conversation_id && sessionKey) {
                  agySessions.set(sessionKey, result.conversation_id);
                }
                if (typeof result.response === "string") {
                  textRes = result.response.trim();
                }
                if (result.usage) {
                  agyUsage = result.usage;
                }
                const dur = typeof result.duration_seconds === "number"
                  ? ` in ${result.duration_seconds.toFixed(1)}s`
                  : "";
                const turns = typeof result.num_turns === "number"
                  ? ` (${result.num_turns} turn${result.num_turns === 1 ? "" : "s"})`
                  : "";
                console.log(`${logPrefix} ⚡ agy model ${model.id} completed${dur}${turns}`);
              }
            };

            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              buffer += decoder.decode(value, { stream: true });
              const lines = buffer.split("\n");
              buffer = lines.pop() ?? "";
              for (const rawLine of lines) {
                const line = rawLine.trim();
                if (!line) continue;
                if (line.startsWith("{")) {
                  try {
                    const parsed = JSON.parse(line);
                    await handleAgyJson(parsed);
                    continue;
                  } catch {
                    // fall through to non-json logging
                  }
                }
                console.log(`${agyLogPrefix} ${line}`);
              }
            }

            if (buffer.trim()) {
              const line = buffer.trim();
              if (line.startsWith("{")) {
                try {
                  const parsed = JSON.parse(line);
                  await handleAgyJson(parsed);
                } catch {
                  console.log(`${agyLogPrefix} ${line}`);
                }
              } else {
                console.log(`${agyLogPrefix} ${line}`);
              }
            }

            const stderr = (await stderrPromise).trim();
            const code = await proc.exited;

            if (hardStopTriggered || (agyToolStepCount >= AGY_HARD_STOP_LIMIT && !textRes)) {
              if (!textRes && capturedToolCalls.length > 0) {
                console.log(`${logPrefix} 🧠 Step cap reached without final text. Synthesizing response from ${capturedToolCalls.length} captured tool calls...`);
                const synthesized = await synthesizeFromCapturedTools(
                  context,
                  capturedToolCalls,
                  resolvedModels,
                  sessionKey,
                  status
                );
                if (synthesized) {
                  textRes = synthesized;
                } else {
                  textRes =
                    `[Autonomous Step Cap Reached - ${agyToolStepCount} Steps]\nI completed ${agyToolStepCount} tool operations:\n` +
                    capturedToolCalls.map((c) => `- ${c.name}`).join("\n") +
                    `\n\nI have reached the maximum autonomous step budget. The preliminary operations have been executed as summarized above.`;
                }
              }
            } else {
              if (agyError) {
                throw new Error(agyError);
              }
              if (code !== 0) {
                throw new Error(`agy CLI exited with code ${code}: ${stderr || textRes || "Unknown error"}`);
              }
              if (textRes && isRawApiError(textRes)) {
                throw new Error(`agy CLI returned only raw API errors / network failure: ${textRes.slice(0, 200)}`);
              }
            }

            // Check emergency hard ceiling watermark:
            if (sessionKey && (agyUsage?.input_tokens ?? 0) >= WATERMARK_CEILING_TOKENS) {
              console.warn(
                `${logPrefix} ⚠️ Emergency token watermark ceiling breached (${agyUsage.input_tokens} tokens >= ${WATERMARK_CEILING_TOKENS}). Evicting agy session.`
              );
              agySessions.delete(sessionKey);
            }

            const cleanedTextRes = cleanAgentResponse(textRes);
            const res: Message = {
              role: "assistant",
              content: [{ type: "text", text: cleanedTextRes || textRes || "(no response)" }],
              stopReason: "stop",
              usage: agyUsage
                ? {
                    input: agyUsage.input_tokens ?? 0,
                    output: agyUsage.output_tokens ?? 0,
                    cacheRead: agyUsage.cache_read_tokens ?? 0,
                    cacheWrite: 0,
                    totalTokens: agyUsage.total_tokens ?? 0,
                  }
                : undefined,
            } as any;

            return {
              response: res,
              successfulConfig: rm,
              agyToolCalls: capturedToolCalls,
            };
          } finally {
            options.signal?.removeEventListener("abort", onAbortSpawn);
            activeAgyProcesses.delete(proc);
          }
        } catch (err) {
          lastError = err as Error;
          if (sessionKey) agySessions.delete(sessionKey);
          if (options.signal?.aborted) {
            throw lastError;
          }
          if (agyAttempt === 0 && isTransientAgyError(lastError)) {
            console.warn(
              `${logPrefix} 🔄 Transient agy connection drop (${lastError.message}). Resetting session socket and retrying turn...`
            );
            debugLog(`Transient agy connection drop: ${lastError.message}. Retrying...`);
            await sleepWithSignal(1000, options.signal);
            continue;
          }
          console.warn(`${logPrefix} ⚠️ agy model ${model.id} failed: ${lastError.message}`);
          debugLog(`agy model ${model.id} failed: ${lastError.message}`);
          break;
        }
      }
      continue;
    }

    for (let attempt = 0; attempt <= 2; attempt++) {
      throwIfAborted(options.signal);
      const modelStart = Date.now();
      try {
        const res = await completeSimple(model, context, {
          ...options,
          apiKey,
          onPayload: (payload) => debugPayload("provider payload", payload),
        });

        const duration = ((Date.now() - modelStart) / 1000).toFixed(1);

        if (res.role === "assistant" && res.errorMessage) {
          const isBillingDepleted =
            res.errorMessage.includes("402") ||
            res.errorMessage.includes("Payment Required") ||
            res.errorMessage.includes("prepayment credits");

          const isTransient =
            !isBillingDepleted &&
            (res.errorMessage.includes("503") ||
              res.errorMessage.includes("high demand") ||
              res.errorMessage.includes("UNAVAILABLE") ||
              res.errorMessage.includes("429") ||
              res.errorMessage.includes("RESOURCE_EXHAUSTED"));

          console.warn(`${logPrefix} ⚠️ Model ${modelLabel} error (${duration}s): ${res.errorMessage.slice(0, 100)}`);

          if (isBillingDepleted) {
            console.warn(`${logPrefix} 💳 Payment or prepayment credits depleted on ${modelLabel}. Skipping retries...`);
            throw new Error(res.errorMessage);
          }

          if (isTransient && attempt < 2) {
            const delay = (attempt + 1) * 1200;
            console.log(`${logPrefix} ⏳ Transient error on ${modelLabel}, retrying in ${delay}ms (attempt ${attempt + 2}/3)...`);
            debugLog(`Transient error on ${model.id} (${res.errorMessage.slice(0, 80)}...), retrying in ${delay}ms...`);
            await sleepWithSignal(delay, options.signal);
            continue;
          }

          if (res.errorMessage.includes("only authorized for use with Claude Code")) {
            throw new Error(
              "Your OAuth token is restricted to Claude Code and can't be used for external API calls.\n" +
              "Fix: set ANTHROPIC_API_KEY or run `minclaw setup` and choose API key auth.\n" +
              "Get a key at https://console.anthropic.com/settings/keys"
            );
          }
          throw new Error(res.errorMessage);
        }

        console.log(`${logPrefix} ⚡ Model ${modelLabel} responded (${duration}s, stopReason=${res.stopReason})`);
        return { response: res, successfulConfig: rm };
      } catch (err) {
        lastError = err as Error;
        if (options.signal?.aborted) {
          throw lastError;
        }
        const duration = ((Date.now() - modelStart) / 1000).toFixed(1);
        const isBillingDepleted =
          lastError.message.includes("402") ||
          lastError.message.includes("Payment Required") ||
          lastError.message.includes("prepayment credits");

        const isTransient =
          !isBillingDepleted &&
          (lastError.message.includes("503") ||
            lastError.message.includes("high demand") ||
            lastError.message.includes("UNAVAILABLE"));

        if (isBillingDepleted) {
          console.warn(`${logPrefix} 💳 Payment or prepayment credits depleted on ${modelLabel}. Skipping retries...`);
        } else if (isTransient && attempt < 2) {
          const delay = (attempt + 1) * 1200;
          console.log(`${logPrefix} ⏳ Transient error on ${modelLabel} (${duration}s), retrying in ${delay}ms (attempt ${attempt + 2}/3)...`);
          debugLog(`Transient error on ${model.id}, retrying in ${delay}ms...`);
          await sleepWithSignal(delay, options.signal);
          continue;
        }

        console.warn(`${logPrefix} ❌ Model ${modelLabel} failed (${duration}s): ${lastError.message}`);
        debugLog(`Model ${model.id} failed: ${lastError.message}`);
        if (rm === resolvedModels[resolvedModels.length - 1] && attempt === 2) throw lastError;
        console.log(`${logPrefix} 🔄 Attempting fallback model...`);
        debugLog("Retrying with fallback model...");
        break;
      }
    }
  }
  throw lastError || new Error("Failed to get response from any model.");
}

/**
 * Fast, stateless model completion for zero-tool, high-speed reflexive tasks
 * (e.g. reflex email triage, short summaries, intent checks).
 */
export async function completeFast(
  prompt: string,
  systemPrompt = "",
  maxTokens = 1024,
  signal?: AbortSignal
): Promise<string> {
  throwIfAborted(signal);
  const config = loadConfig();
  const resolvedModels = await resolveModels(config);
  if (resolvedModels.length === 0 || !resolvedModels[0]) {
    throw new Error("No valid models could be resolved (check config and API keys).");
  }

  const nonAgyModels = getDirectModelsOnly(resolvedModels);
  if (nonAgyModels.length === 0) {
    throw new Error(
      "completeFast requires at least one non-agy direct model (agy cannot be used as a zero-tool inference backend)."
    );
  }
  const modelsToUse = nonAgyModels;

  const controller = new AbortController();
  const onExternalAbort = () => controller.abort(signal?.reason);
  if (signal) {
    signal.addEventListener("abort", onExternalAbort, { once: true });
  }

  let timer: any;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const timeoutErr = new Error("completeFast timed out after 30000ms");
      controller.abort(timeoutErr);
      reject(timeoutErr);
    }, 30_000);
    timer?.unref?.();
  });

  try {
    const { response } = await Promise.race([
      callModelWithFallback(
        modelsToUse,
        {
          systemPrompt,
          messages: [{ role: "user", content: [{ type: "text", text: prompt }], timestamp: Date.now() }],
          tools: [],
        },
        { temperature: 0.1, maxTokens, signal: controller.signal },
        "fast"
      ),
      timeoutPromise,
    ]);

    if (typeof response.content === "string") return response.content;
    if (Array.isArray(response.content)) {
      return response.content
        .filter((p: any) => p.type === "text")
        .map((p: any) => p.text)
        .join("\n");
    }
    return "";
  } finally {
    clearTimeout(timer);
    if (signal) {
      signal.removeEventListener("abort", onExternalAbort);
    }
  }
}

export async function runAgent(
  sessionKey: string,
  userMessage: string,
  attachments?: Attachment[],
  reply?: (text: string) => Promise<void>,
  toolContextOverride?: { channel: string; sender: string },
  status?: (text: string) => Promise<void>,
  onChunk?: (chunk: string) => Promise<void> | void,
  signal?: AbortSignal
): Promise<AgentResponse> {
  const colonIdx = sessionKey.indexOf(":");
  const toolContext: ToolContext | undefined = toolContextOverride
    ? { channel: toolContextOverride.channel, sender: toolContextOverride.sender, reply }
    : colonIdx > 0
      ? { channel: sessionKey.slice(0, colonIdx), sender: sessionKey.slice(colonIdx + 1), reply }
      : undefined;

  const config = loadConfig();
  const resolvedModels = await resolveModels(config);
  if (resolvedModels.length === 0 || !resolvedModels[0]) {
    throw new Error("No valid models could be resolved (check config and API keys).");
  }

  const memoryContext = rebuildMemoryIndex();
  const history = getMessages(sessionKey);
  const systemPrompt = await buildSystemPrompt(config.workspace, memoryContext, sessionKey, toolContext?.channel);
  const primary = resolvedModels[0];
  const supportsVision = primary.model.input.includes("image");
  const messages = historyToApiMessages(history, userMessage, primary.model.api, primary.provider, supportsVision, attachments);
  const fallbackChain = resolvedModels.map((m) => `${m.provider}/${m.model.id}`).join(" → ");
  const logPrefix = sessionKey ? `[agent:${sessionKey}]` : "[agent]";
  console.log(`${logPrefix} Starting turn for ${sessionKey} [chain: ${fallbackChain}]`);

  const toolCallLog: AgentResponse["toolCalls"] = [];
  const toolCallCounts = new Map<string, number>();
  const MAX_REPEAT_TOOL_CALLS = 3;
  const MAX_TOOL_ITERATIONS = config.sessions.maxToolIterations ?? 15;
  const MAX_CONSECUTIVE_TOOL_ERRORS = 4;
  let consecutiveToolErrors = 0;
  let lastUsage: UsageSummary | undefined;

  // Handle Confirmation — if user confirms, execute and inject result so loop continues
  const trimmedMessage = userMessage.trim();
  const isPlainConfirm = trimmedMessage.toLowerCase() === "confirm";
  const isDirectConfirm = trimmedMessage.startsWith("CONFIRM:");

  if (isPlainConfirm || isDirectConfirm) {
    let commandToRun = "";
    if (isPlainConfirm) {
      commandToRun = getPendingConfirmation(sessionKey) || "";
    } else {
      commandToRun = trimmedMessage.slice("CONFIRM:".length).trim();
    }

    if (commandToRun) {
      clearPendingConfirmation(sessionKey);
      if (status) await status(`Running confirmed command: ${commandToRun}`);
      console.log(`${logPrefix} ⚡ Running confirmed command: ${commandToRun}`);
      const result = await executeTool("shell", { command: `CONFIRM: ${commandToRun}` }, toolContext);
      const resultText = result.content.map((c) => c.text).join("\n") || "(no output)";
      
      toolCallLog.push({ name: "shell", input: { command: commandToRun }, output: resultText });
      
      const callId = `confirm-${Date.now()}`;
      messages.push({
        role: "assistant",
        content: [{ type: "toolCall", id: callId, name: "shell", arguments: { command: commandToRun } }],
        api: primary.model.api,
        provider: primary.provider,
        model: primary.model.id,
        stopReason: "toolUse",
      } as any);
      messages.push({
        role: "toolResult",
        toolCallId: callId,
        toolName: "shell",
        content: result.content,
        isError: result.isError,
        timestamp: Date.now(),
      });
    } else if (isPlainConfirm) {
      return { text: "No pending command to confirm." };
    }
  } else if (trimmedMessage) {
    clearPendingConfirmation(sessionKey);
  }

  const { hardStop: HARD_STOP_CAP, firstPhase: FIRST_PHASE_CAP } = getStepBudget(config.sessions?.maxToolIterations);
  let progressUpdateSent = false;

  for (let i = 0; i < HARD_STOP_CAP; i++) {
    throwIfAborted(signal);
    if (i > 0) {
      console.log(`${logPrefix} ── Turn iteration ${i + 1}/${HARD_STOP_CAP} ──`);
    }

    if (i === FIRST_PHASE_CAP && !progressUpdateSent) {
      progressUpdateSent = true;
      const remaining = HARD_STOP_CAP - FIRST_PHASE_CAP;
      console.log(`${logPrefix} ⏱️ Progress checkpoint: ${FIRST_PHASE_CAP} tool iterations completed. Continuing with up to ${remaining} additional iterations.`);
      if (status) {
        try {
          await status(`Progress update: ${FIRST_PHASE_CAP} steps completed. Continuing with up to ${remaining} additional steps...`);
        } catch (e: any) {
          debugLog(`status callback error: ${e.message}`);
        }
      }
      messages.push({
        role: "user",
        content: `[System Notice: Progress Checkpoint]\nYou have completed ${FIRST_PHASE_CAP} tool operations. You have a budget of up to ${remaining} remaining tool operations for this turn. Please begin converging on your solution, avoid further exploratory retries, and prepare your final synthesized answer.`,
        timestamp: Date.now(),
      });
    }

    const { response: res, successfulConfig, agyToolCalls } = await callModelWithFallback(
      resolvedModels,
      { systemPrompt, messages, tools: allTools },
      { 
        maxTokens: 4096, 
        temperature: primary.model.reasoning ? undefined : 0.7,
        signal,
      },
      sessionKey,
      status,
      onChunk
    );

    if (agyToolCalls && agyToolCalls.length > 0) {
      toolCallLog.push(...agyToolCalls);
    }

    if (res.role !== "assistant") {
      throw new Error("Unexpected non-assistant response from model.");
    }

    const currentModel = successfulConfig.model;
    const currentProvider = successfulConfig.provider;

    lastUsage = summarizeUsage((res as { usage?: unknown }).usage, currentModel);
    messages.push(res);

    if (Array.isArray(res.content)) {
      for (const block of res.content) {
        if (block.type === "thinking" && block.thinking) {
          const clean = block.thinking.trim().replace(/\s+/g, " ");
          console.log(`${logPrefix} 🧠 Thinking: ${truncateLog(clean, 1000)}`);
        }
      }
    }

    if (VERBOSE) {
      const parts: string[] = [];
      if (Array.isArray(res.content)) {
        for (const block of res.content) {
          if (block.type === "text") parts.push(block.text);
          if (block.type === "thinking") parts.push(`[Thinking: ${truncateLog(block.thinking, 1000)}]`);
          if (block.type === "toolCall") parts.push(`[Tool Call: ${block.name}(${JSON.stringify(block.arguments)})]`);
        }
      } else {
        parts.push(String(res.content));
      }
      
      const responsePreview = parts.join(" ").trim();
      console.log(`${logPrefix} ${currentModel.id} response (stopReason=${res.stopReason}): ${truncateLog(responsePreview || "(empty)", 1000)}`);
    }

    if (res.stopReason !== "toolUse") {
      let text = Array.isArray(res.content)
        ? res.content.filter((b) => b.type === "text").map((b) => ("text" in b ? b.text : "")).join("\n") || "(no response)"
        : String(res.content);
      const cleaned = cleanAgentResponse(text);
      if (cleaned) {
        text = cleaned;
      } else if (isRawApiError(text)) {
        text = "⚠️ I encountered a network connectivity issue while contacting the model server. Please try again.";
      }
      const clean = text.trim().replace(/\s+/g, " ");
      console.log(`${logPrefix} 💬 Final response:\n${truncateLog(clean, 4000)}`);
      if (lastUsage) {
        const { cost, costSource, ...u } = lastUsage;
        const costStr = cost?.total ? ` | $${cost.total.toFixed(4)}` : "";
        console.log(`${logPrefix} 📊 Tokens: in=${u.input ?? 0} out=${u.output ?? 0} total=${u.totalTokens ?? 0}${costStr}`);
      }
      if (sessionKey && lastUsage?.input) {
        void maybeAutoCompactSession(sessionKey, { lastInputTokens: lastUsage.input });
      }
      return { text, toolCalls: toolCallLog.length > 0 ? toolCallLog : undefined, usage: lastUsage };
    }

    const toolCalls = Array.isArray(res.content) ? res.content.filter((b) => b.type === "toolCall") : [];
    for (const call of toolCalls) {
      if (call.type !== "toolCall") continue;

      const callSignature = `${call.name}:${JSON.stringify(call.arguments)}`;
      const seen = (toolCallCounts.get(callSignature) || 0) + 1;
      toolCallCounts.set(callSignature, seen);

      if (seen > MAX_REPEAT_TOOL_CALLS) {
        console.warn(`${logPrefix} ⚠️ Stuck repeating tool call: ${call.name}`);
        return {
          text: "I got stuck repeating the same tool call. Please provide more specific instructions.",
          toolCalls: toolCallLog.length > 0 ? toolCallLog : undefined,
          usage: lastUsage,
        };
      }

      console.log(`${logPrefix} 🛠️ Tool: ${call.name}(${JSON.stringify(call.arguments)})`);
      if (status) await status(`Running tool: ${call.name}`);
      const toolStart = Date.now();
      const result = await executeTool(call.name, call.arguments, toolContext);
      const toolElapsed = Date.now() - toolStart;
      const resultText = result.content.map((c) => c.text).join("\n");
      const cleanResult = resultText.trim().replace(/\s+/g, " ");
      console.log(`${logPrefix} ↳ Tool ${call.name} ${result.isError ? "FAILED ❌" : "completed ✅"} (${toolElapsed}ms): ${truncateLog(cleanResult, 1000)}`);

      toolCallLog.push({ name: call.name, input: call.arguments, output: budgetToolOutput(resultText) });

      if (result.isError) {
        consecutiveToolErrors++;
        if (consecutiveToolErrors >= MAX_CONSECUTIVE_TOOL_ERRORS) {
          return {
            text: "I encountered multiple consecutive tool errors and stopped to prevent further issues.",
            toolCalls: toolCallLog.length > 0 ? toolCallLog : undefined,
            usage: lastUsage,
          };
        }

        // Special case: Shell command blocked, needs confirmation
        if (call.name === "shell" && (resultText.includes("Blocked a potentially destructive command") || resultText.includes("Blocked a command that accesses the network"))) {
          const original = String((call.arguments as { command?: string }).command || "").trim();
          setPendingConfirmation(sessionKey, original);
          
          const confirmPrompt = `I need your confirmation to run:\n\nCONFIRM: ${original}\n\nReply with 'confirm' to proceed.`;
          
          // Add the confirmation request to the conversation history so the agent remembers it asked
          messages.push({
            role: "assistant",
            content: [{ type: "text", text: confirmPrompt }],
            api: currentModel.api,
            provider: currentProvider,
            model: currentModel.id,
            usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
            stopReason: "stop",
            timestamp: Date.now(),
          } as any);

          return { text: confirmPrompt, toolCalls: toolCallLog, usage: lastUsage };
        }
      } else {
        consecutiveToolErrors = 0;
      }

      messages.push({
        role: "toolResult",
        toolCallId: call.id,
        toolName: call.name,
        content: result.content,
        isError: result.isError,
        timestamp: Date.now(),
      });
    }
  }

  if (sessionKey && lastUsage?.input) {
    void maybeAutoCompactSession(sessionKey, { lastInputTokens: lastUsage.input });
  }

  console.warn(`${logPrefix} 🛑 Hard stop reached (${HARD_STOP_CAP} iterations). Forcing final synthesized response.`);
  messages.push({
    role: "user",
    content: `Hard stop reached (${HARD_STOP_CAP} tool iterations). You have reached the maximum allowed tool operations for this turn. Do NOT call any more tools. Provide your final concise synthesized response now summarizing your results. If answer is incomplete, clearly indicate what is missing and why.`,
    timestamp: Date.now(),
  });

  const directModels = getDirectModelsOnly(resolvedModels);
  if (directModels.length > 0) {
    try {
      const finalCall = await callModelWithFallback(
        directModels,
        { systemPrompt, messages, tools: [] },
        { maxTokens: 4096 },
        sessionKey,
        status
      );
      if (finalCall.response.role === "assistant") {
        const text = Array.isArray(finalCall.response.content)
          ? finalCall.response.content
              .filter((b) => b.type === "text")
              .map((b) => ("text" in b ? b.text : ""))
              .join("\n")
          : String(finalCall.response.content);
        if (text.trim()) {
          return { text: text.trim(), toolCalls: toolCallLog.length > 0 ? toolCallLog : undefined, usage: lastUsage };
        }
      }
    } catch (err: any) {
      debugLog(`Final synthesis call failed: ${err.message}`);
    }
  } else {
    debugLog("Final hard-stop synthesis skipped: no non-agy direct models available");
  }

  return {
    text: `[Autonomous Step Cap Reached - ${HARD_STOP_CAP} Iterations]\nCompleted ${toolCallLog.length} tool operations. Execution stopped at the ${HARD_STOP_CAP}-step hard cap.`,
    toolCalls: toolCallLog.length > 0 ? toolCallLog : undefined,
    usage: lastUsage,
  };
}

export async function buildSystemPrompt(workspace: string, memoryContext: string, sessionKey?: string, channel?: string): Promise<string> {
  const [system, channels, memory, skills, operationalMemory] = await Promise.all([
    loadSystemPrompt(workspace),
    loadChannels(),
    loadPersistentMemory(),
    loadSkillsPrompt(),
    loadOperationalMemory(),
  ]);

  const parts = [system];

  const isTelegram = channel === "telegram" || sessionKey?.startsWith("telegram:");
  if (isTelegram) {
    parts.push(
      `## Active Channel: Telegram (Bot API 10.4 Dark-Mode Widgets Enabled)\n` +
      `- You are communicating with the user on **Telegram** (dark mode).\n` +
      `- **Interactive Widgets (\`send_widget\`)**: Prefer calling \`send_widget\` (or combining a concise text reply with \`send_widget\`) whenever presenting:\n` +
      `  1. **Calendar Events, Appointments & Schedules**: Always include a 1-tap \`double_remind:<ISO_START>:<TITLE>\` button (\`label: "⚡ Set 1h + 30m Alerts"\`) so the user can configure both 1-hour and 30-minute reminders (in Telegram + Google Calendar) with a single tap.\n` +
      `  2. **Morning Briefings, Heartbeat Status & Reflex Email Triage**: Present structured items (\`items\` or \`customHtml\`) with action buttons (\`email_seen:<ID>\`, \`ask:Read full email from ...\`, \`job_run:<ID>\`, \`job_delete:<ID>\`).\n` +
      `  3. **Scheduled Jobs & Dashboards**: Allow 1-tap triggering or cancellation of reminders/jobs.\n` +
      `- When you already sent the complete response via \`send_widget\`, keep your final returned text brief (or avoid duplicating the full widget body in plain text).\n` +
      `- **Markdown Formatting**: Standard Markdown (\`### Heading\`, \`**bold**\`, \`* bullet\`, \`\` \`code\` \`\`) is automatically converted into native Telegram HTML.`
    );
  }

  if (sessionKey?.includes("voice")) {
    parts.push(
      `## Voice Session Strict Constraints\n` +
      `- You are speaking to the user over the macOS Voice Companion via Text-to-Speech.\n` +
      `- STRICT LANGUAGE RESTRICTION: You strictly communicate ONLY in English and Nepali. Never respond in Korean, Japanese, Chinese, or any other language.\n` +
      `- Audio Formatting: Keep responses conversational, natural, and concise for spoken delivery. Avoid markdown tables, ascii art, and excessive bullet points.`
    );
  }

  if (channels) {
    parts.push(channels);
  }

  if (skills) {
    parts.push(skills);
  }

  if (memory) {
    parts.push(`## Permanent Memory\n\n${memory}`);
  }

  if (operationalMemory) {
    parts.push(`## Operational Memory & Runbook\n\n${operationalMemory}`);
  }

  if (sessionKey) {
    const compacted = getCompactedState(sessionKey);
    if (compacted?.summary && compacted.summary.trim()) {
      parts.push(
        `## Current Session Summary (Compacted History)\n\nThe following structured summary captures earlier turns in this conversation before the recent messages window:\n\n${compacted.summary.trim()}`
      );
    }
  }

  parts.push(`## Temporary Memory Index\n\nRecent conversation summaries:\n\n${memoryContext}`);

  return parts.filter(Boolean).join("\n\n");
}

function buildUserContent(
  text: string,
  sessionAttachments: SessionMessage["attachments"] | undefined,
  supportsVision: boolean
): string | Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }> {
  if (!supportsVision || !sessionAttachments || sessionAttachments.length === 0) {
    return text;
  }

  const imageAttachments = sessionAttachments.filter((a) => a.type === "image");
  if (imageAttachments.length === 0) return text;

  const content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }> = [];
  if (text) {
    content.push({ type: "text", text });
  }

  for (const att of imageAttachments) {
    const img = readImageAsBase64(att.filePath);
    if (img) {
      content.push({ type: "image", data: img.data, mimeType: img.mimeType });
    }
  }

  return content.length === 1 && content[0]!.type === "text" ? text : content;
}

function historyToApiMessages(
  history: SessionMessage[],
  currentMessage: string,
  api: string,
  provider: string,
  supportsVision: boolean,
  currentAttachments?: Attachment[]
): Message[] {
  const msgs: Message[] = [];
  const now = Date.now();

  for (const h of history) {
    if (h.role === "user") {
      const content = buildUserContent(h.content, h.attachments, supportsVision);
      msgs.push({ role: "user", content, timestamp: now });
    } else if (h.role === "assistant") {
      let textContent = h.content;
      if (h.toolCalls && h.toolCalls.length > 0) {
        const toolSummary = h.toolCalls
          .map((tc) => {
            const inputStr = typeof tc.input === "string" ? tc.input : JSON.stringify(tc.input);
            const outStr = tc.output.length > 300 ? `${tc.output.slice(0, 300)}...` : tc.output;
            return `- ${tc.name}(${inputStr}) -> ${outStr.replace(/\s+/g, " ").trim()}`;
          })
          .join("\n");
        textContent = `[Tools used in this turn:\n${toolSummary}]\n\n${h.content}`;
      }
      msgs.push({
        role: "assistant",
        content: [{ type: "text", text: textContent }],
        api,
        provider,
        model: "",
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: "stop",
        timestamp: now,
      });
    }
  }

  // Current message — convert channel attachments to session format for buildUserContent
  const sessionAtts = currentAttachments?.map((a) => ({
    type: a.type,
    filePath: a.filePath,
    mimeType: a.mimeType,
  }));
  const content = buildUserContent(currentMessage, sessionAtts, supportsVision);
  msgs.push({ role: "user", content, timestamp: now });
  return msgs;
}
