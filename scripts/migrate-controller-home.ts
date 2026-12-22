/*
 * Move a Controller home without orphaning linked checkouts, sessions, or
 * schedules (issue #564). See `server/lib/home-migration.ts`.
 *
 *   npm run migrate-home -- --from ~/coding-orchestrator [--to <dir>] [--dry-run] [--backup <dir>]
 *   npm run migrate-home -- --rollback <backup-dir> [--force]
 *
 * `--to` defaults to the home this build resolves (`CONTROLLER_HOME`, or
 * the platform default).
 */
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import {
  migrateControllerHome,
  rollbackControllerHome,
  type HomeMigrationPlan,
} from "../server/lib/home-migration.js";
import { orchestratorHome } from "../server/lib/paths.js";

function expandHome(value: string): string {
  if (value === "~") return os.homedir();
  if (value.startsWith("~/")) return path.join(os.homedir(), value.slice(2));
  return value;
}

function printPlan(plan: HomeMigrationPlan): void {
  console.log(`From:   ${plan.from}`);
  console.log(`To:     ${plan.to}`);
  console.log(`Backup: ${plan.backupDir}`);
  console.log(`Session stores re-keyed: ${plan.storeRenames.length}`);
  for (const rename of plan.storeRenames) console.log(`  projects/${rename.from} -> projects/${rename.to}`);
  console.log(`JSON records rewritten: ${plan.rewrittenFiles.length}`);
  for (const file of plan.rewrittenFiles) console.log(`  ${file.path}`);
  console.log(`Linked checkouts repaired with git worktree repair: ${plan.linkedCheckouts.length}`);
  for (const checkout of plan.linkedCheckouts) console.log(`  ${checkout.relativePath}`);
  for (const warning of plan.warnings) console.log(`Warning: ${warning}`);
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      from: { type: "string" },
      to: { type: "string" },
      backup: { type: "string" },
      rollback: { type: "string" },
      "dry-run": { type: "boolean", default: false },
      force: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });

  if (values.help || (!values.from && !values.rollback)) {
    console.log(
      "Usage:\n" +
        "  npm run migrate-home -- --from <old-home> [--to <new-home>] [--dry-run] [--backup <dir>]\n" +
        "  npm run migrate-home -- --rollback <backup-dir> [--force]"
    );
    process.exitCode = values.help ? 0 : 1;
    return;
  }

  if (values.rollback) {
    const manifest = await rollbackControllerHome(expandHome(values.rollback), { force: values.force });
    console.log(`Rolled back: ${manifest.to} -> ${manifest.from}`);
    return;
  }

  const result = await migrateControllerHome({
    from: expandHome(values.from!),
    to: expandHome(values.to ?? orchestratorHome()),
    backupDir: values.backup ? expandHome(values.backup) : undefined,
    dryRun: values["dry-run"],
  });
  printPlan(result.plan);
  if (!result.manifest) {
    console.log("Dry run: nothing changed.");
    return;
  }
  console.log(`Migrated. To undo before using the new home: npm run migrate-home -- --rollback "${result.plan.backupDir}"`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
