import { OpenAPIV3 } from "openapi-types";

import type { SchemaResolver } from "@/native/getDataFromNativeOpenAPIDoc";

import { Endpoint } from "./endpoint";

export interface Import {
  defaultImport?: string;
  bindings: string[];
  typeBindings?: string[];
  from: string;
  typeOnly?: boolean;
}

export interface GenerateFile {
  fileName: string;
  extension: string;
}

export interface GenerateZodSchemaData {
  code: string;
  isCircular: boolean;
  isEnum: boolean;
  schemaObj?: OpenAPIV3.SchemaObject;
}

export enum GenerateType {
  Models = "models",
  Endpoints = "endpoints",
  Queries = "queries",
  Acl = "acl",
}

export type GenerateData = Map<
  string,
  {
    endpoints: Endpoint[];
    zodSchemas: Record<string, string>;
  }
>;

export interface GenerateTypeParams {
  resolver: SchemaResolver;
  data: GenerateData;
  tag: string;
}

export interface GenerateFileData {
  fileName: string;
  content: string;
}

export type GenerateFileFormatter = (file: GenerateFileData) => string | Promise<string>;

export type GenerateAfterWriteHook = (writtenPaths: string[]) => void | Promise<void>;
