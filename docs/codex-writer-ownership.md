# Codex writer ownership

Codex app-server processes now live for one Controller turn. Completing a
turn does not release Codex's thread writer: a second app-server cannot resume
that thread while the first process remains alive. In a local two-process
reproduction, `thread/unsubscribe` also left the writer held; terminating the
owner allowed the second process to resume the original thread.

Controller keeps the active process available for steering, interruption,
user input and approvals, then terminates it before completing the turn's
promise. Concurrent sessions use separate processes. This adds process startup
cost to follow-up turns and prevents idle loaded threads from retaining writers
across Controller instances. Model discovery uses a short-lived process too.

An explicit `thread/resume` active-writer rejection is retried every 100ms for
up to 30 seconds, allowing the previous owner time to exit. The user prompt is
submitted only after resume succeeds. Other failures and `turn/start` calls are
not retried because their delivery may be ambiguous.

Outstanding: a conflict exceeding that retry window still follows the existing
failure path; durable queue recovery for that case and full live Controller
wake verification remain required before this task is complete.

Session approval grants are stored under
`<Controller home>/codex-approval-grants/<provider thread id>/` as hashed scope
markers. A later turn, including one served by another Controller process,
automatically answers matching approval requests. Grants require the same tool
kind, working directory, command environment and approval context; commands
match exactly, and file approvals require an explicit absolute `grantRoot`.
Request ids and timing do not affect matching. The injected
`CONTROLLER_SESSION_ID` is excluded because it is absent on the first turn and
thread identity already scopes the grant. Other environment changes require a
new approval. Allow-once and denied decisions never create grants. Requests
without enough scope information (including file changes without `grantRoot`)
continue to prompt. A failed grant write keeps the request pending so the user
can retry or choose Allow once. The store contains hashes, not command text or
environment values.
