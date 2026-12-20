// MSN-0461 (#400 S3.7a): the staged-file promotion as an Effect. The renames and copy stay on node:fs/promises: the
// retry needs the errno (EPERM, EBUSY, EACCES), which FsService does not report; a failure that is not retried dies
// with the errno error, as the rejection did.
import { copyFile, rename, unlink } from "node:fs/promises";
import { Effect, Schedule } from "effect";

const RETRYABLE_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);

function isRetryableError(err: unknown): boolean {
  return (
    err != null &&
    typeof err === "object" &&
    "code" in err &&
    typeof (err as NodeJS.ErrnoException).code === "string" &&
    RETRYABLE_CODES.has((err as NodeJS.ErrnoException).code!)
  );
}

const attempt = (f: () => Promise<void>): Effect.Effect<void, unknown> => Effect.tryPromise({ try: f, catch: (e) => e });

function retryRename(from: string, to: string, retries: number, backoffMs: number): Effect.Effect<void, unknown> {
  // eslint-disable-next-line no-restricted-syntax -- refusal-ok: only a busy or denied rename is retried; the last failure stays
  return attempt(() => rename(from, to)).pipe(Effect.retry({ times: Math.max(0, retries - 1), schedule: Schedule.spaced(backoffMs), while: isRetryableError }));
}

/**
 * Promote staged file to target; rename-first with retry, safe copy-via-.tmp fallback.
 * Production target is never partially overwritten on copy failure.
 */
export function promoteFileAtomic(stagedPath: string, targetPath: string, opts: { retries?: number; backoffMs?: number } = {}): Effect.Effect<void> {
  const retries = opts.retries ?? 3;
  const backoffMs = opts.backoffMs ?? 100;
  const tmpTarget = `${targetPath}.tmp`;
  // eslint-disable-next-line no-restricted-syntax -- refusal-ok: cleanup of the .tmp and the staged copy is best effort, as before
  const quietly = (f: () => Promise<void>) => Effect.ignore(attempt(f));
  const viaCopy = attempt(() => copyFile(stagedPath, tmpTarget)).pipe(
    Effect.andThen(retryRename(tmpTarget, targetPath, retries, backoffMs).pipe(Effect.tapError(() => quietly(() => unlink(tmpTarget))))),
    Effect.andThen(quietly(() => unlink(stagedPath))),
  );
  return retryRename(stagedPath, targetPath, retries, backoffMs).pipe(
    // eslint-disable-next-line no-restricted-syntax -- refusal-ok: a retryable rename failure falls back to the copy; any other failure stays
    Effect.catch((e) => (isRetryableError(e) ? viaCopy : Effect.fail(e))),
    // eslint-disable-next-line no-restricted-syntax -- refusal-ok: these are errno errors, not refusals; they stay the defect the rejection was
    Effect.orDie,
  );
}
