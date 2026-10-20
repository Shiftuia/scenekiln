import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EntityCardManager, CardNotFoundError } from "./card-manager.js";
import { testPool } from "../testing/test-db.js";
import { CampaignManager } from "../campaign/campaign-manager.js";

async function withCampaign(fn: (manager: EntityCardManager, campaignId: string) => Promise<void>) {
  const pool = await testPool();
  const campaign = new CampaignManager(pool, `/tmp/dnd-cards-${randomUUID()}`);
  const created = await campaign.createCampaign("Cards Test Campaign");
  const manager = new EntityCardManager(pool);
  await fn(manager, created.id);
}

test("merge creates a new card, then a second session updating it by matchedCardId updates in place rather than duplicating", async () => {
  await withCampaign(async (manager, campaignId) => {
    const first = await manager.merge(campaignId, "s1", [
      { tempName: "tor", type: "character", name: "Tor", aliases: [], description: "A warrior.", confidence: "high", links: [] },
    ], []);
    assert.equal(first.length, 1);
    const card = first[0];
    assert.equal(card.name, "Tor");
    assert.equal(card.firstSeenSessionId, "s1");

    const second = await manager.merge(campaignId, "s2", [
      { tempName: "tor", matchedCardId: card.id, type: "character", name: "Tor", aliases: ["the Warrior"], description: "A warrior who lost an arm.", confidence: "high", links: [] },
    ], []);
    assert.equal(second.length, 1);
    assert.equal(second[0].id, card.id);
    assert.equal(second[0].description, "A warrior who lost an arm.");
    assert.equal(second[0].lastSeenSessionId, "s2");
  });
});

test("merge without a matchedCardId still reuses an existing (campaign, name, type) row instead of forking a duplicate", async () => {
  await withCampaign(async (manager, campaignId) => {
    await manager.merge(campaignId, "s1", [
      { tempName: "a", type: "place", name: "The Rusty Anchor", aliases: [], description: "A tavern.", confidence: "high", links: [] },
    ], []);
    const roster = await manager.merge(campaignId, "s2", [
      { tempName: "b", type: "place", name: "the rusty anchor", aliases: [], description: "A tavern, now burned down.", confidence: "high", links: [] },
    ], []);
    assert.equal(roster.length, 1);
    assert.equal(roster[0].description, "A tavern, now burned down.");
  });
});

test("merge wires links between cards resolved from tempName, and drops a link to an unresolved tempName", async () => {
  await withCampaign(async (manager, campaignId) => {
    const roster = await manager.merge(campaignId, "s1", [
      { tempName: "tor", type: "character", name: "Tor", aliases: [], description: "A warrior.", confidence: "high", links: [{ targetTempName: "anchor", label: "frequents" }, { targetTempName: "ghost", label: "haunted by" }] },
      { tempName: "anchor", type: "place", name: "The Rusty Anchor", aliases: [], description: "A tavern.", confidence: "high", links: [] },
    ], []);
    const tor = roster.find((c) => c.name === "Tor")!;
    assert.equal(tor.links.length, 1);
    assert.equal(tor.links[0].label, "frequents");
    assert.equal(tor.links[0].name, "The Rusty Anchor");
  });
});

test("merge appends quotes up to the per-card cap, newest kept", async () => {
  await withCampaign(async (manager, campaignId) => {
    const quotes = Array.from({ length: 7 }, (_, i) => ({ cardTempName: "tor", text: `Quote ${i}`, sessionId: "s1" }));
    const roster = await manager.merge(campaignId, "s1", [
      { tempName: "tor", type: "character", name: "Tor", aliases: [], description: "A warrior.", confidence: "high", links: [] },
    ], quotes);
    assert.equal(roster[0].quotes.length, 5);
    assert.equal(roster[0].quotes[roster[0].quotes.length - 1].text, "Quote 6");
  });
});

test("review(confirmed) marks confirmed and bumps confidence to high; review(rejected) soft-deletes; a second review on the same card throws", async () => {
  await withCampaign(async (manager, campaignId) => {
    const roster = await manager.merge(campaignId, "s1", [
      { tempName: "tor", type: "character", name: "Tor", aliases: [], description: "A warrior.", confidence: "low", links: [] },
    ], []);
    const card = roster[0];
    await manager.review(campaignId, card.id, "confirmed");
    const confirmed = await manager.get(campaignId, card.id);
    assert.equal(confirmed?.reviewStatus, "confirmed");
    assert.equal(confirmed?.confidence, "high");
    await assert.rejects(() => manager.review(campaignId, card.id, "rejected"), CardNotFoundError);
  });
});

test("createCard/updateCard/deleteCard: manual CRUD independent of merge()", async () => {
  await withCampaign(async (manager, campaignId) => {
    const created = await manager.createCard(campaignId, { name: "Manual NPC", type: "character", description: "Added by the DM." });
    assert.equal(created.reviewStatus, "confirmed");
    const updated = await manager.updateCard(campaignId, created.id, { description: "Updated." });
    assert.equal(updated.description, "Updated.");
    await manager.deleteCard(campaignId, created.id);
    assert.equal(await manager.get(campaignId, created.id), undefined);
    await assert.rejects(() => manager.deleteCard(campaignId, created.id), CardNotFoundError);
  });
});

test("PIPE-05: purgeSessionContributions strips quotes referencing purged session and deletes exclusive cards", async () => {
  await withCampaign(async (manager, campaignId) => {
    // Session 1 introduces Card A (exclusive to s1) and Card B (seen in s1 and s2)
    await manager.merge(campaignId, "s1", [
      { tempName: "a", type: "character", name: "Card A", aliases: [], description: "Only in s1", confidence: "high", links: [] },
      { tempName: "b", type: "character", name: "Card B", aliases: [], description: "In s1 and s2", confidence: "high", links: [] },
    ], [
      { cardTempName: "a", text: "Quote for A from s1", sessionId: "s1" },
      { cardTempName: "b", text: "Quote for B from s1", sessionId: "s1" },
    ]);

    // Session 2 updates Card B and adds a quote
    await manager.merge(campaignId, "s2", [
      { tempName: "b", type: "character", name: "Card B", aliases: [], description: "Updated in s2", confidence: "high", links: [] },
    ], [
      { cardTempName: "b", text: "Quote for B from s2", sessionId: "s2" },
    ]);

    // Purge session 1 contributions
    await (manager as unknown as { purgeSessionContributions: (cId: string, sId: string) => Promise<void> }).purgeSessionContributions(campaignId, "s1");

    const roster = await manager.load(campaignId);

    // Card A was exclusive to s1 -> must be purged
    assert.equal(roster.some((c) => c.name === "Card A"), false, "Card A exclusive to s1 must be purged");

    // Card B was also seen in s2 -> must survive, but with s1 quotes stripped
    const cardB = roster.find((c) => c.name === "Card B");
    assert.ok(cardB, "Card B must survive");
    assert.equal(cardB.quotes.length, 1);
    assert.equal(cardB.quotes[0].sessionId, "s2");
    assert.equal(cardB.quotes[0].text, "Quote for B from s2");
  });
});

