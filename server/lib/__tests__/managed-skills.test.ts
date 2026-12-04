import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  rmSync,
  readFileSync,
  writeFileSync,
  existsSync,
  mkdirSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  installManagedSkills,
  MANAGED_SKILL_DIRS,
  managedMarker,
} from "../managed-skills.js";
import { shellQuote } from "../controller-cli.js";

/**
 * Run `installManagedSkills` against temp homes so the test does not touch
 * the user's real `~/coding-orchestrator/skills/` directory or
 * `~/.claude/skills/`, `~/.codex/skills/`, `~/.anita/skills/`.
 *
 * `os.homedir()` reads `HOME`, so setting it redirects the per-agent homes.
 * `CONTROLLER_HOME` (read by `paths.ts`) redirects the
 * orchestrator home where the unified catalog lives.
 */
function withIsolatedHomes(
  run: (homes: { orchestrator: string; user: string }) => Promise<void>
): Promise<void> {
  const userHome = mkdtempSync(path.join(os.tmpdir(), "managed-skills-user-"));
  const orchestratorHome = mkdtempSync(
    path.join(os.tmpdir(), "managed-skills-orch-")
  );
  const originalHome = process.env.HOME;
  const originalOrchHome = process.env.CONTROLLER_HOME;
  process.env.HOME = userHome;
  process.env.CONTROLLER_HOME = orchestratorHome;
  return run({ orchestrator: orchestratorHome, user: userHome }).finally(() => {
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    if (originalOrchHome === undefined) {
      delete process.env.CONTROLLER_HOME;
    } else {
      process.env.CONTROLLER_HOME = originalOrchHome;
    }
    rmSync(userHome, { recursive: true, force: true });
    rmSync(orchestratorHome, { recursive: true, force: true });
  });
}

/** Resolve the path to a managed skill in the unified catalog. */
function unifiedSkillFile(orchestratorHome: string, name: string): string {
  return path.join(orchestratorHome, "skills", name, "SKILL.md");
}

const REGEX_META = /[.*+?^${}()|[\]\\]/g;

function escapeRegex(value: string): string {
  return value.replace(REGEX_META, "\\$&");
}

/**
 * Build a regex that matches a fully-rendered CLI command, wherever it
 * appears in a body. The command can sit inside a backticked span (e.g.
 * `` `${cliPath} integrations call ...` ``) or inside a fenced code block
 * (e.g. `${cliPath} skills create ...` on its own line). We anchor on the
 * CLI path + a leading boundary (backtick or whitespace).
 */
function cliCommandRegex(cliPath: string, command: string): RegExp {
  return new RegExp(
    "(?:`|^|\\n)\\s*" + escapeRegex(cliPath) + " " + escapeRegex(command),
    "m"
  );
}

/** Build a regex that matches any backtick-quoted CLI line in the body. */
function anyCliLineRegex(cliPath: string): RegExp {
  return new RegExp("`" + escapeRegex(cliPath) + " ([^`]+)`", "g");
}

test("managed skills install into the unified catalog under controller- prefixed directory names", async () => {
  await withIsolatedHomes(async ({ orchestrator }) => {
    await installManagedSkills();

    // Every entry in MANAGED_SKILL_DIRS is owned by the orchestrator and
    // must land at `<orchestrator>/skills/<name>/SKILL.md` after install.
    for (const name of MANAGED_SKILL_DIRS) {
      const skillFile = unifiedSkillFile(orchestrator, name);
      assert.ok(
        existsSync(skillFile),
        `expected ${skillFile} to be installed`
      );

      const body = readFileSync(skillFile, "utf-8");
      // The `name:` frontmatter must match the directory name so
      // `extractSkillInvocation` and the disk loader see consistent names.
      const frontmatterMatch = /^---\nname:\s*([^\n]+)\n/m.exec(body);
      assert.ok(
        frontmatterMatch,
        `${skillFile} is missing a 'name:' frontmatter line`
      );
      assert.equal(
        frontmatterMatch[1].trim(),
        name,
        `${skillFile} frontmatter name does not match the directory name`
      );
      // The body must carry the documentary marker for the matching
      // directory name.
      assert.ok(
        body.includes(managedMarker(name)),
        `${skillFile} is missing the managed marker for "${name}"`
      );
    }
  });
});

test("managed skills use a single `<cliPath> <surface> <command>` convention", async () => {
  await withIsolatedHomes(async ({ orchestrator }) => {
    await installManagedSkills();

    // The body interpolates the shell-quoted CLI path so the macOS default
    // home (which contains a space in `Application Support`) renders as a
    // working command. Tests must match against the same quoted form.
    const cliPath = shellQuote(path.join(orchestrator, "bin", "controller"));

    // Each managed skill body must render every CLI line as
    // `<cliPath> <surface> <command>`. Never a bare subcommand, never a
    // double-prefixed surface. `controller-worktrees` covers several
    // surfaces, so its lines must include one of them.
    const cases = [
      { name: "controller-browser", surfaces: ["browser"] },
      { name: "controller-terminal", surfaces: ["terminal"] },
      { name: "controller-integrations", surfaces: ["integrations"] },
      { name: "controller-schedules", surfaces: ["schedules"] },
      { name: "controller-search-skills", surfaces: ["skills"] },
      { name: "controller-skill-creator", surfaces: ["skills"] },
      // It also points delegation at `tasks create` (task board).
      { name: "controller-worktrees", surfaces: ["worktrees", "sessions", "tasks"] },
      // `controller-sessions` documents the session-discovery surface
      // and reaches for `worktrees list` in the "resolve a bare UUID"
      // recipe, so both surfaces are legal in its body.
      { name: "controller-sessions", surfaces: ["sessions", "worktrees"] },
    ] as const;

    for (const { name, surfaces } of cases) {
      const skillFile = unifiedSkillFile(orchestrator, name);
      const body = readFileSync(skillFile, "utf-8");

      // Collect every backtick-quoted CLI line and check each one embeds
      // at least one of the skill's surfaces.
      const lineRegex = anyCliLineRegex(cliPath);
      const lines: string[] = body.match(lineRegex) ?? [];
      assert.ok(
        lines.length > 0,
        `expected ${skillFile} to include at least one CLI command line`
      );

      for (const line of lines) {
        const matchedSurface = surfaces.find((s) =>
          line.includes(`${cliPath} ${s} `)
        );
        assert.ok(
          matchedSurface !== undefined,
          `${skillFile} rendered a CLI line without any of [${surfaces.join(", ")}]: ${line}`
        );
        // Guard against double-prefixed surfaces (e.g.
        // `controller worktrees worktrees ...`).
        for (const surface of surfaces) {
          const doublePrefix = new RegExp(
            "`" +
              escapeRegex(cliPath) +
              " " +
              surface +
              " " +
              surface +
              " "
          );
          assert.doesNotMatch(
            line,
            doublePrefix,
            `${skillFile} double-prefixed the "${surface}" surface: ${line}`
          );
        }
      }
    }
  });
});

test("browser, integrations, and skills bodies advertise concrete commands", async () => {
  await withIsolatedHomes(async ({ orchestrator }) => {
    await installManagedSkills();

    // Quoted form, matching what the bodies interpolate. See the note on
    // the "single `<cliPath>` convention" test above.
    const cliPath = shellQuote(path.join(orchestrator, "bin", "controller"));

    const browser = readFileSync(
      unifiedSkillFile(orchestrator, "controller-browser"),
      "utf-8"
    );
    assert.match(browser, cliCommandRegex(cliPath, "browser open <url>"));
    assert.match(
      browser,
      cliCommandRegex(cliPath, "browser snapshot [--a11y] [selector]")
    );

    const integrations = readFileSync(
      unifiedSkillFile(orchestrator, "controller-integrations"),
      "utf-8"
    );
    assert.match(integrations, cliCommandRegex(cliPath, "integrations list"));
    assert.match(
      integrations,
      cliCommandRegex(cliPath, "integrations call <integration> <tool>")
    );

    const searchSkills = readFileSync(
      unifiedSkillFile(orchestrator, "controller-search-skills"),
      "utf-8"
    );
    assert.match(searchSkills, cliCommandRegex(cliPath, "skills list"));
    assert.match(
      searchSkills,
      cliCommandRegex(cliPath, "skills import --provider <id>")
    );

    const schedules = readFileSync(
      unifiedSkillFile(orchestrator, "controller-schedules"),
      "utf-8"
    );
    assert.match(schedules, cliCommandRegex(cliPath, "schedules list [<project>]"));
    assert.match(
      schedules,
      cliCommandRegex(cliPath, "schedules add [<project>] --worktree <worktreeId>")
    );
    assert.match(schedules, cliCommandRegex(cliPath, "schedules runs <project> <scheduleId>"));

    const skillCreator = readFileSync(
      unifiedSkillFile(orchestrator, "controller-skill-creator"),
      "utf-8"
    );
    assert.match(
      skillCreator,
      cliCommandRegex(cliPath, "skills create --name <name>")
    );

    // The worktrees skill replaces what used to be a static block in
    // the agent preamble (issue #190). It must surface the full
    // `worktrees` + `sessions` CLI surface so the agent can copy/paste
    // every command from `controller skills describe controller-worktrees`.
    // The `\[<project>\]` form is the optional-positional shape added so
    // sessions can omit `<project>` and let the CLI fall back to cwd.
    const worktrees = readFileSync(
      unifiedSkillFile(orchestrator, "controller-worktrees"),
      "utf-8"
    );
    assert.match(worktrees, cliCommandRegex(cliPath, "worktrees list [<project>]"));
    assert.match(
      worktrees,
      cliCommandRegex(cliPath, "worktrees create [<project>] --name <name>")
    );
    assert.match(
      worktrees,
      cliCommandRegex(cliPath, "worktrees delete <project> <worktreeId>")
    );
    assert.match(
      worktrees,
      cliCommandRegex(cliPath, "sessions start [<project>] <message> --worktree <worktreeId>")
    );
    // Notes that `<project>` accepts an id or a human name, and how to discover it.
    // The path is derived from the CLI itself so it follows the install.
    assert.match(worktrees, /Picking a project/);
    assert.match(worktrees, /PROJECTS_JSON=/);
    assert.doesNotMatch(
      worktrees,
      /~\/\.coding-orchestrator\/projects\.json/,
      "Picking-a-project snippet must not reference the stale home-dir path"
    );
    // Issue #355: documents the new positional-message shape (no
    // `--message` flag, no last-flag rule). Replaces the old guard
    // about `--message must be **last** on the command line`.
    assert.match(worktrees, /is the agent prompt \(issue #355\)/);
    assert.match(
      worktrees,
      /positional[\s\S]*?flag-like tokens/
    );

    // Issue #368: `controller-sessions` is the discovery counterpart to
    // `controller-worktrees`. The worktrees skill covers create-then-start;
    // this one must carry every verb an agent needs to *find* and drive a
    // session that already exists.
    const sessions = readFileSync(
      unifiedSkillFile(orchestrator, "controller-sessions"),
      "utf-8"
    );
    assert.match(sessions, cliCommandRegex(cliPath, "sessions list [<project>]"));
    assert.match(
      sessions,
      cliCommandRegex(cliPath, "sessions children <parentId|self>")
    );
    assert.match(
      sessions,
      cliCommandRegex(cliPath, "sessions send <targetSessionId> <message> --from <parentId|self>")
    );
    // Issue #375: every session-id-taking verb now advertises
    // `<sessionId|self>`, since `wake` / `goal set|show|clear` /
    // `monitor start|list` all route through `resolveParentFlag`.
    // The lone verb that does *not* accept `self` is `monitor stop`,
    // because it takes a monitor UUID rather than a session id.
    assert.match(
      sessions,
      cliCommandRegex(cliPath, "sessions wake <sessionId|self> <message>")
    );
    assert.match(
      sessions,
      cliCommandRegex(cliPath, "sessions goal set <sessionId|self> --condition <text>")
    );
    assert.match(sessions, cliCommandRegex(cliPath, "sessions goal clear <sessionId|self>"));
    assert.match(sessions, cliCommandRegex(cliPath, "sessions goal show <sessionId|self>"));
    assert.match(
      sessions,
      cliCommandRegex(cliPath, "sessions monitor start <sessionId|self> --description <text>")
    );
    assert.match(sessions, cliCommandRegex(cliPath, "sessions monitor list <sessionId|self>"));
    assert.match(sessions, cliCommandRegex(cliPath, "sessions monitor stop <monitorId>"));
    // The `--on-line` re-injection filter is the reason a monitor is
    // preferable to polling, so it must be named.
    assert.match(sessions, /--on-line/);

    // The four failure modes from the 2026-09-18 investigation. Each one
    // cost an agent turns, so each gets an explicit assertion.
    // 1. A bare UUID is resolved worktrees-list-first, not by guessing.
    assert.match(sessions, cliCommandRegex(cliPath, "worktrees list"));
    assert.match(sessions, /find the session on this[\s\S]*?worktrees list <project>/);
    // 2. `<project>` takes a human name, not only a UUID.
    assert.match(sessions, /accepts the project's UUID \*\*or its human name\*\*/);
    // 3. A bare `sessions list` is cwd-scoped, not global.
    assert.match(sessions, /scoped to the project that\nowns `pwd`/);
    // 4. The on-disk transcript path, including the basename-vs-worktree-id trap.
    assert.match(
      sessions,
      /\$\{CONTROLLER_HOME\}\/projects\/<basename>-<sha16>\/events\/<sessionId>\.jsonl/
    );
    assert.match(
      sessions,
      /\$\{CONTROLLER_HOME\}\/projects\/<basename>-<sha16>\/sessions\/<sessionId>\.json/
    );
    assert.match(sessions, /on-disk directory name[\s\S]*?\*\*not\*\* the worktree id/);

    // Issue #375: `self` now resolves on every session-id-taking verb
    // (`wake`, `goal set|show|clear`, `monitor start|list` route the
    // positional through `resolveParentFlag`, matching what `start
    // --parent` / `list --parent` / `children` / `send` / `branch` did
    // before). The skill body must reflect that — no more
    // `Needs an explicit session id` column, no more "`wake self`
    // asks the server for a session literally named `self`" warning.
    // The single carve-out (`monitor stop <monitorId>`, a monitor UUID)
    // is still called out.
    assert.match(sessions, /Where `self` works/);
    assert.match(
      sessions,
      /`monitor stop <monitorId>`[\s\S]*?monitor UUID rather than a session id/
    );
    // The old failure-mode phrasing must be gone.
    assert.doesNotMatch(
      sessions,
      /Needs an explicit session id/,
      "the 'needs an explicit session id' column was collapsed in issue #375"
    );
    assert.doesNotMatch(
      sessions,
      /`wake self` asks the server for a session literally named `self`/,
      "after #375 `wake self` resolves; the warning is stale"
    );
    // Worked example: the agent should now write `wake self "..."`,
    // not `wake "$SELF" "..."`.
    assert.match(sessions, /sessions wake self "Re-check the build"/);

    // Codex review on PR #373, P2: the persisted field is `parentId`
    // (`SessionState.parentId`), which is also what `list --parent`
    // filters on. `parentSessionId` does not exist on disk.
    assert.match(sessions, /`parentId`/);
    assert.doesNotMatch(
      sessions,
      /parentSessionId/,
      "the persisted field is `parentId`, not `parentSessionId`"
    );
  });
});

test("managed skill shell snippets do not re-quote the already-quoted CLI path", async () => {
  // `controllerCliShellPath()` returns the install path *already* wrapped
  // in single quotes so the macOS default home (`Application Support`)
  // survives word splitting. A body that writes `'${cliPath}'` produces
  // `''/Users/…/Application Support/…''`, which the shell collapses to an
  // unquoted path and then splits at the space. Snippets must interpolate
  // the bare `cliPath`.
  await withIsolatedHomes(async ({ orchestrator }) => {
    await installManagedSkills();

    const cliPath = shellQuote(path.join(orchestrator, "bin", "controller"));
    const doubled = new RegExp("'" + escapeRegex(cliPath) + "'");

    for (const name of MANAGED_SKILL_DIRS) {
      const body = readFileSync(unifiedSkillFile(orchestrator, name), "utf-8");
      assert.doesNotMatch(
        body,
        doubled,
        `${name} double-quotes the CLI path; interpolate the bare cliPath instead`
      );
    }
  });
});

test("managed skill bodies no longer claim to be hidden from the / picker", async () => {
  // After moving the managed skills into the unified catalog, the body
  // text should advertise visibility — not hide them — so users discover
  // them in the `/<name>` picker.
  await withIsolatedHomes(async ({ orchestrator }) => {
    await installManagedSkills();

    for (const name of MANAGED_SKILL_DIRS) {
      const body = readFileSync(
        unifiedSkillFile(orchestrator, name),
        "utf-8"
      );
      assert.doesNotMatch(
        body,
        /It is hidden from the `\/` picker/,
        `${name} body still claims to be hidden from the picker`
      );
      assert.match(
        body,
        new RegExp(`controller`),
        `${name} body should mention that the / picker surfaces it`
      );
    }
  });
});

test("installManagedSkills rewrites a managed skill even when its body has no marker", async () => {
  // Regression test: when the marker comment was bumped, a leftover
  // app-owned skill whose body predated the bump used to be treated as
  // user-authored and never re-synchronized. With directory-name ownership
  // (in the unified catalog) the install loop must always re-sync a skill
  // whose name is in MANAGED_SKILL_DIRS, regardless of marker content.
  await withIsolatedHomes(async ({ orchestrator }) => {
    const skillDir = path.join(orchestrator, "skills", "controller-scripts");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      path.join(skillDir, "SKILL.md"),
      "# stale body\nno marker, no managed-by line\n",
      "utf-8"
    );

    await installManagedSkills();

    const after = readFileSync(
      path.join(skillDir, "SKILL.md"),
      "utf-8"
    );
    assert.ok(
      after.includes(managedMarker("controller-scripts")),
      "managed directory should have been rewritten with the current body"
    );
    assert.ok(
      after.includes("# Controller Scripts"),
      "managed directory should now contain the current shipped body"
    );
  });
});

test("installManagedSkills does not touch unrelated directories under the unified skills home", async () => {
  // A user-authored skill dropped into the same parent must be left
  // strictly alone, even if it carries marker-shaped comments. The
  // install loop only iterates over MANAGED_SKILL_DIRS, so other
  // directories are never read or rewritten.
  await withIsolatedHomes(async ({ orchestrator }) => {
    const skillsDir = path.join(orchestrator, "skills");
    const userDir = path.join(skillsDir, "my-personal-skill");
    mkdirSync(userDir, { recursive: true });
    const userBody = "# mine\nThis is the user's skill body.\n";
    writeFileSync(path.join(userDir, "SKILL.md"), userBody, "utf-8");

    await installManagedSkills();

    const after = readFileSync(path.join(userDir, "SKILL.md"), "utf-8");
    assert.equal(after, userBody, "user-authored skill should be untouched");
  });
});

test("installManagedSkills removes stale per-agent managed skills left by older installs", async () => {
  // Older Controller releases mirrored the managed skills into each
  // provider's user skills home. The current design keeps them in the
  // unified catalog, so the per-agent copies are obsolete. The install
  // loop should remove them as a one-time cleanup.
  await withIsolatedHomes(async ({ user }) => {
    // Simulate a stale per-agent install for one of the managed skills.
    const staleDir = path.join(user, ".claude", "skills", "controller-browser");
    mkdirSync(staleDir, { recursive: true });
    writeFileSync(
      path.join(staleDir, "SKILL.md"),
      "<!-- managed-by: coding-orchestrator (controller-browser) -->\n# stale\n",
      "utf-8"
    );

    await installManagedSkills();

    assert.equal(
      existsSync(staleDir),
      false,
      `expected ${staleDir} to be cleaned up by the install loop`
    );
  });
});

test("installManagedSkills does not remove user-authored skills in per-agent homes", async () => {
  // The legacy cleanup targets only `controller-*` directories; a
  // user-authored skill in any per-agent home (e.g. `~/.claude/skills/`)
  // must be left alone.
  await withIsolatedHomes(async ({ user }) => {
    const userDir = path.join(user, ".claude", "skills", "my-personal-skill");
    mkdirSync(userDir, { recursive: true });
    const userBody = "# mine\nThis is the user's skill body.\n";
    writeFileSync(path.join(userDir, "SKILL.md"), userBody, "utf-8");

    await installManagedSkills();

    assert.ok(
      existsSync(userDir),
      `expected ${userDir} to be preserved by the install loop`
    );
    assert.equal(readFileSync(path.join(userDir, "SKILL.md"), "utf-8"), userBody);
  });
});
