// MSN-0411 Effect usage for the gantry-verify probe bin (dist/cli.js): an effect/cli command over platform-node-shared,
// schema and the git service layers. scripts/bundle-net-check.mjs generates the probe entry: this module first, then
// the real bin entry (src/cli/verify-bin.ts).
import { Effect } from "effect";
import * as probeCli from "../cli.js";
import * as probeCore from "../core.js";
import * as probeGit from "../git.js";
import * as probeVerify from "../verify.js";

export const effectProbe = { probeCli, probeCore, probeGit, probeVerify };
export const effectProbeRun = Effect.runSync(probeCore.traceCount({ msn_id: "MSN-0000", skill_key: "probe", trace_rows: [] }));
