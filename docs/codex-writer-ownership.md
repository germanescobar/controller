# Codex writer ownership

Codex app-server processes now live for one Controller turn. Completing a
turn does not release Codex's thread writer: a second app-server cannot resume
that thread while the first process remains alive. In a local two-process
reproduction, `thread/unsubscribe` also left the writer held; terminating the
owner allowed the second process to resume the original thread.

Controller keeps the active process available for steering, interruption,
user input and approvals, then signals it to exit as the turn's promise
settles. Resume retries cover the short interval while that process exits. Concurrent sessions use separate processes. This adds process startup
cost to follow-up turns and prevents idle loaded threads from retaining writers
across Controller instances. Model discovery uses a short-lived process too.

An explicit `thread/resume` active-writer rejection is retried every 100ms for
up to 30 seconds, allowing the previous owner time to exit. The user prompt is
submitted only after resume succeeds. Other failures and `turn/start` calls are
not retried because their delivery may be ambiguous.

Queued Codex messages remain on disk until `run.started` acknowledges the
handoff. That acknowledgement removes the original queue id before completion
can release the Controller run lease. If resume still reports a writer conflict
after 30 seconds, the original record stays in place with a persisted five-second
`retryAfter`. The shared scheduler tries it again without a user-message echo,
an error transcript entry, or a `turn/start` submission from the failed attempt.
Existing messaging/automation priorities and FIFO within each group remain in
force; later items in that order cannot bypass a backed-off item. Permanent
preflight failures retain the existing visible failure-and-skip behavior.

Older Controller builds can keep an idle writer alive indefinitely. Restart
those instances to release their loaded threads; this build leaves the queued
message durable until ownership becomes available. It does not terminate
another instance's app-server. Wakes still require a future delay or timestamp.

Session approval grants are stored under
`<Controller home>/codex-approval-grants/<provider thread id>/` as hashed scope
markers. A later turn, including one served by another Controller process,
automatically answers matching approval requests. Grants require the same tool
kind, working directory, command environment and approval context; commands
match exactly, and file approvals require an explicit absolute `grantRoot`.
Request ids and timing do not affect matching. The injected
session/task ids and server URL are excluded because they are routing metadata
that can appear after the first turn or change on process handoff. Thread identity
and the shared Controller home already scope the grant. Other environment
changes, including PATH, require a new approval. Allow-once and denied decisions never create grants. Requests
without enough scope information (including file changes without `grantRoot`)
continue to prompt. A failed grant write keeps the request pending so the user
can retry or choose Allow once. The store contains hashes, not command text or
environment values.

## Live verification

Verified on 2026-12-06 (America/Bogota), using real `codex-cli 0.166.0` and
`gpt-6-sol`. Two Controller server processes shared an isolated Controller home
on ports 3354 and 3355 (base API port plus this worktree's offsets). Port 3355
owned the shared scheduler; initial turns were served through port 3354.

- Wake-only session `01a24e7b-ceec-7eb0-a0c8-dcb72e391d38`: initial turn
  completed, then a wake with a positive three-second delay completed once.
- Intervening-message session `01a24e7c-0fb9-7140-a35c-d0ec5818d90c`: initial
  turn completed, a twenty-second wake was scheduled, and a cross-session send
  completed before that wake. The wake then completed once.
- The wake-only thread was subsequently resumed in a separate real app-server
  that deliberately retained its writer. A new due wake reached the full
  thirty-second conflict window. Its original queue record remained present
  with backoff and the transcript was unchanged. After the blocking process
  exited, the retained wake completed once and the queue emptied.

Both provider thread ids were unchanged. Both queues were empty and neither
transcript contained an error or a duplicate user message. Codex rollout logs
confirmed exactly three `task_started` and three `task_complete` events per
thread: initial + wake + contention recovery for the first, initial + send +
wake for the second. There were no duplicate starts during contention.

Regression validation: 75 tests covering the Codex manager, real route queue
handoff (including acknowledgement before completion), session starts, queue
ordering/recovery, wakes, runtime and steering; server TypeScript check passed.
The existing session-start harness requires `CONTROLLER_SESSION_ID` unset for
its first-turn environment assertion.
