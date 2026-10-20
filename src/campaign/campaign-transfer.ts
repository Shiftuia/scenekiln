import { randomUUID } from "node:crypto";
import { createGzip, createGunzip } from "node:zlib";
import path from "node:path";
import { createWriteStream, createReadStream } from "node:fs";
import { stat, readFile, rm } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { Readable, type Writable } from "node:stream";
import { tmpdir } from "node:os";
import { once } from "node:events";
import { constants as bufferConstants } from "node:buffer";
import { z } from "zod";
import type pg from "pg";
import type { ObjectStore } from "../storage/object-store.js";
import type { CampaignGraphManager } from "../facts/graph-manager.js";
import { config } from "../config.js";

const FORMAT_VERSION = 1;
// Export/import limit: 512 MB to allow real multi-session campaigns with base64
// images to be fully exported and imported (UX review B3).
// In single-container self-host environments, reading the body via stream/temp file
// rather than a single Buffer in memory prevents V8 heap memory spikes and OOM.
export const MAX_ARCHIVE_BYTES = 512 * 1024 * 1024;
export const MAX_UNCOMPRESSED_BYTES = Math.min(512 * 1024 * 1024, bufferConstants.MAX_STRING_LENGTH);
export const MAX_MEDIA_BYTES = 75 * 1024 * 1024;
export const MAX_TOTAL_MEDIA_BYTES = 512 * 1024 * 1024;

const JsonValue = z.union([z.string(), z.number(), z.boolean(), z.null(), z.array(z.any()), z.record(z.any())]);

const CharacterArchiveSchema = z.object({
  name: z.string().min(1).max(500),
  id: z.string().min(1).max(200).optional(),
  description: z.string().max(50_000).optional(),
}).passthrough();

const FactNodeArchiveSchema = z.object({
  id: z.union([z.string().min(1), z.number()]),
  type: z.string().min(1).max(100),
  name: z.string().min(1).max(500),
}).passthrough();

const FactEdgeArchiveSchema = z.object({
  id: z.union([z.string().min(1), z.number()]),
  type: z.string().min(1).max(100),
  from_id: z.union([z.string().min(1), z.number()]),
  to_id: z.union([z.string().min(1), z.number()]),
}).passthrough();

const SessionArchiveItemSchema = z.object({
  session: z.object({
    slug: z.string().min(1).max(200),
  }).passthrough(),
  chunks: z.array(z.object({
    index: z.number().int().nonnegative(),
  }).passthrough()).max(100_000),
}).strict();

const ArchiveSchema = z.object({
  manifest: z.object({ formatVersion: z.literal(FORMAT_VERSION), exportId: z.string().uuid(), exportedAt: z.string().datetime(), applicationVersion: z.string().min(1), campaignId: z.string().uuid(), includesImages: z.boolean().optional() }).strict(),
  campaign: z.object({ name: z.string().min(1).max(10_000), language: z.string().min(1).max(100), data: z.record(JsonValue), characters: z.array(CharacterArchiveSchema).max(10_000) }).strict(),
  sessions: z.array(SessionArchiveItemSchema).max(10_000),
  facts: z.object({ nodes: z.array(FactNodeArchiveSchema).max(100_000), edges: z.array(FactEdgeArchiveSchema).max(100_000), changes: z.array(z.record(JsonValue)).max(500_000) }).strict(),
  cards: z.array(z.record(JsonValue)).max(100_000).optional(),
  media: z.array(z.object({ path: z.string().min(1).max(500), data: z.string().max(MAX_MEDIA_BYTES * 2) }).strict()).max(100_000),
}).strict();

type Archive = z.infer<typeof ArchiveSchema>;

function withoutImageReferences(data: Record<string, unknown>): Record<string, unknown> {
  const clean = { ...data };
  for (const field of ["campaignPhotoPath", "campaignPhotoUrl", "campaignPhotoReferencePath", "referenceCropPath", "referenceCropUrl", "activeReferenceImageId", "referenceCropSource"]) {
    delete clean[field];
  }
  return clean;
}

function withoutRecapImages(recap: unknown): unknown {
  if (!recap || typeof recap !== "object" || Array.isArray(recap)) return recap;
  const record = recap as Record<string, unknown>;
  return {
    ...record,
    segments: Array.isArray(record.segments) ? record.segments.map((segment: Record<string, unknown>) => {
      const { imagePath: _imagePath, ...text } = segment;
      return text;
    }) : record.segments,
  };
}

function isSafeRelativePath(value: string): boolean {
  return !path.isAbsolute(value) && value.split(/[\\/]/).every((part) => part !== "" && part !== "." && part !== "..");
}

/**
 * Lists every object under `<campaignId>/` via the store's own key
 * namespace (ADR §2 S15/S16: export must see whatever pod wrote each
 * artifact, not just this pod's local disk) — matches campaignDirs's
 * layout (campaignsDir/<id>/...), the same convention keyFor() in
 * campaign-manager.ts and session-manager.ts use. `listObjects` is a
 * narrower capability than the rest of ObjectStore (only DiskObjectStore
 * and S3ObjectStore need it, and only for this one call site), so it's
 * declared here rather than growing the shared interface every other
 * caller carries.
 */
export interface ListableObjectStore extends ObjectStore {
  /** Keys (relative to the store root) under `prefix`, recursively. */
  listObjects(prefix: string): Promise<string[]>;
}

function archiveError(error: unknown): Error {
  return new Error(`Invalid campaign archive: ${(error as Error).message}`);
}

async function decompressGzip(input: Buffer | string, maxUncompressedBytes: number): Promise<Buffer> {
  const sourceStream = typeof input === "string" ? createReadStream(input) : Readable.from(input);
  const gunzip = createGunzip();
  const chunks: Buffer[] = [];
  let totalBytes = 0;

  return new Promise<Buffer>((resolve, reject) => {
    gunzip.on("data", (chunk: Buffer) => {
      totalBytes += chunk.length;
      if (totalBytes > maxUncompressedBytes) {
        gunzip.destroy(new Error(`Decompression limit exceeded (${maxUncompressedBytes} bytes)`));
        return;
      }
      chunks.push(chunk);
    });

    gunzip.on("error", (err) => {
      reject(archiveError(err));
    });

    gunzip.on("end", () => {
      resolve(Buffer.concat(chunks));
    });

    sourceStream.on("error", (err: unknown) => {
      reject(archiveError(err));
    });

    sourceStream.pipe(gunzip);
  });
}

async function parseArchive(input: Buffer | string, options?: { maxUncompressedBytes?: number }): Promise<Archive> {
  const maxBytes = config.maxCampaignArchiveBytes ?? MAX_ARCHIVE_BYTES;
  const maxUncompressed = options?.maxUncompressedBytes ?? MAX_UNCOMPRESSED_BYTES;
  if (typeof input === "string") {
    const s = await stat(input);
    if (s.size === 0 || s.size > maxBytes) {
      throw new Error(`Archive exceeds the ${Math.round(maxBytes / (1024 * 1024))} MiB upload limit`);
    }
  } else {
    if (input.length === 0 || input.length > maxBytes) {
      throw new Error(`Archive exceeds the ${Math.round(maxBytes / (1024 * 1024))} MiB upload limit`);
    }
  }
  const decoded = await decompressGzip(input, maxUncompressed);
  try { return ArchiveSchema.parse(JSON.parse(decoded.toString("utf8"))); } catch (error) { throw archiveError(error); }
}

/**
 * A single gzip-compressed JSON archive. It is intentionally not a ZIP: no
 * archive paths are executed or extracted, which removes zip-slip and
 * zip-bomb classes while keeping one portable file. `objectStore` is
 * required (ADR §2 S17) — <id>/... keys are read through it, not
 * off local disk, so export works regardless of which pod wrote each file.
 */
async function streamCampaignArchive(
  pool: pg.Pool,
  objectStore: ListableObjectStore,
  campaignId: string,
  graph: CampaignGraphManager,
  destination: Writable,
  options?: { maxTotalMediaBytes?: number; includeImages?: boolean },
): Promise<void> {
  const includeImages = options?.includeImages === true;
  const campaign = await pool.query<{ name: string; language: string; data: Record<string, unknown> }>("SELECT name, language, data FROM campaigns WHERE id = $1", [campaignId]);
  if (campaign.rowCount === 0) throw new Error("Unknown campaign");
  const characters = await pool.query<{ data: Record<string, unknown> }>("SELECT data FROM characters WHERE campaign_id = $1 ORDER BY created_at", [campaignId]);
  // deleted_at IS NULL: a trashed (soft-deleted) session must not reappear
  // in an export while it's still in the 30-day undo window.
  const sessions = await pool.query<{ id: number; data: Record<string, unknown> }>("SELECT id, to_jsonb(game_sessions) - 'id' - 'campaign_id' AS data FROM game_sessions WHERE campaign_id = $1 AND deleted_at IS NULL ORDER BY created_at", [campaignId]);
  const snapshotSessions = [];
  for (const session of sessions.rows) {
    const chunks = await pool.query<{ data: Record<string, unknown> }>("SELECT to_jsonb(chunks) - 'id' - 'session_id' AS data FROM chunks WHERE session_id = $1 ORDER BY index", [session.id]);
    snapshotSessions.push({ session: includeImages ? session.data : { ...session.data, previous_image_key: null, recap: withoutRecapImages(session.data.recap) }, chunks: chunks.rows.map((row) => includeImages ? row.data : { ...row.data, image_key: null }) });
  }
  const nodes = await pool.query<{ id: string; data: Record<string, unknown> }>("SELECT id, to_jsonb(fact_nodes) - 'campaign_id' AS data FROM fact_nodes WHERE campaign_id = $1 ORDER BY created_at", [campaignId]);
  const edges = await pool.query<{ id: string; data: Record<string, unknown> }>("SELECT fe.id, to_jsonb(fe) AS data FROM fact_edges fe JOIN fact_nodes fn ON fn.id = fe.from_id WHERE fn.campaign_id = $1 ORDER BY fe.created_at", [campaignId]);
  // Same live-graph filter load()/previewSessionRemoval() apply: a fact
  // owned exclusively by a currently-trashed session must not leak into the
  // export either, for the same "the graph looks exactly as if it never
  // happened" reason the UI hides it — that hiding is time-bound (30-day
  // undo window) and reverses on restore, so these facts are genuinely
  // absent from history until then.
  const liveGraph = await graph.load(campaignId);
  const liveNodeIds = new Set(liveGraph.nodes.map((n) => n.id));
  const liveEdgeIds = new Set(liveGraph.edges.map((e) => e.id));
  const changes = await pool.query<{ data: Record<string, unknown> }>("SELECT to_jsonb(fact_change_events) - 'id' - 'campaign_id' AS data FROM fact_change_events WHERE campaign_id = $1 ORDER BY id", [campaignId]);
  const cards = await pool.query<{ data: Record<string, unknown> }>("SELECT to_jsonb(entity_cards) - 'campaign_id' AS data FROM entity_cards WHERE campaign_id = $1 ORDER BY created_at", [campaignId]);

  const prefix = `${campaignId}/`;
  const keys = await objectStore.listObjects(prefix);
  const mediaKeys = keys.filter((key) => {
    const relative = key.slice(prefix.length);
    if (!key.startsWith(prefix) || relative.split("/").includes("audio")) return false;
    return includeImages || /\.(?:txt|md|json|jsonl|srt|vtt|csv|yaml|yml)$/i.test(relative);
  });

  // TODO SR-02: image-inclusive exports can exceed the import decompression limit (the operator's batch-review notes (not in this repository)#sr-02).
  const maxTotalBytes = options?.maxTotalMediaBytes ?? config.maxCampaignArchiveBytes ?? MAX_TOTAL_MEDIA_BYTES;

  const manifest = {
    formatVersion: FORMAT_VERSION,
    exportId: randomUUID(),
    exportedAt: new Date().toISOString(),
    applicationVersion: "0.1.0",
    campaignId,
    includesImages: includeImages,
  };
  const campaignData = {
    ...campaign.rows[0],
    data: includeImages ? campaign.rows[0].data : withoutImageReferences(campaign.rows[0].data),
    characters: characters.rows.map((row) => includeImages ? row.data : withoutImageReferences(row.data)),
  };
  const factsData = {
    nodes: nodes.rows.filter((row) => liveNodeIds.has(row.id) || row.data.deleted_at != null).map((row) => row.data),
    edges: edges.rows.filter((row) => liveEdgeIds.has(row.id) || row.data.deleted_at != null).map((row) => row.data),
    changes: changes.rows.map((row) => row.data),
  };

  const gzip = createGzip({ level: 9 });
  const pipePromise = pipeline(gzip, destination);

  async function writeChunk(str: string | Buffer): Promise<void> {
    if (!gzip.write(str)) {
      await once(gzip, "drain");
    }
  }

  try {
    await writeChunk(
      `{"manifest":${JSON.stringify(manifest)},"campaign":${JSON.stringify(campaignData)},"sessions":${JSON.stringify(snapshotSessions)},"facts":${JSON.stringify(factsData)},"cards":${JSON.stringify(cards.rows.map((row) => row.data))},"media":[`
    );

    let totalMediaBytes = 0;
    for (let i = 0; i < mediaKeys.length; i++) {
      const key = mediaKeys[i];
      const relative = key.slice(prefix.length);
      const prefixStr = i > 0 ? `,{"path":${JSON.stringify(relative)},"data":"` : `{"path":${JSON.stringify(relative)},"data":"`;
      await writeChunk(prefixStr);

      const stream = await objectStore.getObjectStream(key);
      let fileBytes = 0;
      let remainder: Buffer | undefined;

      try {
        for await (const chunkRaw of stream) {
          const chunk = Buffer.isBuffer(chunkRaw) ? chunkRaw : Buffer.from(chunkRaw as string);
          fileBytes += chunk.length;
          totalMediaBytes += chunk.length;

          if (fileBytes > MAX_MEDIA_BYTES) {
            throw new Error("Campaign media exceeds export limit");
          }
          if (totalMediaBytes > maxTotalBytes) {
            throw new Error(`Campaign media exceeds export limit (${Math.round(maxTotalBytes / (1024 * 1024))} MB)`);
          }

          let buf = chunk;
          if (remainder && remainder.length > 0) {
            buf = Buffer.concat([remainder, chunk]);
            remainder = undefined;
          }
          const rem = buf.length % 3;
          if (rem > 0) {
            remainder = buf.subarray(buf.length - rem);
            buf = buf.subarray(0, buf.length - rem);
          }
          if (buf.length > 0) {
            await writeChunk(buf.toString("base64"));
          }
        }
      } catch (streamErr) {
        stream.destroy();
        throw streamErr;
      }

      if (remainder && remainder.length > 0) {
        await writeChunk(remainder.toString("base64"));
      }

      await writeChunk(`"}`);
    }

    gzip.end(`]}`);
    await pipePromise;
  } catch (err) {
    gzip.destroy(err as Error);
    await pipePromise.catch(() => undefined);
    throw err;
  }
}

/**
 * A single gzip-compressed JSON archive. It is intentionally not a ZIP: no
 * archive paths are executed or extracted, which removes zip-slip and
 * zip-bomb classes while keeping one portable file. `objectStore` is
 * required (ADR §2 S17) — <id>/... keys are read through it, not
 * off local disk, so export works regardless of which pod wrote each file.
 * Media is streamed through gzip (into a temp file or destination stream)
 * to avoid assembling large base64 buffers in V8 heap memory (BE-12).
 */
export async function exportCampaignArchive(
  pool: pg.Pool,
  objectStore: ListableObjectStore,
  campaignId: string,
  graph: CampaignGraphManager,
): Promise<Buffer>;
export async function exportCampaignArchive(
  pool: pg.Pool,
  objectStore: ListableObjectStore,
  campaignId: string,
  graph: CampaignGraphManager,
  target: string,
  options?: { maxTotalMediaBytes?: number; includeImages?: boolean },
): Promise<string>;
export async function exportCampaignArchive(
  pool: pg.Pool,
  objectStore: ListableObjectStore,
  campaignId: string,
  graph: CampaignGraphManager,
  target: Writable,
  options?: { maxTotalMediaBytes?: number; includeImages?: boolean },
): Promise<void>;
export async function exportCampaignArchive(
  pool: pg.Pool,
  objectStore: ListableObjectStore,
  campaignId: string,
  graph: CampaignGraphManager,
  target?: string | Writable,
  options?: { maxTotalMediaBytes?: number; includeImages?: boolean },
): Promise<Buffer | string | void> {
  if (typeof target === "string") {
    const outStream = createWriteStream(target);
    await streamCampaignArchive(pool, objectStore, campaignId, graph, outStream, options);
    return target;
  }
  if (target && typeof (target as Writable).write === "function") {
    await streamCampaignArchive(pool, objectStore, campaignId, graph, target as Writable, options);
    return;
  }
  const tempFile = path.join(tmpdir(), `scenekiln-export-${randomUUID()}.json.gz`);
  try {
    const outStream = createWriteStream(tempFile);
    await streamCampaignArchive(pool, objectStore, campaignId, graph, outStream, options);
    return await readFile(tempFile);
  } finally {
    await rm(tempFile, { force: true }).catch(() => undefined);
  }
}

function remapKey(key: string | null | undefined, oldId: string, newId: string): string | null | undefined {
  return key?.replaceAll(`${oldId}/`, `${newId}/`);
}

function remapObject<T>(value: T, oldId: string, newId: string): T {
  return JSON.parse(JSON.stringify(value).replaceAll(oldId, newId)) as T;
}

/**
 * Imports into a new campaign UUID. Re-keying makes cross-install collisions
 * impossible; campaign_imports makes retries of exactly the same file
 * idempotent. ADR §2 S17: media is `putObject`ed straight to its final
 * `<newId>/...` key — no staging directory, no rename. The
 * ObjectStore has no atomic multi-object commit, so a crash between the
 * media puts and the DB transaction below can leave orphaned objects under
 * the new id with no campaign row; that's acceptable (same class of orphan
 * `deleteCampaign` already tolerates on rm failure) and never leaves a
 * half-visible *old* campaign, which is the property that mattered.
 */
export async function importCampaignArchive(
  pool: pg.Pool,
  objectStore: ObjectStore,
  ownerAccountId: number,
  input: Buffer | string,
  options?: { maxUncompressedBytes?: number },
): Promise<{ campaignId: string; imported: boolean; skippedChangeEvents: number }> {
  const archive = await parseArchive(input, options);
  const oldId = archive.manifest.campaignId;
  const textOnly = archive.manifest.includesImages === false;
  const existing = await pool.query<{ campaign_id: string }>("SELECT campaign_id FROM campaign_imports WHERE export_id = $1", [archive.manifest.exportId]);
  if (existing.rowCount) return { campaignId: existing.rows[0].campaign_id, imported: false, skippedChangeEvents: 0 };
  const newId = randomUUID();
  for (const media of archive.media) {
    if (!isSafeRelativePath(media.path) || media.path.split("/").includes("audio")) throw new Error("Archive contains an unsafe media path");
    const bytes = Buffer.from(media.data, "base64");
    if (bytes.length > MAX_MEDIA_BYTES) throw new Error("Archive media file exceeds limit");
    await objectStore.putObject(`${newId}/${media.path}`, bytes, "application/octet-stream");
  }
  const nodeIds = new Map(archive.facts.nodes.map((node) => [String(node.id), randomUUID()]));
  const edgeIds = new Map(archive.facts.edges.map((edge) => [String(edge.id), randomUUID()]));
  const cardIds = new Map((archive.cards ?? []).map((card) => [String(card.id), randomUUID()]));
  const client = await pool.connect();
  let skippedChangeEvents = 0;
  try {
    await client.query("BEGIN");
    await client.query("INSERT INTO campaigns (id, name, legacy_slug, language, owner_account_id, data) VALUES ($1, $2, $3, $4, $5, $6)", [newId, archive.campaign.name, `import:${archive.manifest.exportId}`, archive.campaign.language, ownerAccountId, JSON.stringify(remapObject(textOnly ? withoutImageReferences(archive.campaign.data) : archive.campaign.data, oldId, newId))]);
    await client.query("INSERT INTO memberships (campaign_id, account_id, role) VALUES ($1, $2, 'owner')", [newId, ownerAccountId]);
    for (const character of archive.campaign.characters) await client.query("INSERT INTO characters (campaign_id, data) VALUES ($1, $2)", [newId, JSON.stringify(remapObject(textOnly ? withoutImageReferences(character) : character, oldId, newId))]);
    for (const item of archive.sessions) {
      const s = item.session;
      const result = await client.query<{ id: number }>(
        `INSERT INTO game_sessions (campaign_id, slug, name, initial_description, style_preset_id, style_custom_text, language, chunk_duration_seconds, current_scene, last_summary, previous_image_key, previous_image_description, fact_extraction_status, fact_extraction_error, test_mode, logs, created_at, updated_at, recap)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19) RETURNING id`,
        [newId, s.slug, s.name, s.initial_description, s.style_preset_id, s.style_custom_text, s.language, s.chunk_duration_seconds, s.current_scene ? JSON.stringify(s.current_scene) : null, s.last_summary, textOnly ? null : remapKey(s.previous_image_key as string | null, oldId, newId), s.previous_image_description, s.fact_extraction_status, s.fact_extraction_error, s.test_mode, JSON.stringify(s.logs ?? []), s.created_at, s.updated_at, s.recap ? JSON.stringify(textOnly ? withoutRecapImages(s.recap) : s.recap) : null],
      );
      for (const chunk of item.chunks) await client.query(
        `INSERT INTO chunks (session_id, index, audio_key, transcript_key, image_key, status, error, analysis, skip_reason, composed_image_prompt, started_at, completed_at, recap_caption, recap_caption_language, recap_caption_generated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
        [result.rows[0].id, chunk.index, null, remapKey(chunk.transcript_key as string | null, oldId, newId), textOnly ? null : remapKey(chunk.image_key as string | null, oldId, newId), chunk.status, chunk.error, chunk.analysis ? JSON.stringify(chunk.analysis) : null, chunk.skip_reason, chunk.composed_image_prompt, chunk.started_at, chunk.completed_at, chunk.recap_caption, chunk.recap_caption_language, chunk.recap_caption_generated_at],
      );
    }
    for (const node of archive.facts.nodes) await client.query(
      `INSERT INTO fact_nodes (id, campaign_id, type, name, aliases, description, first_seen_session_id, origin, version, deleted_at, created_at, updated_at, confidence, review_status)
              VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
             [nodeIds.get(String(node.id)), newId, node.type, node.name, JSON.stringify(node.aliases ?? []), node.description, node.first_seen_session_id, node.origin, node.version, node.deleted_at, node.created_at, node.updated_at, node.confidence ?? "high", node.review_status ?? "unreviewed"],
    );
    for (const edge of archive.facts.edges) await client.query(
      `INSERT INTO fact_edges (id, type, from_id, to_id, description, session_id, chunk_id, origin, version, supersedes, deleted_at, created_at, certainty, review_status)
              VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
             [edgeIds.get(String(edge.id)), edge.type, nodeIds.get(String(edge.from_id)), nodeIds.get(String(edge.to_id)), edge.description, edge.session_id, edge.chunk_id, edge.origin, edge.version, edge.supersedes ? edgeIds.get(String(edge.supersedes)) : null, edge.deleted_at, edge.created_at, edge.certainty ?? null, edge.review_status ?? "unreviewed"],
    );
    for (const card of archive.cards ?? []) {
      const links = Array.isArray(card.links) ? card.links.flatMap((link: { cardId: string; label: string }) => {
        const id = cardIds.get(link.cardId);
        return id ? [{ ...link, cardId: id }] : [];
      }) : [];
      await client.query(
        `INSERT INTO entity_cards (id, campaign_id, type, name, aliases, description, links, quotes, first_seen_session_id, last_seen_session_id, confidence, review_status, created_at, updated_at, deleted_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
        [cardIds.get(String(card.id)), newId, card.type, card.name, JSON.stringify(card.aliases ?? []), card.description, JSON.stringify(links), JSON.stringify(remapObject(card.quotes ?? [], oldId, newId)), card.first_seen_session_id, card.last_seen_session_id, card.confidence, card.review_status, card.created_at, card.updated_at, card.deleted_at],
      );
    }
    for (const change of archive.facts.changes) {
      // An old archive (exported before this fix) can still carry a change
      // event whose fact was hard-deleted before export: the id map has no
      // entry for it. Previously this inserted undefined -> NOT NULL
      // violation -> whole import ROLLBACK (UX review
      // B2). Skip it — the fact is genuinely gone and un-skippable here —
      // and surface the count so the caller can warn instead of silently
      // losing history.
      const factId = change.fact_kind === "node" ? nodeIds.get(String(change.fact_id)) : edgeIds.get(String(change.fact_id));
      if (!factId) { skippedChangeEvents++; continue; }
      await client.query(
        "INSERT INTO fact_change_events (campaign_id, fact_kind, fact_id, action, actor, session_id, occurred_at) VALUES ($1,$2,$3,$4,$5,$6,$7)",
        [newId, change.fact_kind, factId, change.action, change.actor, change.session_id, change.occurred_at],
      );
    }
    await client.query("INSERT INTO campaign_imports (export_id, campaign_id) VALUES ($1, $2)", [archive.manifest.exportId, newId]);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    await pool.query("DELETE FROM campaigns WHERE id = $1", [newId]).catch(() => undefined);
    for (const media of archive.media) {
      await objectStore.deleteObject(`${newId}/${media.path}`).catch(() => undefined);
    }
    if ((error as { code?: string })?.code === "23505") {
      const winner = await pool.query<{ campaign_id: string }>(
        "SELECT campaign_id FROM campaign_imports WHERE export_id = $1",
        [archive.manifest.exportId],
      );
      if (winner.rowCount) {
        return { campaignId: winner.rows[0].campaign_id, imported: false, skippedChangeEvents: 0 };
      }
      const winnerBySlug = await pool.query<{ id: string }>(
        "SELECT id FROM campaigns WHERE legacy_slug = $1",
        [`import:${archive.manifest.exportId}`],
      );
      if (winnerBySlug.rowCount) {
        return { campaignId: winnerBySlug.rows[0].id, imported: false, skippedChangeEvents: 0 };
      }
    }
    throw error;
  } finally { client.release(); }
  return { campaignId: newId, imported: true, skippedChangeEvents };
}
