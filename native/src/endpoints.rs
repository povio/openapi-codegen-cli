use std::{borrow::Cow, cell::RefCell};

use rayon::prelude::*;

use crate::json::{Map, Value};
use rustc_hash::{FxHashMap as HashMap, FxHashSet as HashSet};
use serde::{Deserialize, Serialize};

use crate::{
    config::GenerateOptions,
    resolver::{IndexedOperation, Resolver, format_tag},
    zod::{RuntimeTags, ZodCompiler, schema_name},
};

/// An extracted operation. Serializes to the endpoint objects the TypeScript renderer reads; field
/// order matches the order the keys were first written in.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Endpoint<'a> {
    pub method: Cow<'static, str>,
    pub path: String,
    pub operation_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
    /// Only present when the operation declares `tags`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tags: Option<Vec<String>>,
    #[serde(default = "default_request_format")]
    pub request_format: Cow<'static, str>,
    #[serde(default)]
    pub parameters: Vec<EndpointParameter<'a>>,
    #[serde(default = "default_response")]
    pub response: String,
    #[serde(default)]
    pub errors: Vec<EndpointError>,
    #[serde(default)]
    pub response_status_codes: Vec<String>,
    #[serde(default)]
    pub media_upload: bool,
    #[serde(default)]
    pub media_download: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub response_format: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub response_object: Option<Cow<'a, Value>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub response_description: Option<String>,
    /// Only present for a non-empty `x-acl`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub acl: Option<Vec<EndpointAcl>>,
    /// Render-only: a cursor paginated GET endpoint (`isCursorPaginatedGetEndpoint`).
    #[serde(skip)]
    pub cursor_paginated: bool,
    /// The document problems found extracting this operation, reported by `check`.
    #[serde(skip)]
    pub validation_errors: Vec<ValidationError>,
}

/// A document problem `openapi-codegen check` reports, as `{ type, message }`.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct ValidationError {
    #[serde(rename = "type")]
    pub kind: &'static str,
    pub message: String,
}

impl ValidationError {
    fn new(kind: &'static str, message: String) -> Self {
        Self { kind, message }
    }
}

/// `HTTP_STATUS_CODES`: the reason phrase validation messages describe a status code with.
fn status_code_reason(status_code: &str) -> &'static str {
    match status_code {
        "100" => "Continue",
        "101" => "Switching Protocols",
        "102" => "Processing",
        "103" => "Early Hints",
        "200" => "OK",
        "201" => "Created",
        "202" => "Accepted",
        "203" => "Non-Authoritative Information",
        "204" => "No Content",
        "205" => "Reset Content",
        "206" => "Partial Content",
        "300" => "Ambiguous",
        "301" => "Moved Permanently",
        "302" => "Found",
        "303" => "See Other",
        "304" => "Not Modified",
        "307" => "Temporary Redirect",
        "308" => "Permanent Redirect",
        "400" => "Bad Request",
        "401" => "Unauthorized",
        "402" => "Payment Required",
        "403" => "Forbidden",
        "404" => "Not Found",
        "405" => "Method Not Allowed",
        "406" => "Not Acceptable",
        "407" => "Proxy Authentication Required",
        "408" => "Request Timeout",
        "409" => "Conflict",
        "410" => "Gone",
        "411" => "Length Required",
        "412" => "Precondition Failed",
        "413" => "Payload Too Large",
        "414" => "URI Too Long",
        "415" => "Unsupported Media Type",
        "416" => "Requested Range Not Satisfiable",
        "417" => "Expectation Failed",
        "418" => "I Am a Teapot",
        "421" => "Misdirected Request",
        "422" => "Unprocessable Entity",
        "424" => "Failed Dependency",
        "428" => "Precondition Required",
        "429" => "Too Many Requests",
        "500" => "Internal Server Error",
        "501" => "Not Implemented",
        "502" => "Bad Gateway",
        "503" => "Service Unavailable",
        "504" => "Gateway Timeout",
        "505" => "HTTP Version Not Supported",
        // JavaScript interpolates the missing table entry.
        _ => "undefined",
    }
}

fn describe_status_code(status_code: &str) -> String {
    format!("{status_code} ({})", status_code_reason(status_code))
}

/// `getOperationDescriptor`: the operation's id, or its method and path.
fn operation_descriptor(operation: &Map<String, Value>, endpoint: &Endpoint<'_>) -> String {
    match operation.get("operationId").and_then(Value::as_str) {
        Some(operation_id) => operation_id.to_string(),
        None => format!("{} {}", endpoint.method, endpoint.path),
    }
}

/// `invalidVariableNameCharactersToCamel`, which a valid operation id is unchanged by.
fn invalid_variable_name_characters_to_camel(value: &str) -> String {
    let trimmed = value.trim_start_matches(|character: char| {
        !(character.is_ascii_alphabetic() || character == '_' || character == '$')
    });
    let mut output = String::with_capacity(trimmed.len());
    let mut chars = trimmed.chars().peekable();
    while let Some(character) = chars.next() {
        if character.is_ascii_alphanumeric() || character == '_' || character == '$' {
            output.push(character);
            continue;
        }
        // A run of invalid characters is dropped, capitalizing the word character after it.
        while chars
            .peek()
            .is_some_and(|next| !(next.is_ascii_alphanumeric() || *next == '_' || *next == '$'))
        {
            chars.next();
        }
        if let Some(next) = chars.next_if(|next| next.is_ascii_alphanumeric() || *next == '_') {
            output.extend(next.to_uppercase());
        }
    }
    output
}

fn default_request_format() -> Cow<'static, str> {
    Cow::Borrowed("application/json")
}

fn default_response() -> String {
    "z.void()".into()
}

impl Endpoint<'_> {
    /// The first tag, which owns the endpoint's generated modules.
    pub fn tag(&self) -> Option<&str> {
        self.tags.as_deref()?.first().map(String::as_str)
    }

    pub fn tag_or<'s>(&'s self, default: &'s str) -> &'s str {
        self.tag().unwrap_or(default)
    }

    pub fn first_acl(&self) -> Option<&EndpointAcl> {
        self.acl.as_deref()?.first()
    }

    pub fn has_acl(&self) -> bool {
        self.acl.as_ref().is_some_and(|acl| !acl.is_empty())
    }

    /// The typed conditions of the first ACL rule.
    pub fn acl_conditions(&self) -> impl Iterator<Item = &AclCondition> {
        self.first_acl()
            .into_iter()
            .flat_map(|acl| acl.conditions_types.iter())
    }

    pub fn is_get(&self) -> bool {
        self.method == "get"
    }

    /// The zod schemas the endpoint uses directly: its response, its errors', then its parameters'.
    pub fn schema_names(&self) -> impl Iterator<Item = &str> {
        std::iter::once(self.response.as_str())
            .chain(self.errors.iter().map(|error| error.zod_schema.as_str()))
            .chain(
                self.parameters
                    .iter()
                    .flat_map(EndpointParameter::schema_names),
            )
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum ParameterKind {
    Body,
    Query,
    Header,
    Path,
}

impl ParameterKind {
    pub fn as_str(self) -> &'static str {
        match self {
            ParameterKind::Body => "Body",
            ParameterKind::Query => "Query",
            ParameterKind::Header => "Header",
            ParameterKind::Path => "Path",
        }
    }

    fn lowercase(self) -> &'static str {
        match self {
            ParameterKind::Body => "body",
            ParameterKind::Query => "query",
            ParameterKind::Header => "header",
            ParameterKind::Path => "path",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EndpointParameter<'a> {
    pub name: String,
    #[serde(rename = "type")]
    pub kind: ParameterKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub zod_schema: String,
    /// The resolved OpenAPI request body, for the body parameter.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub body_object: Option<Cow<'a, Value>>,
    /// The resolved OpenAPI parameter, for query, header and path parameters.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parameter_object: Option<Cow<'a, Value>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parameter_sorting_enum_schema_name: Option<String>,
    /// Render-only: the OpenAPI `type` of the parameter's `$ref` schema target.
    #[serde(skip)]
    pub resolved_schema_type: Option<Value>,
}

impl EndpointParameter<'_> {
    /// The parameter's zod schema, then its sorting enum schema.
    pub fn schema_names(&self) -> impl Iterator<Item = &str> {
        std::iter::once(self.zod_schema.as_str())
            .chain(self.parameter_sorting_enum_schema_name.as_deref())
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EndpointError {
    pub zod_schema: String,
    pub status: u16,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    /// Set when the error schema declares exactly one domain error.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub domain_error: Option<DomainError>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub domain_errors: Option<Vec<DomainError>>,
}

impl EndpointError {
    pub fn domain_errors(&self) -> &[DomainError] {
        match (&self.domain_errors, &self.domain_error) {
            (Some(list), _) => list,
            (None, Some(single)) => std::slice::from_ref(single),
            (None, None) => &[],
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct DomainError {
    pub domain: String,
    /// A string or number code.
    pub code: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
}

/// An `x-acl` rule as written in the document, plus the typed conditions derived from it.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EndpointAcl {
    #[serde(flatten)]
    pub rule: Map<String, Value>,
    #[serde(default)]
    pub conditions_types: Vec<AclCondition>,
}

impl EndpointAcl {
    fn str_field(&self, key: &str) -> Option<&str> {
        self.rule.get(key).and_then(Value::as_str)
    }

    pub fn action(&self) -> Option<&str> {
        self.str_field("action")
    }

    pub fn subject(&self) -> Option<&str> {
        self.str_field("subject")
    }

    pub fn description(&self) -> Option<&str> {
        self.str_field("description")
    }

    /// Whether the rule declares a non-empty `conditions` object.
    pub fn has_conditions(&self) -> bool {
        self.rule
            .get("conditions")
            .and_then(Value::as_object)
            .is_some_and(|conditions| !conditions.is_empty())
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AclCondition {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub zod_schema_name: Option<String>,
    /// The condition schema's OpenAPI `type`, as written.
    #[serde(rename = "type", default, skip_serializing_if = "Option::is_none")]
    pub schema_type: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub required: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub info: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub param_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub nested_path: Option<Vec<String>>,
}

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
    generated_schemas: RefCell<Map<String, Value>>,
    generated_tags: RefCell<HashMap<String, HashSet<String>>>,
    generated_objects: RefCell<Map<String, Value>>,
    generated_dependencies: RefCell<Map<String, Value>>,
    runtime_tags: RuntimeTags,
    first_tags: RefCell<HashMap<String, String>>,
    registering: RefCell<HashSet<String>>,
}

/// The state changes extracting an operation makes. [`Apply`] makes them as they happen; a
/// [`Recorder`] keeps them so operations can be extracted in parallel and replayed in order.
trait Effects<'a> {
    fn register_reference(&self, reference: &str, tag: &str) -> Result<(), String>;
    fn register_reference_usage(&self, reference: &str, tag: &str);
    fn set_generated_schema(&self, name: String, code: String, tag: &str);
    fn set_generated_object(&self, name: &str, schema: Cow<'a, Value>);
    fn set_generated_dependencies(&self, name: &str, dependencies: Vec<String>);
}

enum Effect<'a> {
    Reference(String, String),
    Usage(String, String),
    Schema(String, String, String),
    Object(String, Cow<'a, Value>),
    Dependencies(String, Vec<String>),
}

#[derive(Default)]
struct Recorder<'a>(RefCell<Vec<Effect<'a>>>);

impl<'a> Effects<'a> for Recorder<'a> {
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

    fn set_generated_object(&self, name: &str, schema: Cow<'a, Value>) {
        let effect = Effect::Object(name.to_string(), schema);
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

impl<'a> Effects<'a> for Apply<'_, 'a> {
    fn register_reference(&self, reference: &str, tag: &str) -> Result<(), String> {
        Apply::register_reference(self, reference, tag)
    }

    fn register_reference_usage(&self, reference: &str, tag: &str) {
        Apply::register_reference_usage(self, reference, tag)
    }

    fn set_generated_schema(&self, name: String, code: String, tag: &str) {
        Apply::set_generated_schema(self, name, code, tag)
    }

    fn set_generated_object(&self, name: &str, schema: Cow<'a, Value>) {
        Apply::set_generated_object(self, name, schema)
    }

    fn set_generated_dependencies(&self, name: &str, dependencies: Vec<String>) {
        Apply::set_generated_dependencies(self, name, dependencies)
    }
}

pub struct GeneratedEndpointData {
    pub schemas: Map<String, Value>,
    pub tags: HashMap<String, HashSet<String>>,
    pub objects: Map<String, Value>,
    pub dependencies: Map<String, Value>,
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
            },
        }
    }

    pub fn extract(&self) -> Result<Vec<Endpoint<'a>>, String> {
        if !self.context.ownership_shapes_code() {
            return self.extract_with(true);
        }
        // Even when ownership shapes compiled code (the default layout), `resolver.schema_tags`
        // already contains every ref from operation parameters/requestBody/responses. Run in
        // parallel and verify during ordered replay that no untracked tag was added to
        // `runtime_tags`; if one was, reset state and fall back to sequential extraction.
        let endpoints = self.extract_with(true)?;
        let ownership_unchanged = {
            let runtime_tags = self.state.runtime_tags.read().unwrap();
            runtime_tags.iter().all(|(reference, tags)| {
                self.context
                    .resolver
                    .schema_tags
                    .get(reference)
                    .is_some_and(|known| tags.iter().all(|tag| known.contains(tag)))
            })
        };
        if ownership_unchanged {
            return Ok(endpoints);
        }
        self.reset_state();
        self.extract_with(false)
    }

    fn reset_state(&self) {
        self.state.generated_schemas.borrow_mut().clear();
        self.state.generated_tags.borrow_mut().clear();
        self.state.generated_objects.borrow_mut().clear();
        self.state.generated_dependencies.borrow_mut().clear();
        self.state.runtime_tags.write().unwrap().clear();
        self.state.first_tags.borrow_mut().clear();
        self.state.registering.borrow_mut().clear();
    }

    /// Extracts every operation, in parallel when `parallel` (only valid when ownership does not
    /// shape compiled code) and otherwise one after another.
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
        // Compiled code does not depend on which tag owns a schema in this layout (see
        // `ownership_shapes_code`), so operations are independent until their state changes, which
        // are replayed in operation order: the result matches extracting one after another.
        let context = &self.context;
        let extracted: Vec<Result<(Endpoint<'a>, Vec<Effect<'a>>), String>> =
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
        let mut endpoints = Vec::with_capacity(extracted.len());
        for result in extracted {
            let (endpoint, effects) = result?;
            for effect in effects {
                apply.replay(effect)?;
            }
            endpoints.push(endpoint);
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

    fn generated_dependency_names_from_references(&self, references: &[String]) -> Vec<String> {
        let mut names = Vec::new();
        let mut expanded = HashSet::default();
        for reference in references {
            self.add_generated_dependency(reference, &mut expanded, &mut names);
        }
        names
    }

    fn register_inline_references<E: Effects<'a>>(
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

    fn extract_operation<E: Effects<'a>>(
        &self,
        indexed: &IndexedOperation<'a>,
        unique_name: bool,
        effects: &E,
    ) -> Result<Endpoint<'a>, String> {
        let operation = indexed.operation;
        let optional_string = |key: &str| {
            operation
                .get(key)
                .and_then(Value::as_str)
                .map(str::to_string)
        };
        let media_flag = |key: &str| operation.get(key).and_then(Value::as_bool).unwrap_or(false);
        let mut endpoint = Endpoint {
            method: Cow::Borrowed(indexed.method),
            path: replace_path(indexed.path),
            operation_name: indexed.name.clone(),
            description: optional_string("description"),
            summary: optional_string("summary"),
            tags: operation.get("tags").and_then(Value::as_array).map(|tags| {
                tags.iter()
                    .filter_map(Value::as_str)
                    .map(format_tag)
                    .collect()
            }),
            request_format: default_request_format(),
            parameters: Vec::new(),
            response: String::new(),
            errors: Vec::new(),
            response_status_codes: Vec::new(),
            media_upload: media_flag("x-media-upload"),
            media_download: media_flag("x-media-download"),
            response_format: None,
            response_object: None,
            response_description: None,
            acl: None,
            cursor_paginated: false,
            validation_errors: Vec::new(),
        };

        if let Some(request_body) = operation.get("requestBody") {
            if let Some((parameter, format)) =
                self.body_parameter(request_body, indexed, unique_name, effects)?
            {
                endpoint.parameters.push(parameter);
                endpoint.request_format = if format == "application/json" {
                    Cow::Borrowed("application/json")
                } else {
                    Cow::Owned(format)
                };
            }
        }
        for parameter in self.merged_parameters(indexed) {
            if let Some(parameter) = self.parameter(parameter, indexed, unique_name, effects)? {
                endpoint.parameters.push(parameter);
            }
        }
        let missing_path_parameters =
            add_missing_path_parameters(&endpoint.path, &mut endpoint.parameters);
        if let Some(operation_id) = operation.get("operationId").and_then(Value::as_str) {
            if !operation_id.is_empty()
                && operation_id != invalid_variable_name_characters_to_camel(operation_id)
            {
                endpoint.validation_errors.push(ValidationError::new(
                    "invalid-operation-id",
                    format!("Operation {operation_id}"),
                ));
            }
        }
        if !missing_path_parameters.is_empty() {
            endpoint.validation_errors.push(ValidationError::new(
                "missing-path-parameter",
                format!(
                    "Path {} is missing [{}]",
                    indexed.path,
                    missing_path_parameters.join(", ")
                ),
            ));
        }

        if let Some(responses) = operation.get("responses").and_then(Value::as_object) {
            for (status_code, raw_response) in responses {
                let response = self.resolve(raw_response).unwrap_or(raw_response);
                let Some(response_obj) = response.as_object() else {
                    continue;
                };
                endpoint.response_status_codes.push(status_code.clone());
                let description = || {
                    response_obj
                        .get("description")
                        .and_then(Value::as_str)
                        .map(str::to_string)
                };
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
                let status = status_code.parse::<u16>().ok();
                if let Some((media_type, _)) = matching {
                    if status.is_some_and(is_success)
                        || (status_code == "default" && endpoint.response_format.is_none())
                    {
                        endpoint.response_format = Some(media_type.clone());
                    }
                } else if status_code == "200" {
                    let message = format!(
                        "Operation {} expected HTTP status code {} but received {}",
                        operation_descriptor(operation, &endpoint),
                        describe_status_code("204"),
                        describe_status_code("200"),
                    );
                    endpoint
                        .validation_errors
                        .push(ValidationError::new("invalid-status-code", message));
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
                        effects.set_generated_object(&resolved, Cow::Borrowed(schema_object));
                        effects.set_generated_dependencies(
                            &resolved,
                            self.generated_dependency_names_from_references(&references),
                        );
                    }
                    let response_zod = format!("{resolved}{chain}");
                    if (status.is_some_and(is_success) || status_code == "default")
                        && endpoint.response.is_empty()
                    {
                        endpoint.response = response_zod;
                        endpoint.response_object = Some(Cow::Borrowed(response));
                        if let Some(description) = description() {
                            endpoint.response_description = Some(description);
                        }
                    } else if let Some(status) =
                        status.filter(|status| status_code != "default" && !is_success(*status))
                    {
                        let mut domain_errors = Vec::new();
                        let mut seen = HashSet::default();
                        self.collect_domain_errors(schema, &mut seen, &mut domain_errors);
                        endpoint.errors.push(EndpointError {
                            zod_schema: response_zod,
                            status,
                            description: description(),
                            domain_error: (domain_errors.len() == 1)
                                .then(|| domain_errors[0].clone()),
                            domain_errors: (!domain_errors.is_empty()).then_some(domain_errors),
                        });
                    }
                } else if let Some(status) =
                    status.filter(|status| status_code != "default" && !is_success(*status))
                {
                    endpoint.errors.push(EndpointError {
                        zod_schema: "z.void()".into(),
                        status,
                        description: description(),
                        domain_error: None,
                        domain_errors: None,
                    });
                }
            }
        }
        if endpoint.response.is_empty() {
            endpoint.response = default_response();
        }
        let success_status_codes: Vec<&str> = operation
            .get("responses")
            .and_then(Value::as_object)
            .into_iter()
            .flat_map(|responses| responses.keys())
            .filter(|status_code| status_code.parse::<u16>().is_ok_and(is_success))
            .map(String::as_str)
            .collect();
        if success_status_codes.len() > 1 {
            let message = format!(
                "Operation {} has multiple success HTTP status codes: {}",
                operation_descriptor(operation, &endpoint),
                success_status_codes
                    .iter()
                    .map(|status_code| describe_status_code(status_code))
                    .collect::<Vec<_>>()
                    .join(", ")
            );
            endpoint.validation_errors.push(ValidationError::new(
                "multiple-success-status-codes",
                message,
            ));
        }
        let (acl, missing_conditions) = self.endpoint_acl(operation, &endpoint);
        endpoint.acl = acl;
        for name in missing_conditions {
            let message = format!(
                "Condition property {name} is not found in parameters or body in operation {}",
                operation_descriptor(operation, &endpoint)
            );
            endpoint.validation_errors.push(ValidationError::new(
                "missing-acl-condition-property",
                message,
            ));
        }
        let requires_authorization = operation
            .get("security")
            .and_then(Value::as_array)
            .and_then(|security| security.first())
            .and_then(|requirement| requirement.get("Authorization"))
            .is_some_and(is_truthy);
        for (required, status_code) in [
            (requires_authorization, "401"),
            (endpoint.first_acl().is_some(), "403"),
        ] {
            if required
                && !endpoint
                    .response_status_codes
                    .iter()
                    .any(|code| code == status_code)
            {
                let message = format!(
                    "Missing HTTP status code {} in operation {}",
                    describe_status_code(status_code),
                    operation_descriptor(operation, &endpoint)
                );
                endpoint
                    .validation_errors
                    .push(ValidationError::new("missing-status-code", message));
            }
        }
        Ok(endpoint)
    }

    /// The endpoint's `x-acl` rules, and the condition names no parameter or body property types.
    fn endpoint_acl(
        &self,
        operation: &Map<String, Value>,
        endpoint: &Endpoint<'_>,
    ) -> (Option<Vec<EndpointAcl>>, Vec<String>) {
        let mut missing = Vec::new();
        let Some(acl) = operation.get("x-acl").and_then(Value::as_array) else {
            return (None, missing);
        };
        if acl.is_empty() {
            return (None, missing);
        }
        let rules = acl
            .iter()
            .map(|item| {
                let mut rule = item.as_object().cloned().unwrap_or_default();
                // Derived below; a document value would serialize twice.
                rule.shift_remove("conditionsTypes");
                let mut conditions_types = Vec::new();
                if let Some(conditions) = item.get("conditions").and_then(Value::as_object) {
                    for name in conditions.keys() {
                        match self.acl_condition(name, acl, endpoint) {
                            Some(info) => conditions_types.push(info),
                            None => missing.push(name.clone()),
                        }
                    }
                }
                EndpointAcl {
                    rule,
                    conditions_types,
                }
            })
            .collect();
        (Some(rules), missing)
    }

    fn find_property_schema<'b>(
        &'b self,
        schema: &'b Value,
        key: &str,
    ) -> Option<(&'b Value, bool)> {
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
        endpoint: &Endpoint<'_>,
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
                .find(|parameter| segments.first().copied() == Some(parameter.name.as_str()))
        };
        if let Some(parameter) = matched_param {
            let parameter_object = parameter.parameter_object.as_deref();
            required = parameter_object
                .and_then(|object| object.get("required"))
                .and_then(Value::as_bool);
            schema = parameter_object.and_then(|object| object.get("schema"));
            info = Some(format!(
                "{} {} parameter",
                parameter.name,
                parameter.kind.lowercase()
            ));
            param_name = Some(crate::render::variable_name(&parameter.name));
            nested_path = segments
                .iter()
                .skip(index + 1)
                .map(|seg| (*seg).to_string())
                .collect();
            index += 1;
        } else if let Some(body) = parameters
            .iter()
            .find(|parameter| parameter.body_object.is_some())
        {
            let body_object = body.body_object.as_deref()?;
            let content = body_object.get("content")?.as_object()?;
            let (_, media) = content.iter().find(|(name, _)| is_parameter_media(name))?;
            schema = media.get("schema");
            required = body_object.get("required").and_then(Value::as_bool);
            info = Some(format!(
                "{} data",
                if endpoint.is_get() {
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
            param_name = Some(crate::render::variable_name(&body.name));
            nested_path = segments
                .iter()
                .skip(index)
                .map(|seg| (*seg).to_string())
                .collect();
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
        let mut condition = AclCondition {
            name: name.into(),
            zod_schema_name: None,
            schema_type: None,
            required,
            info,
            param_name: None,
            nested_path: None,
        };
        if let Some(reference) = leaf_schema.get("$ref").and_then(Value::as_str) {
            condition.zod_schema_name = Some(schema_name(
                reference.rsplit('/').next().unwrap_or_default(),
                &self.options.schema_suffix,
            ));
        } else {
            // A type array keeps its first non-null member; anything else is `unknown`.
            let resolved_type = leaf_schema
                .get("type")
                .and_then(|schema_type| {
                    schema_type
                        .as_str()
                        .filter(|ty| !ty.is_empty())
                        .or_else(|| {
                            schema_type.as_array().and_then(|items| {
                                items
                                    .iter()
                                    .filter_map(Value::as_str)
                                    .find(|ty| *ty != "null")
                            })
                        })
                })
                .unwrap_or("unknown");
            condition.schema_type = Some(Value::String(resolved_type.into()));
        }
        if let Some(param_name) = param_name {
            if !nested_path.is_empty() || param_name != crate::render::variable_name(name) {
                condition.param_name = Some(param_name);
                condition.nested_path = Some(nested_path);
            }
        }
        Some(condition)
    }

    fn body_parameter<E: Effects<'a>>(
        &self,
        raw_body: &'a Value,
        indexed: &IndexedOperation<'_>,
        unique_name: bool,
        effects: &E,
    ) -> Result<Option<(EndpointParameter<'a>, String)>, String> {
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
            effects.set_generated_object(&resolved, Cow::Borrowed(actual));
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
        let parameter = EndpointParameter {
            name: "data".into(),
            kind: ParameterKind::Body,
            description: body_obj
                .get("description")
                .and_then(Value::as_str)
                .map(str::to_string),
            zod_schema: zod,
            body_object: Some(Cow::Borrowed(body)),
            parameter_object: None,
            parameter_sorting_enum_schema_name: None,
            resolved_schema_type: None,
        };
        Ok(Some((parameter, media_type.clone())))
    }

    fn merged_parameters(&self, indexed: &IndexedOperation<'a>) -> Vec<&'a Value> {
        let mut values: Vec<(String, &Value)> = Vec::new();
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

    fn parameter<E: Effects<'a>>(
        &self,
        raw: &'a Value,
        indexed: &IndexedOperation<'_>,
        unique_name: bool,
        effects: &E,
    ) -> Result<Option<EndpointParameter<'a>>, String> {
        let param = self.resolve(raw).unwrap_or(raw);
        let Some(obj) = param.as_object() else {
            return Ok(None);
        };
        let location = obj.get("in").and_then(Value::as_str).unwrap_or_default();
        if !matches!(location, "query" | "header" | "path") {
            return Ok(None);
        };
        let name = obj.get("name").and_then(Value::as_str).unwrap_or_default();
        let schema = if let Some(content) = obj.get("content").and_then(Value::as_object) {
            let (_, media) = content
                .iter()
                .find(|(key, _)| is_parameter_media(key))
                .ok_or_else(|| format!("Unsupported media type for param {name}"))?;
            media.get("schema").unwrap_or(media)
        } else {
            obj.get("schema").unwrap_or(&Value::Null)
        };
        let document_schema = schema;
        let mut described_schema;
        let schema = if self.options.with_description {
            described_schema = schema.clone();
            if let Some(object) = described_schema.as_object_mut() {
                object.insert(
                    "description".into(),
                    Value::String(
                        obj.get("description")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .trim()
                            .to_string(),
                    ),
                );
            }
            &described_schema
        } else {
            schema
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
        let fallback = snake_to_camel(&format!("{op}_{name}Param"));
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
            // `actual` is the document's schema unless it is the local copy carrying the
            // parameter's description.
            let object = match self.resolve(schema) {
                Some(target) => Cow::Borrowed(target),
                None if self.options.with_description => Cow::Owned(actual.clone()),
                None => Cow::Borrowed(document_schema),
            };
            effects.set_generated_object(&zod, object);
            effects.set_generated_dependencies(
                &zod,
                self.generated_dependency_names_from_references(&references),
            );
        }
        let mut result = EndpointParameter {
            name: if location == "path" {
                path_param_name(name)
            } else {
                name.into()
            },
            kind: match location {
                "header" => ParameterKind::Header,
                "query" => ParameterKind::Query,
                _ => ParameterKind::Path,
            },
            description: None,
            zod_schema: zod,
            body_object: None,
            parameter_object: Some(Cow::Borrowed(param)),
            parameter_sorting_enum_schema_name: None,
            resolved_schema_type: None,
        };
        if let Some(enum_names) = obj
            .get("x-enumNames")
            .or_else(|| schema.get("x-enumNames"))
            .and_then(Value::as_array)
            .filter(|_| is_string_like(actual))
        {
            let enum_name = schema_name(
                &fallback,
                &format!("{}{}", self.options.enum_suffix, self.options.schema_suffix),
            );
            result.parameter_sorting_enum_schema_name = Some(enum_name.clone());
            let enum_code = format!(
                "z.enum([{}])",
                enum_names
                    .iter()
                    .filter_map(Value::as_str)
                    .map(crate::zod::string_literal)
                    .collect::<Vec<_>>()
                    .join(", ")
            );
            effects.set_generated_schema(enum_name, enum_code, &indexed.tag);
        }
        Ok(Some(result))
    }

    fn resolve(&self, value: &Value) -> Option<&'a Value> {
        let reference = value.get("$ref")?.as_str()?;
        reference.strip_prefix('#')?;
        self.resolver.resolve_ref(reference)
    }

    fn collect_domain_errors<'b>(
        &'b self,
        schema: &'b Value,
        seen: &mut HashSet<usize>,
        out: &mut Vec<DomainError>,
    ) {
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
            current.get("x-domain-error-domain").and_then(Value::as_str),
            current
                .pointer("/properties/code/enum/0")
                .filter(|value| value.is_number() || value.is_string()),
        ) {
            if current
                .pointer("/properties/code/enum")
                .and_then(Value::as_array)
                .is_some_and(|values| values.len() == 1)
            {
                out.push(DomainError {
                    domain: domain.into(),
                    code: code.clone(),
                    name: current
                        .get("x-domain-error-name")
                        .and_then(Value::as_str)
                        .map(str::to_string),
                });
            }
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

    fn register_reference_schema<E: Effects<'a>>(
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

impl<'a> Apply<'_, 'a> {
    fn replay(&self, effect: Effect<'a>) -> Result<(), String> {
        match effect {
            Effect::Reference(reference, tag) => self.register_reference(&reference, &tag)?,
            Effect::Usage(reference, tag) => self.register_reference_usage(&reference, &tag),
            Effect::Schema(name, code, tag) => self.set_generated_schema(name, code, &tag),
            Effect::Object(name, schema) => self.set_generated_object(&name, schema),
            Effect::Dependencies(name, dependencies) => {
                self.set_generated_dependencies(&name, dependencies)
            }
        }
        Ok(())
    }

    fn set_generated_dependencies(&self, name: &str, dependencies: Vec<String>) {
        self.state.generated_dependencies.borrow_mut().insert(
            name.to_string(),
            Value::Array(dependencies.into_iter().map(Value::String).collect()),
        );
    }

    fn set_generated_object(&self, name: &str, schema: Cow<'a, Value>) {
        self.state
            .generated_objects
            .borrow_mut()
            .entry(name.to_string())
            .or_insert_with(|| schema.into_owned());
    }

    fn set_generated_schema(&self, name: String, code: String, tag: &str) {
        self.state
            .generated_schemas
            .borrow_mut()
            .insert(name.clone(), Value::String(code));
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
        if self.is_registered(reference, tag) {
            return;
        }
        self.state
            .runtime_tags
            .write()
            .unwrap()
            .entry(reference.to_string())
            .or_default()
            .insert(tag.to_string());
        self.state
            .first_tags
            .borrow_mut()
            .entry(reference.to_string())
            .or_insert_with(|| tag.to_string());
    }

    /// Whether `tag` already uses `reference` and its first tag is recorded, in which case
    /// registering it again changes nothing. Most registrations are repeats; skip their allocations.
    fn is_registered(&self, reference: &str, tag: &str) -> bool {
        self.state.first_tags.borrow().contains_key(reference)
            && self
                .state
                .runtime_tags
                .read()
                .unwrap()
                .get(reference)
                .is_some_and(|tags| tags.contains(tag))
    }

    fn register_reference(&self, reference: &str, tag: &str) -> Result<(), String> {
        if reference.starts_with("#/") && self.is_registered(reference, tag) {
            return Ok(());
        }
        let reference = if reference.starts_with("#/") {
            reference.to_string()
        } else {
            format!(
                "#/{}",
                reference.trim_start_matches('#').trim_start_matches('/')
            )
        };
        let effective_tag = tag;
        self.state
            .runtime_tags
            .write()
            .unwrap()
            .entry(reference.clone())
            .or_default()
            .insert(effective_tag.to_string());
        let first_use = {
            let mut first_tags = self.state.first_tags.borrow_mut();
            if first_tags.contains_key(&reference) {
                false
            } else {
                first_tags.insert(reference.clone(), effective_tag.to_string());
                true
            }
        };
        if !first_use
            || !self
                .state
                .registering
                .borrow_mut()
                .insert(reference.clone())
        {
            return Ok(());
        }
        if let Some(actual) = self.context.resolver.resolve_ref(&reference) {
            let mut refs = Vec::new();
            let mut seen = HashSet::default();
            collect_compiled_reference_order(actual, &mut refs, &mut seen);
            for child in refs {
                self.register_reference(&child, effective_tag)?;
            }
            if actual.get("enum").is_some() {
                let name = schema_name(
                    reference.rsplit('/').next().unwrap_or_default(),
                    &self.context.options.schema_suffix,
                );
                let (_, code) = self
                    .context
                    .compiler
                    .compile_reference_for_tag(&reference, effective_tag)?;
                self.set_generated_schema(name, code, effective_tag);
            }
        }
        if self
            .context
            .resolver
            .deep_dependencies
            .get(&reference)
            .is_some_and(|dependencies| dependencies.contains(&reference))
        {
            let name = schema_name(
                reference.rsplit('/').next().unwrap_or_default(),
                &self.context.options.schema_suffix,
            );
            let (_, code) = self
                .context
                .compiler
                .compile_reference_for_tag(&reference, effective_tag)?;
            self.set_generated_schema(name, code, effective_tag);
        }
        self.state.registering.borrow_mut().remove(&reference);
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
    fn of(object: &'v Map<String, Value>) -> Self {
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
            object.insert("$ref".into(), Value::String(reference));
            Value::Object(Box::new(object))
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
/// Adds a string parameter for each `:name` in the path no parameter declares; returns their names.
fn add_missing_path_parameters(
    path: &str,
    parameters: &mut Vec<EndpointParameter<'_>>,
) -> Vec<String> {
    let names: HashSet<String> = parameters.iter().map(|p| p.name.clone()).collect();
    let mut missing = Vec::new();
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
            missing.push(name.to_string());
            parameters.push(EndpointParameter {
                name: name.into(),
                kind: ParameterKind::Path,
                description: None,
                zod_schema: "z.string()".into(),
                body_object: None,
                parameter_object: Some(Cow::Owned(crate::json!({"name":name,"required":true,"in":"path","schema":{"type":"string"}}))),
                parameter_sorting_enum_schema_name: None,
                resolved_schema_type: None,
            });
        }
        index = end;
    }
    missing
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::json;

    #[test]
    fn operation_ids_are_valid_when_camel_case_leaves_them_unchanged() {
        for (operation_id, expected) in [
            ("listItems", "listItems"),
            ("list_items$", "list_items$"),
            ("list-items", "listItems"),
            ("list--items", "listItems"),
            ("list items-", "listItems"),
            ("a-$b", "a$b"),
            ("1list", "list"),
            ("-list", "list"),
            ("Items.list", "ItemsList"),
        ] {
            assert_eq!(
                invalid_variable_name_characters_to_camel(operation_id),
                expected
            );
        }
    }

    #[test]
    fn status_codes_are_described_with_their_reason() {
        assert_eq!(describe_status_code("204"), "204 (No Content)");
        assert_eq!(describe_status_code("299"), "299 (undefined)");
    }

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
            json!({ "modelsInModules": true, "tsNamespaces": true }),
            json!({ "modelsInCommon": true }),
            json!({ "tsNamespaces": false }),
            json!({ "splitByTags": false }),
        ] {
            let options: GenerateOptions = crate::json::from_value(layout.clone()).unwrap();
            let resolver = Resolver::new(&document, &options).unwrap();
            let sequential = EndpointExtractor::new(&document, &options, &resolver);
            let parallel = EndpointExtractor::new(&document, &options, &resolver);
            assert!(!parallel.context.ownership_shapes_code(), "{layout}");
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
}
