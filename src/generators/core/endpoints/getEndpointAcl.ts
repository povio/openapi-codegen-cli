import { OpenAPIV3 } from "openapi-types";

import { SchemaResolver } from "@/generators/core/SchemaResolver.class";
import { AclConditionsPropertyType, Endpoint, EndpointAclInfo } from "@/generators/types/endpoint";
import { OperationAclInfo, OperationObject } from "@/generators/types/openapi";
import { invalidVariableNameCharactersToCamel } from "@/generators/utils/js.utils";
import { isReferenceObject } from "@/generators/utils/openapi-schema.utils";
import { isParamMediaTypeAllowed } from "@/generators/utils/openapi.utils";
import { isQuery } from "@/generators/utils/query.utils";
import { decapitalize } from "@/generators/utils/string.utils";
import { getMissingAclConditionPropertyError } from "@/generators/utils/validation.utils";

export function getEndpointAcl({
  resolver,
  endpoint,
  operation,
}: {
  resolver: SchemaResolver;
  endpoint: Endpoint;
  operation: OperationObject;
}): EndpointAclInfo[] | undefined {
  const acl = operation["x-acl"];

  return acl?.map((item) => {
    const conditionsTypes = Object.keys(item.conditions ?? {}).reduce((acc, name) => {
      const propertyType = getEndpointAclConditionPropertyType({ resolver, endpoint, acl, name });
      if (!propertyType) {
        resolver.validationErrors.push(getMissingAclConditionPropertyError(name, operation, endpoint));
        return acc;
      }
      return [...acc, propertyType];
    }, [] as AclConditionsPropertyType[]);

    return { ...item, conditionsTypes };
  });
}

function findPropertySchema(
  resolver: SchemaResolver,
  schema: OpenAPIV3.ReferenceObject | OpenAPIV3.SchemaObject,
  key: string,
): { propertySchema: OpenAPIV3.ReferenceObject | OpenAPIV3.SchemaObject; isRequired: boolean } | undefined {
  const resolvedSchema = resolver.resolveObject(schema);
  if (!resolvedSchema) {
    return undefined;
  }
  const direct = Object.entries(resolvedSchema.properties ?? {}).find(([propKey]) => propKey === key)?.[1] as
    | OpenAPIV3.ReferenceObject
    | OpenAPIV3.SchemaObject
    | undefined;
  if (direct) {
    return {
      propertySchema: direct,
      isRequired: resolvedSchema.required?.includes(key) ?? false,
    };
  }
  if (Array.isArray(resolvedSchema.allOf)) {
    for (const part of resolvedSchema.allOf) {
      const nested = findPropertySchema(resolver, part, key);
      if (nested) {
        return nested;
      }
    }
  }
  return undefined;
}

function isNullableConditionSchema(schema: OpenAPIV3.ReferenceObject | OpenAPIV3.SchemaObject): boolean {
  if (isReferenceObject(schema)) return false;
  if (schema.nullable === true) return true;
  const rawType = schema.type as string | string[] | undefined;
  if (Array.isArray(rawType) && rawType.includes("null")) return true;
  const union = schema.anyOf ?? schema.oneOf;
  if (
    Array.isArray(union) &&
    union.some((branch) => !isReferenceObject(branch) && (branch.type as string | undefined) === "null")
  ) {
    return true;
  }
  return false;
}

function unwrapConditionSchema(
  schema: OpenAPIV3.ReferenceObject | OpenAPIV3.SchemaObject,
): OpenAPIV3.ReferenceObject | OpenAPIV3.SchemaObject {
  let current = schema;
  const seen = new Set<unknown>();
  while (!isReferenceObject(current) && !current.type && !seen.has(current)) {
    seen.add(current);
    if (Array.isArray(current.allOf) && current.allOf.length === 1) {
      current = current.allOf[0];
      continue;
    }
    const union = current.anyOf ?? current.oneOf;
    if (Array.isArray(union)) {
      const nonNull = union.filter(
        (branch) => isReferenceObject(branch) || (branch.type as string | undefined) !== "null",
      );
      if (nonNull.length === 1) {
        current = nonNull[0];
        continue;
      }
    }
    break;
  }
  return current;
}

function getEndpointAclConditionPropertyType({
  resolver,
  endpoint,
  acl,
  name,
}: {
  resolver: SchemaResolver;
  endpoint: Endpoint;
  acl: OperationAclInfo[];
  name: string;
}): AclConditionsPropertyType | undefined {
  const conditionPropertyPath = acl[0]?.conditions?.[name];
  if (!conditionPropertyPath) {
    return;
  }

  const isExplicitBodyPath = conditionPropertyPath.startsWith("$body.");
  const pathSplits = conditionPropertyPath.replace(/^\$[^.]*\./, "").split(".");

  let schema: OpenAPIV3.ReferenceObject | OpenAPIV3.SchemaObject | undefined = undefined;
  let required: boolean | undefined = undefined;
  let info: string | undefined = undefined;
  let paramName: string | undefined = undefined;
  let nestedPath: string[] = [];
  let index = 0;

  const parameter = isExplicitBodyPath
    ? undefined
    : endpoint.parameters.find(({ name: pName }) => pName === pathSplits[index]);
  if (parameter) {
    required = parameter.parameterObject?.required;
    schema = parameter.parameterObject?.schema;
    info = `${parameter.name} ${decapitalize(parameter.type)} parameter`;
    paramName = invalidVariableNameCharactersToCamel(parameter.name);
    nestedPath = pathSplits.slice(index + 1);
    index++;
  } else {
    const bodyParameter = endpoint.parameters.find(({ bodyObject }) => !!bodyObject);
    const mediaTypes = Object.keys(bodyParameter?.bodyObject?.content ?? {});
    const matchingMediaType = mediaTypes.find(isParamMediaTypeAllowed);
    if (matchingMediaType) {
      schema = bodyParameter?.bodyObject?.content?.[matchingMediaType]?.schema;
      required = bodyParameter?.bodyObject?.required;
      info = `${isQuery(endpoint) ? "query" : "mutation"} data`;
      if (pathSplits[index]?.startsWith("$")) {
        index++;
      }
      if (bodyParameter) {
        paramName = invalidVariableNameCharactersToCamel(bodyParameter.name);
        nestedPath = pathSplits.slice(index);
      }
    }
  }

  while (schema && index < pathSplits.length) {
    const found = findPropertySchema(resolver, schema, pathSplits[index]);
    schema = found?.propertySchema;
    required = Boolean(required) && (found?.isRequired ?? false);
    index++;
  }

  if (!schema) {
    return;
  }

  const leafSchema = unwrapConditionSchema(schema);
  const isNullable = isNullableConditionSchema(schema) || isNullableConditionSchema(leafSchema);
  if (isNullable) {
    required = false;
  }
  const zodSchemaName = isReferenceObject(leafSchema) ? resolver.getZodSchemaNameByRef(leafSchema.$ref) : undefined;
  const rawType = isReferenceObject(leafSchema) ? undefined : (leafSchema.type as string | string[] | undefined);
  const resolvedType =
    typeof rawType === "string" && rawType.length > 0
      ? rawType
      : Array.isArray(rawType)
        ? (rawType.find((t): t is string => typeof t === "string" && t !== "null") ?? "unknown")
        : zodSchemaName
          ? undefined
          : "unknown";

  return {
    name,
    type: resolvedType,
    zodSchemaName,
    required,
    info,
    ...(paramName && (nestedPath.length > 0 || paramName !== invalidVariableNameCharactersToCamel(name))
      ? { paramName, nestedPath }
      : {}),
  };
}
