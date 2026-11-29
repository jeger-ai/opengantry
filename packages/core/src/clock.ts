// MSN-0420 (#400 S2.3, A2.5): wall time for core and git comes only from effect's Clock, so a test drives it with
// TestClock and no source file reads the wall clock itself. Ports replace their own clock reads with these.
import { Clock, Effect } from "effect";

/** Now as `new Date().toISOString()` prints it: `2026-11-16T00:00:00.123Z`. */
export const nowIso: Effect.Effect<string> = Effect.map(Clock.currentTimeMillis, (ms) => new Date(ms).toISOString());

/** Now in whole seconds, `2026-11-16T00:00:00Z`: the form dependency admission and verify take as now (isUtcTimestamp, years 0000-9999). */
export const nowUtcSeconds: Effect.Effect<string> = Effect.map(nowIso, (iso) => iso.replace(/\.\d{3}Z$/, "Z"));
