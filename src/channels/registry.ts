import { extname } from "node:path";

export type SendFileOptions = {
  recipient: string;
  filePath: string;
  caption?: string;
};

export type SendTextOptions = {
  recipient: string;
  text: string;
};

export type WidgetButtonSpec = {
  label: string;
  action: string;
  url?: string;
};

export type SendWidgetOptions = {
  recipient: string;
  html: string;
  chatData?: Record<string, unknown>;
  fallbackText?: string;
  buttons?: WidgetButtonSpec[][];
};

export type UpdateWidgetOptions = {
  recipient: string;
  messageId: number;
  chatData: Record<string, unknown>;
  fallbackText?: string;
  buttons?: WidgetButtonSpec[][];
};

export type ChannelSender = {
  sendFile(opts: SendFileOptions): Promise<void>;
  sendText?(opts: SendTextOptions): Promise<void>;
  sendWidget?(opts: SendWidgetOptions): Promise<{ messageId: number }>;
  updateWidget?(opts: UpdateWidgetOptions): Promise<void>;
};

const registry = new Map<string, ChannelSender>();

export function registerChannelSender(channel: string, sender: ChannelSender): void {
  registry.set(channel, sender);
}

export function getChannelSender(channel: string): ChannelSender | undefined {
  return registry.get(channel);
}

export function getRegisteredChannels(): string[] {
  return Array.from(registry.keys());
}

const IMAGE_EXTS = new Set([".jpg", ".jpeg", ".png", ".gif", ".webp"]);
const VIDEO_EXTS = new Set([".mp4", ".mov", ".avi", ".mkv", ".webm"]);
const AUDIO_EXTS = new Set([".mp3", ".ogg", ".wav", ".m4a", ".aac", ".flac"]);

export function detectMediaType(filePath: string): "image" | "video" | "audio" | "document" {
  const ext = extname(filePath).toLowerCase();
  if (IMAGE_EXTS.has(ext)) return "image";
  if (VIDEO_EXTS.has(ext)) return "video";
  if (AUDIO_EXTS.has(ext)) return "audio";
  return "document";
}

/**
 * Fail-closed channel allowlist check.
 * An empty allowlist denies all senders by default to prevent unintended multi-user access.
 */
export function isSenderAllowed(
  allowFrom: readonly string[] | undefined,
  sender: string,
  mode: "exact" | "whatsapp" = "exact"
): boolean {
  if (!allowFrom || allowFrom.length === 0 || !sender) return false;
  if (mode === "whatsapp") {
    return allowFrom.some((a) => {
      const normalized = a.replace("+", "").trim();
      return normalized.length > 0 && sender.includes(normalized);
    });
  }
  return allowFrom.includes(sender);
}
