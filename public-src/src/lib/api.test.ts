import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { ApiError, call } from "./api.js";

test("call rejects HTTP errors even when the response omits ok", async () => {
  const fetchMock = mock.method(globalThis, "fetch", async () => new Response(JSON.stringify({ error: "Campaign not found" }), { status: 400, headers: { "Content-Type": "application/json" } }));
  try {
    await assert.rejects(call("/api/campaigns/missing/select"), (err: unknown) => err instanceof ApiError && err.message === "Campaign not found");
    assert.equal(fetchMock.mock.callCount(), 1);
  } finally {
    fetchMock.mock.restore();
  }
});

test("call reports readiness reasons from an HTTP 409 without an error field", async () => {
  const fetchMock = mock.method(globalThis, "fetch", async () => new Response(JSON.stringify({ ok: false, reasons: [{ code: "CAMPAIGN_PHOTO_REQUIRED" }, { code: "VISUALS_STALE" }] }), { status: 409 }));
  try {
    await assert.rejects(call("/api/campaigns/one/session/start"), (err: unknown) => err instanceof ApiError && /CAMPAIGN_PHOTO_REQUIRED/.test(err.message) && /VISUALS_STALE/.test(err.message));
  } finally {
    fetchMock.mock.restore();
  }
});

test("putJson reports readiness reasons from an HTTP 409", async () => {
  const fetchMock = mock.method(globalThis, "fetch", async () => new Response(JSON.stringify({ ok: false, reasons: [{ code: "CAMPAIGN_PHOTO_REQUIRED" }] }), { status: 409 }));
  try {
    const { putJson } = await import("./api.js");
    await assert.rejects(putJson("/api/campaigns/one/characters/c1", { name: "test" }), (err: unknown) => err instanceof ApiError && /CAMPAIGN_PHOTO_REQUIRED/.test(err.message));
  } finally {
    fetchMock.mock.restore();
  }
});

test("deleteJson reports readiness reasons from an HTTP 409", async () => {
  const fetchMock = mock.method(globalThis, "fetch", async () => new Response(JSON.stringify({ ok: false, reasons: [{ code: "CHARACTER_IN_USE" }] }), { status: 409 }));
  try {
    const { deleteJson } = await import("./api.js");
    await assert.rejects(deleteJson("/api/campaigns/one/characters/c1"), (err: unknown) => err instanceof ApiError && /CHARACTER_IN_USE/.test(err.message));
  } finally {
    fetchMock.mock.restore();
  }
});

test("getJson rejects when response has status 200 but ok: false", async () => {
  const fetchMock = mock.method(globalThis, "fetch", async () => new Response(JSON.stringify({ ok: false, error: "Custom backend error" }), { status: 200 }));
  try {
    const { getJson } = await import("./api.js");
    await assert.rejects(getJson("/api/campaigns/one"), (err: unknown) => err instanceof ApiError && /Custom backend error/.test(err.message));
  } finally {
    fetchMock.mock.restore();
  }
});

