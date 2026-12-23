// MSN-0489: yaml (ISC) carries no legal comment of its own, so its license notice is appended to the bundle file that
// holds its code, once. Shared by build.mjs and scripts/bundle-net-check.mjs, which rebuilds the bundle byte for byte.
import { appendFileSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

/** `metafile` of the build that wrote the files, with its paths relative to `workingDir`. */
export function appendYamlLicense(metafile, workingDir, repoRoot) {
  const notice = `/*! Inlined: yaml, ISC license.\n${readFileSync(join(repoRoot, "node_modules", "yaml", "LICENSE"), "utf8").trim()}\n*/\n`;
  const holding = Object.entries(metafile.outputs).filter(([, o]) => Object.entries(o.inputs).some(([input, i]) => /(^|\/)node_modules\/yaml\//.test(input) && i.bytesInOutput > 0));
  if (holding.length === 0) throw new Error("opengantry-verify: no bundle file holds yaml, so its license notice has no place");
  for (const [file] of holding) appendFileSync(resolve(workingDir, file), notice);
}
