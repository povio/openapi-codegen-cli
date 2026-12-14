import { z } from "zod";

import { type ErrorHandler, SharedErrorHandler } from "./lib/rest/error-handling";

export namespace ZodExtended {
  interface ParseOptions {
    type: "body" | "query";
    name?: string;
    errorHandler?: ErrorHandler<never>;
  }

  export function parse<ZOutput, ZInput>(
    schema: z.ZodType<ZOutput, ZInput>,
    data: unknown,
    { type, name, errorHandler }: ParseOptions = { type: "body" },
  ) {
    try {
      return schema.parse(data);
    } catch (e) {
      if (e instanceof z.ZodError) {
        e.name = `FE Request ${type === "body" ? "body" : "query param"}${name ? ` ("${name}")` : ""} schema mismatch - ZodError`;
      }
      (errorHandler ?? SharedErrorHandler).rethrowError(e);
      throw e;
    }
  }

  const sortExpRegexCache = new WeakMap<z.ZodEnum, RegExp | null>();
  const sortExpSchemaCache = new WeakMap<z.ZodEnum, z.ZodString>();

  function getSortExpRegex(enumSchema: z.ZodEnum): RegExp | null {
    let regex = sortExpRegexCache.get(enumSchema);
    if (regex === undefined) {
      if (enumSchema.options.length === 0) {
        regex = null;
      } else {
        const prefixedEnumOptions = `([+-]?(${enumSchema.options.join("|")}))`;
        const commaSeparatedOptions = `(${prefixedEnumOptions})(\\s*,\\s*${prefixedEnumOptions})*`;
        regex = new RegExp(`^${commaSeparatedOptions}$`);
      }
      sortExpRegexCache.set(enumSchema, regex);
    }
    return regex;
  }

  function isSortExpValid(enumSchema: z.ZodEnum, data?: string) {
    if (data === undefined || data === "") {
      return true;
    }

    const regex = getSortExpRegex(enumSchema);
    return regex === null ? true : regex.test(data);
  }

  export const sortExp = (enumSchema: z.ZodEnum) => {
    let schema = sortExpSchemaCache.get(enumSchema);
    if (!schema) {
      schema = z.string().superRefine((arg, ctx) => {
        if (!isSortExpValid(enumSchema, arg)) {
          ctx.addIssue({
            code: "invalid_value",
            message: "Invalid sorting string.",
            values: [],
          });
        }
      });
      sortExpSchemaCache.set(enumSchema, schema);
    }
    return schema;
  };
}
