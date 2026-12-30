# Coding Orchestrator

A web-based UI for managing and interacting with AI coding agents. It provides a chat-like interface to send prompts to coding agents (such as Anita, Codex, and Claude), stream their responses in real time, and organize work into projects and sessions.

📖 Full documentation lives at <https://germanescobar.github.io/controller/docs>
(architecture, installation, state-location, macOS privacy prompts, and a
machine-readable `/llms.txt`).

## Features

- **Multi-provider support** — plug in different AI coding agents (Anita, Codex, Claude) and switch between them per session.
- **Project management** — register local project directories and manage them from a sidebar.
- **Session management** — create, resume, and archive coding sessions within each project. Sessions persist their event history to disk.
- **Tasks and coordinators** — each project has one coordinator conversation for planning and delegation. Delegated work becomes a task (a worktree, a primary session, a title, and a description). A global task board and a sidebar task queue show what needs you, what is running, and what is ready for review. Agents manage tasks with `controller tasks`. See `docs/content/docs/task-board.mdx` and the design in `docs/design/task-board.md`.
- **Scheduled sessions** — schedule a session to run later via `controller schedules` (see Usage): either once at a specific time or on a recurring cron schedule. Schedules survive restarts and fire on the next scheduler tick after their target time.
- **Real-time streaming** — agent output (text, reasoning, tool calls, tool results) is streamed to the browser via SSE.
- **Model selection** — choose which model to use for each session.
- **Slash-command skills** — type `/<skill-name>` in the chat input to activate an installed skill for Anita, Codex, or Claude. The orchestrator is the only source of truth for slash commands; it prepends the `SKILL.md` body at send time and turns off the agent CLIs' own slash-command paths so the two never compete.
- **API key management** — configure provider API keys through a settings dialog; keys are passed as environment variables to the agent process.
- **Responsive UI** — dark-themed interface with a collapsible sidebar that works on desktop and mobile.
- **Desktop shell** — optional Electron wrapper that runs the same UI and backend as the browser app.

## Architecture

```
client/          React + Vite frontend (Tailwind CSS, shadcn/ui)
electron/        Electron desktop shell
server/          Express API backend
  lib/
    agents.ts    Agent provider abstraction & Anita/Codex/Claude adapters
    sessions.ts  Session & event persistence (JSON/JSONL files)
    projects.ts  Project registry
    api-keys.ts  API key storage
  routes/
    sessions.ts  SSE streaming, session CRUD
    projects.ts  Project CRUD
    models.ts    Model listing
    api-keys.ts  API key CRUD
```

The server spawns agent CLIs as child processes, parses their JSON output streams, normalizes events into a common format (`AgentStreamEvent`), and forwards them to the client over SSE. Session state and events are stored as JSON/JSONL files under the Controller home, in a per-checkout directory keyed by the absolute path — `${CONTROLLER_HOME}/projects/<basename>-<hash16>/{sessions,events,attachments,schedules}/` (see `projectStoreDir` in `server/lib/paths.ts`) — never inside the project working tree.

Embedded terminal tabs are backed by deterministic `tmux` sessions. The Express server attaches browser WebSocket connections to those sessions, so commands started in a terminal can survive browser refreshes and backend hot reloads. Closing a terminal tab intentionally kills its associated `tmux` session.

Electron is an additional shell around the same app. In development it loads the Vite dev server. In packaged builds it starts the compiled Express backend locally and loads the built client from that backend, so browser and desktop modes keep the same API, SSE, and WebSocket contracts.

### State location

Controller keeps all of its runtime state (project list, API keys, worktrees, session transcripts, unified skill catalog, installed CLI) in a single **Controller home** directory, resolved in this order:

1. `CONTROLLER_HOME` — the canonical override. If set, everything lands under it.
2. Platform default:
   - **macOS** — `~/Library/Application Support/Controller/`
   - **Linux** — `$XDG_STATE_HOME/Controller/`, falling back to `~/.local/state/Controller/`
   - **Other** — `~/coding-orchestrator/` (legacy fallback; future work will add `%LOCALAPPDATA%` for Windows)

If you're upgrading from a pre-223 install that had state under `~/coding-orchestrator/`, **do not move the directory with `mv`**. Linked worktrees live inside the home, and three things are keyed by their absolute path: Git's backlink in the main repository (`.git/worktrees/<name>/gitdir`), the paths in `worktrees.json` and session records, and the per-checkout store under `projects/<basename>-<hash>/` (sessions, events, schedules). A bare move leaves every linked checkout `prunable` in Git and starts its session history from scratch. Pick one of these instead.

**Option 1 — keep the existing location (recommended).** Point the new build at the old directory. Nothing is rewritten, so every path, Git backlink, and agent-native transcript stays valid:

```sh
export CONTROLLER_HOME=~/coding-orchestrator
```

Set it wherever you start Controller (shell profile, launch script). The value must resolve to the exact old path.

**Option 2 — migrate to the platform home.** Quit Controller and let any agent runs finish, then run the migration from a checkout of this repository. It refuses to run while a Controller server or agent run is live, refuses to merge into an existing destination, and refuses (changing nothing) when the home contains a main Git repository with linked worktrees, or a linked checkout with initialized submodules, because moving them would break their Git links. Use option 1 for that layout:

```sh
# Preview: lists store re-keys, rewritten records, and checkouts to repair
npm run migrate-home -- --from ~/coding-orchestrator --dry-run

# Migrate (destination defaults to CONTROLLER_HOME or the platform home)
npm run migrate-home -- --from ~/coding-orchestrator --backup ~/controller-home-backup
```

The migration renames the directory (same filesystem only), re-keys the session stores of checkouts that moved, rewrites path values in Controller's JSON records (registry, session headers, schedules, tasks, queues, attachment metadata) so they follow both the new home and any re-keyed store, and runs `git worktree repair` for each linked checkout, verifying the backlink afterwards. Event logs and attachment payloads are history and are not rewritten. If any step fails, every applied step is reverted. Before changing anything it copies each record it rewrites, plus each Git backlink it touches, into the backup directory and writes `manifest.json`. To undo, before you start using the new home:

```sh
npm run migrate-home -- --rollback ~/controller-home-backup
```

Rollback refuses to overwrite records that changed or were deleted after the migration unless you pass `--force`, which restores them from the backup. Remove the backup directory once you're satisfied.

Limitation: agent CLIs keep their own transcripts outside Controller, and Claude Code keys them by working directory, so after a migration it may not resume a conversation started at the old path. Controller's own transcript is preserved. Use option 1 if native resume of old Claude sessions matters.

### macOS privacy prompts

macOS shows "Allow access to..." dialogs when a process reads `~/Desktop`, `~/Documents`, `~/Downloads`, or `~/Music`. Controller's *own* state lives under `~/Library/Application Support/Controller/`, which is exempt — that path never triggers TCC. Prompts you can still see in normal use:

| Trigger | First-time effect | How to reset |
|---|---|---|
| Add a project whose path lives under a protected folder (e.g. `~/Downloads/foo`) and then run a worktree or session on it | "Controller wants to access ~/Downloads" the first time the process reads inside the chosen path | System Settings → Privacy & Security → Files and Folders → Controller. Toggle off and on to re-prompt. |
| Use the **Browse…** button on the *Add a project* card while running inside the packaged Electron app | The native picker grants access implicitly; no separate prompt fires | n/a |
| Import a skill from a per-agent home (`~/.codex/skills/`, `~/.claude/skills/`, `~/.anita/skills/`) that's on a protected volume | Prompt for the agent's home folder | Same panel |

The prompts fire at most once per (process × folder) and persist across launches as long as the app's code signature is stable. For development builds the signature changes on every rebuild, which is the main reason a clean install shows the prompt more often than a packaged build does.

## Getting Started

### Prerequisites

- Node.js 20+
- `tmux` for persistent embedded terminals that survive backend restarts
- At least one supported coding agent CLI installed and on your `PATH`:
  - **Anita** (`anita`)
  - **Codex** (`codex`)
  - **Claude** (`claude`)

### Install & Run

```bash
npm install
npm run dev
```

This starts both the Express server (port 3102 by default) and the Vite dev server concurrently. Each dev launch keeps its CLI and runtime under a separate `<CONTROLLER_HOME>/dev/` directory, so development does not replace the packaged app's CLI or another launch from the same checkout. Servers sharing one Controller home claim a single owner for schedules, wakes, goals, and managed-skill installation; a second server still serves requests and takes over shared work when the owner exits.

The Vite dev server listens on port 4502 by default and proxies `/api` and both `/ws` endpoints to the Express server. Devices on the same Tailscale network can reach it using the host's Tailscale name or address. See [Remote access](docs/content/docs/remote-access.mdx).

### Before merging

Run the local checks from the task worktree root on macOS with Node.js 24
and `tmux` on your PATH (`brew install tmux`). Run `npm ci` first if the
worktree dependencies are missing or stale.

```bash
npm run premerge
```

The command runs `npm run build`, `npm test` (parallel), then
`npm run test:serial`, stopping at the first failure. Both test runs use a
temporary directory with spaces in its name. Use a checkout path containing
spaces (as in Controller's default macOS worktrees under `Application Support`)
to exercise checkout quoting too.

GitHub Actions no longer runs the test suite automatically on pull requests
or pushes to main. For an optional hosted run, select **Actions → CI → Run
workflow** and choose the branch.

### Electron Development

```bash
npm run dev:electron
```

This starts the existing Express and Vite dev servers, waits for the Vite URL, and opens the Electron shell at the same React UI. The development path skips the welcome screen described below.

### Package Electron

```bash
npm run package:electron
```

This creates a local current-OS Electron package under `release/`. The packaged app starts the local Express backend and loads the built client through it.

#### First-run welcome screen

The **packaged** build shows a one-time "Welcome to Controller" screen on first launch. Pick the port the local backend will run on (default `4500`; ports below `1024` are rejected), then click **Continue**. The chosen port is remembered in `localStorage`, so subsequent launches skip the welcome screen and go straight to the app on the saved port. If that port is taken on a later launch, the welcome screen reappears with a one-click suggestion for the next free port.

The same window shows a "Listening on port N" footer in the main app shell, with a popover that surfaces the local URL (with a Copy button) and a reminder to reach the app from your phone over a private network like Tailscale.

### Network Access

Controller can manage local paths, spawn agent CLIs, run terminal sessions, and store API keys. Treat the backend as privileged. Configure remote access through Tailscale and limit which tailnet devices can reach it. Direct LAN API and WebSocket requests are blocked, and the server must not be exposed to the public internet.

## Releases

Tagged releases are published on the
[GitHub Releases page](https://github.com/germanescobar/controller/releases).
Each release attaches the distributables for that tag.

### Installing a prebuilt release

#### macOS (`Controller-0.1.0-arm64-mac.zip` / `.dmg`)

1. Download `Controller-0.1.0-arm64-mac.zip` (or the `.dmg`) from the
   latest release. These are **arm64 / Apple Silicon** builds; for
   Intel Macs build from source (`npm run package:electron:dist` on
   an Intel Mac) or wait for v0.1.1, which will add an x64 build.
2. Unzip and drag **Controller.app** into `/Applications` (or
   double-click the DMG and drag it the same way).
3. **First-launch caveat (read this):** this release is **ad-hoc
   signed, not Developer-ID-signed, and not notarized**. On first
   launch, macOS may show **"Controller" Not Opened** with a message
   that Apple could not verify Controller is free of malware.
   To allow the app:
   1. Click **Done** on the warning dialog.
   2. Open **System Settings**.
   3. Go to **Privacy & Security**.
   4. Scroll down to the **Security** section.
   5. Click **Open Anyway** next to the message about Controller being
      blocked.
   6. Confirm with Touch ID, password, or administrator approval if
      macOS asks.
   7. Click **Open Anyway** in the final confirmation dialog.

   After this first approval, Controller opens normally from Finder,
   Spotlight, or Launchpad.
4. The first launch shows the **Welcome to Controller** screen — pick
   the local backend port (default `4500`) and click **Continue**.

Developer ID signing and notarization are tracked as follow-up work.
Once we ship a Developer-ID-signed build, the Gatekeeper warning goes
away and the bundle becomes double-clickable without the first-launch
approval step.

#### Linux (`Controller-0.1.0-arm64.AppImage`)

The Linux build ships as an AppImage (aarch64). No install required.

```sh
chmod +x Controller-0.1.0-arm64.AppImage
./Controller-0.1.0-arm64.AppImage
```

An x86_64 AppImage is targeted for v0.1.1.

If your desktop doesn't integrate AppImages automatically, install
[AppImageLauncher](https://github.com/TheAssassin/AppImageLauncher) or
run it from the command line as above. The backend listens on the
port you pick on the welcome screen; the same welcome screen appears
on first launch.

### Building a release locally

```sh
# Unpacked current-OS build (fast, for smoke testing)
npm run package:electron

# Distributable artifacts (DMG + ZIP on macOS, AppImage on Linux)
npm run package:electron:dist
```

`package:electron:dist` outputs into `release/`. By default it
produces **arm64** artifacts (because it's running on an Apple Silicon
Mac). On macOS you get `release/Controller-<version>-arm64-mac.zip`
and `release/Controller-<version>-arm64.dmg`. On Linux you get
`release/Controller-<version>-arm64.AppImage`. To force x64 builds,
append `--x64` to the electron-builder invocation, or run on an Intel
Mac / x86_64 Linux host.

Cross-building Linux AppImages from macOS is supported by
`electron-builder` but `node-pty`'s native bindings are the riskiest
piece — the most reliable path is to build Linux artifacts on a Linux
runner (or in CI). The macOS artifacts are best built on macOS.

## Usage

1. Open the app in your browser.
2. Create a project by pointing it at a local directory.
3. Open the project's **Coordinator** (the first entry under the project in the sidebar), pick a provider and model, and describe what you want. The coordinator delegates changes as tasks.
4. Watch the agent work in real time — you'll see its reasoning, tool calls, and text responses streamed into the chat.
5. Work through the sidebar's task queue with **Next** and **Done**, or open the **Task Board** to see every task across projects.

### Session Usage

Open **Settings → Session Usage** (the **Usage** tab on mobile). The default range covers today and the previous six local calendar days. Both dates are inclusive, with the next local midnight excluded. Expand a project, then a task, to see its sessions. Select a session title to open its history. The Task filter includes completed tasks and **Unassigned** for sessions without a task. Membership follows the newest task listing the session ID, so tasks can share a worktree. Use **Refresh** for new activity.

- A saved session counts once if it has a Controller event or a provider token measurement in range, even if it started earlier. Provider-only activity contributes tokens and cost with zero Controller prompts, tool calls and failures. Copied branch history is excluded by source session ID. If multiple worktrees store the same session, the report merges their activity by event ID and uses the preferred copy for metadata and navigation.
- Prompts are persisted `user_message` turns after transcript echo deduplication, including confirmed steering and automated sends. Answers to input requests and approvals are separate events. Tool calls count `tool_call` entries.
- Recorded failures count `run.failed` and `error` events, including queue failures. Matching submission or verification IDs and adjacent equivalent error pairs count once, on the day of the earliest record across all copies. Cancellations and failed tool results do not count. Older history may omit errors.
- Agent and model filters use the saved session values, including **Unknown** for missing values. A model change can reclassify earlier activity.

**Worktree deletion.** Before Controller removes a checkout or permanently deletes its session store, it saves available timestamped usage under `<controllerHome>/usage/<projectId>/`. This includes session and deduplication IDs, agent and model metadata, activity types and token counters. Session titles, transcripts, tool payloads and error text are excluded. A purged session appears as **Deleted session** without a link. These records are retained locally until removed. Reports are read-only and cannot reconstruct usage lost before capture, including logs deleted outside Controller.

**Tokens and estimated cost.** The Projects and Models views show uncached input, cache reads, cache writes, output and their sum. Hover over a compact count for the exact number. Activity shows prompts, calls and recorded failures. A mixed-model session appears once in Projects and once per measured model in Models, with only that model’s tokens. Filters use saved session metadata.

The server matches saved session headers to local provider logs independently of Controller event history. It uses the provider thread ID when available. Codex logs come from `$CODEX_HOME/sessions` (default `~/.codex/sessions`), Claude logs from `$CLAUDE_CONFIG_DIR/projects` (default `~/.claude/projects`), and Anita logs from the worktree’s `.anita/events`. Only timestamped usage in the selected range is counted. Removed worktrees, expired logs and missing counters can reduce coverage. A measured session has at least one usable measurement, which does not guarantee every request survived.

The estimate applies the standard USD rates in [token-pricing.ts](server/lib/token-pricing.ts) to each request, using the logged model or the saved model if absent. The December 14, 2026 snapshot uses [OpenAI](https://developers.openai.com/api/docs/pricing), [Anthropic](https://platform.claude.com/docs/en/about-claude/pricing), [Ollama](https://registry.ollama.com/pricing) and [OpenRouter](https://openrouter.ai/models) prices for all dates. It assumes default cache retention unless Claude reports one-hour writes, and applies long-context GPT pricing above 272,000 input tokens per request. Subscription charges, service tiers, discounts, tools and separate subagent logs are excluded. Missing usage or prices display as —. Partial totals include only available measurements and priced models. Report queries never contact a provider.

### Scheduling sessions

The `controller` CLI can schedule a session to run later, optionally on a
repeat. Schedules are stored per-project under the Controller home and fire on
the next scheduler tick (every 30s by default, overridable with
`SCHEDULER_TICK_INTERVAL_MS`) after their target time, surviving restarts.

```bash
# One-shot: run tomorrow at 08:00 (server timezone)
controller schedules add my-project --worktree main \
  --at 2026-06-27T08:00:00 --prompt "Run the morning health check"

# Recurring: every weekday at 09:00 New York time
controller schedules add my-project --worktree main \
  --every weekday --at-hour 9 --timezone "America/New_York" \
  --prompt "Triage overnight issues"

controller schedules list my-project
controller schedules show my-project <scheduleId>
controller schedules runs my-project <scheduleId>     # materialized sessions
controller schedules disable my-project <scheduleId>
controller schedules enable  my-project <scheduleId>
controller schedules remove  my-project <scheduleId>
```

Each schedule starts a *new* session on the given worktree when it fires; the
session shows up in the sidebar like any other. The same operations are
available over HTTP under `/api/projects/:id/schedules` for the UI.

Controller no longer offers an explicit Plan mode for Codex or Claude. Use normal
conversation to ask either agent for a plan. New API requests with `mode: "plan"`
and CLI commands with `--mode plan` for these agents fail with an error; omit
`--mode` or use `--mode default`. This applies to session starts, queued turns,
Wake, and newly created schedules. Existing saved sessions, composer drafts,
schedules, and queued turns with the legacy `plan` value run in normal mode
without manual repair. Historical transcripts and provider planning events,
structured questions, and approval handling remain available. Other providers
retain their existing behavior.

Codex async questions appear as selectable options with space for a custom
answer. Choose an option and click **Continue** to send it to the same thread.
Controller steers the active turn or queues the answer if the turn has ended.
