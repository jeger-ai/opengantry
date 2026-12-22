import path from "node:path";
import { Effect } from "effect";
import { FsService } from "#git/services.js";

/** True when `uri` is a directory. Trailing slash counts even if the path is missing. */
export function uriIsDirectory(uri: string, root: string): Effect.Effect<boolean, never, FsService> {
  if (uri.endsWith("/")) return Effect.succeed(true);
  return Effect.flatMap(Effect.service(FsService), (fs) => fs.stat(path.resolve(root, uri), { follow: true })).pipe(
    Effect.map((kind) => kind === "directory"),
    // eslint-disable-next-line no-restricted-syntax -- refusal-ok: a path that cannot be read is not a directory
    Effect.orElseSucceed(() => false),
  );
}
