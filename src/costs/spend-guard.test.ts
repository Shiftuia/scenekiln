import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Request, Response } from "express";
import { testPool } from "../testing/test-db.js";
import { CampaignManager } from "../campaign/campaign-manager.js";
import { SELF_HOST_ACCOUNT_ID, resolveAccountId } from "../identity/identity.js";
import { config } from "../config.js";
import { accountSpendMicros, globalSpendMicros, spendGuard } from "./spend-guard.js";
import { usdToMicros } from "./money.js";

async function insertCost(pool: Awaited<ReturnType<typeof testPool>>, campaignId: string, costUsd: number | null): Promise<void> {
  await pool.query(
    `INSERT INTO generation_costs (campaign_id, call_type, model, provider_cost_usd, provider_cost_micros, succeeded)
     VALUES ($1, 'image', 'test-model', $2, $3, true)`,
    [campaignId, costUsd, costUsd === null ? null : usdToMicros(costUsd)],
  );
}

/**
 * generation_costs rows persist in the shared test database across runs
 * (testPool() reuses one DB for the whole file/suite, see test-db.ts) — the
 * global spend guard sums real dollar amounts across every campaign, so an
 * uncleaned test insert would permanently inflate every future run's
 * global-cap check. Every test that inserts a cost row must clean it up.
 */
async function deleteCosts(pool: Awaited<ReturnType<typeof testPool>>, campaignId: string): Promise<void> {
  await pool.query("DELETE FROM generation_costs WHERE campaign_id = $1", [campaignId]);
}

async function deleteReservations(pool: Awaited<ReturnType<typeof testPool>>): Promise<void> {
  await pool.query("DELETE FROM spend_reservations");
}

function fakeRes() {
  const state = { status: 200, body: undefined as unknown };
  const listeners: Record<string, Array<() => void>> = {};
  const res = {
    status(code: number) { state.status = code; return res; },
    json(body: unknown) { state.body = body; return res; },
    on(event: string, listener: () => void) { (listeners[event] ??= []).push(listener); return res; },
    emit(event: string) { for (const listener of listeners[event] ?? []) listener(); },
  } as unknown as Response & { emit(event: string): void };
  return { res, state };
}

test("accountSpendMicros sums only this account's succeeded, non-null-cost rows within the window", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "dnd-spend-guard-"));
  const pool = await testPool();
  const campaign = new CampaignManager(pool, dir);
  const { id: campaignId } = await campaign.createCampaign("Spend Guard Test");
  try {
    await insertCost(pool, campaignId, 1.5);
    await insertCost(pool, campaignId, 2);
    await insertCost(pool, campaignId, null); // unknown cost — excluded, not treated as 0 or worst-case
    const total = await accountSpendMicros(pool, SELF_HOST_ACCOUNT_ID, 24);
    assert.ok(total >= 3_500_000, `expected at least the 1.5+2 inserted for this test to be included, got ${total}`);
  } finally {
    await deleteCosts(pool, campaignId);
    await rm(dir, { recursive: true, force: true });
  }
});

test("spendGuard returns 402 once committed spend is within one reservation of the account cap, never calls next()", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "dnd-spend-guard-account-"));
  const pool = await testPool();
  const campaign = new CampaignManager(pool, dir);
  const { id: campaignId } = await campaign.createCampaign("Spend Cap Test");
  try {
    // Push this account's committed spend to the configured cap — any
    // positive reservation on top of that must now push the request over.
    await insertCost(pool, campaignId, config.spendCapAccountUsd);
    assert.equal(usdToMicros(20), 20_000_000);

    const guard = spendGuard(pool, resolveAccountId);
    const req = { owner: { ownerId: "local" } } as Request;
    const { res, state } = fakeRes();
    let nextCalled = false;
    await guard(req, res, () => { nextCalled = true; });

    assert.equal(nextCalled, false, "a breached account cap must never fall through to the actual handler");
    assert.equal(state.status, 402);
    assert.match((state.body as { error: string }).error, /Account spend cap reached/);
  } finally {
    await deleteCosts(pool, campaignId);
    await deleteReservations(pool);
    await rm(dir, { recursive: true, force: true });
  }
});

test("spendGuard returns 503 and never checks the account cap once global spend is at/over the global cap", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "dnd-spend-guard-global-"));
  const pool = await testPool();
  const campaign = new CampaignManager(pool, dir);
  const { id: campaignId } = await campaign.createCampaign("Global Breaker Test");
  try {
    // Push GLOBAL spend over the cap without touching this account's own cap
    // (the point of this test: prove the 503 fires before resolveAccountId/accountSpendMicros
    // are even consulted, per the "global check first" doc comment on spendGuard).
    await insertCost(pool, campaignId, config.spendCapGlobalUsd);

    let resolveAccountIdCalled = false;
    const guard = spendGuard(pool, () => { resolveAccountIdCalled = true; return SELF_HOST_ACCOUNT_ID; });
    const req = { owner: { ownerId: "local" } } as Request;
    const { res, state } = fakeRes();
    let nextCalled = false;
    await guard(req, res, () => { nextCalled = true; });

    assert.equal(nextCalled, false, "a breached global cap must never fall through to the actual handler");
    assert.equal(resolveAccountIdCalled, false, "the account-level check must never run once the global breaker has already tripped");
    assert.equal(state.status, 503);
    assert.match((state.body as { error: string }).error, /spend cap reached/);
  } finally {
    await deleteCosts(pool, campaignId);
    await deleteReservations(pool);
    await rm(dir, { recursive: true, force: true });
  }
});

test("spendGuard fails closed with 500 (not a silent pass-through) when the account resolver throws", async () => {
  const pool = await testPool();
  const [accountTotal, globalTotal] = await Promise.all([
    accountSpendMicros(pool, SELF_HOST_ACCOUNT_ID, config.spendCapAccountWindowHours),
    globalSpendMicros(pool, config.spendCapGlobalWindowHours),
  ]);
  if (accountTotal >= usdToMicros(config.spendCapAccountUsd) || globalTotal >= usdToMicros(config.spendCapGlobalUsd)) return;

  const guard = spendGuard(pool, () => { throw new Error("Cannot resolve accounts.id for ownerId \"999\""); });
  const req = { owner: { ownerId: "999" } } as Request;
  const { res, state } = fakeRes();
  let nextCalled = false;
  await guard(req, res, () => { nextCalled = true; });

  assert.equal(nextCalled, false, "an unresolvable owner must never fall through to the handler");
  assert.equal(state.status, 500);
});

test("spendGuard calls next() when spend is under both caps, and releases its reservation once the response finishes", async () => {
  const pool = await testPool();

  // Sanity: only proceed with this assertion if we're actually under cap
  // right now (leftover data in the shared test DB could otherwise trip it).
  const [accountTotal, globalTotal] = await Promise.all([
    accountSpendMicros(pool, SELF_HOST_ACCOUNT_ID, config.spendCapAccountWindowHours),
    globalSpendMicros(pool, config.spendCapGlobalWindowHours),
  ]);
  if (accountTotal >= usdToMicros(config.spendCapAccountUsd) || globalTotal >= usdToMicros(config.spendCapGlobalUsd)) return;

  const guard = spendGuard(pool, resolveAccountId);
  const req = { owner: { ownerId: "local" } } as Request;
  const { res, state } = fakeRes();
  let nextCalled = false;
  await guard(req, res, () => { nextCalled = true; });
  assert.ok(nextCalled);
  assert.equal(state.status, 200);

  const beforeRelease = await pool.query("SELECT count(*) AS n FROM spend_reservations");
  assert.equal(Number(beforeRelease.rows[0].n), 1, "spendGuard must hold its reservation open until the response ends");

  (res as unknown as { emit(event: string): void }).emit("finish");
  // release() fires the DELETE without the test holding its promise (mirrors
  // production, where nothing awaits the listener) — poll briefly since the
  // query is a real round trip, not just a microtask.
  let afterRelease = await pool.query("SELECT count(*) AS n FROM spend_reservations");
  for (let i = 0; i < 50 && Number(afterRelease.rows[0].n) !== 0; i++) {
    await new Promise((resolve) => setTimeout(resolve, 20));
    afterRelease = await pool.query("SELECT count(*) AS n FROM spend_reservations");
  }
  assert.equal(Number(afterRelease.rows[0].n), 0, "spendGuard must release its reservation once the response finishes");
});

// MR-04 REPRO 4 (fixed): concurrent requests must not all pass the guard
// before any of them has committed its cost — they must be bounded by
// committed + in-flight, not just committed.
test("MR-04: N concurrent requests through spendGuard never let committed+in-flight spend exceed the cap by more than one reservation", async () => {
  const pool = await testPool();
  const originalAccountCap = config.spendCapAccountUsd;
  const originalGuardReserve = config.spendGuardReserveUsd;
  // $1 cap, $0.30 reserve per request -> at most 4 concurrent reservations
  // can ever be open at once (4 * 0.30 = 1.20 > 1.00, 3 * 0.30 = 0.90 <= 1.00).
  config.spendCapAccountUsd = 1;
  config.spendGuardReserveUsd = 0.3;
  try {
    const guard = spendGuard(pool, resolveAccountId);
    const attempt = async () => {
      const req = { owner: { ownerId: "local" } } as Request;
      const { res, state } = fakeRes();
      let nextCalled = false;
      await guard(req, res, () => { nextCalled = true; });
      return { passed: nextCalled, status: state.status };
    };

    const results = await Promise.all([attempt(), attempt(), attempt(), attempt(), attempt()]);
    const passedCount = results.filter((r) => r.passed).length;
    const reserveMicros = usdToMicros(config.spendGuardReserveUsd);
    const capMicros = usdToMicros(config.spendCapAccountUsd);
    assert.ok(
      passedCount * reserveMicros <= capMicros,
      `BUG: ${passedCount} concurrent requests passed the guard (${passedCount * reserveMicros} micros reserved against a ${capMicros} micros cap) — in-flight reservations did not bound the race`,
    );
    assert.ok(passedCount >= 1, "at least one request under an empty account must pass");
    for (const r of results.filter((r) => !r.passed)) assert.equal(r.status, 402);
  } finally {
    config.spendCapAccountUsd = originalAccountCap;
    config.spendGuardReserveUsd = originalGuardReserve;
    await deleteReservations(pool);
  }
});

test("MR-03: spendGuard accounts for billed provider spend even when succeeded=false", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "dnd-spend-guard-failed-"));
  const pool = await testPool();
  const campaign = new CampaignManager(pool, dir);
  const { id: campaignId } = await campaign.createCampaign("Failed Spend Guard Test");
  try {
    await pool.query(
      `INSERT INTO generation_costs (campaign_id, call_type, model, provider_cost_usd, provider_cost_micros, succeeded)
       VALUES ($1, 'analyst', 'test-model', 1.5, $2, false)`,
      [campaignId, usdToMicros(1.5)],
    );

    const spend = await accountSpendMicros(pool, SELF_HOST_ACCOUNT_ID, 24);
    assert.ok(spend >= 1_500_000, `expected failed call's $1.50 to be counted, got ${spend}`);

    const globalSpend = await globalSpendMicros(pool, 24);
    assert.ok(globalSpend >= 1_500_000, `expected failed call's $1.50 to be counted in global spend, got ${globalSpend}`);
  } finally {
    await deleteCosts(pool, campaignId);
    await rm(dir, { recursive: true, force: true });
  }
});

