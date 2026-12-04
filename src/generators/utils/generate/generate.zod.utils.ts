import { VOID_SCHEMA } from "@/generators/const/zod.const";
import type { SchemaResolver } from "@/native/getDataFromNativeOpenAPIDoc";
import { GenerateType } from "@/generators/types/generate";
import { GenerateOptions } from "@/generators/types/options";
import { getNamespaceName } from "@/generators/utils/namespace.utils";
import { removeSuffix } from "@/generators/utils/string.utils";
import { isNamedZodSchema } from "@/generators/utils/zod-schema.utils";

export const getZodSchemaInferedTypeName = (zodSchemaName: string, options: GenerateOptions) =>
  removeSuffix(isNamedZodSchema(zodSchemaName) ? zodSchemaName.split(".")[0] : zodSchemaName, options.schemaSuffix);

// namespaceTag only has a legitimate use when modelsInCommon forces every schema into the
// common file: callers can still ask for the calling tag's local proxy namespace (e.g.
// AuthModels.X, which re-exports CommonModels.X) instead of importing CommonModels directly.
// Outside that mode, the resolver is the sole source of truth for which tag owns a schema
// (e.g. a schema shared by 2+ tags is promoted to the common tag) - namespaceTag must not
// override that, or shared schemas would incorrectly resolve to the endpoint's own tag.
function getOwningOrLocalProxyTag(resolver: SchemaResolver, zodSchemaName: string, namespaceTag?: string) {
  if (
    namespaceTag &&
    (resolver.options.modelsInCommon || resolver.options.modelsInModules) &&
    resolver.options.splitByTags
  ) {
    return namespaceTag;
  }
  return resolver.getTagByZodSchemaName(zodSchemaName) ?? namespaceTag;
}

export const getImportedZodSchemaInferedTypeName = (
  resolver: SchemaResolver,
  zodSchemaName: string,
  currentTag?: string,
  namespaceTag?: string,
) => {
  if (!isNamedZodSchema(zodSchemaName)) {
    return zodSchemaName === VOID_SCHEMA ? "void" : zodSchemaName;
  }

  // See getOwningOrLocalProxyTag. namespaceTag still forces the prefix to render even when
  // tag === currentTag.
  const tag = getOwningOrLocalProxyTag(resolver, zodSchemaName.split(".")[0], namespaceTag);
  const namespacePrefix =
    resolver.options.tsNamespaces && (Boolean(namespaceTag) || tag !== currentTag)
      ? `${getNamespaceName({ type: GenerateType.Models, tag, options: resolver.options })}.`
      : "";
  return `${namespacePrefix}${getZodSchemaInferedTypeName(zodSchemaName, resolver.options)}`;
};
