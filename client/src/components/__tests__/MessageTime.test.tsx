import test from "node:test";
import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import { MessageTime } from "../MessageTime.tsx";

test("live and saved times use the viewer's local midnight and locale", (t) => {
  const now = new Date(2026, 0, 1, 0, 1);
  t.mock.timers.enable({ apis: ["Date"], now });
  const before = new Date(2025, 11, 31, 23, 59);
  for (const date of [before, now]) {
    const iso = date.toISOString();
    const live = renderToStaticMarkup(<MessageTime timestamp={date.getTime()} />);
    assert.equal(renderToStaticMarkup(<MessageTime timestamp={iso} />), live);
    const full = date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
    const short = date.toLocaleTimeString(undefined, { timeStyle: "short" });
    assert.ok(live.includes(`dateTime="${iso}"`));
    assert.ok(live.includes(`aria-label="${full}"`));
    assert.ok(live.endsWith(`>${date === now ? short : full}</time>`));
  }
});

test("malformed timestamps render no time", () => {
  assert.equal(renderToStaticMarkup(<MessageTime timestamp="invalid" />), "");
});

test("an emulated steer waits for its saved time across local midnight", (t) => {
  const stop = new Date(2026, 11, 23, 23, 59, 59);
  t.mock.timers.enable({ apis: ["Date"], now: stop });
  const render = (timestamp?: string) => renderToStaticMarkup(<MessageTime user timestamp={timestamp} />);
  assert.equal(render(), "");
  t.mock.timers.tick(2000);
  assert.equal(render(), "");
  const saved = new Date();
  const live = render(saved.toISOString());
  assert.ok(live.endsWith(`>${saved.toLocaleTimeString(undefined, { timeStyle: "short" })}</time>`));
  t.mock.timers.tick(60_000);
  assert.equal(render(saved.toISOString()), live);
});
