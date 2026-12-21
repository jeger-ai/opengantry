import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Effect } from "effect";
import { runBridgeSync } from "#core/run-bridge.js";
import { bridgePlatform } from "#git/bridge-platform.js";
import { ProcService } from "#git/services.js";
import type { ProbeHost } from "#core/admission-canary.js";
import type { AdmissionPlatform } from "#core/schemas/admission-schema.js";

/**
 * Host facts and the sandbox prerequisite (MSN-0391, owner decision Q2). Read-only: nothing here changes a system
 * setting. The prerequisite is functional, not a file check: a process inside bwrap must be able to create a user
 * namespace that keeps its capabilities, which the sandbox runtime's seccomp helper needs. Ubuntu's stock
 * `bwrap-userns-restrict` AppArmor profile lets bwrap itself create one but strips capabilities from its children.
 * MSN-0472: the host commands run through ProcService; `collectHostFacts` is the sync bridge.
 */

export interface SandboxPrerequisite {
  ok: boolean;
  host: ProbeHost;
  problems: string[];
}

function which(cmd: string, envPath = process.env.PATH ?? ""): string | null {
  for (const dir of envPath.split(path.delimiter)) {
    if (!dir) continue;
    const p = path.join(dir, cmd);
    try {
      fs.accessSync(p, fs.constants.X_OK);
      return p;
    } catch {
      /* next */
    }
  }
  return null;
}

const decode = (b: Uint8Array): string => new TextDecoder().decode(b);

/** A host command with a 10 s limit; null when it cannot run, times out or is killed, as spawnSync's null status was. */
function hostRun(cmd: string, args: string[]): Effect.Effect<{ status: number; stdout: string; stderr: string } | null, never, ProcService> {
  return Effect.service(ProcService).pipe(
    Effect.flatMap((proc) => proc.run(cmd, args, { timeout: 10_000 })),
    Effect.map((r) => ({ status: r.status, stdout: decode(r.stdout), stderr: decode(r.stderr) })),
    // eslint-disable-next-line no-restricted-syntax -- refusal-ok: a host tool that cannot run is a missing fact, not a failure
    Effect.catch(() => Effect.succeed(null)),
  );
}

const firstLine = (cmd: string, args: string[]): Effect.Effect<string | null, never, ProcService> =>
  hostRun(cmd, args).pipe(Effect.map((r) => (r?.status === 0 ? (r.stdout || r.stderr).split("\n")[0]!.trim() : null)));

function readTrim(p: string): string | null {
  try {
    return fs.readFileSync(p, "utf8").trim();
  } catch {
    return null;
  }
}

function osRelease(): { pretty: string; id: string; version: string } {
  const text = readTrim("/etc/os-release") ?? "";
  const field = (k: string): string => new RegExp(`^${k}="?([^"\\n]*)"?$`, "m").exec(text)?.[1] ?? "";
  return { pretty: field("PRETTY_NAME") || os.type(), id: field("ID"), version: field("VERSION_ID") };
}

/** The matrix row this host is: only Ubuntu 26.04 on x64 is one here (owner decision Q8 keeps the others unproven). */
export function hostPlatform(rel: { id: string; version: string }, arch: string): AdmissionPlatform | null {
  return process.platform === "linux" && rel.id === "ubuntu" && rel.version === "26.04" && arch === "x64" ? "ubuntu-26.04-x64" : null;
}

/** bwrap, then inside it a nested user namespace that maps root, as the runtime's seccomp helper does. */
const nestedUsernsWorks = (bwrap: string): Effect.Effect<boolean, never, ProcService> =>
  hostRun(bwrap, ["--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--unshare-user", "--unshare-pid", "--die-with-parent", "--", "unshare", "--user", "--map-root-user", "true"]).pipe(
    Effect.map((r) => r?.status === 0),
  );

/** The AppArmor profile files for bwrap (read-only): the owner's `bwrap` profile, and Ubuntu's restricting one. */
export function apparmorBwrapProfiles(dir = "/etc/apparmor.d"): Pick<ProbeHost, "apparmorBwrapProfile" | "apparmorUsernsRestrictProfile"> {
  const exists = (p: string): boolean => {
    try {
      fs.lstatSync(p);
      return true;
    } catch {
      return false;
    }
  };
  const restrict = exists(path.join(dir, "bwrap-userns-restrict")) ? (exists(path.join(dir, "disable", "bwrap-userns-restrict")) ? "disabled" : "enabled") : "absent";
  return { apparmorBwrapProfile: exists(path.join(dir, "bwrap")) ? "installed" : "absent", apparmorUsernsRestrictProfile: restrict };
}

export const collectHostFactsEffect = (envPath = process.env.PATH ?? ""): Effect.Effect<ProbeHost, never, ProcService> =>
  Effect.gen(function* () {
    const rel = osRelease();
    const bwrapPath = process.platform === "linux" ? which("bwrap", envPath) : null;
    const socatPath = process.platform === "linux" ? which("socat", envPath) : null;
    const restrict = readTrim("/proc/sys/kernel/apparmor_restrict_unprivileged_userns");
    const bwrap = bwrapPath ? ((yield* firstLine(bwrapPath, ["--version"]))?.replace(/^bubblewrap\s+/, "") ?? "unknown") : null;
    const socat = socatPath ? (/socat version (\S+)/.exec((yield* hostRun(socatPath, ["-V"]))?.stdout ?? "")?.[1] ?? "unknown") : null;
    return {
      platform: hostPlatform(rel, os.arch()),
      osRelease: rel.pretty,
      kernel: os.release(),
      arch: os.arch(),
      apparmorRestrictUserns: restrict === "0" || restrict === "1" ? restrict : "absent",
      bwrap,
      socat,
      nestedUserns: bwrapPath !== null && (yield* nestedUsernsWorks(bwrapPath)),
      ...(process.platform === "linux" ? apparmorBwrapProfiles() : {}),
    };
  });

export function collectHostFacts(envPath = process.env.PATH ?? ""): ProbeHost {
  return runBridgeSync(collectHostFactsEffect(envPath), bridgePlatform());
}

export const APPARMOR_HINT =
  "Ubuntu restricts unprivileged user namespaces (kernel.apparmor_restrict_unprivileged_userns=1) and its stock bwrap profile strips capabilities from processes inside bwrap; see docs/guides/admission-probe.md for the one-time privileged setup. gantry changes no system setting.";

/** What the full sandbox mechanism needs on this host; problems name each missing piece. */
export function sandboxPrerequisite(host: ProbeHost = collectHostFacts()): SandboxPrerequisite {
  const problems: string[] = [];
  if (process.platform !== "linux") problems.push(`${process.platform}: the probe runs the Linux bubblewrap sandbox only (owner decision Q8)`);
  else {
    if (host.bwrap === null) problems.push("bwrap (bubblewrap) is not on PATH");
    if (host.socat === null) problems.push("socat is not on PATH (the sandbox runtime relays its network proxy with it)");
    if (host.bwrap !== null && !host.nestedUserns) {
      problems.push(`a process inside bwrap cannot create a user namespace with capabilities, which the runtime's seccomp helper needs (AppArmor userns restriction ${host.apparmorRestrictUserns})`);
    }
  }
  return { ok: problems.length === 0, host, problems };
}
