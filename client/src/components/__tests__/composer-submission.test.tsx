import test from "node:test";
import assert from "node:assert/strict";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { Window } from "happy-dom";
import { useComposerSubmission } from "../../lib/useComposerSubmission.ts";

test("coordinator receipts follow the underlying draft across history navigation", async () => {
  const window = new Window({ url: "http://localhost" });
  Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true });
  const root = createRoot(window.document.createElement("div") as unknown as HTMLDivElement);
  const initial = { text: "send this", skills: [] };
  const context = {};
  let composer: ReturnType<typeof useComposerSubmission>;
  function Composer() {
    composer = useComposerSubmission("session", initial, context);
    return null;
  }
  const up = () => act(() => composer.setHistory({ messages: ["older"], index: 0, draftCaret: 4 }));
  const down = () => act(() => composer.setHistory(null));
  const edit = (text: string) => act(() => composer.setMessage(text));
  let sequence = 0;
  function send() {
    const { clearSubmittedText } = composer;
    let receipt!: ReturnType<typeof composer.beginSubmission>;
    act(() => { receipt = composer.beginSubmission(composer.message, () => String(++sequence)); });
    return {
      id: receipt.id,
      accept: () => act(() => { if (receipt.isCurrent()) clearSubmittedText(); }),
    };
  }
  function check(message: string, draft: string, id?: string) {
    assert.equal(composer.message, message);
    assert.equal(composer.textDraft.text, draft);
    assert.equal(composer.currentSubmission.current.id, id);
  }

  try {
    await act(async () => root.render(<Composer />));
    const first = send();
    up();
    check("older", "send this", first.id);
    first.accept();
    check("older", "");
    down();
    check("", "");

    edit("send this");
    const second = send();
    assert.notEqual(second.id, first.id);
    up();
    down();
    second.accept();
    check("", "");

    edit("retry this");
    const lost = send();
    up();
    down();
    check("retry this", "retry this", lost.id);
    const retry = send();
    assert.equal(retry.id, lost.id);
    up();
    edit("new draft");
    retry.accept();
    check("new draft", "new draft");

    up();
    const recalled = send();
    check("older", "older", recalled.id);
    assert.equal(send().id, recalled.id);
    edit("changed");
    edit("older");
    recalled.accept();
    check("older", "older");
  } finally {
    await act(async () => root.unmount());
    await window.happyDOM.close();
  }
});
