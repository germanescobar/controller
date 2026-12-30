import assert from "node:assert/strict";
import test from "node:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { RealtimeVoice } from "../../lib/realtime-voice";
import { VoiceCall } from "../voice-call";

test("Voice scopes each decision to its card and retires previews across calls", async t => {
  const window = new Window();
  const { document } = window;
  Object.assign(globalThis, {
    window, document, HTMLElement: window.HTMLElement, HTMLButtonElement: window.HTMLButtonElement, IS_REACT_ACT_ENVIRONMENT: true,
    requestAnimationFrame: window.requestAnimationFrame.bind(window),
  });
  const host = document.createElement("div");
  document.body.append(host);
  const app = createRoot(host as unknown as HTMLElement);
  t.after(async () => {
    await act(async () => app.unmount());
    await window.happyDOM.close();
  });

  let output = "";
  let call: RealtimeVoice;
  t.mock.method(RealtimeVoice.prototype, "start", async function(this: RealtimeVoice) {
    call = this;
    this["send"] = event => {
      const { item } = event as { item?: { output?: string } };
      if (item?.output) output = item.output;
    };
    this["onState"]("listening");
  });
  const lookup = async () => {
    output = "";
    await call["answerCalls"]([{ name: "lookup_controller", arguments: '{"kind":"confirmations"}' }]);
    return JSON.parse(output);
  };
  const canceled: string[] = [];
  const confirmed: string[] = [];
  let count = 0;
  let release!: () => void;
  let finishApproval!: () => void;
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    const args = JSON.parse(String(init.body));
    if (args.action === "message_coordinator") {
      return Response.json({
        coordinatorProjectId: "demo",
        confirmation: { id: "handoff", title: "Message Demo", detail: args.message },
      });
    }
    if (args.id) {
      confirmed.push(args.id);
      if (args.id === "8") await new Promise<void>(resolve => { finishApproval = resolve; });
      return Response.json({ message: "Done" });
    }
    if (args.pendingId && !args.replacePending) {
      canceled.push(args.pendingId);
      return Response.json({ message: "Canceled" });
    }
    const id = String(++count);
    if (args.task === "Delayed") await new Promise<void>(resolve => { release = resolve; });
    return Response.json({ confirmation: {
      id, confirmationRef: "ref-" + id, title: args.task, doneTaskId: args.task, detail: "",
      expiresAt: Date.now() + (args.task === "Expired" ? -1 : 120000),
    } });
  });
  const request = (...tasks: string[]) => call["answerCalls"](tasks.map(task => ({
    name: "prepare_controller_action", arguments: JSON.stringify({ action: "done", task }),
  })));
  const spokenChange = (args: object) => act(() => call["answerCalls"]([{
    name: "prepare_controller_action", arguments: JSON.stringify(args),
  }]));
  const click = (text: string, index = 0) => act(async () => {
    const button = [...document.querySelectorAll("button")].filter(b => b.textContent.trim() === text)[index];
    assert.ok(button, text);
    button.click();
  });
  const titles = () => [...document.querySelectorAll('[role="group"]')].map(el => el.getAttribute("aria-label"));
  await act(async () => app.render(<VoiceCall onStart={() => {}} onOpenSettings={() => false} />));
  await click("Call");
  await act(() => request("One", "Two", "One"));
  assert.deepEqual(titles(), ["One", "Two"]);
  const pair = await lookup();
  assert.equal(pair.pendingCount, 2);
  assert.deepEqual(pair.pending.map((card: { taskId: string }) => card.taskId), ["One", "Two"]);
  assert.equal("id" in pair.pending[0], false);
  assert.ok(Date.parse(pair.pending[0].expiresAt) > Date.now());
  assert.deepEqual(confirmed, []);
  assert.deepEqual(canceled, ["3"]);
  await spokenChange({ action: "cancel_pending" });
  assert.deepEqual(titles(), ["One", "Two"]);
  await click("Cancel", 1);
  const single = await lookup();
  assert.equal(single.pendingCount, 1);
  assert.equal(single.summary, "Exactly one pending confirmation.");
  assert.deepEqual(single.pending, [pair.pending[0]]);
  // A late spoken change for Two must never be redirected to One.
  await spokenChange({ action: "cancel_pending", task: "Two", confirmationRef: pair.pending[1].confirmationRef });
  assert.deepEqual(titles(), ["One"]);
  await spokenChange({ action: "done", replacePending: true, task: "Two", confirmationRef: pair.pending[1].confirmationRef });
  await spokenChange({ action: "cancel_pending" });
  assert.deepEqual(titles(), ["One"]);
  assert.deepEqual(canceled, ["3", "2"]);
  await click("Confirm");
  assert.deepEqual(confirmed, ["1"]);
  assert.deepEqual(titles(), []);
  await act(() => request("Three"));
  const delayed = request("Delayed");
  await click("Hang up");
  await click("Call");
  await act(async () => { release(); await delayed; });
  assert.deepEqual(titles(), []);
  assert.deepEqual(canceled, ["3", "2", "4", "5"]);
  await act(() => request("Expired", "Four"));
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
  await spokenChange({ action: "done", replacePending: true, task: "Expired" });
  assert.deepEqual(titles(), ["Four"]);
  const afterExpiry = await lookup();
  assert.equal(afterExpiry.pendingCount, 1);
  assert.equal(afterExpiry.pending[0].taskId, "Four");
  await act(async () => call["onState"]("disconnected"));
  await click("Reconnect");
  assert.deepEqual(await lookup(), afterExpiry);
  await act(async () => { window.dispatchEvent(new window.Event("pagehide")); });
  assert.deepEqual(titles(), []);
  assert.equal(canceled.at(-1), "7");

  // An old response cannot clear the next call's cards or hold its processing lock.
  await click("Call");
  await act(() => request("Slow"));
  await click("Confirm");
  assert.equal((await lookup()).processing, "Slow");
  assert.equal((await lookup()).pendingCount, 0);
  await click("Hang up");
  await click("Call");
  await act(() => request("New"));
  await act(async () => { finishApproval(); });
  const fresh = (await lookup()).pending[0].confirmationRef;
  await spokenChange({ action: "cancel_pending", task: "Slow", confirmationRef: fresh });
  assert.deepEqual(titles(), ["New"]);
  await spokenChange({ action: "cancel_pending", confirmationRef: fresh });
  assert.deepEqual(titles(), []);
  assert.equal(canceled.at(-1), "9");
  await act(() => request("Alpha", "Beta"));
  const queued = await lookup();
  const [alpha, beta] = queued.pending;
  // A hands-free handoff must only confirm its own preview, even with pending tasks.
  await spokenChange({
    action: "message_coordinator", project: "Demo", message: "Investigate login", pendingId: "10",
  });
  assert.deepEqual(confirmed, ["1", "8", "handoff"]);
  assert.deepEqual(await lookup(), queued);
  await spokenChange({ action: "done", replacePending: true, confirmationRef: beta.confirmationRef, task: "Gamma" });
  const revised = await lookup();
  assert.deepEqual(titles(), ["Alpha", "Gamma"]);
  assert.notEqual(revised.pending[1].confirmationRef, beta.confirmationRef);
  await spokenChange({ action: "cancel_pending", confirmationRef: beta.confirmationRef });
  assert.deepEqual(titles(), ["Alpha", "Gamma"]);
  await spokenChange({ action: "cancel_pending", confirmationRef: alpha.confirmationRef, task: "Alpha" });
  assert.equal(JSON.parse(output).summary, "Exactly one pending confirmation.");
  assert.deepEqual(titles(), ["Gamma"]);
  await spokenChange({ action: "cancel_pending", confirmationRef: revised.pending[1].confirmationRef });
  assert.equal((await lookup()).pendingCount, 0);
  assert.deepEqual(confirmed, ["1", "8", "handoff"]);
});

test("a pinned call supports hold, tap, cancellation and scoped Space without taking typing", async t => {
  const window = new Window();
  const { document } = window;
  Object.assign(globalThis, {
    window, document, HTMLElement: window.HTMLElement, HTMLButtonElement: window.HTMLButtonElement, IS_REACT_ACT_ENVIRONMENT: true,
    requestAnimationFrame: window.requestAnimationFrame.bind(window),
  });
  const host = document.createElement("div");
  document.body.append(host);
  const app = createRoot(host as unknown as HTMLElement);
  t.after(async () => {
    await act(async () => app.unmount());
    await window.happyDOM.close();
  });
  const actions: string[] = [];
  let voice!: RealtimeVoice;
  t.mock.method(RealtimeVoice.prototype, "start", async function(this: RealtimeVoice) {
    voice = this;
    this["onState"]("listening");
  });
  for (const name of ["startTalking", "finishTalking", "cancelTalking"] as const) {
    t.mock.method(RealtimeVoice.prototype, name, function(this: RealtimeVoice) {
      actions.push(name);
      this["onTalk"]?.(name === "startTalking" ? "recording" : "idle");
    });
  }
  const ref = { current: null as ((target: import("../../lib/coordinator-call").CallTarget) => void) | null };
  await act(async () => app.render(<VoiceCall ref={ref} onStart={() => {}} onOpenSettings={() => false} />));
  const target = { projectId: "one", project: "First", sessionId: "original", settings: { provider: "codex" as const, model: "chosen" } };
  await act(async () => ref.current!(target));
  for (const progress of [undefined, "Queued", "Working…", "Finishing…"]) {
    await act(async () => voice["onTalk"]?.("empty", progress));
    assert.equal(document.querySelector('[role="status"]')?.textContent, progress ?? "No speech detected");
  }
  const button = document.querySelector<import("happy-dom").HTMLButtonElement>('button[aria-keyshortcuts="Space"]')!;
  Object.assign(button, { setPointerCapture() {} });
  const pointer = (type: string, timeStamp: number) => act(async () => {
    const event = new window.PointerEvent(type, { pointerId: 1, isPrimary: true, bubbles: true, button: 0 });
    Object.defineProperty(event, "timeStamp", { value: timeStamp });
    button.dispatchEvent(event);
  });
  await pointer("pointerdown", 1);
  assert.match(document.body.textContent, /Recording/);
  await act(async () => ref.current!({ ...target, project: "Second", sessionId: "other" }));
  assert.match(document.body.textContent, /First coordinator/);
  await pointer("pointerup", 500);
  await pointer("pointerdown", 600);
  await pointer("pointerup", 650);
  assert.match(document.body.textContent, /Recording/);
  await pointer("pointerdown", 800);
  await pointer("pointerup", 850);
  await pointer("pointerdown", 900);
  await pointer("pointercancel", 950);
  await pointer("pointerup", 1400);
  assert.deepEqual(actions.splice(0), ["startTalking", "finishTalking", "startTalking", "finishTalking", "startTalking", "cancelTalking"]);

  const input = document.createElement("textarea");
  document.body.append(input);
  const key = (type: string, opts = {}) => act(async () => {
    document.activeElement!.dispatchEvent(new window.KeyboardEvent(type, { code: "Space", key: " ", bubbles: true, cancelable: true, ...opts }));
  });
  input.focus();
  await key("keydown");
  await key("keyup");
  button.focus();
  await key("keydown", { ctrlKey: true });
  await key("keydown", { isComposing: true });
  assert.deepEqual(actions, []);
  await key("keydown");
  await key("keydown", { repeat: true });
  await key("keyup");
  assert.deepEqual(actions.splice(0), ["startTalking", "finishTalking"]);
  await key("keydown");
  await act(async () => { window.dispatchEvent(new window.Event("blur")); });
  await key("keyup");
  assert.deepEqual(actions, ["startTalking", "cancelTalking"]);
});
