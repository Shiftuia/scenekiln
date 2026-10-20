#!/usr/bin/env node
import pg from "pg";
import { config } from "../src/config.js";
import { buildSessionNotes } from "../src/knowledge/notes/notes-builder.js";
import { mergeSessionIntoCore } from "../src/knowledge/core/merge.js";
import { indexSessionKnowledge } from "../src/knowledge/indexing.js";
import { OpenRouterProvider } from "../src/llm/openrouter.js";
import { GroqProvider } from "../src/llm/groq.js";
import type { LLMProvider } from "../src/llm/provider.js";

const { Pool } = pg;

function printUsageAndExit() {
  console.log(`
Usage:
  node scripts/notes-build.js <campaignId> <sessionId> [--force] [--dry-run]
  tsx scripts/notes-build.ts <campaignId> <sessionId> [--force] [--dry-run]

Options:
  --force    Force rebuilding notes even if status is already 'done'
  --dry-run  Count tokens and estimate USD cost without making real provider calls
`);
  process.exit(1);
}

async function main() {
  const args = process.argv.slice(2);
  const flags = new Set(args.filter((a) => a.startsWith("--")));
  const posArgs = args.filter((a) => !a.startsWith("--"));

  if (posArgs.length < 2) {
    printUsageAndExit();
  }

  const [campaignId, sessionId] = posArgs;
  const force = flags.has("--force");
  const dryRun = flags.has("--dry-run");

  console.log(`[notes-build] Campaign: ${campaignId}, Session: ${sessionId}, Force: ${force}, DryRun: ${dryRun}`);

  const pool = new Pool();
  try {
    let llm: LLMProvider;
    if (config.llmProvider === "groq") {
      llm = new GroqProvider(config.groqApiKey, () => config.knowledgeNotesModel);
    } else {
      llm = new OpenRouterProvider(config.openrouterApiKey, () => config.knowledgeNotesModel);
    }

    const result = await buildSessionNotes(
      pool,
      config.campaignsDir,
      llm,
      campaignId,
      sessionId,
      { force, dryRun },
    );

    if (result.status === "dry_run") {
      console.log(`[notes-build] Dry run completed:`);
      console.log(`  Estimated tokens: ~${result.estimatedTokens}`);
      console.log(`  Estimated cost:   ~$${result.estimatedCostUsd?.toFixed(4)}`);
    } else if (result.status === "skipped_idempotent") {
      console.log(`[notes-build] Skipped (already done, use --force to rebuild). Notes ID: ${result.notesId}`);
    } else if (result.status === "skipped_insufficient_balance") {
      console.log(`[notes-build] Skipped due to insufficient balance.`);
    } else {
      console.log(`[notes-build] Successfully built session notes. Notes ID: ${result.notesId}`);
      if (result.result) {
        console.log(`  Model used:     ${result.result.model}`);
        console.log(`  Cost USD:       $${result.result.costUsd.toFixed(4)}`);
        console.log(`  Entities found: ${result.result.data.entities.length}`);
        console.log(`  Relations:      ${result.result.data.relations.length}`);
        console.log(`  Threads:        ${result.result.data.threads.length}`);
        console.log(`  Route stops:    ${result.result.data.route.length}`);
        console.log(`  Quotes total:   ${result.result.metrics.quotesTotal}`);
        console.log(`  Quotes dropped: ${result.result.metrics.quotesDropped}`);
        console.log(`  Removed overlap chars: ${result.result.metrics.removedChars}`);
      }

      console.log(`[notes-build] Merging session into campaign core...`);
      const dbSessionRes = await pool.query<{ id: number }>(
        typeof sessionId === "number" || /^\d+$/.test(String(sessionId))
          ? "SELECT id FROM game_sessions WHERE campaign_id = $1 AND id = $2"
          : "SELECT id FROM game_sessions WHERE campaign_id = $1 AND slug = $2",
        [campaignId, sessionId],
      );
      if (dbSessionRes.rows[0]) {
        await mergeSessionIntoCore({
          pool,
          llm,
          campaignId,
          sessionId: dbSessionRes.rows[0].id,
        });
        console.log(`[notes-build] Campaign core merged successfully.`);

        console.log(`[notes-build] Indexing session into retrieval chunks...`);
        const indexRes = await indexSessionKnowledge(pool, config.campaignsDir, campaignId, dbSessionRes.rows[0].id);
        console.log(`[notes-build] Indexed ${indexRes.recordsCount} records, ${indexRes.passagesCount} passages (embeddings: ${indexRes.hasEmbeddings}).`);
      }
    }
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error("[notes-build] Error:", err);
  process.exit(1);
});
