import { Effect } from "effect";
import type { Refusal } from "#core/refusal.js";
import type { FsError, FsService } from "#git/services.js";
import { NPM_PACKAGE_NAME } from "../version.gen.js";
import { loadIntegrationCompat } from "#missions/integration-compat.js";
import {
  compareSemver,
  legacyVersionWarning,
  readInstalledSubstrateVersion,
  upgradeCommand,
} from "#missions/substrate-version.js";
import type { DoctorLine } from "#missions/doctor/doctor-types.js";

export const runSubstrateDriftDoctorChecks = (repoRoot: string, templatesRoot: string): Effect.Effect<{ lines: DoctorLine[]; nextStep: string | null }, FsError | Refusal, FsService> =>
  Effect.gen(function* () {
    const installed = yield* readInstalledSubstrateVersion(repoRoot);
    const bundled = (yield* loadIntegrationCompat(templatesRoot)).opengantry_version;
    const lines: DoctorLine[] = [];
    let nextStep: string | null = null;

    const legacyWarn = legacyVersionWarning(installed.source);
    if (legacyWarn) {
      lines.push({ level: "warn", message: legacyWarn });
    }

    const cmp = compareSemver(installed.version, bundled);
    if (cmp === 0) {
      lines.push({
        level: "ok",
        message: `substrate version: ${installed.version} (matches bundled gantry)`,
      });
    } else if (cmp < 0) {
      nextStep = `${upgradeCommand(installed.version, bundled)} plan --stage`;
      lines.push({ level: "warn", message: `substrate version ${installed.version} is behind bundled gantry ${bundled} — run ${nextStep}` });
    } else {
      lines.push({
        level: "warn",
        message: `substrate version ${installed.version} is ahead of bundled gantry ${bundled} — update ${NPM_PACKAGE_NAME} (e.g. npm install ${NPM_PACKAGE_NAME}@latest), then re-run gantry doctor`,
      });
    }

    return { lines, nextStep };
  });
