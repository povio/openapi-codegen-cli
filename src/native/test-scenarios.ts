/** Test-only option scenarios and fixtures for exercising the native renderer across configurations. */
import { DEFAULT_GENERATE_OPTIONS } from "@/generators/const/options.const";
import { resolveConfig } from "@/generators/core/resolveConfig";
import type { GenerateOptions } from "@/generators/types/options";
import { generateFilesFromNativeOpenAPI, supportsCompleteNativeRender } from "@/native/generateFilesFromNativeOpenAPI";

export type Scenario = { name: string; options: Partial<GenerateOptions>; invalid?: string };
const layoutKeys = [
  "splitByTags",
  "tsNamespaces",
  "modelsInCommon",
  "modelsInModules",
  "modelsOnly",
  "treeShakeableNamespaces",
  "lazySchemas",
] as const;
type LayoutKey = (typeof layoutKeys)[number];
type LifecycleKey = "input" | "output" | "clearOutput" | "incremental" | "format";
type OptionKey = Exclude<keyof GenerateOptions, LayoutKey | LifecycleKey>;
const bool = <K extends OptionKey>(key: K) =>
  [false, true].map((value) => ({ [key]: value }) as Partial<GenerateOptions>);
const configs = DEFAULT_GENERATE_OPTIONS.configs;

// Every renderer option must have representative values; adding an option fails typechecking
// until its coverage is classified. Strings/arrays have unbounded domains, so these are examples.
export const optionCases = {
  defaultTag: [{ defaultTag: "Shared" }],
  includeTags: [{ includeTags: ["pet"] }, { includeTags: ["PET"], excludeTags: ["pet"] }],
  excludeTags: [{ excludeTags: ["pet"] }],
  excludePathRegex: [{ excludePathRegex: "^/pet" }],
  excludeRedundantZodSchemas: bool("excludeRedundantZodSchemas"),
  includeSchemas: [{ includeSchemas: ["ReportPayloadDto", "Pet"] }],
  tsPath: [{ tsPath: "@/openapi" }],
  importPath: ["ts", "relative", "absolute"].map((importPath) => ({ importPath })) as Partial<GenerateOptions>[],
  configs: [
    {
      configs: Object.fromEntries(
        Object.entries(configs).map(([key, value]) => [
          key,
          {
            outputFileNameSuffix: `${value.outputFileNameSuffix}-custom`,
            namespaceSuffix: `${value.namespaceSuffix}Custom`,
          },
        ]),
      ) as GenerateOptions["configs"],
    },
  ],
  baseUrl: [{ baseUrl: "https://example.test/api" }],
  standalone: bool("standalone"),
  schemaSuffix: [{ schemaSuffix: "Validator" }, { schemaSuffix: "" }],
  enumSuffix: [{ enumSuffix: "Kind" }, { enumSuffix: "" }],
  withImplicitRequiredProps: bool("withImplicitRequiredProps"),
  withDefaultValues: bool("withDefaultValues"),
  compileSchemas: bool("compileSchemas"),
  withDescription: bool("withDescription"),
  allReadonly: bool("allReadonly"),
  extractEnums: bool("extractEnums"),
  replaceOptionalWithNullish: bool("replaceOptionalWithNullish"),
  restClient: [{ restClient: "axios" }, { restClient: "native" }],
  restClientImportPath: [{ restClientImportPath: "" }, { restClientImportPath: "@test/custom-client" }],
  zodImportPath: [{ zodImportPath: "@test/zod" }],
  errorHandlingImportPath: [{ errorHandlingImportPath: "@test/errors" }],
  withDeprecatedEndpoints: bool("withDeprecatedEndpoints"),
  removeOperationPrefixEndingWith: [
    { removeOperationPrefixEndingWith: "" },
    { removeOperationPrefixEndingWith: "Controller_" },
  ],
  parseRequestParams: bool("parseRequestParams"),
  inlineEndpoints: bool("inlineEndpoints"),
  inlineEndpointsExcludeModules: [{ inlineEndpoints: true, inlineEndpointsExcludeModules: ["pet"] }],
  queryTypesImportPath: [{ queryTypesImportPath: "@test/query-types" }],
  mutationEffectsImportPath: [{ mutationEffects: true, mutationEffectsImportPath: "@test/mutation-effects" }],
  axiosRequestConfig: bool("axiosRequestConfig"),
  mutationEffects: bool("mutationEffects"),
  mutationDefaultOnError: bool("mutationDefaultOnError"),
  workspaceContext: [{ workspaceContext: [] }, { workspaceContext: ["officeId"] }],
  prefetchQueries: bool("prefetchQueries"),
  mutationScope: [false, true, { include: ["Items/update"] }, { exclude: ["Items/update"] }].map((mutationScope) => ({
    mutationScope,
  })),
  infiniteQueries: bool("infiniteQueries"),
  infiniteQueryParamNames: [
    { infiniteQueries: true, infiniteQueryParamNames: { page: "pageIndex" } },
    { infiniteQueries: true, infiniteQueryParamNames: { page: "page", cursor: "after" } },
    { infiniteQueries: true, infiniteQueryParamNames: { page: "page", cursor: "" } },
  ],
  infiniteQueryResponseParamNames: [
    {
      infiniteQueries: true,
      infiniteQueryResponseParamNames: { page: "pageIndex", totalItems: "count", limit: "pageSize" },
    },
    {
      infiniteQueries: true,
      infiniteQueryParamNames: { page: "page", cursor: "after" },
      infiniteQueryResponseParamNames: { page: "page", totalItems: "totalItems", limit: "limit", nextCursor: "next" },
    },
  ],
  acl: bool("acl"),
  checkAcl: [false, true].map((checkAcl) => ({ acl: true, checkAcl })),
  abilityContextGenericAppAbilities: [false, true].map((abilityContextGenericAppAbilities) => ({
    acl: true,
    abilityContextGenericAppAbilities,
  })),
  abilityContextImportPath: [{ acl: true, abilityContextImportPath: "@test/ability-context" }],
  aclCheckImportPath: [{ acl: true, aclCheckImportPath: "@test/acl" }],
  generateJsDoc: bool("generateJsDoc"),
} satisfies Record<OptionKey, readonly Partial<GenerateOptions>[]>;

export const scenarios: Scenario[] = [];
const layoutInvalidReason = (options: Partial<GenerateOptions>) => {
  if (options.modelsInCommon && options.modelsInModules)
    return "modelsInCommon and modelsInModules cannot both be enabled";
  if (options.lazySchemas && !options.tsNamespaces) return "lazySchemas requires tsNamespaces";
  return undefined;
};
for (let bits = 0; bits < 1 << layoutKeys.length; bits++) {
  const options = Object.fromEntries(
    layoutKeys.map((key, bit) => [key, Boolean(bits & (1 << bit))]),
  ) as Partial<GenerateOptions>;
  const invalid = layoutInvalidReason(options);
  scenarios.push({
    name: `layout-${bits.toString(2).padStart(layoutKeys.length, "0")}`,
    options,
    ...(invalid ? { invalid } : {}),
  });
}
for (const [key, variants] of Object.entries(optionCases)) {
  for (const [index, variant] of variants.entries()) {
    for (const modelsInCommon of [false, true]) {
      scenarios.push({
        name: `option-${key}-${index}-${modelsInCommon ? "common" : "local"}`,
        options: { tsNamespaces: true, modelsInCommon, ...variant },
      });
    }
  }
}
// Interacting transport/output choices, beyond one-option-at-a-time variants.
for (const restClient of ["axios", "native"] as const)
  for (const importPath of ["ts", "relative", "absolute"] as const)
    for (const standalone of [false, true]) {
      scenarios.push({
        name: `transport-${restClient}-${importPath}-${standalone}`,
        options: { modelsInCommon: true, restClient, importPath, standalone, axiosRequestConfig: true },
      });
    }
// Readonly schemas with every model layout, including unsplit output (hybrid native rendering).
for (const splitByTags of [false, true])
  for (const modelsInModules of [false, true])
    for (const lazySchemas of [false, true]) {
      scenarios.push({
        name: `readonly-${splitByTags ? "split" : "unsplit"}-${modelsInModules ? "modules" : "default"}-${lazySchemas ? "lazy" : "eager"}`,
        options: { tsNamespaces: true, allReadonly: true, splitByTags, modelsInModules, lazySchemas },
      });
    }

/**
 * Renders a YAML source with the scenario's options. Invalid configurations come back as
 * `rejected`, and options the native renderer does not support as `unsupported`.
 */
export function renderScenario(source: string, scenario: Scenario) {
  let options: GenerateOptions;
  try {
    options = resolveConfig({
      fileConfig: {
        input: "fixture",
        output: "generated",
        acl: false,
        restClientImportPath: "@test/rest",
        ...scenario.options,
      },
      params: {},
    });
  } catch (error) {
    if (scenario.invalid && error instanceof Error && error.message === scenario.invalid) {
      return { files: [], route: "rejected" as const };
    }
    throw error;
  }
  if (scenario.invalid) throw new Error(`Invalid configuration was accepted: ${scenario.name}`);
  if (!supportsCompleteNativeRender(options)) return { files: [], route: "unsupported" as const };
  return { files: generateFilesFromNativeOpenAPI(source, true, options), route: "native" as const };
}
