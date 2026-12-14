import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { stringify } from "yaml";
import { describe, expect, test } from "vitest";

import { runGenerate } from "@/generators/run/generate.runner";

const cases = ["yaml", "json"].flatMap((format) => [false, true].map((incremental) => ({ format, incremental })));

describe("configuration input and output lifecycle", () => {
  test.each(cases)("$format / incremental=$incremental", async ({ format, incremental }) => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "codegen-lifecycle-"));
    const input = path.join(directory, `schema.${format}`);
    const output = path.join(directory, "output");
    const document = (obsolete: boolean) => ({
      openapi: "3.0.3",
      info: { title: "Lifecycle", version: "1" },
      paths: Object.fromEntries(
        (obsolete ? ["records", "obsolete"] : ["records"]).map((tag) => [
          `/${tag}`,
          { get: { operationId: `read${tag}`, tags: [tag], responses: { "204": { description: "OK" } } } },
        ]),
      ),
    });
    const saveInput = async (obsolete: boolean) => {
      const value = document(obsolete);
      await writeFile(input, format === "json" ? JSON.stringify(value) : stringify(value));
    };
    const generate = (clearOutput: boolean) =>
      runGenerate({
        fileConfig: {
          input,
          output,
          incremental,
          clearOutput,
          modelsInCommon: true,
          acl: false,
          mutationEffects: false,
          restClientImportPath: "@test/rest",
        },
      });
    try {
      await saveInput(true);
      const first = await generate(false);
      expect(first.config.input).toBe(input);
      expect(first.config.output).toBe(output);
      expect(first.stats.generatedFilesCount).toBeGreaterThan(0);
      const current = path.join(output, "records/records.api.ts");
      const stale = path.join(output, "obsolete/obsolete.api.ts");
      expect(await readFile(current, "utf8")).toContain("/records");
      expect(await readFile(stale, "utf8")).toContain("/obsolete");
      const userFile = path.join(output, "obsolete/notes.ts");
      await writeFile(userFile, "// User-owned source\n");

      const sentinel = new Date("2001-01-01T00:00:00Z");
      await utimes(current, sentinel, sentinel);
      const unchangedMtime = (await stat(current)).mtimeMs;
      await saveInput(false);
      await generate(false);
      expect(await readFile(stale, "utf8")).toContain("/obsolete");
      // Unchanged files are not rewritten with or without incremental: incremental skips
      // them by generated content, the writer by comparing with disk. No timers or sleeps.
      expect((await stat(current)).mtimeMs).toBe(unchangedMtime);

      await generate(true);
      await expect(stat(stale)).rejects.toMatchObject({ code: "ENOENT" });
      expect(await readFile(userFile, "utf8")).toBe("// User-owned source\n");
      expect((await stat(current)).mtimeMs).toBe(unchangedMtime);

      await rm(input);
      await expect(generate(true)).rejects.toMatchObject({ code: "ENOENT" });
      expect(await readFile(current, "utf8")).toContain("/records");
      expect(await readFile(userFile, "utf8")).toBe("// User-owned source\n");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe("empty shared models", () => {
  test.each(cases.flatMap((entry) => [false, true].map((modelsOnly) => ({ ...entry, modelsOnly }))))(
    "$format / incremental=$incremental / modelsOnly=$modelsOnly preserves shared enums",
    async ({ format, incremental, modelsOnly }) => {
      const directory = await mkdtemp(path.join(os.tmpdir(), "codegen-empty-models-"));
      const input = path.join(directory, `schema.${format}`);
      const output = path.join(directory, "output");
      const common = path.join(output, "common/common.models.ts");
      try {
        const document = {
          openapi: "3.0.3",
          info: { title: "No models", version: "1" },
          paths: {
            "/health": {
              get: {
                operationId: "health",
                tags: ["health"],
                responses: { "204": { description: "OK" } },
              },
            },
          },
        };
        await writeFile(input, format === "json" ? JSON.stringify(document) : stringify(document));
        const generate = (clearOutput = false) =>
          runGenerate({
            fileConfig: {
              input,
              output,
              clearOutput,
              incremental,
              modelsOnly,
              modelsInCommon: true,
              acl: false,
              mutationEffects: false,
              restClientImportPath: "@test/rest",
            },
          });
        await generate();
        await expect(stat(common)).rejects.toMatchObject({ code: "ENOENT" });
        if (!modelsOnly) {
          expect(await readFile(path.join(output, "health/health.api.ts"), "utf8")).toContain("/health");
        }
        await mkdir(path.dirname(common), { recursive: true });
        const existing = 'export enum Status { Ready = "ready" }\n';
        await writeFile(common, existing);
        const sentinel = new Date("2001-01-01T00:00:00Z");
        await utimes(common, sentinel, sentinel);
        const before = (await stat(common)).mtimeMs;
        await generate();
        expect(await readFile(common, "utf8")).toBe(existing);
        expect((await stat(common)).mtimeMs).toBe(before);
        // Explicit cleanup removes stale generated models, rather than replacing them with an empty module.
        await generate(true);
        await expect(stat(common)).rejects.toMatchObject({ code: "ENOENT" });
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
  );
});
