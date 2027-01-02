import test from "node:test";
import assert from "node:assert/strict";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { TaskSessionTabs } from "../TaskSessionTabs.tsx";
import type { TaskView } from "../../api.ts";

function setup() {
  const window = new Window({ url: "http://localhost" });
  Object.assign(globalThis, {
    window, document: window.document, localStorage: window.localStorage,
    IS_REACT_ACT_ENVIRONMENT: true, HTMLElement: window.HTMLElement, Element: window.Element,
  });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  return {
    container, root,
    async dispose() {
      await act(async () => root.unmount());
      await window.happyDOM.close();
    },
  };
}

test("hiding the selected tab survives unmount during a Done task lookup", async (t) => {
  const { container, root, dispose } = setup();
  t.after(dispose);
  const task = {
    id: "history", status: "done", primarySessionId: "main",
    sessions: [{ id: "main" }, { id: "review", title: "Review" }],
  } as TaskView;
  let selected = "review";
  const render = () => act(async () => root.render(
    <TaskSessionTabs task={task} sessionId={selected} onCreate={async () => {}}
      onSelect={id => {
        selected = id;
        // The parent has no task to display until the next session lookup resolves.
        root.render(null);
      }} />
  ));
  await render();
  const hide = () => container.querySelector<HTMLButtonElement>('[aria-label="Hide Review"]');
  await act(async () => hide()!.click());
  assert.equal(selected, "main");
  assert.equal(container.childElementCount, 0);
  await render();
  assert.equal(container.querySelector("[aria-current]")?.textContent, "Main");
  assert.ok(!hide(), "Review should stay hidden when Main loads");
});

test("task tabs follow navigation, retain local hides and accept new sessions", async () => {
  const { container, root, dispose } = setup();
  const sessions = ["Review", "Primary"];
  let selection = "Review";
  let created = 0;
  const view = (id = "a") => {
    const task = {
      id, primarySessionId: "Primary", worktreePresence: "active",
      sessions: sessions.map(id => ({ id, title: id })),
    } as TaskView;
    return (
      <TaskSessionTabs key={id} task={task} sessionId={selection}
        onSelect={id => { selection = id; }} onCreate={async () => { created++; }} />
    );
  };
  const render = (id?: string) => act(async () => root.render(view(id)));
  const button = (name: string) => container.querySelector<HTMLButtonElement>(`[aria-label="${name}"]`);
  try {
    await render();
    assert.equal(container.querySelector("button")?.textContent, "Main");
    assert.equal(button("Hide Main"), null);
    assert.equal(container.querySelectorAll('[aria-label^="Hide "]').length, 1);
    await act(async () => button("New session on this task")!.click());
    assert.equal(created, 1);
    await act(async () => {
      button("Hide Review")!.click();
      root.render(view());
    });
    await render();
    assert.equal(selection, "Primary");
    assert.equal(button("Hide Review"), null);
    sessions.push("Verifier", "Extra", "Another");
    await render();
    assert.ok(button("Hide Verifier"));
    assert.equal(button("All task sessions"), null);
    assert.equal(container.querySelector("[aria-current]")?.textContent, "Main");
    await render("b");
    assert.ok(button("Hide Review"));
    await render();
    assert.equal(button("Hide Review"), null);
    selection = "Review";
    await render();
    assert.equal(container.querySelector("[aria-current]")?.textContent, "Review");
    selection = "Primary";
    await render();
    assert.ok(button("Hide Review"));
  } finally {
    await dispose();
  }
});
