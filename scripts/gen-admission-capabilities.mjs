// Build first, then redirect stdout to docs/reference/admission-capabilities.md: the page is exactly what this prints, so
// text for it is written here.
import { admissionCapabilityReport } from "../dist/packages/core/src/admission-capabilities.js";

const report = admissionCapabilityReport();
console.log(`---
title: "Operation admission capabilities"
description: "Capability levels for each platform, harness, and operation family, with inventory and host evidence."
publish: true
section: reference
order: 99
---

# Operation admission capabilities

Generated from the default capability report (inventory commit \`${report.inventoryCommit}\`). Regenerate with \`node scripts/gen-admission-capabilities.mjs > docs/reference/admission-capabilities.md\` after building.

The [probe evidence](https://github.com/jeger-ai/opengantry/blob/008501e981f8c04d89ee9b3fae72497708a1e83a/docs/concepts/operation-admission-coverage.md) records host-specific results. On the documented Ubuntu host, the strict-network launch probe (digest prefix \`cf28dc4346ff\`) supported workspace writes, process spawning, dependency materialization, and network confinement under its stated prerequisites. A fresh artifact-read result from a second Linux host, macOS Seatbelt and Windows sandbox evidence, and live GitHub App installation evidence remain pending.

## Supplemental native observations

On November 20, 2026, Codex 0.170.0 and Claude sandbox-runtime 0.0.83 on macOS 26.7.2 arm64, and Codex 0.170.0 on Windows Server 2025 Datacenter x64, each read a disposable marker and received \`EPERM\` when writing it. An ordinary process successfully modified the same fixture before each sandbox run, and the host verified that the sandboxed write left its bytes unchanged. These observations cover the standalone runtime and CLI commands on those runner images. The macOS 26.2 arm64 and Windows 11 x64 inventory rows remain unproven. [Workflow logs and result artifacts](https://github.com/jeger-ai/opengantry/actions/runs/44686379947)

## Inventory

| Platform | Harness | Operation | Level | Inventory evidence |
| --- | --- | --- | --- | --- |`);
for (const row of report.rows) {
  console.log(`| ${row.platform} | ${row.harness} | ${row.family} | ${row.level} | ${row.evidence.inventoryLevel} |`);
}
