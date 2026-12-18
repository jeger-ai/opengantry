// MSN-0448 (#400 S3.2a, owner decision: the library flips to Effect before S6.1): the layer a library consumer runs
// verify's Effects with, `Effect.runPromise(op.pipe(Effect.provide(VerifyLive)))`. GitService, FsService and
// ProcService on PlatformLive; SigstoreApi joins it when keyless signing is ported (S3.2c).
import type { Layer } from "effect";
import { PlatformLive } from "#git/platform.js";
import type { VerifyEnv } from "./run.js";

export const VerifyLive: Layer.Layer<VerifyEnv> = PlatformLive;
