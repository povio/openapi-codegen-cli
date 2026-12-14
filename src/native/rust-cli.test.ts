import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { stringify as stringifyYaml } from "yaml";

import { resolveConfig } from "@/generators/core/resolveConfig";

import { generateFilesFromNativeOpenAPI } from "./generateFilesFromNativeOpenAPI";

const BIN_PATH = path.resolve(
  process.cwd(),
  process.platform === "win32" ? "dist/openapi-codegen.exe" : "dist/openapi-codegen",
);

async function readTree(dir: string): Promise<Record<string, string>> {
  const result: Record<string, string> = {};
  const walk = async (current: string) => {
    const entries = await import("node:fs/promises").then((fs) => fs.readdir(current, { withFileTypes: true }));
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else {
        result[path.relative(dir, full).split(path.sep).join("/")] = await readFile(full, "utf8");
      }
    }
  };
  await walk(dir);
  return Object.fromEntries(Object.entries(result).sort(([a], [b]) => a.localeCompare(b)));
}

describe("standalone Rust CLI binary", () => {
  test("supports --version and --help", () => {
    const version = execFileSync(BIN_PATH, ["--version"], { encoding: "utf8" }).trim();
    expect(version.length).toBeGreaterThan(0);

    const help = execFileSync(BIN_PATH, ["--help"], { encoding: "utf8" });
    expect(help).toContain("openapi-codegen generate");
    expect(help).toContain("openapi-codegen check");
  });

  test("matches generateFilesFromNativeOpenAPI byte-for-byte with CLI flags", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "rust-cli-flags-"));
    const output = path.join(dir, "output");
    try {
      const input = path.resolve("test/petstore.yaml");
      const source = await readFile(input, "utf8");
      execFileSync(
        BIN_PATH,
        [
          "generate",
          "--input",
          input,
          "--output",
          output,
          "--no-incremental",
          "--no-acl",
          "--restClientImportPath",
          "@test/rest",
        ],
        { cwd: dir },
      );

      const expected = generateFilesFromNativeOpenAPI(
        source,
        true,
        resolveConfig({
          fileConfig: {
            input,
            output: ".",
            acl: false,
            restClientImportPath: "@test/rest",
          },
          params: {},
        }),
      );
      const expectedTree = Object.fromEntries(
        expected.map((f) => [f.fileName.replace(/^\.\//, ""), f.content]).sort(([a], [b]) => a.localeCompare(b)),
      );
      expect(await readTree(output)).toEqual(expectedTree);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test.each(["json", "yaml", "mjs"] as const)(
    "loads %s configuration files and matches expected output",
    async (format) => {
      const dir = await mkdtemp(path.join(os.tmpdir(), `rust-cli-${format}-`));
      const output = path.join(dir, "output");
      const configPath = path.join(dir, `codegen.config.${format}`);
      const configObj = {
        input: path.resolve("test/petstore.yaml"),
        output,
        incremental: false,
        modelsInCommon: true,
        acl: false,
        mutationEffects: false,
        restClientImportPath: "@test/rest",
      };
      const configBody =
        format === "json"
          ? JSON.stringify(configObj)
          : format === "yaml"
            ? stringifyYaml(configObj)
            : `export default ${JSON.stringify(configObj)};\n`;
      try {
        await writeFile(configPath, configBody);
        execFileSync(BIN_PATH, ["generate", "--config", configPath]);

        const source = await readFile("test/petstore.yaml", "utf8");
        const expected = generateFilesFromNativeOpenAPI(
          source,
          true,
          resolveConfig({ fileConfig: { ...configObj, output: "." }, params: {} }),
        );
        const expectedTree = Object.fromEntries(
          expected.map((f) => [f.fileName.replace(/^\.\//, ""), f.content]).sort(([a], [b]) => a.localeCompare(b)),
        );
        expect(await readTree(output)).toEqual(expectedTree);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );

  test("skips unchanged incremental runs and clears stale generated files with --clearOutput", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "rust-cli-incr-"));
    const input = path.join(dir, "spec.json");
    const output = path.join(dir, "output");
    const doc = (withObsolete: boolean) => ({
      openapi: "3.0.3",
      info: { title: "CLI", version: "1.0.0" },
      paths: Object.fromEntries(
        (withObsolete ? ["records", "obsolete"] : ["records"]).map((tag) => [
          `/${tag}`,
          { get: { operationId: `read${tag}`, tags: [tag], responses: { "204": { description: "OK" } } } },
        ]),
      ),
    });

    try {
      await writeFile(input, JSON.stringify(doc(true)));
      execFileSync(
        BIN_PATH,
        [
          "generate",
          "--input",
          input,
          "--output",
          output,
          "--no-acl",
          "--no-mutationEffects",
          "--restClientImportPath",
          "@test/rest",
        ],
        { cwd: dir },
      );

      const currentApi = path.join(output, "records/records.api.ts");
      const staleApi = path.join(output, "obsolete/obsolete.api.ts");
      const userFile = path.join(output, "obsolete/notes.ts");
      await writeFile(userFile, "// keep me\n");

      const sentinel = new Date("2001-01-01T00:00:00Z");
      await utimes(currentApi, sentinel, sentinel);
      const beforeMtime = (await stat(currentApi)).mtimeMs;

      const secondOut = execFileSync(
        BIN_PATH,
        [
          "generate",
          "--input",
          input,
          "--output",
          output,
          "--no-acl",
          "--no-mutationEffects",
          "--restClientImportPath",
          "@test/rest",
          "--verbose",
        ],
        { cwd: dir, encoding: "utf8" },
      );
      expect(secondOut).toContain("OpenAPI and config unchanged. Skipping generation.");
      expect((await stat(currentApi)).mtimeMs).toBe(beforeMtime);

      await writeFile(input, JSON.stringify(doc(false)));
      execFileSync(
        BIN_PATH,
        [
          "generate",
          "--input",
          input,
          "--output",
          output,
          "--clearOutput",
          "--no-acl",
          "--no-mutationEffects",
          "--restClientImportPath",
          "@test/rest",
        ],
        { cwd: dir },
      );
      await expect(stat(staleApi)).rejects.toMatchObject({ code: "ENOENT" });
      expect(await readFile(userFile, "utf8")).toBe("// keep me\n");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("check command prints output paths", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "rust-cli-check-"));
    const configPath = path.join(dir, "codegen.config.json");
    try {
      await mkdir(dir, { recursive: true });
      await writeFile(
        configPath,
        JSON.stringify({ input: path.resolve("test/petstore.yaml"), output: path.join(dir, "out") }),
      );
      const out = execFileSync(BIN_PATH, ["check", "--config", configPath], { encoding: "utf8" });
      expect(out).toContain("Outputs:");
      expect(out).toContain("common/common.models.ts");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
