import { existsSync } from "fs";
import { join } from "path";
import type { Socket } from "bun";
import type { Static } from "@sinclair/typebox";
import { getStateDir } from "./auth/credentials.ts";
import { SOCKET_FILENAME, decode, encode, type ServerMessage } from "./daemon/protocol.ts";
import { executeTool, type SendWidgetParams, type ToolContext } from "./tools.ts";

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_SESSION_KEY = "terminal:sdk";

export type SdkCallOptions = {
  sessionKey?: string;
  directInProcess?: boolean;
  timeoutMs?: number;
  socketPath?: string;
};

export type SdkRawResult = {
  output: string;
  isError: boolean;
};

export class ToolCallError extends Error {
  readonly tool: string;
  readonly output: string;

  constructor(tool: string, output: string) {
    super(`Tool '${tool}' failed: ${output}`);
    this.name = "ToolCallError";
    this.tool = tool;
    this.output = output;
  }
}

type DaemonAttempt = SdkRawResult & { handled: boolean };

function buildToolContext(sessionKey?: string): ToolContext {
  const effectiveKey = sessionKey || DEFAULT_SESSION_KEY;
  const colonIdx = effectiveKey.indexOf(":");
  const channel = colonIdx > 0 ? effectiveKey.slice(0, colonIdx) : "terminal";
  const sender = colonIdx > 0 ? effectiveKey.slice(colonIdx + 1) : effectiveKey;

  return {
    channel: channel || "terminal",
    sender: sender || "sdk",
    sessionKey: effectiveKey,
    reply: async (msg: string) => {
      console.log(msg);
    },
  };
}

function unrefHandle(handle: unknown): void {
  (handle as { unref?: () => void } | undefined)?.unref?.();
}

async function callToolViaDaemon(
  tool: string,
  args: Record<string, unknown>,
  options?: SdkCallOptions
): Promise<DaemonAttempt> {
  const sockPath = options?.socketPath ?? join(getStateDir(), SOCKET_FILENAME);
  if (!existsSync(sockPath)) {
    return { handled: false, output: "", isError: false };
  }

  const reqId = crypto.randomUUID();
  const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  return new Promise((resolve) => {
    let resolved = false;
    let buffer = "";
    let socket: Socket<undefined> | undefined;

    const finish = (result: DaemonAttempt) => {
      if (resolved) return;
      resolved = true;
      clearTimeout(timer);
      try {
        socket?.end();
        unrefHandle(socket);
      } catch {}
      resolve(result);
    };

    const timer = setTimeout(() => {
      finish({
        handled: true,
        output: `Daemon socket request timed out after ${timeoutMs}ms`,
        isError: true,
      });
    }, timeoutMs);
    unrefHandle(timer);

    try {
      Bun.connect<undefined>({
        unix: sockPath,
        socket: {
          open(s) {
            if (resolved) {
              try {
                s.end();
                unrefHandle(s);
              } catch {}
              return;
            }
            socket = s;
            s.write(
              encode({
                type: "tool_call",
                id: reqId,
                tool,
                args,
                ...(options?.sessionKey ? { sessionKey: options.sessionKey } : {}),
              })
            );
          },
          data(_s, raw) {
            buffer += Buffer.from(raw).toString();
            const lines = buffer.split("\n");
            buffer = lines.pop() ?? "";

            for (const line of lines) {
              if (!line.trim()) continue;
              let res: ServerMessage;
              try {
                res = decode(line) as ServerMessage;
              } catch {
                continue;
              }

              if (res.type === "tool_response") {
                if (!res.id || res.id === reqId) {
                  finish({
                    handled: true,
                    output: res.output ?? "",
                    isError: Boolean(res.isError),
                  });
                  return;
                }
              } else if (res.type === "error") {
                const msg = res.message || "Daemon error";
                if (/unsupported|unknown|parse/i.test(msg)) {
                  finish({ handled: false, output: msg, isError: true });
                } else {
                  finish({ handled: true, output: msg, isError: true });
                }
                return;
              }
            }
          },
          close() {
            finish({ handled: false, output: "Socket closed without response", isError: false });
          },
          error(_s, err) {
            finish({ handled: false, output: err.message, isError: false });
          },
        },
      }).catch(() => {
        finish({ handled: false, output: "Could not connect to daemon socket", isError: false });
      });
    } catch {
      finish({ handled: false, output: "Could not connect to daemon socket", isError: false });
    }
  });
}

/**
 * Execute a MinClaw tool via the running daemon socket (when available) or in-process fallback.
 */
export async function callToolRaw(
  tool: string,
  args?: Record<string, unknown>,
  options?: SdkCallOptions
): Promise<SdkRawResult> {
  const safeArgs = args ?? {};

  if (!options?.directInProcess) {
    const daemonResult = await callToolViaDaemon(tool, safeArgs, options);
    if (daemonResult.handled) {
      return { output: daemonResult.output, isError: daemonResult.isError };
    }
  }

  try {
    const result = await executeTool(tool, safeArgs, buildToolContext(options?.sessionKey));
    return {
      output: result.content.map((c) => c.text).join("\n"),
      isError: Boolean(result.isError),
    };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    return { output: errMsg, isError: true };
  }
}

/**
 * Execute a MinClaw tool and return its text output, throwing `ToolCallError` on tool error.
 */
export async function callTool(
  tool: string,
  args?: Record<string, unknown>,
  options?: SdkCallOptions
): Promise<string> {
  const res = await callToolRaw(tool, args, options);
  if (res.isError) {
    throw new ToolCallError(tool, res.output);
  }
  return res.output;
}

function normalizeStringOrArgs<T extends Record<string, unknown>>(
  first: string | T,
  primaryKey: string,
  extraKey?: string,
  extraVal?: unknown
): Record<string, unknown> {
  if (typeof first === "string") {
    return {
      [primaryKey]: first,
      ...(extraKey && extraVal !== undefined ? { [extraKey]: extraVal } : {}),
    };
  }
  return first;
}

/**
 * Create a typed MinClaw SDK instance bound to default call options.
 */
export function createSdk(defaults?: SdkCallOptions) {
  const mergeOpts = (options?: SdkCallOptions): SdkCallOptions | undefined =>
    defaults || options ? { ...defaults, ...options } : undefined;

  const call = (tool: string, args?: Record<string, unknown>, options?: SdkCallOptions): Promise<string> =>
    callTool(tool, args, mergeOpts(options));

  const callRaw = (
    tool: string,
    args?: Record<string, unknown>,
    options?: SdkCallOptions
  ): Promise<SdkRawResult> => callToolRaw(tool, args, mergeOpts(options));

  return {
    email: {
      listUnread: (args?: { limit?: number; account?: string }) =>
        call("email", { action: "list_unread", ...args }),
      read: (args: { id: string; account?: string }) =>
        call("email", { action: "read", ...args }),
      send: (args: { to: string; subject: string; body: string; from?: string }) =>
        call("email", { action: "send", ...args }),
    },
    calendar: {
      listEvents: (args?: { limit?: number; account?: string }) =>
        call("calendar", { action: "list_events", ...args }),
      createEvent: (args: {
        summary: string;
        startTime: string;
        endTime?: string;
        location?: string;
        description?: string;
        account?: string;
      }) => call("calendar", { action: "create_event", ...args }),
    },
    webSearch: (queryOrArgs: string | { query: string; maxResults?: number }, maxResults?: number) =>
      call("web_search", normalizeStringOrArgs(queryOrArgs, "query", "maxResults", maxResults)),
    webFetch: (urlOrArgs: string | { url: string; maxSize?: number }, maxSize?: number) =>
      call("web_fetch", normalizeStringOrArgs(urlOrArgs, "url", "maxSize", maxSize)),
    searchMemory: (queryOrArgs: string | { query: string; maxResults?: number }, maxResults?: number) =>
      call("search_memory", normalizeStringOrArgs(queryOrArgs, "query", "maxResults", maxResults)),
    remember: (note: string) => call("remember", { note }),
    readFile: (pathOrArgs: string | { path: string; maxLines?: number }, maxLines?: number) =>
      call("read_file", normalizeStringOrArgs(pathOrArgs, "path", "maxLines", maxLines)),
    listJobs: (args?: { channel?: string; includeAll?: boolean }) =>
      call("list_scheduled_jobs", args ?? {}),
    scheduleReminder: (args: { when: string; message: string; mode?: "reminder" | "agent" }) =>
      call("schedule_reminder", args),
    cancelJob: (id: string) => call("cancel_scheduled_job", { id }),
    youtube: {
      search: (queryOrArgs: string | { query: string; limit?: number }, limit?: number) =>
        call("youtube", {
          action: "search",
          ...normalizeStringOrArgs(queryOrArgs, "query", "limit", limit),
        }),
      play: (queryOrArgs: string | { query: string; browser?: string }, browser?: string) =>
        call("youtube", {
          action: "play",
          ...normalizeStringOrArgs(queryOrArgs, "query", "browser", browser),
        }),
    },
    sendMessage: (text: string) => call("send_message", { text }),
    sendFile: (filePathOrArgs: string | { filePath: string; caption?: string }, caption?: string) =>
      call("send_file", normalizeStringOrArgs(filePathOrArgs, "filePath", "caption", caption)),
    sendWidget: (args: Static<typeof SendWidgetParams>) =>
      call("send_widget", args as Record<string, unknown>),
    queueSelfImprovement: (args: {
      title: string;
      description: string;
      toolName?: string;
      targetType?: "skill" | "script" | "operational_runbook" | "general";
    }) => call("queue_self_improvement", args),
    sessionReset: (sessionKey?: string) =>
      call("session_reset", sessionKey !== undefined ? { sessionKey } : {}),
    call,
    callRaw,
  };
}

export const tools = createSdk();
export const minclaw = tools;
