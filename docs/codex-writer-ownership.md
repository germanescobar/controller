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
