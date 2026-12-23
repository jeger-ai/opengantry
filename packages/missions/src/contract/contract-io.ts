import { Effect } from "effect";
import { type FsError, FsService } from "#git/services.js";

/** Contract proposal and scan reads (MSN-0458). */
export type Io<A> = Effect.Effect<A, FsError, FsService>;

/** Something is at the path, following a final symlink (as existsSync did). */
export const exists = (abs: string): Io<boolean> => Effect.flatMap(Effect.service(FsService), (fsys) => Effect.map(fsys.stat(abs, { follow: true }), (k) => k !== null));

/** The file's text, or null when nothing is there or it is no file: a FIFO would never end the read (MSN-0505). */
export const textIfPresent = (abs: string): Io<string | null> =>
  Effect.gen(function* () {
    const fsys = yield* FsService;
    const kind = yield* fsys.stat(abs, { follow: true });
    return kind === null || kind === "other" || kind === "socket" ? null : yield* fsys.readText(abs);
  });

/** JSON text as a value, or undefined when it does not parse. */
export function jsonOf<T>(text: string): T | undefined {
  try {
    return JSON.parse(text) as T;
  } catch {
    return undefined;
  }
}
