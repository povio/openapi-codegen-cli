import { execFile, spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { GenerateFileFormatter } from "@/generators/types/generate";
import { GenerateOptions } from "@/generators/types/options";

const execFileAsync = promisify(execFile);

const CONFIG_FILE_NAMES = [".oxfmtrc.json"];
const BUN_CONFIG_FILE_NAMES = [
  ".oxfmtrc.json",
  ".oxfmtrc.jsonc",
  "oxfmt.config.js",
  "oxfmt.config.mjs",
  "oxfmt.config.ts",
  "bunfig.toml",
];
/** Keys of .oxfmtrc.json that select files rather than describe formatting. */
const NON_FORMAT_KEYS = new Set(["$schema", "ignorePatterns", "overrides"]);
const BUN_FMT_BATCH_SIZE = 1000;

type OxfmtModule = {
  format(
    fileName: string,
    sourceText: string,
    options?: Record<string, unknown>,
  ): Promise<{ code: string; errors: { severity: string; message: string }[] }>;
};

export type ProjectFormatter = {
  /** Changes whenever formatted output could change: formatter version or config. */
  fingerprint: string;
  load?: () => Promise<GenerateFileFormatter>;
  formatBatch?: (writtenPaths: string[]) => Promise<void>;
};

/**
 * Formats generated files the way the project's `oxfmt` (or `bun fmt`, which reads the same
 * config) would, so no separate formatting step is needed.
 *
 * - When `formatter` is `"bun"`, runs a single `bun fmt --no-script ...writtenPaths` batch
 *   subprocess after writing all changed files (no `oxfmt` package required).
 * - Otherwise (`"auto"` / `"oxfmt"`), uses the nearest `.oxfmtrc.json` above the output directory
 *   and the `oxfmt` package installed next to it. Returns undefined when no config or `oxfmt` is found.
 */
export function findProjectFormatter(
  output: string,
  formatter: GenerateOptions["formatter"] = "auto",
): ProjectFormatter | undefined {
  const resolvedOutput = path.resolve(output);

  if (formatter === "bun") {
    return createBunFormatter(resolvedOutput);
  }

  const configPath = findConfig(resolvedOutput, CONFIG_FILE_NAMES);
  if (!configPath) return undefined;
  const require = createRequire(configPath);
  let entry: string;
  let version: string;
  try {
    entry = require.resolve("oxfmt");
    version = (require("oxfmt/package.json") as { version: string }).version;
  } catch {
    if (formatter === "auto" && hasBunCli()) {
      return createBunFormatter(resolvedOutput);
    }
    console.warn(
      `[openapi-codegen] Found ${configPath} but could not load the oxfmt package, so generated files are not formatted. Install oxfmt, set formatter: "bun", or set format: false.`,
    );
    return undefined;
  }
  const config = JSON.parse(fs.readFileSync(configPath, "utf-8")) as Record<string, unknown>;
  const options = Object.fromEntries(Object.entries(config).filter(([key]) => !NON_FORMAT_KEYS.has(key)));

  return {
    fingerprint: `oxfmt@${version}:${JSON.stringify(options)}`,
    async load() {
      const oxfmt = (await import(pathToFileURL(entry).href)) as OxfmtModule;
      return async ({ fileName, content }) => {
        const result = await oxfmt.format(fileName, content, options);
        const error = result.errors.find(({ severity }) => severity === "Error");
        if (error) {
          throw new Error(`Could not format ${fileName}: ${error.message}`);
        }
        return result.code;
      };
    },
  };
}

let bunCliAvailable: boolean | undefined;

function hasBunCli(): boolean {
  if (bunCliAvailable !== undefined) return bunCliAvailable;
  if (typeof Bun !== "undefined") {
    bunCliAvailable = true;
    return true;
  }
  const result = spawnSync("bun", ["--version"], { stdio: "ignore" });
  bunCliAvailable = result.status === 0;
  return bunCliAvailable;
}

function createBunFormatter(resolvedOutput: string): ProjectFormatter {
  const configPath = findConfig(resolvedOutput, BUN_CONFIG_FILE_NAMES);
  const configDir = configPath ? path.dirname(configPath) : resolvedOutput;
  const configSignature = configPath
    ? `${path.basename(configPath)}:${fs.readFileSync(configPath, "utf-8")}`
    : "default";
  const configArgs = configPath && path.basename(configPath) !== "bunfig.toml" ? ["--config", configPath] : [];

  return {
    fingerprint: `bun-fmt:${configSignature}`,
    async formatBatch(writtenPaths: string[]) {
      if (writtenPaths.length === 0) return;
      const absolutePaths = writtenPaths.map((filePath) => path.resolve(filePath));
      for (let i = 0; i < absolutePaths.length; i += BUN_FMT_BATCH_SIZE) {
        const batch = absolutePaths.slice(i, i + BUN_FMT_BATCH_SIZE);
        await execFileAsync("bun", ["fmt", "--no-script", ...configArgs, ...batch], { cwd: configDir });
      }
    },
  };
}

function findConfig(outputPath: string, fileNames: string[]) {
  for (let directory = outputPath; ; directory = path.dirname(directory)) {
    for (const name of fileNames) {
      const candidate = path.join(directory, name);
      if (fs.existsSync(candidate)) return candidate;
    }
    if (fs.existsSync(path.join(directory, ".git")) || path.dirname(directory) === directory) return undefined;
  }
}
