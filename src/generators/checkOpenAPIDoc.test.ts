import type { OpenAPIV3 } from "openapi-types";
import { describe, expect, test, vi } from "vitest";

import * as cliHelper from "@/helpers/cli.helper";

import { checkOpenAPIDoc } from "./checkOpenAPIDoc";
import { DEFAULT_GENERATE_OPTIONS } from "./const/options.const";

const json = (schema: OpenAPIV3.SchemaObject | OpenAPIV3.ReferenceObject) => ({
  content: { "application/json": { schema } },
});

function document(paths: OpenAPIV3.PathsObject): OpenAPIV3.Document {
  return {
    openapi: "3.0.3",
    info: { title: "Validation", version: "1" },
    paths,
    components: {
      schemas: {
        Item: { type: "object", properties: { id: { type: "string" }, officeId: { type: "string" } } },
      },
    },
  };
}

function check(paths: OpenAPIV3.PathsObject) {
  vi.spyOn(cliHelper, "log").mockImplementation(() => {});
  try {
    return checkOpenAPIDoc(document(paths), DEFAULT_GENERATE_OPTIONS);
  } finally {
    vi.restoreAllMocks();
  }
}

const item = { description: "Item", ...json({ $ref: "#/components/schemas/Item" }) };

describe("checkOpenAPIDoc", () => {
  test("reports no errors for a valid document", () => {
    expect(
      check({
        "/items/{id}": {
          get: {
            operationId: "getItem",
            parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
            responses: { "200": item },
          },
        },
      }),
    ).toEqual([]);
  });

  test("reports path parameters the operation does not declare", () => {
    expect(
      check({
        "/offices/{officeId}/items/{id}": {
          get: {
            operationId: "getItem",
            parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
            responses: { "200": item },
          },
        },
      }),
    ).toEqual([
      { type: "missing-path-parameter", message: "Path /offices/{officeId}/items/{id} is missing [officeId]" },
    ]);
  });

  test("reports a 200 response without content", () => {
    expect(
      check({ "/items": { delete: { operationId: "deleteItems", responses: { "200": { description: "Deleted" } } } } }),
    ).toEqual([
      {
        type: "invalid-status-code",
        message: "Operation deleteItems expected HTTP status code 204 (No Content) but received 200 (OK)",
      },
    ]);
  });

  test("reports operation ids that are not valid identifiers", () => {
    expect(check({ "/items": { get: { operationId: "list-items", responses: { "200": item } } } })).toEqual([
      { type: "invalid-operation-id", message: "Operation list-items" },
    ]);
  });

  test("reports missing 401 and 403 responses", () => {
    expect(
      check({
        "/items": {
          post: {
            security: [{ Authorization: [] }],
            "x-acl": [{ action: "create", subject: "Item" }],
            responses: { "201": item },
          } as OpenAPIV3.OperationObject,
        },
      }),
    ).toEqual([
      { type: "missing-status-code", message: "Missing HTTP status code 401 (Unauthorized) in operation post /items" },
      { type: "missing-status-code", message: "Missing HTTP status code 403 (Forbidden) in operation post /items" },
    ]);
  });

  test("reports multiple success responses", () => {
    expect(
      check({
        "/items": {
          put: { operationId: "putItems", responses: { "200": item, "201": item, "404": { description: "" } } },
        },
      }),
    ).toEqual([
      {
        type: "multiple-success-status-codes",
        message: "Operation putItems has multiple success HTTP status codes: 200 (OK), 201 (Created)",
      },
    ]);
  });

  test("reports ACL conditions no parameter or body property provides", () => {
    expect(
      check({
        "/items": {
          get: {
            operationId: "listItems",
            "x-acl": [{ action: "read", subject: "Item", conditions: { officeId: "$params.officeId" } }],
            responses: { "200": item, "403": { description: "Forbidden" } },
          } as OpenAPIV3.OperationObject,
        },
      }),
    ).toEqual([
      {
        type: "missing-acl-condition-property",
        message: "Condition property officeId is not found in parameters or body in operation listItems",
      },
    ]);
  });

  test("reports every error of every operation in document order", () => {
    const errors = check({
      "/a/{id}": { get: { operationId: "a-b", responses: { "200": { description: "" }, "201": item } } },
      "/b": { post: { security: [{ Authorization: [] }], responses: { "201": item } } },
    });
    expect(errors.map(({ type }) => type)).toEqual([
      "invalid-operation-id",
      "missing-path-parameter",
      "invalid-status-code",
      "multiple-success-status-codes",
      "missing-status-code",
    ]);
  });
});
