// MSN-0492 (#400 S6.5, F18): the packed package.json must list what installed files load at run time. The attest
// workflow in templates/ loads `yaml` from the installed gantry's own node_modules.
//   tar -xOzf <tarball> package/package.json | node scripts/lib/runtime-deps.mjs yaml
import process from "node:process";
import { text } from "node:stream/consumers";
import { fileURLToPath } from "node:url";

/** @param {{ dependencies?: Record<string, string> }} pkg @param {string[]} names */
export function missingRuntimeDependencies(pkg, names) {
  return names.filter((name) => typeof pkg.dependencies?.[name] !== "string");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const missing = missingRuntimeDependencies(JSON.parse(await text(process.stdin)), process.argv.slice(2));
  if (missing.length > 0) {
    process.stderr.write(`npm-pack-check: not a runtime dependency in the packed package.json: ${missing.join(", ")}\n`);
    process.exitCode = 1;
  }
}
