import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { Type } from "@sinclair/typebox";
import { AGY_STATIC_DELEGATION_HEADER } from "../src/agent.ts";
import { decode, encode, type ClientMessage, type ServerMessage } from "../src/daemon/protocol.ts";
import { registerToolExtension } from "../src/extensions/tools-registry.ts";
import {
  ToolCallError,
  callTool,
  callToolRaw,
  createSdk,
  minclaw,
  tools,
} from "../src/sdk.ts";

type MockToolHandler = (
  msg: Extract<ClientMessage, { type: "tool_call" }>
) => Promise<Omit<Extract<ServerMessage, { type: "tool_response" }>, "type"> | ServerMessage>;

describe("Code Mode SDK (src/sdk.ts)", () => {
  let tempDir: string;
  let activeServers: Array<{ stop: () => void }> = [];

  beforeAll(() => {
    tempDir = mkdtempSync(join(tmpdir(), "minclaw-sdk-test-"));
  });

  afterEach(() => {
    for (const s of activeServers) {
      try {
        s.stop();
      } catch {}
    }
    activeServers = [];
  });

  afterAll(() => {
    try {
      rmSync(tempDir, { recursive: true, force: true });
    } catch {}
  });

  function startMockDaemon(handler: MockToolHandler, omitId = false): string {
    const sockPath = join(tempDir, `mock-${Date.now()}-${Math.random().toString(36).slice(2)}.sock`);
    const server = Bun.listen<{ buffer: string }>({
      unix: sockPath,
      socket: {
        open(socket) {
          socket.data = { buffer: "" };
        },
        data(socket, raw) {
          socket.data.buffer += Buffer.from(raw).toString();
          const lines = socket.data.buffer.split("\n");
          socket.data.buffer = lines.pop() ?? "";

          for (const line of lines) {
            if (!line.trim()) continue;
            const msg = decode(line) as ClientMessage;
            if (msg.type !== "tool_call") continue;

            Promise.resolve(handler(msg))
              .then((res) => {
                if ("type" in res) {
                  socket.write(encode(res));
                } else {
                  const payload: ServerMessage = {
                    type: "tool_response",
                    ...(!omitId && msg.id ? { id: msg.id } : {}),
                    tool: res.tool,
                    output: res.output,
                    isError: res.isError,
                  };
                  socket.write(encode(payload));
                }
              })
              .catch((err) => {
                socket.write(
                  encode({
                    type: "tool_response",
                    ...(!omitId && msg.id ? { id: msg.id } : {}),
                    tool: msg.tool,
                    output: err instanceof Error ? err.message : String(err),
                    isError: true,
                  })
                );
              });
          }
        },
      },
    });
    activeServers.push(server);
    return sockPath;
  }

  test("exports tools and minclaw singleton aliases", () => {
    expect(minclaw).toBe(tools);
  });

  test("routes typed SDK methods with exact tool names and arguments", async () => {
    const recorded: Array<{ tool: string; args: Record<string, unknown>; sessionKey?: string }> = [];
    const sockPath = startMockDaemon(async (msg) => {
      recorded.push({ tool: msg.tool, args: msg.args, sessionKey: msg.sessionKey });
      return {
        tool: msg.tool,
        output: JSON.stringify({ ok: true, tool: msg.tool, args: msg.args }),
        isError: false,
      };
    });

    const sdk = createSdk({ socketPath: sockPath, sessionKey: "telegram:999" });

    await sdk.email.listUnread({ limit: 5, account: "gmail" });
    await sdk.email.read({ id: "msg-42", account: "gmail" });
    await sdk.email.send({ to: "a@b.com", subject: "Hi", body: "Hello", from: "me@b.com" });
    await sdk.calendar.listEvents({ limit: 3, account: "work" });
    await sdk.calendar.createEvent({
      summary: "Standup",
      startTime: "2026-12-03T09:00:00Z",
      endTime: "2026-12-03T09:30:00Z",
      location: "Zoom",
      description: "Daily sync",
    });
    await sdk.webSearch("bun test runner", 4);
    await sdk.webSearch({ query: "minclaw sdk", maxResults: 7 });
    await sdk.webFetch("https://example.com", 4096);
    await sdk.webFetch({ url: "https://example.org", maxSize: 8192 });
    await sdk.searchMemory("docker", 2);
    await sdk.remember("Prefers concise summaries");
    await sdk.readFile("/tmp/sample.txt", 100);
    await sdk.listJobs({ channel: "telegram", includeAll: false });
    await sdk.scheduleReminder({ when: "in 5 minutes", message: "Stretch", mode: "reminder" });
    await sdk.cancelJob("job-123");
    await sdk.youtube.search("ambient focus", 3);
    await sdk.youtube.play("lofi stream", "Firefox");
    await sdk.sendMessage("Ping");
    await sdk.sendFile("/tmp/report.pdf", "Report");
    await sdk.sendWidget({
      title: "Briefing",
      subtitle: "Morning",
      badge: "2 Urgent",
      items: [{ label: "Inbox", value: "3 unread", tone: "accent" }],
      footer: "MinClaw",
    });
    await sdk.queueSelfImprovement({
      title: "Add shortcut",
      description: "Create skill",
      toolName: "email",
      targetType: "skill",
    });
    await sdk.sessionReset("terminal:custom");
    await sdk.call("custom_tool", { foo: "bar" });

    expect(recorded).toEqual([
      { tool: "email", args: { action: "list_unread", limit: 5, account: "gmail" }, sessionKey: "telegram:999" },
      { tool: "email", args: { action: "read", id: "msg-42", account: "gmail" }, sessionKey: "telegram:999" },
      {
        tool: "email",
        args: { action: "send", to: "a@b.com", subject: "Hi", body: "Hello", from: "me@b.com" },
        sessionKey: "telegram:999",
      },
      { tool: "calendar", args: { action: "list_events", limit: 3, account: "work" }, sessionKey: "telegram:999" },
      {
        tool: "calendar",
        args: {
          action: "create_event",
          summary: "Standup",
          startTime: "2026-12-03T09:00:00Z",
          endTime: "2026-12-03T09:30:00Z",
          location: "Zoom",
          description: "Daily sync",
        },
        sessionKey: "telegram:999",
      },
      { tool: "web_search", args: { query: "bun test runner", maxResults: 4 }, sessionKey: "telegram:999" },
      { tool: "web_search", args: { query: "minclaw sdk", maxResults: 7 }, sessionKey: "telegram:999" },
      { tool: "web_fetch", args: { url: "https://example.com", maxSize: 4096 }, sessionKey: "telegram:999" },
      { tool: "web_fetch", args: { url: "https://example.org", maxSize: 8192 }, sessionKey: "telegram:999" },
      { tool: "search_memory", args: { query: "docker", maxResults: 2 }, sessionKey: "telegram:999" },
      { tool: "remember", args: { note: "Prefers concise summaries" }, sessionKey: "telegram:999" },
      { tool: "read_file", args: { path: "/tmp/sample.txt", maxLines: 100 }, sessionKey: "telegram:999" },
      { tool: "list_scheduled_jobs", args: { channel: "telegram", includeAll: false }, sessionKey: "telegram:999" },
      {
        tool: "schedule_reminder",
        args: { when: "in 5 minutes", message: "Stretch", mode: "reminder" },
        sessionKey: "telegram:999",
      },
      { tool: "cancel_scheduled_job", args: { id: "job-123" }, sessionKey: "telegram:999" },
      { tool: "youtube", args: { action: "search", query: "ambient focus", limit: 3 }, sessionKey: "telegram:999" },
      { tool: "youtube", args: { action: "play", query: "lofi stream", browser: "Firefox" }, sessionKey: "telegram:999" },
      { tool: "send_message", args: { text: "Ping" }, sessionKey: "telegram:999" },
      { tool: "send_file", args: { filePath: "/tmp/report.pdf", caption: "Report" }, sessionKey: "telegram:999" },
      {
        tool: "send_widget",
        args: {
          title: "Briefing",
          subtitle: "Morning",
          badge: "2 Urgent",
          items: [{ label: "Inbox", value: "3 unread", tone: "accent" }],
          footer: "MinClaw",
        },
        sessionKey: "telegram:999",
      },
      {
        tool: "queue_self_improvement",
        args: { title: "Add shortcut", description: "Create skill", toolName: "email", targetType: "skill" },
        sessionKey: "telegram:999",
      },
      { tool: "session_reset", args: { sessionKey: "terminal:custom" }, sessionKey: "telegram:999" },
      { tool: "custom_tool", args: { foo: "bar" }, sessionKey: "telegram:999" },
    ]);
  });

  test("supports concurrent Promise.all calls with out-of-order server delays and id correlation", async () => {
    const delays: Record<string, number> = {
      first: 60,
      second: 10,
      third: 35,
    };

    const sockPath = startMockDaemon(async (msg) => {
      const key = String(msg.args.query ?? "");
      expect(typeof msg.id).toBe("string");
      expect(msg.id!.length).toBeGreaterThan(0);
      await Bun.sleep(delays[key] ?? 5);
      return {
        tool: msg.tool,
        output: `result:${key}:${msg.id}`,
        isError: false,
      };
    });

    const sdk = createSdk({ socketPath: sockPath });
    const [r1, r2, r3] = await Promise.all([
      sdk.webSearch("first"),
      sdk.webSearch("second"),
      sdk.webSearch("third"),
    ]);

    expect(r1.startsWith("result:first:")).toBe(true);
    expect(r2.startsWith("result:second:")).toBe(true);
    expect(r3.startsWith("result:third:")).toBe(true);
  });

  test("remains backwards-compatible when daemon omits id in tool_response", async () => {
    const sockPath = startMockDaemon(
      async (msg) => ({
        tool: msg.tool,
        output: `legacy-ok:${msg.args.query}`,
        isError: false,
      }),
      true
    );

    const sdk = createSdk({ socketPath: sockPath });
    const result = await sdk.webSearch("legacy daemon");
    expect(result).toBe("legacy-ok:legacy daemon");
  });

  test("throws ToolCallError from callTool and returns { isError: true } from callToolRaw", async () => {
    const sockPath = startMockDaemon(async (msg) => ({
      tool: msg.tool,
      output: "Missing required parameter 'id'",
      isError: true,
    }));

    const raw = await callToolRaw("email", { action: "read" }, { socketPath: sockPath });
    expect(raw).toEqual({
      output: "Missing required parameter 'id'",
      isError: true,
    });

    let caught: unknown;
    try {
      await callTool("email", { action: "read" }, { socketPath: sockPath });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(ToolCallError);
    const toolErr = caught as ToolCallError;
    expect(toolErr.tool).toBe("email");
    expect(toolErr.output).toBe("Missing required parameter 'id'");
    expect(toolErr.message).toContain("email");
    expect(toolErr.message).toContain("Missing required parameter 'id'");
  });

  test("falls back to in-process execution when directInProcess=true, socket missing, or daemon returns unsupported/unknown/parse error", async () => {
    const extName = `sdk_fallback_echo_${Date.now()}`;
    registerToolExtension({
      tool: {
        name: extName,
        description: "Test tool for SDK in-process fallback",
        parameters: Type.Object({ value: Type.String() }),
      },
      execute: (args: { value: string }, ctx) => ({
        content: [
          {
            type: "text",
            text: `inproc:${args.value}:${ctx?.channel ?? "none"}:${ctx?.sender ?? "none"}`,
          },
        ],
        isError: false,
      }),
    });

    // 1. directInProcess: true (even if a valid socketPath were supplied)
    const neverHitSock = startMockDaemon(async () => {
      throw new Error("Should not hit daemon when directInProcess is true");
    });
    const directRes = await callTool(
      extName,
      { value: "direct" },
      { directInProcess: true, socketPath: neverHitSock, sessionKey: "telegram:777" }
    );
    expect(directRes).toBe("inproc:direct:telegram:777");

    // 2. Missing socket path falls back to in-process with default terminal:sdk context
    const missingSockPath = join(tempDir, "does-not-exist.sock");
    const missingSockRes = await callTool(extName, { value: "missing" }, { socketPath: missingSockPath });
    expect(missingSockRes).toBe("inproc:missing:terminal:sdk");

    // 3. Daemon returns unknown/unsupported/parse error -> falls back to in-process
    const unsupportedSock = startMockDaemon(async () => ({
      type: "error",
      message: "Unknown message type: tool_call",
    }));
    const sdk = createSdk({ socketPath: unsupportedSock, sessionKey: "slack:ops" });
    const fallbackRes = await sdk.call(extName, { value: "fallback" });
    expect(fallbackRes).toBe("inproc:fallback:slack:ops");
  });

  test("AGY_STATIC_DELEGATION_HEADER documents ./src/sdk.ts Code Mode batching", () => {
    expect(AGY_STATIC_DELEGATION_HEADER).toContain("Code Mode Batching");
    expect(AGY_STATIC_DELEGATION_HEADER).toContain("./src/sdk.ts");
    expect(AGY_STATIC_DELEGATION_HEADER).toContain("Promise.all");
    expect(AGY_STATIC_DELEGATION_HEADER).toContain("tools.email.listUnread");
    expect(AGY_STATIC_DELEGATION_HEADER).toContain("tools.calendar.listEvents");
    expect(AGY_STATIC_DELEGATION_HEADER).toContain("tools.sendWidget");
  });
});
