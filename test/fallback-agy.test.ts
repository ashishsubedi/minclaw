import { expect, test, mock, beforeAll, afterAll } from "bun:test";
import * as credentials from "../src/auth/credentials.ts";
import * as piAi from "@mariozechner/pi-ai";
import * as configLoader from "../src/config.ts";

let originalDisableAcp: string | undefined;
beforeAll(() => {
  originalDisableAcp = process.env.MINCLAW_DISABLE_ACP;
  process.env.MINCLAW_DISABLE_ACP = "1";
});
afterAll(() => {
  if (originalDisableAcp !== undefined) {
    process.env.MINCLAW_DISABLE_ACP = originalDisableAcp;
  } else {
    delete process.env.MINCLAW_DISABLE_ACP;
  }
});

// Track spawned commands
let spawnedCalls: { args: string[]; options?: any }[] = [];
let spawnReturnValue: any = null;

let streamedStatuses: string[] = [];

const originalSpawn = Bun.spawn;
(Bun as any).spawn = (args: string[], options?: any) => {
  if (args[0] === "agy") {
    spawnedCalls.push({ args, options });
    return spawnReturnValue || {
      stdout: new Response(
        [
          JSON.stringify({ event: "init", conversation_id: "agy-conv-12345" }),
          JSON.stringify({
            event: "step_update",
            step_update: {
              conversation_id: "agy-conv-12345",
              step_index: 1,
              state: "ACTIVE",
              step_type: "tool",
              tool_name: "run_command",
              tool_info: { name: "run_command", parameters: { CommandLine: "git log -n 5" } },
            },
          }),
          JSON.stringify({
            event: "step_update",
            step_update: {
              conversation_id: "agy-conv-12345",
              step_index: 1,
              state: "DONE",
              step_type: "tool",
              tool_name: "run_command",
              duration_seconds: 0.05,
              tool_info: { name: "run_command", parameters: { CommandLine: "git log -n 5" }, output: "commit abc" },
            },
          }),
          JSON.stringify({
            event: "result",
            result: {
              conversation_id: "agy-conv-12345",
              status: "SUCCESS",
              response: "Handled autonomously by agy with built-in tools.",
              duration_seconds: 1.2,
              num_turns: 1,
              usage: { input_tokens: 100, output_tokens: 50, total_tokens: 150 },
            },
          }),
        ].join("\n")
      ).body,
      stderr: new Response("").body,
      exited: Promise.resolve(0),
      kill: () => {},
    };
  }
  return originalSpawn(args as any, options);
};

// Mock credentials so primary has a key and agy has "agy"
mock.module("../src/auth/credentials.ts", () => ({
  ...credentials,
  getApiKeyForProvider: async (provider: string) => {
    if (provider === "google") return "mock-google-key";
    if (provider === "agy") return "agy";
    return "";
  },
}));

// Mock completeSimple so that Google models fail immediately with quota/prepayment error by default
let mockCompleteSimpleHandler = async (_model: any, _context: any, _options: any): Promise<any> => {
  throw new Error("402 Payment Required: prepayment credits depleted");
};

mock.module("@mariozechner/pi-ai", () => ({
  ...piAi,
  completeSimple: mock(async (...args: any[]) => {
    return mockCompleteSimpleHandler(args[0], args[1], args[2]);
  }),
}));

// Mock loadConfig to ensure fallback chain includes { provider: 'agy', name: 'flash:medium' }
const baseConfig = configLoader.loadConfig();
let mockConfigOverride: any = null;
mock.module("../src/config.ts", () => ({
  ...configLoader,
  loadConfig: () =>
    mockConfigOverride ?? {
      ...baseConfig,
      model: {
        provider: "google",
        name: "gemini-3.5-flash-lite",
        fallbacks: [
          { provider: "google", name: "gemini-3.5-flash" },
          { provider: "agy", name: "flash:medium" },
        ],
      },
    },
}));

test("MinClaw falls back to agy with full system prompt, tools delegation, and waits for final response", async () => {
  const { runAgent, clearAgySession, getAgySession } = await import("../src/agent.ts");
  
  clearAgySession("telegram:123456789");
  spawnedCalls = [];

  streamedStatuses = [];
  const statusCallback = async (text: string) => {
    streamedStatuses.push(text);
  };

  const response = await runAgent(
    "telegram:123456789",
    "List the recent git commits and explain what changed.",
    undefined,
    undefined,
    undefined,
    statusCallback
  );

  // 1. MinClaw waited for final output from agy
  expect(response.text).toBe("Handled autonomously by agy with built-in tools.");
  expect(response.toolCalls).toBeDefined();
  expect(response.toolCalls?.length).toBe(1);
  expect(response.toolCalls?.[0]?.name).toBe("run_command");
  expect(response.toolCalls?.[0]?.output).toBe("commit abc");

  // Verify status callback received tool execution update
  expect(streamedStatuses).toContain("Running tool: run_command (git)");

  // 2. agy was spawned with stream-json
  expect(spawnedCalls.length).toBe(1);
  const call1 = spawnedCalls[0]!;
  expect(call1.args[0]).toBe("agy");
  expect(call1.args[1]).toBe("--print");
  
  const prompt = call1.args[2]!;
  // Verify MinClaw system prompt and autonomous agent delegation directives are included
  expect(prompt).toContain("[MinClaw Autonomous Agent Delegation]");
  expect(prompt).toContain("Autonomous Tool Execution: You have full access to your workspace tools");
  expect(prompt).toContain("Skip Logseq Memory: Unless explicitly requested by the user or strictly critical to the task, skip Logseq memory operations");
  expect(prompt).toContain("Final Output Delivery: When your tool operations are complete, output your final, concise, helpful response");
  expect(prompt).toContain("List the recent git commits and explain what changed.");

  // Verify model name was normalized from flash:medium -> gemini-4-neon-medium
  expect(call1.args[3]).toBe("--model");
  expect(call1.args[4]).toBe("gemini-4-neon-medium");

  // Verify permission, stream-json format, slash commands disabled, and print timeout flags
  expect(call1.args).toContain("--dangerously-skip-permissions");
  expect(call1.args).toContain("--output-format");
  expect(call1.args).toContain("stream-json");
  expect(call1.args).toContain("--disable-slash-commands");
  expect(call1.args).toContain("--print-timeout");
  expect(call1.args).toContain("180s");

  // Verify prompt contains zero-discovery tool CLI instructions
  expect(prompt).toContain("Built-in Tools via CLI (Zero-Discovery Single Step)");
  expect(prompt).toContain("NEVER waste turns reading `src/` files or writing `bun -e` scripts");
  expect(prompt).toContain('bun run src/cli.ts tool call youtube action=play query="<song or video>" browser="Firefox"');

  // 3. Conversation ID was remembered for sessionKey
  expect(getAgySession("telegram:123456789")).toBe("agy-conv-12345");

  // 4. On turn 2 in the same session, --conversation agy-conv-12345 is passed
  const response2 = await runAgent(
    "telegram:123456789",
    "Now summarize line 5 of package.json"
  );

  expect(response2.text).toBe("Handled autonomously by agy with built-in tools.");
  expect(spawnedCalls.length).toBe(2);
  const call2 = spawnedCalls[1]!;
  expect(call2.args).toContain("--conversation");
  expect(call2.args).toContain("agy-conv-12345");
  expect(call2.args).toContain("--disable-slash-commands");
  expect(call2.args).toContain("--print-timeout");
  expect(call2.args).toContain("180s");
  expect(call2.args[2]).toBe("[Current User Request]\nNow summarize line 5 of package.json");
});

test("completeFast skips agy provider and uses non-agy model in fallback chain", async () => {
  const { completeFast } = await import("../src/agent.ts");

  const spawnedCountBefore = spawnedCalls.length;
  let modelUsed: string | undefined;

  mockCompleteSimpleHandler = async (model: any) => {
    modelUsed = model.id;
    return {
      role: "assistant",
      content: [{ type: "text", text: '{"decision":"important"}' }],
      stopReason: "stop",
      usage: { input: 12, output: 6, totalTokens: 18 },
    };
  };

  const fastResult = await completeFast(
    "Classify priority of this notification",
    "You are a notification triager"
  );

  // 1. Result was returned immediately from direct model API
  expect(fastResult).toBe('{"decision":"important"}');

  // 2. Used the non-agy direct API model (gemini-3.5-flash-lite)
  expect(modelUsed).toBe("gemini-3.5-flash-lite");

  // 3. agy CLI was NOT spawned
  expect(spawnedCalls.length).toBe(spawnedCountBefore);
});

test("synthesizeFromCapturedTools synthesizes final answer when step cap is reached without textRes", async () => {
  const { synthesizeFromCapturedTools } = await import("../src/agent.ts");

  mockCompleteSimpleHandler = async (_model: any, context: any) => {
    const prompt = context.messages[0]?.content || "";
    if (typeof prompt === "string" && prompt.includes("sessions/scheduled-jobs.json")) {
      return {
        role: "assistant",
        content: [
          {
            type: "text",
            text: "You have one active recurring schedule: Daily AI Thesis Digest at 8am. Yesterday's one-shot reminders were pruned upon execution.",
          },
        ],
        stopReason: "stop",
        usage: { input: 100, output: 30, totalTokens: 130 },
      };
    }
    return {
      role: "assistant",
      content: [{ type: "text", text: "Synthesized response" }],
      stopReason: "stop",
      usage: { input: 50, output: 20, totalTokens: 70 },
    };
  };

  const synthesized = await synthesizeFromCapturedTools(
    {
      systemPrompt: "You are MinClaw.",
      messages: [{ role: "user", content: "Can you check my daily schedules?", timestamp: Date.now() }],
    },
    [
      {
        name: "run_command",
        input: { CommandLine: "bun run src/cli.ts tool call list_scheduled_jobs" },
        output: 'Found 1 active scheduled job(s) in sessions/scheduled-jobs.json:\n[1] "Daily AI Thesis Digest" (ID: 1863fc44)',
      },
    ],
    [
      {
        provider: "google",
        apiKey: "mock-google-key",
        model: { id: "gemini-3.5-flash-lite", name: "gemini-3.5-flash-lite", api: "generate-content" } as any,
      },
    ]
  );

  expect(synthesized).toContain("Daily AI Thesis Digest at 8am");
  expect(synthesized).toContain("Yesterday's one-shot reminders were pruned upon execution.");
});

test("Layer 2: runAgent injects explicit checkpoint message into messages at FIRST_PHASE_CAP", async () => {
  const { runAgent } = await import("../src/agent.ts");

  let toolIterations = 0;
  let checkpointMessageSeen: any = null;
  const statusUpdates: string[] = [];

  mockCompleteSimpleHandler = async (_model: any, context: any) => {
    // If we've completed 7 tool calls, we should see the checkpoint message
    if (toolIterations >= 7) {
      checkpointMessageSeen = context.messages.find(
        (m: any) =>
          m.role === "user" &&
          typeof m.content === "string" &&
          m.content.includes("[System Notice: Progress Checkpoint]")
      );
      return {
        role: "assistant",
        content: [{ type: "text", text: "Final converged answer after checkpoint notice." }],
        stopReason: "stop",
      };
    }

    toolIterations++;
    return {
      role: "assistant",
      content: [
        {
          type: "toolCall",
          id: `call-${toolIterations}`,
          name: "remember",
          arguments: { note: `checkpoint note ${toolIterations}` },
        },
      ],
      stopReason: "toolUse",
    };
  };

  const response = await runAgent(
    "telegram:checkpoint-eval",
    "Run research and find answers",
    undefined,
    undefined,
    undefined,
    async (text) => {
      statusUpdates.push(text);
    }
  );

  expect(response.text).toBe("Final converged answer after checkpoint notice.");
  expect(toolIterations).toBe(7);
  expect(checkpointMessageSeen).toBeDefined();
  expect(checkpointMessageSeen.content).toContain("[System Notice: Progress Checkpoint]");
  expect(checkpointMessageSeen.content).toContain("You have completed 7 tool operations.");
  expect(checkpointMessageSeen.content).toContain("You have a budget of up to 8 remaining tool operations for this turn.");
  expect(checkpointMessageSeen.content).toContain(
    "Please begin converging on your solution, avoid further exploratory retries, and prepare your final synthesized answer."
  );
  expect(statusUpdates).toContain(
    "Progress update: 7 steps completed. Continuing with up to 8 additional steps..."
  );
});

test("callModelWithFallback aborts immediately on AbortSignal without falling back", async () => {
  const { callModelWithFallback } = await import("../src/agent.ts");
  const controller = new AbortController();
  let calls = 0;

  mockCompleteSimpleHandler = async (_model: any, _context: any, options: any) => {
    calls++;
    expect(options.signal).toBe(controller.signal);
    controller.abort(new Error("completeFast timed out after 30000ms"));
    throw new Error("Aborted");
  };

  const models = [
    {
      provider: "google",
      apiKey: "mock-key",
      model: { id: "gemini-3.5-flash-lite", name: "Flash Lite", api: "google-generative-ai" } as any,
    },
    {
      provider: "google",
      apiKey: "mock-key",
      model: { id: "gemini-3.5-flash", name: "Flash", api: "google-generative-ai" } as any,
    },
  ];

  await expect(
    callModelWithFallback(
      models,
      { systemPrompt: "Test", messages: [{ role: "user", content: "Hi", timestamp: Date.now() }], tools: [] },
      { signal: controller.signal },
      "fast"
    )
  ).rejects.toThrow("Aborted");

  expect(calls).toBe(1);
});

test("completeFast throws and does not spawn agy when no non-agy models are configured", async () => {
  const { completeFast } = await import("../src/agent.ts");
  const spawnedCountBefore = spawnedCalls.length;
  mockConfigOverride = {
    ...baseConfig,
    model: {
      provider: "agy",
      name: "flash:medium",
      fallbacks: [],
    },
  };

  try {
    await expect(completeFast("Summarize this", "System")).rejects.toThrow(
      "completeFast requires at least one non-agy direct model"
    );
    expect(spawnedCalls.length).toBe(spawnedCountBefore);
  } finally {
    mockConfigOverride = null;
  }
});

test("synthesizeFromCapturedTools returns null and does not spawn agy when only agy models are provided", async () => {
  const { synthesizeFromCapturedTools } = await import("../src/agent.ts");
  const spawnedCountBefore = spawnedCalls.length;

  const synthesized = await synthesizeFromCapturedTools(
    {
      systemPrompt: "You are MinClaw.",
      messages: [{ role: "user", content: "Status?", timestamp: Date.now() }],
    },
    [
      {
        name: "run_command",
        input: { CommandLine: "pwd" },
        output: "/workspace",
      },
    ],
    [
      {
        provider: "agy",
        apiKey: "agy",
        model: { id: "gemini-4-neon-medium", name: "Antigravity", api: "openai-completions" } as any,
      },
    ]
  );

  expect(synthesized).toBeNull();
  expect(spawnedCalls.length).toBe(spawnedCountBefore);
});

