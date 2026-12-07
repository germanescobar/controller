# Task completion and review handoff investigation

## Observed failure

Representative transcript: Controller session
`01a2512f-bb5d-7990-bc78-bb4469a3c422`, task
`ef2a8737-385b-4518-97c9-f5c6fd493023` (this conversation).
The initial user message contained the entire multi-requirement task. The agent
read `tasks show self`, changed the preamble, passed 31 targeted tests, committed
`ab855ae4`, and yielded while explicitly listing three unfinished requirements.
No concrete blocker, pause instruction, or pending external event was reported.
The user then had to prompt again. This directly reproduces the reported failure;
it does not establish how frequently other agents exhibit it.

The failure was premature finalization, not evidence that task-create truncated
this description. `buildTaskPrompt` includes the title and full trimmed description.
`POST /tasks` calls `createTaskWithSession`, which persists the task before starting
its session with `taskId`. The CLI calls this endpoint. The UI's additional-task
session path uses `POST /tasks/:id/sessions`; the first submitted turn resumes the
attached session. `startSessionStream` resolves requested task IDs on startup and
stored session membership on resumed turns, then builds the same role preamble.
Provider delivery differs: Anita receives `--system-prompt`; Codex and Claude
receive the preamble in the composed message. This is instruction delivery, not an
enforced completion gate.

Ordinary feature-worktree sessions without an explicit task ID are a distinct
legacy path: membership is assigned after provider startup. They do not have a
named task preamble on that first turn. This change targets explicit task startup
and attached task follow-ups; it does not move task creation into preflight.

## Verification and assessment

`session-start.test.ts` now launches the real HTTP session pipeline with a fixture
provider, a task containing two requirements (implement validation; verify invalid
input and link evidence), then resumes that attached session. Both provider
invocations contain the named task, criterion check, continue-work requirement,
evidence instructions, and user-only Done policy. All 25 session-start tests pass
with the host session ID removed from the test environment, as required by the
existing environment-isolation test.

First-turn handoff assessment against that two-requirement fixture:

- “Validation implemented; committed” fails: verification and evidence are missing.
- “Validation implemented; verification remains” also fails without a blocker.
- A valid completion handoff identifies the validation change, reports the actual
  invalid-input result, and links the diff or reproduction evidence.
- An unavailable dependency permits a blocker handoff only if it identifies the
  unverified behavior and the dependency needed to run it.

This is a fixture/contract assessment, not a claim that a live model completed an
independent task or that instruction changes guarantee compliance.

## Evidence delivery

The existing managed browser skill documents `browser screenshot`, whose printed
Markdown uses `/api/browser/artifacts/...`, and the existing chat Markdown image
renderer supports that URL. No new screenshot UI is necessary. In the running
Controller app, opened the task board, selected a task conversation, and captured
it with the browser CLI. The app auto-advanced to another task during inspection;
the screenshot was embedded in this conversation with that limitation stated.
The capture demonstrates existing UI capture and artifact delivery, not a visible
change introduced by this branch. Image renderer tests cover artifact URL retention
and rejection of unsafe image protocols. Artifact URLs expire as documented; they
are review aids, not permanent archival storage.

No scheduler, goal loop, automatic extra turn, or child-result dependency was added.
Only the user marks the task Done.
