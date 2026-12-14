import { chmodSync, copyFileSync, existsSync, mkdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";

const root = process.cwd();
const manifest = path.join(root, "native", "Cargo.toml");
const userCargo = process.env.HOME ? path.join(process.env.HOME, ".cargo", "bin", "cargo") : undefined;
const brewRustup = "/opt/homebrew/opt/rustup/bin/rustup";
let command = userCargo && existsSync(userCargo) ? userCargo : "cargo";
let toolchainBin;
if (command === "cargo" && existsSync(brewRustup)) {
  const resolved = spawnSync(brewRustup, ["which", "cargo"], { encoding: "utf8" });
  if (resolved.status === 0) {
    command = resolved.stdout.trim();
    toolchainBin = path.dirname(command);
  }
}
const release = process.env.OPENAPI_NATIVE_FAST_BUILD !== "1";
const profileDir = release ? "release" : "debug";
const buildEnv = toolchainBin ? { ...process.env, PATH: `${toolchainBin}:${process.env.PATH ?? ""}` } : process.env;

function runCargo(cargoArgs) {
  const result = spawnSync(command, cargoArgs, {
    cwd: root,
    env: buildEnv,
    stdio: "inherit",
  });
  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }
}

runCargo([
  "build",
  ...(release ? ["--release"] : []),
  "--lib",
  "--features",
  "napi-bindings",
  "--manifest-path",
  manifest,
]);
runCargo(["build", ...(release ? ["--release"] : []), "--bin", "openapi-codegen", "--manifest-path", manifest]);

const libraryName =
  process.platform === "win32"
    ? "openapi_codegen_native.dll"
    : process.platform === "darwin"
      ? "libopenapi_codegen_native.dylib"
      : "libopenapi_codegen_native.so";
const source = path.join(root, "native", "target", profileDir, libraryName);
const outputDir = path.join(root, "dist");
mkdirSync(outputDir, { recursive: true });
const output = path.join(outputDir, `openapi-codegen-native-${process.platform}-${process.arch}.node`);
copyFileSync(source, output);
if (process.platform === "darwin") {
  spawnSync("xattr", ["-d", "com.apple.provenance", output], { stdio: "ignore" });
}

const binExt = process.platform === "win32" ? ".exe" : "";
const binSource = path.join(root, "native", "target", profileDir, `openapi-codegen${binExt}`);
const binOutput = path.join(outputDir, `openapi-codegen${binExt}`);
copyFileSync(binSource, binOutput);
if (process.platform !== "win32") {
  chmodSync(binOutput, 0o755);
}
if (process.platform === "darwin") {
  spawnSync("xattr", ["-d", "com.apple.provenance", binOutput], { stdio: "ignore" });
}
