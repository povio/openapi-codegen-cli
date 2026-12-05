import { existsSync, readdirSync, realpathSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { OpenAPIV3 } from "openapi-types";

import { resolveConfig } from "@/generators/core/resolveConfig";
import { runGenerate } from "@/generators/run/generate.runner";
import { IncrementalCache } from "@/generators/run/incremental-cache";
import { findProjectFormatter } from "@/generators/run/oxfmt-formatter";
import type { GenerateAfterWriteHook, GenerateFileFormatter } from "@/generators/types/generate";
import type { GenerateOptions } from "@/generators/types/options";
import { removeStaleGeneratedFiles, writeGenerateFileData } from "@/generators/utils/file.utils";
import { Profiler } from "@/helpers/profile.helper";

import { emitRobodevFiles } from "./emitRobodevFiles";
import { convertZodToOpenApiSchema, isZodSchema, unwrapZodSchema, type ZodToOpenApiContext } from "./zodToOpenApi";

export type RobodevHttpMethod = "get" | "post" | "put" | "patch" | "delete";

export interface RobodevHttpErrorDefinition {
  status: number;
  code: string;
}

export interface RobodevApiDefinition {
  _kind: "robodevApi";
  query?: unknown;
  body?: unknown;
  response?: unknown;
  paginated?: boolean;
  filter?: unknown;
  sortable?: unknown;
  auth?: false | "required" | ((...args: unknown[]) => unknown);
  rawBody?: boolean;
  multipart?: boolean;
  businessLogic?: string;
  acl?: string[];
  operationId?: string;
  resourceGroup?: string;
  errors?: readonly RobodevHttpErrorDefinition[];
  path?: string;
  handler: (...args: unknown[]) => unknown;
}

export interface RobodevRouteInfo {
  filePath: string;
  relativePath: string;
  method: RobodevHttpMethod;
  path: string;
  operationId: string;
  tag: string;
  definition: RobodevApiDefinition;
}

export interface LoadRobodevDocumentOptions {
  /** Directory containing Robodev route files (e.g. `apps/robodev-be/api`). */
  apiDir: string;
  /** URL prefix prepended to file-derived routes. Defaults to `"/api"`. */
  routePrefix?: string;
  /** Directory names skipped when scanning `apiDir`. Defaults to `["lib", "tests", "__tests__"]`. */
  ignoreDirs?: string[];
  /** Optional module paths whose exported Zod schemas should be registered as named `components.schemas`. */
  schemaModules?: string[];
  /** Explicit map of schema name -> Zod schema object to register as named `components.schemas`. */
  namedSchemas?: Record<string, unknown>;
  /** Extract inline `z.enum(...)` schemas into named `components.schemas`. Defaults to `true`. */
  nameInlineEnums?: boolean;
  /** Prefix for auto-named inline enums. Defaults to `"RobodevEnum"`. */
  enumPrefix?: string;
  /** OpenAPI `info` block. */
  info?: OpenAPIV3.InfoObject;
  /** Optional base OpenAPI document (e.g. Starbase built-in auth/storage routes) merged underneath Robodev routes. */
  baseDocument?: OpenAPIV3.Document;
  /** Custom tag derivation per route. */
  deriveTag?: (route: Omit<RobodevRouteInfo, "tag">) => string;
  /** Custom operationId derivation per route. */
  deriveOperationId?: (route: Omit<RobodevRouteInfo, "operationId" | "tag">) => string;
}

export interface RobodevLoadedDocument {
  document: OpenAPIV3.Document;
  routes: RobodevRouteInfo[];
}

const EXPORT_TO_METHOD: Record<string, RobodevHttpMethod> = {
  get: "get",
  post: "post",
  put: "put",
  patch: "patch",
  delete: "delete",
  del: "delete",
};

function isRobodevApiDefinition(value: unknown): value is RobodevApiDefinition {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as RobodevApiDefinition)._kind === "robodevApi" &&
    typeof (value as RobodevApiDefinition).handler === "function"
  );
}

function collectRouteFiles(dir: string, ignoreDirs: Set<string>, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith("_")) continue;
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (ignoreDirs.has(entry.name)) continue;
      collectRouteFiles(fullPath, ignoreDirs, out);
    } else if (
      (entry.name.endsWith(".ts") || entry.name.endsWith(".mts") || entry.name.endsWith(".js")) &&
      !entry.name.endsWith(".test.ts") &&
      !entry.name.endsWith(".spec.ts") &&
      !entry.name.endsWith(".d.ts")
    ) {
      out.push(fullPath);
    }
  }
  return out;
}

function fileToRoutePath(relativePath: string, routePrefix: string, explicitPath?: string): string {
  if (explicitPath) {
    return explicitPath
      .replaceAll(/:([A-Za-z_][A-Za-z0-9_]*)/g, "{$1}")
      .replaceAll(/\*([A-Za-z_][A-Za-z0-9_]*)/g, "{$1}");
  }
  const withoutExt = relativePath.replace(/\.(?:ts|mts|js|mjs)$/, "");
  const segments = withoutExt
    .split(/[/\\]/)
    .filter((segment, index, all) => !(segment === "index" && index === all.length - 1))
    .map((segment) => {
      const catchAll = /^\[\.\.\.(.+)\]$/.exec(segment);
      if (catchAll) return `{${catchAll[1]}}`;
      const param = /^\[(.+)\]$/.exec(segment);
      if (param) return `{${param[1]}}`;
      return segment;
    });
  const prefix = routePrefix.replace(/\/+$/, "");
  return segments.length > 0 ? `${prefix}/${segments.join("/")}` : prefix || "/";
}

function sanitizeOperationId(raw: string): string {
  const cleaned = raw
    .replaceAll(/:([A-Za-z_][A-Za-z0-9_]*)/g, "$1")
    .replaceAll(/\{([A-Za-z_][A-Za-z0-9_]*)\}/g, "$1")
    .replace(/[^A-Za-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return /^[0-9]/.test(cleaned) ? `op_${cleaned}` : cleaned;
}

function defaultDeriveOperationId(method: RobodevHttpMethod, routePath: string, explicit?: string): string {
  if (explicit) return sanitizeOperationId(explicit);
  return sanitizeOperationId(`${method}_${routePath}`);
}

function defaultDeriveTag(routePath: string, routePrefix: string, resourceGroup?: string): string {
  if (resourceGroup) return resourceGroup;
  const prefix = routePrefix.replace(/\/+$/, "");
  const stripped = prefix && routePath.startsWith(`${prefix}/`) ? routePath.slice(prefix.length + 1) : routePath;
  const firstSegment = stripped.split("/").find((s) => s && !s.startsWith("{"));
  return firstSegment ?? "default";
}

function parseAclEntries(acl: string[]): Array<{ subject: string; action: string }> {
  return acl
    .map((entry) => {
      const [subject, action] = entry.split(":");
      return subject && action ? { subject, action } : undefined;
    })
    .filter((entry): entry is { subject: string; action: string } => entry !== undefined);
}

function extractPathParams(routePath: string): OpenAPIV3.ParameterObject[] {
  const params: OpenAPIV3.ParameterObject[] = [];
  for (const match of routePath.matchAll(/\{([A-Za-z_][A-Za-z0-9_]*)\}/g)) {
    params.push({
      name: match[1],
      in: "path",
      required: true,
      schema: { type: "string" },
    });
  }
  return params;
}

function extractQueryParams(querySchema: unknown, ctx: ZodToOpenApiContext): OpenAPIV3.ParameterObject[] {
  const { inner } = unwrapZodSchema(querySchema);
  if (!inner || typeof inner !== "object") return [];
  const converted = convertZodToOpenApiSchema(inner, ctx);
  const resolved =
    "$ref" in converted ? ctx.components[converted.$ref.slice("#/components/schemas/".length)] : converted;
  if (!resolved || resolved.type !== "object" || !resolved.properties) return [];

  const requiredSet = new Set(resolved.required ?? []);
  return Object.entries(resolved.properties).map(([name, schema]) => ({
    name,
    in: "query",
    required: requiredSet.has(name),
    schema,
  }));
}

function errorCodeToSchemaName(code: string): string {
  const pascal = code
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join("");
  return `${pascal || "Http"}ErrorResponse`;
}

function buildErrorResponses(
  errors: readonly RobodevHttpErrorDefinition[],
  ctx: ZodToOpenApiContext,
): Record<string, OpenAPIV3.ResponseObject> {
  const byStatus = new Map<number, string[]>();
  for (const err of errors) {
    const list = byStatus.get(err.status) ?? [];
    if (!list.includes(err.code)) list.push(err.code);
    byStatus.set(err.status, list);
  }
  const responses: Record<string, OpenAPIV3.ResponseObject> = {};
  for (const [status, codes] of byStatus) {
    const refs: OpenAPIV3.ReferenceObject[] = codes.map((code) => {
      const schemaName = errorCodeToSchemaName(code);
      if (!ctx.components[schemaName]) {
        ctx.components[schemaName] = {
          type: "object",
          required: ["error", "message"],
          properties: {
            error: { type: "string", enum: [code] },
            message: { type: "string" },
          },
        };
      }
      return { $ref: `#/components/schemas/${schemaName}` };
    });
    responses[String(status)] = {
      description: codes.join(" | "),
      content: {
        "application/json": {
          schema: refs.length === 1 ? refs[0] : { anyOf: refs },
        },
      },
    };
  }
  return responses;
}

function toPascalCase(name: string): string {
  return name.charAt(0).toUpperCase() + name.slice(1);
}

export interface RobodevLoadedRoutes {
  routes: RobodevRouteInfo[];
  namedSchemas: Map<object, string>;
}

/**
 * Loads Robodev SDK `defineApi(...)` route modules and optional named schema registries directly
 * from `apiDir` — no OpenAPI JSON is constructed.
 */
export async function loadRobodevRoutes(options: LoadRobodevDocumentOptions): Promise<RobodevLoadedRoutes> {
  const apiDir = realpathSync(path.resolve(options.apiDir));
  const routePrefix = options.routePrefix ?? "/api";
  const ignoreDirs = new Set(options.ignoreDirs ?? ["lib", "tests", "__tests__"]);

  const namedSchemas = new Map<object, string>();
  if (options.schemaModules?.length) {
    const loadedModules = await Promise.all(
      options.schemaModules.map((modulePath) => import(pathToFileURL(realpathSync(path.resolve(modulePath))).href)),
    );
    for (const mod of loadedModules) {
      for (const [exportName, value] of Object.entries(mod)) {
        if (isZodSchema(value) && value && typeof value === "object" && !namedSchemas.has(value)) {
          namedSchemas.set(value, toPascalCase(exportName));
        }
      }
    }
  }
  if (options.namedSchemas) {
    for (const [name, value] of Object.entries(options.namedSchemas)) {
      if (isZodSchema(value) && value && typeof value === "object") {
        namedSchemas.set(value, name);
      }
    }
  }

  const routeFiles = collectRouteFiles(apiDir, ignoreDirs).sort();
  const importedModules = await Promise.all(
    routeFiles.map(async (filePath) => ({
      filePath,
      relativePath: path.relative(apiDir, filePath),
      mod: (await import(pathToFileURL(filePath).href)) as Record<string, unknown>,
    })),
  );

  const routes: RobodevRouteInfo[] = [];
  const usedOperationIds = new Set<string>();

  for (const { filePath, relativePath, mod } of importedModules) {
    for (const [exportName, value] of Object.entries(mod)) {
      const method = EXPORT_TO_METHOD[exportName];
      if (!method || !isRobodevApiDefinition(value)) continue;

      const routePath = fileToRoutePath(relativePath, routePrefix, value.path);
      const baseRoute = { filePath, relativePath, method, path: routePath, definition: value };
      let operationId = options.deriveOperationId
        ? options.deriveOperationId(baseRoute)
        : defaultDeriveOperationId(method, routePath, value.operationId);
      if (usedOperationIds.has(operationId)) {
        let suffix = 2;
        while (usedOperationIds.has(`${operationId}_${suffix}`)) suffix++;
        operationId = `${operationId}_${suffix}`;
      }
      usedOperationIds.add(operationId);

      const tag = options.deriveTag
        ? options.deriveTag({ ...baseRoute, operationId })
        : defaultDeriveTag(routePath, routePrefix, value.resourceGroup);

      routes.push({ ...baseRoute, operationId, tag });
    }
  }

  return { routes, namedSchemas };
}

/**
 * Loads Robodev SDK `defineApi(...)` route modules directly from `apiDir` and produces an
 * in-memory `OpenAPIV3.Document` + route manifest without booting Starbase or writing/parsing
 * an intermediate `openapi.json` file.
 */
export async function loadRobodevDocument(options: LoadRobodevDocumentOptions): Promise<RobodevLoadedDocument> {
  const { routes, namedSchemas } = await loadRobodevRoutes(options);

  const components: Record<string, OpenAPIV3.SchemaObject> = {
    ...((options.baseDocument?.components?.schemas as Record<string, OpenAPIV3.SchemaObject> | undefined) ?? {}),
  };

  const ctx: ZodToOpenApiContext = {
    components,
    namedSchemas,
    nameInlineEnums: options.nameInlineEnums ?? true,
    enumPrefix: options.enumPrefix ?? "RobodevEnum",
    inProgress: new Set(),
  };

  const paths: OpenAPIV3.PathsObject = {
    ...(options.baseDocument?.paths ?? {}),
  };

  for (const route of routes) {
    const { method, path: routePath, operationId, tag, definition: value } = route;

    const parameters: OpenAPIV3.ParameterObject[] = [
      ...extractPathParams(routePath),
      ...(value.query ? extractQueryParams(value.query, ctx) : []),
    ];

    const responses: OpenAPIV3.ResponsesObject = {};
    if (value.response) {
      responses["200"] = {
        description: "OK",
        content: {
          "application/json": {
            schema: convertZodToOpenApiSchema(value.response, ctx),
          },
        },
      };
    } else {
      responses["204"] = { description: "No Content" };
    }

    if (value.errors?.length) {
      Object.assign(responses, buildErrorResponses(value.errors, ctx));
    }
    if (value.auth && !responses["401"]) {
      responses["401"] = { description: "Unauthorized" };
    }
    const aclEntries = value.acl?.length ? parseAclEntries(value.acl) : [];
    if (aclEntries.length > 0 && !responses["403"]) {
      responses["403"] = { description: "Forbidden" };
    }

    const operation: Record<string, unknown> = {
      operationId,
      tags: [tag],
      ...(parameters.length > 0 ? { parameters } : {}),
      ...(value.body
        ? {
            requestBody: {
              required: !unwrapZodSchema(value.body).optional,
              content: {
                [value.multipart ? "multipart/form-data" : "application/json"]: {
                  schema: convertZodToOpenApiSchema(value.body, ctx),
                },
              },
            },
          }
        : {}),
      responses,
      ...(value.auth ? { security: [{ Authorization: [] }] } : {}),
      ...(value.businessLogic ? { "x-bl": value.businessLogic } : {}),
      ...(aclEntries.length > 0 ? { "x-acl": aclEntries } : {}),
      ...(value.multipart ? { "x-media-upload": true } : {}),
    };

    const pathItem = (paths[routePath] ?? {}) as Record<string, unknown>;
    pathItem[method] = operation;
    paths[routePath] = pathItem as OpenAPIV3.PathItemObject;
  }

  const document: OpenAPIV3.Document = {
    openapi: "3.0.3",
    info: options.info ?? options.baseDocument?.info ?? { title: "Robodev API", version: "1.0.0" },
    ...(options.baseDocument?.servers ? { servers: options.baseDocument.servers } : {}),
    paths,
    components: {
      ...(options.baseDocument?.components ?? {}),
      schemas: components,
    },
  };

  return { document, routes };
}

/**
 * Loads Robodev SDK routes directly from `robodev.apiDir` and emits models, API clients,
 * React Query hooks, and ACL files directly from the live Zod ASTs — zero OpenAPI JSON
 * serialization or parsing. (Falls back to OpenAPI document merging only when `baseDocument`
 * is explicitly supplied.)
 */
export async function generateFromRobodev({
  robodev,
  config,
  formatGeneratedFile,
  onAfterWrite,
  profiler = new Profiler(process.env.OPENAPI_CODEGEN_PROFILE === "1"),
}: {
  robodev: LoadRobodevDocumentOptions;
  config: Partial<GenerateOptions>;
  formatGeneratedFile?: GenerateFileFormatter;
  onAfterWrite?: GenerateAfterWriteHook;
  profiler?: Profiler;
}) {
  if (robodev.baseDocument) {
    const loaded = await loadRobodevDocument(robodev);
    const result = await runGenerate({
      fileConfig: {
        input: path.resolve(robodev.apiDir),
        ...config,
      },
      openApiDoc: loaded.document,
      formatGeneratedFile,
      onAfterWrite,
      profiler,
    });
    return { ...result, routes: loaded.routes };
  }

  const resolvedConfig = profiler.runSync("config.resolve", () =>
    resolveConfig({
      fileConfig: {
        input: path.resolve(robodev.apiDir),
        ...config,
      },
      params: {},
    }),
  );

  const { routes, namedSchemas } = await profiler.runAsync("robodev.load", () => loadRobodevRoutes(robodev));
  const filesData = profiler.runSync("robodev.emit", () =>
    emitRobodevFiles({
      routes,
      namedSchemas,
      options: resolvedConfig,
      enumPrefix: robodev.enumPrefix,
    }),
  );

  const outputExists = existsSync(resolvedConfig.output);
  const projectFormatter =
    !formatGeneratedFile && resolvedConfig.format
      ? profiler.runSync("format.find", () => findProjectFormatter(resolvedConfig.output, resolvedConfig.formatter))
      : undefined;
  const formatterId = formatGeneratedFile ? "custom" : (projectFormatter?.fingerprint ?? "");
  const cache = resolvedConfig.incremental ? new IncrementalCache(resolvedConfig.output, formatterId) : undefined;

  if (resolvedConfig.clearOutput) {
    profiler.runSync("files.removeStaleGenerated", () => {
      removeStaleGeneratedFiles({ output: resolvedConfig.output, filesData, options: resolvedConfig });
    });
  }

  const changedFiles = cache ? profiler.runSync("incremental.diff", () => cache.changedFiles(filesData)) : filesData;
  const perFileFormatter =
    changedFiles.length > 0
      ? (formatGeneratedFile ??
        (projectFormatter?.load ? await profiler.runAsync("format.load", () => projectFormatter.load!()) : undefined))
      : undefined;

  const writtenPaths = await profiler.runAsync("files.write", () =>
    writeGenerateFileData(changedFiles, {
      formatGeneratedFile: perFileFormatter,
      skipExistingCheck: !outputExists,
    }),
  );

  if (writtenPaths.length > 0) {
    if (projectFormatter?.formatBatch) {
      await profiler.runAsync("format.batch", () => projectFormatter.formatBatch!(writtenPaths));
    }
    if (onAfterWrite) {
      await profiler.runAsync("files.afterWrite", async () => {
        await onAfterWrite(writtenPaths);
      });
    }
  }

  const moduleDirs = new Set(
    filesData
      .map((file) => path.relative(resolvedConfig.output, file.fileName).split(path.sep))
      .filter((parts) => parts.length > 1)
      .map((parts) => parts[0]),
  );
  const stats = {
    generatedFilesCount: filesData.length,
    generatedModulesCount: moduleDirs.size,
  };

  if (cache) {
    const cacheKey = IncrementalCache.key([
      "robodev-direct",
      formatterId,
      JSON.stringify(resolvedConfig),
      ...filesData.map((f) => `${f.fileName}:${f.content.length}`),
    ]);
    cache.save(cacheKey, filesData, stats);
  }

  return {
    skipped: writtenPaths.length === 0 && changedFiles.length === 0,
    config: resolvedConfig,
    stats,
    routes,
    writtenPaths,
  };
}
