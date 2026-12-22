import { Effect } from "effect";
import { settled } from "../output/command-boundary.js";
import { errorMessage } from "#core/user-error.js";
import { collectDoctorReport } from "../doctor/doctor-core.js";
import type { DoctorLine } from "#missions/doctor/doctor-types.js";
import { mcpError, type McpTool } from "./mcp-governance-shared.js";
import { loadWorkspaceEffect } from "#missions/workspace.js";

export type DoctorMcpResult = { status: "ok" | "fail"; lines: DoctorLine[]; next_step: string | null };

export function handleDoctor(): McpTool<DoctorMcpResult> {
  const report = Effect.flatMap(loadWorkspaceEffect(), ({ root, manifest }) => collectDoctorReport(root, manifest));
  return Effect.map(settled(report), (r) =>
    r.ok ? { status: r.value.hasFail ? "fail" : "ok", lines: r.value.lines, next_step: r.value.nextStep } : mcpError("DOCTOR_FAILED", errorMessage(r.error), true),
  );
}
