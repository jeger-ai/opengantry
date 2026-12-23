// Build the slim @jeger-ai/opengantry-cage package: one bundle of the cage runtime (the CLI's own cage entry,
// src/cli/cage-bin.ts, with third-party modules inlined) plus the bin entry the session push guard resolves.
//
// Layout contract (do not move): packages/cage/src/cage-push-guard.ts resolves the guard entry as
// `../../../cli/index.js` relative to its own module. In the bundle that module is
// dist/packages/cage/src/opengantry-cage.js, so the entry must live at dist/cli/index.js. There are no runtime
// dependencies, only Node built-ins.
import { build } from "esbuild";
import { chmodSync, existsSync, mkdirSync, readdirSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { NOTICE_FILES, writeBundleNotices } from "../../scripts/lib/bundle-notices.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..", "..");
const entry = join(repoRoot, "src", "cli", "cage-bin.ts");
const bundle = join(here, "dist", "packages", "cage", "src", "opengantry-cage.js");
const bin = join(here, "dist", "cli", "index.js");

if (!existsSync(join(repoRoot, "src", "cli", "version.gen.ts"))) {
  console.error("opengantry-cage build: run `npm run gen:version` (or `npm run build`) at the repo root first");
  process.exit(1);
}

const built = await build({
  metafile: true,
  entryPoints: [entry],
  outfile: bundle,
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node24",
  minifyWhitespace: true,
  minifySyntax: true,
  minifyIdentifiers: false,
  legalComments: "eof",
  logLevel: "warning",
  banner: {
    js: [
      "// @jeger-ai/opengantry-cage — bundled from github.com/jeger-ai/opengantry src/cli and packages/ (Apache-2.0).",
      "// Inlined third-party modules keep their license notices at the end of this file.",
      "import { createRequire as __cageCreateRequire } from 'node:module';",
      "const require = __cageCreateRequire(import.meta.url);",
    ].join("\n"),
  },
});

mkdirSync(dirname(bin), { recursive: true });
writeFileSync(
  bin,
  "#!/usr/bin/env node\n// Bin entry; the cage session pre-push hook resolves this exact path (see build.mjs).\nimport \"../packages/cage/src/opengantry-cage.js\";\n",
);
chmodSync(bin, 0o755);
writeBundleNotices(built.metafile, repoRoot, join(here, "dist"));

// The package publishes all of dist/, so keep exactly the outputs above (MSN-0273): a file left by an older
// layout would otherwise ship in the next publish from this working copy.
function pruneDist(dir, keep) {
  let removed = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) {
      removed += pruneDist(abs, keep);
      if (readdirSync(abs).length === 0) rmdirSync(abs);
    } else if (!keep.has(abs)) {
      rmSync(abs, { force: true });
      removed += 1;
    }
  }
  return removed;
}
const strays = pruneDist(join(here, "dist"), new Set([bundle, bin, ...NOTICE_FILES.map((f) => join(here, "dist", f))]));
if (strays > 0) console.log(`opengantry-cage build: removed ${strays} stray file(s) from dist/`);
console.log(`opengantry-cage build: wrote ${bundle} and ${bin}`);
