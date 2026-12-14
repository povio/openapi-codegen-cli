//! Turns a complete native render into output files and writes them, so the rendered contents
//! do not cross into JavaScript. Mirrors `generateFilesFromNativeOpenAPI` and the incremental
//! writer in `src/generators/run`.

use std::{
    borrow::Cow,
    collections::HashMap,
    hash::Hasher,
    io::ErrorKind,
    path::{MAIN_SEPARATOR, MAIN_SEPARATOR_STR, Path, PathBuf},
};

use crate::json::{Map, Value};
use rayon::prelude::*;
use rustc_hash::FxHasher;
use serde::Deserialize;

use crate::{config::GenerateOptions, render::decapitalize};

/// How the caller wants files handled, beyond what the generate options say.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WriteOptions {
    /// `path.resolve(output)`; manifest keys are this joined with each file's relative name.
    output_absolute: String,
    /// Content hashes of the previous run's files by absolute name, when generating incrementally.
    previous: Option<HashMap<String, String>>,
    /// Identifies post-processing (the formatter); part of every content hash.
    #[serde(default)]
    salt: String,
    /// Write changed files here. Otherwise they are returned for the caller to format and write.
    write: bool,
    /// The output directory did not exist, so no file needs comparing with what is on disk.
    #[serde(default)]
    skip_existing_check: bool,
    /// Reuse and keep compiled results in the in-process cache. Only repeated runs without the
    /// incremental manifest can hit it; hashing the source and copying the result costs a few ms.
    #[serde(default)]
    pub use_cache: bool,
}

impl WriteOptions {
    pub fn for_cli(
        output_absolute: String,
        previous: Option<HashMap<String, String>>,
        skip_existing_check: bool,
    ) -> Self {
        Self {
            output_absolute,
            previous,
            salt: String::new(),
            write: true,
            skip_existing_check,
            use_cache: false,
        }
    }
}

pub struct GeneratedFiles {
    /// Every generated file, as `output/relative/name.ts`, in generation order.
    pub names: Vec<String>,
    pub hashes: Vec<String>,
    /// Changed files the caller formats and writes (only when not writing here).
    pub changed_names: Vec<String>,
    pub changed_contents: Vec<String>,
    pub written_names: Vec<String>,
    pub written: u32,
}

pub struct RenderedOutput {
    pub models: Map,
    pub endpoints: Map,
    pub queries: Map,
    pub acl: Map,
    pub shared: Map,
    pub tags: Vec<String>,
    pub base_url: String,
}

/// The generated files of a complete native render, or `None` when the render is incomplete.
pub fn generate_files(
    mut data: Value,
    options: &GenerateOptions,
    write: &WriteOptions,
) -> Result<Option<GeneratedFiles>, String> {
    let data = data.as_object_mut().ok_or("Native data is not an object")?;
    if data.get("renderedComplete") != Some(&Value::Bool(true)) {
        return Ok(None);
    }
    let mut take = |key: &str| match data.remove(key) {
        Some(Value::Object(map)) => map,
        _ => Map::new(),
    };
    let rendered = RenderedOutput {
        models: take("renderedModels"),
        endpoints: take("renderedEndpoints"),
        queries: take("renderedQueries"),
        acl: take("renderedAcl"),
        shared: take("renderedShared"),
        tags: match data.remove("renderedTags") {
            Some(Value::Array(tags)) => tags
                .into_iter()
                .filter_map(|tag| match tag {
                    Value::String(tag) => Some(String::from(tag)),
                    _ => None,
                })
                .collect(),
            _ => Vec::new(),
        },
        base_url: data
            .get("baseUrl")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string(),
    };
    generate_files_from_rendered(rendered, options, write).map(Some)
}

/// Turns pre-assembled rendered output directly into files without packing an intermediate `Value`.
pub fn generate_files_from_rendered(
    rendered: RenderedOutput,
    options: &GenerateOptions,
    write: &WriteOptions,
) -> Result<GeneratedFiles, String> {
    let started = std::time::Instant::now();
    let files = collect_files_from_rendered(rendered, options);
    let after_collect = started.elapsed();

    let mut result = GeneratedFiles {
        names: Vec::with_capacity(files.len()),
        hashes: Vec::with_capacity(files.len()),
        changed_names: Vec::new(),
        changed_contents: Vec::new(),
        written_names: Vec::new(),
        written: 0,
    };

    if write.write {
        let mut dirs: Vec<String> = Vec::new();
        if !files.is_empty() {
            std::fs::create_dir_all(&options.output)
                .map_err(|error| format!("{}: {error}", options.output))?;
            let output_base = options.output.trim_end_matches(['/', '\\']);
            for (relative, _) in &files {
                if let Some((parent, _)) = relative.rsplit_once('/')
                    && !parent.is_empty()
                {
                    dirs.push(format!("{output_base}/{parent}"));
                }
            }
            dirs.sort_unstable();
            dirs.dedup();
        }

        let entries: Vec<(String, String, Option<String>)> = crate::render_pool::install(|| {
            if !dirs.is_empty() {
                dirs.par_iter().try_for_each(|directory| {
                    match std::fs::create_dir(directory) {
                        Ok(()) => Ok(()),
                        Err(error) if error.kind() == ErrorKind::AlreadyExists => Ok(()),
                        Err(error) if error.kind() == ErrorKind::NotFound => {
                            std::fs::create_dir_all(directory)
                                .map_err(|err| format!("{directory}: {err}"))
                        }
                        Err(error) => Err(format!("{directory}: {error}")),
                    }
                })?;
            }
            files
                .into_par_iter()
                .map(|(relative, content)| -> Result<(String, String, Option<String>), String> {
                    let content = match trim_trailing_whitespace(&content) {
                        Cow::Borrowed(_) => content,
                        Cow::Owned(trimmed) => trimmed,
                    };
                    let hash = content_hash(&write.salt, &content);
                    let name = format!("{}/{relative}", options.output);
                    let changed = write.previous.as_ref().is_none_or(|previous| {
                        let key = absolute_key(&write.output_absolute, &relative);
                        previous.get(&key) != Some(&hash)
                    }) || !Path::new(&name).exists();
                    if !changed {
                        return Ok((name, hash, None));
                    }
                    if !write.skip_existing_check {
                        match std::fs::read(&name) {
                            Ok(existing) if existing == content.as_bytes() => {
                                return Ok((name, hash, None));
                            }
                            Ok(_) => {}
                            Err(error) if error.kind() == ErrorKind::NotFound => {}
                            Err(error) => return Err(format!("{name}: {error}")),
                        }
                    }
                    std::fs::write(&name, &content).map_err(|error| format!("{name}: {error}"))?;
                    Ok((name.clone(), hash, Some(name)))
                })
                .collect::<Result<Vec<_>, String>>()
        })??;

        for (name, hash, written_name) in entries {
            result.names.push(name);
            result.hashes.push(hash);
            if let Some(written_name) = written_name {
                result.written_names.push(written_name);
            }
        }
        result.written = result.written_names.len() as u32;
        if std::env::var_os("OPENAPI_NATIVE_PROFILE").is_some() {
            eprintln!(
                "native files collect={:.3}ms prepare+write={:.3}ms ({} written)",
                after_collect.as_secs_f64() * 1000.0,
                (started.elapsed() - after_collect).as_secs_f64() * 1000.0,
                result.written,
            );
        }
        return Ok(result);
    }

    let prepared: Vec<(String, String, String, bool)> = crate::render_pool::install(|| {
        files
            .into_par_iter()
            .map(|(relative, content)| {
                // Rendered code rarely has trailing whitespace; keep it without a copy then.
                let content = match trim_trailing_whitespace(&content) {
                    Cow::Borrowed(_) => content,
                    Cow::Owned(trimmed) => trimmed,
                };
                let hash = content_hash(&write.salt, &content);
                let name = format!("{}/{relative}", options.output);
                let changed = write.previous.as_ref().is_none_or(|previous| {
                    let key = absolute_key(&write.output_absolute, &relative);
                    previous.get(&key) != Some(&hash)
                }) || !Path::new(&name).exists();
                (name, content, hash, changed)
            })
            .collect()
    })?;

    let after_prepare = started.elapsed();
    for (name, content, hash, changed) in prepared {
        result.names.push(name.clone());
        result.hashes.push(hash);
        if changed {
            result.changed_names.push(name);
            result.changed_contents.push(content);
        }
    }
    if std::env::var_os("OPENAPI_NATIVE_PROFILE").is_some() {
        eprintln!(
            "native files collect={:.3}ms trim+hash+compare={:.3}ms write={:.3}ms ({} written)",
            after_collect.as_secs_f64() * 1000.0,
            (after_prepare - after_collect).as_secs_f64() * 1000.0,
            (started.elapsed() - after_prepare).as_secs_f64() * 1000.0,
            result.written,
        );
    }
    Ok(result)
}

/// `[relative name, content]` in the order `generateFilesFromNativeOpenAPI` emits files.
fn collect_files_from_rendered(
    rendered: RenderedOutput,
    options: &GenerateOptions,
) -> Vec<(String, String)> {
    let RenderedOutput {
        mut models,
        mut endpoints,
        mut queries,
        mut acl,
        mut shared,
        tags,
        base_url,
    } = rendered;

    let suffix = |kind: &str| {
        options
            .configs
            .get(kind)
            .map(|config| config.output_file_name_suffix.clone())
            .unwrap_or_default()
    };
    let mut kinds: Vec<(String, &mut Map)> = vec![(suffix("models"), &mut models)];
    if !options.models_only {
        kinds.push((suffix("endpoints"), &mut endpoints));
        kinds.push((suffix("queries"), &mut queries));
        if options.acl {
            kinds.push((suffix("acl"), &mut acl));
        }
    }

    let mut files = Vec::new();
    for tag in &tags {
        for (suffix, rendered) in kinds.iter_mut() {
            // JavaScript skips missing and empty contents alike.
            if let Some(Value::String(content)) = rendered.get_mut(tag.as_str())
                && !content.is_empty()
            {
                files.push((tag_file_name(tag, suffix), String::from(std::mem::take(content))));
            }
        }
    }
    if !options.models_only {
        let mut shared_file = |key: &str, name: &str, files: &mut Vec<(String, String)>| {
            if let Some(Value::String(content)) = shared.get_mut(key)
                && !content.is_empty()
            {
                files.push((name.to_string(), String::from(std::mem::take(content))));
            }
        };
        if options.acl {
            shared_file("appAcl", "acl/app.ability.ts", &mut files);
        }
        if options.mutation_effects {
            shared_file("queryModules", "queryModules.ts", &mut files);
        }
        if options.rest_client_import_path.is_empty() {
            let (client, path) = if options.rest_client == "native" {
                ("NativeRestClient", "/native")
            } else {
                ("RestClient", "/axios")
            };
            files.push((
                "app-rest-client.ts".into(),
                format!(
                    "import {{ {client} }} from \"@povio/openapi-codegen-cli{path}\";\n\nexport const AppRestClient = new {client}({{\n  config: {{\n    baseURL: \"{base_url}\"\n  }},\n}});\n"
                ),
            ));
        }
        shared_file("domainErrors", "domain-errors.ts", &mut files);
    }
    files
}

/// `getTagFileName`: `tag/tag.suffix.ts`, or `suffix.ts` without a tag.
pub fn tag_file_name(tag: &str, suffix: &str) -> String {
    if tag.is_empty() {
        return format!("{suffix}.ts");
    }
    let tag = decapitalize(tag);
    format!("{tag}/{tag}.{suffix}.ts")
}

/// `text.replace(/[ \t]+$/gm, "")`: drop spaces and tabs before every JavaScript line terminator
/// and at the end.
pub(crate) fn trim_trailing_whitespace(text: &str) -> Cow<'_, str> {
    let bytes = text.as_bytes();
    if memchr::memchr2(b'\r', 0xE2, bytes).is_none() {
        let mut output = String::new();
        let mut copied = 0;
        let mut pos = 0;
        while let Some(offset) = memchr::memchr(b'\n', &bytes[pos..]) {
            let nl = pos + offset;
            let mut start = nl;
            while start > pos && matches!(bytes[start - 1], b' ' | b'\t') {
                start -= 1;
            }
            if start < nl {
                if output.is_empty() {
                    output.reserve(text.len());
                }
                output.push_str(&text[copied..start]);
                copied = nl;
            }
            pos = nl + 1;
        }
        let mut end = bytes.len();
        while end > pos && matches!(bytes[end - 1], b' ' | b'\t') {
            end -= 1;
        }
        if copied == 0 && end == bytes.len() {
            return Cow::Borrowed(text);
        }
        output.push_str(&text[copied..end]);
        return Cow::Owned(output);
    }

    let mut output = String::new();
    // Start of the current run of spaces and tabs, and how much of `text` is already copied.
    let mut run: Option<usize> = None;
    let mut copied = 0;
    let mut index = 0;
    while index < bytes.len() {
        match bytes[index] {
            b' ' | b'\t' => {
                run.get_or_insert(index);
                index += 1;
            }
            b'\n' | b'\r' => {
                if let Some(start) = run.take() {
                    if output.is_empty() {
                        output.reserve(text.len());
                    }
                    output.push_str(&text[copied..start]);
                    copied = index;
                }
                index += 1;
            }
            0xE2 if index + 2 < bytes.len()
                && bytes[index + 1] == 0x80
                && matches!(bytes[index + 2], 0xA8 | 0xA9) =>
            {
                if let Some(start) = run.take() {
                    if output.is_empty() {
                        output.reserve(text.len());
                    }
                    output.push_str(&text[copied..start]);
                    copied = index;
                }
                index += 3;
            }
            _ => {
                run = None;
                index += 1;
            }
        }
    }
    let end = run.unwrap_or(text.len());
    if copied == 0 && end == text.len() {
        return Cow::Borrowed(text);
    }
    output.push_str(&text[copied..end]);
    Cow::Owned(output)
}

fn content_hash(salt: &str, content: &str) -> String {
    let mut hasher = FxHasher::default();
    hasher.write(salt.as_bytes());
    hasher.write_u8(0);
    hasher.write(content.as_bytes());
    format!("{:016x}", hasher.finish())
}

fn absolute_key(output_absolute: &str, relative: &str) -> String {
    if MAIN_SEPARATOR == '/' {
        let base = output_absolute.trim_end_matches('/');
        let rel = relative.trim_start_matches('/');
        format!("{base}/{rel}")
    } else {
        let relative: PathBuf = relative.split('/').collect();
        let key = Path::new(output_absolute).join(relative);
        key.to_string_lossy().replace('/', MAIN_SEPARATOR_STR)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn trims_whitespace_like_the_javascript_regex() {
        for (input, expected) in [
            ("a  \nb\t\n", "a\nb\n"),
            ("a \r\nb", "a\r\nb"),
            ("end  ", "end"),
            ("  lead", "  lead"),
            ("a \t b", "a \t b"),
            ("x \u{2028}y \u{2029}", "x\u{2028}y\u{2029}"),
            ("\n  \n", "\n\n"),
            ("é \nü", "é\nü"),
        ] {
            assert_eq!(trim_trailing_whitespace(input), expected, "{input:?}");
        }
    }

    #[test]
    fn names_tag_files_like_get_tag_file_name() {
        assert_eq!(
            tag_file_name("Airlines", "models"),
            "airlines/airlines.models.ts"
        );
        assert_eq!(tag_file_name("", "api"), "api.ts");
    }
}
