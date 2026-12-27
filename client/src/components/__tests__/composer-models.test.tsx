import test from "node:test";
import assert from "node:assert/strict";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { Window } from "happy-dom";
import type { Model } from "../../api.ts";
import { useComposerModels } from "../../lib/composer-models.ts";

const model = (id: string): Model => ({ id, name: id, provider: "test", size: "" });

test("composer catalogs follow the latest visit and keep its saved model", async () => {
  const window = new Window({ url: "http://localhost" });
  Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true });
  const root = createRoot(window.document.createElement("div") as unknown as HTMLDivElement);
  const requests: { provider: string; resolve: (models: Model[]) => void }[] = [];
  const fetchCatalog = (provider: string) => new Promise<Model[]>((resolve) => {
    requests.push({ provider, resolve });
  });
  let current: ReturnType<typeof useComposerModels>;
  function Composer({ view, provider, preferred, enabled }: {
    view: string; provider: string; preferred: string; enabled: boolean;
  }) {
    current = useComposerModels(view, provider, enabled, preferred, fetchCatalog);
    return null;
  }
  const visit = (view: string, provider: string, preferred = "", enabled = true) =>
    act(async () => root.render(<Composer {...{ view, provider, preferred, enabled }} />));
  const respond = (index: number, ...ids: string[]) =>
    act(async () => requests[index].resolve(ids.map(model)));
  const expectCatalog = (ready: boolean, selected: string, ...ids: string[]) => {
    assert.equal(current.ready, ready);
    assert.equal(current.selectedModel, selected);
    assert.deepEqual(current.models.map(({ id }) => id), ids);
  };

  try {
    await visit("A", "anita", "saved-anita");
    await visit("B", "anita", "", false); // Session metadata hasn't resolved.
    expectCatalog(false, "");
    assert.equal(requests.length, 1);
    await visit("B", "codex", "saved-codex");
    expectCatalog(false, "");
    await visit("A", "anita", "saved-anita");
    expectCatalog(false, "");
    await respond(2, "anita-default", "saved-anita");
    expectCatalog(true, "saved-anita", "anita-default", "saved-anita");
    await respond(1, "saved-codex");
    await respond(0, "stale-anita");
    expectCatalog(true, "saved-anita", "anita-default", "saved-anita");

    await visit("A2", "anita", "other-session-model");
    expectCatalog(false, "");
    await visit("new", "anita", "draft-anita");
    expectCatalog(false, "");
    await respond(4, "anita-default", "draft-anita");
    await respond(3, "other-session-model");
    expectCatalog(true, "draft-anita", "anita-default", "draft-anita");

    await visit("new", "codex", "draft-codex");
    expectCatalog(false, "");
    await respond(5, "codex-default", "draft-codex");
    expectCatalog(true, "draft-codex", "codex-default", "draft-codex");

    // A model chosen for the effective fallback provider uses its loaded catalog.
    await visit("fallback-draft", "codex");
    await respond(6, "codex-default", "picked-codex");
    expectCatalog(true, "codex-default", "codex-default", "picked-codex");
    await visit("fallback-draft", "codex", "picked-codex");
    expectCatalog(true, "picked-codex", "codex-default", "picked-codex");
    assert.deepEqual(requests.map(({ provider }) => provider), ["anita", "codex", "anita", "anita", "anita", "codex", "codex"]);

    await visit("saved", "claude", "claude-opus-5");
    await respond(7, "claude-opus-5-6", "claude-sonnet-5-6");
    for (const pin of ["claude-opus-5", "claude-sonnet-5"]) {
      await visit("saved", "claude", pin);
      expectCatalog(true, pin, "claude-opus-5-6", "claude-sonnet-5-6");
    }
    await visit("saved", "claude", "unknown");
    expectCatalog(true, "claude-opus-5-6", "claude-opus-5-6", "claude-sonnet-5-6");
  } finally {
    await act(async () => root.unmount());
    await window.happyDOM.close();
  }
});
