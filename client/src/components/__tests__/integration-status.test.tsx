import test from "node:test";
import assert from "node:assert/strict";
import { Window } from "happy-dom";

// Poll until `check` stops throwing. Fixed sleeps raced React/happy-dom
// scheduling when the full suite saturated the CPU (issue #566).
async function eventually(check: () => void, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      check();
      return;
    } catch (error) {
      if (Date.now() > deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
}

test("list status, acquisition cancellation, retry and successful reconnect", async () => {
  const window = new Window();
  Object.assign(globalThis, { window, document: window.document, HTMLElement: window.HTMLElement, Element: window.Element, Node: window.Node, MutationObserver: window.MutationObserver, requestAnimationFrame: window.requestAnimationFrame.bind(window), cancelAnimationFrame: window.cancelAnimationFrame.bind(window), getComputedStyle: window.getComputedStyle.bind(window) });
  const { createRoot } = await import("react-dom/client");
  const { IntegrationsSection } = await import("../integrations-section.tsx");
  const originalFetch = globalThis.fetch;
  let cancelled = true;
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (init?.method === "POST") {
      if (cancelled) { cancelled = false; return Response.json({ error: "Cancelled" }, { status: 400 }); }
      return Response.json({ ok: true, status: { status: "connected" } });
    }
    if (url.endsWith("/status")) return Response.json({ status: "expired" });
    return Response.json([{ id: "fixture", name: "Fixture", enabled: true, transport: { mode: "mcp", config: {} }, auth: { schemes: [{ id: "oauth", acquisition: "oauth_dynamic", attachment: { type: "bearer" }, config: {} }] } }]);
  };
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const click = (label: string) => {
    const button = Array.from(container.querySelectorAll("button")).find((b) => b.textContent === label);
    assert.ok(button, label);
    button.click();
  };
  try {
    root.render(<IntegrationsSection />);
    await eventually(() => assert.match(container.textContent ?? "", /Needs reconnect/));
    await eventually(() => click("Reconnect"));
    await eventually(() => assert.match(container.textContent ?? "", /Status unavailable/));
    await eventually(() => click("Retry"));
    await eventually(() => assert.match(container.textContent ?? "", /Needs reconnect/));
    await eventually(() => click("Reconnect"));
    await eventually(() => assert.match(container.textContent ?? "", /Connected/));
  } finally {
    root.unmount();
    globalThis.fetch = originalFetch;
    await window.happyDOM.close();
  }
});


test("disconnecting in Edit then cancelling refreshes the list", async () => {
  const window = new Window();
  Object.assign(globalThis, { window, document: window.document, HTMLElement: window.HTMLElement, Element: window.Element, Node: window.Node, MutationObserver: window.MutationObserver, requestAnimationFrame: window.requestAnimationFrame.bind(window), cancelAnimationFrame: window.cancelAnimationFrame.bind(window), getComputedStyle: window.getComputedStyle.bind(window) });
  const { createRoot } = await import("react-dom/client");
  const { IntegrationsSection } = await import("../integrations-section.tsx");
  const originalFetch = globalThis.fetch;
  let connected = true;
  let listReads = 0;
  globalThis.fetch = async (input, init) => {
    if (init?.method === "DELETE") {
      connected = false;
      return Response.json({ ok: true });
    }
    if (String(input).endsWith("/status")) return Response.json({ status: connected ? "connected" : "none" });
    listReads++;
    return Response.json([{ id: "fixture", name: "Fixture", enabled: true, transport: { mode: "mcp", config: {} }, auth: { schemes: [{ id: "oauth", acquisition: "oauth_dynamic", attachment: { type: "bearer" }, config: {}, acquired: { status: connected ? "connected" : "none" } }] } }]);
  };
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const click = (label: string) => {
    const button = Array.from(document.querySelectorAll("button")).find((b) => b.textContent?.trim() === label || b.title === label);
    assert.ok(button, label);
    button.click();
  };
  try {
    root.render(<IntegrationsSection />);
    await eventually(() => assert.match(container.textContent ?? "", /Connected/));
    await eventually(() => click("Edit connection"));
    await eventually(() => click("Disconnect"));
    await eventually(() => assert.equal(connected, false));
    const readsBeforeCancel = listReads;
    await eventually(() => click("Cancel"));
    await eventually(() => assert.ok(listReads > readsBeforeCancel, "Cancel reloads persisted OAuth changes"));
    await eventually(() => assert.match(container.textContent ?? "", /Needs connect/));
    await eventually(() => assert.ok(Array.from(container.querySelectorAll("button")).some((b) => b.textContent === "Connect")));
  } finally {
    root.unmount();
    globalThis.fetch = originalFetch;
    await window.happyDOM.close();
  }
});
