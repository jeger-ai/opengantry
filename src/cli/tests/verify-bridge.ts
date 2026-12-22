// MSN-0489: the layer the tests still bridge verify with, until S6.3: the bridge platform (a test may swap it) plus SigstoreLive.
import { Layer } from "effect";
import { bridgePlatform } from "#git/bridge-platform.js";
import { SigstoreLive } from "#verify/keyless.js";
import type { VerifyEnv } from "#verify/run.js";

export const verifyBridge = (): Layer.Layer<VerifyEnv> => Layer.mergeAll(bridgePlatform(), SigstoreLive);
