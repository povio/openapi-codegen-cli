import { DEFAULT_GENERATE_OPTIONS } from "./generators/const/options.const";
import { getMetadataFromOpenAPIDoc } from "./generators/core/getMetadataFromOpenAPIDoc";
import { getOpenApiDoc, getOpenApiSource } from "./generators/run/generate.runner";
import { GenerateParams } from "./generators/types/metadata";
import { GenerateOptions } from "./generators/types/options";
import { generateFilesFromNativeOpenAPI } from "./native/generateFilesFromNativeOpenAPI";

export async function getGenerateMetadata({ input, options: genOptions }: GenerateParams) {
  const options = { ...DEFAULT_GENERATE_OPTIONS, ...genOptions } as GenerateOptions;

  const openApiDoc = await getOpenApiDoc(input);

  return await getMetadataFromOpenAPIDoc(openApiDoc, options);
}

export async function getGenerateFilesData({ input, options: genOptions }: GenerateParams) {
  const options = { ...DEFAULT_GENERATE_OPTIONS, ...genOptions } as GenerateOptions;

  const { source, yaml } = await getOpenApiSource(input);

  return generateFilesFromNativeOpenAPI(source, yaml, options);
}
