#!/usr/bin/env tsx
/**
 * JSON -> Postgres migration for campaigns/characters/memberships, plus
 * UUID re-keying of the on-disk campaign directory and every path/field
 * that references the old string id (see design doc §5 and the operator's
 * 2026-09-21 UUID reversal in §1). Run inside the app container (same
 * DATABASE_URL, same /app/data mount) via:
 *   docker exec scenekiln node scripts/migrate-json-to-postgres.js [--confirm] [--upload-media]
 *   (or: docker exec scenekiln node dist/scripts/migrate-json-to-postgres.js)
 * Default is --dry-run (no writes at all, DB or disk).
 */
import { readdir, readFile, rename } from "node:fs/promises";
import path from "node:path";
import pg from "pg";
import { randomUUID } from "node:crypto";
import { config } from "../src/config.js";
import { SELF_HOST_ACCOUNT_ID } from "../src/identity/identity.js";
import type { CampaignGraph } from "../src/facts/types.js";

const { Pool } = pg;

interface CliOpts {
  confirm: boolean;
  uploadMedia: boolean;
}

function parseArgs(argv: string[]): CliOpts {
  return {
    confirm: argv.includes("--confirm"),
    uploadMedia: argv.includes("--upload-media"),
  };
}

/** Rewrites every string field that is (or contains) an absolute `/app/data/campaigns/<oldId>/...` path onto the new UUID, recursively, in place. Non-path fields are left untouched — this only ever replaces occurrences of the old id segment. */
function rewriteIds(value: unknown, oldId: string, newId: string): unknown {
  if (typeof value === "string") {
    return value.includes(oldId) ? value.split(oldId).join(newId) : value;
  }
  if (Array.isArray(value)) return value.map((v) => rewriteIds(v, oldId, newId));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = rewriteIds(v, oldId, newId);
    return out;
  }
  return value;
}

/**
 * An old session.json field like audioPath/transcriptPath/imagePath was an
 * absolute (or campaignsDir-relative) fs path already rewritten (by
 * rewriteIds above) onto the new UUID — this converts it to the
 * object-store KEY the DB column expects (a path relative to campaignsDir,
 * forward-slash separated), per §4 of the data-layer design: "audio_key/
 * transcript_key/image_key columns store OBJECT-STORE KEYS, never raw fs
 * paths." Undefined/empty input -> null (no artifact).
 */
function toObjectKey(campaignsDir: string, absOrRelPath: string | undefined): string | null {
  if (!absOrRelPath) return null;
  const normalized = absOrRelPath.split(path.sep).join("/");
  const containerCampaignsPrefix = "/app/data/campaigns/";
  if (normalized.startsWith(containerCampaignsPrefix)) {
    return normalized.slice(containerCampaignsPrefix.length);
  }
  const abs = path.isAbsolute(absOrRelPath) ? absOrRelPath : path.join(campaignsDir, absOrRelPath);
  const key = path.relative(campaignsDir, abs).split(path.sep).join("/");
  if (key === ".." || key.startsWith("../")) {
    throw new Error(`Artifact path is outside campaignsDir: ${absOrRelPath}`);
  }
  return key;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const mode = opts.confirm ? "CONFIRM (writing)" : "DRY-RUN (no writes)";
  console.log(`[migrate] mode: ${mode}`);

  const pool = new Pool({ connectionString: config.databaseUrl });
  const campaignsDir = config.campaignsDir;

  let campaignDirNames: string[];
  try {
    campaignDirNames = (await readdir(campaignsDir, { withFileTypes: true }))
      .filter((e) => e.isDirectory())
      .map((e) => e.name);
  } catch {
    console.log(`[migrate] no campaigns directory at ${campaignsDir}; nothing to do`);
    await pool.end();
    return;
  }

  let migratedCampaigns = 0;
  let migratedCharacters = 0;
  let migratedSessions = 0;
  let migratedChunks = 0;
  let migratedFactNodes = 0;
  let migratedFactEdges = 0;

  for (const legacySlug of campaignDirNames) {
    const oldRoot = path.join(campaignsDir, legacySlug);
    const campaignFile = path.join(oldRoot, "campaign.json");
    let campaign: (Record<string, unknown> & { id: string; name: string; characters?: unknown[] }) | undefined;
    try {
      campaign = JSON.parse(await readFile(campaignFile, "utf-8")) as Record<string, unknown> & { id: string; name: string; characters?: unknown[] };
    } catch {
      // The campaign migration deletes its obsolete campaign.json after it
      // moves campaign metadata into Postgres, but legacy session.json files
      // remain until this migration runs. Keep processing a directory
      // already known to Postgres instead of stranding those sessions.
    }

    // Idempotent id resolution: a pre-campaign-migration directory is found
    // by legacy_slug; a UUID directory whose campaign.json was already
    // deleted is found directly by its current id.
    const existing = await pool.query<{ id: string }>(
      "SELECT id FROM campaigns WHERE legacy_slug = $1 OR id::text = $1",
      [legacySlug],
    );
    if (!campaign && !existing.rows[0]) {
      console.log(`[migrate] skip ${legacySlug}: no campaign.json or Postgres campaign`);
      continue;
    }
    const newId = existing.rows[0]?.id ?? randomUUID();
    const alreadyMigrated = existing.rowCount! > 0;

    console.log(campaign
      ? `[migrate] campaign "${campaign.name}" (${legacySlug}) -> ${newId}${alreadyMigrated ? " (re-run, id already assigned)" : ""}`
      : `[migrate] campaign ${newId}: Postgres metadata already migrated; migrating sessions only`);

    const { characters: rawCharacters, id: _oldId, ...campaignRest } = campaign ?? { characters: [] };
    const rewrittenCampaign = rewriteIds({ ...campaignRest }, legacySlug, newId) as Record<string, unknown>;
    const characters = ((rawCharacters ?? []) as Record<string, unknown>[]).map((c) => rewriteIds(c, legacySlug, newId) as Record<string, unknown>);

    console.log(`[migrate]   characters: ${characters.length}`);
    if (campaign) migratedCampaigns++;
    migratedCharacters += characters.length;

    // Sessions on disk: rewrite campaignId + every path field inside each session.json.
    const sessionsRoot = path.join(oldRoot, "sessions");
    let sessionIds: string[] = [];
    try {
      sessionIds = (await readdir(sessionsRoot, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name);
    } catch { /* no sessions directory yet */ }
    const rewrittenSessions: { id: string; file: string; data: Record<string, unknown> }[] = [];
    for (const sessionId of sessionIds) {
      const sessionFile = path.join(sessionsRoot, sessionId, "session.json");
      try {
        const sessionRaw = JSON.parse(await readFile(sessionFile, "utf-8")) as Record<string, unknown>;
        const rewrittenSession = rewriteIds(sessionRaw, legacySlug, newId) as Record<string, unknown>;
        rewrittenSessions.push({ id: sessionId, file: sessionFile, data: rewrittenSession });
        migratedChunks += ((sessionRaw.chunks ?? []) as unknown[]).length;
      } catch {
        console.log(`[migrate]   skip session ${sessionId}: no session.json`);
      }
    }
    migratedSessions += rewrittenSessions.length;
    console.log(`[migrate]   sessions: ${rewrittenSessions.length} (${migratedChunks} chunks total so far)`);

    // Fact graph: data/campaigns/<legacySlug>/graph.json -> fact_nodes/fact_edges
    // (design doc §1/§5 card 5). Node/edge ids inside graph.json are already
    // randomUUID()-minted by the old CampaignGraphManager and never embed the
    // campaign slug, so no rewriteIds() pass is needed here — only campaign_id
    // (the new UUID) needs attaching.
    let graph: CampaignGraph | undefined;
    try {
      graph = JSON.parse(await readFile(path.join(oldRoot, "graph.json"), "utf-8")) as CampaignGraph;
    } catch { /* no graph.json yet */ }
    if (graph) {
      migratedFactNodes += graph.nodes.length;
      migratedFactEdges += graph.edges.length;
      console.log(`[migrate]   facts: ${graph.nodes.length} nodes, ${graph.edges.length} edges`);
    }

    if (!opts.confirm) continue;

    // 1. DB: upsert campaign metadata only while migrating a legacy
    // campaign.json. A UUID directory left by the campaign migration already
    // has its campaign/membership/characters in Postgres; this pass adds only
    // its still-legacy sessions and chunks.
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      if (campaign) {
        const { name, ...data } = rewrittenCampaign as { name: string; [k: string]: unknown };
        await client.query(
          `INSERT INTO campaigns (id, name, legacy_slug, owner_account_id, data)
           VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (id) DO UPDATE SET name = $2, data = $5, updated_at = now()`,
          [newId, name, legacySlug, SELF_HOST_ACCOUNT_ID, JSON.stringify(data)],
        );
        await client.query(
          `INSERT INTO memberships (campaign_id, account_id, role)
           VALUES ($1, $2, 'owner')
           ON CONFLICT (campaign_id, account_id) DO NOTHING`,
          [newId, SELF_HOST_ACCOUNT_ID],
        );
        for (const character of characters) {
          await client.query(
            `INSERT INTO characters (campaign_id, data) VALUES ($1, $2)
             ON CONFLICT (campaign_id, (data ->> 'id')) DO UPDATE SET data = $2, updated_at = now()`,
            [newId, JSON.stringify(character)],
          );
        }
      }
      // Sessions + chunks: rewrittenSessions already has campaignId (and any
      // path-shaped field) rewritten from the old legacySlug onto newId via
      // rewriteIds() above — audio_key/transcript_key/image_key below store
      // the object-store KEY (a path relative to campaignsDir), which after
      // the disk rename (step 2) is `<newId>/sessions/<sessionId>/...`, same
      // scheme the app itself uses (see sessionDirs() in session-manager.ts).
      for (const session of rewrittenSessions) {
        const s = session.data as Record<string, unknown> & { chunks?: Record<string, unknown>[] };
        const chunks = s.chunks ?? [];
        const sessionRes = await client.query<{ id: number }>(
          `INSERT INTO game_sessions (campaign_id, slug, name, initial_description, chunk_duration_seconds, current_scene, last_summary, previous_image_key, previous_image_description, fact_extraction_status, fact_extraction_error, test_mode, logs, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
           ON CONFLICT (campaign_id, slug) DO UPDATE SET
             name = $3, initial_description = $4, chunk_duration_seconds = $5, current_scene = $6, last_summary = $7,
             previous_image_key = $8, previous_image_description = $9, fact_extraction_status = $10, fact_extraction_error = $11,
             test_mode = $12, logs = $13, updated_at = $15
           RETURNING id`,
          [
            newId,
            session.id,
            (s.name as string | undefined) ?? null,
            (s.initialDescription as string | undefined) ?? null,
            (s.chunkDurationSeconds as number | undefined) ?? 600,
            s.currentScene ? JSON.stringify(s.currentScene) : null,
            (s.lastSummary as string | undefined) ?? null,
            toObjectKey(campaignsDir, s.previousImagePath as string | undefined),
            (s.previousImageDescription as string | undefined) ?? null,
            (s.factExtractionStatus as string | undefined) ?? null,
            (s.factExtractionError as string | undefined) ?? null,
            !!s.testMode,
            JSON.stringify(s.logs ?? []),
            (s.createdAt as string | undefined) ?? new Date().toISOString(),
            (s.updatedAt as string | undefined) ?? new Date().toISOString(),
          ],
        );
        const dbSessionId = sessionRes.rows[0].id;
        for (const chunk of chunks) {
          await client.query(
            `INSERT INTO chunks (session_id, index, audio_key, transcript_key, image_key, status, error, analysis, skip_reason, composed_image_prompt, started_at, completed_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
             ON CONFLICT (session_id, index) DO UPDATE SET
               audio_key = $3, transcript_key = $4, image_key = $5, status = $6, error = $7, analysis = $8, skip_reason = $9, composed_image_prompt = $10, completed_at = $12`,
            [
              dbSessionId,
              chunk.index as number,
              toObjectKey(campaignsDir, chunk.audioPath as string | undefined),
              toObjectKey(campaignsDir, chunk.transcriptPath as string | undefined),
              toObjectKey(campaignsDir, chunk.imagePath as string | undefined),
              (chunk.status as string | undefined) ?? "DONE",
              (chunk.error as string | undefined) ?? null,
              chunk.analysis ? JSON.stringify(chunk.analysis) : null,
              (chunk.skipReason as string | undefined) ?? null,
              (chunk.composedImagePrompt as string | undefined) ?? null,
              (chunk.startedAt as string | undefined) ?? new Date().toISOString(),
              (chunk.completedAt as string | undefined) ?? null,
            ],
          );
        }
      }
      // Fact graph: append-only INSERT ... ON CONFLICT (id) DO NOTHING — ids
      // are the graph.json-minted UUIDs themselves, so a re-run just skips
      // rows already present instead of duplicating (no update needed since
      // the source file doesn't change once already fully migrated).
      if (graph) {
        for (const n of graph.nodes) {
          await client.query(
            `INSERT INTO fact_nodes (id, campaign_id, type, name, aliases, description, first_seen_session_id, updated_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT (id) DO NOTHING`,
            [n.id, newId, n.type, n.name, JSON.stringify(n.aliases), n.description, n.firstSeenSessionId, n.updatedAt],
          );
        }
        for (const e of graph.edges) {
          await client.query(
            `INSERT INTO fact_edges (id, type, from_id, to_id, description, session_id, chunk_id, supersedes, created_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) ON CONFLICT (id) DO NOTHING`,
            [e.id, e.type, e.fromId, e.toId, e.description, e.sessionId, e.chunkId ?? null, e.supersedes ?? null, e.createdAt],
          );
        }
      }
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }

    // 2. Disk: rename the campaign directory to the new UUID. Session.json
    // files themselves are no longer read by the app (see step 1 above,
    // which already migrated their content into Postgres) — audio/transcript/
    // image bytes stay on disk unchanged, just under the renamed directory.
    const newRoot = path.join(campaignsDir, newId);
    if (oldRoot !== newRoot) {
      try {
        await rename(oldRoot, newRoot);
        console.log(`[migrate]   renamed ${legacySlug} -> ${newId} on disk`);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
          // Already renamed by a previous confirm run for this campaign.
        } else {
          throw err;
        }
      }
    }

    console.log(`[migrate]   done: ${legacySlug} -> ${newId}`);
  }

  console.log(`[migrate] totals: campaigns=${migratedCampaigns} characters=${migratedCharacters} sessions=${migratedSessions} chunks=${migratedChunks} factNodes=${migratedFactNodes} factEdges=${migratedFactEdges}`);

  if (!opts.confirm) {
    console.log("[migrate] dry-run complete — re-run with --confirm to write to Postgres and rename directories.");
  }

  await pool.end();
}

main().catch((err) => {
  console.error("[migrate] FATAL:", err);
  process.exit(1);
});
