import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { check } from "proper-lockfile";
import { projectStoreDirName } from "./paths.js";

/*
 * Move a Controller home to a new location without orphaning linked
 * checkouts or their history (issue #564).
 *
 * A bare `mv` of the home breaks three path-keyed things:
 *
 *   1. Git backlinks. Each linked worktree under `<home>/worktrees/` is
 *      recorded in its main repository's `.git/worktrees/<name>/gitdir`
 *      by absolute path, so after a move Git marks it prunable.
 *   2. Registry paths. `worktrees.json`, session headers
 *      (`workingDirectory`), and similar records store absolute paths.
 *   3. Store keys. Sessions, events, attachments, and schedules live in
 *      `<home>/projects/<basename>-<sha256(path)[0:16]>/`, so a checkout
 *      whose path changes gets a fresh, empty store.
 *
 * The migration renames the home (same filesystem, so it is atomic and
 * needs no extra disk), re-keys the stores of checkouts that moved,
 * rewrites path-valued strings in Controller's JSON records, and runs
 * `git worktree repair` for every linked checkout. Before mutating anything
 * it copies each file it will rewrite, plus every Git backlink it will
 * touch, into a backup directory outside both homes and writes a
 * manifest. `rollbackControllerHome` replays that manifest in reverse, and
 * a failure mid-migration rolls back automatically.
 *
 * Event logs (`events/*.jsonl`) and attachments are history and are never
 * rewritten; they move with their store.
 */

const execFileAsync = promisify(execFile);
const LEASE_STALE_MS = 30_000;
const MANIFEST_FILE = "manifest.json";
const FILES_DIR = "files";

export interface StoreRename {
  /** Checkout path before the move. */
  checkoutPath: string;
  /** Store directory name under `projects/` before the move. */
  from: string;
  /** Store directory name under `projects/` after the move. */
  to: string;
}

export interface RewrittenFile {
  /** Path relative to the home, in the post-migration layout. */
  path: string;
  /** sha256 of the rewritten content, used to detect later edits. */
  afterSha256: string;
}

export interface LinkedCheckout {
  /** Checkout path relative to the home (identical before and after). */
  relativePath: string;
  /** Original contents of `<checkout>/.git`. */
  dotGit: string;
  /** Main repository's per-worktree admin directory (outside the home). */
  adminDir: string;
  /** Original contents of `<adminDir>/gitdir`, or null when absent. */
  gitdir: string | null;
}

export interface HomeMigrationManifest {
  version: 1;
  from: string;
  to: string;
  createdAt: string;
  status: "applying" | "applied" | "failed" | "rolled-back";
  storeRenames: StoreRename[];
  rewrittenFiles: RewrittenFile[];
  linkedCheckouts: LinkedCheckout[];
  warnings: string[];
  error?: string;
}

export interface HomeMigrationPlan {
  from: string;
  to: string;
  backupDir: string;
  storeRenames: StoreRename[];
  rewrittenFiles: { path: string; original: string; rewritten: string }[];
  linkedCheckouts: LinkedCheckout[];
  warnings: string[];
}

/** Runs `git <args>` in `cwd`; injectable so tests can force failures. */
export type GitRunner = (args: string[], cwd: string) => Promise<void>;

export interface HomeMigrationOptions {
  from: string;
  to: string;
  /** Defaults to `<from>.home-migration-<timestamp>` next to the old home. */
  backupDir?: string;
  dryRun?: boolean;
  git?: GitRunner;
  now?: () => Date;
}

export interface HomeMigrationResult {
  plan: HomeMigrationPlan;
  manifest: HomeMigrationManifest | null;
}

export class HomeMigrationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HomeMigrationError";
  }
}

const defaultGit: GitRunner = async (args, cwd) => {
  await execFileAsync("git", args, { cwd });
};

/** Build the migration plan without changing anything on disk. */
export async function planHomeMigration(options: HomeMigrationOptions): Promise<HomeMigrationPlan> {
  const from = path.resolve(options.from);
  const to = path.resolve(options.to);
  const stamp = (options.now?.() ?? new Date()).toISOString().replace(/[:.]/g, "-");
  const backupDir = path.resolve(options.backupDir ?? `${from}.home-migration-${stamp}`);

  if (!(await isDirectory(from))) {
    throw new HomeMigrationError(`Source home does not exist or is not a directory: ${from}`);
  }
  if (await exists(to)) {
    throw new HomeMigrationError(`Destination already exists; refusing to merge homes: ${to}`);
  }
  if (from === to || isInside(to, from) || isInside(from, to)) {
    throw new HomeMigrationError("Source and destination homes must not contain each other.");
  }
  if (isInside(backupDir, from) || isInside(backupDir, to) || backupDir === from || backupDir === to) {
    throw new HomeMigrationError("Backup directory must live outside both homes.");
  }
  if (await exists(backupDir)) {
    throw new HomeMigrationError(`Backup directory already exists: ${backupDir}`);
  }

  const warnings: string[] = [];
  const mapPath = (value: string) => remapPath(value, from, to);

  // Checkout paths that live under the old home, from every source that
  // records them: the registry, the worktree tree on disk, and session
  // headers (which may outlive a registry entry).
  const registry = await readJson(path.join(from, "worktrees.json"));
  const candidates = new Set<string>();
  if (Array.isArray(registry)) {
    for (const entry of registry) {
      if (entry && typeof entry.path === "string") candidates.add(path.resolve(entry.path));
    }
  }
  const projects = await readJson(path.join(from, "projects.json"));
  if (Array.isArray(projects)) {
    for (const project of projects) {
      if (project && typeof project.path === "string") candidates.add(path.resolve(project.path));
    }
  }
  for (const projectDir of await listDirs(path.join(from, "worktrees"))) {
    for (const name of await listDirs(projectDir)) candidates.add(name);
  }

  const storesRoot = path.join(from, "projects");
  const storeNames = (await listDirs(storesRoot)).map((dir) => path.basename(dir));
  for (const storeName of storeNames) {
    for (const file of await listFiles(path.join(storesRoot, storeName, "sessions"))) {
      const session = await readJson(file);
      if (session && typeof session.workingDirectory === "string") {
        candidates.add(path.resolve(session.workingDirectory));
      }
    }
  }

  const storeRenames: StoreRename[] = [];
  const renamedStore = new Map<string, string>();
  for (const checkoutPath of candidates) {
    if (!isInside(checkoutPath, from)) continue;
    const oldName = projectStoreDirName(checkoutPath);
    if (!storeNames.includes(oldName) || renamedStore.has(oldName)) continue;
    const newName = projectStoreDirName(mapPath(checkoutPath));
    if (storeNames.includes(newName)) {
      throw new HomeMigrationError(
        `Both projects/${oldName} and projects/${newName} exist for ${checkoutPath}; merge them manually first.`
      );
    }
    storeRenames.push({ checkoutPath, from: oldName, to: newName });
    renamedStore.set(oldName, newName);
  }
  storeRenames.sort((a, b) => a.from.localeCompare(b.from));

  // Controller-owned JSON records. Event logs, attachment payloads, and
  // lock directories are deliberately excluded; attachment metadata is
  // included because readers serve the absolute `path` it records.
  const jsonFiles: string[] = [];
  jsonFiles.push(...(await listFiles(from)).filter(isJsonRecord));
  for (const dir of ["tasks", "queues", "goals", "session-collisions"]) {
    jsonFiles.push(...(await walkFiles(path.join(from, dir))).filter(isJsonRecord));
  }
  for (const storeName of storeNames) {
    const store = path.join(storesRoot, storeName);
    jsonFiles.push(...(await listFiles(store)).filter(isJsonRecord));
    for (const dir of ["sessions", "schedules"]) {
      jsonFiles.push(...(await walkFiles(path.join(store, dir))).filter(isJsonRecord));
    }
    // Only the metadata sidecar: payloads are user files, even when `.json`.
    for (const attachmentDir of await listDirs(path.join(store, "attachments"))) {
      const metadata = path.join(attachmentDir, "metadata.json");
      if (await isFile(metadata)) jsonFiles.push(metadata);
    }
  }

  // Paths into a re-keyed store must follow the store rename as well as the
  // home move (e.g. attachment metadata `path`).
  const mapRecordPath = (value: string) => {
    const moved = mapPath(value);
    if (moved === value) return value;
    const relative = path.relative(to, moved);
    return path.join(to, relocate(relative, renamedStore));
  };

  const rewrittenFiles: HomeMigrationPlan["rewrittenFiles"] = [];
  for (const file of jsonFiles) {
    const original = await fs.readFile(file, "utf-8");
    let parsed: unknown;
    try {
      parsed = JSON.parse(original);
    } catch {
      warnings.push(`Skipped unreadable JSON: ${path.relative(from, file)}`);
      continue;
    }
    const { value, changed } = rewriteStrings(parsed, mapRecordPath);
    if (!changed) continue;
    const trailing = original.endsWith("\n") ? "\n" : "";
    const indent = /^[[{]\s*\n(\s+)/.exec(original)?.[1] ?? "";
    const rewritten = JSON.stringify(value, null, indent.length > 0 ? indent : undefined) + trailing;
    rewrittenFiles.push({ path: relocate(path.relative(from, file), renamedStore), original, rewritten });
  }

  // Layouts where both ends of a Git worktree link move with the home (a
  // main repository inside it) are refused rather than half-repaired: the
  // move would break links in both directions.
  const unsupported: string[] = [];
  const linkedCheckouts: LinkedCheckout[] = [];
  for (const checkoutPath of [...candidates].sort()) {
    if (!isInside(checkoutPath, from)) continue;
    const dotGitPath = path.join(checkoutPath, ".git");
    let stat;
    try {
      stat = await fs.lstat(dotGitPath);
    } catch {
      continue; // Checkout is gone; nothing for Git to repair.
    }
    if (stat.isDirectory()) {
      // A standalone repository moves safely; one with linked worktrees
      // records their paths, and they record its path.
      if ((await listDirs(path.join(dotGitPath, "worktrees"))).length > 0) {
        unsupported.push(`${checkoutPath} is a main repository with linked worktrees`);
      }
      continue;
    }
    const dotGit = await fs.readFile(dotGitPath, "utf-8");
    const match = /^gitdir:\s*(.+)$/m.exec(dotGit);
    if (!match) {
      warnings.push(`Unrecognized .git file in ${path.relative(from, checkoutPath)}`);
      continue;
    }
    const adminDir = path.resolve(checkoutPath, match[1].trim());
    if (isInside(adminDir, from)) {
      unsupported.push(`${checkoutPath} is linked to a repository inside the home`);
      continue;
    }
    if (!(await isDirectory(adminDir))) {
      warnings.push(
        `${path.relative(from, checkoutPath)} has no Git admin directory (${adminDir}); ` +
          "its main repository was removed or moved, so it was not repaired."
      );
      continue;
    }
    // Initialized submodules of a linked checkout keep their Git data under
    // the admin dir and point at it by relative path from inside the
    // checkout, so a move to a different depth breaks them (Git's own
    // `worktree move` refuses this layout too).
    if ((await listDirs(path.join(adminDir, "modules"))).length > 0) {
      unsupported.push(`${checkoutPath} has initialized submodules`);
      continue;
    }
    let gitdir: string | null = null;
    try {
      gitdir = await fs.readFile(path.join(adminDir, "gitdir"), "utf-8");
    } catch {
      gitdir = null;
    }
    linkedCheckouts.push({ relativePath: path.relative(from, checkoutPath), dotGit, adminDir, gitdir });
  }

  if (unsupported.length > 0) {
    throw new HomeMigrationError(
      "This home contains Git checkouts whose links would break if moved:\n" +
        unsupported.map((line) => `  - ${line}`).join("\n") +
        `\nNothing was changed. Keep the existing home with CONTROLLER_HOME=${from} instead (see README).`
    );
  }

  return { from, to, backupDir, storeRenames, rewrittenFiles, linkedCheckouts, warnings };
}

/**
 * Move the Controller home from `options.from` to `options.to`, preserving
 * linked checkouts, sessions, and schedules. Refuses while a Controller
 * server or agent run is live on the source home. On failure every applied
 * step is reverted before the error is rethrown.
 */
export async function migrateControllerHome(options: HomeMigrationOptions): Promise<HomeMigrationResult> {
  const plan = await planHomeMigration(options);
  if (options.dryRun) return { plan, manifest: null };

  await assertHomeIdle(plan.from);
  const git = options.git ?? defaultGit;
  const manifest: HomeMigrationManifest = {
    version: 1,
    from: plan.from,
    to: plan.to,
    createdAt: (options.now?.() ?? new Date()).toISOString(),
    status: "applying",
    storeRenames: plan.storeRenames,
    rewrittenFiles: plan.rewrittenFiles.map((file) => ({ path: file.path, afterSha256: sha256(file.rewritten) })),
    linkedCheckouts: plan.linkedCheckouts,
    warnings: [...plan.warnings],
  };

  // Backup first: originals of every file the migration rewrites.
  await fs.mkdir(path.join(plan.backupDir, FILES_DIR), { recursive: true });
  for (const file of plan.rewrittenFiles) {
    const target = path.join(plan.backupDir, FILES_DIR, file.path);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, file.original, { mode: 0o600 });
  }
  await writeManifest(plan.backupDir, manifest);

  try {
    await fs.mkdir(path.dirname(plan.to), { recursive: true });
    try {
      await fs.rename(plan.from, plan.to);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EXDEV") {
        throw new HomeMigrationError(
          "Source and destination are on different filesystems. Keep the existing home with " +
            `CONTROLLER_HOME=${plan.from} instead (see README).`
        );
      }
      throw error;
    }
    for (const rename of plan.storeRenames) {
      await fs.rename(path.join(plan.to, "projects", rename.from), path.join(plan.to, "projects", rename.to));
    }
    for (const file of plan.rewrittenFiles) {
      await writeFileAtomic(path.join(plan.to, file.path), file.rewritten);
    }
    for (const checkout of plan.linkedCheckouts) {
      const checkoutPath = path.join(plan.to, checkout.relativePath);
      await git(["worktree", "repair"], checkoutPath);
      await assertBacklink(checkout.adminDir, checkoutPath);
    }
  } catch (error) {
    manifest.status = "failed";
    manifest.error = error instanceof Error ? error.message : String(error);
    await writeManifest(plan.backupDir, manifest);
    await rollbackControllerHome(plan.backupDir, { force: true });
    throw error;
  }

  manifest.status = "applied";
  await writeManifest(plan.backupDir, manifest);
  return { plan, manifest };
}

export interface RollbackOptions {
  /** Roll back even if migrated files changed after the migration. */
  force?: boolean;
}

/**
 * Restore the home described by the manifest in `backupDir` to its
 * pre-migration location and contents. Every step tolerates having been
 * partially applied, so this also cleans up after an interrupted migration.
 */
export async function rollbackControllerHome(
  backupDir: string,
  options: RollbackOptions = {}
): Promise<HomeMigrationManifest> {
  const manifestPath = path.join(backupDir, MANIFEST_FILE);
  const manifest = (await readJson(manifestPath)) as HomeMigrationManifest | null;
  if (!manifest || manifest.version !== 1) {
    throw new HomeMigrationError(`No migration manifest found at ${manifestPath}`);
  }
  if (manifest.status === "rolled-back") return manifest;

  const toExists = await exists(manifest.to);
  const fromExists = await exists(manifest.from);
  if (toExists && fromExists) {
    throw new HomeMigrationError(
      `Both ${manifest.from} and ${manifest.to} exist; resolve manually before rolling back.`
    );
  }
  const root = toExists ? manifest.to : manifest.from;
  if (!toExists && !fromExists) {
    throw new HomeMigrationError(`Neither ${manifest.from} nor ${manifest.to} exists.`);
  }
  if (toExists) await assertHomeIdle(manifest.to);

  if (!options.force) {
    const edited: string[] = [];
    for (const file of manifest.rewrittenFiles) {
      try {
        const current = await fs.readFile(path.join(root, file.path), "utf-8");
        if (sha256(current) !== file.afterSha256) edited.push(file.path);
      } catch {
        edited.push(file.path);
      }
    }
    if (edited.length > 0) {
      throw new HomeMigrationError(
        `These files changed or were deleted after the migration and would be overwritten: ${edited.join(", ")}. ` +
          "Re-run with --force to restore them anyway."
      );
    }
  }

  // Git backlinks: restore the checkout's `.git` file and the main
  // repository's `gitdir` exactly as they were.
  for (const checkout of manifest.linkedCheckouts) {
    const dotGitPath = path.join(root, checkout.relativePath, ".git");
    if (await exists(dotGitPath)) await restoreText(dotGitPath, checkout.dotGit);
    const gitdirPath = path.join(checkout.adminDir, "gitdir");
    if (checkout.gitdir !== null && (await isDirectory(checkout.adminDir))) {
      await restoreText(gitdirPath, checkout.gitdir);
    }
  }

  for (const file of manifest.rewrittenFiles) {
    const original = await fs.readFile(path.join(backupDir, FILES_DIR, file.path), "utf-8");
    const target = path.join(root, file.path);
    // Files inside a store that was never renamed still sit at the old
    // store path with original content. Anything else is restored, even if
    // it was deleted after the migration.
    const store = storeDirOf(file.path);
    if (store && !(await exists(path.join(root, store)))) continue;
    await fs.mkdir(path.dirname(target), { recursive: true });
    await restoreText(target, original);
  }

  for (const rename of [...manifest.storeRenames].reverse()) {
    const renamed = path.join(root, "projects", rename.to);
    const original = path.join(root, "projects", rename.from);
    if ((await exists(renamed)) && !(await exists(original))) await fs.rename(renamed, original);
  }

  if (toExists) await fs.rename(manifest.to, manifest.from);

  manifest.status = "rolled-back";
  await writeManifest(backupDir, manifest);
  return manifest;
}

/** Refuse while a Controller server or an agent run holds a live lease. */
export async function assertHomeIdle(home: string): Promise<void> {
  const ownerLock = path.join(home, ".shared-loop-owner.lock");
  if (await exists(ownerLock)) {
    if (await check(home, { lockfilePath: ownerLock, stale: LEASE_STALE_MS })) {
      throw new HomeMigrationError(`A Controller server is running on ${home}; quit Controller first.`);
    }
  }
  for (const worktreeDir of await listDirs(path.join(home, "queues", "worktrees"))) {
    for (const entry of await fs.readdir(worktreeDir)) {
      if (!entry.endsWith(".lock")) continue;
      const lockfilePath = path.join(worktreeDir, entry);
      if (await check(lockfilePath, { lockfilePath, realpath: false, stale: LEASE_STALE_MS })) {
        throw new HomeMigrationError(`An agent run is active in ${home}; wait for it to finish first.`);
      }
    }
  }
}

/** Map `value` from under `from` to the same relative location under `to`. */
export function remapPath(value: string, from: string, to: string): string {
  if (value === from) return to;
  if (value.startsWith(from + path.sep)) return to + value.slice(from.length);
  return value;
}

function rewriteStrings(value: unknown, map: (value: string) => string): { value: unknown; changed: boolean } {
  if (typeof value === "string") {
    const next = map(value);
    return { value: next, changed: next !== value };
  }
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((item) => {
      const result = rewriteStrings(item, map);
      changed ||= result.changed;
      return result.value;
    });
    return { value: next, changed };
  }
  if (value && typeof value === "object") {
    let changed = false;
    const next: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      const result = rewriteStrings(item, map);
      changed ||= result.changed;
      next[key] = result.value;
    }
    return { value: next, changed };
  }
  return { value, changed: false };
}

/** `projects/<store>` for a home-relative path inside a store, else null. */
function storeDirOf(relative: string): string | null {
  const parts = relative.split(path.sep);
  return parts[0] === "projects" && parts.length > 2 ? path.join(parts[0], parts[1]) : null;
}

/** Apply store renames to a home-relative path (`projects/<store>/…`). */
function relocate(relative: string, renamedStore: Map<string, string>): string {
  const parts = relative.split(path.sep);
  if (parts[0] === "projects" && parts.length > 1) {
    const renamed = renamedStore.get(parts[1]);
    if (renamed) parts[1] = renamed;
  }
  return parts.join(path.sep);
}

async function assertBacklink(adminDir: string, checkoutPath: string): Promise<void> {
  const recorded = (await fs.readFile(path.join(adminDir, "gitdir"), "utf-8")).trim();
  const actual = await fs.realpath(path.join(checkoutPath, ".git"));
  let resolved: string;
  try {
    resolved = await fs.realpath(path.resolve(adminDir, recorded));
  } catch {
    resolved = recorded;
  }
  if (resolved !== actual) {
    throw new HomeMigrationError(
      `git worktree repair left ${adminDir} pointing at ${recorded}, not ${actual}.`
    );
  }
}

function isJsonRecord(file: string): boolean {
  const name = path.basename(file);
  return (name.endsWith(".json") || name.endsWith(".json.bak")) && !name.includes(".tmp-");
}

function isInside(child: string, parent: string): boolean {
  const relative = path.relative(parent, child);
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

async function writeManifest(backupDir: string, manifest: HomeMigrationManifest): Promise<void> {
  await writeFileAtomic(path.join(backupDir, MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`);
}

async function restoreText(file: string, content: string): Promise<void> {
  let current: string | null = null;
  try {
    current = await fs.readFile(file, "utf-8");
  } catch {
    current = null;
  }
  if (current !== content) await writeFileAtomic(file, content);
}

async function writeFileAtomic(file: string, content: string): Promise<void> {
  let mode = 0o600;
  try {
    mode = (await fs.stat(file)).mode & 0o777;
  } catch {
    // New file: keep the private default.
  }
  const tmp = `${file}.migrate-${process.pid}-${Date.now()}`;
  await fs.writeFile(tmp, content, { mode });
  await fs.rename(tmp, file);
}

async function readJson(file: string): Promise<any> {
  try {
    return JSON.parse(await fs.readFile(file, "utf-8"));
  } catch {
    return null;
  }
}

async function exists(target: string): Promise<boolean> {
  try {
    await fs.lstat(target);
    return true;
  } catch {
    return false;
  }
}

async function isFile(target: string): Promise<boolean> {
  try {
    return (await fs.stat(target)).isFile();
  } catch {
    return false;
  }
}

async function isDirectory(target: string): Promise<boolean> {
  try {
    return (await fs.stat(target)).isDirectory();
  } catch {
    return false;
  }
}

async function listDirs(dir: string): Promise<string[]> {
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    return entries.filter((entry) => entry.isDirectory()).map((entry) => path.join(dir, entry.name)).sort();
  } catch {
    return [];
  }
}

async function listFiles(dir: string): Promise<string[]> {
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    return entries.filter((entry) => entry.isFile()).map((entry) => path.join(dir, entry.name)).sort();
  } catch {
    return [];
  }
}

async function walkFiles(dir: string): Promise<string[]> {
  const files = await listFiles(dir);
  for (const child of await listDirs(dir)) {
    if (child.endsWith(".lock")) continue;
    files.push(...(await walkFiles(child)));
  }
  return files;
}
