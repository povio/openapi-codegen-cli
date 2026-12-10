import { describe, expect, test } from "vitest";

import { resolveConfig } from "@/generators/core/resolveConfig";

import { getNativeBindings } from "./native-bindings";

describe("native OpenAPI bindings", () => {
  test("loads in Bun/Node and parses JSON", () => {
    const native = getNativeBindings();
    const result = native.parseOpenapi('{"openapi":"3.0.3","paths":{}}', false);

    expect(native.nativeVersion()).toBe("0.1.0");
    expect(JSON.parse(result.documentJson)).toEqual({ openapi: "3.0.3", paths: {} });
    expect(result.parseMicros).toBeGreaterThanOrEqual(0);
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
});
