import path from "node:path";
import { Clock, Effect } from "effect";
import type { Refusal } from "#core/refusal.js";
import { type FsError, FsService } from "#git/services.js";
import { exists, textIfPresent } from "./git-io.js";
import { fromPosix } from "#core/posix-path.js";
import { loadIntegrationCompat } from "./integration-compat.js";

export const REL_SUBSTRATE_VERSION = ".gitagent/foreman/SUBSTRATE.version.json" as const;

type SubstrateVersionSource = "substrate_file" | "legacy_compat" | "legacy_default";

interface InstalledSubstrateVersion {
  version: string;
  source: SubstrateVersionSource;
}

interface SubstrateVersionFile {
  schema_version: string;
  opengantry_version: string;
  installed_at: string;
  installed_by: string;
}

function parseSemverParts(version: string): [number, number, number] {
  const core = version.trim().split("-")[0] ?? "0.0.0";
  const parts = core.split(".").map((p) => Number.parseInt(p, 10));
  return [
    Number.isFinite(parts[0]) ? parts[0]! : 0,
    Number.isFinite(parts[1]) ? parts[1]! : 0,
    Number.isFinite(parts[2]) ? parts[2]! : 0,
  ];
}

/** The prerelease identifiers after the first `-` (build metadata after `+` dropped); empty for a release. */
function prereleaseOf(version: string): string[] {
  const rest = version.trim().split("+")[0]!;
  const dash = rest.indexOf("-");
  return dash < 0 ? [] : rest.slice(dash + 1).split(".");
}

/**
 * Compare by semver precedence. Returns negative if a < b, 0 if equal, positive if a > b. A prerelease is below its
 * release (5.0.0-next.1 < 5.0.0); prerelease identifiers compare numerically when both are numbers, else lexically,
 * a number below a word, and a shorter list below a longer one it starts (MSN-0444: next.1 < next.2 < 5.0.0).
 */
export function compareSemver(a: string, b: string): number {
  const pa = parseSemverParts(a);
  const pb = parseSemverParts(b);
  for (let i = 0; i < 3; i++) {
    if (pa[i]! < pb[i]!) return -1;
    if (pa[i]! > pb[i]!) return 1;
  }
  const ra = prereleaseOf(a);
  const rb = prereleaseOf(b);
  if (ra.length === 0 || rb.length === 0) return rb.length - ra.length;
  for (let i = 0; i < Math.min(ra.length, rb.length); i++) {
    const [x, y] = [ra[i]!, rb[i]!];
    const [nx, ny] = [/^\d+$/.test(x), /^\d+$/.test(y)];
    if (nx && ny && Number(x) !== Number(y)) return Number(x) < Number(y) ? -1 : 1;
    if (nx !== ny) return nx ? -1 : 1;
    if (!nx && x !== y) return x < y ? -1 : 1;
  }
  return Math.sign(ra.length - rb.length);
}

/** `opengantry_version` of a JSON file, or null when it is absent, unreadable, not JSON or has none. */
function versionIn(abs: string): Effect.Effect<string | null, never, FsService> {
  // eslint-disable-next-line no-restricted-syntax -- refusal-ok: an unreadable version file reads as no version, as the catch did
  return Effect.map(Effect.orElseSucceed(textIfPresent(abs), () => null), (text) => {
    if (text === null) return null;
    try {
      const v = (JSON.parse(text) as { opengantry_version?: unknown } | null)?.opengantry_version;
      return typeof v === "string" && v.length > 0 ? v : null;
    } catch {
      return null;
    }
  });
}

export function readInstalledSubstrateVersion(repoRoot: string): Effect.Effect<InstalledSubstrateVersion, never, FsService> {
  return Effect.gen(function* () {
  const fromFile = yield* versionIn(path.join(repoRoot, fromPosix(REL_SUBSTRATE_VERSION)));
  if (fromFile) return { version: fromFile, source: "substrate_file" } satisfies InstalledSubstrateVersion;

  const compatVersion = yield* versionIn(path.join(repoRoot, "integrations/compatibility.json"));
  if (compatVersion) {
    return { version: compatVersion, source: "legacy_compat" };
  }

  return { version: "0.0.0", source: "legacy_default" } satisfies InstalledSubstrateVersion;
  });
}

function serializeSubstrateVersionFile(version: string, installedBy: string, installedAt: string): string {
  const doc: SubstrateVersionFile = {
    schema_version: "0.1.0",
    opengantry_version: version,
    installed_at: installedAt,
    installed_by: installedBy,
  };
  return `${JSON.stringify(doc, null, 2)}\n`;
}

export function writeSubstrateVersionFile(
  repoRoot: string,
  version: string,
  installedBy: string,
): Effect.Effect<void, FsError, FsService> {
  return Effect.gen(function* () {
    const fsys = yield* FsService;
    const abs = path.join(repoRoot, fromPosix(REL_SUBSTRATE_VERSION));
    yield* fsys.makeDirectory(path.dirname(abs));
    yield* fsys.writeAtomic(abs, serializeSubstrateVersionFile(version, installedBy, new Date(yield* Clock.currentTimeMillis).toISOString()));
  });
}

const majorOf = (version: string): number => Number(version.split(".")[0]);

/** What npm installs for a version: its major, or the exact version of a prerelease, which no range matches (MSN-0491). */
export const npmSpec = (version: string): string => `@jeger-ai/opengantry@${version.includes("-") ? version : version.split(".")[0]!}`;

/** Whether an upgrade crosses to a new major of a pinned repository: the hooks then need the old one until the pin moves. */
export const crossesMajor = (from: string, to: string): boolean => majorOf(from) > 0 && majorOf(to) > majorOf(from);

/** How to run the upgrade commands of `to` in a repository still on `from`. */
export const upgradeCommand = (from: string, to: string): string => (crossesMajor(from, to) ? `npx -y ${npmSpec(to)} upgrade` : "gantry upgrade");

export function alreadyCurrentMessage(installed: string, bundled: string, packageName: string): string {
  return [
    `Substrate is up to date (installed ${installed}, bundled ${bundled}).`,
    `To upgrade to a newer OpenGantry release, first run npm install -g ${packageName}@${bundled.includes("-") ? "next" : bundled.split(".")[0]!}, then again: gantry upgrade plan`,
  ].join("\n");
}

export function ensureSubstrateVersionOnInit(repoRoot: string, templatesRoot: string): Effect.Effect<void, FsError | Refusal, FsService> {
  return Effect.gen(function* () {
    if (yield* exists(path.join(repoRoot, fromPosix(REL_SUBSTRATE_VERSION)))) return;
    const version = (yield* loadIntegrationCompat(templatesRoot)).opengantry_version;
    yield* writeSubstrateVersionFile(repoRoot, version, "gantry init");
  });
}

export function legacyVersionWarning(source: SubstrateVersionSource): string | null {
  if (source === "legacy_default") {
    return "Legacy repo detected (no SUBSTRATE.version.json); first apply will pin substrate version.";
  }
  if (source === "legacy_compat") {
    return "Inferred substrate version from integrations/compatibility.json; first apply will write SUBSTRATE.version.json.";
  }
  return null;
}

type HookPinVerdict = { ok: true } | { ok: false; message: string };

const PIN_SEMVER = /^(\d{1,9})\.(\d{1,9})\.(\d{1,9})(-[0-9A-Za-z.-]+)?$/;

/**
 * One installed gantry serves every repository pinning its major (MSN-0381): the same major and at least the pin. A
 * prerelease passes only when it is exactly the pin, checked first, so 4.1.0-rc.1 never passes for 4.0.3. Another
 * major, an older version or an unparseable one is refused. The hook shims apply the same rule in bash before they run
 * the binary.
 */
function satisfiesPin(installed: string, pin: string): boolean {
  const a = PIN_SEMVER.exec(installed.trim());
  const b = PIN_SEMVER.exec(pin.trim());
  if (!a || !b || Number(a[1]) !== Number(b[1])) return false;
  if (a[4] !== undefined) return installed.trim() === pin.trim();
  for (const i of [2, 3]) if (Number(a[i]) !== Number(b[i])) return Number(a[i]) > Number(b[i]);
  return true; // a release of the pin's numbers satisfies the pin and any prerelease of it
}

/**
 * The tracked hooks run an installed gantry, never the working tree's `dist/` (MSN-0381); this pins which one: the
 * repository's SUBSTRATE.version.json under {@link satisfiesPin}. A missing or unreadable pin refuses.
 */
export function hookPinVerdict(repoRoot: string, cliVersion: string): Effect.Effect<HookPinVerdict, never, FsService> {
  return Effect.map(readInstalledSubstrateVersion(repoRoot), (pinned) => pinVerdictOf(pinned, cliVersion));
}

function pinVerdictOf(pinned: InstalledSubstrateVersion, cliVersion: string): HookPinVerdict {
  if (pinned.source !== "substrate_file") {
    return { ok: false, message: `${REL_SUBSTRATE_VERSION} is missing or unreadable, so no gantry version is pinned for the hooks` };
  }
  if (!satisfiesPin(cliVersion, pinned.version)) {
    const upgrade = compareSemver(cliVersion, pinned.version) > 0 ? `; or upgrade this repository to it: npx -y ${npmSpec(cliVersion)} upgrade plan --stage` : "";
    return {
      ok: false,
      message: `installed gantry ${cliVersion} does not satisfy the version ${pinned.version} pinned in ${REL_SUBSTRATE_VERSION} (same major, at least the pin); install: npm install -g ${npmSpec(pinned.version)}${upgrade}`,
    };
  }
  return { ok: true };
}
