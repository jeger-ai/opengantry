// MSN-0448 (#400 S3.2a, owner decision: the library flips to Effect before S6.1): the layer a library consumer runs
// verify's Effects with, `Effect.runPromise(op.pipe(Effect.provide(VerifyLive)))`. GitService, FsService and
// ProcService on PlatformLive; MSN-0450 (#400 S3.2c): SigstoreApi on SigstoreLive.
import { Layer } from "effect";
import { bridgePlatform } from "#git/bridge-platform.js";
import { PlatformLive } from "#git/platform.js";
import { SigstoreLive } from "./keyless.js";
import type { VerifyEnv } from "./run.js";

export const VerifyLive: Layer.Layer<VerifyEnv> = Layer.mergeAll(PlatformLive, SigstoreLive);

/** The layer an unported caller bridges verify with: the bridge platform (a test may swap it) plus SigstoreLive. */
export function verifyBridge(): Layer.Layer<VerifyEnv> {
  return Layer.mergeAll(bridgePlatform(), SigstoreLive);
}
