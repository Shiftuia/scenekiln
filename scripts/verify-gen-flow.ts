/**
 * One-off verification harness for the visual-card + composed-prompt flow.
 *
 *   npx tsx scripts/verify-gen-flow.ts cards            -> propose cards for the current campaign, print JSON
 *   npx tsx scripts/verify-gen-flow.ts analyze <chunk>  -> run scene analysis on a saved transcript, print analysis + composed prompt
 *   npx tsx scripts/verify-gen-flow.ts image <chunk>    -> analyze + generate a real image to /tmp/gen-flow-<chunk>.jpg
 *
 * Reads keys from .env. Uses data/campaigns/001-campaign and the 2026-09-08 session by default
 * (override with CAMPAIGN_ID / SESSION_ID env vars).
 */
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { config } from "../src/config.js";
import { CampaignManager } from "../src/campaign/campaign-manager.js";
import { OpenRouterProvider } from "../src/llm/openrouter.js";
import { OpenRouterImageProvider } from "../src/image/openrouter.js";
import { analyzeScene } from "../src/llm/scene-analysis.js";
import { composeImagePrompt } from "../src/image/compose-prompt.js";
import { createOpenRouterVisionCompletion, generateVisualCards } from "../src/llm/visual-cards.js";
import { extensionForMimeType } from "../src/image/mime.js";

const campaignId = process.env.CAMPAIGN_ID ?? "001-campaign";
const sessionId = process.env.SESSION_ID ?? "2026-01-01_120000-demo";
const analysisModel = process.env.ANALYSIS_MODEL ?? "google/gemini-3.1-flash-lite";

async function main() {
  const [mode, chunkId] = process.argv.slice(2);
  const campaigns = new CampaignManager(config.campaignsDir, config.currentCampaignFile);
  const campaign = await campaigns.getCampaign(campaignId);

  if (mode === "cards") {
    const photo = await campaigns.getCampaignPhotoOriginal(campaignId);
    const cards = await generateVisualCards(createOpenRouterVisionCompletion(config.openrouterApiKey), {
      roster: campaign.characters.map((c) => ({ id: c.id, name: c.name, description: c.description })),
      photo,
    });
    console.log(JSON.stringify(cards, null, 2));
    return;
  }

  if (!chunkId) throw new Error("chunk id required");
  const sessionDir = path.join(config.campaignsDir, campaignId, "sessions", sessionId);
  const transcript = await readFile(path.join(sessionDir, "transcripts", `${chunkId}.txt`), "utf-8");
  const session = JSON.parse(await readFile(path.join(sessionDir, "session.json"), "utf-8")) as {
    chunks: { id: string; analysis?: { current_scene: unknown; image_prompt: string }; imagePath?: string }[];
  };
  const idx = session.chunks.findIndex((c) => c.id === chunkId);
  const previousAnalyzed = session.chunks.slice(0, idx).reverse().find((c) => c.analysis);
  const previousImaged = session.chunks.slice(0, idx).reverse().find((c) => c.imagePath && c.analysis);

  const llm = new OpenRouterProvider(config.openrouterApiKey, () => analysisModel);
  const analysis = await analyzeScene(llm, {
    previousScene: previousAnalyzed?.analysis?.current_scene as never,
    previousImageDescription: previousImaged?.analysis?.image_prompt,
    campaignName: campaign.name,
    gameMasterName: campaign.gameMasterName,
    characters: campaign.characters,
    transcript,
  });
  console.log("--- ANALYSIS ---");
  console.log(JSON.stringify(analysis, null, 2));

  const photo = await campaigns.getCampaignPhoto(campaignId);
  const prompt = composeImagePrompt({
    stylePrompt: campaign.stylePrompt,
    scene: analysis.image_prompt,
    roster: campaign.characters,
    presentNames: analysis.current_scene.characters_present,
    characterActions: analysis.character_actions,
    hasReferencePhoto: Boolean(photo),
  });
  console.log("--- COMPOSED PROMPT ---");
  console.log(prompt);
  console.log("--- reference:", photo);

  if (mode === "image") {
    if (!analysis.generate_image) {
      console.log("analysis says no image; forcing generation for verification anyway");
    }
    const image = new OpenRouterImageProvider(config.openrouterApiKey, () => config.imageModel);
    const result = await image.generateImage({ prompt, aspectRatio: "16:9", referenceImage: photo });
    const out = `/tmp/gen-flow-${chunkId}.${extensionForMimeType(result.mimeType)}`;
    await writeFile(out, result.imageBuffer);
    console.log("--- IMAGE:", out, result.imageBuffer.length, "bytes");
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
