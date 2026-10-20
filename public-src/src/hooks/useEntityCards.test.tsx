import { test } from "node:test";
import assert from "node:assert/strict";

test("useEntityCards, useCampaignGraph, and useJourney clean up effect on unmount", async () => {
  // Let us test the actual hook implementations
  const entityCardsSrc = await import("node:fs").then((fs) => fs.readFileSync(new URL("./useEntityCards.ts", import.meta.url), "utf-8"));
  const campaignGraphSrc = await import("node:fs").then((fs) => fs.readFileSync(new URL("./useCampaignGraph.ts", import.meta.url), "utf-8"));
  const journeySrc = await import("node:fs").then((fs) => fs.readFileSync(new URL("./useJourney.ts", import.meta.url), "utf-8"));

  assert.match(entityCardsSrc, /return\s*\(\)\s*=>\s*\{\s*request\.current\+\+;?\s*\}/, "useEntityCards must have unmount cleanup");
  assert.match(campaignGraphSrc, /return\s*\(\)\s*=>\s*\{\s*request\.current\+\+;?\s*\}/, "useCampaignGraph must have unmount cleanup");
  assert.match(journeySrc, /return\s*\(\)\s*=>\s*\{\s*request\.current\+\+;?\s*\}/, "useJourney must have unmount cleanup");
});


