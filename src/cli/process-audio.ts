/**
 * Manual test harness: runs transcription + scene analysis (+ optional image
 * generation) on an existing .wav file, without recording or the server.
 *
 * Usage: npm run process-audio ./test-data/example.wav
 *
 * The bundled test-data/example.wav is a synthetic tone sweep — it exercises
 * the plumbing, and it contains no speech and no personal data.
 */
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { config } from "../config.js";
import { OpenRouterTranscriptionProvider } from "../transcription/openrouter.js";
import { OpenRouterProvider } from "../llm/openrouter.js";
import { OpenRouterImageProvider } from "../image/openrouter.js";
import { analyzeScene } from "../llm/scene-analysis.js";

async function main() {
  const audioPath = process.argv[2];
  if (!audioPath) {
    console.error("Usage: npm run process-audio <path-to-wav-file>");
    process.exit(1);
  }

  console.log(`Transcribing ${audioPath} with model ${config.transcriptionModel} (via OpenRouter)...`);
  const transcription = new OpenRouterTranscriptionProvider(config.openrouterApiKey, () => config.transcriptionModel);
  const { text: transcript } = await transcription.transcribe({ audioPath, format: "wav" });
  console.log("\n--- TRANSCRIPT ---\n");
  console.log(transcript);

  console.log(`\nAnalyzing scene with model ${config.openrouterModel}...`);
  const llm = new OpenRouterProvider(config.openrouterApiKey, () => config.openrouterModel);
  const analysis = await analyzeScene(llm, { transcript });
  console.log("\n--- SCENE ANALYSIS ---\n");
  console.log(JSON.stringify(analysis, null, 2));

  if (analysis.generate_image) {
    console.log(`\nGenerating image with model ${config.imageModel} (via OpenRouter)...`);
    const image = new OpenRouterImageProvider(async () => config.openrouterApiKey, () => config.imageModel);
    const result = await image.generateImage({ prompt: analysis.image_prompt, aspectRatio: "16:9" });
    const outPath = path.join(path.dirname(audioPath), "cli-test-output.png");
    await writeFile(outPath, result.imageBuffer);
    console.log(`\nImage written to ${outPath}`);
  } else {
    console.log(`\nNo image generated: ${analysis.reason}`);
  }
}

main().catch((err) => {
  console.error("process-audio failed:", err);
  process.exit(1);
});
