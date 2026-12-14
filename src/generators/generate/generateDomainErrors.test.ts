import { OpenAPIV3 } from "openapi-types";
import { describe, expect, it } from "vitest";

import { DEFAULT_GENERATE_OPTIONS } from "@/generators/const/options.const";
import { generateCodeFromOpenAPIDoc } from "@/generators/generateCodeFromOpenAPIDoc";
import { GenerateOptions } from "@/generators/types/options";

type ErrorSpec = {
  domain: string;
  code: number | string;
  description?: string;
  name?: string;
};

function buildErrorSchema(error: ErrorSpec): OpenAPIV3.SchemaObject {
  return {
    type: "object",
    "x-domain-error-domain": error.domain,
    ...(error.name ? { "x-domain-error-name": error.name } : {}),
    properties: {
      code: { type: typeof error.code === "number" ? "number" : "string", enum: [error.code] },
    },
  } as unknown as OpenAPIV3.SchemaObject;
}

function makeDoc(endpointGroups: { errors: { status: number; description?: string; items?: ErrorSpec[] }[] }[][]) {
  const paths: OpenAPIV3.PathsObject = {};
  endpointGroups.forEach((group, groupIndex) => {
    group.forEach((endpoint, endpointIndex) => {
      const responses: OpenAPIV3.ResponsesObject = {
        "204": { description: "OK" },
      };
      for (const err of endpoint.errors) {
        responses[String(err.status)] = {
          description: err.description ?? "",
          ...(err.items?.length
            ? {
                content: {
                  "application/json": {
                    schema:
                      err.items.length === 1
                        ? buildErrorSchema(err.items[0])
                        : { oneOf: err.items.map(buildErrorSchema) },
                  },
                },
              }
            : {}),
        };
      }
      paths[`/tag${groupIndex}/op${endpointIndex}`] = {
        get: {
          tags: [`tag${groupIndex}`],
          operationId: `tag${groupIndex}_op${endpointIndex}`,
          responses,
        },
      };
    });
  });
  return {
    openapi: "3.0.3",
    info: { title: "Domain Errors", version: "1.0.0" },
    paths,
  } satisfies OpenAPIV3.Document;
}

function renderDomainErrors(
  endpointGroups: Parameters<typeof makeDoc>[0],
  options: Partial<GenerateOptions> = {},
): string | undefined {
  const doc = makeDoc(endpointGroups);
  const files = generateCodeFromOpenAPIDoc(doc, {
    ...(DEFAULT_GENERATE_OPTIONS as GenerateOptions),
    generateJsDoc: true,
    ...options,
  });
  return files.find((file) => file.fileName.endsWith("domain-errors.ts"))?.content;
}

function domainErrorGroup(domain: string, code: number, description?: string, name?: string) {
  return {
    errors: [{ status: 400, description, items: [{ domain, code, name }] }],
  };
}

describe("generateDomainErrors", () => {
  it("omits descriptions when JSDoc is disabled", () => {
    const result = renderDomainErrors([[domainErrorGroup("rocket", 1, "Launch failed")]], {
      generateJsDoc: false,
    })!;
    expect(result).not.toContain("/**");
    expect(result).toContain("ERROR_1: 1");
  });

  it("returns undefined when no domain errors exist", () => {
    expect(renderDomainErrors([[{ errors: [{ status: 400 }] }]])).toBeUndefined();
  });

  it("returns undefined for empty data", () => {
    expect(renderDomainErrors([])).toBeUndefined();
  });

  it("generates const and type for a single domain error", () => {
    const result = renderDomainErrors([[domainErrorGroup("rocket", 1001, "Rocket could not launch")]])!;

    expect(result).toContain("export const RocketDomainErrors = {");
    expect(result).toContain("/** Rocket could not launch */");
    expect(result).toContain("ERROR_1001: 1001");
    expect(result).toContain("} as const;");
    expect(result).toContain("export type RocketDomainErrorCode =");
    expect(result).toContain("(typeof RocketDomainErrors)[keyof typeof RocketDomainErrors]");
  });

  it("deduplicates the same domain/code appearing on multiple endpoints in the same tag", () => {
    const result = renderDomainErrors([
      [
        domainErrorGroup("rocket", 1001, "Rocket could not launch"),
        domainErrorGroup("rocket", 1001, "Rocket could not launch"),
      ],
    ])!;

    const matches = result.match(/ERROR_1001/g) ?? [];
    expect(matches).toHaveLength(1);
  });

  it("deduplicates the same domain/code across different tags", () => {
    const result = renderDomainErrors([
      [domainErrorGroup("rocket", 1001, "Rocket could not launch")],
      [domainErrorGroup("rocket", 1001, "Rocket could not launch")],
    ])!;

    const matches = result.match(/ERROR_1001/g) ?? [];
    expect(matches).toHaveLength(1);
  });

  it("groups multiple codes under the same domain", () => {
    const result = renderDomainErrors([
      [domainErrorGroup("rocket", 1001, "Could not launch"), domainErrorGroup("rocket", 1002, "Out of fuel")],
    ])!;

    expect(result).toContain("ERROR_1001: 1001");
    expect(result).toContain("ERROR_1002: 1002");
    // only one const block for the domain
    const matches = result.match(/export const RocketDomainErrors/g) ?? [];
    expect(matches).toHaveLength(1);
  });

  it("generates separate const blocks for different domains", () => {
    const result = renderDomainErrors([[domainErrorGroup("rocket", 1001), domainErrorGroup("user", 2001)]])!;

    expect(result).toContain("export const RocketDomainErrors = {");
    expect(result).toContain("export const UserDomainErrors = {");
  });

  it("sorts codes numerically within a domain", () => {
    const result = renderDomainErrors([
      [domainErrorGroup("rocket", 1003), domainErrorGroup("rocket", 1001), domainErrorGroup("rocket", 1002)],
    ])!;

    const pos1001 = result.indexOf("ERROR_1001");
    const pos1002 = result.indexOf("ERROR_1002");
    const pos1003 = result.indexOf("ERROR_1003");
    expect(pos1001).toBeLessThan(pos1002);
    expect(pos1002).toBeLessThan(pos1003);
  });

  it("sorts domain blocks alphabetically", () => {
    const result = renderDomainErrors([[domainErrorGroup("zebra", 9001), domainErrorGroup("alpha", 1001)]])!;

    expect(result.indexOf("AlphaDomainErrors")).toBeLessThan(result.indexOf("ZebraDomainErrors"));
  });

  it("omits JSDoc comment when description is undefined", () => {
    const result = renderDomainErrors([[domainErrorGroup("rocket", 1001)]])!;

    expect(result).not.toContain("/**");
    expect(result).toContain("ERROR_1001: 1001");
  });

  it("converts kebab-case domain to PascalCase", () => {
    const result = renderDomainErrors([[domainErrorGroup("user-auth", 3001)]])!;

    expect(result).toContain("export const UserAuthDomainErrors = {");
    expect(result).toContain("export type UserAuthDomainErrorCode =");
  });

  it("uses x-domain-error-name as key when present", () => {
    const result = renderDomainErrors([[domainErrorGroup("rocket", 1001, "Could not launch", "COULD_NOT_LAUNCH")]])!;

    expect(result).toContain("COULD_NOT_LAUNCH: 1001");
    expect(result).not.toContain("ERROR_1001");
  });

  it("falls back to ERROR_<code> when name is absent", () => {
    const result = renderDomainErrors([[domainErrorGroup("rocket", 1001, "Could not launch")]])!;

    expect(result).toContain("ERROR_1001: 1001");
    expect(result).not.toContain("COULD_NOT_LAUNCH");
  });

  it("converts underscore domain to PascalCase", () => {
    const result = renderDomainErrors([[domainErrorGroup("push_notification", 4001)]])!;

    expect(result).toContain("export const PushNotificationDomainErrors = {");
  });

  it("emits multiple domain errors from a single EndpointError.domainErrors array and deduplicates", () => {
    const result = renderDomainErrors([
      [
        {
          errors: [
            {
              status: 409,
              description: "Conflict",
              items: [
                { domain: "claims", code: "CLAIMS_ALREADY_OPEN", name: "ClaimsAlreadyOpen" },
                { domain: "claims", code: 4091 },
                { domain: "claims", code: "CLAIMS_ALREADY_OPEN", name: "ClaimsAlreadyOpen" },
                { domain: "invitations", code: "INVITATION_EXPIRED" },
              ],
            },
          ],
        },
      ],
    ])!;

    expect(result).toBe(
      [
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
        "  /** Conflict */",
        '  INVITATION_EXPIRED: "INVITATION_EXPIRED",',
        "} as const;",
        "",
        "export type InvitationsDomainErrorCode = (typeof InvitationsDomainErrors)[keyof typeof InvitationsDomainErrors];",
        "",
      ].join("\n"),
    );
  });
});
