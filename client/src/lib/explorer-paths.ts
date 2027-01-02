// Paths are canonical absolute paths returned by the macOS/Linux file API.
export function includesPath(root: string | null, path?: string | null): boolean {
  return !!root && !!path && (path === root || path.startsWith(root + "/"));
}

export function remapPath(path: string, root: string, replacement?: string): string | null {
  if (!includesPath(root, path)) return path;
  return replacement ? replacement + path.slice(root.length) : null;
}

// After a partial delete, check just the open file and recent descendants.
// Listing their parents avoids loading file contents or walking the subtree.
export async function removedExplorerPaths(
  root: string,
  active: string | undefined,
  recent: readonly string[],
  list: (parent: string) => Promise<readonly { path: string; type: string }[]>,
): Promise<Set<string>> {
  const candidates = new Set(recent);
  if (active) candidates.add(active);
  const byParent = new Map<string, string[]>();
  for (const path of candidates) {
    if (!includesPath(root, path)) continue;
    const parent = path.slice(0, path.lastIndexOf("/"));
    const paths = byParent.get(parent) ?? [];
    paths.push(path);
    byParent.set(parent, paths);
  }
  const removed = new Set<string>();
  await Promise.all([...byParent].map(async ([parent, paths]) => {
    // Missing folders are returned as empty. A failed read is inconclusive,
    // so preserve the editor and draft instead of assuming deletion.
    const entries = await list(parent).catch(() => null);
    if (!entries) return;
    for (const path of paths) {
      if (!entries.some(entry => entry.type === "file" && entry.path === path)) removed.add(path);
    }
  }));
  return removed;
}
