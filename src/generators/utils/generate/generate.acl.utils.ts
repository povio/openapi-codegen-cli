import type { SchemaResolver } from "@/native/getDataFromNativeOpenAPIDoc";
import { AclConditionsPropertyType, Endpoint } from "@/generators/types/endpoint";
import { GenerateType, GenerateTypeParams, Import } from "@/generators/types/generate";
import { GenerateOptions } from "@/generators/types/options";
import { getUniqueArray } from "@/generators/utils/array.utils";
import { invalidVariableNameCharactersToCamel } from "@/generators/utils/js.utils";
import { getNamespaceName } from "@/generators/utils/namespace.utils";
import { capitalize, snakeToCamel } from "@/generators/utils/string.utils";
import { getEndpointTag } from "@/generators/utils/tag.utils";

import { getModelsImports, mergeImports } from "./generate.imports.utils";
import { getImportedZodSchemaInferedTypeName } from "./generate.zod.utils";

export const getAbilityFunctionName = (endpoint: Endpoint) =>
  `canUse${capitalize(snakeToCamel(endpoint.operationName))}`;

export const getImportedAbilityFunctionName = (endpoint: Endpoint, options: GenerateOptions) => {
  const namespacePrefix = options.tsNamespaces
    ? `${getNamespaceName({ type: GenerateType.Acl, tag: getEndpointTag(endpoint, options), options })}.`
    : "";
  return `${namespacePrefix}${getAbilityFunctionName(endpoint)}`;
};

export const getAbilityAction = (endpoint: Endpoint) => endpoint.acl?.[0].action;

export const getAbilitySubject = (endpoint: Endpoint) => endpoint.acl?.[0].subject;

export const hasAbilityConditions = (endpoint: Endpoint) => !!getAbilityConditionsTypes(endpoint)?.length;

export const getAbilityConditionsTypes = (endpoint: Endpoint) =>
  endpoint.acl?.[0].conditionsTypes?.sort((a, b) => a.name.localeCompare(b.name));

export const getAbilityDescription = (endpoint: Endpoint) => endpoint.acl?.[0]?.description;

export const getAbilitySubjectTypes = (endpoint: Endpoint, resolver?: SchemaResolver, tag?: string) => {
  const abilitySubject = getAbilitySubject(endpoint);
  const types: string[] = [`"${abilitySubject ?? ""}"`];

  if (hasAbilityConditions(endpoint)) {
    types.push(
      `ForcedSubject<"${abilitySubject}"> & { ${getAbilityConditionsTypes(endpoint)
        ?.map(
          (conditionType) =>
            `${conditionType.name}${conditionType.required ? "" : "?"}: ${getAbilityConditionType(conditionType, resolver, tag)},`,
        )
        .join(" ")} }`,
    );
  }

  return types;
};

export function getAbilityConditionType(
  conditionType: AclConditionsPropertyType,
  resolver?: SchemaResolver,
  tag?: string,
) {
  if (!conditionType.zodSchemaName) {
    return conditionType.type || "unknown";
  }

  if (!resolver) {
    return `${conditionType.type ?? ""}${conditionType.zodSchemaName}`;
  }

  return getImportedZodSchemaInferedTypeName(resolver, conditionType.zodSchemaName, tag, tag);
}

export function getAclData({
  resolver,
  data,
  tag,
  importFromTag = tag,
}: GenerateTypeParams & { importFromTag?: string }) {
  const endpoints = data.get(tag)?.endpoints.filter(({ acl }) => acl && acl.length > 0);
  if (!endpoints || endpoints.length === 0) {
    return;
  }

  const hasAdditionalAbilityImports = endpoints.some(
    ({ acl }) => acl?.[0].conditions && Object.keys(acl[0].conditions).length > 0,
  );

  const aclZodSchemas = endpoints.reduce((acc, endpoint) => {
    const zodSchemas = endpoint.acl?.[0].conditionsTypes?.reduce(
      (acc, propertyType) => [...acc, ...(propertyType?.zodSchemaName ? [propertyType.zodSchemaName] : [])],
      [] as string[],
    );
    return [...acc, ...(zodSchemas ?? [])];
  }, [] as string[]);

  const modelsImports = getModelsImports({
    resolver,
    tag,
    importFromTag,
    zodSchemasAsTypes: getUniqueArray(aclZodSchemas),
  });

  return { endpoints, hasAdditionalAbilityImports, modelsImports };
}

export const getAppAbilitiesType = ({ resolver, data }: Omit<GenerateTypeParams, "tag">) => {
  const appAbilitiesTypeMap: Map<string, Set<string>> = new Map();
  const modelsImportsArr: Import[][] = [];
  let hasAdditionalAbilityImports = false;

  data.forEach((_, tag) => {
    const aclData = getAclData({ resolver, data, tag, importFromTag: "acl" });
    if (!aclData) {
      return;
    }

    const {
      modelsImports: tagModelsImports,
      hasAdditionalAbilityImports: tagHasAdditionalAbilityImports,
      endpoints,
    } = aclData;

    modelsImportsArr.push(tagModelsImports);
    hasAdditionalAbilityImports = hasAdditionalAbilityImports || tagHasAdditionalAbilityImports;

    endpoints.forEach((endpoint) => {
      const abilityAction = getAbilityAction(endpoint);
      if (abilityAction) {
        appAbilitiesTypeMap.set(
          abilityAction,
          new Set([
            ...(appAbilitiesTypeMap.get(abilityAction) ?? []),
            ...getAbilitySubjectTypes(endpoint, resolver, tag),
          ]),
        );
      }
    });
  });

  const modelsImports = mergeImports(resolver.options, ...modelsImportsArr);
  const appAbilitiesType =
    appAbilitiesTypeMap.size > 0
      ? Object.fromEntries(
          Array.from(appAbilitiesTypeMap.entries()).map(([key, valueSet]) => [key, Array.from(valueSet)]),
        )
      : undefined;

  return { appAbilitiesType, modelsImports, hasAdditionalAbilityImports };
};

const VALID_PROP_IDENTIFIER = /^[a-zA-Z_$][a-zA-Z0-9_$]*$/;

function formatNestedAccess(root: string, nestedPath: string[]): string {
  return nestedPath.reduce(
    (expr, segment) =>
      VALID_PROP_IDENTIFIER.test(segment) ? `${expr}?.${segment}` : `${expr}?.[${JSON.stringify(segment)}]`,
    root,
  );
}

/** Renders a `checkAcl(...)` call, passing the ability's conditions object only when the
 * ability function actually expects one (i.e. the endpoint declares matching conditions). */
export function renderAclCheckCall(
  resolver: SchemaResolver,
  endpoint: Endpoint,
  replacements?: Record<string, string>,
  indent = "",
) {
  const conditions = getAbilityConditionsTypes(endpoint) ?? [];
  const paramNames = new Set(endpoint.parameters.map((param) => invalidVariableNameCharactersToCamel(param.name)));
  const hasAllCheckParams = conditions.every((condition) => {
    const rootParam = condition.paramName ?? invalidVariableNameCharactersToCamel(condition.name);
    return paramNames.has(rootParam);
  });
  const args =
    hasAbilityConditions(endpoint) && hasAllCheckParams
      ? `{ ${conditions
          .map((condition) => {
            const key = invalidVariableNameCharactersToCamel(condition.name);
            const rootParam = condition.paramName ?? key;
            const resolvedRoot = replacements?.[rootParam] ?? rootParam;
            const nestedPath = condition.nestedPath ?? [];
            const baseExpr = formatNestedAccess(resolvedRoot, nestedPath);
            const needsUndefinedCoalesce =
              !condition.required && (nestedPath.length > 0 || resolver.options.replaceOptionalWithNullish === true);
            const expr = needsUndefinedCoalesce ? `${baseExpr} ?? undefined` : baseExpr;
            return expr === key ? key : `${key}: ${expr}`;
          })
          .join(", ")} } `
      : "";
  return `${indent}checkAcl(${getImportedAbilityFunctionName(endpoint, resolver.options)}(${args}));`;
}
