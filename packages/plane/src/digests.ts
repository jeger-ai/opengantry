// MSN-0446 (#400 S3.1a): law-file digests over FsService. A digest hashes the file's bytes, so it is unchanged (G4).
import crypto from "node:crypto";
import path from "node:path";
import { Effect } from "effect";
import {
  REL_GXT_CONFIG_JSON,
  REL_GXT_CONFIG_YAML,
  REL_MANIFEST_JSON,
  REL_MANIFEST_YAML,
  TARGET_ARCHITECTURE_FILENAME,
} from "#core/constants.js";
import { type FsError, FsService } from "#git/services.js";

export function sha256File(absPath: string): Effect.Effect<string, FsError, FsService> {
  return Effect.flatMap(Effect.service(FsService), (fs) => fs.readBytes(absPath)).pipe(Effect.map((bytes) => crypto.createHash("sha256").update(bytes).digest("hex")));
}

/** The digest, or null when the file is absent. */
export function sha256FileOrNull(absPath: string): Effect.Effect<string | null, FsError, FsService> {
  // eslint-disable-next-line no-restricted-syntax -- refusal-ok: NotFound is a service failure, not a refusal; an absent law file has a null digest
  return sha256File(absPath).pipe(Effect.catchTag("NotFound", () => Effect.succeed(null)));
}

type WorkingDigests = { manifest_sha256: string | null; target_architecture_sha256: string | null; config_sha256: string | null };

/** The first of `files` that exists, hashed; null when none does. */
const firstDigest = (root: string, files: ReadonlyArray<string>): Effect.Effect<string | null, FsError, FsService> =>
  Effect.reduce(files, (): string | null => null, (found, rel) => (found !== null ? Effect.succeed(found) : sha256FileOrNull(path.join(root, rel))));

/** Digests of the three law files a policy digest pin binds to. */
export function computeWorkingDigests(root: string): Effect.Effect<WorkingDigests, FsError, FsService> {
  return Effect.all({
    manifest_sha256: firstDigest(root, [REL_MANIFEST_YAML, REL_MANIFEST_JSON]),
    target_architecture_sha256: firstDigest(root, [TARGET_ARCHITECTURE_FILENAME]),
    config_sha256: firstDigest(root, [REL_GXT_CONFIG_YAML, REL_GXT_CONFIG_JSON]),
  });
}

/** One line per field where the org bundle's `expected_digests` disagrees with the working tree; empty when all match. */
export function expectedDigestDrift(root: string, expected: Partial<Record<keyof WorkingDigests, string | null>> = {}): Effect.Effect<string[], FsError, FsService> {
  return Effect.map(computeWorkingDigests(root), (actual) =>
    (Object.keys(actual) as (keyof WorkingDigests)[])
      .filter((k) => expected[k] !== undefined && expected[k] !== actual[k])
      .map((k) => `policy digest ${k}: drift (expected ${expected[k] ?? "null"}, actual ${actual[k] ?? "null"})`),
  );
}
