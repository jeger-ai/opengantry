// MSN-0411 Effect usage for the verify probe library (dist/index.js): schema and refusals, the git service layers and
// the runtime re-exports of spec §5, which keep the Effect, Exit, Layer and Cause namespaces whole in the bundle.
// scripts/bundle-net-check.mjs generates the probe entry: `export *` from this module, then from the real library entry
// (src/cli/verify-lib.ts).
import { Effect } from "effect";
import * as probeCore from "../core.js";
import * as probeGit from "../git.js";
import * as probeVerify from "../verify.js";

export { Cause, Effect, Exit, Layer } from "effect";

export const effectProbe = { probeCore, probeGit, probeVerify };
export const effectProbeRun = Effect.runSync(probeCore.traceCount({ msn_id: "MSN-0000", skill_key: "probe", trace_rows: [] }));
