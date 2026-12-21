import path from "node:path";
import type { Command } from "commander";
import { LAW_FILES, type LawFileId } from "#core/law-file.js";

/** `gantry migrate <file>` runs on effect/cli (MSN-0478, router.ts); description-only stubs for the root --help until S5.7. */
export function registerMigrateCommands(program: Command): void {
  const migrate = program.command("migrate").description("Deterministic format migrations of the law files (humans write YAML)");
  for (const id of Object.keys(LAW_FILES) as LawFileId[]) {
    migrate.command(id).description(`${LAW_FILES[id].json} (3.x) becomes ${path.posix.basename(LAW_FILES[id].yaml)}; the JSON form is removed`);
  }
}
