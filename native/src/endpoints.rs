use std::{borrow::Cow, cell::RefCell};

use rayon::prelude::*;

use crate::json::{CompactString, Map, Value};
use rustc_hash::{FxHashMap as HashMap, FxHashSet as HashSet};

use crate::{
    config::GenerateOptions,
    ir::{
        AclCondition, DomainError, DomainErrorCode, Endpoint, EndpointAcl, EndpointError,
        EndpointParam, ParamKind,
    },
    resolver::{IndexedOperation, Resolver, format_tag},
    zod::{RuntimeTags, ZodCompiler, schema_name},
};

pub struct EndpointExtractor<'a> {
    context: Context<'a>,
    state: State,
}

/// What extracting an operation reads: shared, read-only, and safe to use from several threads.
struct Context<'a> {
    options: &'a GenerateOptions,
    resolver: &'a Resolver<'a>,
    compiler: ZodCompiler<'a>,
    canonical_enum_refs: HashMap<String, String>,
}

/// What registering references and generated schemas changes, in operation order.
struct State {
    generated_schemas: RefCell<Map>,
    generated_tags: RefCell<HashMap<String, HashSet<String>>>,
    generated_objects: RefCell<Map>,
    generated_dependencies: RefCell<Map>,
    runtime_tags: RuntimeTags,
    first_tags: RefCell<HashMap<String, String>>,
    registering: RefCell<HashSet<String>>,
    pending_compiles: RefCell<Option<Vec<(String, String, String)>>>,
}

/// The state changes extracting an operation makes. [`Apply`] makes them as they happen; a
/// [`Recorder`] keeps them so operations can be extracted in parallel and replayed in order.
trait Effects {
    fn register_reference(&self, reference: &str, tag: &str) -> Result<(), String>;
    fn register_reference_usage(&self, reference: &str, tag: &str);
    fn set_generated_schema(&self, name: String, code: String, tag: &str);
    fn set_generated_object(&self, name: &str, schema: &Value);
    fn set_generated_dependencies(&self, name: &str, dependencies: Vec<String>);
}

enum Effect {
    Reference(String, String),
    Usage(String, String),
    Schema(String, String, String),
    Object(String, Value),
    Dependencies(String, Vec<String>),
}

#[derive(Default)]
struct Recorder(RefCell<Vec<Effect>>);

impl Effects for Recorder {
    fn register_reference(&self, reference: &str, tag: &str) -> Result<(), String> {
        let effect = Effect::Reference(reference.to_string(), tag.to_string());
        self.0.borrow_mut().push(effect);
        Ok(())
    }

    fn register_reference_usage(&self, reference: &str, tag: &str) {
        let effect = Effect::Usage(reference.to_string(), tag.to_string());
        self.0.borrow_mut().push(effect);
    }

    fn set_generated_schema(&self, name: String, code: String, tag: &str) {
        self.0
            .borrow_mut()
            .push(Effect::Schema(name, code, tag.to_string()));
    }

    fn set_generated_object(&self, name: &str, schema: &Value) {
        let effect = Effect::Object(name.to_string(), schema.clone());
        self.0.borrow_mut().push(effect);
    }

    fn set_generated_dependencies(&self, name: &str, dependencies: Vec<String>) {
        self.0
            .borrow_mut()
            .push(Effect::Dependencies(name.to_string(), dependencies));
    }
}

/// Makes state changes immediately, in the order extraction asks for them.
struct Apply<'x, 'a> {
    context: &'x Context<'a>,
    state: &'x State,
}

impl Effects for Apply<'_, '_> {
    fn register_reference(&self, reference: &str, tag: &str) -> Result<(), String> {
        Apply::register_reference(self, reference, tag)
    }

    fn register_reference_usage(&self, reference: &str, tag: &str) {
        Apply::register_reference_usage(self, reference, tag)
    }

    fn set_generated_schema(&self, name: String, code: String, tag: &str) {
        Apply::set_generated_schema(self, name, code, tag)
    }

    fn set_generated_object(&self, name: &str, schema: &Value) {
        Apply::set_generated_object(self, name, schema)
    }

    fn set_generated_dependencies(&self, name: &str, dependencies: Vec<String>) {
        Apply::set_generated_dependencies(self, name, dependencies)
    }
}

pub struct GeneratedEndpointData {
    pub schemas: Map,
    pub tags: HashMap<String, HashSet<String>>,
    pub objects: Map,
    pub dependencies: Map,
    pub first_tags: HashMap<String, String>,
}

impl<'a> EndpointExtractor<'a> {
    pub fn new(
        document: &'a Value,
        options: &'a GenerateOptions,
        resolver: &'a Resolver<'a>,
    ) -> Self {
        Self::new_with_runtime_tags(document, options, resolver, RuntimeTags::default())
    }

    pub fn new_with_runtime_tags(
        document: &'a Value,
        options: &'a GenerateOptions,
        resolver: &'a Resolver<'a>,
        runtime_tags: RuntimeTags,
    ) -> Self {
        Self {
            context: Context {
                options,
                resolver,
                compiler: ZodCompiler::new_with_runtime_tags(
                    document,
                    options,
                    resolver,
                    runtime_tags.clone(),
                ),
                canonical_enum_refs: canonical_enum_refs(document),
            },
            state: State {
                generated_schemas: RefCell::new(Map::new()),
                generated_tags: RefCell::new(HashMap::default()),
                generated_objects: RefCell::new(Map::new()),
                generated_dependencies: RefCell::new(Map::new()),
                runtime_tags,
                first_tags: RefCell::new(HashMap::default()),
                registering: RefCell::new(HashSet::default()),
                pending_compiles: RefCell::new(None),
            },
        }
    }

    pub fn extract(&self) -> Result<Vec<Endpoint<'a>>, String> {
        self.extract_with(true)
    }

    /// Extracts every operation, running in parallel via [`Recorder`] and replaying effects in
    /// operation order. When `ownership_shapes_code()` is true, runs speculatively in parallel and
    /// falls back to sequential re-extraction from the first operation whose reference registration
    /// could change a schema's owning tag relative to `resolver.schema_tags`.
    fn extract_with(&self, parallel: bool) -> Result<Vec<Endpoint<'a>>, String> {
        let mut name_counts = HashMap::default();
        for operation in &self.context.resolver.operations {
            *name_counts.entry(operation.name.as_str()).or_insert(0usize) += 1;
        }
        let unique = |operation: &IndexedOperation<'_>| name_counts[operation.name.as_str()] == 1;
        let apply = Apply {
            context: &self.context,
            state: &self.state,
        };
        let operations = &self.context.resolver.operations;
        if !parallel || operations.len() < 2 {
            return operations
                .iter()
                .map(|operation| {
                    self.context
                        .extract_operation(operation, unique(operation), &apply)
                })
                .collect();
        }
        let context = &self.context;
        let extracted: Vec<Result<(Endpoint<'a>, Vec<Effect>), String>> =
            crate::render_pool::install(|| {
                operations
                    .par_iter()
                    .map(|operation| {
                        let recorder = Recorder::default();
                        let endpoint =
                            context.extract_operation(operation, unique(operation), &recorder)?;
                        Ok((endpoint, recorder.0.into_inner()))
                    })
                    .collect()
            })?;
        let check_drift = self.context.ownership_shapes_code();
        let first_drift = if check_drift {
            extracted.iter().position(|result| {
                result.as_ref().is_ok_and(|(_, effects)| {
                    effects.iter().any(|effect| match effect {
                        Effect::Reference(reference, tag) => {
                            self.context.reference_could_change_owner(reference, tag, true)
                        }
                        Effect::Usage(reference, tag) => {
                            self.context
                                .reference_could_change_owner(reference, tag, false)
                        }
                        _ => false,
                    })
                })
            })
        } else {
            None
        };
        let defer_compiles = first_drift.is_none()
            && (check_drift
                || self.context.options.models_in_common
                || !self.context.options.ts_namespaces);
        if defer_compiles {
            *self.state.pending_compiles.borrow_mut() = Some(Vec::new());
        }
        let mut endpoints = Vec::with_capacity(extracted.len());
        for (index, result) in extracted.into_iter().enumerate() {
            let (endpoint, effects) = result?;
            if first_drift.is_some_and(|drift_index| index >= drift_index) {
                endpoints.push(self.context.extract_operation(
                    &operations[index],
                    unique(&operations[index]),
                    &apply,
                )?);
            } else {
                for effect in effects {
                    apply.replay(effect)?;
                }
                endpoints.push(endpoint);
            }
        }
        if let Some(pending) = self.state.pending_compiles.borrow_mut().take()
            && !pending.is_empty()
        {
            let context = &self.context;
            let compiled = crate::render_pool::install(|| {
                pending
                    .par_iter()
                    .map(|(name, reference, tag)| {
                        let (_, code) = context.compiler.compile_reference_for_tag(reference, tag)?;
                        Ok((name.as_str(), code))
                    })
                    .collect::<Result<Vec<(&str, String)>, String>>()
            })??;
            let mut schemas = self.state.generated_schemas.borrow_mut();
            for (name, code) in compiled {
                schemas.insert(CompactString::from(name), Value::from(code));
            }
        }
        Ok(endpoints)
    }

    pub fn into_generated_data(self) -> (GeneratedEndpointData, ZodCompiler<'a>) {
        (
            GeneratedEndpointData {
                schemas: self.state.generated_schemas.into_inner(),
                tags: self.state.generated_tags.into_inner(),
                objects: self.state.generated_objects.into_inner(),
                dependencies: self.state.generated_dependencies.into_inner(),
                first_tags: self.state.first_tags.into_inner(),
            },
            self.context.compiler,
        )
    }
}

impl<'a> Context<'a> {
    /// Whether compiled code depends on which tag owns a referenced schema, and so on the tags
    /// earlier operations registered. Only namespaced, split output importing models from their
    /// owner names other tags' schemas by namespace; `modelsInModules` copies them into each
    /// module and strips those namespaces, so extraction order cannot change the output.
    fn ownership_shapes_code(&self) -> bool {
        let options = self.options;
        options.ts_namespaces
            && options.split_by_tags
            && !options.models_in_common
            && !options.models_in_modules
    }

    fn ref_would_change_owner(&self, reference: &str, tag: &str) -> bool {
        if self.compiler.is_extracted_enum_override(reference) {
            return false;
        }
        match self.resolver.schema_tags.get(reference) {
            None => tag != self.options.default_tag,
            Some(tags) => tags.len() <= 1 && !tags.contains(tag),
        }
    }

    fn reference_could_change_owner(
        &self,
        raw_reference: &str,
        tag: &str,
        recurse: bool,
    ) -> bool {
        let normalized;
        let reference = if raw_reference.starts_with("#/") {
            raw_reference
        } else {
            normalized = format!(
                "#/{}",
                raw_reference.trim_start_matches('#').trim_start_matches('/')
            );
            normalized.as_str()
        };
        if self.ref_would_change_owner(reference, tag) {
            return true;
        }
        if !recurse {
            return false;
        }
        if let Some(children) = self.resolver.deep_dependencies.get(reference) {
            return children
                .iter()
                .any(|child| self.ref_would_change_owner(child, tag));
        }
        if self.resolver.has_component_schema(reference) {
            return false;
        }
        if let Some(actual) = self.resolver.resolve_ref(reference) {
            let mut refs = Vec::new();
            let mut seen = HashSet::default();
            collect_compiled_reference_order(actual, &mut refs, &mut seen);
            for child in refs {
                if self.reference_could_change_owner(&child, tag, true) {
                    return true;
                }
            }
        }
        false
    }

    fn generated_dependency_names_from_references(&self, references: &[String]) -> Vec<String> {
        let mut names = Vec::new();
        let mut expanded = HashSet::default();
        for reference in references {
            self.add_generated_dependency(reference, &mut expanded, &mut names);
        }
        names
    }

    fn register_inline_references<E: Effects>(
        &self,
        schema: &Value,
        tag: &str,
        effects: &E,
    ) -> Result<Vec<String>, String> {
        // Referenced schemas are registered separately and never get a generated
        // endpoint dependency entry. Avoid expanding their entire graph here.
        if schema.get("$ref").is_some() {
            return Ok(Vec::new());
        }
        let mut references = Vec::new();
        collect_compiled_reference_order(schema, &mut references, &mut HashSet::default());
        for reference in &references {
            effects.register_reference(reference, tag)?;
        }
        Ok(references)
    }

    fn add_generated_dependency(
        &self,
        reference: &str,
        expanded: &mut HashSet<String>,
        names: &mut Vec<String>,
    ) {
        let name = schema_name(
            reference.rsplit('/').next().unwrap_or_default(),
            &self.options.schema_suffix,
        );
        if !names.contains(&name) {
            names.push(name);
        }
        if !expanded.insert(reference.to_string()) {
            return;
        }
        if let Some(canonical) = self
            .canonical_enum_refs
            .get(reference)
            .filter(|_| self.options.extract_enums)
        {
            let canonical_name = schema_name(
                canonical.rsplit('/').next().unwrap_or_default(),
                &self.options.schema_suffix,
            );
            if !names.contains(&canonical_name) {
                names.push(canonical_name);
            }
        }
        if let Some(children) = self.resolver.ordered_dependencies.get(reference) {
            for child in children {
                self.add_generated_dependency(child, expanded, names);
            }
        }
    }

    fn extract_operation<E: Effects>(
        &self,
        indexed: &IndexedOperation<'a>,
        unique_name: bool,
        effects: &E,
    ) -> Result<Endpoint<'a>, String> {
        let operation = indexed.operation;
        let path = replace_path(indexed.path);
        let tags_array = operation.get("tags").and_then(Value::as_array);
        let has_tags_field = tags_array.is_some();
        let tags: Vec<CompactString> = tags_array
            .map(|items| {
                items
                    .iter()
                    .filter_map(Value::as_str)
                    .map(|tag| CompactString::from(format_tag(tag)))
                    .collect()
            })
            .unwrap_or_default();
        let mut request_format = CompactString::from("application/json");
        let mut parameters = Vec::new();

        if let Some(request_body) = operation.get("requestBody")
            && let Some((parameter, format)) =
                self.body_parameter(request_body, indexed, unique_name, effects)?
        {
            parameters.push(parameter);
            request_format = CompactString::from(format);
        }
        for parameter in self.merged_parameters(indexed) {
            if let Some(parameter) = self.parameter(parameter, indexed, unique_name, effects)? {
                parameters.push(parameter);
            }
        }
        add_missing_path_parameters(&path, &mut parameters);

        let mut response_format: Option<CompactString> = None;
        let mut response_zod = String::new();
        let mut response_object: Option<&'a Value> = None;
        let mut response_description: Option<&'a Value> = None;
        let mut errors = Vec::new();
        let mut response_status_codes = Vec::new();

        if let Some(responses) = operation.get("responses").and_then(Value::as_object) {
            for (status_code, raw_response) in responses {
                let response = self.resolve(raw_response).unwrap_or(raw_response);
                let Some(response_obj) = response.as_object() else {
                    continue;
                };
                response_status_codes.push(status_code.clone());
                let content = response_obj.get("content").and_then(Value::as_object);
                let matching = content.and_then(|content| {
                    content
                        .iter()
                        .find(|(_, media)| media.pointer("/schema").is_some())
                        .or_else(|| {
                            content
                                .iter()
                                .find(|(name, _)| name.starts_with("application/"))
                        })
                });
                if let Some((media_type, _)) = matching {
                    let status = status_code.parse::<u16>().ok();
                    if status.is_some_and(is_success)
                        || (status_code == "default" && response_format.is_none())
                    {
                        response_format = Some(media_type.clone());
                    }
                }
                let schema = matching.and_then(|(_, media)| media.get("schema"));
                if let Some(schema) = schema {
                    self.register_reference_schema(schema, &indexed.tag, effects)?;
                    let schema_object = self.resolve(schema).unwrap_or(schema);
                    let references =
                        self.register_inline_references(schema, &indexed.tag, effects)?;
                    let (code, chain) =
                        self.compiler
                            .compile_endpoint_schema(schema, true, &indexed.tag)?;
                    let fallback =
                        response_schema_name(status_code, &indexed.name, unique_name, &indexed.tag);
                    let named = naming_schema(&self.compiler, schema);
                    if let Some(reference) = named
                        .as_ref()
                        .and_then(|named| named.get("$ref"))
                        .and_then(Value::as_str)
                    {
                        effects.register_reference_usage(reference, &indexed.tag);
                    }
                    let naming = named.as_ref().unwrap_or(schema);
                    let resolved = self.resolve_schema_name(
                        naming,
                        schema_object,
                        code.clone(),
                        Some(&fallback),
                        &indexed.tag,
                    )?;
                    if naming.get("$ref").is_none()
                        && complexity(schema_object) >= COMPLEXITY_THRESHOLD
                    {
                        effects.set_generated_schema(resolved.clone(), code, &indexed.tag);
                        effects.set_generated_object(&resolved, schema_object);
                        effects.set_generated_dependencies(
                            &resolved,
                            self.generated_dependency_names_from_references(&references),
                        );
                    }
                    let candidate_zod = format!("{resolved}{chain}");
                    let status = status_code.parse::<u16>().ok();
                    if (status.is_some_and(is_success) || status_code == "default")
                        && response_zod.is_empty()
                    {
                        response_zod = candidate_zod;
                        response_object = Some(response);
                        response_description = response_obj.get("description");
                    } else if status_code != "default"
                        && status.is_some_and(|status| !is_success(status))
                    {
                        let mut domain_errors = Vec::new();
                        let mut seen = HashSet::default();
                        self.collect_domain_errors(schema, &mut seen, &mut domain_errors);
                        let domain_error = if domain_errors.len() == 1 {
                            Some(domain_errors[0].clone())
                        } else {
                            None
                        };
                        errors.push(EndpointError {
                            zod_schema: candidate_zod,
                            status: status.unwrap(),
                            description: response_obj.get("description"),
                            domain_error,
                            domain_errors,
                        });
                    }
                } else if status_code != "default"
                    && let Ok(status) = status_code.parse::<u16>()
                    && !is_success(status)
                {
                    errors.push(EndpointError {
                        zod_schema: "z.void()".into(),
                        status,
                        description: response_obj.get("description"),
                        domain_error: None,
                        domain_errors: Vec::new(),
                    });
                }
            }
        }
        if response_zod.is_empty() {
            response_zod = "z.void()".into();
        }
        let mut endpoint = Endpoint {
            method: CompactString::from(indexed.method),
            path,
            operation_name: CompactString::from(indexed.name.as_str()),
            description: operation.get("description"),
            summary: operation.get("summary"),
            tags,
            has_tags_field,
            request_format,
            parameters,
            response_format,
            response: response_zod,
            errors,
            response_status_codes,
            media_upload: operation
                .get("x-media-upload")
                .and_then(Value::as_bool)
                .unwrap_or(false),
            media_download: operation
                .get("x-media-download")
                .and_then(Value::as_bool)
                .unwrap_or(false),
            response_object,
            response_description,
            acl: Vec::new(),
            has_acl: false,
            cursor_paginated: false,
        };
        if let Some(acl) = self.endpoint_acl(operation, &endpoint) {
            endpoint.acl = acl;
            endpoint.has_acl = true;
        }
        Ok(endpoint)
    }

    fn endpoint_acl(&self, operation: &'a Map, endpoint: &Endpoint<'a>) -> Option<Vec<EndpointAcl<'a>>> {
        let acl = operation.get("x-acl")?.as_array()?;
        if acl.is_empty() {
            return None;
        }
        Some(
            acl.iter()
                .map(|item| {
                    let raw = item.as_object();
                    let conditions = raw
                        .and_then(|obj| obj.get("conditions"))
                        .and_then(Value::as_object);
                    let mut conditions_types = Vec::new();
                    if let Some(conditions) = conditions {
                        for name in conditions.keys() {
                            if let Some(info) = self.acl_condition(name, acl, endpoint) {
                                conditions_types.push(info);
                            }
                        }
                    }
                    EndpointAcl {
                        raw,
                        action: raw
                            .and_then(|obj| obj.get("action"))
                            .and_then(Value::as_str)
                            .map(CompactString::from),
                        subject: raw
                            .and_then(|obj| obj.get("subject"))
                            .and_then(Value::as_str)
                            .map(CompactString::from),
                        has_conditions: conditions.is_some_and(|c| !c.is_empty()),
                        conditions_types,
                    }
                })
                .collect(),
        )
    }

    fn find_property_schema<'b>(&self, schema: &'b Value, key: &str) -> Option<(&'b Value, bool)>
    where
        'a: 'b,
    {
        let resolved = self.resolve(schema).unwrap_or(schema);
        let object = resolved.as_object()?;
        if let Some(property) = object.get("properties").and_then(|props| props.get(key)) {
            let is_required = object
                .get("required")
                .and_then(Value::as_array)
                .is_some_and(|items| items.iter().any(|item| item.as_str() == Some(key)));
            return Some((property, is_required));
        }
        if let Some(all_of) = object.get("allOf").and_then(Value::as_array) {
            for part in all_of {
                if let Some(found) = self.find_property_schema(part, key) {
                    return Some(found);
                }
            }
        }
        None
    }

    fn acl_condition(
        &self,
        name: &str,
        acl: &[Value],
        endpoint: &Endpoint<'a>,
    ) -> Option<AclCondition> {
        let condition_path = acl
            .first()?
            .pointer(&format!("/conditions/{name}"))?
            .as_str()?;
        let is_explicit_body = condition_path.starts_with("$body.");
        let stripped = condition_path
            .strip_prefix('$')
            .and_then(|path| path.split_once('.').map(|(_, rest)| rest))
            .unwrap_or(condition_path);
        let segments: Vec<&str> = stripped.split('.').collect();
        let parameters = &endpoint.parameters;
        let mut schema: Option<&Value> = None;
        let mut synthesized_schema_type: Option<&str> = None;
        let mut required = None;
        let mut info = None;
        let mut param_name: Option<String> = None;
        let mut nested_path: Vec<String> = Vec::new();
        let mut index = 0;
        let matched_param = if is_explicit_body {
            None
        } else {
            parameters
                .iter()
                .find(|parameter| Some(parameter.name.as_str()) == segments.first().copied())
        };
        if let Some(parameter) = matched_param {
            if let Some(parameter_object) = parameter.parameter_object {
                required = parameter_object.get("required").and_then(Value::as_bool);
                schema = parameter_object.get("schema");
            } else if parameter.synthesized_path_param {
                required = Some(true);
                synthesized_schema_type = Some("string");
            }
            let kind = parameter.kind.as_str();
            let decapitalized = kind
                .chars()
                .next()
                .map(|first| {
                    first
                        .to_lowercase()
                        .chain(kind.chars().skip(1))
                        .collect::<String>()
                })
                .unwrap_or_default();
            let raw_param_name = parameter.name.as_str();
            info = Some(format!("{raw_param_name} {decapitalized} parameter"));
            param_name = Some(crate::render::variable_name(raw_param_name));
            nested_path = segments
                .iter()
                .skip(index + 1)
                .map(|seg| (*seg).to_string())
                .collect();
            index += 1;
        } else if let Some(body_param) =
            parameters.iter().find(|parameter| parameter.body_object.is_some())
        {
            let body_object = body_param.body_object?;
            let content = body_object.get("content")?.as_object()?;
            let (_, media) = content.iter().find(|(name, _)| is_parameter_media(name))?;
            schema = media.get("schema");
            required = body_object.get("required").and_then(Value::as_bool);
            info = Some(format!(
                "{} data",
                if endpoint.method == "get" {
                    "query"
                } else {
                    "mutation"
                }
            ));
            if segments
                .first()
                .is_some_and(|segment| segment.starts_with('$'))
            {
                index += 1;
            }
            param_name = Some(crate::render::variable_name(body_param.name.as_str()));
            nested_path = segments
                .iter()
                .skip(index)
                .map(|seg| (*seg).to_string())
                .collect();
        }
        if schema.is_none() && let Some(synth_type) = synthesized_schema_type {
            if index < segments.len() {
                return None;
            }
            let mut result = AclCondition {
                name: CompactString::from(name),
                zod_schema_name: None,
                schema_type: Some(synth_type.to_string()),
                required,
                info,
                param_name: None,
                nested_path: Vec::new(),
            };
            if let Some(p_name) = param_name
                && (!nested_path.is_empty() || p_name != crate::render::variable_name(name))
            {
                result.param_name = Some(p_name);
                result.nested_path = nested_path;
            }
            return Some(result);
        }
        while let Some(current) = schema {
            if index >= segments.len() {
                break;
            }
            let (property, is_req) = self.find_property_schema(current, segments[index])?;
            required = Some(required.unwrap_or(false) && is_req);
            schema = Some(property);
            index += 1;
        }
        let schema = schema?;
        let leaf_schema = unwrap_condition_schema(schema);
        if is_nullable_condition_schema(schema) || is_nullable_condition_schema(leaf_schema) {
            required = Some(false);
        }
        let mut zod_schema_name = None;
        let mut schema_type = None;
        if let Some(reference) = leaf_schema.get("$ref").and_then(Value::as_str) {
            zod_schema_name = Some(schema_name(
                reference.rsplit('/').next().unwrap_or_default(),
                &self.options.schema_suffix,
            ));
        } else if let Some(raw_type) = leaf_schema.get("type") {
            let resolved_type = raw_type
                .as_str()
                .filter(|ty| !ty.is_empty())
                .or_else(|| {
                    raw_type.as_array().and_then(|items| {
                        items
                            .iter()
                            .filter_map(Value::as_str)
                            .find(|ty| *ty != "null")
                    })
                })
                .unwrap_or("unknown");
            schema_type = Some(resolved_type.to_string());
        } else {
            schema_type = Some("unknown".to_string());
        }
        let mut final_param_name = None;
        let mut final_nested_path = Vec::new();
        if let Some(p_name) = param_name
            && (!nested_path.is_empty() || p_name != crate::render::variable_name(name))
        {
            final_param_name = Some(p_name);
            final_nested_path = nested_path;
        }
        Some(AclCondition {
            name: CompactString::from(name),
            zod_schema_name,
            schema_type,
            required,
            info,
            param_name: final_param_name,
            nested_path: final_nested_path,
        })
    }

    fn body_parameter<E: Effects>(
        &self,
        raw_body: &'a Value,
        indexed: &IndexedOperation<'_>,
        unique_name: bool,
        effects: &E,
    ) -> Result<Option<(EndpointParam<'a>, String)>, String> {
        let body = self.resolve(raw_body).unwrap_or(raw_body);
        let Some(body_obj) = body.as_object() else {
            return Ok(None);
        };
        let Some(content) = body_obj.get("content").and_then(Value::as_object) else {
            return Ok(None);
        };
        let Some((media_type, media)) = content.iter().find(|(name, _)| is_parameter_media(name))
        else {
            return Ok(None);
        };
        let Some(schema) = media.get("schema") else {
            return Ok(None);
        };
        self.register_reference_schema(schema, &indexed.tag, effects)?;
        // OpenAPI: `requestBody.required` defaults to `false`.
        let required = body_obj
            .get("required")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let references = self.register_inline_references(schema, &indexed.tag, effects)?;
        let (code, chain) =
            self.compiler
                .compile_endpoint_schema(schema, required, &indexed.tag)?;
        let operation_name = if unique_name {
            indexed.name.clone()
        } else {
            format!("{}_{}", indexed.tag, indexed.name)
        };
        let fallback = snake_to_camel(&format!("{operation_name}_Body"));
        let actual = self.resolve(schema).unwrap_or(schema);
        let named = naming_schema(&self.compiler, schema);
        if let Some(reference) = named
            .as_ref()
            .and_then(|named| named.get("$ref"))
            .and_then(Value::as_str)
        {
            effects.register_reference_usage(reference, &indexed.tag);
        }
        let naming = named.as_ref().unwrap_or(schema);
        let resolved =
            self.resolve_schema_name(naming, actual, code.clone(), Some(&fallback), &indexed.tag)?;
        if naming.get("$ref").is_none() && complexity(actual) >= COMPLEXITY_THRESHOLD {
            effects.set_generated_schema(resolved.clone(), code, &indexed.tag);
            effects.set_generated_object(&resolved, actual);
            effects.set_generated_dependencies(
                &resolved,
                self.generated_dependency_names_from_references(&references),
            );
        }
        let zod = if is_named(&resolved) {
            resolved
        } else {
            format!("{resolved}{chain}")
        };
        Ok(Some((
            EndpointParam {
                name: CompactString::from("data"),
                kind: ParamKind::Body,
                required,
                description: body_obj.get("description"),
                zod_schema: zod,
                body_object: Some(body),
                parameter_object: None,
                synthesized_path_param: false,
                schema_ref: None,
                schema_type: None,
                resolved_schema_type: None,
                sorting_enum_schema_name: None,
            },
            media_type.to_string(),
        )))
    }

    fn merged_parameters(&self, indexed: &IndexedOperation<'a>) -> Vec<&'a Value> {
        let mut values: Vec<(String, &'a Value)> = Vec::new();
        for source in [indexed.path_parameters, indexed.operation.get("parameters")]
            .into_iter()
            .flatten()
        {
            if let Some(params) = source.as_array() {
                for param in params {
                    let key = param
                        .get("$ref")
                        .and_then(Value::as_str)
                        .or_else(|| param.get("name").and_then(Value::as_str))
                        .unwrap_or_default()
                        .to_string();
                    if let Some(existing) = values.iter_mut().find(|(name, _)| name == &key) {
                        existing.1 = param;
                    } else {
                        values.push((key, param));
                    }
                }
            }
        }
        values.into_iter().map(|(_, value)| value).collect()
    }

    fn parameter<E: Effects>(
        &self,
        raw: &'a Value,
        indexed: &IndexedOperation<'_>,
        unique_name: bool,
        effects: &E,
    ) -> Result<Option<EndpointParam<'a>>, String> {
        let param = self.resolve(raw).unwrap_or(raw);
        let Some(obj) = param.as_object() else {
            return Ok(None);
        };
        let location = obj.get("in").and_then(Value::as_str).unwrap_or_default();
        if !matches!(location, "query" | "header" | "path") {
            return Ok(None);
        };
        let raw_name = obj.get("name").and_then(Value::as_str).unwrap_or_default();
        let original_schema = if let Some(content) = obj.get("content").and_then(Value::as_object) {
            let (_, media) = content
                .iter()
                .find(|(key, _)| is_parameter_media(key))
                .ok_or_else(|| format!("Unsupported media type for param {raw_name}"))?;
            media.get("schema").unwrap_or(media)
        } else {
            obj.get("schema").unwrap_or(&Value::Null)
        };
        let mut described_schema;
        let schema = if self.options.with_description {
            described_schema = original_schema.clone();
            if let Some(object) = described_schema.as_object_mut() {
                object.insert(
                    "description".into(),
                    Value::from(
                        obj.get("description")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .trim(),
                    ),
                );
            }
            &described_schema
        } else {
            original_schema
        };
        let required = location == "path"
            || obj
                .get("required")
                .and_then(Value::as_bool)
                .unwrap_or(false);
        self.register_reference_schema(schema, &indexed.tag, effects)?;
        let references = self.register_inline_references(schema, &indexed.tag, effects)?;
        let (code, chain) =
            self.compiler
                .compile_endpoint_schema(schema, required, &indexed.tag)?;
        let op = if unique_name {
            indexed.name.clone()
        } else {
            format!("{}_{}", indexed.tag, indexed.name)
        };
        let fallback = snake_to_camel(&format!("{op}_{raw_name}Param"));
        let actual = self.resolve(schema).unwrap_or(schema);
        let root_optional_object = matches!(location, "query" | "header")
            && !required
            && (crate::zod::has_schema_type(actual, "object")
                || actual
                    .get("properties")
                    .and_then(Value::as_object)
                    .is_some_and(|p| !p.is_empty()));
        let effective_chain = if root_optional_object {
            self.compiler.endpoint_chain(schema, true)
        } else {
            chain
        };
        let composed_code = format!("{code}{effective_chain}");
        let named = naming_schema(&self.compiler, schema);
        if let Some(reference) = named
            .as_ref()
            .and_then(|named| named.get("$ref"))
            .and_then(Value::as_str)
        {
            effects.register_reference_usage(reference, &indexed.tag);
        }
        let naming = named.as_ref().unwrap_or(schema);
        let zod = self.resolve_schema_name(
            naming,
            actual,
            composed_code.clone(),
            Some(&fallback),
            &indexed.tag,
        )?;
        // A `$ref` to a simple component is inlined as the component's bare code; keep the
        // component's validations and the parameter's presence by appending the chain.
        let zod = if naming.get("$ref").is_some() && !is_named(&zod) {
            format!("{zod}{effective_chain}")
        } else {
            zod
        };
        if naming.get("$ref").is_none() && complexity(actual) >= COMPLEXITY_THRESHOLD {
            effects.set_generated_schema(zod.clone(), composed_code, &indexed.tag);
            effects.set_generated_object(&zod, actual);
            effects.set_generated_dependencies(
                &zod,
                self.generated_dependency_names_from_references(&references),
            );
        }
        let param_obj_schema = obj.get("schema");
        let schema_ref = param_obj_schema
            .and_then(|s| s.get("$ref"))
            .and_then(Value::as_str);
        let schema_type = param_obj_schema.and_then(|s| s.get("type"));
        let sorting_enum_schema_name = if let Some(enum_names) = obj
            .get("x-enumNames")
            .or_else(|| original_schema.get("x-enumNames"))
            .and_then(Value::as_array)
            .filter(|_| is_string_like(actual))
        {
            let enum_name = schema_name(
                &fallback,
                &format!("{}{}", self.options.enum_suffix, self.options.schema_suffix),
            );
            let enum_code = format!(
                "z.enum([{}])",
                enum_names
                    .iter()
                    .filter_map(Value::as_str)
                    .map(crate::zod::string_literal)
                    .collect::<Vec<_>>()
                    .join(", ")
            );
            effects.set_generated_schema(enum_name.clone(), enum_code, &indexed.tag);
            Some(enum_name)
        } else {
            None
        };
        Ok(Some(EndpointParam {
            name: if location == "path" {
                CompactString::from(path_param_name(raw_name))
            } else {
                CompactString::from(raw_name)
            },
            kind: match location {
                "header" => ParamKind::Header,
                "query" => ParamKind::Query,
                _ => ParamKind::Path,
            },
            required,
            description: None,
            zod_schema: zod,
            body_object: None,
            parameter_object: Some(param),
            synthesized_path_param: false,
            schema_ref,
            schema_type,
            resolved_schema_type: None,
            sorting_enum_schema_name,
        }))
    }

    fn resolve<'b>(&self, value: &'b Value) -> Option<&'b Value>
    where
        'a: 'b,
    {
        let reference = value.get("$ref")?.as_str()?;
        reference.strip_prefix('#')?;
        self.resolver.resolve_ref(reference)
    }

    fn collect_domain_errors<'b>(
        &self,
        schema: &'b Value,
        seen: &mut HashSet<usize>,
        out: &mut Vec<DomainError>,
    ) where
        'a: 'b,
    {
        let mut current = schema;
        while current.get("$ref").and_then(Value::as_str).is_some() {
            let ptr = current as *const Value as usize;
            if !seen.insert(ptr) {
                return;
            }
            let Some(resolved) = self.resolve(current) else {
                return;
            };
            current = resolved;
        }
        let ptr = current as *const Value as usize;
        if !seen.insert(ptr) {
            return;
        }
        if let (Some(domain), Some(code)) = (
            current
                .get("x-domain-error-domain")
                .and_then(Value::as_str),
            current
                .pointer("/properties/code/enum/0")
                .and_then(DomainErrorCode::from_value),
        ) && current
            .pointer("/properties/code/enum")
            .and_then(Value::as_array)
            .is_some_and(|values| values.len() == 1)
        {
            out.push(DomainError {
                domain: CompactString::from(domain),
                code,
                name: current
                    .get("x-domain-error-name")
                    .and_then(Value::as_str)
                    .map(CompactString::from),
            });
        }
        for key in ["anyOf", "oneOf"] {
            if let Some(parts) = current.get(key).and_then(Value::as_array) {
                for part in parts {
                    self.collect_domain_errors(part, seen, out);
                }
            }
        }
    }

    /// The zod schema an endpoint uses, as `resolveZodSchemaName` resolves it: a `$ref` to a simple
    /// component is inlined as that component's code, any other `$ref` is named by its component, and
    /// an inline schema is inlined when simple and named by `fallback` otherwise.
    fn resolve_schema_name(
        &self,
        original: &Value,
        actual: &Value,
        code: String,
        fallback: Option<&str>,
        tag: &str,
    ) -> Result<String, String> {
        let suffix = &self.options.schema_suffix;
        if let Some(reference) = original.get("$ref").and_then(Value::as_str) {
            if self
                .resolve(original)
                .is_some_and(|target| complexity(target) < COMPLEXITY_THRESHOLD)
            {
                return Ok(self.compiler.compile_reference_for_tag(reference, tag)?.1);
            }
            let name = reference.rsplit('/').next().unwrap_or_default();
            return Ok(schema_name(name, suffix));
        }
        if complexity(actual) < COMPLEXITY_THRESHOLD {
            return Ok(code);
        }
        Ok(fallback
            .map(|name| schema_name(name, suffix))
            .unwrap_or(code))
    }

    fn register_reference_schema<E: Effects>(
        &self,
        schema: &Value,
        tag: &str,
        effects: &E,
    ) -> Result<(), String> {
        let Some(reference) = schema.get("$ref").and_then(Value::as_str) else {
            return Ok(());
        };
        effects.register_reference(reference, tag)
    }
}

impl Apply<'_, '_> {
    fn replay(&self, effect: Effect) -> Result<(), String> {
        match effect {
            Effect::Reference(reference, tag) => self.register_reference(&reference, &tag)?,
            Effect::Usage(reference, tag) => self.register_reference_usage(&reference, &tag),
            Effect::Schema(name, code, tag) => self.set_generated_schema(name, code, &tag),
            Effect::Object(name, schema) => self.set_generated_object(&name, &schema),
            Effect::Dependencies(name, dependencies) => {
                self.set_generated_dependencies(&name, dependencies)
            }
        }
        Ok(())
    }

    fn set_generated_dependencies(&self, name: &str, dependencies: Vec<String>) {
        self.state.generated_dependencies.borrow_mut().insert(
            CompactString::from(name),
            Value::Array(dependencies.into_iter().map(Value::from).collect()),
        );
    }

    fn set_generated_object(&self, name: &str, schema: &Value) {
        self.state
            .generated_objects
            .borrow_mut()
            .entry(CompactString::from(name))
            .or_insert_with(|| schema.clone());
    }

    fn set_generated_schema(&self, name: String, code: String, tag: &str) {
        self.state
            .generated_schemas
            .borrow_mut()
            .insert(CompactString::from(name.as_str()), Value::from(code));
        self.state
            .generated_tags
            .borrow_mut()
            .entry(name)
            .or_default()
            .insert(tag.to_string());
    }

    /// Records that `tag` uses the component enum `reference` without generating its schema here, as the
    /// TypeScript renderer does for inline enums it names by a matching component enum: the enum is then
    /// emitted with the other component enums, after the endpoint schemas.
    fn register_reference_usage(&self, reference: &str, tag: &str) {
        let needs_first = !self.state.first_tags.borrow().contains_key(reference);
        {
            let mut runtime_tags = self.state.runtime_tags.write().unwrap();
            let inserted = match runtime_tags.get_mut(reference) {
                Some(tags) => tags.insert(tag.to_string()),
                None => {
                    let mut tags = HashSet::default();
                    tags.insert(tag.to_string());
                    runtime_tags.insert(reference.to_string(), tags);
                    true
                }
            };
            if !inserted && !needs_first {
                return;
            }
        }
        if needs_first {
            self.state
                .first_tags
                .borrow_mut()
                .entry(reference.to_string())
                .or_insert_with(|| tag.to_string());
        }
    }

    fn record_or_compile_reference(&self, reference: &str, tag: &str) -> Result<(), String> {
        let name = schema_name(
            reference.rsplit('/').next().unwrap_or_default(),
            &self.context.options.schema_suffix,
        );
        {
            let mut pending = self.state.pending_compiles.borrow_mut();
            if let Some(queue) = pending.as_mut() {
                self.state
                    .generated_schemas
                    .borrow_mut()
                    .entry(CompactString::from(name.as_str()))
                    .or_insert(Value::Null);
                self.state
                    .generated_tags
                    .borrow_mut()
                    .entry(name.clone())
                    .or_default()
                    .insert(tag.to_string());
                queue.push((name, reference.to_string(), tag.to_string()));
                return Ok(());
            }
        }
        let (_, code) = self
            .context
            .compiler
            .compile_reference_for_tag(reference, tag)?;
        self.set_generated_schema(name, code, tag);
        Ok(())
    }

    fn register_reference(&self, reference: &str, tag: &str) -> Result<(), String> {
        let reference: Cow<'_, str> = if reference.starts_with("#/") {
            Cow::Borrowed(reference)
        } else {
            Cow::Owned(format!(
                "#/{}",
                reference.trim_start_matches('#').trim_start_matches('/')
            ))
        };
        let effective_tag = tag;
        let inserted_tag = {
            let mut runtime_tags = self.state.runtime_tags.write().unwrap();
            match runtime_tags.get_mut(reference.as_ref()) {
                Some(tags) => tags.insert(effective_tag.to_string()),
                None => {
                    let mut tags = HashSet::default();
                    tags.insert(effective_tag.to_string());
                    runtime_tags.insert(reference.to_string(), tags);
                    true
                }
            }
        };
        let first_use = {
            let mut first_tags = self.state.first_tags.borrow_mut();
            if first_tags.contains_key(reference.as_ref()) {
                if !inserted_tag {
                    return Ok(());
                }
                false
            } else {
                first_tags.insert(reference.to_string(), effective_tag.to_string());
                true
            }
        };
        if !first_use
            || !self
                .state
                .registering
                .borrow_mut()
                .insert(reference.to_string())
        {
            return Ok(());
        }
        if let Some(actual) = self.context.resolver.resolve_ref(reference.as_ref()) {
            let mut refs = Vec::new();
            let mut seen = HashSet::default();
            collect_compiled_reference_order(actual, &mut refs, &mut seen);
            for child in refs {
                self.register_reference(&child, effective_tag)?;
            }
            if actual.get("enum").is_some() {
                self.record_or_compile_reference(reference.as_ref(), effective_tag)?;
            }
        }
        if self
            .context
            .resolver
            .deep_dependencies
            .get(reference.as_ref())
            .is_some_and(|dependencies| dependencies.contains(reference.as_ref()))
        {
            self.record_or_compile_reference(reference.as_ref(), effective_tag)?;
        }
        self.state.registering.borrow_mut().remove(reference.as_ref());
        Ok(())
    }
}

/// The schema keywords the walkers below read, gathered in one pass over the object. Schema objects
/// have a handful of keys, so comparing them beats a hashed lookup per keyword.
#[derive(Default)]
struct Keywords<'v> {
    reference: Option<&'v Value>,
    all_of: Option<&'v Value>,
    any_of: Option<&'v Value>,
    one_of: Option<&'v Value>,
    schema_type: Option<&'v Value>,
    enumeration: Option<&'v Value>,
    items: Option<&'v Value>,
    properties: Option<&'v Value>,
    additional_properties: Option<&'v Value>,
}

impl<'v> Keywords<'v> {
    fn of(object: &'v Map) -> Self {
        let mut keywords = Self::default();
        for (key, value) in object {
            let slot = match key.as_str() {
                "$ref" => &mut keywords.reference,
                "allOf" => &mut keywords.all_of,
                "anyOf" => &mut keywords.any_of,
                "oneOf" => &mut keywords.one_of,
                "type" => &mut keywords.schema_type,
                "enum" => &mut keywords.enumeration,
                "items" => &mut keywords.items,
                "properties" => &mut keywords.properties,
                "additionalProperties" => &mut keywords.additional_properties,
                _ => continue,
            };
            *slot = Some(value);
        }
        keywords
    }

    /// `zod::object_has_schema_type` on the gathered `type`.
    fn has_type(&self, schema_type: &str) -> bool {
        match self.schema_type {
            Some(Value::String(value)) => value == schema_type,
            Some(Value::Array(types)) => types
                .iter()
                .any(|value| value.as_str() == Some(schema_type)),
            _ => false,
        }
    }
}

fn collect_compiled_reference_order(
    value: &Value,
    refs: &mut Vec<String>,
    seen: &mut HashSet<String>,
) {
    match value {
        Value::Object(object) => {
            let keywords = Keywords::of(object);
            if let Some(reference) = keywords.reference.and_then(Value::as_str) {
                if !seen.contains(reference) {
                    seen.insert(reference.to_string());
                    refs.push(reference.to_string());
                }
                return;
            }
            for items in [keywords.all_of, keywords.any_of, keywords.one_of] {
                if let Some(items) = items.and_then(Value::as_array) {
                    for child in items {
                        collect_compiled_reference_order(child, refs, seen);
                    }
                    return;
                }
            }
            if let Some(properties) = keywords.properties.and_then(Value::as_object) {
                for child in properties.values() {
                    collect_compiled_reference_order(child, refs, seen);
                }
            }
            if let Some(child) = keywords
                .additional_properties
                .filter(|value| value.is_object())
            {
                collect_compiled_reference_order(child, refs, seen);
            }
            if keywords.has_type("array") {
                for child in crate::zod::array_item_schemas(object) {
                    collect_compiled_reference_order(child, refs, seen);
                }
            }
        }
        Value::Array(array) => {
            for child in array {
                collect_compiled_reference_order(child, refs, seen);
            }
        }
        _ => {}
    }
}

fn canonical_enum_refs(document: &Value) -> HashMap<String, String> {
    let mut canonical_by_code = HashMap::default();
    let mut result = HashMap::default();
    let Some(schemas) = document
        .pointer("/components/schemas")
        .and_then(Value::as_object)
    else {
        return result;
    };
    for (name, schema) in schemas {
        let Some(values) = schema.get("enum").and_then(Value::as_array) else {
            continue;
        };
        let Ok(code) = serde_json::to_string(values) else {
            continue;
        };
        let reference = format!("#/components/schemas/{name}");
        let canonical = canonical_by_code
            .entry(code)
            .or_insert_with(|| reference.clone());
        if canonical != &reference {
            result.insert(reference, canonical.clone());
        }
    }
    result
}

/// A schema to name an endpoint schema by: an inline enum matching a component enum names like its `$ref`.
fn naming_schema(compiler: &ZodCompiler, schema: &Value) -> Option<Value> {
    compiler
        .matching_component_enum_ref(schema)
        .map(|reference| {
            let mut object = Map::new();
            object.insert("$ref".into(), Value::from(reference));
            Value::Object(object)
        })
}

/// Below this complexity an endpoint schema is inlined instead of named (`COMPLEXITY_THRESHOLD`).
const COMPLEXITY_THRESHOLD: u32 = 2;

/// `getOpenAPISchemaComplexity(0, schema)`, capped at the only threshold callers use.
fn complexity(schema: &Value) -> u32 {
    schema_complexity(0, Some(schema))
}

/// A capped port of `getOpenAPISchemaComplexity`; JavaScript truthiness decides each branch.
/// Every contribution is nonnegative, so reaching the naming threshold ends the walk.
fn schema_complexity(current: u32, schema: Option<&Value>) -> u32 {
    if current >= COMPLEXITY_THRESHOLD {
        return COMPLEXITY_THRESHOLD;
    }
    let Some(schema) = schema.filter(|schema| !schema.is_null()) else {
        return current;
    };
    // Non-object schemas have no keywords: every lookup below is absent.
    let empty = Map::new();
    let object = schema.as_object().unwrap_or(&empty);
    let keywords = Keywords::of(object);
    let truthy = |value: Option<&Value>| value.is_some_and(is_truthy);
    if keywords.reference.is_some() {
        return COMPLEXITY_THRESHOLD;
    }
    // Even an empty type array contributes two, without inspecting cloned variants.
    if keywords.schema_type.is_some_and(Value::is_array) {
        return COMPLEXITY_THRESHOLD;
    }
    if [keywords.one_of, keywords.any_of, keywords.all_of]
        .into_iter()
        .any(truthy)
    {
        return COMPLEXITY_THRESHOLD;
    }
    let schema_type = keywords.schema_type.and_then(Value::as_str);
    // Object keywords do not apply to `null` (see zod.rs).
    if !truthy(keywords.schema_type) || schema_type == Some("null") {
        return current;
    }
    if let Some("string" | "number" | "integer" | "boolean") = schema_type {
        if truthy(keywords.enumeration) {
            return COMPLEXITY_THRESHOLD;
        }
        return current + 1;
    }
    if schema_type == Some("array") {
        let mut current = current + 1;
        if current >= COMPLEXITY_THRESHOLD {
            return COMPLEXITY_THRESHOLD;
        }
        if let Some((items, rest)) = schema.as_object().and_then(crate::zod::tuple_parts) {
            for item in items.iter().chain(rest.filter(|rest| rest.is_object())) {
                current = schema_complexity(current, Some(item));
                if current >= COMPLEXITY_THRESHOLD {
                    break;
                }
            }
            return current;
        }
        return if truthy(keywords.items) {
            schema_complexity(current, keywords.items)
        } else {
            current
        };
    }
    let mut current = current;
    if schema_type == Some("object")
        || truthy(keywords.properties)
        || truthy(keywords.additional_properties)
    {
        if truthy(keywords.properties) {
            return COMPLEXITY_THRESHOLD;
        }
        current += 1;
        match keywords.additional_properties {
            Some(additional @ Value::Object(_)) => {
                return schema_complexity(current, Some(additional));
            }
            Some(additional) if is_truthy(additional) => return COMPLEXITY_THRESHOLD,
            _ => {}
        }
    }
    current
}

fn is_truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(value) => *value,
        Value::Number(number) => number.as_f64().is_some_and(|number| number != 0.0),
        Value::String(value) => !value.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}
fn response_schema_name(status: &str, operation: &str, unique: bool, tag: &str) -> String {
    let op = if unique {
        operation.into()
    } else {
        format!("{tag}_{operation}")
    };
    if status != "default" && status.parse::<u16>().ok().is_some_and(|s| !is_success(s)) {
        snake_to_camel(&format!("{op}_{status}_ErrorResponse"))
    } else {
        snake_to_camel(&format!("{op}Response"))
    }
}
fn snake_to_camel(value: &str) -> String {
    let mut out = String::new();
    let mut upper = false;
    for ch in value.chars() {
        if ch == '_' {
            upper = true
        } else if upper {
            out.extend(ch.to_uppercase());
            upper = false
        } else {
            out.push(ch)
        }
    }
    out
}
fn capitalize(value: &str) -> String {
    let mut chars = value.chars();
    chars
        .next()
        .map(|first| first.to_uppercase().chain(chars).collect())
        .unwrap_or_default()
}
fn is_nullable_condition_schema(schema: &Value) -> bool {
    if schema.get("$ref").is_some() {
        return false;
    }
    if schema.get("nullable").and_then(Value::as_bool) == Some(true) {
        return true;
    }
    if schema
        .get("type")
        .and_then(Value::as_array)
        .is_some_and(|items| items.iter().any(|item| item.as_str() == Some("null")))
    {
        return true;
    }
    if schema
        .get("anyOf")
        .or_else(|| schema.get("oneOf"))
        .and_then(Value::as_array)
        .is_some_and(|union| {
            union.iter().any(|branch| {
                branch.get("$ref").is_none()
                    && branch.get("type").and_then(Value::as_str) == Some("null")
            })
        })
    {
        return true;
    }
    false
}

fn unwrap_condition_schema(mut schema: &Value) -> &Value {
    let mut seen = HashSet::default();
    while schema.get("$ref").is_none() && schema.get("type").is_none() {
        let ptr = schema as *const Value as usize;
        if !seen.insert(ptr) {
            break;
        }
        if let Some(all_of) = schema.get("allOf").and_then(Value::as_array) {
            if all_of.len() == 1 {
                schema = &all_of[0];
                continue;
            }
        }
        if let Some(union) = schema
            .get("anyOf")
            .or_else(|| schema.get("oneOf"))
            .and_then(Value::as_array)
        {
            let non_null: Vec<&Value> = union
                .iter()
                .filter(|branch| {
                    branch.get("$ref").is_some()
                        || branch.get("type").and_then(Value::as_str) != Some("null")
                })
                .collect();
            if non_null.len() == 1 {
                schema = non_null[0];
                continue;
            }
        }
        break;
    }
    schema
}

fn is_success(status: u16) -> bool {
    (200..300).contains(&status)
}
pub(crate) fn is_parameter_media(name: &str) -> bool {
    (name.contains("application/") && name.contains("json"))
        || name.contains("text/")
        || matches!(
            name,
            "application/octet-stream"
                | "multipart/form-data"
                | "application/x-www-form-urlencoded"
                | "*/*"
        )
}
fn is_named(value: &str) -> bool {
    !value.starts_with("z.") && !value.starts_with("ZodExtended.")
}
fn is_string_like(schema: &Value) -> bool {
    if schema.get("$ref").is_some() {
        return true;
    }
    if schema.get("type").and_then(Value::as_str) == Some("string") {
        return true;
    }
    if schema
        .get("type")
        .and_then(Value::as_array)
        .is_some_and(|types| types.iter().any(|t| t.as_str() == Some("string")))
    {
        return true;
    }
    ["allOf", "oneOf", "anyOf"].iter().any(|key| {
        schema
            .get(*key)
            .and_then(Value::as_array)
            .is_some_and(|items| items.iter().any(is_string_like))
    })
}
fn replace_path(path: &str) -> String {
    let mut output = String::with_capacity(path.len());
    let mut remaining = path;
    while let Some(open) = remaining.find('{') {
        output.push_str(&remaining[..open]);
        let after_open = &remaining[open + 1..];
        let Some(close) = after_open.find('}') else {
            output.push_str(&remaining[open..]);
            return output;
        };
        let name = &after_open[..close];
        if !name.is_empty()
            && name
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
        {
            output.push(':');
            output.push_str(&path_param_name(name));
        } else {
            output.push('{');
            output.push_str(name);
            output.push('}');
        }
        remaining = &after_open[close + 1..];
    }
    output.push_str(remaining);
    output
}
fn path_param_name(name: &str) -> String {
    name.replace('_', "#")
        .split('-')
        .enumerate()
        .map(|(index, part)| {
            if index == 0 {
                part.into()
            } else {
                capitalize(part)
            }
        })
        .collect::<String>()
        .replace('#', "_")
}
fn add_missing_path_parameters(path: &str, parameters: &mut Vec<EndpointParam<'_>>) {
    let names: HashSet<String> = parameters
        .iter()
        .map(|p| p.name.to_string())
        .collect();
    let bytes = path.as_bytes();
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] != b':' {
            index += 1;
            continue;
        }
        let start = index + 1;
        let mut end = start;
        while end < bytes.len() && (bytes[end].is_ascii_alphanumeric() || bytes[end] == b'_') {
            end += 1;
        }
        if end == start {
            index += 1;
            continue;
        }
        let name = &path[start..end];
        if !names.contains(name) {
            parameters.push(EndpointParam {
                name: CompactString::from(name),
                kind: ParamKind::Path,
                required: true,
                zod_schema: "z.string()".into(),
                synthesized_path_param: true,
                ..Default::default()
            });
        }
        index = end;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::json;

    #[test]
    fn schema_complexity_preserves_inline_and_named_boundaries() {
        for (schema, expected) in [
            (json!(null), 0),
            (json!(false), 0),
            (json!({}), 0),
            (json!({"$ref": null}), 2),
            (json!({"type": "string"}), 1),
            (json!({"type": "integer"}), 1),
            (json!({"type": "number", "enum": []}), 2),
            (json!({"type": "boolean", "enum": [true]}), 2),
            (json!({"type": "string", "enum": true}), 2),
            (json!({"type": "string", "enum": false}), 1),
            (json!({"type": "string", "enum": null}), 1),
            (json!({"type": "string", "enum": {}}), 2),
            (json!({"type": "object"}), 1),
            (json!({"type": "object", "properties": {}}), 2),
            (json!({"type": "object", "properties": []}), 2),
            (json!({"type": "object", "properties": false}), 1),
            (json!({"type": "object", "properties": null}), 1),
            (json!({"properties": {"name": {"type": "string"}}}), 0),
            (json!({"type": "null", "properties": {}}), 0),
            (json!({"type": null, "properties": {}}), 0),
            (json!({"type": false, "properties": {}}), 0),
            (json!({"type": "", "properties": {}}), 0),
            (json!({"type": 1}), 0),
            (json!({"type": 1, "properties": {}}), 2),
            (json!({"type": "unknown"}), 0),
            (json!({"type": "unknown", "additionalProperties": true}), 2),
            (json!({"type": []}), 2),
            (json!({"type": ["null"]}), 2),
            (json!({"type": ["string"]}), 2),
            (json!({"type": ["object", "null"]}), 2),
            (json!({"type": [null, 1, {}]}), 2),
            (json!({"oneOf": []}), 2),
            (json!({"anyOf": [{}]}), 2),
            (json!({"allOf": [{}, {"type": "string"}]}), 2),
            (json!({"oneOf": true}), 2),
            (json!({"allOf": {}, "type": "null"}), 2),
            (json!({"oneOf": false, "type": "string"}), 1),
            (json!({"type": "array"}), 1),
            (json!({"type": "array", "items": {}}), 1),
            (json!({"type": "array", "items": {"type": "null"}}), 1),
            (json!({"type": "array", "items": {"type": "string"}}), 2),
            (json!({"type": "array", "items": {"type": "array"}}), 2),
            (json!({"type": "array", "items": false}), 1),
            (json!({"type": "array", "items": []}), 1),
            (json!({"type": "array", "items": [{}]}), 1),
            (
                json!({"type": "array", "items": [{}, {"type": "integer"}]}),
                2,
            ),
            (json!({"type": "array", "prefixItems": [], "items": {}}), 1),
            (
                json!({"type": "array", "prefixItems": [{}], "items": true}),
                1,
            ),
            (
                json!({"type": "array", "prefixItems": [], "items": {"type": "string"}}),
                2,
            ),
            (
                json!({"type": "array", "items": [], "additionalItems": {"type": "string"}}),
                2,
            ),
            (
                json!({"type": "array", "items": [], "additionalItems": true}),
                1,
            ),
            (json!({"type": "object", "additionalProperties": false}), 1),
            (json!({"type": "object", "additionalProperties": true}), 2),
            (json!({"type": "object", "additionalProperties": {}}), 1),
            (
                json!({"type": "object", "additionalProperties": {"type": "null"}}),
                1,
            ),
            (
                json!({"type": "object", "additionalProperties": {"type": "string"}}),
                2,
            ),
            (json!({"type": "object", "additionalProperties": []}), 2),
        ] {
            assert_eq!(complexity(&schema), expected, "{schema}");
        }
    }

    #[test]
    fn inline_endpoint_dependencies_keep_nested_reference_order_and_registration() {
        let reference = json!({"$ref": "#/components/schemas/Parent"});
        let inline = json!({
            "type": "object",
            "properties": {"parent": reference.clone()}
        });
        let document = json!({
            "openapi": "3.0.0",
            "paths": {
                "/inline": {"post": {
                    "operationId": "create",
                    "tags": ["Inline"],
                    "requestBody": {"content": {"application/json": {"schema": inline.clone()}}},
                    "parameters": [{"name": "filter", "in": "query", "schema": inline.clone()}],
                    "responses": {"200": {"content": {"application/json": {"schema": inline}}}}
                }},
                "/referenced": {"post": {
                    "operationId": "referenced",
                    "tags": ["Referenced"],
                    "requestBody": {"content": {"application/json": {"schema": reference.clone()}}},
                    "parameters": [{"name": "filter", "in": "query", "schema": reference.clone()}],
                    "responses": {"200": {"content": {"application/json": {"schema": reference}}}}
                }}
            },
            "components": {"schemas": {
                "Parent": {"type": "object", "properties": {"child": {"$ref": "#/components/schemas/Child"}}},
                "Child": {"type": "object", "properties": {"name": {"type": "string"}}}
            }}
        });
        let options: GenerateOptions = crate::json::from_value(json!({})).unwrap();
        let resolver = Resolver::new(&document, &options).unwrap();
        let extractor = EndpointExtractor::new(&document, &options, &resolver);
        let endpoints = extractor.extract().unwrap();
        assert_eq!(endpoints.len(), 2);
        assert!(
            extractor.state.runtime_tags.read().unwrap()["#/components/schemas/Parent"]
                .contains("Referenced")
        );
        let (generated, _) = extractor.into_generated_data();
        // Inline body, query parameter, and response each retain their full graph.
        assert_eq!(generated.dependencies.len(), 3);
        for dependencies in generated.dependencies.values() {
            assert_eq!(dependencies, &json!(["ParentSchema", "ChildSchema"]));
        }
        // Root references still register component usage, but create no endpoint aliases.
        assert!(
            generated
                .dependencies
                .keys()
                .all(|name| !name.starts_with("Referenced"))
        );
        assert_eq!(
            generated.first_tags["#/components/schemas/Parent"],
            "Inline"
        );
        assert_eq!(generated.first_tags["#/components/schemas/Child"], "Inline");
    }

    #[test]
    fn parallel_extraction_matches_sequential_extraction() {
        let source = include_str!("../../test/petstore.yaml");
        let document: Value =
            crate::json::to_value(serde_yaml::from_str::<serde_yaml::Value>(source).unwrap())
                .unwrap();
        for layout in [
            json!({ "tsNamespaces": true, "splitByTags": true, "modelsInCommon": false, "modelsInModules": false }),
            json!({ "modelsInModules": true, "tsNamespaces": true }),
            json!({ "modelsInCommon": true }),
            json!({ "tsNamespaces": false }),
            json!({ "splitByTags": false }),
        ] {
            let options: GenerateOptions = crate::json::from_value(layout.clone()).unwrap();
            let resolver = Resolver::new(&document, &options).unwrap();
            let sequential = EndpointExtractor::new(&document, &options, &resolver);
            let parallel = EndpointExtractor::new(&document, &options, &resolver);
            assert_eq!(
                sequential.extract_with(false).unwrap(),
                parallel.extract_with(true).unwrap(),
                "{layout}"
            );
            let runtime_tags = |extractor: &EndpointExtractor| {
                let mut tags: Vec<_> = extractor
                    .state
                    .runtime_tags
                    .read()
                    .unwrap()
                    .iter()
                    .map(|(reference, tags)| {
                        let mut tags: Vec<_> = tags.iter().cloned().collect();
                        tags.sort();
                        (reference.clone(), tags)
                    })
                    .collect();
                tags.sort();
                tags
            };
            assert_eq!(
                runtime_tags(&sequential),
                runtime_tags(&parallel),
                "{layout}"
            );
            let (sequential, _) = sequential.into_generated_data();
            let (parallel, _) = parallel.into_generated_data();
            assert_eq!(sequential.schemas, parallel.schemas, "{layout}");
            assert_eq!(sequential.objects, parallel.objects, "{layout}");
            assert_eq!(sequential.dependencies, parallel.dependencies, "{layout}");
            assert_eq!(sequential.tags, parallel.tags, "{layout}");
            assert_eq!(sequential.first_tags, parallel.first_tags, "{layout}");
            // Map equality ignores order; generated schemas are emitted in insertion order.
            assert!(
                sequential.schemas.keys().eq(parallel.schemas.keys()),
                "{layout}"
            );
        }
    }

    #[test]
    fn speculative_parallel_extraction_handles_ownership_drift() {
        // An inline parameter/response ref not indexed under resolver.schema_tags or
        // crossing tags causes drift in tsNamespaces+splitByTags default mode.
        let document = json!({
            "openapi": "3.0.3",
            "paths": {
                "/alpha": {
                    "get": {
                        "tags": ["Alpha"],
                        "operationId": "getAlpha",
                        "responses": {
                            "200": { "$ref": "#/components/responses/SharedResponse" }
                        }
                    }
                },
                "/beta": {
                    "get": {
                        "tags": ["Beta"],
                        "operationId": "getBeta",
                        "responses": {
                            "200": {
                                "description": "ok",
                                "content": {
                                    "application/json": {
                                        "schema": {
                                            "type": "object",
                                            "properties": {
                                                "leaf": { "$ref": "#/components/schemas/Leaf" }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            },
            "components": {
                "responses": {
                    "SharedResponse": {
                        "description": "ok",
                        "content": {
                            "application/json": {
                                "schema": {
                                    "type": "object",
                                    "properties": {
                                        "leaf": { "$ref": "#/components/schemas/Leaf" }
                                    }
                                }
                            }
                        }
                    }
                },
                "schemas": {
                    "Leaf": { "type": "object", "properties": { "id": { "type": "string" } } }
                }
            }
        });
        let options: GenerateOptions = crate::json::from_value(json!({})).unwrap();
        let resolver = Resolver::new(&document, &options).unwrap();
        let sequential = EndpointExtractor::new(&document, &options, &resolver);
        let parallel = EndpointExtractor::new(&document, &options, &resolver);
        assert!(parallel.context.ownership_shapes_code());
        assert_eq!(
            sequential.extract_with(false).unwrap(),
            parallel.extract_with(true).unwrap(),
        );
        let (seq_data, _) = sequential.into_generated_data();
        let (par_data, _) = parallel.into_generated_data();
        assert_eq!(seq_data.schemas, par_data.schemas);
        assert_eq!(seq_data.first_tags, par_data.first_tags);
    }
}
