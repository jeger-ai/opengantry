#!/usr/bin/env node
import { normalizeArgv } from "./effect-cli/argv.js";
import { gantryCommand } from "./effect-cli/root.js";
import { runBin } from "./effect-cli/run.js";

runBin(gantryCommand, normalizeArgv);
