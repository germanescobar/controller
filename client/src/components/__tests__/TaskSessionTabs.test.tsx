import test from "node:test";
import assert from "node:assert/strict";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { TaskSessionTabs } from "../TaskSessionTabs.tsx";
import type { TaskView } from "../../api.ts";

test("task tabs follow navigation, retain local hides and accept new sessions", async () => {
  const window = new Window({ url: "http://localhost" });
  Object.assign(globalThis, {
    window, document: window.document, localStorage: window.localStorage,
    IS_REACT_ACT_ENVIRONMENT: true, HTMLElement: window.HTMLElement, Element: window.Element,
  });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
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
    await act(async () => root.unmount());
    await window.happyDOM.close();
  }
});
