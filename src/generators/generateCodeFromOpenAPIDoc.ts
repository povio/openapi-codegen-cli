import { OpenAPIV3 } from "openapi-types";
import { GenerateFileData } from "./types/generate";
import { GenerateOptions } from "./types/options";
import { Profiler } from "../helpers/profile.helper";
import { generateFilesFromNativeOpenAPI } from "../native/generateFilesFromNativeOpenAPI";

export function generateCodeFromOpenAPIDoc(
  openApiDoc: OpenAPIV3.Document,
  options: GenerateOptions,
  profiler?: Profiler,
  nativeSource?: { source: string; yaml: boolean },
): GenerateFileData[] {
  const p = profiler ?? new Profiler(false);
  const source = nativeSource?.source ?? JSON.stringify(openApiDoc);
  const yaml = nativeSource?.yaml ?? false;
  return p.runSync("generate.native", () => generateFilesFromNativeOpenAPI(source, yaml, options));
}
