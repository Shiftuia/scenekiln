import { test } from "node:test";
import assert from "node:assert/strict";
import { buildChatBody, completeChat, initialMode, isResponseFormatRejection } from "./chat-body.js";
import type { LLMCompletionRequest } from "./provider.js";

const schemaRequest: LLMCompletionRequest = {
  system: "sys",
  user: "usr",
  jsonMode: true,
  jsonSchema: { name: "thing", schema: { type: "object", properties: { a: { type: "string" } }, required: ["a"], additionalProperties: false } },
  temperature: 0.2,
  maxTokens: 500,
};

test("buildChatBody emits strict json_schema response_format and per-call temperature/max_tokens", () => {
  const body = buildChatBody("m", schemaRequest, "json_schema");
  assert.deepEqual(body.response_format, {
    type: "json_schema",
    json_schema: { name: "thing", strict: true, schema: schemaRequest.jsonSchema!.schema },
  });
  assert.equal(body.temperature, 0.2);
  assert.equal(body.max_tokens, 500);
  assert.equal((body.messages as { content: string }[])[0].content, "sys");
});

test("buildChatBody sends reasoning.effort only to providers that support it (OpenRouter, not Groq)", () => {
  const req = { ...schemaRequest, reasoningEffort: "minimal" as const };
  assert.deepEqual(buildChatBody("m", req, "json_schema", { supportsReasoning: true }).reasoning, { effort: "minimal" });
  assert.equal(buildChatBody("m", req, "json_schema", { supportsReasoning: false }).reasoning, undefined);
  assert.equal(buildChatBody("m", schemaRequest, "json_schema", { supportsReasoning: true }).reasoning, undefined);
});

test("buildChatBody sends OpenRouter user tracking only when the provider supports it", () => {
  const req = { ...schemaRequest, openRouterUser: "scenekiln-account-42" };
  assert.equal(buildChatBody("m", req, "json_schema", { supportsProviderRouting: true }).user, "scenekiln-account-42");
  assert.equal(buildChatBody("m", req, "json_schema").user, undefined);
});

test("buildChatBody in json_object mode pastes the schema into the system prompt", () => {
  const body = buildChatBody("m", schemaRequest, "json_object");
  assert.deepEqual(body.response_format, { type: "json_object" });
  const system = (body.messages as { content: string }[])[0].content;
  assert.match(system, /^sys\n\nRespond with a single JSON object that conforms exactly to this JSON Schema/);
  assert.match(system, /"additionalProperties":false/);
});

test("initialMode picks json_schema > json_object > none", () => {
  assert.equal(initialMode(schemaRequest), "json_schema");
  assert.equal(initialMode({ system: "s", user: "u", jsonMode: true }), "json_object");
  assert.equal(initialMode({ system: "s", user: "u" }), "none");
});

test("isResponseFormatRejection only matches 4xx errors that mention response_format/json_schema", () => {
  assert.equal(isResponseFormatRejection(new Error("OpenRouter request failed (400): response_format json_schema is not supported by this model")), true);
  assert.equal(isResponseFormatRejection(new Error("Groq request failed (400): 'response_format' : value must be json_object")), true);
  assert.equal(isResponseFormatRejection(new Error("OpenRouter request failed (400): moderation blocked")), false);
  assert.equal(isResponseFormatRejection(new Error("OpenRouter request failed (500): response_format unavailable")), false);
  assert.equal(isResponseFormatRejection(new Error("network down")), false);
});

test("isResponseFormatRejection matches OpenRouter 404 require_parameters error (OR-03)", () => {
  assert.equal(
    isResponseFormatRejection(new Error("OpenRouter request failed (404): No endpoints found that support the requested parameters")),
    true,
  );
  assert.equal(
    isResponseFormatRejection(new Error("OpenRouter request failed (404): No endpoints found that can handle the requested parameters")),
    true,
  );
});

test("completeChat falls back to json_object on OpenRouter 404 no endpoints found (OR-03)", async () => {
  const sent: Record<string, unknown>[] = [];
  const send = async (body: Record<string, unknown>) => {
    sent.push(body);
    if ((body.response_format as { type: string }).type === "json_schema") {
      throw new Error("OpenRouter request failed (404): No endpoints found that can handle the requested parameters");
    }
    return { choices: [{ message: { content: '{"a":"fallback_success"}' } }] };
  };
  const out = await completeChat("openrouter", "m", schemaRequest, send, []);
  assert.equal(out, '{"a":"fallback_success"}');
  assert.equal(sent.length, 2);
  assert.equal((sent[0].response_format as { type: string }).type, "json_schema");
  assert.deepEqual(sent[0].provider, { require_parameters: true });
  assert.equal((sent[1].response_format as { type: string }).type, "json_object");
  assert.equal(sent[1].provider, undefined);
});


test("completeChat falls back once to json_object when the provider rejects json_schema, and not otherwise", async () => {
  const originalWarn = console.warn;
  const warnings: string[] = [];
  console.warn = (msg: string) => { warnings.push(String(msg)); };
  try {
    const sent: Record<string, unknown>[] = [];
    const send = async (body: Record<string, unknown>) => {
      sent.push(body);
      if ((body.response_format as { type: string }).type === "json_schema") {
        throw new Error("OpenRouter request failed (400): response_format.type json_schema not supported (secret-key)");
      }
      return { choices: [{ message: { content: '{"a":"ok"}' } }] };
    };
    const out = await completeChat("openrouter", "m", schemaRequest, send, ["secret-key"]);
    assert.equal(out, '{"a":"ok"}');
    assert.equal(sent.length, 2);
    assert.equal((sent[0].response_format as { type: string }).type, "json_schema");
    assert.equal((sent[1].response_format as { type: string }).type, "json_object");
    const fallbackLog = warnings.find((w) => w.includes("llm.schema_fallback"));
    assert.ok(fallbackLog);
    assert.doesNotMatch(fallbackLog!, /secret-key/);

    // A generic 4xx (moderation, bad model id) is NOT retried.
    let calls = 0;
    await assert.rejects(
      () => completeChat("openrouter", "m", schemaRequest, async () => { calls++; throw new Error("OpenRouter request failed (400): bad model"); }, []),
      /bad model/,
    );
    assert.equal(calls, 1);

    // A second rejection in json_object mode is surfaced, not retried again.
    calls = 0;
    await assert.rejects(
      () => completeChat("openrouter", "m", schemaRequest, async () => { calls++; throw new Error("Groq request failed (400): response_format invalid"); }, []),
      /response_format invalid/,
    );
    assert.equal(calls, 2);
  } finally {
    console.warn = originalWarn;
  }
});

test("completeChat retries a transient 503 with backoff up to the default 3 attempts, then succeeds", async () => {
  const originalWarn = console.warn;
  const warnings: string[] = [];
  console.warn = (msg: string) => { warnings.push(String(msg)); };
  try {
    let calls = 0;
    const send = async () => {
      calls++;
      if (calls < 3) throw new Error("OpenRouter request failed (503): overloaded");
      return { choices: [{ message: { content: '{"a":"ok"}' } }] };
    };
    const out = await completeChat("openrouter", "m", schemaRequest, send, [], { baseDelayMs: 1 });
    assert.equal(out, '{"a":"ok"}');
    assert.equal(calls, 3);
    assert.equal(warnings.filter((w) => w.includes("llm.transient_retry")).length, 2);
  } finally {
    console.warn = originalWarn;
  }
});

test("completeChat's retryOpts.maxAttempts lets a caller that owns its own retry loop (e.g. fact-extraction) disable the inner retry entirely", async () => {
  let calls = 0;
  const send = async () => { calls++; throw new Error("OpenRouter request failed (503): overloaded"); };
  await assert.rejects(() => completeChat("openrouter", "m", schemaRequest, send, [], { maxAttempts: 1 }), /503/);
  assert.equal(calls, 1);
});
