import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { assertSafeId, orchestratorHome } from "./paths.js";

export interface CodexApprovalGrants {
  load(threadId: string): Promise<Set<string>>;
  remember(threadId: string, fingerprint: string): Promise<void>;
}

/* Each grant is an atomic directory marker. Independent markers avoid a
 * read/modify/write race when different Controller instances share a home.
 * Only hashes are stored, so commands and environment values are not copied. */
export const codexApprovalGrants: CodexApprovalGrants = {
  async load(threadId) {
    try {
      const entries = await fs.readdir(grantsDirectory(threadId), { withFileTypes: true });
      return new Set(entries.filter(e => e.isDirectory() && /^[a-f0-9]{64}$/.test(e.name)).map(e => e.name));
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return new Set();
      throw error;
    }
  },
  async remember(threadId, fingerprint) {
    if (!/^[a-f0-9]{64}$/.test(fingerprint)) throw new Error("Invalid Codex approval fingerprint");
    await fs.mkdir(path.join(grantsDirectory(threadId), fingerprint), { recursive: true, mode: 0o700 });
  },
};

/* Exclude only request/turn identity and timing. Keep all policy/context fields,
 * including unknown protocol additions, so a broader request cannot match an
 * older grant. Commands require an exact match; file grants require an explicit
 * root. Without a root the protocol supplies no file scope we can safely reuse. */
export function approvalFingerprint(
  kind: "command" | "fileChange",
  params: Record<string, unknown>,
  cwd: string,
  env: Record<string, string>
): string | undefined {
  if (kind === "command" && (typeof params.command !== "string" || !params.command.trim())) return;
  if (kind === "fileChange" && (typeof params.grantRoot !== "string" || !path.isAbsolute(params.grantRoot))) return;
  const context = Object.fromEntries(Object.entries(params).filter(([key]) =>
    !["threadId", "turnId", "itemId", "approvalId", "startedAtMs"].includes(key)
  ));
  // Session/task ids appear after the first turn, and the serving process's
  // URL can change on handoff. These route to the same thread in this store;
  // preserve all execution environment values (including PATH) in the scope.
  const commandEnv = Object.fromEntries(Object.entries(env).filter(([key]) =>
    !["CONTROLLER_SESSION_ID", "CONTROLLER_TASK_ID", "CONTROLLER_SERVER_URL", "CONTROLLER_TASK_COMMENT_LAUNCH_TOKEN"].includes(key)
  ));
  return createHash("sha256").update(JSON.stringify(canonicalize({ kind, cwd, env: commandEnv, context }))).digest("hex");
}

function grantsDirectory(threadId: string): string {
  assertSafeId(threadId, "Codex thread");
  return path.join(orchestratorHome(), "codex-approval-grants", threadId);
}

/* Approval payloads are external JSON. Recursively sort their keys so object
 * insertion order cannot change the identity of an otherwise identical grant. */
function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b))
      .map(([key, item]) => [key, canonicalize(item)]));
  }
  return value;
}
