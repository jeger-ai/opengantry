// MSN-0411 Effect usage for the cage probe bundle: the code the cage will carry after the migration (core refusals and
// schema, the git service layers over platform-node-shared, scoped resources, retry, Clock and an effect/cli command).
// scripts/bundle-net-check.mjs generates the probe entry in its temp dir: it imports this module first, then the real
// entry (src/cli/cage-bin.ts), so the code is inlined and evaluated at startup. A trivial runSync exercises the runtime.
import { Effect } from "effect";
import * as probeCage from "../cage.js";
import * as probeCli from "../cli.js";
import * as probeCore from "../core.js";
import * as probeGit from "../git.js";
import * as probeMissions from "../missions.js";
import * as probePlane from "../plane.js";

export const effectProbe = { probeCage, probeCli, probeCore, probeGit, probeMissions, probePlane };
export const effectProbeRun = Effect.runSync(probeCore.traceCount({ msn_id: "MSN-0000", skill_key: "probe", trace_rows: [] }));
