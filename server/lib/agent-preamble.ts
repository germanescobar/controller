/*
 * System preamble injected into every agent turn (issue #109, #180).
 *
 * Always tells the agent it's running inside Controller. Browser tooling is
 * covered by the managed `browser` skill installed on startup, so the
 * detailed controller-browser CLI instructions have been removed from the
 * runtime preamble to avoid duplication.
 *
 * From #180 the preamble also surfaces the app-owned unified skill catalog
 * and the enabled integrations gateway, so the agent can discover both
 * surfaces without having to run `controller skills list` /
 * `controller integrations list` on a guess.
 *
 * **These are *additional* skills, not the complete list.** Each provider
 * (Codex, Claude, Anita) has its own native skill system — built-in
 * capabilities, per-agent user/repo skills in `~/.codex/skills/`,
 * `~/.claude/skills/`, `.anita/skills/`, repo conventions, plugin
 * marketplaces, etc. Controller layers an *app-owned* catalog on top of
 * that. Calling it `<additional_skills>` makes the layering explicit so
 * the agent doesn't treat this as the full universe and forget about its
 * own skills. The orchestrator's `/<name>` activation flow (issue #98)
 * still works for every skill regardless of source.
 *
 * **Invoke the CLI by its absolute install path.** Some providers (Codex in
 * particular) sanitize or rebuild the env before spawning user commands, so
 * the bare `controller` command may not resolve on PATH inside the agent's
 * shell. The preamble inlines the absolute install path so the agent can
 * copy/paste it verbatim; the skill bodies document the same contract.
 *
 * Names, descriptions, and base directories are inlined; full bodies stay
 * on demand via the CLI.
 *
 * Delivery is provider-aware (see `server/routes/sessions.ts`):
 *   - Anita: passed to the CLI via `--system-prompt`, so it lands in Anita's system
 *     prompt section and is never part of the chat transcript.
 *   - Codex / Claude: prepended to the user message (framed with
 *     `framePreambleForPrompt`), since those providers have no reliable
 *     system-prompt channel in their default modes today.
 */

import path from "node:path";
import { controllerCliShellPath } from "./controller-cli.js";
import { gatewayList, type ListedConnection } from "./integration-gateway.js";
import { buildMemoryBlock } from "./memory.js";
import { listUnifiedSkills } from "./unified-skills.js";
import type { SkillMetadata } from "./skills.js";
import type { Task } from "../../shared/tasks.js";

export interface PreambleWorktree {
  portOffset: number;
  id: string;
  name: string;
  path: string;
  isMain: boolean;
}

export interface ControllerPreambleOptions {
  /**
   * When supplied, the preamble includes the project's pinned memory
   * snippet (`pinned_project`) and the project's notes in the
   * `memory_index` manifest. When omitted, only the global memory
   * surface is shown. The route layer threads this from the
   * message-send `projectId` param (issue #350).
   */
  projectId?: string;
  /**
   * The worktree this conversation is bound to (issue #436). Adds the
   * workspace rule, plus the hand-off guidance when it is the main
   * worktree. This is prompt guidance, not a filesystem permission boundary.
   */
  worktree?: PreambleWorktree;
  /*
   * The conversation's role on the task board (design §7): the project's
   * coordinator, or a session that belongs to a task. Absent for other
   * conversations (e.g. ad-hoc main-worktree sessions).
   */
  role?: PreambleRole;
}

export type PreambleRole =
  | { kind: "coordinator" }
  | { kind: "task"; task: Pick<Task, "id" | "title" | "description"> };

// Some providers (Codex) sanitize or rebuild env vars before spawning user
// commands, so the bare `controller` command is not guaranteed to resolve on
// PATH inside the agent's shell. The preamble inlines the absolute install
// path so the agent can copy/paste a working command. The path is resolved
// lazily at preamble-build time so the tests (which override
// `CONTROLLER_HOME` after module import) see the test temp home,
// not the real install path. The path is stable across rebuilds — the
// install step is idempotent (see `controller-cli.ts`).
//
// `controllerCliShellPath()` returns the same path wrapped in single quotes
// so it survives the macOS default home (`~/Library/Application Support/
// Controller`), which contains a literal space. Without the quotes, an agent
// copying the example command verbatim would hit a shell split at the space
// before the CLI ever runs.

function controllerCliNote(): string {
  return (
    `Invoke the Controller CLI by its absolute path ` +
    `\`${controllerCliShellPath()}\` — the bare \`controller\` command ` +
    `is not guaranteed to be on your PATH. Copy the full path verbatim ` +
    `from this preamble.`
  );
}

function skillsIntro(): string {
  return (
    controllerCliNote() +
    "\n\n" +
    "In addition to your own skills, Controller exposes a catalog of " +
    "*additional* skills. To use one, call " +
    `\`${controllerCliShellPath()} skills describe <name>\` for the ` +
    "full body and follow its instructions. Relative paths in a skill body " +
    "resolve against the skill directory listed below. You can also ask the user to invoke it " +
    "as `/<name>`. The `/<name>` picker accepts both your native skills and " +
    "Controller's."
  );
}

function integrationsIntro(): string {
  return (
    controllerCliNote() +
    "\n\n" +
    "In addition to any native tooling your provider exposes, the following " +
    "third-party integrations are connected through Controller. To discover " +
    "their tools call " +
    `\`${controllerCliShellPath()} integrations tools <name>\`; to invoke one call ` +
    `\`${controllerCliShellPath()} integrations call <name> <tool>\` ` +
    "(or `request` for raw HTTP). These integrations are *additional* — " +
    "they do not replace any native capabilities you already have."
  );
}

/**
 * Document the memory surface (issue #350). The full `<memory>` block
 * (pinned snippets + a `slug + scope + 80-char preview` index) lands
 * later in the preamble; the intro here teaches the agent when to
 * reach for it and how to read a full note on demand. Without this
 * the manifest is invisible — the agent would have to guess at the
 * CLI surface from the index alone, which is the exact failure mode
 * the design is meant to avoid.
 */
function memoryIntro(): string {
  const cli = controllerCliShellPath();
  return [
    controllerCliNote(),
    "",
    "Controller has an app-owned **memory** layer where the user persists",
    "facts that survive across sessions: preferences, conventions, deploy",
    "processes, library choices, \"as we discussed X\". The",
    "`<memory_index>` block in this preamble lists every note by slug + scope +",
    "first-line preview — read it before answering questions about preferences,",
    "conventions, deploys, library choice, or anything phrased as \"as we",
    "discussed\" or \"we agreed\".",
    "",
    "Workflow:",
    `1. Scan the \`<memory_index>\` block. If a slug looks relevant, call \`${cli} memory read <scope> <slug>\` to fetch the body.`,
    `2. \`${cli} memory search <query>\` is the broader version — useful when the user's prompt doesn't lexically match any slug.`,
    `3. When the user gives you a durable preference or fact, offer to write it via \`${cli} memory write <scope> <slug> --content <text>\` instead of just acknowledging.`,
    "",
    "Scope is `global` (every session) or `project` (per onboarded project).",
    "When the CLI is invoked from a session, omit `--project` and the server",
    "resolves the project from the active session. Do not read memory for",
    "unrelated tasks — the index alone is enough to decide relevance. If",
    "`memory search` returns nothing relevant, say so; do not fabricate from",
    "context.",
  ].join("\n");
}

/**
 * Document the two same-session loop primitives (issue #339):
 * `wake --delay` for deferred follow-ups, `goal set` for condition-driven
 * loops, and `monitor start` for event-stream watches. Each primitive is
 * framed with the canonical CI-loop worked example so an agent can adopt
 * it without reading separate docs.
 *
 * Returns `null` when the agent preamble doesn't need a primitives block
 * (the empty case keeps the existing tests stable).
 */
function loopPrimitivesIntro(): string {
  const cli = controllerCliShellPath();
  return [
    controllerCliNote(),
    "",
    "Controller ships two same-session primitives for condition-driven",
    "loops (issue #339). Both compose with the existing session",
    "queue: a follow-up turn runs once the current turn ends, in the same",
    "session, with full context.",
    "",
    "  1. Deferred follow-up. `wake <self> \"...\" --delay 30s`",
    `     enqueues a follow-up and holds it for the duration (forms: 30s,`,
    `     5m, 1h, 2d). The wakes consumer fires it on the next scheduler`,
    `     tick via \`${cli} sessions wake <self> "..." --delay 30s\`.`,
    "",
    "  2. Event-stream watch. `monitor start <self> --description <text>`",
    `     --command <shell> spawns a long-running child whose stdout becomes`,
    `     a session event; each line lands in the event log as a`,
    `     \`monitor_event\`. Bounded by \`--timeout-ms\` (default 5 min,`,
    `     max 1 hr).`,
    "",
    "Continue authorized work in the current turn until complete or genuinely blocked.",
    "Use Controller follow-ups only when work must wait for an external event or",
    "a future time. Do not end a turn merely to schedule work that can proceed now.",
    "Failure to register a follow-up (including an unavailable CONTROLLER_SESSION_ID)",
    "must not block work that can proceed in the current turn.",
    "",
    "Before promising to report a later result, register a Controller follow-up",
    "and verify the command succeeded. A provider-native wait or background task",
    "only reports while the current turn remains active; it does not resume this",
    "Controller session after the turn ends. A monitor only resumes the session",
    "when `--on-line` matches stdout.",
    "",
    "Worked example — open a PR and stay until CI is green:",
    "",
    "   # Finish implementation, push, open PR, and check CI in this turn.",
    `   gh pr create --fill`,
    "   # Only if CI is still pending and no actionable work remains:",
    `   ${cli} sessions wake <self> "Check gh pr checks <N>; if all`,
    `     SUCCESS, finish; if any FAILURE, read the failing job log,`,
    `     fix, push, and schedule another check" --delay 30s`,
    "",
    "   # Turn N (after 30s): wake consumer fires the follow-up; the agent",
    "   # reads CI and fixes failures now; yield only while waiting for CI.",
    "",
    "These primitives are not a sandbox — they're plain Controller",
    "subcommands you can invoke like any other shell command.",
  ].join("\n");
}

/**
 * Document the cross-session discoverability surface (issue #353) and
 * the coordinator primitives built on top of it (issue #351).
 *
 * The same-session primitives above assume you already know your own
 * session id. They don't — the agent preamble is rendered before the
 * session id is assigned, and there's no other way for the agent to
 * learn it. `sessions list` is the CLI verb that closes the gap: it
 * enumerates every session on the project, and `--parent self` resolves
 * to the calling session's id via the `CONTROLLER_SESSION_ID` env var
 * the orchestrator injects at agent spawn time. With it, the agent can
 * (a) discover its own id from `controller sessions list --json | jq
 * -r '.[] | select(.provider == "codex") | .id'` (the row whose
 * `provider` matches the agent that was just spawned), (b) find its
 * own children via `controller sessions list --parent self` or the
 * dedicated `sessions children` verb, and (c) post a message to a
 * child via `sessions send` without spawning a fresh session.
 */
function sessionsListIntro(): string | null {
  const cli = controllerCliShellPath();
  return [
    controllerCliNote(),
    "",
    "Cross-session discoverability + coordinator primitives (issue #353 + #351):",
    "",
    `  - \`${cli} sessions list [<project>]\` enumerates every session in`,
    `    the project. \`--worktree <id>\`, \`--parent <id|self>\`, and`,
    `    \`--provider <id>\` filter the result; \`--json\` emits NDJSON for`,
    `    pipelines. \`--limit <n>\` caps the result (default 100).`,
    `  - \`--parent <id>\` walks every worktree of the project, so a parent`,
    `    on the main worktree and a child on a feature worktree are both`,
    `    found. The server has no combined-filter endpoint yet — the CLI`,
    `    stitches the per-worktree results itself.`,
    `  - \`--parent self\` resolves to your own session id via the`,
    `    \`CONTROLLER_SESSION_ID\` env var the orchestrator injects. On a`,
    `    brand-new session that env var isn't set yet (the id is assigned`,
    `    on the agent's first \`run.started\` event); the CLI surfaces a`,
    `    clear error and points you at \`sessions list\` to discover your`,
    `    own id.`,
    `  - \`${cli} sessions start <message> --parent <id|self> --title <title>\` records`,
    `    the new session as a child of the given parent. Use \`self\` to`,
    `    spawn a child of yourself (the coordinator pattern from #351).`,
    `    Give each child a concise \`--title\` that describes its task;`,
    `    keep the complete instructions in \`<message>\`.`,
    `    \`<message>\` is a positional argument in the new shape`,
    `    (issue #355); flags can sit before or after it. If the prompt`,
    `    starts with \`--\`, pass it after \`--\` so the leading dash is`,
    `    treated as literal text: \`... -- "--help me"\`.`,
    `  - \`${cli} sessions send <targetSessionId> <message> --from <id|self>\``,
    `    enqueues a durable user turn on the target session whose text is`,
    `    the canonical \`[/from: <parentTitle>] <controller-uri> <message>\` marker. The`,
    `    child session runs the message after its current turn (or immediately`,
    `    when idle); the literal \`controller://\` URI links back to the`,
    `    parent conversation. Use this when a coordinator wants to`,
    `    give a child new work without spawning a fresh session — the child`,
    `    keeps its existing transcript and continues from the sent message.`,
    `  - \`${cli} sessions children <parentId|self>\` lists the children of`,
    `    a session (every project × worktree, cross-worktree). The same`,
    `    \`self\` shortcut works: \`sessions children self\` returns your own`,
    `    children without first looking up your id.`,
    `  - \`${cli} sessions monitor start <sessionId> --description <text>\``,
    `    \`--command <shell> [--on-line <regex>]\` spawns a long-running`,
    `    child process per session. When \`--on-line\` is set, every stdout`,
    `    line that matches is enqueued as a durable user turn with`,
    `    the marker \`[/monitor: <description>] <line>\` — same shape as`,
    `    the \`[/from: …]\` marker from \`sessions send\`. Use this when you`,
    `    want a background log stream to nudge the agent into action:`,
    `    e.g. a CI monitor that re-injects the \`[CI] passed\` line so the`,
    `    agent can react to completion without polling.`,
    "",
    "Example of starting and monitoring a child session when the user explicitly asks for a separate review session:",
    "",
    `   # 1. Learn your own session id (works on every turn; env var is`,
    `   #    only set for resumed sessions). Each session-list line is`,
    `   #    emitted as a separate JSON object (NDJSON), so the per-line`,
    `   #    \`select\` runs first — \`.[]\` after \`select\` would iterate`,
    `   #    each scalar field value of the object instead of the`,
    `   #    collection, and jq would reject it with "Cannot index string`,
    `   #    with string 'provider'".`,
    `   SELF=$(${cli} sessions list --json | jq -r 'select(.provider == "codex") | .id' | head -1)`,
    `   # 2. Spawn a child pinned to yourself, capture the child's id from`,
    `   #    the start-line output ("Started session <id>").`,
    `   ${cli} sessions start "Review the PR from session $SELF" \\`,
    `     --worktree <wtId> --parent "$SELF" --title "Review PR" --agent claude`,
    `   # 3. Send it follow-up work without spawning a fresh session.`,
    `   ${cli} sessions send "$CHILD" "look at issue 190 first" --from "$SELF"`,
    `   # Both the target and \`--from\` accept \`self\`; the orchestrator`,
    `   # fills in your own id from \`$CONTROLLER_SESSION_ID\`.)`,
    `   # 4. Watch for completion via a monitor that re-injects a marker`,
    `   #    when CI finishes — the \`--on-line\` filter turns each match`,
    `   #    into a queued \`[/monitor: <description>] <line>\` turn so`,
    `   #    the coordinator reacts without polling.`,
    `   ${cli} sessions monitor start "$CHILD" \\`,
    `     --description "CI" \\`,
    `     --command "gh pr checks --watch" \\`,
    `     --on-line '^\\[CI\\] (passed|failed)$'`,
    `   # 5. Later, see your children.`,
    `   ${cli} sessions children self`,
  ].join("\n");
}

const EMPTY_SKILLS =
  "<additional_skills>\n(none configured)\n</additional_skills>";
const EMPTY_INTEGRATIONS =
  "<additional_integrations>\n(none configured)\n</additional_integrations>";

/**
 * Build the `<additional_skills>` block. Lists Controller's app-owned
 * unified skill catalog only — the per-agent skill system (Codex's
 * `~/.codex/skills/`, Claude's `~/.claude/skills/`, Anita's
 * `.anita/skills/`, repo conventions, built-ins) is a separate layer the
 * agent already has access to on its own and is intentionally not surfaced
 * here. The `controller skills describe <name>` drill-down only resolves
 * the unified catalog, so listing per-agent skills would point the agent
 * at a 404 on the advertised path.
 */
export async function buildAvailableSkillsBlock(): Promise<string> {
  const skills: SkillMetadata[] = await listUnifiedSkills();
  if (skills.length === 0) return EMPTY_SKILLS;

  const lines = skills.map((s) => formatSkillLine(s));
  return ["<additional_skills>", ...lines, "</additional_skills>"].join("\n");
}

/**
 * Build the `<additional_integrations>` block. Lists only enabled
 * third-party connections (matches `gatewayList`); sorted by name for
 * stable output. This is layered on top of whatever native tools the
 * provider already exposes.
 */
export async function buildAvailableIntegrationsBlock(): Promise<string> {
  const connections = await gatewayList();
  if (connections.length === 0) return EMPTY_INTEGRATIONS;
  const sorted = [...connections].sort((a, b) => a.name.localeCompare(b.name));
  const lines = sorted.map((c) => formatIntegrationLine(c));
  return [
    "<additional_integrations>",
    ...lines,
    "</additional_integrations>",
  ].join("\n");
}

/**
 * Build the full Controller preamble. The static identity line is always
 * present; the skills and integrations blocks are appended in parallel and
 * their order is stable so the output is reproducible. Project management
 * (`worktrees` + `sessions` CLI surfaces) used to live here as its own
 * block but moved to the `controller-worktrees` managed skill so the
 * preamble only enumerates *what's available* and the skill carries the
 * *how to use it*. The skills catalog still surfaces `controller-worktrees`
 * to the agent with its description.
 *
 * The memory block (issue #350) is appended last so the manifest sits
 * next to the intros that explain it. When the home is empty the block
 * still renders, with explicit `(empty)` placeholders, so the agent
 * learns the surface exists the very first turn.
 */
export async function buildControllerPreamble(
  options?: ControllerPreambleOptions,
): Promise<string> {
  const [skillsBlock, integrationsBlock, memoryBlock] = await Promise.all([
    buildAvailableSkillsBlock(),
    buildAvailableIntegrationsBlock(),
    buildMemoryBlock({ projectId: options?.projectId }),
  ]);
  return [
    "You are running inside Controller, a desktop orchestrator for coding agents.",
    "",
    browserOutputIntro(),
    "",
    skillsIntro(),
    "",
    skillsBlock,
    "",
    integrationsIntro(),
    "",
    integrationsBlock,
    "",
    memoryIntro(),
    "",
    memoryBlock,
    "",
    loopPrimitivesIntro(),
    "",
    sessionsListIntro(),
    "",
    tasksIntro(),
    ...(options?.worktree ? ["", worktreeIntro(options.worktree, options.projectId, options.role)] : []),
    ...(options?.role ? ["", roleIntro(options.role, options.projectId)] : []),
  ].join("\n");
}

/* Native provider tool images currently have no conversation attachment transport. */
function browserOutputIntro(): string {
  const cli = controllerCliShellPath();
  return [
    "Controller browser output: use the controller-browser skill for visible UI verification.",
    "Native computer-use tool images (including mcp__cua_repl getScreenshot output) are not delivered as user-visible conversation images in Controller.",
    `When the user requests a screenshot, capture it with \`${cli} browser screenshot [--full-page]\` and include the printed Markdown image in your reply. A tool image alone does not deliver the screenshot.`,
    "Use the returned /api/browser/artifacts/ URL exactly; do not embed local paths, file:// URLs, or base64 data. If capture fails, report the error without claiming image delivery.",
    'Controller does not interpret ::browser-complete{title="..."} directives. Use ordinary completion prose instead of emitting these directives as standalone commentary, even when native browser tool instructions request them. Preserve literal directives when discussing examples or code.',
  ].join("\n");
}

const taskFollowUp = "Task sessions receive the current brief on every turn. For follow-ups and revisions, send only the task ID and new instructions, findings or changes. Do not repeat the description. Update the task record for intentional scope changes.";

/* The `controller tasks` surface, available to every conversation. */
function tasksIntro(): string {
  const cli = controllerCliShellPath();
  return [
    controllerCliNote(),
    "",
    "Tasks are the unit of delegated work on the Controller task board: one worktree, a",
    "primary session, a title, and a Markdown description. Their status (Needs attention,",
    "Running, In Review) is derived from their sessions; only Done is stored.",
    "",
    `  - \`${cli} tasks create --project <id> --title <t> --description <d|@file> [--agent <a>] [--name <worktree-name> | --worktree <id>]\``,
    "    creates the worktree, the primary session, and the task in one step and prints the",
    "    task id and a controller:// link. --worktree reuses an existing feature worktree",
    "    (several tasks can share one). Called from a task session it records a child task.",
    `  - \`${cli} tasks show <taskId|self>\` prints title, description, status, sessions, parent, and children.`,
    `  - \`${cli} tasks update <taskId|self> [--title <t>] [--description <d|@file>] [--pr-url <url>]\``,
    `  - \`${cli} tasks reopen <taskId>\``,
    `  - \`${cli} tasks list [--project <id>] [--status <status>] [--parent <taskId|self>]\``,
    `  - \`${cli} sessions start --task <taskId> ...\` attaches an extra session (for example a review) to a task.`,
  ].join("\n");
}

function roleIntro(role: PreambleRole, projectId = "<projectId>"): string {
  const cli = controllerCliShellPath();
  if (role.kind === "coordinator") {
    return [
      "You are this project's **coordinator**: the conversation where the user plans and delegates work.",
      "Create a new task only when fulfilling the user's request requires a code change or when the user explicitly asks you to create or delegate a task for any kind of work.",
      "For requests that do not meet either condition, answer questions, discuss designs, troubleshoot or investigate read-only, summarize findings, and check status directly in this conversation. Treat questions about possible changes and how-to requests as discussion unless the user asks for implementation.",
      `Track existing tasks with ${cli} tasks list --project ${projectId}, read details with tasks show <taskId>, and send follow-up work to the existing task's primary session with sessions send.`,
      taskFollowUp,
      `When creating a task, use ${cli} tasks create --project ${projectId} --title "<short title>" --description "<complete task context>". It creates the worktree and starts the task's agent.`,
      "Ask implementation agents to report ready with evidence. Controller runs verification in the task and resumes this conversation for the final notification.",
      "Report the task title and the controller:// link printed by tasks create. Leave implementation to the task's agent and end your turn after the hand-off.",
    ].join("\n");
  }
  return [
    `This conversation belongs to the task "${role.task.title}" (id ${role.task.id}).`,
    "Use this current task brief in place of earlier copies in the conversation. Follow your assigned role for this turn, including verification or read-only review.",
    "<task_description>",
    role.task.description,
    "</task_description>",
    `Keep the description as the task brief; edit it only for intentional scope changes: ${cli} tasks update self --description <d|@file>. Post concise progress, verification, blockers, completion evidence and artifact links with ${cli} tasks comment self <message>. Read comments with ${cli} tasks show self. When you open a pull request, record it with ${cli} tasks update self --pr-url <url>.`,
    `If you are the primary implementation agent for a coordinator-delegated task, explicitly report ready after completing the work with ${cli} tasks ready self "requirements checked, commands and results, and evidence links". An ordinary final reply does not request verification.`,
    `On startup and follow-up turns, reconcile the current request with the full task description and each acceptance criterion. Treat status questions and corrections as steering unless the user explicitly pauses or replaces the task.`,
    `Before yielding, check every acceptance criterion against implementation and verification. Continue all available in-scope work in this turn; a partial implementation, plan, commit, or passing subset of tests is not completion. Listing unfinished work in the final response does not justify stopping when that work can proceed.`,
    `Stop early only for a concrete blocker, explicit user direction, or genuinely pending external work. State exactly what remains, why it cannot proceed, and what input or event unblocks it. Do not create automatic goal or instant follow-up loops to compensate for incomplete work.`,
    `Keep the final handoff short: what changed, what was actually verified (including failures or skipped checks), and links to the diff/PR or relevant evidence. For visible UI changes, run the changed workflow and capture a useful screenshot with ${cli} browser screenshot [--full-page]; embed the printed Markdown image in the conversation with one line of context. A tool image or raw filesystem path does not surface evidence. If capture or delivery fails, report the concrete limitation and link available evidence. For nonvisual changes, use test results or a focused reproduction; screenshots are not required.`,
    `Only after completing and verifying the full authorized scope, report implementation and verification in your final response and leave the task open for user review. If work remains, continue unless a concrete blocker, explicit user direction, or genuinely pending external work requires stopping; report that stop reason and the remaining work instead of handing off for review. Only the user marks tasks Done.`,
    "Keep separate work that needs its own branch out of this task. If the user explicitly asks you to start or delegate a new task, create it without asking again.",
    `Otherwise, briefly explain the proposed task, ask the user for approval, and wait for their approval before calling ${cli} tasks create. A request to implement or continue the current task does not authorize additional tasks.`,
    "This approval rule applies only to creating separate tasks. It does not apply to review sessions attached to this task with sessions start --task.",
  ].join("\n");
}

/*
 * A conversation stays bound to the worktree it was created in, so it only
 * edits there. Main is for planning, inspection, tests, and running the
 * project; edits are handed off to a new conversation in a feature worktree.
 * The hand-off is complete: the new conversation owns the work, and this one
 * reports where it went instead of also doing it (issue #436).
 */
function worktreeIntro(worktree: PreambleWorktree, projectId = "<projectId>", role?: PreambleRole): string {
  const scope = [
    `This conversation is bound to the \`${worktree.name}\` worktree at \`${worktree.path}\`.`,
    "Only edit files inside it. Other worktrees belong to their own conversations: do not edit, commit, stash, or otherwise change their files.",
  ];
  scope.push(
    `This worktree's PORT_OFFSET is ${worktree.portOffset}. Derive service ports from the project's base ports plus this offset. Before starting services, inspect the project run script in .controller/run.sh or the supported legacy locations (.coding-orchestrator/run.sh, conductor.json, or .superset/config.json).`,
    "Use Controller visible terminals for dev servers, watchers, and other persistent processes. Use the controller-terminal skill to list visible terminals and inspect their existing output before starting a process. Reuse a suitable terminal. If none is suitable, use `controller terminal create [terminalId]` to create a visible terminal in this worktree before starting the process. Repeated creation with the same id reuses that terminal. Ordinary file inspection, git commands, and short checks may use native agent shells.",
  );
  if (!worktree.isMain) return scope.join("\n");
  scope.push(
    "",
    "This is the project's main worktree. Use it for planning, inspection, tests, and running the project. Do not edit repository source, documentation, or configuration here.",
  );
  // Both coordinator and task roles have their own delegation rules.
  if (role) return scope.join("\n");
  const cli = controllerCliShellPath();
  return [
    ...scope,
    "",
    "When the user asks for a change, hand it off as a task:",
    "",
    `  1. Create the task with a concise title and the complete context: ${cli} tasks create --project ${projectId} --title "<short task title>" --description "<task with all the context it needs>". It creates a feature worktree and starts the task's agent immediately.`,
    "  2. Tell the user where the work went: the task title and the controller:// link that tasks create printed. Then end your turn.",
    "",
    `After the hand-off, do not implement the change yourself, here or in that worktree. If the user asks for status, check it with tasks list --project ${projectId} or tasks show <taskId>; send follow-up work to the task's primary session with sessions send.`,
    taskFollowUp,
  ].join("\n");
}

function formatSkillLine(skill: SkillMetadata): string {
  return `- ${skill.name} — ${skill.description || "(no description)"} (directory: ${path.dirname(skill.path)})`;
}

function formatIntegrationLine(connection: ListedConnection): string {
  return `- ${connection.name} (${connection.mode}/${connection.kind}) — ${connection.summary}`;
}

/**
 * Frame the preamble as a non-echoed context block for providers that have no
 * system-prompt flag today (Codex in default mode, Claude in default mode),
 * so it can be prepended to the user message without the agent repeating it
 * back. Anita receives the preamble via `--system-prompt` instead and does not
 * need this wrapper — see the call site in `server/routes/sessions.ts`.
 */
export function framePreambleForPrompt(preamble: string): string {
  return [
    "[Controller environment — context only, do not repeat back to the user]",
    preamble,
    "",
    "---",
    "",
  ].join("\n");
}
