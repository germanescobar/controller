/*
 * Installs Controller-managed skills into the unified skill catalog.
 *
 * The skills are written into the Controller home's `skills/<name>/SKILL.md`
 * directory (e.g. `~/Library/Application Support/Controller/skills/<name>/SKILL.md`
 * on macOS, `$XDG_STATE_HOME/Controller/skills/<name>/SKILL.md` on Linux; the
 * same place user-authored unified skills live) on startup. They are
 * surfaced to agents through the orchestrator's `/<name>` picker rather than
 * each provider's per-agent skills home — the agents themselves don't need
 * to see these skills natively, because they're only meaningful when the
 * user is working through Controller. Surfacing them via the unified
 * catalog also gives us a single ownership story: directory name in
 * `MANAGED_SKILL_DIRS` ⇒ owned by Controller, gets re-synchronized on every
 * startup. User-authored skills in the same parent are left strictly alone.
 *
 * Historical note: these used to be mirrored into each provider's user
 * skills home (`~/.claude/skills/controller-browser/`, etc.). That made them
 * visible to the agents without going through Controller, which conflicted
 * with their "Controller-only" semantics and confused agents that
 * mistakenly treated the controller-managed entries as the full skill
 * universe. They are now unified-catalog entries tagged with
 * `scope: "controller"` so the `/<name>` picker can show them with a clear
 * "controller" badge, grouped after user-authored unified skills.
 */

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { controllerCliShellPath } from "./controller-cli.js";
import { unifiedSkillDir } from "./paths.js";

/**
 * The directory names the orchestrator owns in the unified catalog. This is
 * the single source of truth used by both the install loop and the unified
 * catalog reader's scope detection — keep these two consumers in sync.
 */
export const MANAGED_SKILL_DIRS: readonly string[] = Object.freeze([
  "controller-browser",
  "controller-terminal",
  "controller-integrations",
  "controller-scripts",
  "controller-schedules",
  "controller-search-skills",
  "controller-skill-creator",
  "controller-worktrees",
  "controller-sessions",
  "controller-memory",
]);

/** True when the given skill name (case-insensitive) is owned by the orchestrator. */
export function isManagedSkillName(name: string): boolean {
  return MANAGED_SKILL_DIRS.includes(name);
}

/**
 * Legacy alias. The previous design owned these skills by *directory name
 * inside a provider's user home* (e.g. `~/.claude/skills/controller-browser/`).
 * The new design owns them by *directory name inside the unified catalog*
 * under the Controller home (e.g.
 * `~/Library/Application Support/Controller/skills/controller-browser/`
 * on macOS). The two checks are equivalent today, but new code should
 * prefer {@link isManagedSkillName} for clarity.
 *
 * @deprecated Use {@link isManagedSkillName}.
 */
export function isManagedSkillDir(dirName: string): boolean {
  return isManagedSkillName(dirName);
}

/**
 * Build the documentary marker comment embedded in every shipped body.
 * Embedding the directory name keeps the comment useful for humans
 * (`grep`-ing for it surfaces the matching skill) without making the
 * comment an authoritative ownership signal — that's `MANAGED_SKILL_DIRS`.
 */
export function managedMarker(dirName: string): string {
  return `<!-- managed-by: controller (${dirName}) -->`;
}

function buildIntegrationsSkillBody(cliPath: string): string {
  return `---
name: controller-integrations
description: Discover and use the third-party services the user connected in Controller (APIs, MCP servers, native CLIs) through a uniform gateway. Use whenever a task needs an external service — search for a capability, then call it. Credentials are injected by Controller; you never see or handle secrets.
---

${managedMarker("controller-integrations")}

# Integrations

The user configures third-party connections in Controller's Settings →
Integrations. You reach them through the Controller CLI, invoked by its absolute
path (it is not on your PATH). Every command below is run as
\`${cliPath} integrations <command>\`.

This skill is managed by the Controller app (directory name
\`controller-integrations\`). It is surfaced in the \`/\` picker with the
\`controller\` tag alongside Controller's other built-in skills. Users invoke
it like any other skill: type \`/controller-integrations <query>\` or pick it
from the autocomplete.

Controller holds the credentials and injects them server-side when making the
call — there is no token for you to read, and you must never ask the user to
paste one into the chat. Authentication is set up in the UI.

## Discovery flow (work from broad to specific)

1. \`${cliPath} integrations list\` — the integrations enabled for this session,
   each tagged with how to use it: \`tools\` (schema-backed — OpenAPI/MCP;
   discover with \`tools\`/\`describe\`, then \`call\`), \`request\` (raw HTTP — use
   \`request\`), or \`cli\` (a native binary you invoke directly).
2. \`${cliPath} integrations search <query>\` — fuzzy-search tools across all
   connected integrations. Start here when you know the capability but not the
   service.
3. \`${cliPath} integrations tools <integration>\` — list one integration's
   tools.
4. \`${cliPath} integrations describe <integration> <tool>\` — one tool's
   parameters/schema.

Nothing loads until you ask, so prefer \`search\`/\`describe\` over dumping
everything.

## Using an integration

- \`${cliPath} integrations call <integration> <tool> --json '{"arg":"value"}'\`
  — for **schema-backed** backends (MCP tools, OpenAPI operations). Controller
  validates the arguments and makes the call.
- \`${cliPath} integrations request <integration> <METHOD> <path> [--query k=v]... [--header k=v]... [--data '<body>']\`
  — the **raw escape hatch** for generic REST/HTTP connections that have no
  schema. Controller only injects auth; you choose the method, path, and body.
- \`${cliPath} integrations status <integration>\` — whoami / health check.

Rule of thumb by \`kind\` (from \`list\`): a **\`tools\`** integration (OpenAPI or
MCP) is schema-backed — run \`tools\`/\`describe\` and \`call\`; don't hand-build
URLs. A **\`request\`** integration (GraphQL or raw HTTP) has no tool list — use
\`request\`. Always try discovery before falling back to \`request\`.

## GraphQL integrations

A \`graphql\` integration has no fixed tool list, so \`tools\`/\`call\` don't apply.
Send operations with \`request\`, POSTing to the endpoint (use an empty path):

\`\`\`
${cliPath} integrations request <integration> POST "" --data '{"query":"{ viewer { login } }"}'
\`\`\`

To learn the schema, POST a GraphQL introspection query the same way, then build
your real query from the result.

## CLI-native integrations

An integration tagged \`cli\` (e.g. \`gh\`, \`aws\`, \`gcloud\`) is **not** proxied.
Run \`status\` to confirm it is installed and authenticated, then invoke the real
binary directly in your shell — the gateway just points you at it.

## When authentication is missing or expired

\`call\`, \`request\`, and \`status\` may report **"Re-authentication needed"**.
That means the connection isn't authorized (or its token expired). You cannot
fix this yourself — tell the user to open Controller → Integrations and connect
the integration, then retry.
`;
}

function buildBrowserSkillBody(cliPath: string): string {
  return `---
name: controller-browser
description: Drive the visible in-app preview browser to open pages, read the rendered DOM, and click or type — use it to verify UI/web work instead of guessing.
---

${managedMarker("controller-browser")}

# Browser

You can control the visible preview pane in the orchestrator with the preview
browser CLI. Use it to verify front-end and web work: open a localhost dev
server or a project HTML file, read what actually rendered, and interact with
the page. The user sees everything you do in the Preview tab.

This skill is managed by the Controller app (directory name
\`controller-browser\`). It is surfaced in the \`/\` picker with the
\`controller\` tag alongside Controller's other built-in skills. Users invoke
it like any other skill: type \`/controller-browser <task>\` or pick it from
the autocomplete.

Invoke the CLI by its absolute path — it is not on your PATH. Every command
below is run as \`${cliPath} browser <command>\`:

## Commands

- \`${cliPath} browser open <url>\` — open a URL in the preview pane. Accepts
  \`localhost:PORT\`, a full \`http(s)://\` URL, or a project-relative file path
  (e.g. \`./dist/index.html\`).
- \`${cliPath} browser snapshot [--a11y] [selector]\` — print a snapshot of the
  current page. The default mode returns visible text plus an interactive-
  elements listing (each marked with a \`[ref=eN]\` id); pass \`--a11y\` to get
  a structured accessibility tree (role + accessible name + \`[ref=eN]\`)
  instead. Pass a CSS selector to scope the snapshot to a subtree.
- \`${cliPath} browser click <selector>\` — click an element.
- \`${cliPath} browser type <selector> <text> [--submit]\` — type text into a
  field. Add \`--submit\` to submit its form.
- \`${cliPath} browser set-files <selector> <path> [--path <path> ...]
  [--allow-outside]\` — drive a \`<input type="file">\` (single or
  \`multiple\`) or a drag-and-drop dropzone on the active page
  (issue #356). By default the path must live inside the active
  worktree; pass \`--allow-outside\` to attach a file outside it,
  which the Electron main process gates behind a confirmation
  prompt the user must approve before the file is read. The host
  also enforces a 100 MiB cap per file (the page's own
  \`max-file-size\` is enforced after that). The CLI prints a
  per-file outcome (accepted / rejected with reason) so the agent
  can detect a size or \`accept\` mismatch without re-snapping the
  page.
- \`${cliPath} browser viewport <desktop|mobile|default>\` — set this
  worktree pane to 1280×800 or 390×844, or restore its normal size.
- \`${cliPath} browser screenshot [--full-page]\` — save an explicit PNG
  capture. Embed the printed Markdown image to display it inline in chat; never use
  the local path or file:// as an image source. Image URLs expire after 24 hours,
  server restart, or eviction (up to 32 captures / 48 MiB retained). Prints the private path, dimensions, URL,
  command ID, and session ID when available. Full-page capture has an
  8192-pixel / 16-megapixel limit.
- \`${cliPath} browser diagnostics [--limit N]\` — print up to 50 recent
  console errors and failed requests for this pane. Entries clear on
  navigation; URL credentials and query values are removed, and no
  headers or bodies are collected.

## Selectors for click / type

\`click\` and \`type\` accept a plain CSS selector, or a locator-style prefix
when the page's markup is outside your control. Engine prefixes:

- \`text=...\` — match by visible text (e.g. \`text=Cancel\`). Case-insensitive
  substring; prefers the most specific match.
- \`role=<role>[name="..."]\` — match by ARIA role, optionally filtered by
  accessible name (e.g. \`role=button[name="Submit"]\`). Implicit roles are
  honored (\`button\`, \`a[href]\`, \`input\`, etc.).
- \`label=...\` — match by associated \`<label>\` text or \`aria-label\`.
- \`placeholder=...\` — match a form field by its placeholder.
- \`ref=<id>\` — match the element the most recent \`snapshot\` recorded under
  that id (look for \`[ref=eN]\` markers in the snapshot output). The renderer
  holds a per-pane refs cache that \`open\` clears, so \`ref=\` is a shortcut
  for "the element I just read about" without re-deriving a selector.

CSS is still the default — a selector with no prefix is a plain
\`document.querySelector\`. Pick the prefix that matches the page's structure
and the durability you need; a \`text=\` or \`role=\` selector survives markup
changes that would break a positional CSS selector.

## How to use it

1. \`open\` the page you want to inspect.
2. \`snapshot\` to read the rendered result. On a third-party site you do not
   control, prefer \`snapshot --a11y\` so the output lists roles and accessible
   names you can target. The default mode is cheaper for pages you own and
   want to skim quickly.
3. Use the \`[ref=eN]\` markers from the snapshot to drive \`click\` / \`type\`
   without re-deriving a selector (e.g. \`click ref=e3\`). This is the most
   stable loop on a page whose DOM you do not control.
4. \`click\` / \`type\` to interact, then \`snapshot\` again to confirm the
   effect.

## Notes

- Run the commands from your normal shell; the pane is selected automatically
  from your working directory.
- Allowed targets: localhost and project-local files by default, plus web URLs.
- If a command reports that no preview pane is connected, ask the user to open
  the project in the Controller desktop app, then retry. The app can create an
  unvisited worktree pane on demand, and the bridge waits a few seconds for it
  to register before erroring.
- \`ref=\` lookups return \`Stale ref\` if the page changed between the snapshot
  and the action. Re-run \`snapshot\` to refresh the refs.
`;
}

function buildTerminalSkillBody(cliPath: string): string {
  return `---
name: controller-terminal
description: Drive the persistent terminals the user has open in the Terminals tab — list them, run a command in a specific tab, snapshot recent output, and tail new output. Use it to inspect a running dev server, tail logs, or restart a process without opening a fresh shell.
---

${managedMarker("controller-terminal")}

# Terminal

You can drive the same persistent terminals the user sees in the **Terminals**
tab with the terminal CLI. Use it to inspect a running server, tail logs, or
restart a process from inside your worktree. The user sees exactly what you do
in real time — your commands and their output land in the same tab.

This skill is managed by the Controller app (directory name
\`controller-terminal\`). It is surfaced in the \`/\` picker with the
\`controller\` tag alongside Controller's other built-in skills. Users invoke
it like any other skill: type \`/controller-terminal <task>\` or pick it from
the autocomplete.

Invoke the CLI by its absolute path — it is not on your PATH. Every command
below is run as \`${cliPath} terminal <command>\`:

## Commands

- \`${cliPath} terminal list\` — list the terminals open in the current
  worktree. Each row is a terminal id (plus \`[attached]\` when the user is
  watching it). **Terminal ids come from here — don't guess them.**
- \`${cliPath} terminal create [terminalId]\` — create or reuse a visible tab
  in this worktree (default id: agent).
- \`${cliPath} terminal run <terminalId> <command…>\` — send a command to a
  terminal tab. It runs in the tab the user already has open; you read the
  result with \`snapshot\` / \`tail\`.
- \`${cliPath} terminal snapshot <terminalId> [--lines N]\` — print the last
  \`N\` lines of the terminal's buffered output (default 200, capped at the
  buffer size).
- \`${cliPath} terminal tail <terminalId> [--follow]\` — print new output.
  \`--follow\` keeps streaming until you interrupt it; without it the stream
  ends after output goes quiet.

## How to use it

1. \`list\` to find the terminal id you want. Reuse a suitable existing terminal.
   If none is suitable, run \`terminal create [terminalId]\` (default id: agent).
   Creation is explicit and idempotent; the tab is visible in this worktree.
2. \`snapshot\` to read where the terminal is right now.
3. \`run\` to send a command, then \`snapshot\` again or \`tail\` to watch the
   result.

## Worked example: watch the build, restart on failure

\`\`\`
${cliPath} terminal snapshot build              # read the current build output
${cliPath} terminal run build "npm run dev"     # (re)start the dev server
${cliPath} terminal tail build --follow         # stream new output until it settles
\`\`\`

There is no dedicated "restart" verb — \`run\` covers it. Send whatever shell
command you would type yourself.

## Notes

- Terminals are scoped to **this** worktree. Creation preserves its path and
  script environment, including PORT_OFFSET. List and snapshot never create terminals.
- Output is whatever the terminal's rolling buffer holds; very old output may
  have scrolled out of the buffer.
`;
}

const CONTROLLER_SCRIPTS_SKILL_BODY = `---
name: controller-scripts
description: Create and update the Controller coding orchestrator's per-project .controller/setup.sh and .controller/run.sh scripts. Use whenever a project needs to configure how worktrees install dependencies, set up ports or environment variables, and start local development services. Also use when the user asks for setup/run scripts, dev server configuration per worktree, PORT_OFFSET handling, or migrating conductor.json/.superset script configs into native Controller scripts.
---

${managedMarker("controller-scripts")}

# Controller Scripts

Controller resolves native scripts from the project's root
\`.controller/\` directory:

- \`setup.sh\` — runs once when a new worktree is created. Install dependencies,
  generate config files, run migrations, or copy secrets here.
- \`run.sh\` — runs when the user clicks **Run**. Start dev servers,
  background workers, or any process needed for the project.

Controller copies that script directory into each worktree on creation, so edits
must be made at the project/source path (\`$SOURCE_PATH/.controller/\`),
not inside an individual worktree.

Controller also supports \`archive.sh\` (run before a worktree is deleted) and
fallback configs such as \`conductor.json\` or \`.superset/config.json\`, but
prefer native \`.controller\` scripts.

## When this skill applies

- A project needs a \`setup.sh\` or \`run.sh\`.
- Existing scripts are broken, missing, or use wrong ports/env vars.
- The user asks to migrate from \`conductor.json\` or \`.superset\` configs.
- The user asks how to configure dev servers per worktree (port offsets,
  env files, etc.).

## Environment available to scripts

Controller exports these variables before running the scripts:

| Variable | Meaning |
| --- | --- |
| \`WORKTREE_PATH\` | Absolute path to the worktree where the script runs |
| \`SOURCE_PATH\` | Absolute path to the project's main/source directory |
| \`WORKTREE_NAME\` | Name of the worktree (e.g., \`main\`, \`issue-123\`) |
| \`BRANCH\` | Git branch checked out in the worktree |
| \`PROJECT_ID\` | Controller project UUID |
| \`PORT_OFFSET\` | Numeric offset for this worktree (0 for main, then 3, 6, ...) |

Use \`PORT_OFFSET\` to give each worktree isolated ports. Controller uses a
stride of 3 to avoid collisions when a project needs consecutive ports. Each
project script must define its own base ports; Controller does not provide or
guess project-specific port defaults.

## Writing setup.sh

- Start with \`#!/bin/bash\` and \`set -e\`.
- Keep the script idempotent where possible: it may be re-run manually.
- Install dependencies (\`npm install\`, \`pnpm install\`,
  \`pip install -r requirements.txt\`, etc.).
- Generate local config files (\`.env.local\`, \`config/local.json\`, etc.)
  if the app needs them.
- Copy secrets from \`SOURCE_PATH\` only when necessary; prefer references to
  Controller-managed env vars.
- Avoid starting long-running services; \`setup.sh\` must finish and exit.

## Writing run.sh

- Start with \`#!/bin/bash\` and \`set -e\`.
- Export any environment variables that child processes need (dev servers read
  env, not just shell variables).
- Compute final ports from project-owned base ports and \`PORT_OFFSET\`.
- Launch the command that starts the project (e.g., \`npm run dev\`,
  \`pnpm dev\`, \`python manage.py runserver\`).
- \`run.sh\` is expected to stay running while the user is working.

## Port pattern

Use this snippet when the project has separate client and API ports:

\`\`\`bash
#!/bin/bash
set -e

CLIENT_BASE_PORT=5173
API_BASE_PORT=3000
OFFSET="\${PORT_OFFSET:-0}"

if ! [[ "\$CLIENT_BASE_PORT" =~ ^[0-9]+$ ]]; then
  echo "CLIENT_BASE_PORT must be a number" >&2
  exit 1
fi
if ! [[ "\$API_BASE_PORT" =~ ^[0-9]+$ ]]; then
  echo "API_BASE_PORT must be a number" >&2
  exit 1
fi
if ! [[ "\$OFFSET" =~ ^[0-9]+$ ]]; then
  echo "PORT_OFFSET must be a number" >&2
  exit 1
fi

CLIENT_PORT=$((CLIENT_BASE_PORT + OFFSET))
API_PORT=$((API_BASE_PORT + OFFSET))
\`\`\`

In \`setup.sh\`, write these values to the local env file:

\`\`\`bash
cat > .env.local <<EOF
# Generated by .controller/setup.sh for this worktree.
PORT=\$API_PORT
API_PORT=\$API_PORT
VITE_API_PORT=\$API_PORT
VITE_DEV_SERVER_PORT=\$CLIENT_PORT
EOF
\`\`\`

In \`run.sh\`, export them before starting the app:

\`\`\`bash
export PORT="\$API_PORT"
export API_PORT="\$API_PORT"
export VITE_API_PORT="\$API_PORT"
export VITE_DEV_SERVER_PORT="\$CLIENT_PORT"

npm run dev
\`\`\`

## File paths and permissions

- Scripts live at \`$SOURCE_PATH/.controller/setup.sh\` and
  \`$SOURCE_PATH/.controller/run.sh\`. Controller copies them into each
  worktree on creation.
- Make scripts executable:
  \`chmod +x $SOURCE_PATH/.controller/setup.sh $SOURCE_PATH/.controller/run.sh\`.
- \`setup.sh\` and \`run.sh\` run from the worktree root (\`\$WORKTREE_PATH\`).

## Simple project template

For a Node/Vite + API project, in \`$SOURCE_PATH/.controller/\`:

\`setup.sh\`:

\`\`\`bash
#!/bin/bash
set -e

npm install
\`\`\`

\`run.sh\`:

\`\`\`bash
#!/bin/bash
set -e

npm run dev
\`\`\`

## How to update existing scripts

1. Read the current scripts at \`$SOURCE_PATH/.controller/\` and the
   project's \`package.json\` / startup commands.
2. Identify what env vars and ports the project actually needs.
3. Edit or recreate \`setup.sh\` and \`run.sh\` in the source project path.
4. Validate bash syntax:
   \`bash -n $SOURCE_PATH/.controller/setup.sh\` and
   \`bash -n $SOURCE_PATH/.controller/run.sh\`.
5. Run \`setup.sh\` manually in the worktree to confirm it finishes
   successfully.
6. Run \`run.sh\` via Controller's Run button or terminal to confirm services
   start.

## Fallback formats

If \`.controller/setup.sh\` or \`run.sh\` are missing, Controller reads,
in order:

1. \`conductor.json\` (\`scripts.setup\`, \`scripts.run\`, \`runScriptMode\`)
2. \`.superset/config.json\` (\`setup\`, \`run\`, \`teardown\`)

When migrating, translate those JSON commands into native shell scripts at
\`$SOURCE_PATH/.controller/\` and delete the fallback config files.
`;

function buildWorktreesSkillBody(cliPath: string): string {
  return `---
name: controller-worktrees
description: Use when the user asks to create a worktree, work on an issue in a fresh worktree, or kick off a turn on an existing worktree.
---

${managedMarker("controller-worktrees")}

# Worktrees

Invoke the Controller CLI by its absolute path — it is not on your PATH.
Every command below is run as either \`${cliPath} worktrees <command>\` or
\`${cliPath} sessions <command>\`.

To delegate a change, prefer \`${cliPath} tasks create --project <project>
--title <title> --description <text|@file>\`: it creates the worktree, the
task, and its primary session in one step, and the work shows up on the task
board. Use the two-step flow below (\`worktrees create\` followed by
\`sessions start\`) only when the user explicitly wants a bare worktree and
conversation; a session started in a feature worktree still joins that
worktree's task. If the prompt for the new session is ambiguous, confirm with
the user first.

If the user only asks to create a worktree without a clear intent, create
the worktree first and follow up with the user if they want to create a new
conversation on it.

## Commands

- \`${cliPath} worktrees list [<project>]\` — list the worktrees on a project. \`<project>\` is optional: if omitted, the CLI resolves the project from the current working directory.
- \`${cliPath} worktrees create [<project>] --name <name> [--branch <branch>] [--base <baseBranch>]\` — create a new worktree. Streams the setup-script output as it runs; the new worktree's id is printed on success. \`<project>\` is optional and falls back to the project that owns cwd.
- \`${cliPath} worktrees delete <project> <worktreeId>\` — delete a worktree. The worktree must not have an active session.
- \`${cliPath} sessions start [<project>] <message> --worktree <worktreeId> [--provider codex|claude|anita] [--model <model>] [--mode default|plan] [--skill <name>] [--parent <id|self>] [--title <title>] [--inactivity-timeout <duration>]\` — kick off a new agent turn on a worktree and print the session URL. \`<message>\` is positional and \`<project>\` defaults to the project that owns cwd. For child sessions, supply a concise \`--title\` and keep the full task in \`<message>\`. Without a title, the session uses an automatic title from the message. A duration such as \`20m\` persists on the session and applies to later turns.

## Picking a project

\`<project>\` accepts the project's UUID or its human name. In addition:

- **You can omit \`<project>\` entirely** when running from inside a
  project (the project root, a worktree, or any subdirectory). The CLI
  resolves the project from \`cwd\` against the orchestrator's project
  list and picks the project whose \`path\` is an ancestor of \`pwd\`.
  Prefer this form when you're already inside a worktree.
- **If you pass \`<project>\` and it doesn't match by id or name**, the
  CLI also tries the cwd-based resolution and uses that match. The
  orchestrator already knows what project your session is in — there's
  no need to memorize a name.
- To find the human name for the current project, read the
  orchestrator's project list. The file lives next to the CLI at
  \`<controller-install>/projects.json\`, so the path is derived from
  the CLI itself and follows the install if it ever moves:

  \`\`\`sh
  PROJECTS_JSON="\$(dirname "\$(dirname ${cliPath})")/projects.json"
  jq -r --arg pwd "\$(pwd)" '.[] | select(.path == \$pwd) | .name' "\$PROJECTS_JSON"
  \`\`\`

  Match the entry whose \`path\` field equals the repo root (\`pwd\`), then pass
  that name directly to the CLI — no UUID lookup needed.

## Workflow

End-to-end example for "work on issue 42 in a fresh worktree":

\`\`\`sh
# 1. Create the worktree (project name taken from the Picking-a-project step above)
${cliPath} worktrees create "Coding Orchestrator" --name issue-42
# → Created worktree issue-42 (id=f1247ed6-3a1b-4c9d-b8e2-9f0a1c2d3e4f)

# 2. Start a session on the new worktree
${cliPath} sessions start "Coding Orchestrator" \\
  "Work on GitHub issue #42 in the germanescobar/controller repo" \\
  --worktree f1247ed6-3a1b-4c9d-b8e2-9f0a1c2d3e4f \\
  --provider claude \\
  --skill github-issues
# → Started session abc123 — controller://project/<projectId>/worktree/f1247ed6-3a1b-4c9d-b8e2-9f0a1c2d3e4f/session/abc123
\`\`\`

Key ordering rules shown above:
- \`<project>\` is **positional** and comes immediately after the subcommand.
- The prompt is the second positional \`<message>\` (issue #355); it can
  sit before or after the flag pairs, but every other bare token is
  rejected.
- Flags (\`--provider\`, \`--skill\`, etc.) can come in any order. The
  \`--flag=value\` shorthand is rejected on the sessions surfaces — use
  a space separator (\`--worktree wt-1\`) for consistency.

The second command prints \`Started session <id>\` and a \`controller://...\`
URL — open that URL in the Controller app to see the live transcript.

## Flags to remember

- \`<message>\` is the agent prompt (issue #355). It's a positional
  argument, so prompts that contain flag-like tokens (\`"explain the
  --json flag"\`) work without escaping the leading \`--\`. If the
  prompt itself starts with \`--\` (e.g. \`"--help me diagnose this"\`),
  pass it after \`--\` so the parser treats the leading dash as literal
  text: \`controller sessions start ... -- "--help me"\`. The \`--\`
  end-of-flags marker matches \`git\`, \`kubectl\`, and \`gh\`.
- \`--provider\` accepts \`codex\`, \`claude\`, or \`anita\`. The session URL
  works regardless of provider; the transcript is rendered by the existing
  in-app event stream, so no client-side streaming changes are involved.
- \`--base <baseBranch>\` lets you branch off a non-default base (e.g.
  \`--base main\` or \`--base origin/main\`). The CLI resolves it against
  the project's remote when possible.

## Notes

- \`worktrees create\` runs the project's \`.controller/setup.sh\`
  inside the new worktree before printing the id. The setup script must
  finish before the worktree is usable; the CLI streams its output so a
  failure surfaces immediately.
- \`sessions start\` returns as soon as the agent reports its first
  \`run.started\` event. The session continues running independently; you do
  not need to keep the CLI open.
- The unified CLI is invoked by its absolute path. The bare \`controller\`
  command may not resolve on PATH inside your shell — copy the full path
  verbatim from this skill body.
- \`<worktreeId>\` is the UUID printed by \`worktrees create\` (e.g.
  \`f1247ed6-...\`), **not** the worktree directory path or branch name.

### Recovering from a failed \`sessions start\`

If \`sessions start\` returns \`Agent exited before reporting a sessionId\`, the
agent process died before the orchestrator could capture its session id. This
is provider-dependent and not a worktree problem. Recovery steps:

1. Retry the exact same \`sessions start\` command with \`--provider claude\` (or
   \`--provider anita\`) added explicitly. The default provider may be
   unavailable or broken in the current environment.
2. If the retry also fails, check whether the provider's CLI is installed and
   authenticated (e.g. \`claude --version\`).
3. The worktree itself is intact — you don't need to recreate it. Use the
   same \`<worktreeId>\` from the original \`worktrees create\` output.
`;
}

function buildSessionsSkillBody(cliPath: string): string {
  return `---
name: controller-sessions
description: Use when the agent needs to find an existing session, list sessions on another project, enumerate children of a coordinator session, send a follow-up, or inspect session state from disk.
---

${managedMarker("controller-sessions")}

# Sessions

Invoke the Controller CLI by its absolute path — it is not on your PATH.
Every command below is run as \`${cliPath} sessions <command>\` (plus one
\`${cliPath} worktrees list\` call used for discovery).

This skill covers **finding and driving sessions that already exist**.
Creating a worktree and kicking off the *first* session on it is the
\`/controller-worktrees\` skill's job — come back here once the session
exists and you need to locate it, message it, or watch it.

## Commands

- \`${cliPath} sessions list [<project>] [--worktree <worktreeId>] [--parent <sessionId|self>] [--provider <id>] [--json] [--limit <n>]\` — enumerate sessions in a project. Filters compose. \`--json\` emits NDJSON (one object per line); \`--limit\` defaults to 100. Prints \`No sessions match.\` when the filters exclude everything.
- \`${cliPath} sessions children <parentId|self>\` — list the children of a session across every project × worktree.
- \`${cliPath} sessions send <targetSessionId> <message> --from <parentId|self>\` — enqueue a durable user turn on an existing session without spawning a new one.
- \`${cliPath} sessions start <message> --worktree <worktreeId> [--parent <id|self>] [--title <title>] [--provider <id>] [--inactivity-timeout <duration>]\` — start a session with an optional idle window such as \`20m\`. Supply a concise \`--title\` when spawning a child and keep the full task in \`<message>\`. With a parent and no explicit provider, the child inherits the parent's provider. The timeout persists on the session and applies to resumed turns.
- \`${cliPath} sessions wake <sessionId|self> <message> [--delay <duration>] [--run-at <iso>]\` — enqueue a follow-up on a session, optionally held until a wall-clock deadline. Durations are \`30s\`, \`5m\`, \`1h\`, \`2d\`.
- \`${cliPath} sessions goal set <sessionId|self> --condition <text> [--max-turns <n>] [--expires-at <iso>]\` — attach a completion condition the server re-evaluates after every turn.
- \`${cliPath} sessions goal show <sessionId|self>\` — read the current goal and the evaluator's turn count.
- \`${cliPath} sessions goal clear <sessionId|self>\` — drop the goal and stop the loop.
- \`${cliPath} sessions monitor start <sessionId|self> --description <text> --command <shell> [--on-line <regex>] [--timeout-ms <ms>] [--persistent]\` — spawn a long-running child process whose stdout lands in the session event log.
- \`${cliPath} sessions monitor list <sessionId|self>\` — the monitors currently attached to a session.
- \`${cliPath} sessions monitor stop <monitorId>\` — stop one monitor.

### Where \`self\` works

\`self\` resolves to the calling session's id through the
\`\$CONTROLLER_SESSION_ID\` env var the orchestrator injects at spawn time
(issue #375). Every session-id-taking verb accepts it: \`wake <self>\`,
\`goal set <self>\` / \`show <self>\` / \`clear <self>\`, \`monitor start <self>\` /
\`list <self>\`, in addition to \`start --parent self\`, \`list --parent self\`,
\`children self\`, and \`send self\` / \`send … --from self\`. The
only verb that does **not** accept \`self\` is \`monitor stop <monitorId>\`,
which takes a monitor UUID rather than a session id.

On a brand-new session \`\$CONTROLLER_SESSION_ID\` isn't set yet — the id is
assigned on the agent's first \`run.started\` event. When \`self\` is used
before the env var is populated, the CLI fails with a clear error
naming the verb and pointing at \`controller sessions list\` rather than
passing the literal string \`self\` to the server.

\`\`\`sh
# Anywhere you would write a session id, you can write \`self\`:
${cliPath} sessions wake self "Re-check the build" --delay 30s
${cliPath} sessions goal set self --condition "all CI checks pass"
${cliPath} sessions monitor start self --description "CI" --command "gh pr checks --watch"
\`\`\`

## Picking a project

\`<project>\` accepts the project's UUID **or its human name**. It is
optional: when omitted, the CLI resolves the project that owns \`pwd\`.

**Bare \`${cliPath} sessions list\` is therefore scoped to the project that
owns \`pwd\`.** To see sessions in a *different* project, pass \`<project>\`
explicitly — omitting it will silently list the wrong project's sessions,
not all of them.

To find the human names of the onboarded projects, read the orchestrator's
project list. It lives next to the CLI, so the path is derived from the CLI
itself and follows the install if it ever moves:

\`\`\`sh
PROJECTS_JSON="\$(dirname "\$(dirname ${cliPath})")/projects.json"
jq -r '.[] | "\\(.name)\\t\\(.id)\\t\\(.path)"' "\$PROJECTS_JSON"
\`\`\`

## "Find the session on this UUID"

A bare UUID is ambiguous — it can be a project id, a worktree id, or a
session id, and guessing burns turns. Resolve it by going through the
worktree list rather than by trial and error:

\`\`\`sh
# 1. What worktrees does the project have? (<project> optional — cwd wins)
${cliPath} worktrees list "Coding Orchestrator"
# → issue-1503  id=9f0a1c2d-...  path=<home>/worktrees/<projectId>/issue-1503

# 2. Now list the sessions on the worktree you matched.
${cliPath} sessions list "Coding Orchestrator" --worktree 9f0a1c2d-...
\`\`\`

If the user hands you a UUID and says "find the session on this", run
\`worktrees list <project>\` **first** to discover worktree ids, then
\`sessions list <project> --worktree <worktreeId>\`. If the UUID matches no
worktree, try it as a session id (\`sessions children <uuid>\` or
\`sessions list --parent <uuid>\`) before asking the user.

When the user names a worktree by its *directory* name (\`issue-1503\`)
rather than its id, match that name in the \`worktrees list\` output — the
directory name is not the id and cannot be passed to \`--worktree\`.

## Discovering your own session id

\`--parent self\` needs \`\$CONTROLLER_SESSION_ID\`. When it isn't set, pick
your own row out of \`sessions list\`. Each line of \`--json\` output is a
separate JSON object (NDJSON), so the per-line \`select\` runs first —
\`.[]\` after \`select\` would iterate the object's scalar field values and
jq would reject it with \`Cannot index string with string "provider"\`:

\`\`\`sh
SELF=\$(${cliPath} sessions list --json | jq -r 'select(.provider == "claude") | .id' | head -1)
\`\`\`

Filter by the provider that is actually running you, and prefer the
most-recent row when several match.

## Reading session state from disk

Sometimes the fastest answer is the transcript itself — what a child
session actually did, or whether a monitor line ever landed. Session
storage lives under the Controller home, keyed **per worktree**:

    \${CONTROLLER_HOME}/projects/<basename>-<sha16>/events/<sessionId>.jsonl
    \${CONTROLLER_HOME}/projects/<basename>-<sha16>/sessions/<sessionId>.json

- \`<basename>\` is the **on-disk directory name** of the worktree (e.g.
  \`issue-1503\`), **not** the worktree id.
- \`<sha16>\` is the first 16 hex characters of the SHA-256 of the
  worktree's absolute path.
- \`events/\` holds the append-only JSONL transcript; \`sessions/\` holds the
  session metadata (title, provider, status, and \`parentId\` — the same
  field \`sessions list --parent\` filters on; it is absent on root
  sessions rather than empty).

Derive the directory rather than guessing it:

\`\`\`sh
HOME_DIR="\$(dirname "\$(dirname ${cliPath})")"
WT=/absolute/path/to/the/worktree
STORE="\$HOME_DIR/projects/\$(basename "\$WT")-\$(printf '%s' "\$WT" | shasum -a 256 | cut -c1-16)"
tail -n 20 "\$STORE/events/<sessionId>.jsonl" | jq -r '.type'
\`\`\`

Because the key is the worktree path, a project's main checkout and each of
its worktrees get **separate** store directories. A session you can't find
in one is probably in another — that's also why \`--parent\` has to walk
every worktree.

## Workflow: coordinate a child session

\`\`\`sh
# 1. Learn your own id (or use \`self\` when the env var is set).
SELF=\$(${cliPath} sessions list --json | jq -r 'select(.provider == "claude") | .id' | head -1)

# 2. See what children you already have.
${cliPath} sessions children "\$SELF"

# 3. Give an existing child new work — it keeps its transcript.
${cliPath} sessions send <childId> "Look at issue 190 first" --from "\$SELF"

# 4. React to external state without polling: matched stdout lines are
#    re-injected as a durable turn marked [/monitor: CI] <line>.
${cliPath} sessions monitor start "\$SELF" \\
  --description "CI" \\
  --command "gh pr checks --watch" \\
  --on-line '^\\[CI\\] (passed|failed)\$'

# 5. Stay on the task until a condition holds, then let the goal clear.
${cliPath} sessions goal set "\$SELF" \\
  --condition "all required CI checks on PR #42 are SUCCESS" --max-turns 5
\`\`\`

## Notes

- \`sessions send\` writes the canonical
  \`[/from: <parentTitle>] <controller-uri> <message>\` marker as the target's
  next user turn, so the child can link back to the parent conversation. It
  runs after the child's current turn, or immediately when the child is idle.
- \`sessions wake\` with no \`--delay\` replays as soon as the live turn
  finishes. Don't poll with short delays for work Controller already
  notifies you about — use a monitor or a goal instead.
- Before ending a turn with pending work, register a Controller follow-up and
  check that the CLI returned success. A provider-native wait or background
  task cannot resume this Controller session after the turn ends. A monitor
  needs \`--on-line\` matching stdout to queue a follow-up. Do not promise a
  later report without a registered Controller follow-up.
- A goal re-fires only while the queue is empty; \`--max-turns\` is the hard
  ceiling and \`goal clear\` is the manual stop.
- Monitors are capped at 8 per session and 1000 captured lines per monitor;
  \`--timeout-ms\` defaults to 5 minutes and maxes out at 1 hour.
- The \`--flag=value\` shorthand is rejected on the sessions surfaces — use a
  space separator (\`--worktree wt-1\`). Messages are positional; if a message
  starts with \`--\`, pass it after a bare \`--\`.

## Related skills

- \`/controller-worktrees\` — create a worktree and start the *first* session
  on it (\`worktrees create\` then \`sessions start --parent self\`).
- \`/controller-schedules\` — run a session later or on a cron schedule,
  instead of holding one open with a delayed wake.
- \`/controller-memory\` — persist what you learned across sessions; the
  preamble's \`<memory_index>\` block lists every note by slug.
`;
}

function buildSchedulesSkillBody(cliPath: string): string {
  return `---
name: controller-schedules
description: Schedule a session to run later from the CLI — either once at a specific time or on a recurring cron schedule. Use when the user asks to run a prompt later, on a repeating schedule, every weekday/morning, at a specific time, or "tomorrow at 8am".
---

${managedMarker("controller-schedules")}

# Schedules

A **schedule** starts a *new* session on a worktree later — either once at a
specific time or on a recurring cron schedule (one trigger, not both). Use it
when the user says things like "run the morning health check every weekday at
9am", "schedule this for tomorrow at 8am", or "kick this off in two hours". The
scheduler survives restarts and fires on the next tick (every 30s by default)
after the target time.

Schedules created on the user's behalf are user schedules — only create one
when the user explicitly asks to defer or repeat work.

Invoke the Controller CLI by its absolute path — it is not on your PATH. Every
command below is run as \`${cliPath} schedules <command>\`.

## Commands

- \`${cliPath} schedules list [<project>] [--enabled-only]\` — list a project's schedules (includes disabled by default). \`<project>\` is optional and falls back to the project that owns cwd.
- \`${cliPath} schedules show <project> <scheduleId>\` — print one schedule's full JSON (next run, last run, last error).
- \`${cliPath} schedules add [<project>] --worktree <worktreeId> --prompt <text> [--at <iso>] [--cron <expr>] [--every minute|hour|day|weekday] [--on-day <0-6>] [--at-hour <0-23>] [--at-minute <0-59>] [--timezone <tz>] [--provider codex|claude|anita] [--model <model>] [--mode default|plan]\` — register a schedule. \`<project>\` is optional and falls back to cwd.
- \`${cliPath} schedules enable <project> <scheduleId>\` — re-enable a paused schedule.
- \`${cliPath} schedules disable <project> <scheduleId>\` — pause a schedule without deleting it.
- \`${cliPath} schedules remove <project> <scheduleId>\` — delete a schedule.
- \`${cliPath} schedules runs <project> <scheduleId>\` — list the sessions a schedule has materialized so far.

## Choosing the trigger

\`schedules add\` needs exactly one trigger:

- **One-shot** — pass \`--at <iso>\` (e.g. \`--at 2026-06-27T08:00:00\`). It fires
  once on the next tick after that instant, then disables itself. An \`--at\` in
  the past fires immediately (eager catch-up).
- **Recurring** — pass either an explicit \`--cron "<expr>"\` (5-field cron) or a
  structured preset: \`--every minute|hour|day|weekday\`, optionally with
  \`--at-hour\` / \`--at-minute\` (default 09:00) and \`--timezone\` (default the
  server's). For a weekly schedule use \`--on-day <0-6>\` (0 = Sunday).

Cron is evaluated in \`--timezone\` (IANA, e.g. \`America/New_York\`), so a
\`--every weekday --at-hour 9\` schedule keeps firing at 09:00 wall-clock across
daylight-saving transitions.

## Picking the project and worktree

\`<project>\` accepts the project's UUID or its human name. \`--worktree\` is the
worktree's UUID. Both come from the worktrees surface — see the
\`controller-worktrees\` skill for resolving the current project name and
listing worktree ids. \`--prompt\` must be a single quoted argument.

## Workflow

End-to-end example for "every weekday at 9am New York time, triage overnight issues":

\`\`\`sh
${cliPath} schedules add "Coding Orchestrator" \\
  --worktree f1247ed6-3a1b-4c9d-b8e2-9f0a1c2d3e4f \\
  --every weekday --at-hour 9 --timezone "America/New_York" \\
  --provider claude \\
  --prompt "Triage overnight issues and summarize what needs attention"
# → Created schedule <id>
#   next run: 2026-06-29T13:00:00.000Z
\`\`\`

## Notes

- A schedule starts a brand-new session when it fires; it shows in the sidebar
  like any other session. \`schedules runs\` lists those sessions after the fact.
- Editing or disabling a schedule does not cancel a session that has already
  started.
- A run that fails (the agent can't start) records \`lastError\` on the schedule
  and leaves the schedule intact — recurring schedules keep their next run,
  one-shots stay disabled.
- The unified CLI is invoked by its absolute path. The bare \`controller\`
  command may not resolve on PATH — copy the full path verbatim from this
  skill body.
`;
}

function buildSearchSkillsBody(cliPath: string): string {
  return `---
name: controller-search-skills
description: Search and activate unified skills from the Controller catalog. Use when the user asks for a capability that might already be configured as a unified skill, or when you want to reuse an existing skill for the current turn.
---

${managedMarker("controller-search-skills")}

# Search Skills

Controller hosts an app-owned catalog of unified skills in Settings → Skills.
These skills are available to every agent and take precedence over per-agent
skills with the same name. You can search the catalog and activate a skill so
its body is applied to your current turn, exactly as if the user had invoked it
with the \`/\` picker. You can also import skills the user has installed under a
per-agent location (e.g. \`~/.codex/skills/...\` or \`<project>/.anita/skills/...\`)
into the unified catalog so they take precedence by name.

Invoke the CLI by its absolute path — it is not on your PATH. Every command
below is run as \`${cliPath} skills <command>\`:

## Commands

- \`${cliPath} skills list\` — list every unified skill (name + description).
- \`${cliPath} skills search <query>\` — search unified skills by name or keyword.
- \`${cliPath} skills describe <name>\` — print the skill directory and full
  SKILL.md body. Resolve relative paths in the body against that directory.
- \`${cliPath} skills activate <name>\` — activate a unified skill for the current
  turn. Controller will prepend the skill body to the user's message the same
  way the \`/\` picker does.
- \`${cliPath} skills import-discover\` — list per-agent skills that are eligible
  for import into the unified catalog (one entry per source \`SKILL.md\`, tagged
  with \`<provider>/<scope>\` and the project path for repo skills). App-owned
  skills (e.g. \`controller-browser\`) are hidden — they are already available
  to every agent via the disk provider and would only collide with themselves
  if imported.
- \`${cliPath} skills import --provider <id> --source <path> [--scope <scope>] [--overwrite]\`
  — copy a single per-agent skill into the unified catalog. Use
  \`${cliPath} skills import --all\` to import every entry from
  \`import-discover\` in one go. Imports of managed directories are refused
  with an error so a stale discovery result can't promote an app-owned skill
  into the catalog.

## How to use it

1. If you need a specific style or set of instructions, run \`search\` or
   \`list\` to see whether a matching unified skill already exists.
2. Use \`describe\` to read the full skill body before deciding to apply it.
3. Use \`activate\` to apply the skill to the current turn. The skill takes
   effect on the *next* user message you send.

## Promoting a per-agent skill to unified

When a per-agent skill is more important than the per-agent location it lives
in — for example, the user wants it to be available across every agent — run
\`import-discover\`, then import the entries you care about. Defaults: name
collisions with an existing unified skill are **skipped**; pass \`--overwrite\`
to replace. The server returns one status per skill (\`imported\` / \`skipped\` /
\`error\`) so you can show the user a clear summary.

## Notes

- Unified skills are managed by the user in Controller Settings → Skills.
- Activation is scoped to the current turn; it does not permanently change the
  session's behavior.
- Importing copies the complete per-agent skill directory into the unified catalog under
  the Controller home (e.g. \`~/Library/Application Support/Controller/skills/\`
  on macOS; the exact path is platform-dependent — see "State location" in
  the README). The original per-agent file is left in place; the unified
  copy takes precedence by name.
- If a command reports that no skill matches, you can still fall back to normal
  prompting.
`;
}

interface ManagedSkill {
  name: string;
  body: string;
}

function buildControllerMemorySkillBody(cliPath: string): string {
  return `---
name: controller-memory
description: Use the Controller-owned memory layer to persist facts that survive across sessions — preferences, conventions, deploy processes, library choices, "we agreed X". Use when the user gives you a durable preference, asks you to remember something for next time, or before answering questions about preferences/conventions/deploys.
---

${managedMarker("controller-memory")}

# Memory

Controller has an app-owned **memory** layer where the user (and you, on
request) persists facts that survive across sessions. The full
\`<memory_index>\` block lands in your preamble every turn — that list is
your "what's available" manifest. Note *bodies* are never auto-injected;
fetch them on demand with \`${cliPath} memory read\`.

This skill is managed by the Controller app (directory name
\`controller-memory\`). It is surfaced in the \`/\` picker with the
\`controller\` tag alongside Controller's other built-in skills. Users
invoke it like any other skill: type \`/controller-memory <text>\` or pick
it from the autocomplete.

Invoke the CLI by its absolute path — it is not on your PATH. Every
command below is run as \`${cliPath} memory <command>\`.

## When to reach for memory

- The user gives you a durable preference (\"we always use pnpm\",
  \"deploys go through the GitHub Action\", \"the staging env is at
  https://staging.example.com\"). Offer to write it
  (\`memory write <scope> <slug> --content <text>\`) instead of just
  acknowledging — otherwise it'll have to be re-told next session.
- The user asks you to remember something: \"/controller-memory we use
  Jest, not Vitest\". The skill invocation captures the *fact*; you
  decide the scope (\`global\` for cross-project, \`project\` for
  project-specific) and slug.
- Before answering questions about preferences, conventions, deploys,
  library choice, or anything phrased as \"as we discussed\" or \"we
  agreed\", scan the \`<memory_index>\` block in your preamble. If a
  slug looks relevant, \`memory read\` the body. If a note doesn't
  lexically match, run \`memory search <query>\` (broader substring
  search across bodies).
- The Settings → Memory panel is the user's editorial control. If the
  user edits a note there, it shows up in the index on the next turn.

## When NOT to reach for memory

- The task is unrelated to a preference, convention, or remembered
  fact. The index alone is enough to decide relevance — if nothing
  matches, don't read random notes.
- The fact is one-off / project-local / ephemeral (\"the bug is in
  line 42 of foo.ts\"). That's a normal code comment, not memory.
- The user is asking about something they just told you in *this*
  session. Memory is the cross-session layer; the live transcript is
  the in-session layer.

## Commands

- \`${cliPath} memory list [--scope global|<projectId>] [--include-pinned]\` —
  list notes for a scope. \`<projectId>\` is the project's UUID. The
  default scope is \`global\`.
- \`${cliPath} memory read <scope> <slug> [--project <projectId>]\` —
  fetch the body of one note. \`scope\` is \`global\` or \`project\`.
- \`${cliPath} memory search <query> [--scope global|<projectId>] [--limit N]\` —
  broader substring search across note bodies. The default scope is
  \`global\`; pass a project UUID to search that scope.
- \`${cliPath} memory write <scope> <slug> --content <text> [--project <projectId>]\` —
  create or overwrite a note. \`slug\` is filesystem-safe
  (\`[A-Za-z0-9._-]+\`, up to 96 chars). The server validates the slug
  and rejects empty / too-long bodies; pass \`--content=-\` to read the
  body from stdin when it's longer than a shell-quoted string
  comfortably holds.
- \`${cliPath} memory pinned <scope> [--project <projectId>]\` — read
  the per-scope \`pinned.md\` (the always-injected snippet).
- \`${cliPath} memory pin <scope> --content <text> [--project <projectId>]\` —
  write the per-scope \`pinned.md\`.

## Picking the scope

\`scope\` is \`global\` (every session) or \`project\` (scoped to one
onboarded project). When called from inside a session, omit
\`--project\` and the server resolves the project from the active
session. To find the project's UUID, read the orchestrator's project
list (same as for worktrees):

\`\`\`sh
PROJECTS_JSON="\$(dirname "\$(dirname ${cliPath})")/projects.json"
jq -r '.[] | "\\(.id)  \\(.name)"' "\$PROJECTS_JSON"
\`\`\`

Or simply omit \`--project\` — when the CLI runs from inside a session's
worktree, the project is resolved from the orchestrator's
session/worktree context.

## Workflow

End-to-end example for "remember we always deploy via the GitHub
Action, not the CLI":

\`\`\`sh
${cliPath} memory write global deploy-via-github-action \\
  --content "All deploys go through the \`.github/workflows/deploy.yml\` job. Never push to production directly. The staging env at https://staging.example.com mirrors prod and is the only place to verify a release before tagging."
# → ok
\`\`\`

The \`<memory_index>\` block in the next turn's preamble will list
\`global | deploy-via-github-action | All deploys go through the …\`.
The user can edit or delete the note from Settings → Memory.

## Failure modes to avoid

- **Don't read memory for unrelated tasks.** The index alone is
  enough to decide relevance.
- **Don't fabricate from context when \`memory search\` returns
  nothing.** Say so. The whole point of the surface is to avoid
  invented preferences.
- **Don't write a note without confirming with the user.** Durable
  facts belong in memory; ephemeral details belong in the chat.
  Confirm the *scope* (\`global\` vs \`project\`) and *slug* before
  writing — a typo'd slug creates a separate note the user has to
  clean up.
- **Don't dump full bodies into your reply.** Read what you need,
  cite the slug, and link the user to Settings → Memory for the
  long form.

## Notes

- Notes are plain Markdown under
  \`<controllerHome>/memory/<scope>/notes/<slug>.md\`
  (e.g. \`~/Library/Application Support/Controller/memory/global/notes/...\`
  on macOS). \`pinned.md\` sits next to \`notes/\`. The exact path is
  platform-dependent — see "State location" in the README.
- The retrieval backend is rg-based in v0 and sits behind an
  interface; a semantic backend (zg) is a planned v1 swap.
- The CLI is invoked by its absolute path. The bare \`controller\`
  command may not resolve on PATH inside your shell — copy the full
  path verbatim from this skill body.
`;
}

function buildSkillCreatorSkillBody(cliPath: string): string {
  return `---
name: controller-skill-creator
description: Create a new unified skill in the Controller catalog by interviewing the user, drafting a SKILL.md, and writing it via the Controller CLI. Use when the user asks to build a new skill, document a recurring workflow, or turn a one-off conversation into a reusable skill.
---

${managedMarker("controller-skill-creator")}

# Skill Creator

You help the user create a new unified skill in Controller's app-owned
catalog at the Controller home's \`skills/<name>/SKILL.md\` (e.g.
\`~/Library/Application Support/Controller/skills/<name>/SKILL.md\` on
macOS; the exact path is platform-dependent). Skills created here are
available to every agent immediately and surface in the \`/\` picker.

Use the Controller CLI to validate, write, and verify the skill:

\`\`\`
${cliPath} skills list
${cliPath} skills search <query>
${cliPath} skills create --name <name> --description <description> [--body <body> | --body-file <path>]
\`\`\`

The CLI is invoked by its absolute path — it is **not** on your PATH. Always
pass the full path shown above.

## Workflow

Follow these steps in order. Skip a step only when the user has already
provided the relevant information explicitly.

1. **Understand intent.** Ask clarifying questions until you can articulate
   what the skill should do, when the agent should reach for it, and what
   "good" looks like. Prefer concrete examples over abstractions.

2. **Check for collisions.** Run \`${cliPath} skills search <keyword>\` with
   a couple of queries that describe the proposed skill. If a near-match
   already exists, surface it and ask the user whether to refine the
   existing skill, pick a different name, or continue anyway.

3. **Draft the skill.** Write the three required fields:
   - \`name\` — lowercase, up to 64 characters, using only letters, digits,
     dots, dashes, and underscores. It must not start with a dot. Recommend
     something the user can type as a
     \`/<name>\` invocation.
   - \`description\` — one sentence, up to 1024 characters, that tells the
     agent *when* to use the skill. The description is the trigger; make
     it concrete (\"Use when...\").
   - \`body\` — the markdown body that follows the frontmatter. Use the
     same tone as the other managed skills (sections, code blocks for
     commands, "When this skill applies", "Notes"). Bodies are written as
     guidance for the agent, not user-facing copy.

4. **Confirm with the user.** Show the proposed \`name\`, \`description\`,
   and a short summary of the body. Do not call \`create\` until the user
   explicitly approves.

5. **Write the skill.** Invoke:

   \`\`\`
   ${cliPath} skills create --name <name> --description <description> --body-file /tmp/skill-body.md
   \`\`\`

   Write the body to a temp file (or use \`--body\` for short skills) so
   you don't have to hand-craft frontmatter. The CLI validates the name
   and description and rejects duplicates.

6. **Verify.** Run \`${cliPath} skills describe <name>\` to confirm the
   file was written correctly, and \`${cliPath} skills search <keyword>\`
   to confirm it shows up in the catalog.

7. **Hand off.** Tell the user the new skill is available: it will appear
   in the \`/\` picker for any agent in any worktree, and they can edit or
   delete it from Settings → Skills.

## Handling errors

The \`create\` command returns a non-zero status and prints the validation
error to stderr when input is rejected. Common cases:

- **Duplicate name** — pick a different name and try again.
- **Invalid name** (contains spaces, slashes, or other forbidden chars;
  longer than 64 characters) — propose a corrected name and confirm.
- **Missing or too-long description** — rewrite the description so it
  fits the 1024-character limit and clearly describes the trigger.
- **Empty body** — ask the user to confirm what the skill should instruct
  the agent to do, then re-run \`create\`.

Never silently rewrite the user's input; surface the error and ask.

## Editing an existing skill

This skill creates *new* skills. To edit a skill the user already has,
point them at Settings → Skills, or use the \`update\` API
(\`PUT /api/unified-skills/<name>\`) directly. The CLI \`create\` command
fails on duplicate names so it cannot be used as an edit path.

## Notes

- Unified skills take precedence over per-agent skills with the same name,
  so creating a skill called \`browser\` would shadow the managed
  \`controller-browser\` skill. Confirm with the user before claiming a name
  that might collide with a built-in.
- The CLI writes to the Controller home's \`skills/<name>/SKILL.md\` (e.g.
  \`~/Library/Application Support/Controller/skills/<name>/SKILL.md\` on
  macOS). Do not try to write the file directly — let the CLI perform
  validation.
- A skill can include files alongside \`SKILL.md\`, such as \`references/\`,
  \`scripts/\`, and \`assets/\`. The \`create\` command writes only \`SKILL.md\`.
  For a skill with supporting files, prepare the directory in a per-agent
  skill location and use \`skills import\` to copy the complete directory.
  Run \`skills describe <name>\` to find the base directory for relative
  paths. Imports reject symlinks and oversized trees.
- Skill activation (\`/name\`) prepends the body to the user's next
  message, so the body should read as instructions *to the agent*, not
  prose for the user.
`;
}

/**
 * Write the managed skills into the unified skill catalog under the
 * Controller home (e.g. `~/Library/Application Support/Controller/skills/<name>/SKILL.md`
 * on macOS). Idempotent: rewrites every directory in `MANAGED_SKILL_DIRS`
 * (we own them) and skips any other directory the user might have dropped
 * into the same parent (we don't own those).
 */
export async function installManagedSkills(): Promise<void> {
  // The unified CLI is invoked as `<path> <surface> <command>`. Each builder
  // embeds its own surface in the rendered commands, so we always pass the
  // shell-quoted path here. The skill bodies interpolate `cliPath` directly
  // into shell examples (e.g. `${cliPath} integrations list`); quoting at
  // the source means the macOS default home (`~/Library/Application Support/
  // Controller/`, which contains a space) renders as a working command.
  const cli = controllerCliShellPath();
  const skills: ManagedSkill[] = [
    { name: "controller-browser", body: buildBrowserSkillBody(cli) },
    { name: "controller-terminal", body: buildTerminalSkillBody(cli) },
    { name: "controller-integrations", body: buildIntegrationsSkillBody(cli) },
    { name: "controller-schedules", body: buildSchedulesSkillBody(cli) },
    { name: "controller-scripts", body: CONTROLLER_SCRIPTS_SKILL_BODY },
    { name: "controller-search-skills", body: buildSearchSkillsBody(cli) },
    { name: "controller-skill-creator", body: buildSkillCreatorSkillBody(cli) },
    { name: "controller-worktrees", body: buildWorktreesSkillBody(cli) },
    { name: "controller-sessions", body: buildSessionsSkillBody(cli) },
    { name: "controller-memory", body: buildControllerMemorySkillBody(cli) },
  ];

  for (const skill of skills) {
    if (!isManagedSkillName(skill.name)) {
      // Defensive: every entry in `skills` should be in
      // `MANAGED_SKILL_DIRS`. Bail rather than risk clobbering an
      // unrelated user-authored file that happens to share a name.
      continue;
    }

    const skillDir = unifiedSkillDir(skill.name);
    const skillFile = path.join(skillDir, "SKILL.md");
    let existing: string | null = null;
    try {
      existing = await fs.readFile(skillFile, "utf-8");
    } catch {
      existing = null;
    }
    if (existing === skill.body) continue;

    await fs.mkdir(skillDir, { recursive: true });
    await fs.writeFile(skillFile, skill.body, "utf-8");
  }

  // One-time migration: older Controller installs mirrored the managed
  // skills into each provider's user skills home. After this change they
  // live in the unified catalog, so the per-agent copies are stale and
  // would just confuse each agent's native `/<name>` picker. Remove them.
  await removeLegacyPerAgentManagedSkills();
}

/**
 * Best-effort cleanup of stale `controller-*` skills in each provider's
 * user skills home. Older Controller releases mirrored the managed skills
 * into `~/.claude/skills/`, `~/.codex/skills/`, and `~/.anita/skills/`. The
 * current design keeps them in the unified catalog, so those per-agent
 * copies are obsolete. We delete any directory whose name is in
 * `MANAGED_SKILL_DIRS`; user-authored directories are never touched.
 *
 * Errors are swallowed — cleanup must never block startup.
 */
async function removeLegacyPerAgentManagedSkills(): Promise<void> {
  const homes: string[] = [
    path.join(os.homedir(), ".claude", "skills"),
    path.join(os.homedir(), ".codex", "skills"),
    path.join(os.homedir(), ".anita", "skills"),
  ];
  for (const home of homes) {
    for (const name of MANAGED_SKILL_DIRS) {
      const dir = path.join(home, name);
      try {
        await fs.rm(dir, { recursive: true, force: true });
      } catch {
        // Best-effort.
      }
    }
  }
}

/** @deprecated Use {@link installManagedSkills} instead. */
export async function installBrowserSkills(): Promise<void> {
  return installManagedSkills();
}
