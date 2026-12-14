import { describe, expect, test } from "vitest";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";

import { SchemaResolver } from "@/generators/core/SchemaResolver.class";
import { getDataFromOpenAPIDoc } from "@/generators/core/getDataFromOpenAPIDoc";
import { resolveConfig } from "@/generators/core/resolveConfig";

import { getNativeBindings, hasNativeBindings } from "./native-bindings";

const BENCHMARK_FIXTURE = "test/benchmarks/openapi.localhost4000.json";
const benchmarkTest = existsSync(BENCHMARK_FIXTURE) ? test : test.skip;

describe("native OpenAPI bindings", () => {
  test("loads in Bun/Node and parses JSON", () => {
    const native = getNativeBindings();
    const result = native.parseOpenapi('{"openapi":"3.0.3","paths":{}}', false);

    expect(native.nativeVersion()).toBe("0.1.0");
    expect(JSON.parse(result.documentJson)).toEqual({ openapi: "3.0.3", paths: {} });
    expect(result.parseMicros).toBeGreaterThanOrEqual(0);
  });

  test("reports available native bindings", () => {
    expect(hasNativeBindings()).toBe(true);
  });

  test("parses YAML", () => {
    const result = getNativeBindings().parseOpenapi("openapi: 3.0.3\npaths: {}\n", true);
    expect(JSON.parse(result.documentJson)).toEqual({ openapi: "3.0.3", paths: {} });
  });

  test("renders explicit types for mutually recursive schemas", () => {
    const source = JSON.stringify({
      openapi: "3.0.3",
      info: { title: "Recursive schemas", version: "1.0.0" },
      paths: {},
      components: {
        schemas: {
          Player: {
            type: "object",
            properties: { access_tags: { type: "array", items: { $ref: "#/components/schemas/AccessTag" } } },
          },
          AccessTag: {
            type: "object",
            properties: { player: { $ref: "#/components/schemas/Player" } },
          },
        },
      },
    });
    const options = resolveConfig({
      fileConfig: {
        input: "fixture",
        output: "output",
        excludeRedundantZodSchemas: false,
        modelsInCommon: false,
        tsNamespaces: false,
      },
      params: {},
    });
    const actual = getNativeBindings().compileData(source, false, JSON.stringify({ ...options, nativeCompact: true }))
      .data as { renderedModels: Record<string, string> };
    const models = Object.values(actual.renderedModels).join("\n");

    expect(models).toContain("export type Player = { access_tags?: Array<AccessTag> };");
    expect(models).toContain("export type AccessTag = { player?: Player };");
    expect(models).toContain("export const PlayerSchema: z.ZodObject<z.ZodRawShape> & z.ZodType<Player> =");
    expect(models).toContain("export const AccessTagSchema: z.ZodObject<z.ZodRawShape> & z.ZodType<AccessTag> =");
    expect(models).not.toContain("z.ZodType<Player> = z.compile(");
    expect(models).not.toContain("z.ZodType<AccessTag> = z.compile(");
  });

  test("uses the module tag for module-local model namespaces", () => {
    const source = JSON.stringify({
      openapi: "3.0.3",
      info: { title: "Module models", version: "1.0.0" },
      paths: {
        "/messages": {
          get: {
            tags: ["Chat"],
            operationId: "ChatController_list",
            responses: {
              200: {
                description: "ok",
                content: { "application/json": { schema: { $ref: "#/components/schemas/Message" } } },
              },
            },
          },
        },
      },
      components: { schemas: { Message: { type: "object", properties: { id: { type: "string" } } } } },
    });
    const options = resolveConfig({
      fileConfig: {
        input: "fixture",
        output: "output",
        modelsInCommon: false,
        modelsInModules: true,
        tsNamespaces: true,
      },
      params: {},
    });
    const actual = getNativeBindings().compileData(source, false, JSON.stringify(options)).data as {
      renderedModels: Record<string, string>;
    };

    expect(actual.renderedModels.Chat).toContain("export namespace ChatModels {");
    expect(actual.renderedModels.Chat).toContain("export const MessageSchema = z.object(");
    expect(actual.renderedModels.Chat).not.toContain("export namespace CommonModels {");
  });

  benchmarkTest("matches TypeScript operation names and component ownership", async () => {
    const source = await fs.readFile(BENCHMARK_FIXTURE, "utf8");
    const document = JSON.parse(source);
    const options = resolveConfig({ fileConfig: { input: "fixture", output: "output" }, params: {} });
    const resolver = new SchemaResolver(document, options);
    const nativeResult = getNativeBindings().analyzeGeneration(source, false, JSON.stringify(options));
    const nativeNames = JSON.parse(nativeResult.operationNamesJson) as string[];
    const nativeTags = JSON.parse(nativeResult.schemaTagsJson) as Record<string, string[]>;

    expect(nativeNames).toEqual(resolver.getOperationContexts().map(({ operationName }) => operationName));
    for (const name of Object.keys(document.components.schemas)) {
      const tags = nativeTags[`#/components/schemas/${name}`] ?? [];
      const nativeTag = tags.length === 1 ? tags[0] : options.defaultTag;
      expect(nativeTag, name).toBe(resolver.getTagByZodSchemaName(`${name}${options.schemaSuffix}`));
    }
  });

  benchmarkTest.each([true, false])("compiles component schemas with extractEnums=%s", async (extractEnums) => {
    const source = await fs.readFile(BENCHMARK_FIXTURE, "utf8");
    const options = resolveConfig({
      fileConfig: { input: "fixture", output: "output", excludeRedundantZodSchemas: false, extractEnums },
      params: {},
    });
    const result = getNativeBindings().compileSchemas(source, false, JSON.stringify(options));
    const schemas = JSON.parse(result.schemasJson) as Record<string, string>;

    expect(Object.keys(schemas).length).toBeGreaterThan(0);
    expect(schemas.FolderResponseDTOSchema).toContain("z.lazy(() => z.array(FolderResponseDTOSchema))");
    expect(schemas.FolderTreeResponseDTOSchema).toContain("z.lazy(() => z.array(FolderTreeResponseDTOSchema))");
    if (extractEnums) {
      expect(schemas.FolderSymlinkResponseDTOSchema).toContain("TargetEntityNameEnumSchema");
    } else {
      expect(schemas.FolderSymlinkResponseDTOSchema).toContain('z.enum(["invoice", "quote"])');
    }
  });

  benchmarkTest("matches the complete TypeScript endpoint and schema data", async () => {
    const source = await fs.readFile(BENCHMARK_FIXTURE, "utf8");
    const document = JSON.parse(source);
    const options = resolveConfig({ fileConfig: { input: "fixture", output: "output" }, params: {} });
    const expected = getDataFromOpenAPIDoc(document, options);
    const expectedEndpoints = [...expected.data.values()].flatMap(({ endpoints }) => endpoints);
    const expectedSchemas = Object.assign({}, ...[...expected.data.values()].map(({ zodSchemas }) => zodSchemas));
    const result = getNativeBindings().compileData(source, false, JSON.stringify(options));
    const actual = result.data as {
      endpoints: unknown[];
      schemas: Record<string, string>;
    };

    expect(actual.endpoints).toEqual(expectedEndpoints);
    expect(actual.schemas).toEqual(expectedSchemas);
  });

  benchmarkTest("renders models-in-common proxies via native addon", async () => {
    const source = await fs.readFile(BENCHMARK_FIXTURE, "utf8");
    const document = JSON.parse(source);
    const options = resolveConfig({
      fileConfig: { input: "fixture", output: "output", modelsInCommon: true },
      params: {},
    });
    const expected = getDataFromOpenAPIDoc(document, options);
    const result = getNativeBindings().compileData(source, false, JSON.stringify(options));
    const actual = result.data as {
      renderedModels: Record<string, string>;
    };

    for (const tag of expected.data.keys()) {
      expect(actual.renderedModels[tag], tag).toBeDefined();
    }
  });

  benchmarkTest("renders models-in-common endpoints via native addon", async () => {
    const source = await fs.readFile(BENCHMARK_FIXTURE, "utf8");
    const document = JSON.parse(source);
    const options = resolveConfig({
      fileConfig: {
        input: "fixture",
        output: "output",
        modelsInCommon: true,
        restClientImportPath: "@test/app-rest-client",
        zodImportPath: "@test/zod-extended",
      },
      params: {},
    });
    const expected = getDataFromOpenAPIDoc(document, options);
    const result = getNativeBindings().compileData(source, false, JSON.stringify(options));
    const actual = result.data as {
      renderedEndpoints: Record<string, string>;
    };

    for (const [tag, tagData] of expected.data.entries()) {
      if (tagData.endpoints.length > 0) {
        expect(actual.renderedEndpoints[tag], tag).toBeDefined();
      }
    }
    expect(Object.values(actual.renderedEndpoints).join("\n")).toContain('from "@test/zod-extended"');
  });

  benchmarkTest.each([false, true, { exclude: ["Currencies/updateCurrency"] }])(
    "renders query modules natively with mutationScope=%s",
    async (mutationScope) => {
      const source = await fs.readFile(BENCHMARK_FIXTURE, "utf8");
      const options = resolveConfig({
        fileConfig: {
          input: "fixture",
          output: "output",
          modelsInCommon: true,
          restClientImportPath: "@test/app-rest-client",
          zodImportPath: "@test/zod-extended",
          mutationEffectsImportPath: "@test/mutation-effects",
          aclCheckImportPath: "@test/acl-check",
          workspaceContext: [],
          mutationScope,
        },
        params: {},
      });
      const result = getNativeBindings().compileData(source, false, JSON.stringify(options));
      const actual = result.data as {
        renderedQueries: Record<string, string>;
      };

      expect(Object.keys(actual.renderedQueries).length).toBeGreaterThan(0);
      const renderedQueries = Object.values(actual.renderedQueries).join("\n");
      expect(renderedQueries).toContain('from "@test/mutation-effects"');
      expect(renderedQueries).toContain('from "@test/acl-check"');
      expect(renderedQueries).toContain(
        "return throwOnError ? queryClient.fetchQuery(queryOptions) : queryClient.prefetchQuery(queryOptions)",
      );
      expect(renderedQueries).toContain("uploadInstructions.method.toLowerCase()");
      expect(renderedQueries).not.toContain("data?.method?.toLowerCase()");
    },
  );

  benchmarkTest("renders ACL modules natively", async () => {
    const source = await fs.readFile(BENCHMARK_FIXTURE, "utf8");
    const options = resolveConfig({
      fileConfig: { input: "fixture", output: "output", modelsInCommon: true, workspaceContext: [] },
      params: {},
    });
    const result = getNativeBindings().compileData(source, false, JSON.stringify(options));
    const actual = result.data as {
      renderedAcl: Record<string, string>;
    };
    expect(Object.keys(actual.renderedAcl).length).toBeGreaterThan(0);
  });

  benchmarkTest("renders shared files natively", async () => {
    const source = await fs.readFile(BENCHMARK_FIXTURE, "utf8");
    const options = resolveConfig({
      fileConfig: { input: "fixture", output: "output", modelsInCommon: true, workspaceContext: [] },
      params: {},
    });
    const result = getNativeBindings().compileData(source, false, JSON.stringify(options));
    const actual = result.data as {
      renderedShared: Record<string, string>;
    };

    expect(actual.renderedShared.queryModules).toContain("export const enum QueryModule");
    expect(actual.renderedShared.appAcl).toContain("export type AppAbility");
  });

  benchmarkTest("fully renders namespace-free module-local output natively", async () => {
    const source = await fs.readFile(BENCHMARK_FIXTURE, "utf8");
    const document = JSON.parse(source);
    const options = resolveConfig({
      fileConfig: {
        input: "fixture",
        output: "output",
        modelsInCommon: false,
        tsNamespaces: false,
        restClientImportPath: "@test/app-rest-client",
        zodImportPath: "@test/zod-extended",
        mutationEffectsImportPath: "@test/mutation-effects",
        aclCheckImportPath: "@test/acl-check",
        workspaceContext: [],
      },
      params: {},
    });
    const expected = getDataFromOpenAPIDoc(document, options);
    const actual = getNativeBindings().compileData(source, false, JSON.stringify({ ...options, nativeCompact: true }))
      .data as {
      renderedComplete: boolean;
      renderedModels: Record<string, string>;
      renderedEndpoints: Record<string, string>;
      renderedQueries: Record<string, string>;
      renderedAcl: Record<string, string>;
      renderedShared: Record<string, string>;
    };

    expect(actual.renderedComplete).toBe(true);
    for (const [tag, tagData] of expected.data.entries()) {
      if (Object.keys(tagData.zodSchemas).length > 0) {
        expect(actual.renderedModels[tag], `${tag} models`).toBeDefined();
      }
      if (tagData.endpoints.length > 0) {
        expect(actual.renderedEndpoints[tag], `${tag} endpoints`).toBeDefined();
        expect(actual.renderedQueries[tag], `${tag} queries`).toBeDefined();
      }
    }
    expect(Object.keys(actual.renderedAcl).length).toBeGreaterThan(0);
    expect(actual.renderedShared.queryModules).toContain("export const enum QueryModule");
    expect(actual.renderedShared.appAcl).toContain("export type AppAbility");
  });
});
