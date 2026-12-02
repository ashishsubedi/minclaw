<p align="center">
  <img src="public/minclaw.svg" width="200" alt="MinClaw logo" />
</p>

# MinClaw

**Your own personal AI assistant. AI that rewrites itself.**

MinClaw is a self-improving AI agent that runs as a background daemon on your machine. Chat with it from your terminal, WhatsApp, Telegram, Slack, Web UI, or push-to-talk voice on macOS — and ask it to add new skills, scripts, and fixes as it goes.

<p align="center">
  <img src="public/minclaw-in-whatsapp.png" width="150" alt="MinClaw on WhatsApp" /><br/>
  NakedClaw in WhatsApp
</p>

## Why MinClaw?

[OpenClaw](https://github.com/openclaw/openclaw) is great, but it's wearing a lot of clothes:

- A **macOS app** (204 Swift files, code signing, notarization, DMG packaging)
- An **iOS app** (28 Swift files, Xcode provisioning)
- An **Android app** (63 Kotlin files, Gradle build)
- A **web dashboard** (113 files, Lit components, Vite, Playwright)
- **127 npm dependencies** including sharp, pdfjs, playwright, AWS Bedrock SDK
- **617 documentation files** + a full Chinese translation pipeline
- **7 CI/CD workflows**, Docker images, 50+ release scripts
- **451,926 lines of code** across 2,581 files

MinClaw strips all of that away. No Electron bloat. No mobile apps. No 32 channel plugins. Just a daemon (~18.9K lines of TypeScript, **10 runtime dependencies**), a CLI/TUI, a lightweight Web UI, three messaging channels (WhatsApp, Telegram, Slack), and an optional macOS voice companion.

All the good functionality. None of the clothes. Truly naked.

## Features

- **Memory** — saves chat history in `memory/chats/*.md`, keeps persistent facts in `brain/permanent-memory.md`, and summarizes long conversations automatically.
- **Heartbeat** — runs on a schedule to check emails, tasks, and reminders, waking the AI only when something needs attention.
- **Scheduler** — natural language scheduling ("remind me at 10", "every day at 9am") for simple reminders or automated tasks.
- **Multiple terminals** — open as many `minclaw` sessions as you want.
- **Config hot-reload** — edit `minclaw.json5` and heartbeat/scheduler update automatically.
- **Model Fallbacks** — works with Antigravity (`agy`), Gemini, Anthropic, OpenAI, Codex, GitHub Copilot, and local Ollama models, automatically falling back if the primary fails.
- **Email, Calendar & YouTube** — read and send Gmail or IMAP emails, manage Google Calendar events, and search or play YouTube videos.
- **Web UI** — manage sessions, system usage, memory, integrations, skills, config, and scheduled jobs from your browser.
- **Web Search & Fetch** — built-in web search (via SearXNG) and direct page fetching.
- **Voice & Media** — transcribes voice notes, reads image attachments, and includes an optional macOS push-to-talk voice companion (`minclaw voice`).
- **Local Privacy & Security** — keeps credentials and chats local with private file permissions, macOS Touch ID / password lock for the Web UI, and command safeguards.
- **Usage Summaries** — token usage and estimated cost breakdown for every interaction.
- **Skills & Self-Improvement** — 100% compatible with [OpenClaw](https://github.com/openclaw/openclaw) and ClawHub skills, and MinClaw can create or queue new skills and helper scripts for itself.

<p align="center">
  <img src="public/sc-Terminal.gif" width="700" alt="MinClaw terminal chat" /><br/>
  Access it via the terminal
</p>

## Quick Start

```bash
bun install
bun link
cp .env.example .env   # add API keys / bot tokens

minclaw setup          # authenticate providers
minclaw start          # start daemon + Web UI (http://127.0.0.1:8787)
minclaw                # chat in terminal
```

Optional SearXNG setup for `web_search` (defaults to `http://localhost:8080`, override with `SEARXNG_BASE_URL` in `.env`):

```bash
docker run -d -p 8080:8080 -v "$(pwd)/searxng:/etc/searxng" \
  -e "SEARXNG_SETTINGS_PATH=/etc/searxng/settings.yml" searxng/searxng:latest
```

## Web UI

Started automatically with `minclaw start` at `http://127.0.0.1:8787` (`NAKEDCLAW_WEB_PORT`, or standalone via `bun run web`; optional `Caddyfile` maps `http://minclaw.localhost`):

- **Overview** — daemon status, connected channels, and live chat
- **Sessions & Activity** — view and delete chat sessions across all channels
- **Telemetry** — live CPU, memory, and storage usage
- **Memory** — browse saved memory files and search past conversations
- **Integrations** — WhatsApp QR pairing, Telegram settings, Gmail/IMAP & Google OAuth, and Skills
- **Scheduler** — view, run, edit, or delete scheduled jobs
- **Configuration** — hot-edit `minclaw.json5`

## Auth & Providers

Credentials are read from `.env` / environment variables first, then `~/.minclaw/credentials.json`:

- **Antigravity (`agy`)**: local `agy` CLI runtime
- **Google Gemini**: `GEMINI_API_KEY`, `MPA_GEMINI_KEY_FREE`, or `MPA_GEMINI_KEY`
- **Anthropic**: `minclaw setup` (setup token or API key) or `ANTHROPIC_API_KEY`
- **OpenAI / Codex**: `minclaw setup` (API key or ChatGPT OAuth) or `OPENAI_API_KEY`
- **GitHub Copilot**: `minclaw setup` (OAuth)
- **Ollama**: local endpoint (`http://localhost:11434/v1` or `model.baseUrl`), optional `OLLAMA_API_KEY`
- **Whisper**: `minclaw setup` (OpenAI key) or local `WHISPER_PATH` (`mlx_whisper` / `whisper-cli`)
- **Gmail & Calendar**: `GOOGLE_CLIENT_ID` + `GOOGLE_CLIENT_SECRET` in `.env`, linked via Web UI

## CLI

```bash
minclaw                                # chat with the agent
minclaw setup                          # configure credentials
minclaw connect <wa|tg|slack>          # connect a messaging channel
minclaw models                         # interactive model/provider picker
minclaw models set <provider>/<model>  # set model directly
minclaw start [--verbose]              # start daemon + Web UI
minclaw stop                           # stop daemon
minclaw restart [--verbose]            # restart daemon
minclaw status                         # show daemon status
minclaw logs [-f] [--lines=N]          # view or tail daemon logs
minclaw sessions                       # interactive session browser (TUI)
minclaw skills [sync|install|info]     # manage OpenClaw / ClawHub skills
minclaw tool [list|call <name> k=v]    # run built-in or extension tools
minclaw voice [start|stop|status|build|enroll]  # macOS voice companion
minclaw help                           # show help
```

In-chat slash commands: `/help`, `/reset`, `/status`, `/memory`, `/search`, `/schedule`, `/jobs`, `/cancel`, `/heartbeat`, `/skills`.

### Creating Skills

Add `skills/<name>/SKILL.md` (with YAML `name` and `description` frontmatter, plus optional `scripts/`, `references/`, `assets/`), or simply ask MinClaw to create one.

<p align="center">
  <img src="public/minclaw-sessions.png" width="700" alt="MinClaw session browser" /><br/>
  Manage and view sessions in terminal
</p>

## Channels

- **Terminal**: always available via `minclaw`.
- **WhatsApp (`minclaw connect wa`)**: enables WhatsApp and shows a terminal QR code (auth saved in `.wa-auth/`).
- **Telegram (`minclaw connect tg`)**: verifies a `@BotFather` token and saves `TELEGRAM_BOT_TOKEN` to `.env`; supports rich formatting, live status widgets, and voice notes.
- **Slack (`minclaw connect slack`)**: connects via Socket Mode using your Bot (`xoxb-`) and App (`xapp-`) tokens.

Restrict senders via `allowFrom` in `minclaw.json5` (or gitignored `minclaw.local.json5`), or via `TELEGRAM_OWNER_ID` / `TELEGRAM_ALLOWED_USERS` in `.env`.

## Testing & CI

```bash
bun run lint                     # TypeScript check (tsc --noEmit, also in .githooks/pre-commit)
bun run test                     # lint + bun test
bun run scripts/run-ci-tests.ts  # isolated per-suite runner used by CI
```

GitHub Actions (`.github/workflows/ci.yml`) runs lint and `scripts/run-ci-tests.ts` on `ubuntu-latest`, skipping the 3 macOS-only suites (`voice-extension.test.ts`, `security-phase2.test.ts`, `security-phase3.test.ts`) outside `darwin`.

## Architecture

```
~/.minclaw/                  state dir (credentials, auth, voiceprint, daemon.pid/sock, logs)
minclaw.json5                base config (+ optional gitignored minclaw.local.json5)
.env                         secrets & runtime overrides (see .env.example)

src/                         daemon, agent runtime, channels, tools, SDK, Web UI, security
brain/                       system.md, permanent-memory.md, operational-memory.md, heartbeat.md, channels.md
extensions/voice-mac/        optional macOS Swift push-to-talk HUD + Kokoro TTS
scripts/                     helper scripts & CI test runner
skills/                      OpenClaw / ClawHub & custom skills
sessions/                    JSONL transcripts, compacted state, scheduled-jobs.json
memory/                      markdown chat history + temporary-memory.md
public/web/                  Web UI dashboard assets
test/                        29 test suites
```

Daemon runs in the background, watches `minclaw.json5`, and communicates with the CLI, scripts, and voice companion over `~/.minclaw/daemon.sock`.
