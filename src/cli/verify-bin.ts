#!/usr/bin/env node
import { verifyBinArgv } from "./effect-cli/argv.js";
import { withoutAudience } from "./effect-cli/command.js";
import { runBin } from "./effect-cli/run.js";
import { verifyBinCommand } from "./effect-cli/verify-contract.js";

/**
 * Standalone `gantry-verify [contract] [options]`, equivalent to `gantry verify --contract` (ADR-0051), and the entry
 * the slim `@jeger-ai/opengantry-verify` package bundles.
 */
runBin(withoutAudience(verifyBinCommand), verifyBinArgv);
