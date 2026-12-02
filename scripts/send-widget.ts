#!/usr/bin/env bun
/**
 * scripts/send-widget.ts
 *
 * Deterministic helper script to safely format and invoke `send_widget`.
 * Handles parsing of CLI arguments where `items` and `actions` may be passed
 * as JSON strings or arrays, ensuring robust conversion before tool execution.
 */

import { parseArgs } from "node:util";

const options = {
  title: { type: "string" as const },
  header: { type: "string" as const },
  subtitle: { type: "string" as const },
  badge: { type: "string" as const },
  body: { type: "string" as const },
  items: { type: "string" as const },
  actions: { type: "string" as const },
  customHtml: { type: "string" as const },
  footer: { type: "string" as const },
  session: { type: "string" as const, short: "s" },
  recipient: { type: "string" as const, short: "r" },
  channel: { type: "string" as const, short: "c" },
  help: { type: "boolean" as const, short: "h" },
};

const { values } = parseArgs({
  args: process.argv.slice(2),
  options,
  strict: false,
});

if (values.help) {
  console.log(`
Usage:
  bun run scripts/send-widget.ts --title="Title" --body="Text" [options]

Options:
  --title="<string>"       Card title
  --header="<string>"      Optional top header
  --body="<string>"        Card text
  --items="<json-string>"  Array of { label, value } or raw key/val
  --actions="<json-str>"   Array of { label, action } or { label, command }
  --customHtml="<html-str>" Custom Telegram HTML body
  --session="<sessionKey>" Target session key (e.g. 'telegram:1296533242')
  --recipient="<string>"   Target chat or user ID
  --channel="<string>"     Target channel (e.g. 'telegram')
`);
  process.exit(0);
}

function safeParseJson(input: string | undefined): any {
  if (!input) return undefined;
  if (typeof input !== "string") return input;
  const trimmed = input.trim();
  try {
    const parsed = JSON.parse(trimmed);
    if (typeof parsed === "string") {
      try {
        return JSON.parse(parsed);
      } catch {
        return parsed;
      }
    }
    return parsed;
  } catch {
    // If JSON parsing fails, attempt relaxed single-to-double quote conversion
    if ((trimmed.startsWith("[") && trimmed.endsWith("]")) || (trimmed.startsWith("{") && trimmed.endsWith("}"))) {
      try {
        const sanitized = trimmed.replace(/'/g, '"');
        return JSON.parse(sanitized);
      } catch {
        // Fall back to returning string
      }
    }
    return input;
  }
}

function normalizeAction(item: any): { label: string; action: string; url?: string } | null {
  if (!item) return null;
  if (typeof item === "string") {
    const str = item.trim();
    if (!str) return null;
    if (str.includes("|")) {
      const [lbl = "", act = ""] = str.split("|", 2);
      return { label: lbl.trim(), action: act.trim() };
    }
    return { label: str, action: str };
  }
  if (typeof item === "object") {
    const label = item.label || item.text || item.title || item.name || item.action || item.command || "Action";
    const action = item.action || item.command || item.value || item.id || "";
    const url = item.url;
    return {
      label: String(label),
      action: String(action),
      ...(url ? { url: String(url) } : {}),
    };
  }
  return null;
}

const itemsRaw = typeof values.items === "string" ? values.items : undefined;
const actionsRaw = typeof values.actions === "string" ? values.actions : undefined;
let parsedItems = safeParseJson(itemsRaw);
let rawActions = safeParseJson(actionsRaw);

let parsedActions: Array<{ label: string; action: string; url?: string }> = [];

if (rawActions) {
  if (Array.isArray(rawActions)) {
    parsedActions = rawActions
      .map(normalizeAction)
      .filter((a): a is { label: string; action: string; url?: string } => a !== null);
  } else if (typeof rawActions === "object") {
    const normalized = normalizeAction(rawActions);
    if (normalized) parsedActions = [normalized];
  } else if (typeof rawActions === "string") {
    // Could be comma or semicolon separated action strings
    const parts = rawActions.includes(";") ? rawActions.split(";") : [rawActions];
    parsedActions = parts
      .map(normalizeAction)
      .filter((a): a is { label: string; action: string; url?: string } => a !== null);
  }
}

if (parsedItems && !Array.isArray(parsedItems)) {
  if (typeof parsedItems === "object") {
    parsedItems = Object.entries(parsedItems).map(([label, value]) => ({
      label,
      value: String(value),
    }));
  } else {
    parsedItems = [parsedItems];
  }
}

// If customHtml is not provided and items are present, format a clean dark-mode representation
let html = typeof values.customHtml === "string" ? values.customHtml : "";
if (!html && Array.isArray(parsedItems)) {
  const itemRows = parsedItems
    .map((item) => `• <b>${item.label || item.key || ""}:</b> ${item.value || ""}`)
    .join("\n");
  const bodyText = typeof values.body === "string" ? values.body : "";
  html = bodyText ? `${bodyText}\n\n${itemRows}` : itemRows;
}

const targetSession =
  values.session ||
  (values.channel && values.recipient ? `${values.channel}:${values.recipient}` : undefined) ||
  (process.env.TELEGRAM_OWNER_ID ? `telegram:${process.env.TELEGRAM_OWNER_ID}` : undefined);

const payload: Record<string, any> = {};
if (values.title) payload.title = values.title;
if (values.header) payload.header = values.header;
if (values.subtitle) payload.subtitle = values.subtitle;
if (values.badge) payload.badge = values.badge;
if (values.body) payload.body = values.body;
if (html) payload.customHtml = html;
if (values.footer) payload.footer = values.footer;
if (parsedItems) payload.items = parsedItems;
if (parsedActions && parsedActions.length > 0) payload.actions = parsedActions;
if (values.recipient) payload.recipient = values.recipient;
if (values.channel) payload.channel = values.channel;

const cmdArgs = ["run", "src/cli.ts", "tool", "call", "send_widget"];
if (targetSession) cmdArgs.push(`--session=${targetSession}`);
cmdArgs.push(`--json=${JSON.stringify(payload)}`);

console.error(`[send-widget] Executing send_widget with sanitized arguments...`);
const proc = Bun.spawn(["bun", ...cmdArgs], {
  stdout: "inherit",
  stderr: "inherit",
});

const exitCode = await proc.exited;
process.exit(exitCode);
