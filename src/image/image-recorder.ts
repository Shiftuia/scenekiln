import { createHash } from "node:crypto";
import type pg from "pg";
import { usdToMicros } from "../costs/money.js";

/** One row's worth of provenance for the `images` passport table (migration 0035). */
export interface RecordImageInput {
  campaignId: string;
  kind: "scene" | "character_reference" | "recap" | "other";
  sessionId?: number;
  chunkIndex?: number;
  characterId?: string;
  storageKey: string;
  width?: number;
  height?: number;
  mime: string;
  source: "generated" | "uploaded" | "crop" | "stylized";
  model?: string;
  provider?: string;
  stylePresetId?: string;
  /** The resolved style block actually injected into the prompt (preset fragment or custom text) — hashed here, never stored verbatim (see the column's own doc comment). */
  styleBlock?: string;
  prompt?: string;
  /** Human-readable labels for the reference images this generation was given (see the column's own doc comment for why not FKs). */
  referenceImageLabels?: string[];
  seed?: number;
  /** Effective campaign.allowBlood at generation time; undefined for non-generated rows (uploads/crops never ran the sanitize pass). */
  allowBlood?: boolean;
  costUsd?: number | null;
  generationCostId?: number;
  /** Effective settings.focalCapEnabled/focalCapMax at generation time — undefined for non-generated rows. */
  focalCapEnabled?: boolean;
  focalCapMax?: number;
}

/** sha256 of the style block, or undefined when there was none (uploads/crops carry no style). Exported so callers/tests can assert on it without duplicating the hash algorithm. */
export function hashStyleFragment(styleBlock: string | undefined): string | undefined {
  return styleBlock ? createHash("sha256").update(styleBlock, "utf-8").digest("hex") : undefined;
}

/**
 * Inserts one `images` row — the provenance passport for a single picture
 * (model/style/prompt/references/seed/cost, per the operator's fundamental
 * requirement that every image be traceable). Never throws: a passport
 * write failing must not break the actual generation/upload it documents,
 * matching cost-recorder.ts's own swallow-and-log convention. Returns the
 * new row's id (for chunks.image_id / a caller's own follow-up), or
 * undefined if the write failed.
 */
export async function recordImage(pool: pg.Pool, input: RecordImageInput): Promise<string | undefined> {
  try {
    const res = await pool.query<{ id: string }>(
      `INSERT INTO images (
         campaign_id, kind, session_id, chunk_index, character_id, storage_key,
         width, height, mime, source, model, provider, style_preset_id,
         style_fragment_hash, prompt, reference_image_labels, seed, allow_blood,
         cost_usd, generation_cost_id, focal_cap_enabled, focal_cap_max, cost_micros
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23)
       RETURNING id`,
      [
        input.campaignId,
        input.kind,
        input.sessionId ?? null,
        input.chunkIndex ?? null,
        input.characterId ?? null,
        input.storageKey,
        input.width ?? null,
        input.height ?? null,
        input.mime,
        input.source,
        input.model ?? null,
        input.provider ?? null,
        input.stylePresetId ?? null,
        hashStyleFragment(input.styleBlock) ?? null,
        input.prompt ?? null,
        input.referenceImageLabels?.length ? input.referenceImageLabels : null,
        input.seed ?? null,
        input.allowBlood ?? null,
        input.costUsd ?? null,
        input.generationCostId ?? null,
        input.focalCapEnabled ?? null,
        input.focalCapMax ?? null,
        input.costUsd == null ? null : usdToMicros(input.costUsd),
      ],
    );
    return res.rows[0]?.id;
  } catch (err) {
    console.error("[image-recorder] failed to record image:", err);
    return undefined;
  }
}
