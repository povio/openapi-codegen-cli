import { createHash } from "node:crypto";
import type { OpenAPIV3 } from "openapi-types";

export interface ZodToOpenApiContext {
  components: Record<string, OpenAPIV3.SchemaObject>;
  namedSchemas: Map<object, string>;
  nameInlineEnums: boolean;
  enumPrefix: string;
  inProgress: Set<object>;
}

type AnyRecord = Record<string, unknown>;

function getZodDef(schema: unknown): AnyRecord | undefined {
  if (!schema || typeof schema !== "object") return undefined;
  const record = schema as AnyRecord;
  if (record._def && typeof record._def === "object") {
    return record._def as AnyRecord;
  }
  if (record._zod && typeof record._zod === "object") {
    const zodInternal = record._zod as AnyRecord;
    if (zodInternal.def && typeof zodInternal.def === "object") {
      return zodInternal.def as AnyRecord;
    }
  }
  return undefined;
}

function getTypeName(def: AnyRecord): string {
  if (typeof def.typeName === "string") return def.typeName;
  if (typeof def.type === "string") {
    // Normalize Zod v4 lowercase def.type names to Zod v3 typeName equivalents
    const map: Record<string, string> = {
      string: "ZodString",
      number: "ZodNumber",
      int: "ZodNumber",
      boolean: "ZodBoolean",
      literal: "ZodLiteral",
      enum: "ZodEnum",
      array: "ZodArray",
      object: "ZodObject",
      record: "ZodRecord",
      tuple: "ZodTuple",
      union: "ZodUnion",
      intersection: "ZodIntersection",
      optional: "ZodOptional",
      nullable: "ZodNullable",
      default: "ZodDefault",
      pipe: "ZodPipeline",
      transform: "ZodEffects",
      any: "ZodAny",
      unknown: "ZodUnknown",
      never: "ZodNever",
      null: "ZodNull",
      date: "ZodDate",
      lazy: "ZodLazy",
    };
    return map[def.type] ?? def.type;
  }
  return "";
}

export function isZodSchema(value: unknown): boolean {
  return getZodDef(value) !== undefined;
}

export function unwrapZodSchema(schema: unknown): {
  inner: unknown;
  optional: boolean;
  nullable: boolean;
  defaultValue: unknown;
  hasDefault: boolean;
  description?: string;
} {
  let current = schema;
  let optional = false;
  let nullable = false;
  let defaultValue: unknown = undefined;
  let hasDefault = false;
  let description: string | undefined = undefined;

  const seen = new Set<unknown>();
  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    const def = getZodDef(current);
    if (!def) break;
    if (!description && typeof def.description === "string") {
      description = def.description;
    }
    const typeName = getTypeName(def);
    if (typeName === "ZodOptional") {
      optional = true;
      current = def.innerType;
      continue;
    }
    if (typeName === "ZodNullable") {
      nullable = true;
      current = def.innerType;
      continue;
    }
    if (typeName === "ZodDefault") {
      optional = true;
      hasDefault = true;
      defaultValue = typeof def.defaultValue === "function" ? (def.defaultValue as () => unknown)() : def.defaultValue;
      current = def.innerType;
      continue;
    }
    if (typeName === "ZodEffects") {
      current = def.schema;
      continue;
    }
    if (typeName === "ZodPipeline") {
      current = def.in ?? def.out;
      continue;
    }
    if (typeName === "ZodReadonly" || typeName === "ZodCatch" || typeName === "ZodBranded") {
      current = def.innerType ?? def.type;
      continue;
    }
    break;
  }

  return { inner: current, optional, nullable, defaultValue, hasDefault, description };
}

function registerNamedEnum(values: unknown[], ctx: ZodToOpenApiContext): OpenAPIV3.ReferenceObject {
  const digest = createHash("sha256").update(JSON.stringify(values)).digest("hex").slice(0, 12);
  const name = `${ctx.enumPrefix}${digest}`;
  if (!ctx.components[name]) {
    const first = values[0];
    const type = typeof first === "number" ? "number" : "string";
    ctx.components[name] = { type, enum: values };
  }
  return { $ref: `#/components/schemas/${name}` };
}

function applyStringChecks(def: AnyRecord, out: OpenAPIV3.SchemaObject) {
  const checks = Array.isArray(def.checks) ? (def.checks as AnyRecord[]) : [];
  for (const check of checks) {
    const kind = (check.kind ?? (check._zod as AnyRecord | undefined)?.def) as string | AnyRecord | undefined;
    if (typeof kind === "string") {
      switch (kind) {
        case "min":
          if (typeof check.value === "number") out.minLength = check.value;
          break;
        case "max":
          if (typeof check.value === "number") out.maxLength = check.value;
          break;
        case "length":
          if (typeof check.value === "number") {
            out.minLength = check.value;
            out.maxLength = check.value;
          }
          break;
        case "email":
          out.format = "email";
          break;
        case "uuid":
        case "guid":
          out.format = "uuid";
          break;
        case "url":
          out.format = "uri";
          break;
        case "datetime":
          out.format = "date-time";
          break;
        case "date":
          out.format = "date";
          break;
        case "regex":
          if (check.regex instanceof RegExp) out.pattern = check.regex.source;
          break;
      }
    }
  }
}

function applyNumberChecks(def: AnyRecord, out: OpenAPIV3.SchemaObject) {
  const checks = Array.isArray(def.checks) ? (def.checks as AnyRecord[]) : [];
  for (const check of checks) {
    const kind = check.kind;
    if (typeof kind === "string") {
      switch (kind) {
        case "int":
          out.type = "integer";
          break;
        case "min":
          if (typeof check.value === "number") {
            out.minimum = check.value;
            if (check.inclusive === false) out.exclusiveMinimum = true;
          }
          break;
        case "max":
          if (typeof check.value === "number") {
            out.maximum = check.value;
            if (check.inclusive === false) out.exclusiveMaximum = true;
          }
          break;
        case "multipleOf":
          if (typeof check.value === "number") out.multipleOf = check.value;
          break;
      }
    }
  }
}

function withMeta(
  schema: OpenAPIV3.SchemaObject | OpenAPIV3.ReferenceObject,
  meta: { nullable: boolean; hasDefault: boolean; defaultValue: unknown; description?: string },
): OpenAPIV3.SchemaObject | OpenAPIV3.ReferenceObject {
  if ("$ref" in schema) {
    if (!meta.nullable && !meta.hasDefault && !meta.description) {
      return schema;
    }
    // In OpenAPI 3.0, wrap $ref in allOf if nullable/default/description must be attached, or use nullable alongside allOf.
    const wrapped: OpenAPIV3.SchemaObject = { allOf: [schema] };
    if (meta.nullable) wrapped.nullable = true;
    if (meta.hasDefault && meta.defaultValue !== undefined) wrapped.default = meta.defaultValue;
    if (meta.description) wrapped.description = meta.description;
    return wrapped;
  }
  const copy = { ...schema };
  if (meta.nullable) copy.nullable = true;
  if (meta.hasDefault && meta.defaultValue !== undefined) copy.default = meta.defaultValue;
  if (meta.description && !copy.description) copy.description = meta.description;
  return copy;
}

export function convertZodToOpenApiSchema(
  schema: unknown,
  ctx: ZodToOpenApiContext,
): OpenAPIV3.SchemaObject | OpenAPIV3.ReferenceObject {
  if (!schema || typeof schema !== "object") {
    return {};
  }

  // If the exact schema object (before unwrapping) is registered as a named component, emit a $ref.
  const directName = ctx.namedSchemas.get(schema);
  if (directName) {
    if (!ctx.components[directName] && !ctx.inProgress.has(schema)) {
      ctx.inProgress.add(schema);
      const converted = convertZodToOpenApiInner(schema, ctx);
      ctx.inProgress.delete(schema);
      ctx.components[directName] = "$ref" in converted ? { allOf: [converted] } : converted;
    }
    return { $ref: `#/components/schemas/${directName}` };
  }

  const { inner, nullable, hasDefault, defaultValue, description } = unwrapZodSchema(schema);
  if (!inner || typeof inner !== "object") {
    return {};
  }

  // Also check if the unwrapped inner schema is registered as a named component.
  const innerName = ctx.namedSchemas.get(inner);
  if (innerName) {
    if (!ctx.components[innerName] && !ctx.inProgress.has(inner)) {
      ctx.inProgress.add(inner);
      const converted = convertZodToOpenApiInner(inner, ctx);
      ctx.inProgress.delete(inner);
      ctx.components[innerName] = "$ref" in converted ? { allOf: [converted] } : converted;
    }
    return withMeta({ $ref: `#/components/schemas/${innerName}` }, { nullable, hasDefault, defaultValue, description });
  }

  const converted = convertZodToOpenApiInner(inner, ctx);
  return withMeta(converted, { nullable, hasDefault, defaultValue, description });
}

function convertZodToOpenApiInner(
  schema: object,
  ctx: ZodToOpenApiContext,
): OpenAPIV3.SchemaObject | OpenAPIV3.ReferenceObject {
  const def = getZodDef(schema);
  if (!def) return {};

  const typeName = getTypeName(def);
  const baseDescription = typeof def.description === "string" ? def.description : undefined;

  switch (typeName) {
    case "ZodString": {
      const out: OpenAPIV3.SchemaObject = { type: "string" };
      applyStringChecks(def, out);
      if (baseDescription) out.description = baseDescription;
      return out;
    }
    case "ZodNumber": {
      const out: OpenAPIV3.SchemaObject = { type: "number" };
      applyNumberChecks(def, out);
      if (baseDescription) out.description = baseDescription;
      return out;
    }
    case "ZodBoolean": {
      return { type: "boolean", ...(baseDescription ? { description: baseDescription } : {}) };
    }
    case "ZodDate": {
      return { type: "string", format: "date-time", ...(baseDescription ? { description: baseDescription } : {}) };
    }
    case "ZodNull": {
      return { nullable: true };
    }
    case "ZodLiteral": {
      const val = def.value !== undefined ? def.value : Array.isArray(def.values) ? def.values[0] : undefined;
      if (val === null) return { nullable: true };
      const type = typeof val === "number" ? "number" : typeof val === "boolean" ? "boolean" : "string";
      return { type, enum: [val], ...(baseDescription ? { description: baseDescription } : {}) };
    }
    case "ZodEnum": {
      const values = Array.isArray(def.values)
        ? def.values
        : def.entries && typeof def.entries === "object"
          ? Object.values(def.entries as AnyRecord)
          : [];
      if (ctx.nameInlineEnums && values.length > 0) {
        return registerNamedEnum(values, ctx);
      }
      const first = values[0];
      const type = typeof first === "number" ? "number" : "string";
      return { type, enum: values, ...(baseDescription ? { description: baseDescription } : {}) };
    }
    case "ZodArray": {
      const itemSchema = def.type ?? def.element;
      const out: OpenAPIV3.ArraySchemaObject = {
        type: "array",
        items: convertZodToOpenApiSchema(itemSchema, ctx),
      };
      const minLength = (def.minLength as { value?: number } | undefined)?.value;
      const maxLength = (def.maxLength as { value?: number } | undefined)?.value;
      const exactLength = (def.exactLength as { value?: number } | undefined)?.value;
      if (typeof exactLength === "number") {
        out.minItems = exactLength;
        out.maxItems = exactLength;
      } else {
        if (typeof minLength === "number") out.minItems = minLength;
        if (typeof maxLength === "number") out.maxItems = maxLength;
      }
      if (baseDescription) out.description = baseDescription;
      return out;
    }
    case "ZodObject": {
      const rawShape =
        typeof def.shape === "function"
          ? (def.shape as () => AnyRecord)()
          : def.shape && typeof def.shape === "object"
            ? (def.shape as AnyRecord)
            : {};
      const properties: Record<string, OpenAPIV3.SchemaObject | OpenAPIV3.ReferenceObject> = {};
      const required: string[] = [];
      for (const [key, propSchema] of Object.entries(rawShape)) {
        const unwrapped = unwrapZodSchema(propSchema);
        if (!unwrapped.optional) {
          required.push(key);
        }
        properties[key] = convertZodToOpenApiSchema(propSchema, ctx);
      }
      const out: OpenAPIV3.SchemaObject = {
        type: "object",
        properties,
        ...(required.length > 0 ? { required } : {}),
      };
      if (def.catchall && getTypeName(getZodDef(def.catchall) ?? {}) !== "ZodNever") {
        out.additionalProperties = convertZodToOpenApiSchema(def.catchall, ctx);
      }
      if (baseDescription) out.description = baseDescription;
      return out;
    }
    case "ZodRecord": {
      const valueSchema = def.valueType ?? def.value;
      return {
        type: "object",
        additionalProperties: valueSchema ? convertZodToOpenApiSchema(valueSchema, ctx) : true,
        ...(baseDescription ? { description: baseDescription } : {}),
      };
    }
    case "ZodTuple": {
      const items = Array.isArray(def.items) ? def.items : [];
      const converted = items.map((item) => convertZodToOpenApiSchema(item, ctx));
      return {
        type: "array",
        items: converted.length === 1 ? converted[0] : { anyOf: converted },
        minItems: items.length,
        ...(def.rest ? {} : { maxItems: items.length }),
        ...(baseDescription ? { description: baseDescription } : {}),
      };
    }
    case "ZodUnion":
    case "ZodDiscriminatedUnion": {
      const options = Array.isArray(def.options) ? def.options : [];
      const nonNullOptions: unknown[] = [];
      let isNullable = false;
      for (const opt of options) {
        const optDef = getZodDef(opt);
        if (optDef && getTypeName(optDef) === "ZodNull") {
          isNullable = true;
        } else {
          nonNullOptions.push(opt);
        }
      }
      if (nonNullOptions.length === 1) {
        const single = convertZodToOpenApiSchema(nonNullOptions[0], ctx);
        return isNullable
          ? withMeta(single, {
              nullable: true,
              hasDefault: false,
              defaultValue: undefined,
              description: baseDescription,
            })
          : single;
      }
      return {
        anyOf: nonNullOptions.map((opt) => convertZodToOpenApiSchema(opt, ctx)),
        ...(isNullable ? { nullable: true } : {}),
        ...(baseDescription ? { description: baseDescription } : {}),
      };
    }
    case "ZodIntersection": {
      return {
        allOf: [convertZodToOpenApiSchema(def.left, ctx), convertZodToOpenApiSchema(def.right, ctx)],
        ...(baseDescription ? { description: baseDescription } : {}),
      };
    }
    case "ZodLazy": {
      if (typeof def.getter === "function") {
        if (ctx.inProgress.has(schema)) return {};
        ctx.inProgress.add(schema);
        const result = convertZodToOpenApiSchema((def.getter as () => unknown)(), ctx);
        ctx.inProgress.delete(schema);
        return result;
      }
      return {};
    }
    case "ZodOptional":
    case "ZodNullable":
    case "ZodDefault":
    case "ZodEffects":
    case "ZodPipeline": {
      return convertZodToOpenApiSchema(schema, ctx);
    }
    case "ZodNever": {
      return { not: {} };
    }
    case "ZodAny":
    case "ZodUnknown":
    default:
      return baseDescription ? { description: baseDescription } : {};
  }
}
