# Preview input delivery (#513)

Canonical issue: https://github.com/germanescobar/controller/issues/513
Related merged changes: #486 (trusted guest input), #507 (ancestor hit rejection).

## Implementation

Expose and focus parked guests before target resolution, enable pointer events
while exposed, and restore parked styles in finally. Convert guest viewport CSS
coordinates to native DIP coordinates with guest zoom; do not multiply by DPR.
Observe a trusted click on the resolved target's composed event path or a trusted
keydown in the guest. A per-command console receipt reaches the host even when
the default action navigates. Capture runs before application handlers; it does
not prove those handlers completed. Both guest and host observers are bounded.
Preflight can retry; native input is attempted once. Missing/wrong delivery is
an actionable error, including a warning to inspect state before retrying.

## Verification (2026-12-11)

- 76 tests passed: browser-scripts, usePreviewBrowserHost, preview-browser-load,
  preview-screenshot, preview-browser-store. Includes file input/dropzone policy,
  popup store behavior, target obstruction/shadow hit testing, synthetic event
  rejection, parked style restoration, zoom conversion and no click retries.
- `npm run build` passed.
- `npx tsc -b shared` passed. `npx tsc --noEmit` reports errors in unchanged
  JumpToBottomButton.tsx, SessionView.tsx, clipboard-files.test.ts,
  parent-child.test.ts, preview-screenshot.ts, and pre-existing portions of
  browser-scripts.test.ts. No errors remain in the changed handlers or new tests.
- `git diff --check` passed.

### Changed code in native Electron

Start Vite using the worktree's visible terminal (base 4502 + PORT_OFFSET), then
run `PORT_OFFSET=279 node_modules/.bin/electron scripts/preview-input-check.cjs`
in another visible terminal. The fixture imports the actual feature handlers,
uses a real webview with native sendInputEvent, and asserts results. It never
attaches to an existing user's page. The final `CHECK complete=true` means all
assertions passed. Close the harness window when finished.

[Captured results](preview-input-513.json) include:

- PRE send=0/remove=0/keys=0/trusted=false.
- Parked Remove: remove=1/trusted=true; Enter: keys=1/trusted=true.
- 150% guest zoom: second Remove reaches remove=2.
- Injected coordinate fault: wrong-target error, remove stays 2.
- Injected dropped Tab: unconfirmed error, keys stays 1.
- Parking restored to -100000px; form-less Send reaches send=1/trusted=true.
- Popup native activation acknowledged; navigation acknowledged and URL reaches
  `preview-input.html?after=1`, so navigation did not erase the receipt.

The harness observes activation; the existing Controller guarded popup/store
flow is covered by focused tests. The native file chooser request is verified via Electron CDP Page.fileChooserOpened
after handleClick on input[type=file]; the harness intercepts the chooser instead
of selecting any file. OS dialog rendering and file selection are not exercised.

### Installed Controller through controller-browser

Opened `./client/fixtures/preview-input.html` with the Controller browser CLI.
The initial snapshot showed PRE counters at zero. Typing an inert draft enabled
Send; click Send and `wait text send=1` passed. Remove returned `Clicked #remove`
but `wait text remove=1` timed out after 5000ms with remove=0. Enter then reached
keys=1/trusted=true. This reproduces a false success in the installed version;
its code was not replaced by the feature build. It does not establish a cause
for Coliseo's reported symptoms. No Coliseo draft was accessed or modified.

[Installed negative-path screenshot](/api/browser/artifacts/ff427df3505cf1f6/01a2670e-8dd2-71d1-86fa-257c1885167c/9d10988b-0fd8-4d12-a365-f6bac9a4f5cc.png)
(Controller artifacts expire; durable counters are recorded above.)

## Verification follow-up

Await async keyboard handling in the command dispatcher so its catch can produce
an error result. Guest preparation exceptions also return an actionable input
error directly. A regression test detaches the guest during preparation and
checks the returned command failure and concurrent activation styles.

The pool increments a layout revision whenever it owns placement. Temporary
input cleanup restores parked styles only if the pool revision is unchanged,
so activation during an awaited operation retains the latest active geometry.
76 focused tests and production build pass after the follow-up.
