import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";

import { generateFilesFromNativeOpenAPI } from "../native/generateFilesFromNativeOpenAPI";

import { DEFAULT_GENERATE_OPTIONS } from "./const/options.const";
import { GenerateOptions } from "./types/options";

// Payloads that only another app consumes are in the components, but no operation uses them.
describe("includeSchemas", () => {
  const source = readFileSync("test/renderer-regressions.yaml", "utf8");
  const render = (overrides: Partial<GenerateOptions>) => {
    const options: GenerateOptions = { ...DEFAULT_GENERATE_OPTIONS, output: "output", ...overrides };
    return generateFilesFromNativeOpenAPI(source, true, options)
      .map(({ content }) => content)
      .join("\n");
  };

  test("generates listed schemas and their dependencies", () => {
    expect(render({})).not.toContain("ReportPayloadDtoSchema");
    const models = render({ includeSchemas: ["ReportPayloadDto"] });
    expect(models).toContain("export const ReportPayloadDtoSchema");
    expect(models).toContain("export const ReportLineDtoSchema");
  });
});
