import assert from "node:assert/strict";
import test from "node:test";
import type { NativeImage } from "electron";
import { captureGuestPage } from "../../../electron/preview-capture.js";

function stalledGuest() {
  let present: ((image: NativeImage) => void) | undefined;
  return {
    capturePage: () => new Promise<NativeImage>(() => {}),
    beginFrameSubscription(onlyDirty: boolean, callback: (image: NativeImage) => void) {
      assert.equal(onlyDirty, false);
      present = callback;
    },
    invalidate() {},
    isDestroyed: () => false,
    endFrameSubscription() { present = undefined; },
    get present() { return present; },
  };
}

test("a stalled capture can use a full guest frame and releases the subscription", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const guest = stalledGuest();
  const image = {} as NativeImage;
  const result = captureGuestPage(guest);
  t.mock.timers.tick(1000);
  guest.present!(image);
  assert.equal(await result, image);
  assert.equal(guest.present, undefined);
});

test("capture stops waiting for both sources at the original deadline", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const guest = stalledGuest();
  const result = captureGuestPage(guest);
  t.mock.timers.tick(8000);
  await assert.rejects(result, /Capture timed out after 8 seconds/);
  assert.equal(guest.present, undefined);
});

test("fast capture skips the frame subscription", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const guest = stalledGuest();
  const image = {} as NativeImage;
  guest.capturePage = async () => image;
  assert.equal(await captureGuestPage(guest), image);
  t.mock.timers.tick(8000);
  assert.equal(guest.present, undefined);
});

test("a late native capture releases the fallback subscription", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const guest = stalledGuest();
  const image = {} as NativeImage;
  guest.capturePage = () => new Promise(resolve => setTimeout(() => resolve(image), 1500));
  const result = captureGuestPage(guest);
  t.mock.timers.tick(1000);
  assert.ok(guest.present);
  t.mock.timers.tick(500);
  assert.equal(await result, image);
  assert.equal(guest.present, undefined);
});

test("subsequent tiles request fresh frames until the pending readback settles", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const guest = stalledGuest();
  const capture = t.mock.method(guest, "capturePage");
  const first = captureGuestPage(guest);
  t.mock.timers.tick(1000);
  guest.present!({} as NativeImage);
  await first;
  const next = captureGuestPage(guest);
  const tile = {} as NativeImage;
  guest.present!(tile);
  assert.equal(await next, tile);
  assert.equal(capture.mock.callCount(), 1);
});

test("a failed subscription still allows the native capture to finish", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const guest = stalledGuest();
  const image = {} as NativeImage;
  guest.beginFrameSubscription = () => { throw new Error("Unavailable"); };
  guest.capturePage = () => new Promise(resolve => setTimeout(() => resolve(image), 1200));
  const result = captureGuestPage(guest);
  t.mock.timers.tick(1200);
  assert.equal(await result, image);
});

test("destroyed guests receive no further frame calls", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const guest = stalledGuest();
  const result = captureGuestPage(guest);
  guest.isDestroyed = () => true;
  t.mock.timers.tick(1000);
  await assert.rejects(result, /unavailable/);
  assert.equal(guest.present, undefined);
});

test("overlapping readbacks share one subscription and both receive the frame", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const guest = stalledGuest();
  const begin = t.mock.method(guest, "beginFrameSubscription");
  const end = t.mock.method(guest, "endFrameSubscription");
  const image = {} as NativeImage;
  const first = captureGuestPage(guest);
  const second = captureGuestPage(guest);
  t.mock.timers.tick(1000);
  guest.present!(image);
  t.mock.timers.tick(7000);
  const outcomes = await Promise.allSettled([first, second]);
  assert.deepEqual(outcomes.map(r => r.status), ["fulfilled", "fulfilled"]);
  assert.deepEqual(await Promise.all([first, second]), [image, image]);
  assert.equal(begin.mock.callCount(), 1);
  assert.equal(end.mock.callCount(), 1);
});
