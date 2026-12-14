use std::collections::{HashMap, HashSet};
use std::fs;
use std::hash::Hasher;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant, SystemTime};

use openapi_codegen_native::config::GenerateOptions;
use openapi_codegen_native::files::WriteOptions;
use openapi_codegen_native::{check_document, compile_and_write_files};
use rustc_hash::FxHasher;
use serde::{Deserialize, Serialize};
use serde_json::{Map as JsonMap, Value as JsonValue};

const MANIFEST_VERSION: u32 = 1;
const DEFAULT_INPUT: &str = "http://localhost:4000/docs-json/";
const DEFAULT_CONFIG_NAMES: &[&str] = &[
    "openapi-codegen.config.json",
    "openapi-codegen.config.yaml",
    "openapi-codegen.config.yml",
    "openapi-codegen.config.mjs",
    "openapi-codegen.config.ts",
];
const COMMA_LIST_KEYS: &[&str] = &[
    "includeTags",
    "excludeTags",
    "includeSchemas",
    "inlineEndpointsExcludeModules",
    "workspaceContext",
];
const BOOL_FLAGS: &[&str] = &[
    "clearOutput",
    "incremental",
    "tsNamespaces",
    "treeShakeableNamespaces",
    "splitByTags",
    "excludeRedundantZodSchemas",
    "compileSchemas",
    "lazySchemas",
    "generateJsDoc",
    "withImplicitRequiredProps",
    "withDefaultValues",
    "withDescription",
    "allReadonly",
    "extractEnums",
    "modelsInCommon",
    "modelsInModules",
    "withDeprecatedEndpoints",
    "standalone",
    "modelsOnly",
    "acl",
    "checkAcl",
    "abilityContextGenericAppAbilities",
    "replaceOptionalWithNullish",
    "infiniteQueries",
    "prefetchQueries",
    "mutationEffects",
    "mutationDefaultOnError",
    "mutationScope",
    "parseRequestParams",
    "inlineEndpoints",
    "axiosRequestConfig",
    "verbose",
    "watch",
];

#[derive(Serialize, Deserialize)]
struct IncrementalManifest {
    version: u32,
    key: String,
    files: HashMap<String, String>,
    stats: ManifestStats,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ManifestStats {
    generated_files_count: usize,
    generated_modules_count: usize,
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if let Err(err) = run(&args) {
        eprintln!("[ERROR] {err}");
        eprintln!("[INFO] Use '--help' for more info");
        std::process::exit(1);
    }
}

fn run(args: &[String]) -> Result<(), String> {
    let end = args.iter().position(|a| a == "--").unwrap_or(args.len());
    let flags = &args[..end];
    let command_name = flags
        .iter()
        .find(|a| !a.starts_with('-'))
        .map(String::as_str);

    if flags.iter().any(|a| a == "--version" || a == "-v") {
        println!("{}", package_version());
        return Ok(());
    }

    if flags.iter().any(|a| a == "--help" || a == "-h") {
        print_help(command_name);
        return Ok(());
    }

    let Some(cmd) = command_name else {
        return Err("Not enough non-option arguments: got 0, need at least 1".into());
    };

    match cmd {
        "generate" => run_generate_cmd(args),
        "check" => run_check_cmd(args),
        other => Err(format!("Unknown command: {other}")),
    }
}

fn package_version() -> String {
    if let Ok(v) = std::env::var("OPENAPI_CODEGEN_VERSION")
        && !v.is_empty()
    {
        return v;
    }
    if let Ok(raw) = fs::read_to_string("package.json")
        && let Ok(parsed) = serde_json::from_str::<JsonValue>(&raw)
        && let Some(version) = parsed.get("version").and_then(JsonValue::as_str)
    {
        return version.to_string();
    }
    env!("CARGO_PKG_VERSION").to_string()
}

fn print_help(command: Option<&str>) {
    match command {
        Some("generate") => {
            println!("Usage: openapi-codegen generate [options]\n");
            println!("Generate code from OpenAPI spec\n");
            println!("Options:");
            println!("  --config <path>         Path to config (.json, .yaml, .mjs, .ts)");
            println!("  --input <path|url>      OpenAPI spec file path or URL");
            println!("  --output <dir>          Output directory (default: \"output\")");
            println!("  --clearOutput           Remove stale generated files");
            println!("  --incremental           Skip generation when unchanged (default: true)");
            println!("  --no-incremental        Disable incremental manifest cache");
            println!("  --watch                 Regenerate when spec or config changes");
            println!("  --verbose               Print progress and timing");
        }
        Some("check") => {
            println!("Usage: openapi-codegen check [options]\n");
            println!("Check OpenAPI spec\n");
            println!("Options:");
            println!("  --config <path>         Path to config (.json, .yaml, .mjs, .ts)");
            println!("  --input <path|url>      OpenAPI spec file path or URL");
            println!("  --verbose               Print progress and timing");
        }
        _ => {
            println!("Usage: openapi-codegen <command> [options]\n");
            println!("Commands:");
            println!("  openapi-codegen generate   Generate code from OpenAPI spec");
            println!("  openapi-codegen check      Check OpenAPI spec\n");
            println!("Global Options:");
            println!("  -h, --help                 Show help");
            println!("  -v, --version              Show version");
        }
    }
}

fn run_generate_cmd(args: &[String]) -> Result<(), String> {
    let cli_map = parse_cli_flags(args)?;
    let verbose = json_bool(&cli_map, "verbose").unwrap_or(false);
    let watch = json_bool(&cli_map, "watch").unwrap_or(false);
    let config_arg = cli_map
        .get("config")
        .and_then(JsonValue::as_str)
        .map(str::to_string);

    if verbose {
        println!("==== OpenAPI CodeGen {} ====", package_version());
    }

    let resolved_input = generate_once(&cli_map, config_arg.as_deref(), verbose, false)?;

    if watch {
        watch_loop(&cli_map, config_arg.as_deref(), &resolved_input, verbose)?;
    }

    Ok(())
}

fn run_check_cmd(args: &[String]) -> Result<(), String> {
    let started = Instant::now();
    let cli_map = parse_cli_flags(args)?;
    let verbose = json_bool(&cli_map, "verbose").unwrap_or(false);
    let config_arg = cli_map
        .get("config")
        .and_then(JsonValue::as_str)
        .map(str::to_string);

    if verbose {
        println!("==== OpenAPI CodeGen {} ====", package_version());
        println!("[INFO] Resolving config...");
    }

    let (input, _, _, options) = load_and_resolve_config(&cli_map, config_arg.as_deref())?;

    if verbose {
        println!("[INFO] Parsing OpenAPI spec...");
    }
    let (source, yaml) = load_openapi_source(&input)?;

    if verbose {
        println!("[INFO] Running check...");
    }
    let outputs = check_document(&source, yaml, &options)?;
    println!("Outputs:");
    for output in outputs {
        println!("- {output}");
    }
    println!("[SUCCESS] Time: {}ms", started.elapsed().as_millis());
    Ok(())
}

fn generate_once(
    cli_map: &JsonMap<String, JsonValue>,
    config_arg: Option<&str>,
    verbose: bool,
    quiet: bool,
) -> Result<String, String> {
    let started = Instant::now();
    let profile_enabled = std::env::var_os("OPENAPI_CODEGEN_PROFILE").is_some();

    let t0 = Instant::now();
    let (input, clear_output, incremental, options) = load_and_resolve_config(cli_map, config_arg)?;
    let config_ms = t0.elapsed().as_secs_f64() * 1000.0;

    if verbose && !quiet {
        println!("[INFO] Generating code...");
    }

    let t1 = Instant::now();
    let (source, yaml) = load_openapi_source(&input)?;
    let read_ms = t1.elapsed().as_secs_f64() * 1000.0;

    let options_json =
        serde_json::to_string(&options).map_err(|e| format!("Failed to serialize options: {e}"))?;
    let output_path = Path::new(&options.output);
    let output_abs = resolve_abs_path(output_path);
    let output_abs_str = output_abs.to_string_lossy().into_owned();

    let t2 = Instant::now();
    let (cache_path, cache_key, previous_manifest) = if incremental {
        let key = compute_cache_key(&[
            &executable_stamp(),
            &input,
            &options_json,
            if clear_output { "1" } else { "0" },
            &source,
        ]);
        let path = cache_manifest_path(&output_abs_str);
        let manifest = read_manifest(&path);
        (Some(path), Some(key), manifest)
    } else {
        (None, None, None)
    };
    let key_ms = t2.elapsed().as_secs_f64() * 1000.0;

    if !clear_output
        && let (Some(key), Some(manifest)) = (cache_key.as_ref(), previous_manifest.as_ref())
        && manifest.key == *key
        && manifest.files.keys().all(|file| Path::new(file).exists())
    {
        let elapsed_ms = started.elapsed().as_millis();
        if verbose {
            if quiet {
                println!("[INFO] Unchanged ({elapsed_ms}ms)");
            } else {
                println!("[INFO] OpenAPI and config unchanged. Skipping generation.");
            }
        }
        if verbose && !quiet {
            println!("[SUCCESS] Time: {elapsed_ms}ms");
            if profile_enabled {
                print_profile(config_ms, read_ms, key_ms, None);
            }
        }
        return Ok(input);
    }

    let output_existed = output_abs.exists();
    let previous_hashes = if output_existed {
        previous_manifest.map(|m| m.files)
    } else {
        None
    };

    let t3 = Instant::now();
    let write_options = WriteOptions::for_cli(output_abs_str.clone(), previous_hashes, !output_existed);
    let generated = compile_and_write_files(&source, yaml, &options, &write_options)?;
    let compile_write_ms = t3.elapsed().as_secs_f64() * 1000.0;

    if clear_output {
        let expected: HashSet<PathBuf> = generated
            .names
            .iter()
            .map(|name| resolve_abs_path(Path::new(name)))
            .collect();
        clean_stale_generated_files(&output_abs, &expected, &options);
    }

    if let (Some(path), Some(key)) = (cache_path, cache_key) {
        let mut file_map = HashMap::with_capacity(generated.names.len());
        let mut modules = HashSet::new();
        for (name, hash) in generated.names.iter().zip(generated.hashes.iter()) {
            let abs = resolve_abs_path(Path::new(name));
            file_map.insert(abs.to_string_lossy().into_owned(), hash.clone());
            if let Ok(rel) = abs.strip_prefix(&output_abs)
                && let Some(first) = rel.components().next()
            {
                modules.insert(first.as_os_str().to_string_lossy().into_owned());
            }
        }
        let manifest = IncrementalManifest {
            version: MANIFEST_VERSION,
            key,
            files: file_map,
            stats: ManifestStats {
                generated_files_count: generated.names.len(),
                generated_modules_count: modules.len(),
            },
        };
        save_manifest(&path, &manifest);
    }

    let elapsed_ms = started.elapsed().as_millis();
    if verbose {
        if quiet {
            println!(
                "[SUCCESS] Generated {} files in {elapsed_ms}ms",
                generated.names.len()
            );
        } else {
            println!("[SUCCESS] Time: {elapsed_ms}ms");
            if profile_enabled {
                print_profile(config_ms, read_ms, key_ms, Some(compile_write_ms));
            }
        }
    }

    Ok(input)
}

fn print_profile(config_ms: f64, read_ms: f64, key_ms: f64, generate_ms: Option<f64>) {
    println!("[INFO] Profile breakdown:");
    println!("[INFO]   config.load+resolve: {config_ms:.2}ms");
    println!("[INFO]   openapi.read: {read_ms:.2}ms");
    println!("[INFO]   incremental.key: {key_ms:.2}ms");
    if let Some(gen_ms) = generate_ms {
        println!("[INFO]   generate+write: {gen_ms:.2}ms");
    }
}

fn watch_loop(
    cli_map: &JsonMap<String, JsonValue>,
    config_arg: Option<&str>,
    initial_input: &str,
    verbose: bool,
) -> Result<(), String> {
    if is_http_url(initial_input) {
        println!("[INFO] Watching is only supported for local OpenAPI files.");
        return Ok(());
    }
    let resolved_config = resolve_config_path(config_arg);
    let mut watched_paths = vec![PathBuf::from(initial_input)];
    if let Some(cfg) = resolved_config {
        watched_paths.push(cfg);
    }
    let mut prev_state = snapshot_files(&watched_paths);
    println!(
        "[INFO] Watching for changes in {}",
        watched_paths
            .iter()
            .map(|p| p.display().to_string())
            .collect::<Vec<_>>()
            .join(", ")
    );

    loop {
        std::thread::sleep(Duration::from_millis(300));
        let next_state = snapshot_files(&watched_paths);
        if next_state != prev_state {
            prev_state = next_state;
            if let Err(err) = generate_once(cli_map, config_arg, true, !verbose) {
                eprintln!("[ERROR] {err}");
            }
        }
    }
}

fn snapshot_files(paths: &[PathBuf]) -> Vec<Option<(u64, SystemTime)>> {
    paths
        .iter()
        .map(|p| {
            fs::metadata(p)
                .ok()
                .and_then(|m| m.modified().ok().map(|t| (m.len(), t)))
        })
        .collect()
}

fn parse_cli_flags(args: &[String]) -> Result<JsonMap<String, JsonValue>, String> {
    let mut parsed = JsonMap::new();
    let mut index = 0;
    while index < args.len() {
        let arg = &args[index];
        if arg == "--" {
            break;
        }
        if !arg.starts_with("--") || arg.len() == 2 {
            index += 1;
            continue;
        }
        let body = &arg[2..];
        let (raw_name, inline_val) = match body.split_once('=') {
            Some((k, v)) => (k, Some(v)),
            None => (body, None),
        };
        let mut name = kebab_to_camel(raw_name);
        let mut negated = false;
        if inline_val.is_none()
            && !is_known_option(&name)
            && (raw_name.starts_with("no-")
                || (raw_name.starts_with("no")
                    && raw_name
                        .as_bytes()
                        .get(2)
                        .is_some_and(u8::is_ascii_uppercase)))
        {
            let rest = if let Some(stripped) = raw_name.strip_prefix("no-") {
                stripped
            } else {
                &raw_name[2..]
            };
            let camel = kebab_to_camel(rest);
            name = decapitalize_first(&camel);
            negated = true;
        }
        let is_bool = BOOL_FLAGS.contains(&name.as_str());
        let next = args.get(index + 1).map(String::as_str);

        let value = if negated {
            JsonValue::Bool(false)
        } else if is_bool || (inline_val.is_none() && next.is_none_or(|n| n.starts_with('-'))) {
            if let Some(v) = inline_val {
                JsonValue::Bool(v == "true")
            } else if matches!(next, Some("true" | "false")) {
                index += 1;
                JsonValue::Bool(next == Some("true"))
            } else {
                JsonValue::Bool(true)
            }
        } else if let Some(v) = inline_val {
            parse_scalar_flag(&name, v)
        } else if let Some(n) = next
            && !n.starts_with('-')
        {
            index += 1;
            parse_scalar_flag(&name, n)
        } else {
            parse_scalar_flag(&name, "")
        };

        parsed.insert(name, value);
        index += 1;
    }

    if let Some(rest_client) = parsed.get("restClient").and_then(JsonValue::as_str)
        && rest_client != "axios"
        && rest_client != "native"
    {
        return Err(format!(
            "Invalid values: Argument: restClient, Given: \"{rest_client}\", Choices: \"axios\", \"native\""
        ));
    }
    Ok(parsed)
}

fn parse_scalar_flag(name: &str, raw: &str) -> JsonValue {
    if COMMA_LIST_KEYS.contains(&name) {
        let items: Vec<JsonValue> = raw
            .split(',')
            .filter(|s| !s.is_empty())
            .map(|s| JsonValue::String(s.to_string()))
            .collect();
        JsonValue::Array(items)
    } else {
        JsonValue::String(raw.to_string())
    }
}

fn is_known_option(name: &str) -> bool {
    BOOL_FLAGS.contains(&name)
        || COMMA_LIST_KEYS.contains(&name)
        || matches!(
            name,
            "config"
                | "input"
                | "output"
                | "tsPath"
                | "defaultTag"
                | "excludePathRegex"
                | "importPath"
                | "zodImportPath"
                | "restClient"
                | "restClientImportPath"
                | "mutationEffectsImportPath"
                | "aclCheckImportPath"
                | "removeOperationPrefixEndingWith"
                | "baseUrl"
        )
}

fn kebab_to_camel(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut upper_next = false;
    for ch in input.chars() {
        if ch == '-' {
            upper_next = true;
        } else if upper_next {
            for up in ch.to_uppercase() {
                out.push(up);
            }
            upper_next = false;
        } else {
            out.push(ch);
        }
    }
    out
}

fn decapitalize_first(s: &str) -> String {
    let mut chars = s.chars();
    match chars.next() {
        Some(first) => first.to_lowercase().to_string() + chars.as_str(),
        None => String::new(),
    }
}

fn resolve_config_path(config_arg: Option<&str>) -> Option<PathBuf> {
    if let Some(p) = config_arg {
        return Some(PathBuf::from(p));
    }
    for name in DEFAULT_CONFIG_NAMES {
        let p = Path::new(name);
        if p.exists() {
            return Some(p.to_path_buf());
        }
    }
    None
}

fn load_config_file(config_arg: Option<&str>) -> Result<JsonValue, String> {
    let Some(path) = resolve_config_path(config_arg) else {
        return Ok(JsonValue::Object(JsonMap::new()));
    };
    if !path.exists() {
        return Err(format!("Configuration file not found: {}", path.display()));
    }
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(str::to_ascii_lowercase)
        .unwrap_or_default();
    match ext.as_str() {
        "json" => {
            let text = fs::read_to_string(&path)
                .map_err(|e| format!("Failed to read config {}: {e}", path.display()))?;
            serde_json::from_str(&text)
                .map_err(|e| format!("Failed to parse JSON config {}: {e}", path.display()))
        }
        "yaml" | "yml" => {
            let text = fs::read_to_string(&path)
                .map_err(|e| format!("Failed to read config {}: {e}", path.display()))?;
            serde_yaml::from_str(&text)
                .map_err(|e| format!("Failed to parse YAML config {}: {e}", path.display()))
        }
        "mjs" | "ts" | "js" | "cjs" => load_js_config(&path),
        _ => Err(format!(
            "Unsupported configuration extension '.{ext}' in {}. Use .json, .yaml, .yml, .mjs, or .ts",
            path.display()
        )),
    }
}

fn load_js_config(path: &Path) -> Result<JsonValue, String> {
    let abs = resolve_abs_path(path);
    let abs_str = abs.to_string_lossy().into_owned();
    let script = "import { pathToFileURL } from 'node:url'; const m = await import(pathToFileURL(process.argv[1]).href); console.log(JSON.stringify(m.default ?? m));";
    for runtime in ["bun", "node"] {
        match Command::new(runtime)
            .args(["-e", script, &abs_str])
            .stderr(Stdio::piped())
            .output()
        {
            Ok(out) if out.status.success() => {
                let stdout = String::from_utf8_lossy(&out.stdout);
                return serde_json::from_str(stdout.trim()).map_err(|e| {
                    format!(
                        "Failed to parse evaluated config from {}: {e}",
                        path.display()
                    )
                });
            }
            Ok(out) => {
                let stderr = String::from_utf8_lossy(&out.stderr);
                if runtime == "node" || !stderr.contains("command not found") {
                    // Try node next if bun failed on something else, or return error if both fail.
                    if runtime == "node" {
                        return Err(format!(
                            "Failed to load JS/TS config {} via {runtime}: {}",
                            path.display(),
                            stderr.trim()
                        ));
                    }
                }
            }
            Err(_) => continue,
        }
    }
    Err(format!(
        "Cannot evaluate JS/TS config {}: neither 'bun' nor 'node' was found in PATH",
        path.display()
    ))
}

fn load_and_resolve_config(
    cli_map: &JsonMap<String, JsonValue>,
    config_arg: Option<&str>,
) -> Result<(String, bool, bool, GenerateOptions), String> {
    let mut merged = load_config_file(config_arg)?;
    let mut cli_clean = cli_map.clone();
    cli_clean.remove("config");
    deep_merge(&mut merged, JsonValue::Object(cli_clean));

    let obj = merged
        .as_object_mut()
        .ok_or_else(|| "Resolved configuration must be an object".to_string())?;
    let input = obj
        .remove("input")
        .and_then(|v| v.as_str().map(str::to_string))
        .unwrap_or_else(|| DEFAULT_INPUT.to_string());
    let clear_output = obj
        .remove("clearOutput")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let incremental = obj
        .remove("incremental")
        .and_then(|v| v.as_bool())
        .unwrap_or(true);
    obj.remove("watch");
    obj.remove("verbose");

    let mut options: GenerateOptions =
        serde_json::from_value(merged).map_err(|e| format!("Invalid configuration: {e}"))?;
    options.normalize_and_validate()?;
    Ok((input, clear_output, incremental, options))
}

fn deep_merge(base: &mut JsonValue, overlay: JsonValue) {
    match (base, overlay) {
        (JsonValue::Object(base_map), JsonValue::Object(overlay_map)) => {
            for (k, v) in overlay_map {
                if v.is_null() {
                    continue;
                }
                match base_map.get_mut(&k) {
                    Some(existing) if existing.is_object() && v.is_object() => {
                        deep_merge(existing, v);
                    }
                    _ => {
                        base_map.insert(k, v);
                    }
                }
            }
        }
        (base_slot, overlay_val) => *base_slot = overlay_val,
    }
}

fn json_bool(map: &JsonMap<String, JsonValue>, key: &str) -> Option<bool> {
    map.get(key).and_then(JsonValue::as_bool)
}

fn is_http_url(input: &str) -> bool {
    input.starts_with("http://") || input.starts_with("https://")
}

fn load_openapi_source(input: &str) -> Result<(String, bool), String> {
    if is_http_url(input) {
        let output = Command::new("curl")
            .args(["-fsSL", input])
            .output()
            .map_err(|e| format!("Failed to invoke curl for {input}: {e}"))?;
        if !output.status.success() {
            let err = String::from_utf8_lossy(&output.stderr);
            return Err(format!("Failed to fetch OpenAPI spec from {input}: {}", err.trim()));
        }
        let source = String::from_utf8(output.stdout)
            .map_err(|e| format!("OpenAPI response from {input} is not valid UTF-8: {e}"))?;
        let yaml = looks_like_yaml(&source);
        return Ok((source, yaml));
    }

    let source = fs::read_to_string(input)
        .map_err(|e| format!("Failed to read OpenAPI spec file {input}: {e}"))?;
    let yaml = match Path::new(input)
        .extension()
        .and_then(|e| e.to_str())
        .map(str::to_ascii_lowercase)
        .as_deref()
    {
        Some("yaml" | "yml") => true,
        Some("json") => false,
        _ => looks_like_yaml(&source),
    };
    Ok((source, yaml))
}

fn looks_like_yaml(source: &str) -> bool {
    let trimmed = source.trim_start();
    !trimmed.starts_with('{') && !trimmed.starts_with('[')
}

fn resolve_abs_path(path: &Path) -> PathBuf {
    if path.is_absolute() {
        return normalize_path(path);
    }
    match std::env::current_dir() {
        Ok(cwd) => normalize_path(&cwd.join(path)),
        Err(_) => path.to_path_buf(),
    }
}

fn normalize_path(path: &Path) -> PathBuf {
    use std::path::Component;
    let mut stack = Vec::new();
    for comp in path.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                if matches!(stack.last(), Some(Component::Normal(_))) {
                    stack.pop();
                } else if !matches!(stack.last(), Some(Component::RootDir)) {
                    stack.push(comp);
                }
            }
            _ => stack.push(comp),
        }
    }
    stack.iter().collect()
}

fn executable_stamp() -> String {
    std::env::current_exe()
        .ok()
        .and_then(|p| fs::metadata(p).ok())
        .and_then(|m| m.modified().ok())
        .and_then(|t| t.duration_since(SystemTime::UNIX_EPOCH).ok())
        .map(|d| d.as_nanos().to_string())
        .unwrap_or_else(|| "0".into())
}

fn compute_cache_key(parts: &[&str]) -> String {
    let mut hasher = FxHasher::default();
    for (idx, part) in parts.iter().enumerate() {
        if idx > 0 {
            hasher.write_u8(0);
        }
        hasher.write(part.as_bytes());
    }
    format!("{:016x}", hasher.finish())
}

fn cache_manifest_path(output_abs: &str) -> PathBuf {
    let hash = compute_cache_key(&[output_abs]);
    std::env::temp_dir()
        .join("openapi-codegen-cli-cache")
        .join(format!("{hash}.json"))
}

fn read_manifest(path: &Path) -> Option<IncrementalManifest> {
    let raw = fs::read_to_string(path).ok()?;
    let manifest: IncrementalManifest = serde_json::from_str(&raw).ok()?;
    if manifest.version == MANIFEST_VERSION {
        Some(manifest)
    } else {
        None
    }
}

fn save_manifest(path: &Path, manifest: &IncrementalManifest) {
    let Some(parent) = path.parent() else {
        return;
    };
    if fs::create_dir_all(parent).is_err() {
        return;
    }
    let Ok(json) = serde_json::to_string(manifest) else {
        return;
    };
    let tmp = path.with_extension(format!("{}.tmp", std::process::id()));
    if fs::write(&tmp, json).is_ok() {
        let _ = fs::rename(&tmp, path);
    }
}

fn clean_stale_generated_files(output_abs: &Path, expected: &HashSet<PathBuf>, options: &GenerateOptions) {
    if !output_abs.exists() {
        return;
    }
    let suffixes: HashSet<&str> = ["models", "endpoints", "queries", "acl"]
        .into_iter()
        .filter_map(|k| options.configs.get(k))
        .map(|c| c.output_file_name_suffix.as_str())
        .filter(|s| !s.is_empty())
        .collect();

    let mut stack = vec![output_abs.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let p = entry.path();
            if p.is_dir() {
                stack.push(p);
                continue;
            }
            if is_generated_file(&p, output_abs, &suffixes) && !expected.contains(&normalize_path(&p)) {
                let _ = fs::remove_file(&p);
            }
        }
    }
    remove_empty_dirs(output_abs, output_abs);
}

fn is_generated_file(file_path: &Path, output_abs: &Path, suffixes: &HashSet<&str>) -> bool {
    let Ok(rel) = file_path.strip_prefix(output_abs) else {
        return false;
    };
    let rel_str = rel.to_string_lossy().replace('\\', "/");
    if matches!(
        rel_str.as_str(),
        ".openapi-codegen-cache.json"
            | "app-rest-client.ts"
            | "queryModules.ts"
            | "acl/app.ability.ts"
            | "domain-errors.ts"
    ) {
        return true;
    }
    if file_path.extension().and_then(|e| e.to_str()) != Some("ts") {
        return false;
    }
    let components: Vec<String> = rel
        .components()
        .filter_map(|c| c.as_os_str().to_str().map(str::to_string))
        .collect();
    if components.len() < 2 {
        return false;
    }
    let module_name = &components[0];
    let file_name = &components[components.len() - 1];
    let prefix = format!("{module_name}.");
    if !file_name.starts_with(&prefix) {
        return false;
    }
    let suffix = file_name[prefix.len()..].trim_end_matches(".ts");
    suffixes.contains(suffix)
}

fn remove_empty_dirs(dir: &Path, root: &Path) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let p = entry.path();
        if p.is_dir() {
            remove_empty_dirs(&p, root);
        }
    }
    if dir != root
        && let Ok(mut entries) = fs::read_dir(dir)
        && entries.next().is_none()
    {
        let _ = fs::remove_dir(dir);
    }
}
