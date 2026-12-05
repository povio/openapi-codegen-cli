import { OpenAPIV3 } from "openapi-types";
import { describe, expect, test } from "vitest";

import { DEFAULT_GENERATE_OPTIONS } from "@/generators/const/options.const";
import { generateCodeFromOpenAPIDoc } from "@/generators/generateCodeFromOpenAPIDoc";
import { GenerateOptions } from "@/generators/types/options";

import { generateFilesFromNativeOpenAPI } from "./generateFilesFromNativeOpenAPI";

function buildNestedAclConditionsDoc(): OpenAPIV3.Document {
  return {
    openapi: "3.0.3",
    info: { title: "Nested ACL Conditions", version: "1.0.0" },
    paths: {
      "/common/clubs": {
        get: {
          tags: ["commonClubs"],
          operationId: "paginate",
          "x-acl": [
            {
              action: "read",
              subject: "Clubs",
              conditions: { industryId: "$query.filter.industryId" },
            },
          ],
          parameters: [
            {
              name: "filter",
              in: "query",
              required: false,
              schema: { $ref: "#/components/schemas/ClubFilterDto" },
            },
          ],
          responses: {
            "200": {
              description: "OK",
              content: { "application/json": { schema: { type: "array", items: { type: "string" } } } },
            },
            "403": { description: "Forbidden" },
          },
        } as unknown as OpenAPIV3.OperationObject,
      },
      "/common/clubs/by-club": {
        get: {
          tags: ["commonClubs"],
          operationId: "getByClub",
          "x-acl": [
            {
              action: "read",
              subject: "Clubs",
              conditions: { clubId: "$query.clubId" },
            },
          ],
          parameters: [
            {
              name: "clubId",
              in: "query",
              required: false,
              schema: { type: "string" },
            },
          ],
          responses: {
            "200": {
              description: "OK",
              content: { "application/json": { schema: { type: "string" } } },
            },
            "403": { description: "Forbidden" },
          },
        } as unknown as OpenAPIV3.OperationObject,
      },
      "/common/clubs/{id}": {
        get: {
          tags: ["commonClubs"],
          operationId: "getById",
          "x-acl": [
            {
              action: "read",
              subject: "Clubs",
              conditions: { clubId: "$params.id" },
            },
          ],
          parameters: [
            {
              name: "id",
              in: "path",
              required: true,
              schema: { type: "string" },
            },
          ],
          responses: {
            "200": {
              description: "OK",
              content: { "application/json": { schema: { type: "string" } } },
            },
            "403": { description: "Forbidden" },
          },
        } as unknown as OpenAPIV3.OperationObject,
      },
      "/common/club-transfers/requests": {
        post: {
          tags: ["commonClubTransfers"],
          operationId: "createRequest",
          "x-acl": [
            {
              action: "edit",
              subject: "ClubTransfers",
              conditions: { clubId: "$body.sourceClubId" },
            },
          ],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/CreateTransferRequestDto" },
              },
            },
          },
          responses: {
            "204": { description: "Created" },
            "403": { description: "Forbidden" },
          },
        } as unknown as OpenAPIV3.OperationObject,
      },
      "/common/club-transfers/deep": {
        post: {
          tags: ["commonClubTransfers"],
          operationId: "deepNested",
          "x-acl": [
            {
              action: "edit",
              subject: "ClubTransfers",
              conditions: { clubId: "$body.nested.target-club" },
            },
          ],
          requestBody: {
            required: false,
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/DeepTransferRequestDto" },
              },
            },
          },
          responses: {
            "204": { description: "Created" },
            "403": { description: "Forbidden" },
          },
        } as unknown as OpenAPIV3.OperationObject,
      },
    },
    components: {
      schemas: {
        ClubFilterDto: {
          type: "object",
          required: ["industryId"],
          properties: {
            industryId: { type: "string" },
          },
        },
        CreateTransferRequestDto: {
          type: "object",
          required: ["sourceClubId"],
          properties: {
            sourceClubId: { type: "string" },
          },
        },
        DeepTransferRequestDto: {
          type: "object",
          properties: {
            nested: {
              type: "object",
              properties: {
                "target-club": { type: "string" },
              },
            },
          },
        },
      },
    },
  };
}

describe("nested ACL condition paths in renderAclCheckCall (JS + Rust native parity)", () => {
  const options: GenerateOptions = {
    ...(DEFAULT_GENERATE_OPTIONS as GenerateOptions),
    output: "output",
    acl: true,
    checkAcl: true,
  };

  test("resolves nested $query.filter.*, $body.*, and renamed $params.* paths identically in JS and Rust", () => {
    const doc = buildNestedAclConditionsDoc();
    const jsFiles = generateCodeFromOpenAPIDoc(doc, options);
    const nativeFiles = generateFilesFromNativeOpenAPI(JSON.stringify(doc), false, options);

    expect(nativeFiles).toEqual(jsFiles);

    const clubsAcl = jsFiles.find(({ fileName }) => fileName.endsWith("commonClubs.acl.ts"))!.content;
    const clubsQueries = jsFiles.find(({ fileName }) => fileName.endsWith("commonClubs.queries.ts"))!.content;
    const transfersQueries = jsFiles.find(({ fileName }) =>
      fileName.endsWith("commonClubTransfers.queries.ts"),
    )!.content;

    // Optional parent query param keeps nested condition optional so `filter?.industryId` typechecks
    expect(clubsAcl).toContain("export const canUsePaginate = (\n  object?: { industryId?: string,  }");
    expect(clubsQueries).toContain("checkAcl(CommonClubsAcl.canUsePaginate({ industryId: filter?.industryId } ));");
    expect(clubsQueries).toContain("checkAcl(CommonClubsAcl.canUseGetByClub({ clubId } ));");
    expect(clubsQueries).toContain("checkAcl(CommonClubsAcl.canUseGetById({ clubId: id } ));");
    expect(transfersQueries).toContain(
      "checkAcl(CommonClubTransfersAcl.canUseCreateRequest({ clubId: data?.sourceClubId } ));",
    );
    expect(transfersQueries).toContain(
      'checkAcl(CommonClubTransfersAcl.canUseDeepNested({ clubId: data?.nested?.["target-club"] } ));',
    );
  });

  test("resolves nullable allOf and composite untyped ACL conditions without emitting empty types", () => {
    const doc: OpenAPIV3.Document = {
      openapi: "3.0.3",
      info: { title: "Nullable AllOf ACL Conditions", version: "1.0.0" },
      paths: {
        "/employees/permissions": {
          get: {
            tags: ["employeePermissions"],
            operationId: "listPermissions",
            "x-acl": [
              {
                action: "Read",
                subject: "Permission",
                conditions: {
                  context: "$.filter.context",
                  scope: "$.filter.scope",
                },
              },
            ],
            parameters: [
              {
                name: "filter",
                in: "query",
                required: false,
                schema: {
                  nullable: true,
                  allOf: [{ $ref: "#/components/schemas/EmployeePermissionFilterDto" }],
                },
              },
            ],
            responses: {
              "200": {
                description: "OK",
                content: { "application/json": { schema: { type: "array", items: { type: "string" } } } },
              },
              "403": { description: "Forbidden" },
            },
          } as unknown as OpenAPIV3.OperationObject,
        },
      },
      components: {
        schemas: {
          EmployeePermissionFilterDto: {
            type: "object",
            properties: {
              context: {
                anyOf: [{ type: "string" }, { type: "null" }],
              } as unknown as OpenAPIV3.SchemaObject,
              scope: {
                anyOf: [{ type: "string" }, { type: "number" }],
              },
            },
          },
        },
      },
    };

    const jsFiles = generateCodeFromOpenAPIDoc(doc, options);
    const nativeFiles = generateFilesFromNativeOpenAPI(JSON.stringify(doc), false, options);

    expect(nativeFiles).toEqual(jsFiles);

    const acl = jsFiles.find(({ fileName }) => fileName.endsWith("employeePermissions.acl.ts"))!.content;
    const ability = jsFiles.find(({ fileName }) => fileName.endsWith("app.ability.ts"))!.content;
    const queries = jsFiles.find(({ fileName }) => fileName.endsWith("employeePermissions.queries.ts"))!.content;

    expect(acl).not.toContain("context?: ,");
    expect(acl).not.toContain("scope?: ,");
    expect(acl).toContain("context?: string,");
    expect(acl).toContain("scope?: unknown,");
    expect(ability).toContain("context?: string, scope?: unknown,");
    expect(queries).toContain(
      "checkAcl(EmployeePermissionsAcl.canUseListPermissions({ context: filter?.context, scope: filter?.scope } ));",
    );

    // Also verify nullable allOf wrapping a $ref component emits the component type (never empty).
    const refDoc: OpenAPIV3.Document = {
      ...doc,
      components: {
        schemas: {
          PermissionContext: { type: "string", enum: ["global", "club"] },
          EmployeePermissionFilterDto: {
            type: "object",
            properties: {
              context: { nullable: true, allOf: [{ $ref: "#/components/schemas/PermissionContext" }] },
              scope: { anyOf: [{ type: "string" }, { type: "number" }] },
            },
          },
        },
      },
    };
    const refFiles = generateCodeFromOpenAPIDoc(refDoc, options);
    const refAcl = refFiles.find(({ fileName }) => fileName.endsWith("employeePermissions.acl.ts"))!.content;
    const refAbility = refFiles.find(({ fileName }) => fileName.endsWith("app.ability.ts"))!.content;
    expect(refAcl).toContain("context?: EmployeePermissionsModels.PermissionContext,");
    expect(refAcl).toContain("scope?: unknown,");
    expect(refAbility).toContain("context?: EmployeePermissionsModels.PermissionContext, scope?: unknown,");
  });
});
