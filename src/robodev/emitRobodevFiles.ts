import { GenerateFileData, GenerateType } from "@/generators/types/generate";
import { GenerateOptions } from "@/generators/types/options";
import { capitalize, decapitalize } from "@/generators/utils/string.utils";

import type { RobodevRouteInfo } from "./loadRobodevDocument";
import { type EmittedNamedSchema, ZodCodeEmitter } from "./zodAstToCode";

interface CompiledParam {
  name: string;
  kind: "path" | "query" | "body";
  required: boolean;
  zodCode: string;
  tsType: string;
}

interface CompiledRoute {
  route: RobodevRouteInfo;
  params: CompiledParam[];
  responseExpr: string;
  responseTypeExpr: string;
  referencedSchemas: Set<string>;
  aclEntries: Array<{ subject: string; action: string }>;
}

const REF_TOKEN = /@@REF:([^@]+)@@/g;
const TYPE_TOKEN = /@@TYPE:([^@]+)@@/g;

function sanitizeVarName(name: string): string {
  return name.replace(/[^A-Za-z0-9_$]+([A-Za-z0-9_$])?/g, (_, next?: string) => (next ? next.toUpperCase() : ""));
}

function formatTagKey(tag: string): string {
  return decapitalize(sanitizeVarName(tag));
}

function formatTagPascal(tag: string): string {
  return capitalize(sanitizeVarName(tag));
}

function importPathFor(targetTag: string, currentTag: string, suffix: string, options: GenerateOptions): string {
  const fileBase = formatTagKey(targetTag);
  if (targetTag === currentTag) {
    return `./${fileBase}.${suffix}`;
  }
  if (options.importPath === "relative") {
    return `../${fileBase}/${fileBase}.${suffix}`;
  }
  return `${options.tsPath}/${fileBase}/${fileBase}.${suffix}`;
}

function sharedImportPath(fileName: string, options: GenerateOptions): string {
  if (options.importPath === "relative") {
    return `../${fileName}`;
  }
  return `${options.tsPath}/${fileName}`;
}

function resolveTokensForModels(
  code: string,
  currentTag: string,
  emitter: ZodCodeEmitter,
  insideLazy: boolean,
): string {
  return code
    .replace(REF_TOKEN, (_, baseName: string) => emitter.formatModelRef(baseName, currentTag, insideLazy))
    .replace(TYPE_TOKEN, (_, baseName: string) => {
      const entry = emitter.schemas.get(baseName);
      if (!entry || entry.ownerTag === currentTag) return baseName;
      return optionsNsType(entry.ownerTag, baseName, emitter);
    });
}

function optionsNsType(ownerTag: string, baseName: string, emitter: ZodCodeEmitter): string {
  return emitter.formatExternalRef(baseName, true).expr;
}

function resolveTokensExternal(code: string, emitter: ZodCodeEmitter): string {
  return code
    .replace(REF_TOKEN, (_, baseName: string) => emitter.formatExternalRef(baseName, false).expr)
    .replace(TYPE_TOKEN, (_, baseName: string) => emitter.formatExternalRef(baseName, true).expr);
}

function topologicalOrder(entries: EmittedNamedSchema[]): EmittedNamedSchema[] {
  const byName = new Map(entries.map((e) => [e.baseName, e]));
  const visited = new Set<string>();
  const ordered: EmittedNamedSchema[] = [];

  const visit = (entry: EmittedNamedSchema) => {
    if (visited.has(entry.baseName)) return;
    visited.add(entry.baseName);
    for (const dep of entry.dependencies) {
      const depEntry = byName.get(dep);
      if (depEntry) visit(depEntry);
    }
    ordered.push(entry);
  };

  for (const entry of entries) visit(entry);
  return ordered;
}

/**
 * Emits models, API clients, React Query hooks, ACL helpers, `app.acl.ts`, and `queryModules.ts`
 * directly from live Robodev `defineApi(...)` definitions — zero OpenAPI JSON intermediate.
 */
export function emitRobodevFiles({
  routes,
  namedSchemas,
  options,
  enumPrefix = "RobodevEnum",
}: {
  routes: RobodevRouteInfo[];
  namedSchemas: Map<object, string>;
  options: GenerateOptions;
  enumPrefix?: string;
}): GenerateFileData[] {
  const defaultTag = options.defaultTag;
  const modelsSuffix = options.configs[GenerateType.Models].namespaceSuffix;
  const modelsFileSuffix = options.configs[GenerateType.Models].outputFileNameSuffix;
  const apiSuffix = options.configs[GenerateType.Endpoints].namespaceSuffix;
  const apiFileSuffix = options.configs[GenerateType.Endpoints].outputFileNameSuffix;
  const queriesSuffix = options.configs[GenerateType.Queries].namespaceSuffix;
  const queriesFileSuffix = options.configs[GenerateType.Queries].outputFileNameSuffix;
  const aclSuffix = options.configs[GenerateType.Acl].namespaceSuffix;
  const aclFileSuffix = options.configs[GenerateType.Acl].outputFileNameSuffix;

  const emitter = new ZodCodeEmitter({
    schemaSuffix: options.schemaSuffix,
    defaultTag,
    modelsInCommon: options.modelsInCommon === true,
    tsNamespaces: options.tsNamespaces,
    lazySchemas: options.lazySchemas === true,
    replaceOptionalWithNullish: options.replaceOptionalWithNullish === true,
    modelsNamespaceSuffix: modelsSuffix,
    enumPrefix,
    namedSchemas,
  });

  // Group routes by normalized tag
  const routesByTag = new Map<string, CompiledRoute[]>();

  for (const route of routes) {
    const tag = route.tag;
    const def = route.definition;
    const referencedSchemas = new Set<string>();
    const params: CompiledParam[] = [];

    // 1. Path params
    for (const match of route.path.matchAll(/\{([A-Za-z_][A-Za-z0-9_]*)\}/g)) {
      params.push({
        name: sanitizeVarName(match[1]),
        kind: "path",
        required: true,
        zodCode: "z.string()",
        tsType: "string",
      });
    }

    // 2. Body param
    if (def.body) {
      const required = !emitter.isOptional(def.body);
      const bodyNamed = def.body && typeof def.body === "object" ? namedSchemas.get(def.body) : undefined;
      const bodyBaseName = bodyNamed ?? `${capitalize(sanitizeVarName(route.operationId))}Body`;
      emitter.registerNamedSchema(bodyBaseName, def.body, tag);
      referencedSchemas.add(bodyBaseName);
      params.push({
        name: "data",
        kind: "body",
        required,
        zodCode: required ? `@@REF:${bodyBaseName}@@` : `@@REF:${bodyBaseName}@@.optional()`,
        tsType: `@@TYPE:${bodyBaseName}@@`,
      });
    }

    // 3. Query params
    if (def.query) {
      for (const q of emitter.extractObjectProperties(def.query, tag, referencedSchemas)) {
        params.push({
          name: sanitizeVarName(q.name),
          kind: "query",
          required: q.required,
          zodCode: q.zodCode,
          tsType: q.tsType,
        });
      }
    }

    // Required params first, optional after (matching openapi-codegen-cli parameter ordering)
    params.sort((a, b) => Number(b.required) - Number(a.required));

    // 4. Response schema
    let responseExpr = "z.void()";
    let responseTypeExpr = "void";
    if (def.response) {
      const respNamed = def.response && typeof def.response === "object" ? namedSchemas.get(def.response) : undefined;
      const respBaseName = respNamed ?? `${capitalize(sanitizeVarName(route.operationId))}Response`;
      emitter.registerNamedSchema(respBaseName, def.response, tag);
      referencedSchemas.add(respBaseName);
      responseExpr = `@@REF:${respBaseName}@@`;
      responseTypeExpr = `@@TYPE:${respBaseName}@@`;
    }

    const aclEntries = (def.acl ?? [])
      .map((entry) => {
        const [subject, action] = entry.split(":");
        return subject && action ? { subject, action } : undefined;
      })
      .filter((entry): entry is { subject: string; action: string } => entry !== undefined);

    const list = routesByTag.get(tag) ?? [];
    list.push({ route, params, responseExpr, responseTypeExpr, referencedSchemas, aclEntries });
    routesByTag.set(tag, list);
  }

  emitter.finalizeOwners();

  // Group emitted schemas by ownerTag
  const schemasByTag = new Map<string, EmittedNamedSchema[]>();
  for (const entry of emitter.schemas.values()) {
    const list = schemasByTag.get(entry.ownerTag) ?? [];
    list.push(entry);
    schemasByTag.set(entry.ownerTag, list);
  }

  const files: GenerateFileData[] = [];
  const allTags = new Set<string>([...routesByTag.keys(), ...schemasByTag.keys()]);
  const output = options.output.replace(/\/+$/, "");

  // 1. Models files
  for (const tag of allTags) {
    const rawSchemas = schemasByTag.get(tag);
    if (!rawSchemas || rawSchemas.length === 0) continue;
    const ordered = topologicalOrder(rawSchemas);
    const fileBase = formatTagKey(tag);
    const nsName = `${formatTagPascal(tag)}${modelsSuffix}`;

    // Cross-tag model imports
    const externalOwners = new Map<string, Set<string>>();
    for (const entry of ordered) {
      for (const dep of entry.dependencies) {
        const depEntry = emitter.schemas.get(dep);
        if (depEntry && depEntry.ownerTag !== tag) {
          let set = externalOwners.get(depEntry.ownerTag);
          if (!set) {
            set = new Set();
            externalOwners.set(depEntry.ownerTag, set);
          }
          set.add(depEntry.schemaName);
        }
      }
    }

    const lines: string[] = [`import { z } from "zod";`];
    for (const [ownerTag, symbols] of externalOwners) {
      const importPath = importPathFor(ownerTag, tag, modelsFileSuffix, options);
      if (options.tsNamespaces) {
        lines.push(`import { ${formatTagPascal(ownerTag)}${modelsSuffix} } from "${importPath}";`);
      } else {
        lines.push(`import { ${[...symbols].join(", ")} } from "${importPath}";`);
      }
    }
    lines.push("");

    if (options.lazySchemas && options.tsNamespaces) {
      lines.push("const once = <T>(create: () => T) => {");
      lines.push("  let value: T | undefined;");
      lines.push("  return () => (value ??= create());");
      lines.push("};");
      lines.push("");
      for (const entry of ordered) {
        const code = resolveTokensForModels(entry.code, tag, emitter, true);
        lines.push(`const ${entry.schemaName} = once(() => ${code});`);
        if (entry.isEnum) {
          lines.push(`const ${entry.baseName} = once(() => ${entry.schemaName}().enum);`);
        }
      }
      lines.push("");
      lines.push(`export const ${nsName} = {`);
      for (const entry of ordered) {
        lines.push(`  get ${entry.schemaName}() {`);
        lines.push(`    return ${entry.schemaName}();`);
        lines.push("  },");
        if (entry.isEnum) {
          lines.push(`  get ${entry.baseName}() {`);
          lines.push(`    return ${entry.baseName}();`);
          lines.push("  },");
        }
      }
      lines.push("};");
      lines.push(`export declare namespace ${nsName} {`);
      for (const entry of ordered) {
        lines.push(`  export type ${entry.baseName} = z.infer<typeof ${nsName}.${entry.schemaName}>;`);
      }
      lines.push("}");
    } else {
      if (options.tsNamespaces) {
        lines.push(`export namespace ${nsName} {`);
      }
      for (const entry of ordered) {
        const code = resolveTokensForModels(entry.code, tag, emitter, false);
        lines.push(`export const ${entry.schemaName} = ${code};`);
        lines.push(`export type ${entry.baseName} = z.infer<typeof ${entry.schemaName}>;`);
        if (entry.isEnum) {
          lines.push(`export const ${entry.baseName} = ${entry.schemaName}.enum;`);
        }
      }
      if (options.tsNamespaces) {
        lines.push("}");
      }
    }

    files.push({
      fileName: `${output}/${fileBase}/${fileBase}.${modelsFileSuffix}.ts`,
      content: `${lines.join("\n")}\n`,
    });
  }

  if (options.modelsOnly) {
    return files;
  }

  // 2. Per-tag API, Queries, ACL files
  const queryModuleNames: string[] = [];
  const appAbilitiesByAction = new Map<string, Set<string>>();

  for (const [tag, tagRoutes] of routesByTag) {
    const fileBase = formatTagKey(tag);
    const tagPascal = formatTagPascal(tag);
    const apiNs = `${tagPascal}${apiSuffix}`;
    const queriesNs = `${tagPascal}${queriesSuffix}`;
    const aclNs = `${tagPascal}${aclSuffix}`;

    queryModuleNames.push(fileBase);

    // Collect model imports needed by API & Queries
    const apiModelImports = new Map<string, Set<string>>();
    const queryModelTypeImports = new Map<string, Set<string>>();
    let needsZod = false;
    let needsZodExtended = false;

    for (const compiled of tagRoutes) {
      if (compiled.responseExpr === "z.void()") needsZod = true;
      for (const p of compiled.params) {
        if (p.zodCode.includes("z.")) needsZod = true;
        if (options.parseRequestParams && p.kind !== "path") needsZodExtended = true;
      }
      for (const baseName of compiled.referencedSchemas) {
        const ref = emitter.formatExternalRef(baseName, false);
        let set = apiModelImports.get(ref.ownerTag);
        if (!set) {
          set = new Set();
          apiModelImports.set(ref.ownerTag, set);
        }
        set.add(ref.symbolName);
        if (!options.tsNamespaces) set.add(baseName);

        let qSet = queryModelTypeImports.get(ref.ownerTag);
        if (!qSet) {
          qSet = new Set();
          queryModelTypeImports.set(ref.ownerTag, qSet);
        }
        qSet.add(baseName);
      }
    }

    // --- API file ---
    const isNativeRest = options.restClient === "native";
    const configType = isNativeRest ? "TransportRequestConfig" : "AxiosRequestConfig";
    const configImportFrom = isNativeRest ? "@povio/openapi-codegen-cli/rest" : "axios";
    const restClientImport = options.restClientImportPath || sharedImportPath("appRestClient", options);

    const apiLines: string[] = [
      `import { AppRestClient } from "${restClientImport}";`,
      `import { type ${configType} } from "${configImportFrom}";`,
    ];
    if (needsZod) apiLines.push(`import { z } from "zod";`);
    if (needsZodExtended) apiLines.push(`import { ZodExtended } from "${options.zodImportPath}";`);
    for (const [ownerTag, symbols] of apiModelImports) {
      const importPath = importPathFor(ownerTag, tag, modelsFileSuffix, options);
      if (options.tsNamespaces) {
        apiLines.push(`import { ${formatTagPascal(ownerTag)}${modelsSuffix} } from "${importPath}";`);
      } else {
        apiLines.push(`import { ${[...symbols].join(", ")} } from "${importPath}";`);
      }
    }
    apiLines.push("");
    if (options.tsNamespaces) apiLines.push(`export namespace ${apiNs} {`);

    for (const compiled of tagRoutes) {
      const { route, params } = compiled;
      const fnName = sanitizeVarName(route.operationId);
      const paramList = params.map(
        (p) => `${p.name}${p.required ? "" : "?"}: ${resolveTokensExternal(p.tsType, emitter)}`,
      );
      paramList.push(`config?: ${configType} & { allowInvalidResponseData?: boolean }`);

      const templatePath = route.path.replaceAll(
        /\{([A-Za-z_][A-Za-z0-9_]*)\}/g,
        (_, name: string) => `\${${sanitizeVarName(name)}}`,
      );
      const resSchemaExpr = resolveTokensExternal(compiled.responseExpr, emitter);
      const bodyParam = params.find((p) => p.kind === "body");
      const queryParams = params.filter((p) => p.kind === "query");

      const callArgs: string[] = [`{ resSchema: ${resSchemaExpr} }`, `\`${templatePath}\``];
      if (bodyParam) {
        const bodyZod = resolveTokensExternal(bodyParam.zodCode, emitter);
        callArgs.push(options.parseRequestParams ? `ZodExtended.parse(${bodyZod}, ${bodyParam.name})` : bodyParam.name);
      } else if (route.method === "post" || route.method === "put" || route.method === "patch") {
        callArgs.push("undefined");
      }

      if (queryParams.length > 0) {
        const qLines = queryParams.map((q) => {
          const qZod = resolveTokensExternal(q.zodCode, emitter);
          const val = options.parseRequestParams
            ? `ZodExtended.parse(${qZod}, ${q.name}, { type: "query", name: ${JSON.stringify(q.name)} })`
            : q.name;
          return `      ${q.name}: ${val},`;
        });
        callArgs.push(`{\n      ...config,\n      params: {\n${qLines.join("\n")}\n      },\n    }`);
      } else {
        callArgs.push("config");
      }

      apiLines.push(`export const ${fnName} = (${paramList.join(", ")}) => {`);
      apiLines.push(`  return AppRestClient.${route.method}(`);
      apiLines.push(`    ${callArgs.join(",\n    ")}`);
      apiLines.push("  );");
      apiLines.push("};");
    }

    if (options.tsNamespaces) apiLines.push("}");
    files.push({
      fileName: `${output}/${fileBase}/${fileBase}.${apiFileSuffix}.ts`,
      content: `${apiLines.join("\n")}\n`,
    });

    // --- ACL file ---
    const aclRoutes = options.acl ? tagRoutes.filter((r) => r.aclEntries.length > 0) : [];
    if (aclRoutes.length > 0) {
      const aclLines: string[] = [`import { type AbilityTuple } from "@casl/ability";`, ""];
      if (options.tsNamespaces) aclLines.push(`export namespace ${aclNs} {`);
      for (const compiled of aclRoutes) {
        const first = compiled.aclEntries[0];
        let set = appAbilitiesByAction.get(first.action);
        if (!set) {
          set = new Set();
          appAbilitiesByAction.set(first.action, set);
        }
        set.add(`"${first.subject}"`);

        const fnName = `canUse${capitalize(sanitizeVarName(compiled.route.operationId))}`;
        aclLines.push(`export const ${fnName} = () => [`);
        aclLines.push(`  "${first.action}",`);
        aclLines.push(`  "${first.subject}",`);
        aclLines.push(`] as AbilityTuple<"${first.action}", "${first.subject}">;`);
      }
      if (options.tsNamespaces) aclLines.push("}");
      files.push({
        fileName: `${output}/${fileBase}/${fileBase}.${aclFileSuffix}.ts`,
        content: `${aclLines.join("\n")}\n`,
      });
    }

    // --- Queries file ---
    const hasQueries = tagRoutes.some((r) => r.route.method === "get");
    const hasMutations = tagRoutes.some((r) => r.route.method !== "get");
    const hasAclCheck = options.checkAcl && aclRoutes.length > 0;

    const rqImports: string[] = [];
    if (hasQueries) rqImports.push("useQuery");
    if (hasMutations) rqImports.push("useMutation");

    const qLines: string[] = [
      `import { type ${configType} } from "${configImportFrom}";`,
      `import { ${rqImports.join(", ")} } from "@tanstack/react-query";`,
      `import { QueryModule } from "${sharedImportPath("queryModules", options)}";`,
    ];
    if (hasMutations && options.mutationEffects) {
      qLines.push(
        `import { useMutationEffects, type MutationEffectsOptions } from "${options.mutationEffectsImportPath}";`,
      );
    }
    if (hasAclCheck) {
      qLines.push(`import { useAclCheck } from "${options.aclCheckImportPath}";`);
      qLines.push(
        options.tsNamespaces
          ? `import { ${aclNs} } from "./${fileBase}.${aclFileSuffix}";`
          : `import { ${aclRoutes.map((r) => `canUse${capitalize(sanitizeVarName(r.route.operationId))}`).join(", ")} } from "./${fileBase}.${aclFileSuffix}";`,
      );
    }
    const queryTypeBindings = [
      "OpenApiQueryConfig",
      ...(hasQueries ? ["type AppQueryOptions"] : []),
      ...(hasMutations ? ["type AppMutationOptions"] : []),
    ];
    qLines.push(`import { ${queryTypeBindings.join(", ")} } from "${options.queryTypesImportPath}";`);

    for (const [ownerTag, symbols] of queryModelTypeImports) {
      const importPath = importPathFor(ownerTag, tag, modelsFileSuffix, options);
      if (options.tsNamespaces) {
        qLines.push(`import type { ${formatTagPascal(ownerTag)}${modelsSuffix} } from "${importPath}";`);
      } else {
        qLines.push(`import type { ${[...symbols].join(", ")} } from "${importPath}";`);
      }
    }
    qLines.push(
      options.tsNamespaces
        ? `import { ${apiNs} } from "./${fileBase}.${apiFileSuffix}";`
        : `import { ${tagRoutes.map((r) => sanitizeVarName(r.route.operationId)).join(", ")} } from "./${fileBase}.${apiFileSuffix}";`,
    );
    qLines.push("");

    if (options.tsNamespaces) qLines.push(`export namespace ${queriesNs} {`);
    qLines.push(`export const moduleName = QueryModule.${fileBase};`);
    qLines.push("");

    if (hasQueries) {
      qLines.push("export const keys = {");
      qLines.push("  all: [moduleName] as const,");
      for (const compiled of tagRoutes.filter((r) => r.route.method === "get")) {
        const fnName = sanitizeVarName(compiled.route.operationId);
        const pTypes = compiled.params.map(
          (p) => `${p.name}${p.required ? "" : "?"}: ${resolveTokensExternal(p.tsType, emitter)}`,
        );
        const pNames = compiled.params.map((p) => p.name);
        qLines.push(
          pNames.length > 0
            ? `  ${fnName}: (${pTypes.join(", ")}) => [...keys.all, "${compiled.route.path}", ${pNames.join(", ")}] as const,`
            : `  ${fnName}: () => [...keys.all, "${compiled.route.path}"] as const,`,
        );
      }
      qLines.push("};");
      qLines.push("");
    }

    for (const compiled of tagRoutes) {
      const fnName = sanitizeVarName(compiled.route.operationId);
      const capFn = capitalize(fnName);
      const apiRef = options.tsNamespaces ? `${apiNs}.${fnName}` : fnName;
      const aclRef = options.tsNamespaces ? `${aclNs}.canUse${capFn}` : `canUse${capFn}`;
      const routeHasAcl = options.checkAcl && compiled.aclEntries.length > 0;
      const paramTypesObj = compiled.params
        .map((p) => `${p.name}${p.required ? "" : "?"}: ${resolveTokensExternal(p.tsType, emitter)}`)
        .join(", ");
      const paramNames = compiled.params.map((p) => p.name);
      const destructured = paramNames.length > 0 ? `{ ${paramNames.join(", ")} }` : "";

      if (compiled.route.method === "get") {
        const hookParams = [
          ...(paramNames.length > 0 ? [`${destructured}: { ${paramTypesObj} }`] : []),
          `options?: AppQueryOptions<typeof ${apiRef}, TData>`,
          ...(options.axiosRequestConfig ? [`config?: ${configType}`] : []),
        ].join(", ");
        const apiCallArgs = [
          ...paramNames,
          `{ ${options.axiosRequestConfig ? "...config, " : ""}allowInvalidResponseData: queryConfig.allowInvalidResponseData, signal }`,
        ].join(", ");

        qLines.push(`export const use${capFn} = <TData>(${hookParams}) => {`);
        qLines.push("  const queryConfig = OpenApiQueryConfig.useConfig();");
        if (routeHasAcl) qLines.push("  const { checkAcl } = useAclCheck();");
        qLines.push("  return useQuery({");
        qLines.push(`    queryKey: keys.${fnName}(${paramNames.join(", ")}),`);
        qLines.push("    queryFn: async ({ signal }: { signal: AbortSignal }) => {");
        if (routeHasAcl) qLines.push(`      checkAcl(${aclRef}());`);
        qLines.push(`      return ${apiRef}(${apiCallArgs});`);
        qLines.push("    },");
        qLines.push("    ...options,");
        qLines.push("  });");
        qLines.push("};");
      } else {
        const varType = paramNames.length > 0 ? `, { ${paramTypesObj} }` : "";
        const effectsSuffix = options.mutationEffects ? " & MutationEffectsOptions" : "";
        const hookParams = [
          `options?: AppMutationOptions<typeof ${apiRef}${varType}>${effectsSuffix}`,
          ...(options.axiosRequestConfig ? [`config?: ${configType}`] : []),
        ].join(", ");
        const apiCallArgs = [...paramNames, ...(options.axiosRequestConfig ? ["config"] : [])].join(", ");

        qLines.push(`export const use${capFn} = (${hookParams}) => {`);
        if (options.mutationDefaultOnError) qLines.push("  const queryConfig = OpenApiQueryConfig.useConfig();");
        if (routeHasAcl) qLines.push("  const { checkAcl } = useAclCheck();");
        if (options.mutationEffects) {
          qLines.push(
            `  const { runMutationEffects } = useMutationEffects<QueryModule.${fileBase}>({ currentModule: moduleName });`,
          );
        }
        qLines.push("  return useMutation({");
        qLines.push(`    mutationFn: (${destructured}) => {`);
        if (routeHasAcl) qLines.push(`      checkAcl(${aclRef}());`);
        qLines.push(`      return ${apiRef}(${apiCallArgs});`);
        qLines.push("    },");
        qLines.push("    ...options,");
        if (options.mutationDefaultOnError) qLines.push("    onError: options?.onError ?? queryConfig.onError,");
        if (options.mutationEffects) {
          qLines.push("    onSuccess: async (resData, variables, onMutateResult, context) => {");
          qLines.push("      await runMutationEffects(resData, variables, options);");
          qLines.push("      options?.onSuccess?.(resData, variables, onMutateResult, context);");
          qLines.push("    },");
        }
        qLines.push("  });");
        qLines.push("};");
      }
      qLines.push("");
    }

    if (options.tsNamespaces) qLines.push("}");
    files.push({
      fileName: `${output}/${fileBase}/${fileBase}.${queriesFileSuffix}.ts`,
      content: `${qLines.join("\n")}\n`,
    });
  }

  // 3. queryModules.ts
  const moduleEntries = [...new Set(queryModuleNames)].sort().map((m) => `  ${m} = "${m}",`);
  files.push({
    fileName: `${output}/queryModules.ts`,
    content: `export enum QueryModule {\n${moduleEntries.join("\n")}\n}\n`,
  });

  // 4. app.acl.ts
  if (options.acl) {
    const appAclLines: string[] = [];
    if (appAbilitiesByAction.size > 0) {
      appAclLines.push(`import type { Ability, AbilityTuple } from "@casl/ability";`);
      appAclLines.push("");
      appAclLines.push("export type AppAbilities =");
      for (const [action, subjects] of appAbilitiesByAction) {
        appAclLines.push(`  | AbilityTuple<"${action}", ${[...subjects].join(" | ")}>`);
      }
      appAclLines.push("");
      appAclLines.push("export type AppAbility = Ability<AppAbilities>;");
    } else {
      appAclLines.push(`import type { Ability, AbilityTuple, Subject } from "@casl/ability";`);
      appAclLines.push("");
      appAclLines.push("export type AppAbilities = AbilityTuple<string, Subject>;");
      appAclLines.push("");
      appAclLines.push("export type AppAbility = Ability<AppAbilities>;");
    }
    files.push({
      fileName: `${output}/app.acl.ts`,
      content: `${appAclLines.join("\n")}\n`,
    });
  }

  return files;
}
