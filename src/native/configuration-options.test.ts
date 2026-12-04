import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parse, stringify } from "yaml";
import { describe, expect, test } from "vitest";

import { GenerateFileData } from "@/generators/types/generate";

import { renderScenario, scenarios, type Scenario } from "./test-scenarios";

const fixtures = {
  petstore: readFileSync("test/petstore.yaml", "utf8"),
  configuration: readFileSync("test/configuration.yaml", "utf8"),
  rendererRegressions: readFileSync("test/renderer-regressions.yaml", "utf8"),
};

function render(source: string, options: Scenario["options"]) {
  const { files, route } = renderScenario(source, { name: "options", options });
  expect(route).toBe("native");
  return files;
}

function fileContent(files: GenerateFileData[], fileName: string) {
  const file = files.find((entry) => entry.fileName === `generated/${fileName}`);
  if (!file) throw new Error(`Missing ${fileName} in ${files.map((entry) => entry.fileName).join(", ")}`);
  return file.content;
}

function fileNames(files: GenerateFileData[]) {
  return files.map(({ fileName }) => path.relative("generated", fileName)).sort();
}

describe("every configuration renders natively", () => {
  const health = parse(fixtures.petstore);
  const sources = {
    ...fixtures,
    petstoreHealth: stringify({ ...health, paths: { "/health": health.paths["/health"] }, components: {} }),
  };
  test.each(Object.entries(sources))("%s", (_name, source) => {
    for (const scenario of scenarios) {
      const { route } = renderScenario(source, scenario);
      expect(route).toBe(scenario.invalid ? "rejected" : "native");
    }
  });
});

describe("splitByTags: false", () => {
  test("generates every endpoint and model into the default tag module", () => {
    const files = render(fixtures.petstore, { splitByTags: false, tsNamespaces: true });
    expect(fileNames(files)).toEqual([
      "common/common.api.ts",
      "common/common.models.ts",
      "common/common.queries.ts",
      "queryModules.ts",
    ]);
    const queries = fileContent(files, "common/common.queries.ts");
    expect(queries).toContain('import { CommonApi } from "./common.api";');
    expect(queries).toContain("export namespace CommonQueries {");
    expect(queries).toContain("CommonApi.findPetsByStatus(");
    expect(queries).toContain("CommonApi.getInventory(");
    const models = fileContent(files, "common/common.models.ts");
    expect(models).toContain("export const PetSchema = ");
    expect(models).toContain("export const OrderSchema = ");
    expect(fileContent(files, "queryModules.ts")).toContain('Common = "CommonQueries"');
  });

  test("keeps ACL abilities in the default tag module", () => {
    const files = render(fixtures.configuration, { splitByTags: false, acl: true, checkAcl: true });
    expect(fileNames(files)).toContain("common/common.acl.ts");
    expect(fileContent(files, "common/common.acl.ts")).toContain("export const canUseList = (");
    expect(fileContent(files, "common/common.queries.ts")).toContain('from "./common.acl";');
  });
});

describe("inlineEndpoints", () => {
  test("renders endpoint functions into the queries module instead of an endpoints module", () => {
    const files = render(fixtures.petstore, { inlineEndpoints: true, tsNamespaces: true });
    expect(fileNames(files).filter((name) => name.endsWith(".api.ts"))).toEqual([]);
    const queries = fileContent(files, "pet/pet.queries.ts");
    expect(queries).toContain('import { AppRestClient } from "@test/rest";');
    expect(queries).toContain('import { ZodExtended } from "@povio/openapi-codegen-cli/zod";');
    expect(queries).not.toContain("PetApi");
    expect(queries).toContain(
      [
        "const getById = (petId: number, config?: AxiosRequestConfig & { allowInvalidResponseData?: boolean }) => {",
        "  return AppRestClient.get(",
        "    { resSchema: PetModels.PetSchema },",
        "    `/pet/${petId}`,",
        "    config",
        "  );",
        "};",
      ].join("\n"),
    );
    expect(queries).toContain(
      "queryFn: ({ signal }: { signal: AbortSignal }) => getById(petId, { ...config, signal }),",
    );
  });

  test("imports runtime model schemas without namespaces", () => {
    const files = render(fixtures.petstore, { inlineEndpoints: true, tsNamespaces: false });
    const queries = fileContent(files, "pet/pet.queries.ts");
    expect(queries).toMatch(/import \{ PetSchema, .*type Pet\b.* \} from "\.\/pet\.models";/);
    expect(queries).toContain("{ resSchema: PetSchema },");
  });

  test("keeps endpoints modules for excluded modules", () => {
    const files = render(fixtures.petstore, {
      inlineEndpoints: true,
      inlineEndpointsExcludeModules: ["pet"],
      tsNamespaces: true,
    });
    expect(fileNames(files).filter((name) => name.endsWith(".api.ts"))).toEqual(["pet/pet.api.ts"]);
    expect(fileContent(files, "pet/pet.queries.ts")).toContain("PetApi.getById(");
    expect(fileContent(files, "store/store.queries.ts")).toContain("const getInventory = (");
  });

  test("inlines the single module of unsplit output", () => {
    const files = render(fixtures.petstore, { splitByTags: false, inlineEndpoints: true });
    expect(fileNames(files)).toEqual(["common/common.models.ts", "common/common.queries.ts", "queryModules.ts"]);
  });
});

describe("workspaceContext", () => {
  const options = { workspaceContext: ["officeId"], acl: true, checkAcl: true, tsNamespaces: true };

  test("resolves workspace path parameters from the workspace context in hooks", () => {
    const files = render(fixtures.configuration, options);
    const queries = fileContent(files, "items/items.queries.ts");
    expect(queries).toContain('import { useWorkspaceContext } from "@povio/openapi-codegen-cli/config";');
    expect(queries).toContain(
      [
        "export const useRead = <TData>({ officeId, id }: { officeId?: string, id: string }, options?: AppQueryOptions<typeof ItemsApi.read, TData>) => {",
        "  const queryConfig = OpenApiQueryConfig.useConfig();",
        "  const { officeId: officeIdWorkspace } = useWorkspaceContext<{ officeId?: string }>();",
        "  const normalizeOfficeId = officeId ?? officeIdWorkspace;",
        "  if (!normalizeOfficeId) {",
        "    throw Error(`OfficeId not provided`);",
        "  }",
        "",
        "  return useQuery({",
        "    ...readQueryOptions({ officeId: normalizeOfficeId, id }, { allowInvalidResponseData: queryConfig.allowInvalidResponseData }),",
      ].join("\n"),
    );
    expect(queries).toContain("checkAcl(ItemsAcl.canUseUpdate({ officeId: normalizeOfficeId } ));");
    expect(queries).toContain("ItemsApi.update(normalizeOfficeId, id, data)");
  });

  test("adds workspace ACL hooks", () => {
    const acl = fileContent(render(fixtures.configuration, options), "items/items.acl.ts");
    expect(acl).toContain('import { useWorkspaceContext } from "@povio/openapi-codegen-cli/config";');
    expect(acl).toContain(
      [
        "export const useCanUseList = (",
        "  object?: { officeId?: string,  }",
        ") => {",
        "  const { officeId: officeIdWorkspace } = useWorkspaceContext<{ officeId?: string }>();",
      ].join("\n"),
    );
    expect(acl).toContain("  return canUseList({ ...object, officeId: normalizeOfficeId });");
  });

  test("leaves endpoints without workspace parameters unchanged", () => {
    const queries = fileContent(render(fixtures.petstore, { workspaceContext: ["officeId"] }), "pet/pet.queries.ts");
    expect(queries).not.toContain("useWorkspaceContext");
  });
});

test("typechecks inline endpoints with workspace context, ACL and mutation effects", async () => {
  const output = await mkdtemp(path.join(os.tmpdir(), "native-configuration-options-"));
  try {
    const { files } = renderScenario(fixtures.configuration, {
      name: "typecheck",
      options: {
        output,
        importPath: "relative",
        restClientImportPath: "",
        standalone: true,
        inlineEndpoints: true,
        workspaceContext: ["officeId"],
        acl: true,
        checkAcl: true,
        mutationEffects: true,
        infiniteQueries: true,
        tsNamespaces: false,
      },
    });
    await symlink(path.join(process.cwd(), "node_modules"), path.join(output, "node_modules"), "dir");
    for (const file of files) {
      await mkdir(path.dirname(file.fileName), { recursive: true });
      await writeFile(file.fileName, file.content);
    }
    await writeFile(
      path.join(output, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          noEmit: true,
          strict: true,
          skipLibCheck: true,
          target: "ESNext",
          module: "ESNext",
          moduleResolution: "bundler",
          jsx: "react-jsx",
          paths: { "@povio/openapi-codegen-cli/*": [path.join(process.cwd(), "src/*")] },
        },
        include: ["**/*.ts"],
      }),
    );
    let diagnostics = "";
    try {
      execFileSync(path.join(process.cwd(), "node_modules/.bin/tsc"), ["-p", path.join(output, "tsconfig.json")], {
        encoding: "utf8",
      });
    } catch (error) {
      diagnostics = String((error as { stdout?: string }).stdout || error);
    }
    expect(diagnostics).toBe("");
  } finally {
    await rm(output, { recursive: true, force: true });
  }
}, 60_000);
