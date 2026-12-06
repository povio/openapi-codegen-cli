use serde::Deserialize;

#[derive(Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GenerateConfig {
    #[serde(default)]
    pub output_file_name_suffix: String,
    #[serde(default)]
    pub namespace_suffix: String,
}

#[derive(Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GenerateConfigs {
    #[serde(default)]
    pub models: Option<GenerateConfig>,
    #[serde(default)]
    pub endpoints: Option<GenerateConfig>,
    #[serde(default)]
    pub queries: Option<GenerateConfig>,
    #[serde(default)]
    pub acl: Option<GenerateConfig>,
}

impl GenerateConfigs {
    #[inline]
    pub fn get(&self, kind: &str) -> Option<&GenerateConfig> {
        match kind {
            "models" => self.models.as_ref(),
            "endpoints" => self.endpoints.as_ref(),
            "queries" => self.queries.as_ref(),
            "acl" => self.acl.as_ref(),
            _ => None,
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum ImportPath {
    #[default]
    Ts,
    Relative,
    Absolute,
}

impl<'de> Deserialize<'de> for ImportPath {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let value = String::deserialize(deserializer)?;
        Ok(match value.as_str() {
            "relative" => Self::Relative,
            "absolute" => Self::Absolute,
            _ => Self::Ts,
        })
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum RestClient {
    #[default]
    Axios,
    Native,
}

impl<'de> Deserialize<'de> for RestClient {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let value = String::deserialize(deserializer)?;
        Ok(match value.as_str() {
            "native" => Self::Native,
            _ => Self::Axios,
        })
    }
}

#[derive(Clone, Debug, Default)]
pub enum MutationScope {
    #[default]
    Disabled,
    All,
    Include(Vec<String>),
    Exclude(Vec<String>),
}

impl<'de> Deserialize<'de> for MutationScope {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let value = crate::json::Value::deserialize(deserializer)?;
        Ok(match value {
            crate::json::Value::Bool(true) => Self::All,
            crate::json::Value::Object(object) => {
                if let Some(include) = object.get("include").and_then(crate::json::Value::as_array)
                {
                    Self::Include(
                        include
                            .iter()
                            .filter_map(crate::json::Value::as_str)
                            .map(str::to_string)
                            .collect(),
                    )
                } else if let Some(exclude) =
                    object.get("exclude").and_then(crate::json::Value::as_array)
                {
                    Self::Exclude(
                        exclude
                            .iter()
                            .filter_map(crate::json::Value::as_str)
                            .map(str::to_string)
                            .collect(),
                    )
                } else {
                    Self::Disabled
                }
            }
            _ => Self::Disabled,
        })
    }
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InfiniteQueryResponseParamNames {
    #[serde(default = "default_page")]
    pub page: String,
    #[serde(default = "default_total_items")]
    pub total_items: String,
    #[serde(default = "default_limit")]
    pub limit: String,
    /// String response field holding the cursor of the next page of cursor paginated endpoints.
    #[serde(default = "default_next_cursor")]
    pub next_cursor: String,
}

impl Default for InfiniteQueryResponseParamNames {
    fn default() -> Self {
        Self {
            page: default_page(),
            total_items: default_total_items(),
            limit: default_limit(),
            next_cursor: default_next_cursor(),
        }
    }
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InfiniteQueryParamNames {
    #[serde(default = "default_page")]
    pub page: String,
    /// String query parameter of cursor paginated GET endpoints; empty disables cursor pagination.
    #[serde(default = "default_cursor")]
    pub cursor: String,
}

impl Default for InfiniteQueryParamNames {
    fn default() -> Self {
        Self {
            page: default_page(),
            cursor: default_cursor(),
        }
    }
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GenerateOptions {
    #[serde(default)]
    pub compile_schemas: bool,
    #[serde(default)]
    pub lazy_schemas: bool,
    #[serde(default)]
    pub generate_js_doc: bool,
    #[serde(default = "default_true")]
    pub split_by_tags: bool,
    #[serde(default = "default_tag")]
    pub default_tag: String,
    #[serde(default)]
    pub include_tags: Vec<String>,
    #[serde(default)]
    pub exclude_tags: Vec<String>,
    #[serde(default)]
    pub exclude_path_regex: String,
    #[serde(default)]
    pub with_deprecated_endpoints: bool,
    #[serde(default = "default_true")]
    pub ts_namespaces: bool,
    #[serde(default)]
    pub tree_shakeable_namespaces: bool,
    #[serde(default = "default_remove_prefix")]
    pub remove_operation_prefix_ending_with: String,
    #[serde(default = "default_schema_suffix")]
    pub schema_suffix: String,
    #[serde(default)]
    pub models_in_common: bool,
    #[serde(default)]
    pub models_in_modules: bool,
    #[serde(default)]
    pub with_implicit_required_props: bool,
    #[serde(default = "default_true")]
    pub with_default_values: bool,
    #[serde(default)]
    pub with_description: bool,
    #[serde(default)]
    pub all_readonly: bool,
    #[serde(default = "default_true")]
    pub extract_enums: bool,
    #[serde(default)]
    pub replace_optional_with_nullish: bool,
    #[serde(default = "default_true")]
    pub exclude_redundant_zod_schemas: bool,
    #[serde(default)]
    pub include_schemas: Vec<String>,
    #[serde(default = "default_enum_suffix")]
    pub enum_suffix: String,
    #[serde(default)]
    pub base_url: String,
    #[serde(default)]
    pub output: String,
    #[serde(default)]
    pub ts_path: String,
    #[serde(default)]
    pub import_path: ImportPath,
    #[serde(default)]
    pub configs: GenerateConfigs,
    #[serde(default)]
    pub rest_client_import_path: String,
    #[serde(default)]
    pub rest_client: RestClient,
    #[serde(default = "default_zod_import_path")]
    pub zod_import_path: String,
    #[serde(default)]
    pub axios_request_config: bool,
    #[serde(default = "default_true")]
    pub parse_request_params: bool,
    #[serde(default)]
    pub inline_endpoints: bool,
    #[serde(default = "default_true")]
    pub acl: bool,
    #[serde(default)]
    pub native_compact: bool,
    #[serde(default)]
    pub models_only: bool,
    #[serde(default)]
    pub inline_endpoints_exclude_modules: Vec<String>,
    #[serde(default)]
    pub infinite_queries: bool,
    #[serde(default)]
    pub infinite_query_param_names: InfiniteQueryParamNames,
    #[serde(default)]
    pub infinite_query_response_param_names: InfiniteQueryResponseParamNames,
    #[serde(default = "default_true")]
    pub prefetch_queries: bool,
    #[serde(default = "default_true")]
    pub mutation_effects: bool,
    #[serde(default)]
    pub mutation_default_on_error: bool,
    #[serde(default)]
    pub query_types_import_path: String,
    #[serde(default = "default_query_import_path")]
    pub mutation_effects_import_path: String,
    #[serde(default = "default_true")]
    pub check_acl: bool,
    #[serde(default = "default_acl_import_path")]
    pub acl_check_import_path: String,
    #[serde(default)]
    pub workspace_context: Vec<String>,
    #[serde(default)]
    pub mutation_scope: MutationScope,
}

fn default_true() -> bool {
    true
}
fn default_tag() -> String {
    "Common".into()
}
fn default_remove_prefix() -> String {
    "Controller_".into()
}
fn default_schema_suffix() -> String {
    "Schema".into()
}
fn default_enum_suffix() -> String {
    "Enum".into()
}
fn default_page() -> String {
    "page".into()
}
fn default_total_items() -> String {
    "totalItems".into()
}
fn default_limit() -> String {
    "limit".into()
}
fn default_cursor() -> String {
    "cursor".into()
}
fn default_next_cursor() -> String {
    "nextCursor".into()
}
fn default_query_import_path() -> String {
    "@povio/openapi-codegen-cli/query".into()
}
fn default_acl_import_path() -> String {
    "@povio/openapi-codegen-cli/acl".into()
}
fn default_zod_import_path() -> String {
    "@povio/openapi-codegen-cli/zod".into()
}

#[cfg(test)]
mod runtime_import_tests {
    #[test]
    fn mutation_effects_default_uses_query_subpath() {
        let options: super::GenerateOptions = serde_json::from_str("{}").unwrap();
        assert_eq!(
            options.mutation_effects_import_path,
            "@povio/openapi-codegen-cli/query"
        );
    }
}
