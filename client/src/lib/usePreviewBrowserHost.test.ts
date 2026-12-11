import test from "node:test";
import assert from "node:assert/strict";
import { handleClick, handleKeys, retryAction, waitForViewport, type PreviewWebview } from "./usePreviewBrowserHost.ts";

test("click retries until a delayed target becomes actionable", async () => {
  Object.defineProperty(globalThis, "window", { value: { setTimeout }, configurable: true });
  let attempts = 0;
  const events: string[] = [];
  const target = new EventTarget();
  let token = "";
  const webview = {
    focus: () => {},
    addEventListener: target.addEventListener.bind(target),
    removeEventListener: target.removeEventListener.bind(target),
    executeJavaScript: async (code: string) => {
      if (!code.includes("function(selector, refs)")) return true;
      token = code.match(/controller-input-[a-f0-9-]+/)?.[0] ?? "";
      attempts += 1;
      return attempts < 3
        ? { ok: false, engine: "css", error: "no element matches" }
        : { ok: true, engine: "css", x: 24, y: 42 };
    },
    sendInputEvent: async (event: { type: string }) => {
      events.push(event.type);
      if (event.type === "mouseUp") target.dispatchEvent(Object.assign(new Event("console-message"), { message: `${token}:delivered` }));
    },
  } as unknown as PreviewWebview;
  const result = await handleClick(webview, "#late", {}, 500);
  assert.equal(result.ok, true);
  assert.equal(attempts, 3);
  assert.deepEqual(events, ["mouseMove", "mouseDown", "mouseUp"]);
});

test("action timeout includes the last actionable failure", async () => {
  Object.defineProperty(globalThis, "window", { value: { setTimeout }, configurable: true });
  const webview = {
    executeJavaScript: async () => ({ ok: false, engine: "css", error: "obscured" }),
  } as unknown as PreviewWebview;
  const result = await retryAction(webview, () => "", 100);
  assert.equal(result?.ok, false);
  assert.match(result?.error ?? "", /timed out after 100ms.*obscured/);
});

test("viewport command waits for the guest resize", async () => {
  let reads = 0;
  const webview = {
    executeJavaScript: async () => ++reads < 3
      ? { width: 1280, height: 800 } : { width: 390, height: 844 },
  } as unknown as PreviewWebview;
  await waitForViewport(webview, { width: 390, height: 844 });
  assert.equal(reads, 3);
});

test("viewport command repaints a parked guest and restores its position", async () => {
  const style = { left: "-100000px", top: "0px", zIndex: "-1" };
  const webview = {
    style,
    executeJavaScript: async () => style.left === "0px"
      ? { width: 390, height: 844 } : { width: 1280, height: 828 },
  } as unknown as PreviewWebview;
  await waitForViewport(webview, { width: 390, height: 844 });
  assert.deepEqual(style, { left: "-100000px", top: "0px", zIndex: "-1" });
});

// Partial native API doubles intentionally omit unrelated HTMLElement members.
for (const delivery of ["delivered", "wrong-target", "unconfirmed"] as const) {
  test(`parked click ${delivery} sends once and restores the surface`, async () => {
    const host = new EventTarget();
    const style = { left: "-100000px", top: "3px", zIndex: "-1", pointerEvents: "none" };
    const original = { ...style };
    let token = "";
    let focused = false;
    const events: Array<{ type: string; x?: number }> = [];
    const webview = {
      style,
      focus: () => { focused = true; },
      getZoomFactor: () => 1.5,
      addEventListener: host.addEventListener.bind(host),
      removeEventListener: host.removeEventListener.bind(host),
      executeJavaScript: async (code: string) => {
        assert.equal(style.left, "0px");
        assert.equal(style.pointerEvents, "auto");
        assert.equal(focused, true);
        token = code.match(/controller-input-[a-f0-9-]+/)?.[0] ?? token;
        return { ok: true, engine: "css", x: 20, y: 30 };
      },
      sendInputEvent: async (event: { type: string; x?: number }) => {
        events.push(event);
        if (event.type === "mouseUp" && delivery !== "unconfirmed") {
          host.dispatchEvent(Object.assign(new Event("console-message"), { message: `${token}:${delivery}` }));
        }
      },
    } as unknown as PreviewWebview;
    const result = await handleClick(webview, "#send", {}, 0);
    assert.equal(result.ok, delivery === "delivered");
    if (!result.ok) assert.match(result.error ?? "", /sent once.*before retrying/);
    assert.equal(events.length, 3);
    assert.equal(events[1].x, 30);
    assert.deepEqual(style, original);
  });
}

test("parked keyboard awaits native dispatch and confirms delivery", async () => {
  const host = new EventTarget();
  const style = { left: "-100000px", top: "0px", zIndex: "-1", pointerEvents: "none" };
  let token = "";
  const events: string[] = [];
  const webview = {
    style, focus: () => {},
    addEventListener: host.addEventListener.bind(host),
    removeEventListener: host.removeEventListener.bind(host),
    executeJavaScript: async (code: string) => { token = code.match(/controller-input-[a-f0-9-]+/)?.[0] ?? token; },
    sendInputEvent: async (event: { type: string }) => {
      assert.equal(style.left, "0px");
      events.push(event.type);
      if (event.type === "keyDown") host.dispatchEvent(Object.assign(new Event("console-message"), { message: `${token}:delivered` }));
    },
  } as unknown as PreviewWebview;
  assert.equal((await handleKeys(webview, { key: "Enter" })).ok, true);
  assert.deepEqual(events, ["keyDown", "keyUp"]);
  assert.equal(style.left, "-100000px");
});

test("input cleanup preserves a pane activated during guest preparation", async () => {
  const style = { left: "-100000px", top: "0px", zIndex: "-1", pointerEvents: "none" };
  const dataset = { previewLayoutRevision: "1" };
  const webview = {
    style, dataset, focus: () => {},
    executeJavaScript: async () => {
      dataset.previewLayoutRevision = "2";
      Object.assign(style, { left: "280px", top: "70px", zIndex: "20", pointerEvents: "auto" });
      throw new Error("Guest detached during preparation");
    },
    sendInputEvent: () => {},
  } as unknown as PreviewWebview;
  const result = await handleKeys(webview, { key: "Enter" });
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /Guest detached/);
  assert.equal(style.left, "280px");
  assert.equal(style.top, "70px");
});
