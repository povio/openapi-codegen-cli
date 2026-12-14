use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GenerateConfig {
    #[serde(default)]
    pub output_file_name_suffix: String,
    #[serde(default)]
    pub namespace_suffix: String,
}

#[derive(Clone, Deserialize, Serialize)]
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

#[derive(Clone, Deserialize, Serialize)]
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

#[derive(Clone, Deserialize, Serialize)]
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
    #[serde(default = "default_output")]
    pub output: String,
    #[serde(default = "default_ts_path")]
    pub ts_path: String,
    #[serde(default = "default_import_path")]
    pub import_path: String,
    #[serde(default = "default_configs")]
    pub configs: BTreeMap<String, GenerateConfig>,
    #[serde(default)]
    pub rest_client_import_path: String,
    #[serde(default = "default_rest_client")]
    pub rest_client: String,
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
    #[serde(default = "default_query_import_path")]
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
    pub mutation_scope: crate::json::Value,
}

fn default_rest_client() -> String {
    "axios".into()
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
fn default_output() -> String {
    "output".into()
}
fn default_ts_path() -> String {
    "@/data".into()
}
fn default_import_path() -> String {
    "ts".into()
}
fn default_configs() -> BTreeMap<String, GenerateConfig> {
    BTreeMap::from([
        (
            "models".into(),
            GenerateConfig {
                output_file_name_suffix: "models".into(),
                namespace_suffix: "Models".into(),
            },
        ),
        (
            "endpoints".into(),
            GenerateConfig {
                output_file_name_suffix: "api".into(),
                namespace_suffix: "Api".into(),
            },
        ),
        (
            "queries".into(),
            GenerateConfig {
                output_file_name_suffix: "queries".into(),
                namespace_suffix: "Queries".into(),
            },
        ),
        (
            "acl".into(),
            GenerateConfig {
                output_file_name_suffix: "acl".into(),
                namespace_suffix: "Acl".into(),
            },
        ),
    ])
}
fn default_zod_import_path() -> String {
    "@povio/openapi-codegen-cli/zod".into()
}

impl GenerateOptions {
    pub fn normalize_and_validate(&mut self) -> Result<(), String> {
        if self.models_in_common && self.models_in_modules {
            return Err("modelsInCommon and modelsInModules cannot both be enabled".into());
        }
        if self.lazy_schemas && !self.ts_namespaces {
            return Err("lazySchemas requires tsNamespaces".into());
        }
        self.check_acl = self.acl && self.check_acl;
        let mut seen = std::collections::HashSet::new();
        self.workspace_context = self
            .workspace_context
            .iter()
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty() && seen.insert(value.clone()))
            .collect();
        Ok(())
    }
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
