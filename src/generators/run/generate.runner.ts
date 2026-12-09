import fs from "fs";
import path from "path";
import { OpenAPIV3 } from "openapi-types";

import { type ConfigParams, resolveConfig } from "@/generators/core/resolveConfig";
import { GenerateAfterWriteHook, GenerateFileFormatter } from "@/generators/types/generate";
import { GenerateOptions } from "@/generators/types/options";
import { removeStaleGeneratedFiles, writeGenerateFileData } from "@/generators/utils/file.utils";
import { Profiler } from "@/helpers/profile.helper";
import { IncrementalCache } from "@/generators/run/incremental-cache";
import { findProjectFormatter } from "@/generators/run/oxfmt-formatter";
import { generateNativeOutputFiles, incompleteNativeRenderError } from "@/native/generateFilesFromNativeOpenAPI";

type GenerateStats = {
  generatedFilesCount: number;
  generatedModulesCount: number;
};

export async function runGenerate({
  fileConfig,
  params,
  openApiDoc: providedOpenApiDoc,
  formatGeneratedFile,
  onAfterWrite,
  profiler = new Profiler(process.env.OPENAPI_CODEGEN_PROFILE === "1"),
}: {
  fileConfig?: Partial<GenerateOptions> | null;
  params?: ConfigParams;
  openApiDoc?: OpenAPIV3.Document;
  formatGeneratedFile?: GenerateFileFormatter;
  onAfterWrite?: GenerateAfterWriteHook;
  profiler?: Profiler;
}) {
  const config = profiler.runSync("config.resolve", () => resolveConfig({ fileConfig, params: params ?? {} }));
  // A document handed in by the caller (the Robodev adapter) is used instead of reading `input`.
  const source = providedOpenApiDoc
    ? profiler.runSync("openapi.serialize", () => JSON.stringify(providedOpenApiDoc))
    : await profiler.runAsync("openapi.read", () => readOpenApiSource(config.input));
  // A plugin's own formatter wins; otherwise format like the project's oxfmt / `bun fmt`.
  const projectFormatter =
    !formatGeneratedFile && config.format
      ? profiler.runSync("format.find", () => findProjectFormatter(config.output, config.formatter))
      : undefined;
  const hasPerFileFormatter = Boolean(formatGeneratedFile || projectFormatter?.load);
  const formatterId = formatGeneratedFile ? "custom" : (projectFormatter?.fingerprint ?? "");
  const cache = config.incremental ? new IncrementalCache(config.output, formatterId) : undefined;
  // Checked before parsing or loading the native addon, so a warm run only reads and hashes.
  const cacheKey = cache
    ? profiler.runSync("incremental.key", () => IncrementalCache.key([formatterId, JSON.stringify(config), source]))
    : "";
  const unchangedStats = cache?.unchangedStats(cacheKey);
  if (unchangedStats) {
    return { skipped: true, config, stats: unchangedStats };
  }

  const isJson = Boolean(providedOpenApiDoc) || isJsonInput(config.input);
  // The native core parses YAML on all cores. Anchors and aliases keep it on one, and there
  // Bun's YAML parser is quicker: hand the native core JSON instead. A document that looks like
  // JSON (an extensionless URL such as `/docs-json`) goes to the native core as it is.
  const nativeInput =
    !isJson && typeof Bun !== "undefined" && !looksLikeJson(source) && mayHaveYamlAnchors(source)
      ? {
          source: profiler.runSync("openapi.serialize", () => JSON.stringify(Bun.YAML.parse(source))),
          yaml: false,
        }
      : { source, yaml: !isJson };
  const outputExists = fs.existsSync(config.output);

  // Rendered files stay native: only names, hashes and files left to format come back.
  const native = profiler.runSync("generate.total", () =>
    generateNativeOutputFiles(nativeInput.source, nativeInput.yaml, config, {
      previous: cache?.previousHashes() ?? null,
      salt: formatterId,
      write: !hasPerFileFormatter,
      skipExistingCheck: !outputExists,
      useCache: !cache,
    }),
  );
  if (!native) {
    throw incompleteNativeRenderError();
  }

  const generated = native.names.map((fileName) => ({ fileName }));
  if (config.clearOutput && outputExists) {
    profiler.runSync("files.removeStaleGenerated", () => {
      removeStaleGeneratedFiles({ output: config.output, filesData: generated, options: config });
    });
  }
  let writtenPaths = native.writtenPaths;
  if (native.changed.length > 0) {
    const formatter =
      formatGeneratedFile ??
      (projectFormatter?.load ? await profiler.runAsync("format.load", () => projectFormatter.load!()) : undefined);
    writtenPaths = await profiler.runAsync("files.write", async () =>
      writeGenerateFileData(native.changed, {
        formatGeneratedFile: formatter,
        skipExistingCheck: !outputExists,
      }),
    );
  }
  if (writtenPaths.length > 0) {
    if (projectFormatter?.formatBatch) {
      await profiler.runAsync("format.batch", () => projectFormatter.formatBatch!(writtenPaths));
    }
    if (onAfterWrite) {
      await profiler.runAsync("files.afterWrite", async () => {
        await onAfterWrite(writtenPaths);
      });
    }
  }
  const stats = getGenerateStats(generated, config);
  cache?.saveHashes(
    cacheKey,
    native.names.map((fileName, index) => [fileName, native.hashes[index]]),
    stats,
  );
  return { skipped: false, config, stats };
}

export async function getOpenApiDoc(input: string, profiler = new Profiler(false)): Promise<OpenAPIV3.Document> {
  const source = await profiler.runAsync("openapi.read", () => readOpenApiSource(input));
  return profiler.runAsync("openapi.parse", () => parseOpenApiSource(input, source));
}

/** Reads the OpenAPI document as text, with the format to hand the native core. */
export async function getOpenApiSource(input: string) {
  return { source: await readOpenApiSource(input), yaml: !isJsonInput(input) };
}

function isJsonInput(input: string) {
  return path.extname(new URL(input, "file://").pathname).toLowerCase() === ".json";
}

/** Mirrors the native check: `&name` at the start of a node may define an anchor. */
function mayHaveYamlAnchors(source: string) {
  return /(?:^|[ \t\n\r[{,])&\S/.test(source);
}

function looksLikeJson(source: string) {
  return /^\uFEFF?\s*\{/.test(source);
}

async function readOpenApiSource(input: string) {
  if (/^https?:\/\//i.test(input)) {
    const response = await fetch(input);
    if (!response.ok) {
      throw new Error(`Unable to load OpenAPI document: ${response.status} ${response.statusText}`);
    }
    return response.text();
  }

  return fs.promises.readFile(input, "utf-8");
}

async function parseOpenApiSource(input: string, source: string): Promise<OpenAPIV3.Document> {
  try {
    return JSON.parse(source.charCodeAt(0) === 0xfeff ? source.slice(1) : source) as OpenAPIV3.Document;
  } catch (error) {
    if (isJsonInput(input)) {
      throw error;
    }
    if (typeof Bun !== "undefined") {
      return Bun.YAML.parse(source) as OpenAPIV3.Document;
    }
    const { parse } = await import("yaml");
    return parse(source) as OpenAPIV3.Document;
  }
}

function getGenerateStats(filesData: { fileName: string }[], config: GenerateOptions): GenerateStats {
  const generatedFilesCount = filesData.length;
  if (generatedFilesCount === 0) {
    return { generatedFilesCount, generatedModulesCount: 0 };
  }

  if (!config.splitByTags) {
    return { generatedFilesCount, generatedModulesCount: 1 };
  }

  const moduleSuffixes = new Set(
    Object.values(config.configs)
      .map((generateConfig) => generateConfig.outputFileNameSuffix)
      .filter(Boolean),
  );

  const modules = new Set<string>();
  for (const file of filesData) {
    const relativeFilePath = path.relative(config.output, file.fileName);
    const segments = relativeFilePath.split(path.sep).filter(Boolean);
    if (segments.length < 2) {
      continue;
    }

    const moduleName = segments[0];
    const fileName = segments[segments.length - 1];
    if (!fileName.startsWith(`${moduleName}.`)) {
      continue;
    }

    const suffixWithExt = fileName.slice(moduleName.length + 1);
    const suffix = suffixWithExt.replace(/\.tsx?$/, "");
    if (moduleSuffixes.has(suffix)) {
      modules.add(moduleName);
    }
  }

  return { generatedFilesCount, generatedModulesCount: modules.size };
}
