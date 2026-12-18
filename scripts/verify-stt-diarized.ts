// One-off verification for the diarized-STT verification: real webm chunks -> OpenRouterDiarizedTranscriptionProvider -> analyst.
// usage: npx tsx scripts/verify-stt-diarized.ts [chunk numbers...]
import { config } from "../src/config.js";
import { OpenRouterDiarizedTranscriptionProvider } from "../src/transcription/openrouter-diarized.js";
import { OpenRouterProvider } from "../src/llm/openrouter.js";
import { analyzeScene } from "../src/llm/scene-analysis.js";
import { readFile } from "node:fs/promises";

const SESSION = "data/campaigns/001-campaign/sessions/2026-01-01_120000-demo";
const nums = process.argv.slice(2).length ? process.argv.slice(2) : ["002", "004", "005"];

const stt = new OpenRouterDiarizedTranscriptionProvider(config.openrouterApiKey, () => "microsoft/mai-transcribe-2", {
  log: (m) => console.error("  " + m),
});
const llm = new OpenRouterProvider(config.openrouterApiKey, () => config.openrouterModel);
const campaign = JSON.parse(await readFile("data/campaigns/001-campaign/campaign.json", "utf-8"));
const gm = campaign.characters.find((c: { name: string }) => c.name === "Game Master");
const party = campaign.characters.filter((c: { name: string }) => c.name !== "Game Master");

for (const n of nums) {
  const audioPath = `${SESSION}/audio/chunk-${n}.webm`;
  console.log(`\n=== chunk-${n} (${audioPath})`);
  const t0 = Date.now();
  const r = await stt.transcribe({ audioPath, format: "webm" });
  console.log(`  transcribed in ${Date.now() - t0}ms`);
  console.log("--- old (Groq whisper) transcript:");
  console.log((await readFile(`${SESSION}/transcripts/chunk-${n}.txt`, "utf-8")).trim());
  console.log("--- new diarized transcript:");
  console.log(r.text);
  if (process.env.WITH_ANALYST) {
    const a = await analyzeScene(llm, {
      campaignName: campaign.name,
      gameMasterName: gm?.name,
      characters: party.map((c: { name: string; description: string }) => ({ name: c.name, description: c.description })),
      transcript: r.text,
    });
    console.log("--- analyst:");
    console.log(JSON.stringify({ summary: a.summary, scene: a.current_scene, generate_image: a.generate_image, reason: a.reason, character_actions: a.character_actions }, null, 1));
  }
}
