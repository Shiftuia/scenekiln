import { test } from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import { parseStructuredOutput } from "./structured-repair.js";

const schema = z.object({ name: z.string(), age: z.number() });

function noLenient() {
  return (candidate: unknown) => candidate;
}

test("parseStructuredOutput returns the first response untouched when it already validates", async () => {
  const result = await parseStructuredOutput({
    raw: JSON.stringify({ name: "Борин", age: 30 }),
    schemaName: "thing",
    schema,
    lenientCoerce: noLenient(),
  });
  assert.deepEqual(result.value, { name: "Борин", age: 30 });
  assert.equal(result.lenient, false);
  assert.equal(result.defaultedFieldCount, 0);
});

test("parseStructuredOutput falls through to lenientCoerce when the first response is invalid, no repeat model call", async () => {
  let coerceIssues: z.ZodIssue[] | undefined;
  const result = await parseStructuredOutput({
    raw: JSON.stringify({ name: "Борин", age: "thirty" }),
    schemaName: "thing",
    schema,
    lenientCoerce: (candidate, issues) => {
      coerceIssues = issues;
      const c = (candidate && typeof candidate === "object" ? candidate : {}) as Record<string, unknown>;
      return { name: typeof c.name === "string" ? c.name : "unknown", age: typeof c.age === "number" ? c.age : 0 };
    },
  });
  assert.deepEqual(result.value, { name: "Борин", age: 0 });
  assert.equal(result.lenient, true);
  assert.equal(result.defaultedFieldCount, 1);
  assert.equal(coerceIssues?.[0]?.path.join("."), "age");
});

test("parseStructuredOutput falls through to lenientCoerce when the raw response isn't JSON at all", async () => {
  const result = await parseStructuredOutput({
    raw: "not json at all",
    schemaName: "thing",
    schema,
    lenientCoerce: (candidate) => {
      const c = (candidate && typeof candidate === "object" ? candidate : {}) as Record<string, unknown>;
      return { name: typeof c.name === "string" ? c.name : "unknown", age: typeof c.age === "number" ? c.age : 0 };
    },
  });
  assert.deepEqual(result.value, { name: "unknown", age: 0 });
  assert.equal(result.lenient, true);
});

test("parseStructuredOutput throws a clear error when even lenientCoerce can't produce a valid shape", async () => {
  await assert.rejects(
    () => parseStructuredOutput({
      raw: "not json at all",
      schemaName: "thing",
      schema,
      lenientCoerce: () => ({ name: "unknown" }), // missing age — the schema still rejects
    }),
    /thing: response still invalid after lenient coercion/,
  );
});

test("§1: finishReason='length' on an otherwise-valid response is counted as defaulted and flagged truncated, not silently clean", async () => {
  const result = await parseStructuredOutput({
    raw: JSON.stringify({ name: "Борин", age: 30 }),
    schemaName: "thing",
    schema,
    lenientCoerce: noLenient(),
    finishReason: "length",
  });
  assert.deepEqual(result.value, { name: "Борин", age: 30 });
  assert.equal(result.truncated, true);
  assert.equal(result.defaultedFieldCount, 1);
  assert.deepEqual(result.defaultedFields, ["(truncated response)"]);
});

test("§1: finishReason='length' combined with real schema issues reports both the zod paths and truncated=true, without double counting", async () => {
  const result = await parseStructuredOutput({
    raw: JSON.stringify({ name: "Борин", age: "thirty" }),
    schemaName: "thing",
    schema,
    finishReason: "length",
    lenientCoerce: (candidate) => {
      const c = (candidate && typeof candidate === "object" ? candidate : {}) as Record<string, unknown>;
      return { name: typeof c.name === "string" ? c.name : "unknown", age: typeof c.age === "number" ? c.age : 0 };
    },
  });
  assert.equal(result.truncated, true);
  assert.equal(result.defaultedFieldCount, 1); // one real zod issue, truncated doesn't add on top of a real issue
  assert.deepEqual(result.defaultedFields, ["age"]);
});

test("a normal finishReason (stop/undefined) never flips truncated, even when lenientCoerce had to kick in anyway", async () => {
  const result = await parseStructuredOutput({
    raw: JSON.stringify({ name: "Борин", age: "thirty" }),
    schemaName: "thing",
    schema,
    finishReason: "stop",
    lenientCoerce: (candidate) => {
      const c = (candidate && typeof candidate === "object" ? candidate : {}) as Record<string, unknown>;
      return { name: typeof c.name === "string" ? c.name : "unknown", age: typeof c.age === "number" ? c.age : 0 };
    },
  });
  assert.equal(result.truncated, false);
  assert.equal(result.defaultedFieldCount, 1);
});
