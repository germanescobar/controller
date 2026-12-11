# Task Board & Project Coordinators — Design

Status: **Agreed v1** (2026-12-04). Reference for the implementation hand-off.

## 1. Goals

- One **coordinator session per project**. It is where the user plans and delegates work for that project.
- A **task** is the unit of delegated work: one worktree, a primary session, a title, and a description.
- A **global task board** that shows what is running, what needs the user, and what is ready for review, with unseen-activity indicators.
- Keyboard-first: triage tasks, jump to coordinators, move tasks between states.
- **Replace On radar.** The task queue takes over its role.

Out of scope for v1, possible later:

- Pinned projects.
- A board/queue project filter (all / pinned / single project).
- Removing the worktree → session tree from the sidebar.

## 2. Concepts

### 2.1 Coordinator

- Exactly one per project, always on the project's **main worktree**.
- Stored on the project record as `coordinatorSessionId`.
- Created lazily as a **fresh session** the first time it is needed. Existing main-worktree sessions are not converted; they stay as they are.
- **Never** shown on the board or in the task queue.
- Delegates work with `controller tasks create` (§7) instead of `worktrees create` + `sessions start`.

### 2.2 Task

| Field | Notes |
|---|---|
| `id` | |
| `projectId` | |
| `worktreeId` | The task's worktree. Several tasks can share one (§2.3). |
| `primarySessionId` | The session created together with the task. |
| `sessionIds` | The primary session plus any extra sessions attached to the task (§2.3). |
| `title` | Short. Shown on cards and queue rows. |
| `description` | Markdown with the full task context. Readable and editable by the task's agents (§7). |
| `createdBy` | `{ kind: "user" }`, `{ kind: "coordinator", sessionId }`, or `{ kind: "task", taskId, sessionId }`. |
| `parentTaskId?` | Set when a task's agent spawned this task. |
| `createdAt` | |
| `doneAt?` | Set when the task moves to Done. This is the only stored status. |
| `lastSeenAt?` | When the user last marked the task seen. Drives the unseen indicator. |
| `prUrl?` | Shown on cards and in the details panel. Used for the merge/close suggestion (§3). |

### 2.3 Extra sessions on a task

A review or follow-up session for the same work **belongs to the same task**. It does not get its own card. It is listed in the task details panel (§5), and the task status aggregates all of its sessions.

**Tasks share worktrees.** A worktree can hold several tasks over time (for example "phase 2" after the first PR merged). A new session started in a feature worktree without `--task` joins the worktree's newest active task; if every task there is Done, it creates a new task rather than reopening history. `tasks create --worktree <id>` puts a new task on an existing feature worktree. **New session on this task** creates a session attached to that specific task.

A **child task** (`parentTaskId`, with its own worktree) is for separate work that needs its own branch. It is shown on the board as a normal card, with a link to its parent.

## 3. Task status

Status is **derived**, except Done, which is stored.

| Column | Rule (first match wins) |
|---|---|
| **Done** | `doneAt` is set. |
| **Needs attention** | Any task session is waiting on the user: a tool approval, structured input, or a question. Errors and provider usage-limit stops also count. |
| **Running** | Any task session is working, has a queued turn, or has a pending wake or goal follow-up. |
| **In Review** | Otherwise. The agent finished and the user should check the result. |

- **Unseen indicator**: shown when the latest activity of any task session is newer than `lastSeenAt`. It matters most in In Review, but it applies to every column.
- **Marking seen**: opening a task does **not** mark it seen. Leaving it (opening another session or view), **Next**, or **Done** does.
- **Done** can be set by:
  - the user, with a shortcut, a button, or a drag on the board;
  - the user through explicit-ID CLI completion outside agent sessions.
- **PR merged or closed → ask first**: when a task's PR is merged or closed and the task is not Done, the card and details panel show a **"PR merged — mark Done?"** suggestion. It also appears as an accept action in the Next flow. Done is never set automatically in v1, but this could change to automatic later.
- **Marking Done** offers to remove the worktree when no other active task uses it, it is clean, and its branch is pushed or merged. Otherwise the worktree is kept. Transcripts already survive worktree removal.
- **Reopen**: sending a message to a Done task clears `doneAt`.
- Done is history. The Done column is collapsed or paginated.

## 4. Sidebar

From top to bottom:

1. **Task Board**: opens the board view (§6).
2. **Task queue**: replaces On radar and spans all projects. It has three sections, in this order:
   - **Needs attention**: oldest first.
   - **In Review**: unseen first, newest first; then seen items, oldest seen first.
   - **Running**

   Each row shows the provider icon, the task title, a spinner or unseen dot, and a second line with `project · worktree`, in the same style as radar rows today. Clicking a row opens the task's primary session. Coordinators are never listed.
3. **Projects**: **unchanged for now** during the transition. The worktree → session tree stays. One addition: the project's coordinator is pinned as the first entry of the expanded project, with its own attention dot or spinner. The tree will be removed in a later iteration, when clicking a project will open its coordinator directly.

## 5. Task details panel (right sidebar)

Shown when the open session belongs to a task:

- Title and description, editable inline.
- Status and actions: **Done** / **Reopen**, plus the PR merge/close suggestion.
- Project, worktree, branch, and PR link.
- The task's sessions, with **New session on this task**.
- Links to the creator (coordinator or parent task) and to any child tasks.

## 6. Task board view

- One **global board**, with no project filter in v1. Columns, left to right: Running · Needs attention · In Review · Done (the sidebar queue still lists Needs attention first).
- Each card shows: title, project, provider icon, status indicator, unseen dot, PR badge, merge/close suggestion, and relative time.
- Drag to **Done**, or out of Done to reopen. Other columns are derived, so dragging into them is not allowed.

## 7. Agent / CLI integration

New `controller tasks` commands. All of them are available to **both coordinators and task agents**.

- `tasks create --project <id> --title <t> --description <d|@file> [--agent <a>] [--name <worktree-name>]`
  - Atomically creates the worktree, the primary session, and the task.
  - The first message is built from the title and description.
  - When called from a task session, it sets `parentTaskId` and `createdBy.kind = "task"`.
  - Prints the task id and a `controller://` link.
- `tasks show <taskId|self>`: prints title, description, status, sessions, parent, and children. `self` resolves through the current session.
- `tasks update <taskId|self> [--title] [--description <d|@file>] [--pr-url]`
- `tasks done <taskId>` / `tasks reopen <taskId>`
- `tasks list [--project] [--status] [--parent <taskId|self>]`
- `sessions start --task <id>`: attaches an extra session to an existing task, for example a review.

Preamble changes:

- **Coordinator preamble**: delegate with `tasks create`, and track progress with `tasks list --project`.
- **Task session preamble**:
  - Include the task title and id, and point to `tasks show self` for the description.
  - Encourage keeping the description current (`tasks update self`) and setting `--pr-url` when opening a PR.
  - Tell agents to hand off for user review only after completing and verifying the full authorized scope. If work remains, continue unless a concrete blocker, explicit user direction, or pending external work requires stopping; report the stop reason and remaining work.
  - Explain that it may spawn child tasks for separate work.

## 8. Keyboard & navigation

| Action | Default | Notes |
|---|---|---|
| Next task | existing `focusAdvanceNext` | Marks the current task seen, then opens the first item of the queue (Needs attention → In Review unseen → In Review seen). Running tasks are skipped. |
| Done | existing `focusDone` | Moves the current task to Done, with the worktree removal offer (§3). |
| Stay / Auto-advance | existing | Unchanged. |
| Go to… palette | `Cmd+K` | Fuzzy search over project coordinators and tasks. (`Cmd+P` is already file search.) |
| Open coordinator of current task | `Cmd+Shift+C` (proposal) | Opens the coordinator of the current task's project. |
| Open board | `Cmd+Shift+B` (proposal) | |
| Board navigation | arrows / `j k h l`, `Enter` to open, `d` to Done | Only while the board is focused. |

All bindings are registered in `shared/shortcuts.ts`, so the user can customize them. The focus actions are relabeled from "session" to "task".

## 9. Storage

- Tasks live under the Controller home, in `tasks/<taskId>.json`, written atomically and following existing sidecar patterns.
- The project record gains `coordinatorSessionId`.
- Seen state moves **server-side** into `task.lastSeenAt`, replacing the localStorage `controller.focus.visitedAt`, so it works across remote-access clients.

## 10. Migration (one-time backfill)

1. **Coordinators** are not backfilled. Each project gets a fresh coordinator lazily.
2. Each non-main worktree with sessions becomes one task:
   - **title**: the primary session title, or the worktree name.
   - **description**: the primary session's first user message, truncated.
   - **primary session**: the earliest session.
   - All other sessions in the worktree are attached.
   - `createdBy`: `coordinator` when the primary session has a `parentSessionId` on a main worktree; otherwise `user`.
3. **Status:**
   - If any session is currently on radar (`focusPinnedAt` set and no `focusDoneAt`), the task is **not** Done. It then derives Running, Needs attention, or In Review. Its `lastSeenAt` is carried over from the radar handled timestamps, so tasks that were unseen stay unseen.
   - Otherwise, `doneAt` is set to the migration time.
   - Worktrees that have been removed but still have sessions become Done tasks.
4. Main-worktree sessions are not turned into tasks. They stay reachable through the unchanged Projects tree.
5. Remove On radar:
   - delete `focus-state.ts` and the focus sidecars, after migration;
   - delete the visited-at localStorage helper and the radar sidebar section;
   - update `docs/content/docs/sidebar.mdx` and `controller-mode.mdx`.

The migration must be idempotent (a marker file plus a check for existing tasks per worktree) and must log what it did.

## 11. Delivery: one PR, built in phases

The whole feature ships as **a single PR**, so main only ever gets the complete feature. It is built on one branch, phase by phase, with **at least one commit per phase**. Each phase must leave tests and typecheck green.

1. **Core**: task model, storage, status derivation, server API, `controller tasks` CLI, preambles, and backfill.
2. **Sidebar**: the task queue replaces radar (including the Next/Done rewiring), the coordinator entry in Projects, and the task details panel.
3. **Board**: board view, drag to Done/reopen, and the PR merged/closed suggestion.
4. **Keyboard**: `Cmd+K` palette, coordinator/board shortcuts, board navigation.
5. **Docs**: user docs, README, and this design doc committed under `docs/`.

Open the PR as a **draft** after phase 1, and push after each phase so progress is reviewable. Mark it ready only when all phases are done.

## 12. Decisions log

- Review sessions are extra sessions on the same task. Child tasks are for separate branches.
- Done offers worktree removal when the worktree is clean and the branch is pushed or merged.
- A merged or closed PR → suggest Done (ask first). It is not automatic in v1.
- No project filter and no pinned projects in v1.
- The Projects tree stays during the transition. The coordinator is pinned inside each project.
- Coordinators start fresh; there is no backfill.
- Ships as a single PR (draft until all phases land).
- Task agents can edit their description, mark themselves Done, and spawn child tasks.
- Leaving a task marks it seen, in addition to Next and Done (changed after review: the dot should clear once you have looked at the task).
- Scheduled runs become tasks (`createdBy: { kind: "schedule", scheduleId }`), one per run on any worktree, so they show on the board and a run never reopens an earlier one.
- Tasks are decoupled from worktrees: several tasks can share one. The worktree's linked PR belongs to the task whose `prUrl` matches it, or else to the worktree's newest non-scheduled task, so one merge doesn't suggest Done on every card.
- The Projects tree offers "New conversation" only on the main worktree. Feature-worktree sessions start from `tasks create` or "New session on this task", so the task is known before the agent spawns (preamble and `CONTROLLER_TASK_ID` on the first turn).
- Tasks are created from sessions only: by a coordinator or task agent with `tasks create`, or implicitly when a session starts in a feature worktree. The board has no **New task** button.

## 13. Implementation notes

Decisions made while building v1. They refine the agreed design without changing its intent.

- **Sessions outside `tasks create` join a task.** A new session in a non-main worktree attaches to the worktree's newest active task. When the worktree has none, a new task is created with the backfill rules (§10), so sessions started from the Projects tree or with `sessions start` without `--task` still show up in the queue.
- **Seen state import.** Radar "handled" timestamps lived in each client's localStorage (`controller.focus.visitedAt`), so the server backfill cannot read them. Backfilled active tasks start without `lastSeenAt`. On first load, each client posts its map once to `POST /api/tasks/import-seen`. A task takes the newest timestamp among its sessions, and only when it has no `lastSeenAt` yet. The client then deletes the localStorage key.
- **Errors and usage limits.** There is no provider usage-limit signal in the codebase. A session needs attention when its last persisted outcome is an `error` or `run.failed` event. The flag clears on the next `user_message` or `assistant_response`. A usage-limit stop counts only when the provider reports it as an error.
- **Pending follow-ups.** A delayed wake in the session queue or an active goal sidecar counts as Running. Entries in a paused queue do not count, because a paused queue does not advance on its own.
- **`self` on the first turn.** Task sessions get `CONTROLLER_TASK_ID` on every turn. `tasks … self` works before the session id is known. Without it, the CLI resolves `CONTROLLER_SESSION_ID` through `GET /api/tasks/by-session/:id`.
- **`tasks create` ordering.** The task record is written before the primary session starts, so the agent can run `tasks show self` from its first tool call. If the session fails to start, the task record, the new worktree, and its new branch are rolled back. The request streams progress (SSE) because worktree setup can take minutes. Tasks without a session yet are hidden from listings.
- **Coordinator sessions** are created as unstarted sessions (the same empty-composer shape a branched session uses), so no agent runs until the user writes. A coordinator that was archived or deleted is replaced by a fresh one on the next request.
- **Backfill and dev instances.** Dev instances share the Controller home with the packaged app. They run the backfill and skip worktrees that already have a task, but they never write the marker or delete the focus sidecars an older packaged app still reads. The packaged app writes the marker and deletes the sidecars.
- **Done and worktree removal.** `GET /api/tasks/:id/worktree-removal` reports whether removal may be offered. The worktree must be clean, and its branch must have no unpushed commits or its PR must be merged. The removal itself uses the existing worktree delete route and its safety checks.
- **Reopen on any turn.** Any new turn on a Done task's session reopens it, including a queued wake or goal follow-up, because that means work resumed.
- **Task details placement.** The details panel is a **Task** tab in the session's existing right panel (next to Terminal, Changes, Files, PR). It only appears when the open session belongs to a task.
- **PR suggestion in Next.** When Next lands on a task whose PR is merged or closed, a toast offers **Mark Done** as an accept action.
- **Palette scope.** `Cmd+K` searches project coordinators and active tasks. Done tasks stay on the board's Done column.
- **Shortcut defaults.** `commandPalette` is `cmd-k`, `openCoordinator` is `cmd-shift-c`, and `openBoard` is `cmd-shift-b`. All three are registered in `shared/shortcuts.ts` and can be rebound in Settings. Board navigation keys (arrows, `h j k l`, `Enter`, `d`) work only while the board has focus and are not rebindable.
- **Radar CLI removal.** `controller sessions on-radar|pin|unpin|done` and the `focus-pin|unpin|done` routes were removed with radar. Agents use `controller tasks list|done`.
- **Main-worktree hand-off.** The preamble for any main-worktree conversation (coordinator or not) delegates with `tasks create`. The managed `controller-worktrees` skill points at `tasks create` for delegation too.
- **Live updates.** Task status depends on live session state that changes without a task write, so the client polls `GET /api/tasks?done=false` every 3 seconds while visible. Mutations apply their response immediately.

Task completion belongs to the user. Agent CLI calls (identified by CONTROLLER_TASK_ID or CONTROLLER_SESSION_ID) cannot mark tasks Done, even with explicit IDs or from additional sessions. `tasks done self` is unsupported. The UI and explicit-ID human CLI retain completion; review derivation and reopen behavior are unchanged.

### Task comments

The task description remains the brief; use its Edit control or
`tasks update self --description` for intentional scope changes.
Record progress, verification, blockers and review/artifact links with
`controller tasks comment self "Verified ..."`. `tasks show self` reads the
chronological thread. Users can post in the Task Details Comments section.
Comments accept Markdown, are limited to 20,000 characters, and cannot be
edited or deleted. Posting does not change execution status or mark Done.

The API exposes GET and POST `/api/tasks/:taskId/comments`; POST accepts
`{ body, sessionId? }`. Session attribution must reference an attached session.
Comments live in a separate atomic registry beside the task, serialized under
the task lock, so board/sidebar task lists do not carry comment bodies.
