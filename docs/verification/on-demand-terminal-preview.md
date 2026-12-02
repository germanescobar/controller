# On-demand terminals and preview investigation

## Terminal verification

- `node --test cli/__tests__/controller-cli.test.mjs`: 215 passed.
- `node --import tsx --test server/lib/__tests__/terminal-routes.test.ts client/src/lib/browser-scripts.test.ts client/src/lib/usePreviewBrowserHost.test.ts`: 60 passed, including non-main offset 225, worktree path/source environment and scoped session id assertions.
- `git diff --check`: passed.
- `npx tsc -b shared` then `npx tsc -p server/tsconfig.json --noEmit`: passed.
- Initial installed CLI `terminal list`: zero terminals. Opening this feature worktree's terminal panel created its existing default UI shell for bootstrapping development.
- Ran `.coding-orchestrator/run.sh` through that visible shell: client 4727, API 3327 (base 4502/3102 plus 225).
- Against API 3327, `node cli/controller terminal create verification` twice returned the same id. Installed Controller displayed one new Agent terminal tab in this worktree; selected it successfully.
- Ran `echo VERIFIED_OFFSET=$PORT_OFFSET; pwd` through that terminal. Snapshot confirmed offset 225 and this feature worktree path.
- Automated route fixture covers creation from zero terminals, four concurrent requests, one live shell and one persisted tab; list/snapshot do not spawn; invalid ids are rejected. Existing cross-worktree access tests remain.

## Preview evidence

Read relevant tool results in Coliseo main's Controller event store, excluding parent session 01a23476-446a-7b90-be8b-59fc7d641c04.

- 019fe15c-e168-7813-bfcc-2fbfe5dab8cf, August 9: no preview pane connected.
- 01a01086-9f81-74a0-958f-b6b1ca403267, August 17: no connected pane, then no page open.
- 01a1ad51-5aa0-7972-a74e-be6da4aafd35, November 5: no matching OAuth tab; hidden Settings target; disabled inputs and buttons.
- 01a1bbb0-b3e0-77e1-a802-0300aa290b3d, November 8: obscured Card text target.
- 01a1db25-56de-7aa0-92c4-45897909a518, November 14: no page open.
- Requested example 01a1f4c4-0d6a-70e3-b90c-f2a091b208db, November 19 17:05:08: production conversations navigation succeeded, with no recent errors. This establishes navigation, not a verified click.
- Controller 5a4f0bca (#505) addresses packaged browser 404 and renderer readiness. These historical transport/readiness failures are distinct from selector/actionability failures.

Reviewed browser-scripts.ts, usePreviewBrowserHost.ts and server/lib/preview-browser.ts. The host retains native mouse input for trusted events. Missing pages and disconnected bridges fail separately; actionability retries report their last reason. Stale refs require a fresh snapshot. Successful gesture dispatch alone does not establish the application's intended state change; inspect the subsequent snapshot.

A focused hit-test fixture reproduced a Controller defect: when the browser hits a light-DOM ancestor (for example a pointer-events:none button), the old ancestor exception returned success even though input cannot travel down to the target. The new regression failed before the fix (actual true, expected false). The fix rejects that ancestor hit, retains descendant hits and existing disabled/hidden/overlap checks, and descends open shadow roots to preserve legitimate shadow targets. Script and host tests pass, including shadow coverage. This is not proof that it caused the historical Coliseo reports.

Live Coliseo application clicks were not verified: the reported main preview had no open page and Vite was not running. This feature worktree's CLI snapshot also returned No page is open before verification. Reproduction is through the focused fixture, not a live Coliseo app. UI terminal visibility was verified separately in installed Controller against the shared tab registry.

## PR review follow-up

Codex review identified that shadow descent rejected selected hosts and light-DOM containers of hosts. Added regressions for both selections; each failed before the follow-up fix. Preserve valid host/container hits encountered during descent because composed mouse propagation reaches those elements. The ancestor false-success regression remains passing. `node --import tsx --test client/src/lib/browser-scripts.test.ts client/src/lib/usePreviewBrowserHost.test.ts`: 53 passed. `git diff --check`: passed.
