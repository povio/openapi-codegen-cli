import { createHash } from "node:crypto";

import { isZodSchema, unwrapZodSchema } from "./zodToOpenApi";

type AnyRecord = Record<string, unknown>;

const VALID_IDENT = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

function getZodDef(schema: unknown): AnyRecord | undefined {
  if (!schema || typeof schema !== "object") return undefined;
  const record = schema as AnyRecord;
  if (record._def && typeof record._def === "object") return record._def as AnyRecord;
  if (record._zod && typeof record._zod === "object") {
    const zInternal = record._zod as AnyRecord;
    if (zInternal.def && typeof zInternal.def === "object") return zInternal.def as AnyRecord;
  }
  return undefined;
}

function getTypeName(def: AnyRecord): string {
  if (typeof def.typeName === "string") return def.typeName;
  if (typeof def.type === "string") {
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

function propKey(key: string): string {
  return VALID_IDENT.test(key) ? key : JSON.stringify(key);
}

export interface EmittedNamedSchema {
  /** Base schema name without suffix (e.g. `ClientDto` or `RobodevEnum2bb059e9fcb8`). */
  baseName: string;
  /** Full exported schema variable name (e.g. `ClientDtoSchema`). */
  schemaName: string;
  /** Emitted Zod 4 expression string. */
  code: string;
  /** True when the schema is a `z.enum(...)` so an enum value export is also emitted. */
  isEnum: boolean;
  /** Owning module tag (or `defaultTag` if shared across multiple tags). */
  ownerTag: string;
  /** Other named schema baseNames referenced by this schema. */
  dependencies: string[];
}

export interface ZodCodeEmitterOptions {
  schemaSuffix: string;
  defaultTag: string;
  modelsInCommon: boolean;
  tsNamespaces: boolean;
  lazySchemas: boolean;
  replaceOptionalWithNullish: boolean;
  modelsNamespaceSuffix: string;
  enumPrefix: string;
  namedSchemas: Map<object, string>;
}

/**
 * Directly converts live Zod 3 / Zod 4 AST objects into Zod 4 TypeScript code strings
 * without any intermediate OpenAPI JSON serialization or parsing.
 */
export class ZodCodeEmitter {
  readonly schemas = new Map<string, EmittedNamedSchema>();
  private readonly enumNameByValues = new Map<string, string>();
  private readonly schemaUsageTags = new Map<string, Set<string>>();
  private readonly rawSchemaByBaseName = new Map<string, object>();
  private readonly compiling = new Set<object>();

  constructor(private readonly options: ZodCodeEmitterOptions) {}

  /** Register a named schema (e.g. a route body/response schema) owned by `tag`. */
  registerNamedSchema(baseName: string, schema: unknown, tag: string): string {
    const schemaName = `${baseName}${this.options.schemaSuffix}`;
    this.recordUsage(baseName, tag);
    if (!this.schemas.has(baseName)) {
      if (schema && typeof schema === "object") {
        this.rawSchemaByBaseName.set(baseName, schema);
      }
      const deps = new Set<string>();
      const code = this.emitInline(schema, tag, deps, false);
      const unwrapped = unwrapZodSchema(schema);
      const innerDef = getZodDef(unwrapped.inner);
      const isEnum = innerDef ? getTypeName(innerDef) === "ZodEnum" : false;
      this.schemas.set(baseName, {
        baseName,
        schemaName,
        code,
        isEnum,
        ownerTag: tag,
        dependencies: [...deps],
      });
    }
    return baseName;
  }

  /** Convert any Zod schema directly into a Zod 4 code expression (tracking referenced named schemas). */
  emitExpression(schema: unknown, tag: string, referencedSchemas: Set<string>): string {
    return this.emitInline(schema, tag, referencedSchemas, true);
  }

  /** Finalize owning tags for every emitted schema (shared across >1 tag -> defaultTag). */
  finalizeOwners(): void {
    for (const [baseName, entry] of this.schemas) {
      if (this.options.modelsInCommon) {
        entry.ownerTag = this.options.defaultTag;
        continue;
      }
      const tags = this.schemaUsageTags.get(baseName);
      if (tags && tags.size === 1) {
        entry.ownerTag = [...tags][0];
      } else if (tags && tags.size > 1) {
        entry.ownerTag = this.options.defaultTag;
      }
    }
  }

  /** Format a reference to `baseName` from inside `currentTag`'s models file. */
  formatModelRef(baseName: string, currentTag: string, insideLazyFactory: boolean): string {
    const entry = this.schemas.get(baseName);
    if (!entry) return `${baseName}${this.options.schemaSuffix}`;
    if (entry.ownerTag === currentTag) {
      return insideLazyFactory && this.options.lazySchemas ? `${entry.schemaName}()` : entry.schemaName;
    }
    if (this.options.tsNamespaces) {
      const ns = `${capitalize(entry.ownerTag)}${this.options.modelsNamespaceSuffix}`;
      return `${ns}.${entry.schemaName}`;
    }
    return entry.schemaName;
  }

  /** Format a reference to `baseName` (value or type) from an api/queries file in `currentTag`. */
  formatExternalRef(baseName: string, asType = false): { expr: string; ownerTag: string; symbolName: string } {
    const entry = this.schemas.get(baseName);
    const ownerTag = entry?.ownerTag ?? this.options.defaultTag;
    const symbolName = asType ? baseName : `${baseName}${this.options.schemaSuffix}`;
    if (this.options.tsNamespaces) {
      const ns = `${capitalize(ownerTag)}${this.options.modelsNamespaceSuffix}`;
      return { expr: `${ns}.${symbolName}`, ownerTag, symbolName };
    }
    return { expr: symbolName, ownerTag, symbolName };
  }

  /** Check whether a Zod schema is optional (or has a default). */
  isOptional(schema: unknown): boolean {
    return unwrapZodSchema(schema).optional;
  }

  /** Extract top-level properties from a ZodObject (e.g. for query params). */
  extractObjectProperties(
    schema: unknown,
    tag: string,
    referencedSchemas: Set<string>,
  ): Array<{ name: string; required: boolean; zodCode: string; tsType: string }> {
    const { inner } = unwrapZodSchema(schema);
    const def = getZodDef(inner);
    if (!def || getTypeName(def) !== "ZodObject") return [];
    const rawShape =
      typeof def.shape === "function"
        ? (def.shape as () => AnyRecord)()
        : def.shape && typeof def.shape === "object"
          ? (def.shape as AnyRecord)
          : {};
    const result: Array<{ name: string; required: boolean; zodCode: string; tsType: string }> = [];
    for (const [name, propSchema] of Object.entries(rawShape)) {
      const unwrapped = unwrapZodSchema(propSchema);
      const zodCode = this.emitInline(propSchema, tag, referencedSchemas, true);
      const tsType = this.emitTsType(propSchema, tag, referencedSchemas);
      result.push({
        name,
        required: !unwrapped.optional,
        zodCode,
        tsType,
      });
    }
    return result;
  }

  /** Emit a lightweight TypeScript type expression for simple parameter types (or `z.infer<typeof ...>`). */
  emitTsType(schema: unknown, tag: string, referencedSchemas: Set<string>): string {
    const { inner, nullable } = unwrapZodSchema(schema);
    const named = inner && typeof inner === "object" ? this.options.namedSchemas.get(inner) : undefined;
    if (named) {
      this.ensureNamedSchemaCompiled(named, inner as object, tag);
      referencedSchemas.add(named);
      const ref = `@@TYPE:${named}@@`;
      return nullable ? `${ref} | null` : ref;
    }
    const def = getZodDef(inner);
    if (!def) return "unknown";
    const tn = getTypeName(def);
    let base: string;
    switch (tn) {
      case "ZodString":
      case "ZodDate":
        base = "string";
        break;
      case "ZodNumber":
        base = "number";
        break;
      case "ZodBoolean":
        base = "boolean";
        break;
      case "ZodNull":
        return "null";
      case "ZodLiteral": {
        const val = def.value !== undefined ? def.value : Array.isArray(def.values) ? def.values[0] : undefined;
        base = JSON.stringify(val);
        break;
      }
      case "ZodEnum": {
        const values = Array.isArray(def.values)
          ? def.values
          : def.entries && typeof def.entries === "object"
            ? Object.values(def.entries as AnyRecord)
            : [];
        const enumBase = this.ensureEnumSchema(values, tag);
        referencedSchemas.add(enumBase);
        base = `@@TYPE:${enumBase}@@`;
        break;
      }
      case "ZodArray": {
        const itemType = this.emitTsType(def.type ?? def.element, tag, referencedSchemas);
        base = `Array<${itemType}>`;
        break;
      }
      case "ZodObject": {
        const rawShape =
          typeof def.shape === "function"
            ? (def.shape as () => AnyRecord)()
            : def.shape && typeof def.shape === "object"
              ? (def.shape as AnyRecord)
              : {};
        const fields = Object.entries(rawShape).map(([k, v]) => {
          const opt = unwrapZodSchema(v).optional ? "?" : "";
          return `${propKey(k)}${opt}: ${this.emitTsType(v, tag, referencedSchemas)}`;
        });
        base = `{ ${fields.join("; ")} }`;
        break;
      }
      case "ZodRecord": {
        const valType = this.emitTsType(def.valueType ?? def.value, tag, referencedSchemas);
        base = `Record<string, ${valType}>`;
        break;
      }
      case "ZodUnion":
      case "ZodDiscriminatedUnion": {
        const opts = Array.isArray(def.options) ? def.options : [];
        base = opts.map((o) => this.emitTsType(o, tag, referencedSchemas)).join(" | ");
        break;
      }
      default:
        base = "unknown";
    }
    return nullable ? `${base} | null` : base;
  }

  private recordUsage(baseName: string, tag: string) {
    let set = this.schemaUsageTags.get(baseName);
    if (!set) {
      set = new Set();
      this.schemaUsageTags.set(baseName, set);
    }
    set.add(tag);
  }

  private ensureNamedSchemaCompiled(baseName: string, schema: object, tag: string) {
    this.recordUsage(baseName, tag);
    if (this.schemas.has(baseName) || this.compiling.has(schema)) return;
    this.compiling.add(schema);
    const deps = new Set<string>();
    const code = this.emitInline(schema, tag, deps, false);
    this.compiling.delete(schema);
    const unwrapped = unwrapZodSchema(schema);
    const innerDef = getZodDef(unwrapped.inner);
    const isEnum = innerDef ? getTypeName(innerDef) === "ZodEnum" : false;
    this.schemas.set(baseName, {
      baseName,
      schemaName: `${baseName}${this.options.schemaSuffix}`,
      code,
      isEnum,
      ownerTag: tag,
      dependencies: [...deps],
    });
  }

  private ensureEnumSchema(values: unknown[], tag: string): string {
    const key = JSON.stringify(values);
    let baseName = this.enumNameByValues.get(key);
    if (!baseName) {
      const digest = createHash("sha256").update(key).digest("hex").slice(0, 12);
      baseName = `${this.options.enumPrefix}${digest}`;
      this.enumNameByValues.set(key, baseName);
      this.schemas.set(baseName, {
        baseName,
        schemaName: `${baseName}${this.options.schemaSuffix}`,
        code: `z.enum([${values.map((v) => JSON.stringify(v)).join(", ")}])`,
        isEnum: true,
        ownerTag: tag,
        dependencies: [],
      });
    }
    this.recordUsage(baseName, tag);
    return baseName;
  }

  private applyWrappers(
    expr: string,
    meta: { optional: boolean; nullable: boolean; hasDefault: boolean; defaultValue: unknown },
  ): string {
    let out = expr;
    if (meta.optional && meta.nullable) {
      out += ".nullish()";
    } else if (meta.nullable) {
      out += ".nullable()";
    } else if (meta.optional) {
      out += this.options.replaceOptionalWithNullish ? ".nullish()" : ".optional()";
    }
    if (meta.hasDefault && meta.defaultValue !== undefined) {
      out += `.default(${JSON.stringify(meta.defaultValue)})`;
    }
    return out;
  }

  private emitInline(schema: unknown, tag: string, deps: Set<string>, allowTopLevelRef: boolean): string {
    if (!schema || typeof schema !== "object") return "z.unknown()";

    if (allowTopLevelRef) {
      const directName = this.options.namedSchemas.get(schema);
      if (directName) {
        this.ensureNamedSchemaCompiled(directName, schema, tag);
        deps.add(directName);
        return `@@REF:${directName}@@`;
      }
    }

    const meta = unwrapZodSchema(schema);
    const { inner } = meta;
    if (!inner || typeof inner !== "object") return "z.unknown()";

    if (allowTopLevelRef) {
      const innerName = this.options.namedSchemas.get(inner);
      if (innerName) {
        this.ensureNamedSchemaCompiled(innerName, inner, tag);
        deps.add(innerName);
        return this.applyWrappers(`@@REF:${innerName}@@`, meta);
      }
    }

    const def = getZodDef(inner);
    if (!def) return "z.unknown()";

    const typeName = getTypeName(def);
    let expr: string;

    switch (typeName) {
      case "ZodString": {
        expr = emitStringCode(def);
        break;
      }
      case "ZodNumber": {
        expr = emitNumberCode(def);
        break;
      }
      case "ZodBoolean": {
        expr = "z.boolean()";
        break;
      }
      case "ZodDate": {
        expr = "z.iso.datetime({ offset: true })";
        break;
      }
      case "ZodNull": {
        return "z.null()";
      }
      case "ZodLiteral": {
        const val = def.value !== undefined ? def.value : Array.isArray(def.values) ? def.values[0] : undefined;
        expr = val === null ? "z.null()" : `z.literal(${JSON.stringify(val)})`;
        break;
      }
      case "ZodEnum": {
        const values = Array.isArray(def.values)
          ? def.values
          : def.entries && typeof def.entries === "object"
            ? Object.values(def.entries as AnyRecord)
            : [];
        if (allowTopLevelRef && values.length > 0) {
          const enumBase = this.ensureEnumSchema(values, tag);
          deps.add(enumBase);
          expr = `@@REF:${enumBase}@@`;
        } else {
          expr = `z.enum([${values.map((v) => JSON.stringify(v)).join(", ")}])`;
        }
        break;
      }
      case "ZodArray": {
        const itemExpr = this.emitInline(def.type ?? def.element, tag, deps, true);
        let arr = `z.array(${itemExpr})`;
        const minLen = (def.minLength as { value?: number } | undefined)?.value;
        const maxLen = (def.maxLength as { value?: number } | undefined)?.value;
        const exactLen = (def.exactLength as { value?: number } | undefined)?.value;
        if (typeof exactLen === "number") {
          arr += `.length(${exactLen})`;
        } else {
          if (typeof minLen === "number") arr += `.min(${minLen})`;
          if (typeof maxLen === "number") arr += `.max(${maxLen})`;
        }
        expr = arr;
        break;
      }
      case "ZodObject": {
        const rawShape =
          typeof def.shape === "function"
            ? (def.shape as () => AnyRecord)()
            : def.shape && typeof def.shape === "object"
              ? (def.shape as AnyRecord)
              : {};
        const fields = Object.entries(rawShape).map(
          ([key, propSchema]) => `${propKey(key)}: ${this.emitInline(propSchema, tag, deps, true)}`,
        );
        let obj = fields.length > 0 ? `z.object({ ${fields.join(", ")} })` : "z.object({})";
        if (def.catchall && getTypeName(getZodDef(def.catchall) ?? {}) !== "ZodNever") {
          obj += `.catchall(${this.emitInline(def.catchall, tag, deps, true)})`;
        }
        expr = obj;
        break;
      }
      case "ZodRecord": {
        const valExpr =
          def.valueType || def.value ? this.emitInline(def.valueType ?? def.value, tag, deps, true) : "z.unknown()";
        expr = `z.record(z.string(), ${valExpr})`;
        break;
      }
      case "ZodTuple": {
        const items = Array.isArray(def.items) ? def.items : [];
        const itemExprs = items.map((i) => this.emitInline(i, tag, deps, true));
        expr = `z.tuple([${itemExprs.join(", ")}])`;
        if (def.rest) {
          expr += `.rest(${this.emitInline(def.rest, tag, deps, true)})`;
        }
        break;
      }
      case "ZodUnion":
      case "ZodDiscriminatedUnion": {
        const opts = Array.isArray(def.options) ? def.options : [];
        const optExprs = opts.map((o) => this.emitInline(o, tag, deps, true));
        expr = optExprs.length === 1 ? optExprs[0] : `z.union([${optExprs.join(", ")}])`;
        break;
      }
      case "ZodIntersection": {
        const left = this.emitInline(def.left, tag, deps, true);
        const right = this.emitInline(def.right, tag, deps, true);
        expr = `${left}.and(${right})`;
        break;
      }
      case "ZodLazy": {
        if (typeof def.getter === "function" && !this.compiling.has(inner)) {
          this.compiling.add(inner);
          expr = this.emitInline((def.getter as () => unknown)(), tag, deps, true);
          this.compiling.delete(inner);
        } else {
          expr = "z.unknown()";
        }
        break;
      }
      case "ZodNever": {
        expr = "z.never()";
        break;
      }
      case "ZodAny": {
        expr = "z.any()";
        break;
      }
      case "ZodUnknown":
      default: {
        expr = "z.unknown()";
        break;
      }
    }

    return this.applyWrappers(expr, meta);
  }
}

function emitStringCode(def: AnyRecord): string {
  const checks = Array.isArray(def.checks) ? (def.checks as AnyRecord[]) : [];
  let base = "z.string()";
  const chain: string[] = [];
  for (const check of checks) {
    const kind = check.kind;
    if (typeof kind !== "string") continue;
    switch (kind) {
      case "uuid":
      case "guid":
        base = "z.uuid()";
        break;
      case "email":
        base = "z.email()";
        break;
      case "url":
        base = "z.url()";
        break;
      case "datetime":
        base = "z.iso.datetime({ offset: true })";
        break;
      case "date":
        base = "z.iso.date()";
        break;
      case "min":
        if (typeof check.value === "number") chain.push(`.min(${check.value})`);
        break;
      case "max":
        if (typeof check.value === "number") chain.push(`.max(${check.value})`);
        break;
      case "length":
        if (typeof check.value === "number") chain.push(`.length(${check.value})`);
        break;
      case "regex":
        if (check.regex instanceof RegExp) chain.push(`.regex(new RegExp(${JSON.stringify(check.regex.source)}))`);
        break;
    }
  }
  return `${base}${chain.join("")}`;
}

function emitNumberCode(def: AnyRecord): string {
  const checks = Array.isArray(def.checks) ? (def.checks as AnyRecord[]) : [];
  let base = "z.number()";
  const chain: string[] = [];
  for (const check of checks) {
    const kind = check.kind;
    if (typeof kind !== "string") continue;
    switch (kind) {
      case "int":
        base = "z.int()";
        break;
      case "min":
        if (typeof check.value === "number") {
          chain.push(check.inclusive === false ? `.gt(${check.value})` : `.gte(${check.value})`);
        }
        break;
      case "max":
        if (typeof check.value === "number") {
          chain.push(check.inclusive === false ? `.lt(${check.value})` : `.lte(${check.value})`);
        }
        break;
      case "multipleOf":
        if (typeof check.value === "number") chain.push(`.multipleOf(${check.value})`);
        break;
    }
  }
  return `${base}${chain.join("")}`;
}

function capitalize(value: string): string {
  return value ? value.charAt(0).toUpperCase() + value.slice(1) : value;
}

export { isZodSchema };
