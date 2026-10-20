#!/usr/bin/env node
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runKnowledgeV2Eval } from "../../src/knowledge/eval-harness.js";

export * from "../../src/knowledge/eval-harness.js";

function printUsageAndExit(code = 1): never {
  console.log(`
Usage:
  tsx scripts/eval/knowledge-v2.ts [options]
  node dist/scripts/eval/knowledge-v2.js [options]

Environment Variables:
  KV2_EVAL_TRANSCRIPTS_DIR   Path to directory with transcripts (required)
  KV2_EVAL_QUESTIONS          Path to questions.json (required)
  KV2_EVAL_GOLD               Path to golden set json (optional)
  KV2_EVAL_OUT                Output directory (default: ./eval-out)
  KV2_EVAL_STOP_USD           Hard budget limit in USD (required, no default)
  KV2_EVAL_JUDGE_MODEL        Judge model (default: openai/gpt-6.1-sol)
  KV2_EVAL_ANSWER_MODEL       Answer model (default: google/gemini-3.1-flash-lite)
  KV2_EVAL_NOTES_MODEL        Notes extraction model (default: openai/gpt-6-luna)
  KV2_EVAL_I_KNOW             Set to 1 to bypass live DB protection
  DATABASE_URL                PostgreSQL database URL (must be disposable/temporary)

Flags:
  --dry-run                  Compute sizes and estimated cost without making calls
  --force                    Allow writing into an outDir with a foreign REPORT.md
  --transcripts-dir <path>   Override KV2_EVAL_TRANSCRIPTS_DIR
  --questions <path>         Override KV2_EVAL_QUESTIONS
  --gold <path>              Override KV2_EVAL_GOLD
  --out <path>               Override KV2_EVAL_OUT
  --stop-usd <number>        Override KV2_EVAL_STOP_USD
`);
  process.exit(code);
}

export async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const flags = new Map<string, string>();
  const boolFlags = new Set<string>();

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--help" || arg === "-h") {
      printUsageAndExit(0);
    } else if (arg === "--dry-run") {
      boolFlags.add("--dry-run");
    } else if (arg === "--force") {
      boolFlags.add("--force");
    } else if (arg.startsWith("--") && i + 1 < args.length && !args[i + 1].startsWith("--")) {
      flags.set(arg, args[++i]);
    }
  }

  const dryRun = boolFlags.has("--dry-run") || process.env.KV2_EVAL_DRY_RUN === "1";
  const force = boolFlags.has("--force") || process.env.KV2_EVAL_FORCE === "1";

  const transcriptsDir = flags.get("--transcripts-dir") || process.env.KV2_EVAL_TRANSCRIPTS_DIR;
  const questionsPath = flags.get("--questions") || process.env.KV2_EVAL_QUESTIONS;
  const goldPath = flags.get("--gold") || process.env.KV2_EVAL_GOLD;
  const outDir = flags.get("--out") || process.env.KV2_EVAL_OUT || path.join(process.cwd(), "eval-out");
  const stopUsdStr = flags.get("--stop-usd") || process.env.KV2_EVAL_STOP_USD;
  const stopUsd = stopUsdStr ? parseFloat(stopUsdStr) : NaN;

  if (!transcriptsDir || !questionsPath) {
    console.error("Error: transcripts directory and questions path are required.");
    printUsageAndExit();
  }

  if (!dryRun && (isNaN(stopUsd) || stopUsd <= 0)) {
    console.error("Error: KV2_EVAL_STOP_USD is required and must be a positive number.");
    process.exit(1);
  }

  console.log(`[kv2-eval] Starting evaluation harness...`);
  console.log(`  Transcripts: ${transcriptsDir}`);
  console.log(`  Questions:   ${questionsPath}`);
  console.log(`  Output dir:  ${outDir}`);
  console.log(`  Dry run:     ${dryRun}`);
  if (!dryRun) {
    console.log(`  Stop USD:    $${stopUsd}`);
  }

  const result = await runKnowledgeV2Eval({
    transcriptsDir,
    questionsPath,
    goldPath,
    outDir,
    stopUsd,
    dryRun,
    force,
    databaseUrl: process.env.DATABASE_URL,
  });

  console.log(`[kv2-eval] Completed successfully.`);
  console.log(`  Report written to: ${path.join(outDir, "REPORT.md")}`);
  console.log(`  Scores written to: ${path.join(outDir, "scores.json")}`);
  if (!dryRun) {
    console.log(`  Total spent: $${result.totalSpentUsd.toFixed(4)}`);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main().catch((err) => {
    console.error("[kv2-eval] Fatal error:", err);
    process.exit(1);
  });
}
