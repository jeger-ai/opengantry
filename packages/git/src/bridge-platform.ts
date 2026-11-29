// MSN-0418 (#400 S2.1, ADR-0064 §4a): the layer the git.ts bridges run over. PlatformSyncLive, unless a test swaps
// in a platform whose ProcService injects git faults (it replaces the spawnSync seam MSN-0389 added). Deleted with the
// last runBridgeSync (S6.3).
import type { Layer } from "effect";
import { PlatformSyncLive } from "./platform.js";
import type { Platform } from "./services.js";

let current: Layer.Layer<Platform> = PlatformSyncLive;

/** The platform the git.ts bridges use. */
export function bridgePlatform(): Layer.Layer<Platform> {
  return current;
}

/** Test seam (MSN-0389, MSN-0393 tests): the platform the bridges use; null restores PlatformSyncLive. */
export function setBridgePlatformForTests(layer: Layer.Layer<Platform> | null): void {
  current = layer ?? PlatformSyncLive;
}
