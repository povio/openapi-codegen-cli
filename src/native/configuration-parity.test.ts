import { parse, stringify } from "yaml";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, test, vi } from "vitest";
import { parityScenarios, optionCases, lifecycleOptions } from "../../scripts/renderer-parity-configs";
import { parityFixtures, readParityFixture, renderParityCase } from "../../scripts/renderer-parity-cases";
import { getNativeBindings } from "./native-bindings";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("configuration coverage inventory", () => {
  test("covers every layout combination without duplicate cases", () => {
    const layouts = parityScenarios.filter((s) => s.name.startsWith("layout-"));
    expect(layouts).toHaveLength(128);
    expect(layouts.filter((s) => s.invalid)).toHaveLength(56);
    expect(new Set(parityScenarios.map((s) => s.name)).size).toBe(parityScenarios.length);
    expect(Object.keys(optionCases).length).toBeGreaterThan(40);
    expect(lifecycleOptions).toEqual(["input", "output", "clearOutput", "incremental"]);
  });
});

for (const fixture of parityFixtures) {
  const source = readParityFixture(fixture);
  describe(`all renderer configurations: ${fixture.name}`, () => {
    test.each(parityScenarios)("$name", (scenario) => {
      const generateFiles = vi.spyOn(getNativeBindings(), "generateFiles");
      const actual = renderParityCase(source, scenario);
      if (scenario.invalid) {
        expect(actual.route).toBe("rejected");
        expect(generateFiles).not.toHaveBeenCalled();
      } else {
        expect(actual.route).toBe("full-native");
        expect(generateFiles).toHaveBeenCalledTimes(1);
        if (fixture.healthOnly && scenario.options.modelsOnly) {
          expect(actual.files).toHaveLength(0);
        } else {
          expect(actual.files.length).toBeGreaterThan(0);
        }
      }
    });
  });
}

test("every namespace and model layout renders fully native", () => {
  const source = readParityFixture(parityFixtures[0]);
  for (const tsNamespaces of [true, false]) {
    for (const modelsInCommon of [true, false]) {
      expect(renderParityCase(source, { name: "full", options: { tsNamespaces, modelsInCommon } }).route).toBe(
        "full-native",
      );
    }
  }
});

test.each([false, true])("unsplit regressions render natively (allReadonly=%s)", (allReadonly) => {
  const source = readParityFixture(parityFixtures.find((fixture) => fixture.name === "renderer-regressions")!);
  for (const lazySchemas of [false, true]) {
    const scenario = { name: "unsplit", options: { splitByTags: false, tsNamespaces: true, lazySchemas, allReadonly } };
    const actual = renderParityCase(source, scenario);
    expect(actual.route).toBe("full-native");
    const contents = Object.fromEntries(actual.files.map((f) => [f.fileName, f.content]));
    expect(contents["generated/common/common.models.ts"]).toContain("LiteralTreeDtoSchema");
  }
});

test("mutation scope include/exclude examples exercise the selected path mutation", () => {
  const source = readFileSync("test/configuration.yaml", "utf8");
  const query = (mutationScope: { include: string[] } | { exclude: string[] }) =>
    renderParityCase(source, { name: "scope", options: { modelsInCommon: true, mutationScope } }).files.find((f) =>
      f.fileName.endsWith("items.queries.ts"),
    )!.content;
  expect(query({ include: ["Items/update"] })).toContain("export const useUpdate = ({ officeId, id }");
  expect(query({ exclude: ["Items/update"] })).toContain("export const useUpdate = (options?");
});

test("described response schema uses its owning model namespace", () => {
  const source = readFileSync("test/configuration.yaml", "utf8");
  const api = renderParityCase(source, {
    name: "description-owner",
    options: { modelsInCommon: false, withDescription: true },
  }).files.find((f) => f.fileName.endsWith("items.api.ts"))!.content;
  expect(api).toContain("ItemsModels.ItemSchema.describe(");
  expect(api).not.toContain("CommonModels.ItemSchema.describe(");
});

test("model owner resolution preserves model-like text inside endpoint URLs", () => {
  const source = readFileSync("test/petstore.yaml", "utf8").replace(
    "/activity/email:",
    "/EmailAdminModels.BaseLogLevelEnumSchema:",
  );
  expect(source).toContain("/EmailAdminModels.BaseLogLevelEnumSchema:");
  const scenario = { name: "literal-owner", options: { modelsInCommon: false } };
  const actual = renderParityCase(source, scenario);
  const api = actual.files.find((f) => f.fileName.endsWith("emailAdmin.api.ts"))!.content;
  expect(api).toContain("/EmailAdminModels.BaseLogLevelEnumSchema");
});

test("model owner resolution preserves model-like text inside validation regexes", () => {
  const document = parse(readFileSync("test/petstore.yaml", "utf8"));
  document.paths["/activity/email"].get.parameters = [
    { name: "filter", in: "query", schema: { type: "string", pattern: "EmailAdminModels.BaseLogLevelEnumSchema" } },
  ];
  const source = stringify(document);
  const scenario = { name: "regex-owner", options: { modelsInCommon: false } };
  const actual = renderParityCase(source, scenario);
  const api = actual.files.find((f) => f.fileName.endsWith("emailAdmin.api.ts"))!.content;
  expect(api).toContain(".regex(/EmailAdminModels.BaseLogLevelEnumSchema/)");
});

test.each([false, true])("Petstore empty shared model scenario is active with modelsOnly=%s", (modelsOnly) => {
  const source = readParityFixture(parityFixtures.find((fixture) => fixture.name === "petstore-health")!);
  const scenario = parityScenarios.find((entry) => entry.name === `layout-${modelsOnly ? "0010111" : "0000111"}`)!;
  expect(scenario).toBeDefined();
  const result = renderParityCase(source, scenario);
  expect(result.route).toBe("full-native");
  expect(result.files.some((file) => file.fileName.endsWith("common.models.ts"))).toBe(false);
  if (modelsOnly) {
    expect(result.files.every((file) => file.fileName.endsWith(".models.ts"))).toBe(true);
  } else {
    expect(result.files.find((file) => file.fileName.endsWith("health.api.ts"))?.content).toContain("/health");
  }
});

// A string property with a stray `items` object must not pull the unreferenced `AuditQueryDto.order`
// enum (same values as the stray item's inline enum) into the Payments models. A component enum
// sharing an extracted enum's name keeps that enum's tag and is still emitted where it is used.
// (The collision is added here rather than to the fixture: with eager `modelsInModules` both
// renderers emit the pulled-in enum after its use, which the fixture's typecheck rejects.)
test.each([
  { name: "default", options: {} },
  {
    name: "modules",
    options: { modelsInModules: true, tsNamespaces: true, lazySchemas: true, replaceOptionalWithNullish: true },
  },
])("stray items and colliding enum names render accurately ($name)", (scenario) => {
  const document = parse(readParityFixture(parityFixtures.find((fixture) => fixture.name === "renderer-regressions")!));
  // The unreferenced `BatchDto.incoterms` inline enum is extracted under the component enum's name.
  document.paths["/routes"] = {
    get: {
      operationId: "RoutesController_get",
      tags: ["Routes"],
      responses: {
        "200": {
          description: "Route point",
          content: { "application/json": { schema: { $ref: "#/components/schemas/RoutePointDto" } } },
        },
      },
    },
  };
  Object.assign(document.components.schemas, {
    IncotermsEnum: { type: "string", enum: ["EXW", "DDP"] },
    RoutePointDto: {
      type: "object",
      properties: { incoterm: { nullable: true, allOf: [{ $ref: "#/components/schemas/IncotermsEnum" }] } },
    },
    BatchDto: { type: "object", properties: { incoterms: { type: "string", enum: ["DDP"] } } },
  });
  const source = stringify(document);
  const actual = renderParityCase(source, scenario);
  expect(actual.route).toBe("full-native");
  const file = (suffix: string) => actual.files.find((f) => f.fileName.endsWith(suffix))!.content;
  const payments = file("payments.models.ts");
  expect(payments).not.toContain("OrderEnum");
  expect(payments).not.toContain("CommonModels");
  expect(payments).toContain("multipleOf(0.000001)");
  expect(payments).toContain("gt(1e-7)");
  const routes = file("routes.models.ts");
  expect(routes).toContain(scenario.name === "modules" ? "IncotermsEnumSchema()" : "CommonModels.IncotermsEnumSchema");
});
