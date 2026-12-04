/*
 * One-time hand-off of the old radar "handled" timestamps to the server.
 *
 * Radar kept them in localStorage (`controller.focus.visitedAt`, a
 * `{ [sessionId]: iso }` map), so the server-side backfill could not see
 * them. Each client posts its map once; the server stamps `lastSeenAt` on
 * tasks that have none. The key is removed only after a successful post,
 * so a failed attempt retries on the next load.
 */

export const LEGACY_VISITED_AT_KEY = "controller.focus.visitedAt";

/** Parse the legacy map, keeping only valid ISO timestamps. */
export function readLegacyVisitedAt(storage: Pick<Storage, "getItem">): Record<string, string> | null {
  let raw: string | null;
  try {
    raw = storage.getItem(LEGACY_VISITED_AT_KEY);
  } catch {
    return null;
  }
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  const result: Record<string, string> = {};
  for (const [sessionId, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof value === "string" && !Number.isNaN(Date.parse(value))) result[sessionId] = value;
  }
  return result;
}

/**
 * Post the legacy map (if any) and drop the key once the server accepted
 * it. A corrupt or empty map is dropped without a request.
 */
export async function migrateLegacyRadarSeen(
  storage: Pick<Storage, "getItem" | "removeItem">,
  post: (seenAt: Record<string, string>) => Promise<unknown>
): Promise<void> {
  const seenAt = readLegacyVisitedAt(storage);
  if (seenAt === null) return;
  if (Object.keys(seenAt).length > 0) await post(seenAt);
  try {
    storage.removeItem(LEGACY_VISITED_AT_KEY);
  } catch {
    // Storage can be unavailable (private mode); the server import is
    // idempotent, so a repeat post on the next load is harmless.
  }
}
