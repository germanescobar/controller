import test from "node:test";
import assert from "node:assert/strict";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { Window } from "happy-dom";
import { useCoordinatorSwitch, type CoordinatorSelection } from "../../lib/coordinator-switch.ts";

test("switch confirmation, cancellation, no-op, provider/model changes and failure preserve selection", async () => {
  const window = new Window({ url: "http://localhost" });
  Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true });
  const host = window.document.createElement("div");
  // Happy DOM implements browser elements with separate TypeScript declarations.
  const root = createRoot(host as unknown as HTMLDivElement);
  const current = { provider: "codex", model: "a" };
  const replacements: CoordinatorSelection[] = [];
  let fail = false;
  let controller: ReturnType<typeof useCoordinatorSwitch> | undefined;
  function Harness() {
    controller = useCoordinatorSwitch(async (selection) => {
      if (fail) throw new Error("Handoff failed");
      replacements.push(selection);
    });
    return <span>{controller.error}</span>;
  }
  try {
    await act(async () => root.render(<Harness />));
    assert.ok(controller);
    const request = async (next: CoordinatorSelection) => act(async () => controller?.request(current, next));
    await request(current);
    assert.equal(controller.selection, null);
    await request({ provider: "codex", model: "b" });
    assert.equal(replacements.length, 0, "changing a picker must await confirmation");
    await act(async () => controller?.cancel());
    assert.equal(controller.selection, null);
    assert.equal(replacements.length, 0);
    await request({ provider: "codex", model: "b" });
    await act(async () => controller?.confirm());
    assert.deepEqual(replacements, [{ provider: "codex", model: "b" }]);
    await request({ provider: "claude", model: "" });
    await act(async () => controller?.confirm());
    assert.equal(replacements[1].provider, "claude");
    fail = true;
    await request({ provider: "codex", model: "c" });
    await act(async () => controller?.confirm());
    assert.equal(controller.error, "Handoff failed");
    assert.deepEqual(controller.selection, { provider: "codex", model: "c" }, "failed confirmation remains retryable");
    assert.equal(replacements.length, 2, "failed switch must not navigate");
    assert.deepEqual(current, { provider: "codex", model: "a" });
  } finally {
    await act(async () => root.unmount());
    await window.happyDOM.close();
  }
});
