import type { PgBoss } from "pg-boss";
import type { CampaignManager } from "../campaign/campaign-manager.js";
import { isVisualReady } from "../campaign/campaign-manager.js";
import type { CampaignCharacter, Campaign } from "../types.js";
import { QUEUES } from "./boss.js";

export interface VisualCharacterJobData {
  campaignId: string;
}

export type GenerateVisual = (campaign: Campaign, character: CampaignCharacter) => Promise<{ visual: string; anchor?: string }>;

/**
 * ADR §3.1 `visual.character`: singletonKey `campaign:<id>:char:<charId>`.
 * One job attempt processes every character of the campaign still needing
 * a visual (mirrors VisualWorkflow.run()'s per-character loop) — captures
 * the revision via CampaignManager.beginVisual/finishVisual (the same
 * "captured revision" commit-or-noop rule that already guards concurrent
 * writers, S4 in the ADR), then generates. Unlike the inline VisualWorkflow,
 * retry/backoff on failure is pg-boss's job (3 attempts, backoff per the
 * ADR's job catalogue) rather than the in-process attempts/timers map —
 * this handler makes exactly one attempt per character per job run.
 */
export async function registerVisualCharacter(boss: PgBoss, campaign: CampaignManager, generate: GenerateVisual): Promise<void> {
  await boss.createQueue(QUEUES.visualCharacter, { policy: "singleton", retryLimit: 3, retryDelay: 5 });
  await boss.work<VisualCharacterJobData>(QUEUES.visualCharacter, async ([job]) => {
    const { campaignId } = job.data;
    const data = await campaign.getCampaign(campaignId);
    for (const c of data.characters) {
      if (isVisualReady(c)) continue;
      const captured = await campaign.beginVisual(campaignId, c.id);
      if (!captured) continue;
      try {
        const generated = await generate(data, captured);
        if (!generated.visual.trim()) throw new Error("Empty appearance response");
        await campaign.finishVisual(campaignId, c.id, captured.visualRevision!, generated);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        await campaign.finishVisual(campaignId, c.id, captured.visualRevision!, { error: message });
        throw error; // let pg-boss retry with backoff
      }
    }
  });
}

export async function enqueueVisualCharacter(boss: PgBoss, campaignId: string): Promise<void> {
  await boss.send(QUEUES.visualCharacter, { campaignId }, { singletonKey: `campaign:${campaignId}` });
}
