import { z } from "zod";

/**
 * Minimal Zod -> JSON Schema converter for the strict structured-output
 * dialect (OpenAI/OpenRouter `json_schema` with `strict: true`): every
 * property is listed in `required`, `additionalProperties: false`, and
 * optional/nullable/defaulted Zod fields become nullable (`type: [T,
 * "null"]`) rather than omitted. Supports exactly the Zod node kinds our
 * schemas use; anything else throws so a schema change can't silently
 * produce a wrong contract. Kept in-repo (no dependency) — see
 * json-schema.test.ts which pins the emitted output.
 */
export function zodToStrictJsonSchema(schema: z.ZodTypeAny): Record<string, unknown> {
  return convert(schema, false);
}

function convert(schema: z.ZodTypeAny, nullable: boolean): Record<string, unknown> {
  const def = schema._def as { typeName: z.ZodFirstPartyTypeKind; description?: string };
  const withDescription = (node: Record<string, unknown>): Record<string, unknown> =>
    def.description ? { ...node, description: def.description } : node;
  const typed = (type: string, extra: Record<string, unknown> = {}): Record<string, unknown> =>
    withDescription({ type: nullable ? [type, "null"] : type, ...extra });

  // eslint-disable-next-line @typescript-eslint/switch-exhaustiveness-check -- see the default branch below
  switch (def.typeName) {
    case z.ZodFirstPartyTypeKind.ZodString:
      return typed("string");
    case z.ZodFirstPartyTypeKind.ZodBoolean:
      return typed("boolean");
    case z.ZodFirstPartyTypeKind.ZodNumber:
      return typed("number");
    case z.ZodFirstPartyTypeKind.ZodArray:
      return typed("array", { items: convert((schema as z.ZodArray<z.ZodTypeAny>).element, false) });
    case z.ZodFirstPartyTypeKind.ZodObject: {
      const shape = (schema as z.ZodObject<z.ZodRawShape>).shape;
      const properties: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(shape)) {
        properties[key] = convert(value as z.ZodTypeAny, false);
      }
      return typed("object", { properties, required: Object.keys(shape), additionalProperties: false });
    }
    case z.ZodFirstPartyTypeKind.ZodOptional:
    case z.ZodFirstPartyTypeKind.ZodNullable:
      return convert((schema as z.ZodOptional<z.ZodTypeAny>).unwrap(), true);
    case z.ZodFirstPartyTypeKind.ZodDefault:
      return convert((schema as z.ZodDefault<z.ZodTypeAny>).removeDefault(), true);
    default:
      // The default IS the safety net: every Zod kind this converter cannot
      // express must throw rather than emit a wrong contract. Enumerating them
      // would only repeat the same throw, hence the rule exception above.
      throw new Error(`zodToStrictJsonSchema: unsupported Zod type ${def.typeName}`);
  }
}
