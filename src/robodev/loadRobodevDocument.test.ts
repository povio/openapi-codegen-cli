import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { z } from "zod";

import { generateFromRobodev, loadRobodevDocument } from "@/robodev";

describe("Robodev SDK direct adapter", () => {
  let root: string;
  let apiDir: string;
  let output: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "codegen-robodev-"));
    apiDir = path.join(root, "api");
    output = path.join(root, "out");
    await mkdir(path.join(apiDir, "lib"), { recursive: true });
    await mkdir(path.join(apiDir, "clients/[clientId]"), { recursive: true });

    // Shared schema module (using Zod 4 here; adapter supports both Zod 3 and Zod 4 ASTs)
    await writeFile(
      path.join(apiDir, "lib/schemas.ts"),
      `
      import { z } from "zod";
      export const clientStatusSchema = z.enum(["active", "archived"]);
      export const clientDto = z.object({
        id: z.string(),
        email: z.string().email(),
        status: clientStatusSchema,
        note: z.string().nullable().optional(),
      });
      export const createClientBody = z.object({
        email: z.string().email(),
        priority: z.number().int().min(1).max(5).default(3),
      });
      `,
    );

    // Ignored test file inside apiDir
    await writeFile(
      path.join(apiDir, "clients/ignored.test.ts"),
      `export const get = { _kind: "robodevApi", handler: () => ({}) };`,
    );

    // Route with GET, POST, del (DELETE), path param, query, body, auth, acl, errors, businessLogic
    await writeFile(
      path.join(apiDir, "clients/[clientId]/index.ts"),
      `
      import { z } from "zod";
      import { clientDto, createClientBody } from "../../lib/schemas.ts";

      export const get = {
        _kind: "robodevApi",
        auth: "required",
        acl: ["Client:read"],
        businessLogic: "Returns one client record",
        resourceGroup: "Clients",
        query: z.object({
          includeArchived: z.boolean().optional(),
        }),
        response: clientDto,
        errors: [
          { status: 404, code: "client_not_found" },
          { status: 409, code: "client_locked" },
          { status: 409, code: "client_archived" },
        ],
        handler: async () => ({}),
      };

      export const post = {
        _kind: "robodevApi",
        auth: "required",
        acl: ["Client:write"],
        resourceGroup: "Clients",
        body: createClientBody,
        response: clientDto,
        handler: async () => ({}),
      };

      export const del = {
        _kind: "robodevApi",
        auth: "required",
        acl: ["Client:delete"],
        resourceGroup: "Clients",
        handler: async () => undefined,
      };
      `,
    );
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  test("loads routes, deduplicates named schemas, extracts inline enums, and merges baseDocument", async () => {
    const loaded = await loadRobodevDocument({
      apiDir,
      schemaModules: [path.join(apiDir, "lib/schemas.ts")],
      namedSchemas: {
        ExtraTag: z.object({ label: z.string() }),
      },
      baseDocument: {
        openapi: "3.0.3",
        info: { title: "Merged", version: "1.0.0" },
        paths: {
          "/auth/session": {
            get: {
              operationId: "getAuthSession",
              tags: ["Auth"],
              responses: { "200": { description: "OK" } },
            },
          },
        },
        components: { schemas: {} },
      },
    });

    expect(loaded.routes).toHaveLength(3);
    expect(loaded.document.paths["/auth/session"]).toBeDefined();
    expect(loaded.document.paths["/api/clients/{clientId}"]).toBeDefined();

    const getOp = loaded.document.paths["/api/clients/{clientId}"]?.get as Record<string, unknown>;
    expect(getOp.tags).toEqual(["Clients"]);
    expect(getOp["x-bl"]).toBe("Returns one client record");
    expect(getOp["x-acl"]).toEqual([{ subject: "Client", action: "read" }]);
    expect(getOp.security).toEqual([{ Authorization: [] }]);

    // Named schemas from schemaModules are deduplicated into components.schemas
    expect(loaded.document.components?.schemas?.ClientDto).toBeDefined();
    expect(loaded.document.components?.schemas?.CreateClientBody).toBeDefined();
    expect(loaded.document.components?.schemas?.ClientStatusSchema).toBeDefined();

    const responses = getOp.responses as Record<string, any>;
    expect(responses["200"].content["application/json"].schema).toEqual({
      $ref: "#/components/schemas/ClientDto",
    });
    expect(responses["401"]).toBeDefined();
    expect(responses["403"]).toBeDefined();
    expect(responses["404"].content["application/json"].schema).toEqual({
      $ref: "#/components/schemas/ClientNotFoundErrorResponse",
    });
    expect(responses["409"].content["application/json"].schema.anyOf).toEqual([
      { $ref: "#/components/schemas/ClientLockedErrorResponse" },
      { $ref: "#/components/schemas/ClientArchivedErrorResponse" },
    ]);

    const delOp = loaded.document.paths["/api/clients/{clientId}"]?.delete as Record<string, unknown>;
    expect((delOp.responses as Record<string, unknown>)["204"]).toBeDefined();
  });

  test.each(["js", "native"])("generateFromRobodev emits models, api, queries, and acl (%s)", async (renderer) => {
    const previousNative = process.env.OPENAPI_CODEGEN_NATIVE;
    process.env.OPENAPI_CODEGEN_NATIVE = renderer === "native" ? "1" : "0";
    try {
      const result = await generateFromRobodev({
        robodev: {
          apiDir,
          schemaModules: [path.join(apiDir, "lib/schemas.ts")],
        },
        config: {
          output,
          format: false,
          incremental: false,
          modelsInCommon: false,
          modelsInModules: true,
          acl: true,
          checkAcl: true,
          restClient: "native",
          restClientImportPath: "@test/rest",
        },
      });

      expect(result.skipped).toBe(false);
      expect(result.routes).toHaveLength(3);
      expect(result.stats.generatedFilesCount).toBeGreaterThan(0);

      const models = await readFile(path.join(output, "clients/clients.models.ts"), "utf8");
      const api = await readFile(path.join(output, "clients/clients.api.ts"), "utf8");
      const acl = await readFile(path.join(output, "clients/clients.acl.ts"), "utf8");

      expect(models).toContain("ClientDtoSchema");
      expect(models).toContain("CreateClientBodySchema");
      expect(api).toContain("/api/clients/");
      expect(acl).toContain('"Client"');
    } finally {
      if (previousNative === undefined) delete process.env.OPENAPI_CODEGEN_NATIVE;
      else process.env.OPENAPI_CODEGEN_NATIVE = previousNative;
    }
  });
});
