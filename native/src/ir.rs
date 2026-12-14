use compact_str::CompactString;

use crate::json::{Map, Number, Value};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ParamKind {
    Body,
    Path,
    Query,
    Header,
}

impl ParamKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Body => "Body",
            Self::Path => "Path",
            Self::Query => "Query",
            Self::Header => "Header",
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub enum DomainErrorCode {
    String(CompactString),
    Number(Number),
}

impl DomainErrorCode {
    pub fn from_value(value: &Value) -> Option<Self> {
        match value {
            Value::String(s) => Some(Self::String(s.clone())),
            Value::Number(n) => Some(Self::Number(n.clone())),
            _ => None,
        }
    }

    pub fn to_value(&self) -> Value {
        match self {
            Self::String(s) => Value::String(s.clone()),
            Self::Number(n) => Value::Number(n.clone()),
        }
    }

    pub fn as_str(&self) -> Option<&str> {
        match self {
            Self::String(s) => Some(s.as_str()),
            Self::Number(_) => None,
        }
    }

    pub fn as_f64(&self) -> Option<f64> {
        match self {
            Self::Number(n) => n.as_f64(),
            Self::String(_) => None,
        }
    }

    pub fn is_number(&self) -> bool {
        matches!(self, Self::Number(_))
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct DomainError {
    pub domain: CompactString,
    pub code: DomainErrorCode,
    pub name: Option<CompactString>,
}

impl DomainError {
    pub fn to_value(&self) -> Value {
        let mut map = Map::new();
        map.insert("domain".into(), Value::String(self.domain.clone()));
        map.insert("code".into(), self.code.to_value());
        if let Some(name) = &self.name {
            map.insert("name".into(), Value::String(name.clone()));
        }
        Value::Object(map)
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct EndpointError<'a> {
    pub zod_schema: String,
    pub status: u16,
    pub description: Option<&'a Value>,
    pub domain_error: Option<DomainError>,
    pub domain_errors: Vec<DomainError>,
}

impl EndpointError<'_> {
    pub fn to_value(&self) -> Value {
        let mut map = Map::new();
        map.insert("zodSchema".into(), Value::from(self.zod_schema.as_str()));
        map.insert("status".into(), Value::Number(Number::from(self.status)));
        if let Some(description) = self.description {
            map.insert("description".into(), description.clone());
        }
        if let Some(domain_error) = &self.domain_error {
            map.insert("domainError".into(), domain_error.to_value());
        }
        if !self.domain_errors.is_empty() {
            map.insert(
                "domainErrors".into(),
                Value::Array(self.domain_errors.iter().map(DomainError::to_value).collect()),
            );
        }
        Value::Object(map)
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct EndpointParam<'a> {
    pub name: CompactString,
    pub kind: ParamKind,
    pub required: bool,
    pub description: Option<&'a Value>,
    pub zod_schema: String,
    pub body_object: Option<&'a Value>,
    pub parameter_object: Option<&'a Value>,
    /// True for synthesized `:param` path parameters missing from OpenAPI `parameters`.
    pub synthesized_path_param: bool,
    pub schema_ref: Option<&'a str>,
    pub schema_type: Option<&'a Value>,
    /// Populated before rendering by `render::resolve_parameter_types` when `schema_ref` resolves.
    pub resolved_schema_type: Option<Value>,
    pub sorting_enum_schema_name: Option<String>,
}

impl Default for EndpointParam<'_> {
    fn default() -> Self {
        Self {
            name: CompactString::default(),
            kind: ParamKind::Query,
            required: false,
            description: None,
            zod_schema: String::new(),
            body_object: None,
            parameter_object: None,
            synthesized_path_param: false,
            schema_ref: None,
            schema_type: None,
            resolved_schema_type: None,
            sorting_enum_schema_name: None,
        }
    }
}

impl EndpointParam<'_> {
    pub fn to_value(&self) -> Value {
        let mut map = Map::new();
        map.insert("name".into(), Value::String(self.name.clone()));
        map.insert("type".into(), Value::String(self.kind.as_str().into()));
        if let Some(description) = self.description {
            map.insert("description".into(), description.clone());
        }
        map.insert("zodSchema".into(), Value::from(self.zod_schema.as_str()));
        if let Some(body) = self.body_object {
            map.insert("bodyObject".into(), body.clone());
        }
        if let Some(parameter) = self.parameter_object {
            map.insert("parameterObject".into(), parameter.clone());
        } else if self.synthesized_path_param {
            map.insert(
                "parameterObject".into(),
                crate::json!({
                    "name": self.name.as_str(),
                    "required": true,
                    "in": "path",
                    "schema": { "type": "string" }
                }),
            );
        }
        if let Some(enum_name) = &self.sorting_enum_schema_name {
            map.insert(
                "parameterSortingEnumSchemaName".into(),
                Value::from(enum_name.as_str()),
            );
        }
        Value::Object(map)
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct AclCondition {
    pub name: CompactString,
    pub zod_schema_name: Option<String>,
    pub schema_type: Option<String>,
    pub required: Option<bool>,
    pub info: Option<String>,
    pub param_name: Option<String>,
    pub nested_path: Vec<String>,
}

impl AclCondition {
    pub fn to_value(&self) -> Value {
        let mut map = Map::new();
        map.insert("name".into(), Value::String(self.name.clone()));
        if let Some(schema) = &self.zod_schema_name {
            map.insert("zodSchemaName".into(), Value::from(schema.as_str()));
        } else if let Some(ty) = &self.schema_type {
            map.insert("type".into(), Value::String(ty.as_str().into()));
        }
        if let Some(required) = self.required {
            map.insert("required".into(), Value::Bool(required));
        }
        if let Some(info) = &self.info {
            map.insert("info".into(), Value::from(info.as_str()));
        }
        if let Some(param_name) = &self.param_name {
            map.insert("paramName".into(), Value::from(param_name.as_str()));
            map.insert(
                "nestedPath".into(),
                Value::Array(
                    self.nested_path
                        .iter()
                        .map(|seg| Value::from(seg.as_str()))
                        .collect(),
                ),
            );
        }
        Value::Object(map)
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct EndpointAcl<'a> {
    pub raw: Option<&'a Map>,
    pub action: Option<CompactString>,
    pub subject: Option<CompactString>,
    pub has_conditions: bool,
    pub conditions_types: Vec<AclCondition>,
}

impl EndpointAcl<'_> {
    pub fn to_value(&self) -> Value {
        let mut map = self.raw.cloned().unwrap_or_else(|| {
            let mut m = Map::new();
            if let Some(action) = &self.action {
                m.insert("action".into(), Value::String(action.clone()));
            }
            if let Some(subject) = &self.subject {
                m.insert("subject".into(), Value::String(subject.clone()));
            }
            m
        });
        map.insert(
            "conditionsTypes".into(),
            Value::Array(
                self.conditions_types
                    .iter()
                    .map(AclCondition::to_value)
                    .collect(),
            ),
        );
        Value::Object(map)
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct Endpoint<'a> {
    pub method: CompactString,
    pub path: String,
    pub operation_name: CompactString,
    pub description: Option<&'a Value>,
    pub summary: Option<&'a Value>,
    pub tags: Vec<CompactString>,
    pub has_tags_field: bool,
    pub request_format: CompactString,
    pub parameters: Vec<EndpointParam<'a>>,
    pub response_format: Option<CompactString>,
    pub response: String,
    pub errors: Vec<EndpointError<'a>>,
    pub response_status_codes: Vec<CompactString>,
    pub media_upload: bool,
    pub media_download: bool,
    pub response_object: Option<&'a Value>,
    pub response_description: Option<&'a Value>,
    pub acl: Vec<EndpointAcl<'a>>,
    pub has_acl: bool,
    /// Transient flag set during query rendering when `infiniteQueries` matches cursor pagination.
    pub cursor_paginated: bool,
}

impl Default for Endpoint<'_> {
    fn default() -> Self {
        Self {
            method: CompactString::default(),
            path: String::new(),
            operation_name: CompactString::default(),
            description: None,
            summary: None,
            tags: Vec::new(),
            has_tags_field: false,
            request_format: CompactString::from("application/json"),
            parameters: Vec::new(),
            response_format: None,
            response: String::new(),
            errors: Vec::new(),
            response_status_codes: Vec::new(),
            media_upload: false,
            media_download: false,
            response_object: None,
            response_description: None,
            acl: Vec::new(),
            has_acl: false,
            cursor_paginated: false,
        }
    }
}

impl Endpoint<'_> {
    pub fn first_tag(&self) -> Option<&str> {
        self.tags.first().map(CompactString::as_str)
    }

    pub fn acl_conditions(&self) -> &[AclCondition] {
        self.acl
            .first()
            .map(|entry| entry.conditions_types.as_slice())
            .unwrap_or(&[])
    }

    pub fn first_acl_has_conditions(&self) -> bool {
        self.acl.first().is_some_and(|entry| entry.has_conditions)
    }

    pub fn to_value(&self) -> Value {
        let mut map = Map::new();
        map.insert("method".into(), Value::String(self.method.clone()));
        map.insert("path".into(), Value::from(self.path.as_str()));
        map.insert(
            "operationName".into(),
            Value::String(self.operation_name.clone()),
        );
        if let Some(description) = self.description {
            map.insert("description".into(), description.clone());
        }
        if let Some(summary) = self.summary {
            map.insert("summary".into(), summary.clone());
        }
        if self.has_tags_field {
            map.insert(
                "tags".into(),
                Value::Array(self.tags.iter().cloned().map(Value::String).collect()),
            );
        }
        map.insert(
            "requestFormat".into(),
            Value::String(self.request_format.clone()),
        );
        map.insert(
            "parameters".into(),
            Value::Array(
                self.parameters
                    .iter()
                    .map(EndpointParam::to_value)
                    .collect(),
            ),
        );
        map.insert("response".into(), Value::from(self.response.as_str()));
        map.insert(
            "errors".into(),
            Value::Array(self.errors.iter().map(EndpointError::to_value).collect()),
        );
        map.insert(
            "responseStatusCodes".into(),
            Value::Array(
                self.response_status_codes
                    .iter()
                    .cloned()
                    .map(Value::String)
                    .collect(),
            ),
        );
        map.insert("mediaUpload".into(), Value::Bool(self.media_upload));
        map.insert("mediaDownload".into(), Value::Bool(self.media_download));
        if let Some(response_format) = &self.response_format {
            map.insert(
                "responseFormat".into(),
                Value::String(response_format.clone()),
            );
        }
        if let Some(response_object) = self.response_object {
            map.insert("responseObject".into(), response_object.clone());
        }
        if let Some(response_description) = self.response_description {
            map.insert("responseDescription".into(), response_description.clone());
        }
        if self.has_acl {
            map.insert(
                "acl".into(),
                Value::Array(self.acl.iter().map(EndpointAcl::to_value).collect()),
            );
        }
        Value::Object(map)
    }
}
