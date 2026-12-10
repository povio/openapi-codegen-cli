import { OpenAPIV3 } from "openapi-types";

import { Endpoint, EndpointParameter } from "@/generators/types/endpoint";
import { GenerateType } from "@/generators/types/generate";
import { GenerateMetadata, ModelMetadata, QueryMetadata, TsMetaType } from "@/generators/types/metadata";
import { GenerateOptions } from "@/generators/types/options";
import { getQueryName } from "@/generators/utils/generate/generate.query.utils";
import { getTagImportPath } from "@/generators/utils/generate/generate.utils";
import { invalidVariableNameCharactersToCamel } from "@/generators/utils/js.utils";
import { isEndpointParameterRequired } from "@/generators/utils/endpoint.utils";
import { getNamespaceName } from "@/generators/utils/namespace.utils";
import { isMediaTypeAllowed, isParamMediaTypeAllowed } from "@/generators/utils/openapi.utils";
import { isMutation, isQuery } from "@/generators/utils/query.utils";
import { formatTag } from "@/generators/utils/tag.utils";
import { getSchemaTsMetaType, getTsTypeBase } from "@/generators/utils/ts.utils";
import { getDataFromNativeOpenAPIDoc, type SchemaResolver } from "@/native/getDataFromNativeOpenAPIDoc";

export async function getMetadataFromOpenAPIDoc(
  openApiDoc: OpenAPIV3.Document,
  options: GenerateOptions,
  nativeSource?: { source: string; yaml: boolean },
) {
  const { resolver, data } = getDataFromNativeOpenAPIDoc(openApiDoc, options, nativeSource, false);

  const models: ModelMetadata[] = [];
  const queries: QueryMetadata[] = [];

  data.forEach(({ endpoints, zodSchemas }, dataTag) => {
    Object.keys(zodSchemas).forEach((zodSchemaName) => {
      const ref = resolver.getRefByZodSchemaName(zodSchemaName);
      const schema = ref ? resolver.getSchemaByRef(ref) : resolver.getSchemaByCompositeZodSchemaName(zodSchemaName);

      const tsTypeInfo = getTsTypeBase({ zodSchemaName, schema, resolver });

      let tsMetaType: TsMetaType | undefined;
      if (schema) {
        tsMetaType = getSchemaTsMetaType({ schema, parentTypes: [tsTypeInfo], resolver });
      }

      models.push({ ...tsTypeInfo, metaType: "primitive", ...tsMetaType });
    });

    endpoints.forEach((endpoint) => {
      const generateType = GenerateType.Queries;
      const tag = formatTag(dataTag);

      queries.push({
        name: getQueryName(endpoint),
        importPath: getTagImportPath({ type: generateType, tag, includeTagDir: true, options }),
        namespace: options.tsNamespaces ? getNamespaceName({ type: generateType, tag, options }) : undefined,
        isQuery: isQuery(endpoint),
        isMutation: isMutation(endpoint),
        params: getQueryMetadataParams({ resolver, endpoint }),
        response: getQueryMetadataResponse({ resolver, endpoint }),
      });
    });
  });

  const metadata: GenerateMetadata = { openApiDoc, models, queries };

  return metadata;
}

function getQueryMetadataParams({
  resolver,
  endpoint,
}: {
  resolver: SchemaResolver;
  endpoint: Endpoint;
}): QueryMetadata["params"] {
  return endpoint.parameters
    .map((param) => {
      let schema: OpenAPIV3.SchemaObject | undefined;
      if (param.parameterObject?.schema) {
        schema = resolver.resolveObject(param.parameterObject.schema);
      } else if (param.bodyObject) {
        const mediaTypes = Object.keys(param.bodyObject.content ?? {});
        const matchingMediaType = mediaTypes.find(isParamMediaTypeAllowed);
        if (matchingMediaType) {
          schema = resolver.resolveObject(param.bodyObject.content?.[matchingMediaType]?.schema);
        }
      }

      const tsTypeInfo = getTsTypeBase({ zodSchemaName: param.zodSchema, schema, resolver });

      let tsMetaType: TsMetaType | undefined;
      if (schema) {
        tsMetaType = getSchemaTsMetaType({ schema, parentTypes: [tsTypeInfo], resolver });
      }

      return {
        name: invalidVariableNameCharactersToCamel(param.name),
        isRequired: isEndpointParameterRequired(param),
        ...tsTypeInfo,
        ...tsMetaType,
        paramType: param.type,
      } as QueryMetadata["params"][0] & { paramType: EndpointParameter["type"] };
    })
    .toSorted((a, b) => {
      if (a.isRequired === b.isRequired) {
        const sortedParamTypes = ["Path", "Body", "Query", "Header"];
        return sortedParamTypes.indexOf(a.paramType) - sortedParamTypes.indexOf(b.paramType);
      }
      return a.isRequired ? -1 : 1;
    })
    .map(({ paramType: _paramType, ...queryParam }) => queryParam);
}

function getQueryMetadataResponse({
  resolver,
  endpoint,
}: {
  resolver: SchemaResolver;
  endpoint: Endpoint;
}): QueryMetadata["response"] {
  let schema: OpenAPIV3.SchemaObject | undefined;
  const matchingMediaType = Object.keys(endpoint.responseObject?.content ?? {}).find(isMediaTypeAllowed);
  if (matchingMediaType) {
    schema = resolver.resolveObject(endpoint.responseObject?.content?.[matchingMediaType]?.schema);
  }

  const tsTypeInfo = getTsTypeBase({ zodSchemaName: endpoint.response, schema, resolver });

  let tsMetaType: TsMetaType | undefined;
  if (schema) {
    tsMetaType = getSchemaTsMetaType({ schema, parentTypes: [tsTypeInfo], resolver });
  }

  return { ...tsTypeInfo, metaType: "primitive", ...tsMetaType };
}
