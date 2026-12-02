import { existsSync, unlinkSync, chmodSync } from "fs";
import { join } from "path";
import type { Socket } from "bun";
import { getStateDir } from "../auth/credentials.ts";
import {
  encode,
  decode,
  SOCKET_FILENAME,
  type ClientMessage,
  type ServerMessage,
} from "./protocol.ts";
import { handleMessage } from "../router.ts";
import { executeTool } from "../tools.ts";
import { listSessions } from "../memory/store.ts";
import { listJobs } from "../scheduler/scheduler.ts";
import type { IncomingMessage, ReplyFn } from "../channels/types.ts";

type ClientSocket = Socket<{ buffer: string }>;

const clients = new Map<ClientSocket, string>(); // socket → sessionId
let startTime = Date.now();
let activeChannelNames: string[] = [];

export function setActiveChannels(names: string[]): void {
  activeChannelNames = names;
}

export function notifySessionCleared(sessionId: string): void {
  const stripped = sessionId.startsWith("terminal:")
    ? sessionId.slice("terminal:".length)
    : sessionId;

  for (const [socket, sid] of clients.entries()) {
    const sidStripped = sid.startsWith("terminal:")
      ? sid.slice("terminal:".length)
      : sid;

    const matches =
      sid === sessionId ||
      sid === stripped ||
      sidStripped === sessionId ||
      sidStripped === stripped ||
      sidStripped.replace(/_/g, ":") === stripped.replace(/_/g, ":");

    if (matches) {
      socket.write(
        encode({
          type: "session_cleared",
          sessionId,
        })
      );
    }
  }
}

export function sendToTerminalSession(sessionId: string, text: string): boolean {
  let sent = false;
  for (const [socket, sid] of clients.entries()) {
    if (sid !== sessionId) continue;
    socket.write(
      encode({
        type: "chat_response",
        sessionId,
        text,
        done: true,
      })
    );
    sent = true;
  }
  return sent;
}

export function startDaemonServer(): { stop: () => void } {
  const socketPath = join(getStateDir(), SOCKET_FILENAME);
  startTime = Date.now();

  // Remove stale socket file
  if (existsSync(socketPath)) {
    unlinkSync(socketPath);
  }

  const server = Bun.listen<{ buffer: string }>({
    unix: socketPath,
    socket: {
      open(socket) {
        socket.data = { buffer: "" };
      },

      data(socket, raw) {
        socket.data.buffer += Buffer.from(raw).toString();

        // Process complete NDJSON lines
        const lines = socket.data.buffer.split("\n");
        socket.data.buffer = lines.pop() || "";

        for (const line of lines) {
          if (!line.trim()) continue;
          try {
            const msg = decode(line) as ClientMessage;
            handleClientMessage(socket, msg);
          } catch (err) {
            const errMsg =
              err instanceof Error ? err.message : String(err);
            socket.write(
              encode({ type: "error", message: `Parse error: ${errMsg}` })
            );
          }
        }
      },

      close(socket) {
        clients.delete(socket);
      },

      error(socket, err) {
        console.error(`[daemon] Socket error: ${err.message}`);
        clients.delete(socket);
      },
    },
  });

  try {
    chmodSync(socketPath, 0o600);
  } catch {}

  console.log(`[daemon] Listening on ${socketPath}`);

  return {
    stop() {
      server.stop();
      if (existsSync(socketPath)) {
        unlinkSync(socketPath);
      }
    },
  };
}

async function handleClientMessage(
  socket: ClientSocket,
  msg: ClientMessage
): Promise<void> {
  switch (msg.type) {
    case "ping": {
      socket.write(encode({ type: "pong" }));
      break;
    }

    case "status": {
      const sessions = listSessions();
      const jobs = listJobs();
      const response: ServerMessage = {
        type: "status_response",
        running: true,
        channels: activeChannelNames,
        uptime: Date.now() - startTime,
        sessions: sessions.length,
        jobs: jobs.length,
      };
      socket.write(encode(response));
      break;
    }

    case "chat": {
      clients.set(socket, msg.sessionId);

      let channel: IncomingMessage["channel"] = "terminal";
      let sender = msg.sessionId;
      const colonIdx = msg.sessionId.indexOf(":");
      if (colonIdx > 0) {
        channel = msg.sessionId.slice(0, colonIdx) as IncomingMessage["channel"];
        sender = msg.sessionId.slice(colonIdx + 1);
      }

      const incoming: IncomingMessage = {
        channel,
        sender,
        senderName: sender,
        text: msg.text,
        timestamp: Date.now(),
      };

      const reply: ReplyFn = async (text: string) => {
        socket.write(
          encode({
            type: "chat_response",
            sessionId: msg.sessionId,
            text,
            done: true,
          })
        );
      };

      const onStatus = async (statusText: string) => {
        socket.write(
          encode({
            type: "chat_status",
            sessionId: msg.sessionId,
            text: statusText,
          })
        );
      };

      const onChunk = async (chunkText: string) => {
        socket.write(
          encode({
            type: "chat_response",
            sessionId: msg.sessionId,
            text: chunkText,
            done: false,
          })
        );
      };

      try {
        await handleMessage(incoming, reply, onStatus, onChunk);
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        socket.write(encode({ type: "error", message: errMsg }));
      }
      break;
    }

    case "command": {
      clients.set(socket, msg.sessionId);

      let channel: IncomingMessage["channel"] = "terminal";
      let sender = msg.sessionId;
      const colonIdx = msg.sessionId.indexOf(":");
      if (colonIdx > 0) {
        channel = msg.sessionId.slice(0, colonIdx) as IncomingMessage["channel"];
        sender = msg.sessionId.slice(colonIdx + 1);
      }

      // Route commands through the router as if they were messages
      const commandText = msg.args
        ? `${msg.command} ${msg.args}`
        : msg.command;

      const incoming: IncomingMessage = {
        channel,
        sender,
        senderName: sender,
        text: commandText,
        timestamp: Date.now(),
      };

      const reply: ReplyFn = async (text: string) => {
        socket.write(encode({ type: "command_response", text }));
      };

      const onStatus = async (statusText: string) => {
        socket.write(
          encode({
            type: "chat_status",
            sessionId: msg.sessionId,
            text: statusText,
          })
        );
      };

      const onChunk = async (chunkText: string) => {
        socket.write(
          encode({
            type: "chat_response",
            sessionId: msg.sessionId,
            text: chunkText,
            done: false,
          })
        );
      };

      try {
        await handleMessage(incoming, reply, onStatus, onChunk);
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        socket.write(encode({ type: "error", message: errMsg }));
      }
      break;
    }

    case "tool_call": {
      const sessionKey =
        msg.sessionKey ||
        (process.env.TELEGRAM_OWNER_ID ? `telegram:${process.env.TELEGRAM_OWNER_ID}` : "voice:macbook");
      clients.set(socket, sessionKey);
      const colonIdx = sessionKey.indexOf(":");
      const toolContext =
        colonIdx > 0
          ? {
              channel: sessionKey.slice(0, colonIdx),
              sender: sessionKey.slice(colonIdx + 1),
            }
          : undefined;

      try {
        const res = await executeTool(msg.tool, msg.args || {}, toolContext);
        if (msg.tool === "session_reset") {
          notifySessionCleared("voice:macbook");
          notifySessionCleared("terminal:voice_macbook");
          notifySessionCleared(sessionKey);
        }
        socket.write(
          encode({
            type: "tool_response",
            ...(msg.id ? { id: msg.id } : {}),
            tool: msg.tool,
            output: res.content.map((c) => c.text).join("\n"),
            isError: res.isError,
          })
        );
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        socket.write(
          encode({
            type: "tool_response",
            ...(msg.id ? { id: msg.id } : {}),
            tool: msg.tool,
            output: errMsg,
            isError: true,
          })
        );
      }
      break;
    }
  }
}
