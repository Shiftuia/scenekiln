// One-off verification for the silent-chunk guard: run it against the real
// chunks of a session plus synthetic silent/short webms. Usage:
//   npx tsx scripts/verify-chunk-guard.ts data/campaigns/001-campaign/sessions/<id>/audio /tmp/silent30.webm /tmp/short5.webm
import { readdir } from "node:fs/promises";
import path from "node:path";
import { evaluateAudioChunk } from "../src/pipeline/chunk-guard.js";

const args = process.argv.slice(2);
const files: string[] = [];
for (const a of args) {
  if (a.endsWith(".webm") || a.endsWith(".wav") || a.endsWith(".mp3")) files.push(a);
  else for (const f of (await readdir(a)).sort()) files.push(path.join(a, f));
}
for (const f of files) {
  const v = await evaluateAudioChunk(f);
  const rate = v.durationSeconds ? Math.round(v.bytes / v.durationSeconds) : "?";
  console.log(
    `${path.basename(f).padEnd(16)} ${String(v.bytes).padStart(8)} B  ${(v.durationSeconds?.toFixed(1) ?? "?").padStart(6)} s  ${String(rate).padStart(6)} B/s  ->  ${v.skip ? `SKIP (${v.detail})` : "pass"}`,
  );
}
