import path from "node:path";
import { fileURLToPath } from "node:url";
import { Effect } from "effect";
import type { FsError, FsService } from "#git/services.js";
import { exists } from "#missions/git-io.js";

/** The templates/ directory shipped beside dist/: resolved here, at the delivery layer, and passed to the domain. */
export const resolveTemplateRootFromModule: Effect.Effect<string, Error | FsError, FsService> = Effect.suspend(() => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../templates");
  return Effect.flatMap(exists(root), (there) => (there ? Effect.succeed(root) : Effect.fail(new Error(`missing templates directory at ${root}`))));
});
