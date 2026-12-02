import { OpenAPIV3 } from "openapi-types";
import { describe, expect, test } from "vitest";

import { DEFAULT_GENERATE_OPTIONS } from "@/generators/const/options.const";
import { getDataFromOpenAPIDoc } from "@/generators/core/getDataFromOpenAPIDoc";
import { generateCodeFromOpenAPIDoc } from "@/generators/generateCodeFromOpenAPIDoc";
import { GenerateOptions } from "@/generators/types/options";

import { generateFilesFromNativeOpenAPI } from "./generateFilesFromNativeOpenAPI";

function buildUnionDomainErrorsDoc(): OpenAPIV3.Document {
  return {
    openapi: "3.0.3",
    info: { title: "Union Domain Errors", version: "1.0.0" },
    paths: {
      "/common/club-person-invitations/accept": {
        post: {
          tags: ["invitations"],
          operationId: "acceptClubPersonInvitation",
          responses: {
            "204": { description: "Accepted" },
            "409": {
              description: "Conflict",
              content: {
                "application/json": {
                  schema: {
                    anyOf: [
                      { $ref: "#/components/schemas/GeneralErrorResponse" },
                      { $ref: "#/components/schemas/ClaimsAlreadyOpenErrorResponse" },
                      { $ref: "#/components/schemas/NestedUnionErrorResponse" },
                    ],
                  },
                },
              },
            },
          },
        },
      },
      "/common/club-person-invitations/decline": {
        post: {
          tags: ["invitations"],
          operationId: "declineClubPersonInvitation",
          responses: {
            "204": { description: "Declined" },
            "400": {
              description: "Bad request",
              content: {
                "application/json": {
                  schema: {
                    oneOf: [
                      { $ref: "#/components/schemas/GeneralErrorResponse" },
                      { $ref: "#/components/schemas/ClaimsAlreadyOpenErrorResponse" },
                      {
                        type: "object",
                        "x-domain-error-domain": "invitations",
                        "x-domain-error-name": "InvitationExpired",
                        properties: {
                          code: { type: "string", enum: ["INVITATION_EXPIRED"] },
                          message: { type: "string" },
                        },
                      } as unknown as OpenAPIV3.SchemaObject,
                      {
                        type: "object",
                        "x-domain-error-domain": "invitations",
                        properties: {
                          code: { type: "string", enum: ["MULTIPLE_A", "MULTIPLE_B"] },
                        },
                      } as unknown as OpenAPIV3.SchemaObject,
                    ],
                  },
                },
              },
            },
            "422": {
              description: "Direct domain error",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/DirectDomainErrorResponse" },
                },
              },
            },
          },
        },
      },
      "/common/club-person-invitations/cyclic": {
        post: {
          tags: ["invitations"],
          operationId: "cyclicDomainError",
          responses: {
            "204": { description: "OK" },
            "500": {
              description: "Cyclic error",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/CyclicErrorUnionA" },
                },
              },
            },
          },
        },
      },
    },
    components: {
      schemas: {
        GeneralErrorResponse: {
          type: "object",
          properties: {
            code: { type: "string" },
            message: { type: "string" },
          },
        },
        ClaimsAlreadyOpenErrorResponse: {
          type: "object",
          "x-domain-error-domain": "claims",
          "x-domain-error-name": "ClaimsAlreadyOpen",
          properties: {
            code: { type: "string", enum: ["CLAIMS_ALREADY_OPEN"] },
            message: { type: "string" },
          },
        } as unknown as OpenAPIV3.SchemaObject,
        NestedLeafNumericErrorResponse: {
          type: "object",
          "x-domain-error-domain": "claims",
          properties: {
            code: { type: "number", enum: [4091] },
            message: { type: "string" },
          },
        } as unknown as OpenAPIV3.SchemaObject,
        NestedUnionErrorResponse: {
          oneOf: [
            { $ref: "#/components/schemas/GeneralErrorResponse" },
            { $ref: "#/components/schemas/NestedLeafNumericErrorResponse" },
          ],
        },
        DirectDomainErrorResponse: {
          type: "object",
          "x-domain-error-domain": "billing",
          "x-domain-error-name": "BillingLocked",
          properties: {
            code: { type: "number", enum: [5001] },
            message: { type: "string" },
          },
        } as unknown as OpenAPIV3.SchemaObject,
        CyclicErrorUnionA: {
          anyOf: [
            { $ref: "#/components/schemas/CyclicErrorUnionB" },
            { $ref: "#/components/schemas/CyclicLeafErrorResponse" },
          ],
        },
        CyclicErrorUnionB: {
          oneOf: [{ $ref: "#/components/schemas/CyclicErrorUnionA" }],
        },
        CyclicLeafErrorResponse: {
          type: "object",
          "x-domain-error-domain": "system",
          "x-domain-error-name": "CyclicFailure",
          properties: {
            code: { type: "string", enum: ["CYCLIC_FAILURE"] },
          },
        } as unknown as OpenAPIV3.SchemaObject,
      },
    },
  };
}

describe("union domain errors (JS + Rust native parity)", () => {
  const options: GenerateOptions = {
    ...(DEFAULT_GENERATE_OPTIONS as GenerateOptions),
    output: "output",
    generateJsDoc: true,
    extractEnums: true,
  };

  test("collects domain errors across single, anyOf, oneOf, nested, inline, and cyclic schemas without inline-enum errors", () => {
    const doc = buildUnionDomainErrorsDoc();
    const defaultOptions: GenerateOptions = {
      ...options,
      generateJsDoc: false,
    };
    const { resolver } = getDataFromOpenAPIDoc(doc, defaultOptions);
    const inlineEnumErrors = resolver.validationErrors.filter((error) => error.type === "not-allowed-inline-enum");
    expect(inlineEnumErrors).toEqual([]);

    const jsFilesDefault = generateCodeFromOpenAPIDoc(doc, defaultOptions);
    const nativeFilesDefault = generateFilesFromNativeOpenAPI(JSON.stringify(doc), false, defaultOptions);
    expect(nativeFilesDefault).toEqual(jsFilesDefault);

    const jsFilesWithJsDoc = generateCodeFromOpenAPIDoc(doc, options);
    const nativeFilesWithJsDoc = generateFilesFromNativeOpenAPI(JSON.stringify(doc), false, options);
    const jsDomainErrors = jsFilesWithJsDoc.find(({ fileName }) => fileName.endsWith("domain-errors.ts"))?.content;
    const nativeDomainErrors = nativeFilesWithJsDoc?.find(({ fileName }) =>
      fileName.endsWith("domain-errors.ts"),
    )?.content;
    expect(nativeDomainErrors).toBe(jsDomainErrors);
    expect(jsDomainErrors).toBe(
      [
        "export const BillingDomainErrors = {",
        "  /** Direct domain error */",
        "  BillingLocked: 5001,",
        "} as const;",
        "",
        "export type BillingDomainErrorCode = (typeof BillingDomainErrors)[keyof typeof BillingDomainErrors];",
        "",
        "export const ClaimsDomainErrors = {",
        "  /** Conflict */",
        "  ERROR_4091: 4091,",
        "  /** Conflict */",
        '  ClaimsAlreadyOpen: "CLAIMS_ALREADY_OPEN",',
        "} as const;",
        "",
        "export type ClaimsDomainErrorCode = (typeof ClaimsDomainErrors)[keyof typeof ClaimsDomainErrors];",
        "",
        "export const InvitationsDomainErrors = {",
        "  /** Bad request */",
        '  InvitationExpired: "INVITATION_EXPIRED",',
        "} as const;",
        "",
        "export type InvitationsDomainErrorCode = (typeof InvitationsDomainErrors)[keyof typeof InvitationsDomainErrors];",
        "",
        "export const SystemDomainErrors = {",
        "  /** Cyclic error */",
        '  CyclicFailure: "CYCLIC_FAILURE",',
        "} as const;",
        "",
        "export type SystemDomainErrorCode = (typeof SystemDomainErrors)[keyof typeof SystemDomainErrors];",
        "",
      ].join("\n"),
    );
  });

  test("preserves exact single-schema domain error behavior", () => {
    const doc: OpenAPIV3.Document = {
      openapi: "3.0.3",
      info: { title: "Single Domain Error", version: "1.0.0" },
      paths: {
        "/items": {
          post: {
            tags: ["items"],
            operationId: "createItem",
            responses: {
              "204": { description: "Created" },
              "400": {
                description: "Item already exists",
                content: {
                  "application/json": {
                    schema: { $ref: "#/components/schemas/ItemExistsError" },
                  },
                },
              },
            },
          },
        },
      },
      components: {
        schemas: {
          ItemExistsError: {
            type: "object",
            "x-domain-error-domain": "item",
            "x-domain-error-name": "ItemExists",
            properties: {
              code: { type: "number", enum: [1001] },
            },
          } as unknown as OpenAPIV3.SchemaObject,
        },
      },
    };

    const jsFiles = generateCodeFromOpenAPIDoc(doc, options);
    const nativeFiles = generateFilesFromNativeOpenAPI(JSON.stringify(doc), false, options);

    expect(nativeFiles).toEqual(jsFiles);

    const domainErrorsFile = jsFiles.find(({ fileName }) => fileName.endsWith("domain-errors.ts"))?.content;
    expect(domainErrorsFile).toBe(
      [
        "export const ItemDomainErrors = {",
        "  /** Item already exists */",
        "  ItemExists: 1001,",
        "} as const;",
        "",
        "export type ItemDomainErrorCode = (typeof ItemDomainErrors)[keyof typeof ItemDomainErrors];",
        "",
      ].join("\n"),
    );
  });
});
