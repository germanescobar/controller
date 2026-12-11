import test from "node:test";
import assert from "node:assert/strict";
import { Window } from "happy-dom";
import { createRoot } from "react-dom/client";
import { IntegrationsSection } from "../integrations-section.tsx";

test("list status, acquisition cancellation, retry and successful reconnect", async () => {
  const window = new Window();
  Object.assign(globalThis, { window, document: window.document, HTMLElement: window.HTMLElement, Element: window.Element, Node: window.Node });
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
  const settle = () => new Promise((resolve) => setTimeout(resolve, 30));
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
