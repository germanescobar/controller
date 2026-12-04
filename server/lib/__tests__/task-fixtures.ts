import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { projectStoreDir } from "../paths.js";
import { invalidateWorktreeCache } from "../worktrees.js";

/*
 * On-disk fixtures for the task tests: a temp `CONTROLLER_HOME` holding a
 * project, its worktree registry, per-worktree session files, transcripts,
 * and legacy radar sidecars — the same layout the server reads in
 * production.
 */

export interface FixtureWorktree {
  id: string;
  name: string;
  isMain: boolean;
  presence?: "active" | "removed";
}

export interface FixtureSession {
  id: string;
  title?: string;
  createdAt: string;
  lastActiveAt?: string;
  parentId?: string;
  status?: string;
  firstMessage?: string;
}

export interface Fixture {
  home: string;
  projectId: string;
  worktreePath(worktreeId: string): string;
}

export async function withTaskFixture(
  worktrees: FixtureWorktree[],
  run: (fixture: Fixture) => Promise<void>
): Promise<void> {
  const home = mkdtempSync(path.join(os.tmpdir(), "tasks-test-"));
  const original = process.env.CONTROLLER_HOME;
  process.env.CONTROLLER_HOME = home;
  invalidateWorktreeCache();
  const projectId = "project-1";
  const projectPath = path.join(home, "repo");
  mkdirSync(projectPath, { recursive: true });
  const pathOf = (worktree: FixtureWorktree) =>
    worktree.isMain ? projectPath : path.join(home, "worktrees", projectId, worktree.name);
  writeFileSync(
    path.join(home, "projects.json"),
    JSON.stringify([{ id: projectId, name: "Demo", path: projectPath, createdAt: "2026-01-01T00:00:00.000Z" }])
  );
  writeFileSync(
    path.join(home, "worktrees.json"),
    JSON.stringify(worktrees.map((worktree) => {
      mkdirSync(pathOf(worktree), { recursive: true });
      return {
        id: worktree.id,
        projectId,
        name: worktree.name,
        path: pathOf(worktree),
        branch: worktree.name,
        isMain: worktree.isMain,
        createdAt: "2026-01-01T00:00:00.000Z",
        ...(worktree.presence ? { presence: worktree.presence } : {}),
      };
    }))
  );
  const fixture: Fixture = {
    home,
    projectId,
    worktreePath: (worktreeId) => {
      const worktree = worktrees.find((candidate) => candidate.id === worktreeId);
      if (!worktree) throw new Error(`unknown fixture worktree ${worktreeId}`);
      return pathOf(worktree);
    },
  };
  try {
    await run(fixture);
  } finally {
    if (original === undefined) delete process.env.CONTROLLER_HOME;
    else process.env.CONTROLLER_HOME = original;
    invalidateWorktreeCache();
    rmSync(home, { recursive: true, force: true });
  }
}

export function plantSession(fixture: Fixture, worktreeId: string, session: FixtureSession): void {
  const worktreePath = fixture.worktreePath(worktreeId);
  const store = projectStoreDir(worktreePath);
  mkdirSync(path.join(store, "sessions"), { recursive: true });
  writeFileSync(
    path.join(store, "sessions", `${session.id}.json`),
    JSON.stringify({
      id: session.id,
      title: session.title,
      workingDirectory: worktreePath,
      worktreeId,
      model: "",
      provider: "claude",
      messages: [],
      createdAt: session.createdAt,
      lastActiveAt: session.lastActiveAt ?? session.createdAt,
      status: session.status ?? "active",
      ...(session.parentId ? { parentId: session.parentId } : {}),
    })
  );
  if (session.firstMessage !== undefined) {
    mkdirSync(path.join(store, "events"), { recursive: true });
    const events = [
      { id: "e1", sessionId: session.id, timestamp: session.createdAt, type: "assistant_response", data: {} },
      { id: "e2", sessionId: session.id, timestamp: session.createdAt, type: "user_message", data: { text: session.firstMessage } },
    ];
    writeFileSync(
      path.join(store, "events", `${session.id}.jsonl`),
      events.map((event) => JSON.stringify(event)).join("\n") + "\n"
    );
  }
}

export function plantRadarSidecar(
  fixture: Fixture,
  sessionId: string,
  focus: { focusPinnedAt?: string; focusDoneAt?: string }
): void {
  const dir = path.join(fixture.home, "focus");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, `${sessionId}.json`), JSON.stringify({ sessionId, ...focus, updatedAt: "x" }));
}
