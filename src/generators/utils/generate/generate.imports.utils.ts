import { TEMPLATE_DATA_FILE_PATH } from "@/generators/const/deps.const";
import { GenerateOptions } from "@/generators/types/options";

export function getImportPath(options: Pick<GenerateOptions, "output" | "importPath" | "tsPath">, fromRoot = false) {
  let importPath = options.tsPath;
  if (options.importPath === "relative") {
    importPath = fromRoot ? "./" : "../";
  } else if (options.importPath === "absolute") {
    importPath = options.output;
  } else if (new RegExp(`${TEMPLATE_DATA_FILE_PATH}`, "g").test(options.output)) {
    importPath = options.output.replace(new RegExp(`.*${TEMPLATE_DATA_FILE_PATH}`, "g"), options.tsPath);
  }
  return `${importPath}/`.replace(/\/\//g, "/");
}
