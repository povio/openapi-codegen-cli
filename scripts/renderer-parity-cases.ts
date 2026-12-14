import { readFileSync } from "node:fs";
import { parse, stringify } from "yaml";
import { resolveConfig } from "../src/generators/core/resolveConfig";
import { generateFilesFromNativeOpenAPI } from "../src/native/generateFilesFromNativeOpenAPI";
import { type ParityScenario } from "./renderer-parity-configs";

export const parityFixtures = [
  { name: "petstore", file: "test/petstore.yaml" },
  { name: "configuration", file: "test/configuration.yaml" },
  { name: "petstore-health", file: "test/petstore.yaml", healthOnly: true },
  { name: "renderer-regressions", file: "test/renderer-regressions.yaml" },
];

export function readParityFixture(fixture: (typeof parityFixtures)[number]) {
  const source = readFileSync(fixture.file, "utf8");
  if (!fixture.healthOnly) return source;
  const document = parse(source);
  const health = document.paths["/health"];
  if (!health) throw new Error("Petstore health parity endpoint is missing");
  // A schema-free Petstore slice exercises omission across every configuration.
  return stringify({ ...document, paths: { "/health": health }, components: {} });
}

export function renderParityCase(source: string, scenario: ParityScenario) {
  let options;
  try {
    options = resolveConfig({
      fileConfig: {
        input: "fixture",
        output: "generated",
        acl: false,
        restClientImportPath: "@test/rest",
        ...scenario.options,
      },
      params: {},
    });
  } catch (error) {
    if (scenario.invalid && error instanceof Error && error.message === scenario.invalid)
      return { files: [], route: "rejected" as const };
    throw error;
  }
  if (scenario.invalid) throw new Error(`Invalid configuration was accepted: ${scenario.name}`);
  return { files: generateFilesFromNativeOpenAPI(source, true, options), route: "full-native" as const };
}
