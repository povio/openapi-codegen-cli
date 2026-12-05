import { GenerateType } from "@/generators/types/generate";
import { GenerateOptions } from "@/generators/types/options";

import { QUERY_PACKAGE_IMPORT_PATH } from "./package.const";
import { ENUM_SUFFIX, SCHEMA_SUFFIX } from "./zod.const";

export const DEFAULT_GENERATE_OPTIONS: GenerateOptions = {
  // Base options
  input: "http://localhost:4000/docs-json/",
  output: "output",
  clearOutput: false,
  incremental: true,
  format: true,
  formatter: "auto",
  splitByTags: true,
  defaultTag: "Common",
  includeTags: [],
  excludeTags: [],
  excludePathRegex: "",
  excludeRedundantZodSchemas: true,
  includeSchemas: [],
  tsNamespaces: true,
  treeShakeableNamespaces: false,
  tsPath: "@/data",
  importPath: "ts",
  configs: {
    [GenerateType.Models]: {
      outputFileNameSuffix: "models",
      namespaceSuffix: "Models",
    },
    [GenerateType.Endpoints]: {
      outputFileNameSuffix: "api",
      namespaceSuffix: "Api",
    },
    [GenerateType.Queries]: {
      outputFileNameSuffix: "queries",
      namespaceSuffix: "Queries",
    },
    [GenerateType.Acl]: {
      outputFileNameSuffix: "acl",
      namespaceSuffix: "Acl",
    },
  },
  baseUrl: "",
  modelsOnly: false,
  standalone: false,
  // Zod options
  compileSchemas: false,
  lazySchemas: false,
  generateJsDoc: false,
  schemaSuffix: SCHEMA_SUFFIX,
  enumSuffix: ENUM_SUFFIX,
  modelsInCommon: false,
  modelsInModules: false,
  withDefaultValues: true,
  extractEnums: true,
  replaceOptionalWithNullish: false,
  // Endpoints options
  restClient: "axios",
  restClientImportPath: "",
  zodImportPath: "@povio/openapi-codegen-cli/zod",
  errorHandlingImportPath: "",
  removeOperationPrefixEndingWith: "Controller_",
  parseRequestParams: true,
  inlineEndpoints: false,
  inlineEndpointsExcludeModules: [],
  // Queries options
  queryTypesImportPath: QUERY_PACKAGE_IMPORT_PATH,
  mutationEffectsImportPath: QUERY_PACKAGE_IMPORT_PATH,
  axiosRequestConfig: false,
  mutationEffects: true,
  mutationDefaultOnError: false,
  workspaceContext: [],
  prefetchQueries: true,
  mutationScope: false,
  // Infinite queries options
  infiniteQueries: false,
  infiniteQueryParamNames: {
    page: "page",
    cursor: "cursor",
  },
  infiniteQueryResponseParamNames: {
    page: "page",
    totalItems: "totalItems",
    limit: "limit",
    nextCursor: "nextCursor",
  },
  // ACL options
  acl: true,
  checkAcl: true,
  abilityContextGenericAppAbilities: false,
  abilityContextImportPath: "",
  aclCheckImportPath: "@povio/openapi-codegen-cli/acl",
  // Builder Configs options
};
