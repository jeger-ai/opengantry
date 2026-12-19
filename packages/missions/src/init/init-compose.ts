import path from "node:path";
import { Effect } from "effect";
import { type FsError, FsService } from "#git/services.js";
import { templatesMissing, type TemplatesMissing } from "./init-asset-catalog.js";
import type { ArchitecturePointer } from "../arch/external/architecture-pointer.js";
import { LAW_FILES, lawFileToYaml } from "#core/law-file.js";
import { REL_ARCHITECTURE_DISCOVERY_SKILL } from "#core/constants.js";
import {
  INTEGRATION_IDE_KEYS,
  loadIntegrationCompat,
  type IntegrationCompatManifest,
} from "../integration-compat.js";
import type { ArchitectureSourceKind, InitProfile } from "./init-profile.js";

const DEFAULT_FILE_LOCATION = "docs/ARCHITECTURE.md";
const DEFAULT_DIRECTORY_LOCATION = "docs/architecture";

export function defaultArchitectureLocation(kind: ArchitectureSourceKind): string {
  switch (kind) {
    case "file":
      return DEFAULT_FILE_LOCATION;
    case "directory":
      return DEFAULT_DIRECTORY_LOCATION;
    case "external":
      return "https://example.com/architecture";
    default:
      return "";
  }
}

export function composeArchitecturePointer(profile: InitProfile): ArchitecturePointer {
  const kind = profile.architectureSource;
  const location = (profile.architectureLocation ?? defaultArchitectureLocation(kind)).trim();

  if (kind === "unset") {
    return {
      schema_version: "0.1.0",
      kind: "unset",
      location: "",
      read_hint:
        "Architecture source not selected. Do NOT invent layer layout, module boundaries, or dependency rules. Read .gitagent/planner/ARCHITECTURE-DISCOVERY.md and ask the user structured questions before any application code changes.",
      discovery: { skill: REL_ARCHITECTURE_DISCOVERY_SKILL },
    };
  }

  if (kind === "file") {
    return {
      schema_version: "0.1.0",
      kind: "file",
      location,
      read_hint:
        "Read this markdown file for repository layout and boundaries. If content is still the init stub, treat as unset and follow ARCHITECTURE-DISCOVERY.md before implementing.",
      discovery: { skill: REL_ARCHITECTURE_DISCOVERY_SKILL },
    };
  }

  if (kind === "directory") {
    return {
      schema_version: "0.1.0",
      kind: "directory",
      location,
      read_hint:
        "List this folder, read README or index first, then layer notes. If empty or placeholder-only, follow ARCHITECTURE-DISCOVERY.md before implementing.",
      discovery: { skill: REL_ARCHITECTURE_DISCOVERY_SKILL },
    };
  }

  return {
    schema_version: "0.1.0",
    kind: "external",
    location,
    read_hint:
      "Fetch architecture docs from this external source. If access.required, read ARCHITECTURE-ACCESS.md first. If unreachable or empty, follow ARCHITECTURE-DISCOVERY.md — do not assume layout.",
    discovery: { skill: REL_ARCHITECTURE_DISCOVERY_SKILL },
    access: profile.architectureAccessRequired
      ? {
          required: true,
          credential_slot: profile.architectureCredentialSlot,
          auth_hint: profile.architectureAuthHint,
        }
      : undefined,
  };
}

export function serializeArchitecturePointer(pointer: ArchitecturePointer): string {
  return lawFileToYaml(LAW_FILES["architecture-pointer"], pointer);
}

type Recipes<A> = Effect.Effect<A, TemplatesMissing | FsError, FsService>;
const present = (p: string): Effect.Effect<boolean, FsError, FsService> => Effect.flatMap(Effect.service(FsService), (fsys) => Effect.map(fsys.stat(p, { follow: true }), (k) => k !== null));

function readRecipe(templatesRoot: string, recipeFile: string): Recipes<string> {
  return Effect.gen(function* () {
    const fsys = yield* FsService;
    const p = path.join(templatesRoot, "integrations/recipes", recipeFile);
    if (!(yield* present(p))) return yield* templatesMissing(`init compose: missing recipe ${recipeFile}`);
    return (yield* fsys.readText(p)).trimEnd();
  });
}

export function composeIntegrationsDoc(profile: InitProfile, templatesRoot: string, compat?: IntegrationCompatManifest): Recipes<string> {
  return Effect.gen(function* () {
    const manifest = compat ?? (yield* Effect.sync(() => loadIntegrationCompat(templatesRoot)));
    const parts: string[] = [];
    parts.push(yield* readRecipe(templatesRoot, "_preamble.md"));
    for (const key of INTEGRATION_IDE_KEYS) {
      if (!profile.ides.includes(key)) continue;
      parts.push(yield* readRecipe(templatesRoot, manifest.integrations[key].recipe_file));
    }
    parts.push(yield* readRecipe(templatesRoot, "_footer.md"));
    return `${parts.join("\n\n")}\n`;
  });
}

export function recipeFilesExist(templatesRoot: string, compat?: IntegrationCompatManifest): Recipes<void> {
  return Effect.gen(function* () {
    const manifest = compat ?? (yield* Effect.sync(() => loadIntegrationCompat(templatesRoot)));
    for (const key of INTEGRATION_IDE_KEYS) {
      const recipe = manifest.integrations[key].recipe_file;
      if (!(yield* present(path.join(templatesRoot, "integrations/recipes", recipe)))) return yield* templatesMissing(`init compose: missing recipe file for ${key}: ${recipe}`);
    }
    for (const fixed of ["_preamble.md", "_footer.md"]) {
      if (!(yield* present(path.join(templatesRoot, "integrations/recipes", fixed)))) return yield* templatesMissing(`init compose: missing ${fixed}`);
    }
  });
}
