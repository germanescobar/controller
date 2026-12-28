import type { WebContents, NativeImage } from "electron";

interface CaptureGuest extends Pick<WebContents, "capturePage" | "endFrameSubscription" | "invalidate" | "isDestroyed"> {
  beginFrameSubscription(onlyDirty: boolean, callback: (image: NativeImage) => void): void;
}

// Electron cannot cancel a pending capture. Avoid queuing more readbacks
// behind it, particularly when stitching multiple tiles of the same page.
const pending = new WeakSet<CaptureGuest>();

// WebContents has one frame subscription slot. Concurrent IPC callers for the
// same guest share its current readback until subscription cleanup completes.
const active = new WeakMap<CaptureGuest, Promise<NativeImage>>();

export function captureGuestPage(guest: CaptureGuest): Promise<NativeImage> {
  const current = active.get(guest);
  if (current) return current;
  const capture = readGuestFrame(guest).finally(() => active.delete(guest));
  active.set(guest, capture);
  return capture;
}

async function readGuestFrame(guest: CaptureGuest): Promise<NativeImage> {
  let deadline: ReturnType<typeof setTimeout> | undefined;
  let fallback: ReturnType<typeof setTimeout> | undefined;
  let subscribed = false;
  try {
    return await new Promise<NativeImage>((resolve, reject) => {
      deadline = setTimeout(() => reject(new Error("Capture timed out after 8 seconds")), 8_000);
      // On macOS an idle guest can keep presenting frames while capturePage
      // never resolves. Subscribe only on a slow capture and request a repaint.
      // Full-page stitching needs the whole guest, not just the dirty rectangle.
      const requestFrame = () => {
        if (guest.isDestroyed()) return reject(new Error("Preview guest is unavailable"));
        try {
          guest.beginFrameSubscription(false, resolve);
          subscribed = true;
          guest.invalidate();
        } catch (error) {
          if (!fallback) reject(error);
        }
      };
      if (pending.has(guest)) return requestFrame();

      fallback = setTimeout(requestFrame, 1_000);
      const capture = guest.capturePage();
      pending.add(guest);
      capture.finally(() => pending.delete(guest)).then(resolve, reject);
    });
  } finally {
    clearTimeout(deadline);
    clearTimeout(fallback);
    if (subscribed && !guest.isDestroyed()) guest.endFrameSubscription();
  }
}
