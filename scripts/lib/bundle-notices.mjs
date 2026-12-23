// MSN-0506: the notices a slim bundle must carry (Apache-2.0 §4, MIT, ISC). Written beside the bundle, so a vendored
// copy of dist/ has them too: this project's LICENSE and NOTICE, and one text per license of the inlined packages.
import { copyFileSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const NOTICE_FILES = ["LICENSE", "NOTICE", "THIRD-PARTY-NOTICES.txt"];

/** npm packages with code in the outputs of `metafile` (esbuild), sorted: `yaml`, `@effect/platform-node-shared`. */
export function inlinedPackages(metafile) {
  const names = Object.values(metafile.outputs).flatMap((o) =>
    Object.entries(o.inputs).filter(([, i]) => i.bytesInOutput > 0).map(([file]) => /^.*(?:^|\/)node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(file)?.[1]),
  );
  return [...new Set(names.filter(Boolean))].sort();
}

export function writeBundleNotices(metafile, repoRoot, dist) {
  for (const f of ["LICENSE", "NOTICE"]) copyFileSync(join(repoRoot, f), join(dist, f));
  const byText = new Map();
  for (const name of inlinedPackages(metafile)) {
    const dir = join(repoRoot, "node_modules", name);
    const { version, license } = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    const file = readdirSync(dir).find((f) => /^licen[cs]e(\.\w+)?$/i.test(f));
    if (!file) throw new Error(`bundle notices: ${name} ships no license file`);
    const text = readFileSync(join(dir, file), "utf8").trim();
    byText.set(text, [...(byText.get(text) ?? []), `${name} ${version} (${license})`]);
  }
  const parts = [...byText].map(([text, names]) => `${names.join("\n")}\n\n${text}\n`);
  writeFileSync(join(dist, "THIRD-PARTY-NOTICES.txt"), `The bundle in this folder contains code of these packages:\n\n${parts.join(`\n${"-".repeat(72)}\n\n`)}`);
}
