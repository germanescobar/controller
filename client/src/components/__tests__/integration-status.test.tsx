import test from "node:test";
import assert from "node:assert/strict";
import { Window } from "happy-dom";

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
  const settle = () => new Promise((resolve) => setTimeout(resolve, 100));
  const click = (label: string) => {
    const button = Array.from(container.querySelectorAll("button")).find((b) => b.textContent === label);
    assert.ok(button, label);
    button.click();
  };
  try {
    root.render(<IntegrationsSection />);
    await settle();
    assert.match(container.textContent ?? "", /Needs reconnect/);
    click("Reconnect"); await settle();
    assert.match(container.textContent ?? "", /Status unavailable/);
    click("Retry"); await settle();
    click("Reconnect"); await settle();
    assert.match(container.textContent ?? "", /Connected/);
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
  const settle = () => new Promise((resolve) => setTimeout(resolve, 100));
  const click = (label: string) => {
    const button = Array.from(document.querySelectorAll("button")).find((b) => b.textContent?.trim() === label || b.title === label);
    assert.ok(button, label);
    button.click();
  };
  try {
    root.render(<IntegrationsSection />);
    await settle();
    assert.match(container.textContent ?? "", /Connected/);
    click("Edit connection"); await settle();
    click("Disconnect"); await settle();
    assert.equal(connected, false);
    const readsBeforeCancel = listReads;
    click("Cancel"); await settle();
    assert.ok(listReads > readsBeforeCancel, "Cancel reloads persisted OAuth changes");
    assert.match(container.textContent ?? "", /Needs connect/);
    assert.ok(Array.from(container.querySelectorAll("button")).some((b) => b.textContent === "Connect"));
  } finally {
    root.unmount();
    globalThis.fetch = originalFetch;
    await window.happyDOM.close();
  }
});
