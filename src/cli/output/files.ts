// MSN-0485 (#400 S5.9a, A5.10): the file writes commands share, over FsService.
import { Effect } from "effect";
import { type FsError, FsService } from "#git/services.js";

/** Write `text` to `file` in place, truncating it (as writeFileSync did, so a device or a linked file keeps working). */
export const writeTextInPlace = (file: string, text: string): Effect.Effect<void, FsError, FsService> =>
  Effect.scoped(Effect.flatMap(Effect.service(FsService), (fs) => Effect.flatMap(fs.openWriteScoped(file), (write) => write(Buffer.from(text, "utf8")))));
