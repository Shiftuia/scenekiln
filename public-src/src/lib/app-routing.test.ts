import assert from "node:assert/strict";
import { test } from "node:test";
import {
  isDeleteConfirmed,
  redirectLegacyHash,
  resolveCurrentCampaignId,
} from "./app-routing.js";

test("redirectLegacyHash converts legacy atmosphere hash into standard URL query string", () => {
  assert.equal(
    redirectLegacyHash("#campaign=c1&session=s2&chunk=k3"),
    "?campaign=c1&session=s2&chunk=k3",
    "converts full legacy atmosphere hash to query string",
  );

  assert.equal(
    redirectLegacyHash("#campaign=c1", "?tab=session"),
    "?tab=session&campaign=c1",
    "preserves existing query params while overlaying legacy fragment",
  );

  assert.equal(
    redirectLegacyHash("campaign=c1&session=s2"),
    "?campaign=c1&session=s2",
    "handles hash without leading # prefix gracefully",
  );

  assert.equal(redirectLegacyHash("#"), null, "empty hash symbol is ignored");
  assert.equal(redirectLegacyHash(""), null, "empty string is ignored");
  assert.equal(redirectLegacyHash("   "), null, "whitespace is ignored");

  // Malformed inputs that a mutation deleting `if (!keys.length) return null` would
  // slip past: "#=x" has no key (just a bare "=x"), and a hash made only of empty
  // keys with values must also be rejected, not turned into "?=x"/"?=1&=2".
  assert.equal(redirectLegacyHash("#=x"), null, "value with no key is ignored");
  assert.equal(redirectLegacyHash("#=1&=2"), null, "multiple empty-key pairs are ignored");
  assert.equal(redirectLegacyHash("#  =x"), null, "whitespace-only key is ignored");
  assert.equal(
    redirectLegacyHash("#=x&campaign=c1"),
    "?campaign=c1",
    "a real key survives alongside a discarded empty-key pair",
  );
});

test("resolveCurrentCampaignId handles empty list, stored ID hit, and fallback to first campaign", () => {
  const campaigns = [
    { id: "camp-alpha", name: "Curse of Strahd" },
    { id: "camp-beta", name: "Tomb of Annihilation" },
  ];

  assert.equal(resolveCurrentCampaignId(null, []), null, "empty campaigns list resolves to null");
  assert.equal(resolveCurrentCampaignId("camp-alpha", []), null, "empty list resolves to null even if id stored");

  assert.equal(
    resolveCurrentCampaignId("camp-beta", campaigns),
    "camp-beta",
    "stored valid id is preserved",
  );

  assert.equal(
    resolveCurrentCampaignId("camp-deleted", campaigns),
    "camp-alpha",
    "stale stored id falls back to first available campaign",
  );

  assert.equal(
    resolveCurrentCampaignId(null, campaigns),
    "camp-alpha",
    "no stored id defaults to first available campaign",
  );
});

test("isDeleteConfirmed accepts 'delete' in any casing with surrounding whitespace and rejects invalid inputs", () => {
  // Accepted variations
  assert.equal(isDeleteConfirmed("delete"), true);
  assert.equal(isDeleteConfirmed("DELETE"), true);
  assert.equal(isDeleteConfirmed("Delete"), true);
  assert.equal(isDeleteConfirmed("  DeLeTe  "), true);
  assert.equal(isDeleteConfirmed("\tdelete\n"), true);

  // Rejected inputs
  assert.equal(isDeleteConfirmed(""), false);
  assert.equal(isDeleteConfirmed("   "), false);
  assert.equal(isDeleteConfirmed("del"), false);
  assert.equal(isDeleteConfirmed("deleted"), false);
  assert.equal(isDeleteConfirmed("remove"), false);
  assert.equal(isDeleteConfirmed("delete please"), false);
});
