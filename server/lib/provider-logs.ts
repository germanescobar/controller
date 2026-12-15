import { lstat, readdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { isSafeId } from "./paths.js";
import { readMeasurements, type Measurement } from "./provider-usage.js";
import type { SessionHeader } from "./sessions.js";

/** Build filename indexes lazily once per report. Only open matching threads. */
export function providerLogs(start: number, end: number) {
  let codex: Map<string, string[]> | undefined;
  let claude: Map<string, string[]> | undefined;
  return async (session: SessionHeader, worktrees: string[], requests: Map<string, Measurement>) => {
    const thread = session.providerThreadId || session.id;
    if (typeof thread !== "string" || !isSafeId(thread)) return;
    const provider = session.provider;
    const paths = new Set<string>();
    try {
      if (provider === "anita") {
        for (const tree of worktrees) {
          paths.add(path.join(tree, ".anita", "events", thread + ".jsonl"));
        }
      } else if (provider === "codex") {
        codex ??= await indexLogs(path.join(home(process.env.CODEX_HOME, ".codex"), "sessions"), 3);
        for (const file of codex.get(thread) ?? []) paths.add(file);
      } else if (provider === "claude") {
        claude ??= await indexLogs(path.join(home(process.env.CLAUDE_CONFIG_DIR, ".claude"), "projects"), 1);
        for (const file of claude.get(thread) ?? []) paths.add(file);
      } else {
        return;
      }
      const files: string[] = [];
      let recent = false;
      for (const file of paths) {
        const info = await lstat(file).catch(ignoreAbsent);
        if (!info?.isFile() || !info.size) continue;
        files.push(file);
        if (info.mtimeMs >= start) recent = true;
      }
      if (!recent) return;
      await readMeasurements(files, provider, thread, session.model?.trim() || null, end, requests);
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      ignoreAbsent(error);
      return;
    }
  };
}

function home(override: string | undefined, fallback: string) {
  const root = override?.trim() || path.join(os.homedir(), fallback);
  return root.startsWith("~/") ? path.join(os.homedir(), root.slice(2)) : root;
}

async function indexLogs(root: string, depth: number) {
  const index = new Map<string, string[]>();
  async function visit(dir: string, remaining: number) {
    const entries = await readdir(dir, { withFileTypes: true }).catch(ignoreAbsent);
    for (const entry of entries ?? []) {
      const file = path.join(dir, entry.name);
      if (remaining > 0) {
        if (entry.isDirectory()) await visit(file, remaining - 1);
      } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        // Codex uses rollout-YYYY-MM-DDTHH-mm-ss-<thread>.jsonl.
        const id = entry.name.slice(0, -6).replace(/^rollout-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-/, "");
        const files = index.get(id) ?? [];
        files.push(file);
        index.set(id, files);
      }
    }
  }
  await visit(root, depth);
  return index;
}

function ignoreAbsent(error: NodeJS.ErrnoException) {
  if (!["ENOENT", "ENOTDIR", "EACCES", "EPERM"].includes(error.code ?? "")) throw error;
  return undefined;
}
