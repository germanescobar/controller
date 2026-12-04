import test from "node:test";
import assert from "node:assert/strict";
import {
  LEGACY_VISITED_AT_KEY,
  migrateLegacyRadarSeen,
  readLegacyVisitedAt,
} from "../legacy-radar-seen.ts";

function memoryStorage(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial));
  return {
    getItem: (key: string) => values.get(key) ?? null,
    removeItem: (key: string) => {
      values.delete(key);
    },
    has: (key: string) => values.has(key),
  };
}

test("readLegacyVisitedAt keeps only valid timestamps and reports a missing key as null", () => {
  assert.equal(readLegacyVisitedAt(memoryStorage()), null);
  const storage = memoryStorage({
    [LEGACY_VISITED_AT_KEY]: JSON.stringify({ a: "2026-12-01T00:00:00.000Z", b: "nope", c: 3 }),
  });
  assert.deepEqual(readLegacyVisitedAt(storage), { a: "2026-12-01T00:00:00.000Z" });
  assert.deepEqual(readLegacyVisitedAt(memoryStorage({ [LEGACY_VISITED_AT_KEY]: "{bad" })), {});
});

test("migrateLegacyRadarSeen posts the map once, then removes the key", async () => {
  const storage = memoryStorage({
    [LEGACY_VISITED_AT_KEY]: JSON.stringify({ s1: "2026-12-01T00:00:00.000Z" }),
  });
  const posts: Record<string, string>[] = [];
  await migrateLegacyRadarSeen(storage, async (seenAt) => {
    posts.push(seenAt);
  });
  assert.deepEqual(posts, [{ s1: "2026-12-01T00:00:00.000Z" }]);
  assert.equal(storage.has(LEGACY_VISITED_AT_KEY), false);
  let reposted = false;
  await migrateLegacyRadarSeen(storage, async () => {
    reposted = true;
  });
  assert.equal(reposted, false, "nothing left to import");
});

test("migrateLegacyRadarSeen keeps the key when the server rejects the import", async () => {
  const storage = memoryStorage({
    [LEGACY_VISITED_AT_KEY]: JSON.stringify({ s1: "2026-12-01T00:00:00.000Z" }),
  });
  await assert.rejects(
    migrateLegacyRadarSeen(storage, async () => {
      throw new Error("offline");
    }),
    /offline/
  );
  assert.equal(storage.has(LEGACY_VISITED_AT_KEY), true);
});

test("migrateLegacyRadarSeen drops an empty or corrupt map without a request", async () => {
  const storage = memoryStorage({ [LEGACY_VISITED_AT_KEY]: "{bad" });
  let posted = false;
  await migrateLegacyRadarSeen(storage, async () => {
    posted = true;
  });
  assert.equal(posted, false);
  assert.equal(storage.has(LEGACY_VISITED_AT_KEY), false);
});
