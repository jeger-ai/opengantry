#!/usr/bin/env node
import { cageBinArgv } from "./effect-cli/argv.js";
import { cageBinCommand } from "./effect-cli/cage.js";
import { withoutAudience } from "./effect-cli/command.js";
import { runBin } from "./effect-cli/run.js";

/**
 * Standalone `gantry-cage [options] -- <command...>`, equivalent to `gantry cage`; also the legacy `opengantry-cage`
 * bin (MSN-0258) and the entry the slim package bundles, where the session pre-push hook calls `cage-guard pre-push`
 * and agent hooks call `read-guard` (ADR-0056).
 */
runBin(withoutAudience(cageBinCommand), cageBinArgv);
