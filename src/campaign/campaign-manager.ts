import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import type pg from "pg";
import { extensionForMimeType, mimeTypeForPath, sniffImageMimeType } from "../image/mime.js";
import { resizeForReference, cropForReference, getImageDimensions, type CropRect } from "../image/resize.js";
import type { ReferenceCharacter } from "../image/reference-set.js";
import { DEFAULT_STYLE_PRESET_ID, migrateLegacyStylePrompt, resolveStyle } from "../image/style-presets.js";
import { referenceStyleStatus } from "../image/reference-style-status.js";
import { SELF_HOST_ACCOUNT_ID, SELF_HOST_OWNER_ID, accountIdToOwnerId, resolveAccountId } from "../identity/identity.js";
import { notify } from "../events/notify.js";
import type { ObjectStore } from "../storage/object-store.js";
import { DiskObjectStore } from "../storage/disk-object-store.js";
import { withReadableFile } from "../storage/read-through.js";
import { usdToMicros } from "../costs/money.js";
export function isVisualReady(c: CampaignCharacter): boolean {
  return c.visualStatus === "ready" && Boolean(c.visual?.trim()) && c.visualReadyRevision !== undefined && c.visualReadyRevision === (c.visualRevision ?? 0);
}

import { DEFAULT_CAMPAIGN_LANGUAGE, type Campaign, type CampaignCharacter, type CampaignSummary, type CharacterReferenceImage, type CharacterReferenceSource, type JourneyTheme, type ReferenceMode } from "../types.js";

const MAX_CAMPAIGN_PHOTO_BYTES = 5 * 1024 * 1024;
const REFERENCE_DERIVATIVE_NAME = "campaign-photo.reference.jpg";
/** Per-character reference images live in <campaign>/refs/<characterId>.<ext>. */
const REFS_DIR_NAME = "refs";
const ACCEPTED_IMAGE_TYPES = ["image/jpeg", "image/png", "image/webp"];

/**
 * Positive-only default look for new campaigns. Flux has no negative prompt,
 * so "no CGI / no illustration" phrasing tends to inject the very concept it
 * tries to exclude — say what you want, not what you don't.
 */
export const DEFAULT_STYLE_PROMPT =
  "Photorealistic live-action fantasy film still, shot on 35mm anamorphic. Grounded high-fantasy realism: natural anatomy, real skin and fabric textures, practical costumes. Natural cinematic lighting with atmospheric depth, subtle film grain, earthy slightly muted colour grade. Premium big-budget cinematography.";

export const REFERENCE_MODES: readonly ReferenceMode[] = ["group", "crops+group", "crops"];

/** Legacy referencePosition enum -> free-text photoLocation migration (read-time only; see migrateCharacter). */
const LEGACY_POSITION_TEXT: Record<string, string> = {
  left: "on the left of the photo",
  center: "in the centre of the photo",
  right: "on the right of the photo",
};

export type CharacterPatch = Partial<Pick<CampaignCharacter, "name" | "description" | "playerName" | "visual" | "photoLocation" | "anchor">>;

export class ActiveReferenceDeleteError extends Error {}

interface CharacterReferenceRow {
  id: string;
  storage_key: string;
  source: CharacterReferenceSource;
  model: string | null;
  style_preset_id: string | null;
  style_fragment_hash: string | null;
  created_at: string | Date;
}

/**
 * Read-time migration: rows written before ownership existed have no
 * `ownerId`. Kept for legacy in-memory shapes and defensive back-compat with
 * rows built before campaigns.owner_account_id was the single source of
 * truth; readCampaign always sets ownerId from that column, so this is now
 * mostly a defensive no-op guarding old JSONB blobs from a pre-Postgres world.
 */
function migrateCampaign(campaign: Campaign): Campaign {
  const migrated = { ...campaign, ownerId: campaign.ownerId || SELF_HOST_OWNER_ID, allowBlood: campaign.allowBlood ?? true };
  if (migrated.stylePresetId !== undefined) return migrated;
  const { stylePrompt, ...rest } = migrated;
  return { ...rest, ...migrateLegacyStylePrompt(stylePrompt) };
}

/**
 * Read-time migration: legacy campaign rows may still carry the old
 * `referencePosition` enum ("left"|"center"|"right"|"none"). Maps it to the
 * new free-text `photoLocation` field so an un-migrated row never breaks;
 * the next write persists the new shape and drops the legacy field.
 */
function migrateCharacter(character: CampaignCharacter): CampaignCharacter {
  const legacy = (character as CampaignCharacter & { referencePosition?: string }).referencePosition;
  if (legacy === undefined) return character;
  const { referencePosition: _legacy, ...rest } = character as CampaignCharacter & { referencePosition?: string };
  if (rest.photoLocation === undefined) {
    const text = LEGACY_POSITION_TEXT[legacy];
    if (text) rest.photoLocation = text;
    // "none" (or any other unrecognized legacy value): absent from the photo — leave photoLocation unset.
  }
  return rest;
}

export interface CampaignFsDirs {
  root: string;
  sessionsDir: string;
}

/** Campaign metadata (name, characters, memberships) lives in Postgres (see migrations/0002_campaigns.sql, 0006_campaigns_data.sql); only large binary artifacts (photos, reference crops) stay on disk under campaignsDir/<id>. Sessions (card 4, not this one) still live entirely on disk. */
export function campaignDirs(campaignsDir: string, id: string): CampaignFsDirs {
  const root = path.join(campaignsDir, id);
  return {
    root,
    sessionsDir: path.join(root, "sessions"),
  };
}

/** Row shape of campaigns.data: the full Campaign minus the fields that have their own dedicated columns (id, name) and characters (its own table). */
type CampaignDataColumn = Omit<Campaign, "id" | "name" | "language" | "characters" | "ownerId">;

function rowToCampaign(row: { id: string; name: string; language: string; owner_account_id: number | string; data: CampaignDataColumn }, characters: CampaignCharacter[]): Campaign {
  return migrateCampaign({
    ...row.data,
    id: row.id,
    name: row.name,
    language: row.language,
    ownerId: accountIdToOwnerId(row.owner_account_id),
    characters: characters.map(migrateCharacter),
  } as Campaign);
}

/** Campaign CRUD, character roster editing, current-campaign selection, and one manually uploaded campaign photo. Metadata lives in Postgres; only campaign-photo/reference-crop binaries stay on disk (see campaignDirs). */
export class CampaignManager extends EventEmitter {
  constructor(
    private readonly pool: pg.Pool,
    private readonly campaignsDir: string,
    /** ADR 0001 §5: stamped on every pg_notify this instance sends — see SessionManager's identical field for the reconnect-loop rationale. */
    private readonly podId?: string,
    /** ADR 0001 §2 S16/S17: campaign photo/reference-crop binaries route through this when set (disk driver: identical file at the identical location as before, no data movement). Optional for back-compat with tests/callers that haven't wired a store — falls back to plain fs calls, matching chunk-processor.ts's writeArtifact(). */
    private readonly objectStore?: ObjectStore,
  ) { super(); }

  /** Object-store key (relative to campaignsDir) for an absolute fs path already known to live under campaignsDir — mirrors session-manager.ts's keyFor(). */
  private keyFor(absPath: string): string {
    return path.relative(this.campaignsDir, absPath).split(path.sep).join("/");
  }

  /** Writes a campaign photo/reference-crop/character-ref binary through the object store when one is configured, else plain fs.writeFile (back-compat). */
  private async putBinary(absPath: string, data: Buffer, contentType: string): Promise<void> {
    if (this.objectStore) {
      await this.objectStore.putObject(this.keyFor(absPath), data, contentType);
      return;
    }
    await writeFile(absPath, data);
  }

  /** Best-effort delete (no-op if missing) through the object store when configured, else plain fs.unlink — matches the unlink(...).catch(() => undefined) callers already used. */
  private async deleteBinary(absPath: string): Promise<void> {
    if (this.objectStore) {
      await this.objectStore.deleteObject(this.keyFor(absPath)).catch(() => undefined);
      return;
    }
    await unlink(absPath).catch(() => undefined);
  }

  /** Reads a campaign photo/reference-crop binary through the object store (ADR §2 S16: a pod that never wrote the file must still be able to read it), falling back to a direct fs.readFile when no store is wired. */
  private async readBinary(absPath: string): Promise<Buffer> {
    return withReadableFile(this.objectStore, this.campaignsDir, absPath, (localPath) => readFile(localPath));
  }

  /** Existence check for a stored binary — routes through the object store (one HTTP HEAD-equivalent GET, headers only, body never read) so it reflects reality under S3 instead of always reporting false for a pod that never wrote the file locally. */
  private async existsBinary(absPath: string): Promise<boolean> {
    if (this.objectStore) {
      try {
        const stream = await this.objectStore.getObjectStream(this.keyFor(absPath));
        stream.destroy();
        return true;
      } catch {
        return false;
      }
    }
    try {
      return (await stat(absPath)).isFile();
    } catch {
      return false;
    }
  }

  /**
   * ADR 0001 §7 S7: per-campaign write serialization, now a Postgres session
   * advisory lock (via a dedicated client) instead of the old in-process
   * `writes` promise chain — that chain only serialized calls within one
   * pod's memory, so two pods racing writeCampaignMeta/writeCharacter on the
   * same campaign could still lose an update. `pg_advisory_lock` blocks (not
   * `_try_`) so callers queue instead of erroring, matching the old chain's
   * behaviour; the lock is released even if `fn` throws. Distinct classid
   * from session-lock.ts's CHUNK_SESSION_LOCK_CLASSID so the two lock
   * families can never collide.
   */
  private static readonly CAMPAIGN_LOCK_CLASSID = 84211;
  private async exclusive<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query("SELECT pg_advisory_lock($1, hashtext($2))", [CampaignManager.CAMPAIGN_LOCK_CLASSID, id]);
      try {
        return await fn();
      } finally {
        await client.query("SELECT pg_advisory_unlock($1, hashtext($2))", [CampaignManager.CAMPAIGN_LOCK_CLASSID, id]);
      }
    } finally {
      client.release();
    }
  }

  private async readCampaign(id: string): Promise<Campaign> {
    const campaignRes = await this.pool.query<{ id: string; name: string; language: string; owner_account_id: number | string; data: CampaignDataColumn }>(
      "SELECT id, name, language, owner_account_id, data FROM campaigns WHERE id = $1", [id],
    );
    if (campaignRes.rowCount === 0) throw new Error(`Unknown campaign: ${id}`);
    const charsRes = await this.pool.query<{ data: CampaignCharacter }>(
      "SELECT data FROM characters WHERE campaign_id = $1 ORDER BY created_at ASC", [id],
    );
    return rowToCampaign(campaignRes.rows[0], charsRes.rows.map((r) => r.data));
  }

  /** Persists everything except `characters` (which has its own upsert path per-row — see writeCharacter). */
  private async writeCampaignMeta(campaign: Campaign): Promise<void> {
    const { id, name, language, characters: _characters, ownerId: _ownerId, ...data } = campaign;
    await this.pool.query(
      "UPDATE campaigns SET name = $2, language = $3, data = $4, updated_at = now() WHERE id = $1",
      [id, name, language, JSON.stringify(data)],
    );
    this.emitVisualState(id);
  }

  /**
   * ADR 0001 §5: local SSE fan-out plus cross-replica NOTIFY for the one
   * client-visible event this class raises. Unlike SessionManager's
   * session.state (which carries a full snapshot other pods re-read from
   * DB), visual-state's own payload is just `{campaignId}` on both the
   * local EventEmitter and the wire — a receiving pod forwards it straight
   * to its SSE subscribers with no DB re-read needed, so there is no
   * suppressNotify/ping-pong concern here (see server.ts's onVisual).
   */
  private emitVisualState(id: string): void {
    this.emit("visual-state", id);
    void notify(this.pool, { type: "campaign.visual-state", campaignId: id, originPodId: this.podId ?? "" });
  }

  private async writeCharacter(campaignId: string, character: CampaignCharacter): Promise<void> {
    await this.pool.query(
      `INSERT INTO characters (campaign_id, data) VALUES ($1, $2)
       ON CONFLICT (campaign_id, (data ->> 'id')) DO UPDATE SET data = $2, updated_at = now()`,
      [campaignId, JSON.stringify(character)],
    );
  }

  private async deleteCharacterRow(campaignId: string, characterId: string): Promise<void> {
    await this.pool.query("DELETE FROM characters WHERE campaign_id = $1 AND data ->> 'id' = $2", [campaignId, characterId]);
  }

  /**
   * campaign.json used to store absolute paths as seen by whichever process
   * wrote them (inside Docker that is /app/data/...). When the data dir is
   * mounted elsewhere (host-side scripts, backups), fall back to the same
   * file name under this campaign's directory so both views keep working.
   */
  private async resolveStoredPath(id: string, stored: string): Promise<string> {
    try {
      await stat(stored);
      return stored;
    } catch {
      return path.join(campaignDirs(this.campaignsDir, id).root, path.basename(stored));
    }
  }

  /** Creates a local directory only when the disk driver actually needs one — S3-backed deployments have no writable local campaignsDir to create (and may not have disk access at all), matching chunk-processor.ts's ObjectStore-first approach. */
  private async ensureDir(dir: string): Promise<void> {
    if (this.objectStore && !(this.objectStore instanceof DiskObjectStore)) return;
    await mkdir(dir, { recursive: true });
  }

  private markVisualStale(character: CampaignCharacter): void {
    character.visualStatus = "stale";
    character.visualError = undefined;
    character.visualRetryAt = undefined;
    character.visualRevision = (character.visualRevision ?? 0) + 1;
  }

  /** Returns a structured session-start preflight result without exposing visual text. */
  async getVisualReadiness(id: string) {
    const campaign = await this.readCampaign(id);
    let photoExists = false;
    if (campaign.campaignPhotoPath) {
      photoExists = await this.existsBinary(await this.resolveStoredPath(id, campaign.campaignPhotoPath));
    }
    const characters = campaign.characters.map(c => ({
      id: c.id, name: c.name, status: isVisualReady(c) ? "ready" : c.visualStatus === "failed" ? "failed" : c.visualStatus === "generating" ? "generating" : "stale",
      error: c.visualError, errorAt: c.visualErrorAt, retryAt: c.visualRetryAt,
    }));
    const reasons: { code: string; characterIds?: string[] }[] = [];
    if (!photoExists) reasons.push({ code: "CAMPAIGN_PHOTO_REQUIRED" });
    for (const [status, code] of [["failed", "VISUALS_FAILED"], ["generating", "VISUALS_GENERATING"], ["stale", "VISUALS_STALE"]]) {
      const ids = characters.filter(c => c.status === status).map(c => c.id);
      if (ids.length) reasons.push({ code, characterIds: ids });
    }
    return { ready: reasons.length === 0, code: reasons[0]?.code, reasons, characters,
      total: characters.length, readyCount: characters.filter(c => c.status === "ready").length,
      failedNames: characters.filter(c => c.status === "failed").map(c => c.name) };
  }

  async getCampaign(id: string): Promise<Campaign> {
    return this.readCampaign(id);
  }

  /** Shared by getCampaignWithReferenceStatus and previewStyleChange: resolves each roster character's active-reference row against a given style, without persisting anything. */
  private async computeReferenceStyleStatuses(
    campaign: Campaign,
    style: ReturnType<typeof resolveStyle>,
  ): Promise<{ characters: CampaignCharacter[]; outOfStyle: number }> {
    const activeIds = campaign.characters.map((c) => c.activeReferenceImageId).filter((v): v is string => Boolean(v));
    const byId = activeIds.length === 0 ? new Map<string, { id: string; source: CharacterReferenceSource; style_preset_id: string | null; style_fragment_hash: string | null }>() : new Map(
      (await this.pool.query<{ id: string; source: CharacterReferenceSource; style_preset_id: string | null; style_fragment_hash: string | null }>(
        `SELECT id, source, style_preset_id, style_fragment_hash FROM images WHERE id = ANY($1) AND kind = 'character_reference' AND deleted_at IS NULL`,
        [activeIds],
      )).rows.map((r) => [r.id, r]),
    );

    let outOfStyle = 0;
    const characters = campaign.characters.map((c) => {
      const row = c.activeReferenceImageId ? byId.get(c.activeReferenceImageId) : undefined;
      const status = referenceStyleStatus(
        row ? { source: row.source, stylePresetId: row.style_preset_id ?? undefined, styleFragmentHash: row.style_fragment_hash ?? undefined } : undefined,
        style,
      );
      if (status.kind === "out_of_style") outOfStyle += 1;
      return { ...c, referenceStyleStatus: status.kind, referenceStyleGeneratedPresetId: status.generatedStylePresetId };
    });
    return { characters, outOfStyle };
  }

  /**
   * getCampaign() plus, per character with an active reference, whether that
   * reference matches this campaign's currently resolved style (see
   * image/reference-style-status.ts) — session-level style overrides land in
   * a follow-up card, so this only ever resolves the campaign
   * level for now. One extra query for every active reference's style_preset_id/
   * style_fragment_hash/source; skipped entirely when nobody has one.
   */
  async getCampaignWithReferenceStatus(id: string): Promise<Campaign> {
    const campaign = await this.readCampaign(id);
    if (!campaign.characters.some((c) => c.activeReferenceImageId)) return campaign;
    const style = resolveStyle(undefined, { stylePresetId: campaign.stylePresetId, styleCustomText: campaign.styleCustomText });
    const { characters, outOfStyle } = await this.computeReferenceStyleStatuses(campaign, style);
    return { ...campaign, characters, referencesOutOfStyle: outOfStyle };
  }

  /**
   * How many roster references would become "out of style" if the campaign
   * switched to `patch`'s style, WITHOUT saving anything — backs the
   * confirm-before-save dialog on the campaign style picker (the
   * "N references made in another style, regenerate now?" prompt).
   */
  async previewStyleChange(id: string, patch: { stylePresetId?: string; styleCustomText?: string }): Promise<number> {
    const campaign = await this.readCampaign(id);
    const style = resolveStyle(undefined, {
      stylePresetId: patch.stylePresetId ?? campaign.stylePresetId,
      styleCustomText: patch.stylePresetId === "custom" ? patch.styleCustomText : campaign.styleCustomText,
    });
    const { outOfStyle } = await this.computeReferenceStyleStatuses(campaign, style);
    return outOfStyle;
  }

  async createCampaign(name: string, gameMasterName?: string, ownerId: string = SELF_HOST_OWNER_ID): Promise<Campaign> {
    const id = randomUUID();
    const ownerAccountId = resolveAccountId(ownerId);
    const dirs = campaignDirs(this.campaignsDir, id);
    await this.ensureDir(dirs.sessionsDir);
    const now = new Date().toISOString();
    const campaign: Campaign = { id, name, ownerId, gameMasterName, language: DEFAULT_CAMPAIGN_LANGUAGE, createdAt: now, updatedAt: now, characters: [], stylePresetId: DEFAULT_STYLE_PRESET_ID, allowBlood: true };
    const { id: _id, name: _name, language, characters: _characters, ownerId: _ownerId, ...data } = campaign;
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        "INSERT INTO campaigns (id, name, language, owner_account_id, data) VALUES ($1, $2, $3, $4, $5)",
        [id, name, language, ownerAccountId, JSON.stringify(data)],
      );
      await client.query(
        "INSERT INTO memberships (campaign_id, account_id, role) VALUES ($1, $2, 'owner')",
        [id, ownerAccountId],
      );
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
    return campaign;
  }

  /**
   * Admin-console tool (the admin console work): irreversible. DB row deletion cascades
   * every dependent table (memberships, characters, game_sessions/chunks,
   * fact_nodes/fact_edges, campaign_imports — see the ON DELETE CASCADE FKs
   * in migrations/0002-0018); the campaign's media directory (photos, refs,
   * recap audio) is removed separately since it lives on disk, not in
   * Postgres. Directory removal runs after the DB commit so a failed rm
   * leaves an orphaned directory rather than a phantom DB row.
   */
  async deleteCampaign(id: string): Promise<void> {
    return this.exclusive(id, async () => {
      const result = await this.pool.query("DELETE FROM campaigns WHERE id = $1", [id]);
      if (result.rowCount === 0) throw new Error("Unknown campaign");
      // ObjectStore has no delete-by-prefix primitive (S3 has no directory
      // concept); the disk driver's root IS campaignsDir, so a local rm is
      // still correct there. An S3-backed deployment leaks the deleted
      // campaign's objects until a lifecycle-policy sweep on the bucket
      // reclaims them — acceptable for now (ADR 0001 doesn't call for a
      // prefix-delete primitive; flagging here per the ADR's own rule
      // rather than silently working around it).
      if (!this.objectStore || this.objectStore instanceof DiskObjectStore) {
        await rm(campaignDirs(this.campaignsDir, id).root, { recursive: true, force: true });
      }
    });
  }

  async updateCampaign(id: string, patch: { name?: string; gameMasterName?: string; stylePresetId?: string; styleCustomText?: string; allowBlood?: boolean; referenceMode?: ReferenceMode; language?: string; journeyTheme?: JourneyTheme }): Promise<Campaign> {
    return this.exclusive(id, async () => {
    const campaign = await this.readCampaign(id);
    if (patch.name !== undefined) campaign.name = patch.name;
    if (patch.gameMasterName !== undefined) campaign.gameMasterName = patch.gameMasterName;
    if (patch.stylePresetId !== undefined) campaign.stylePresetId = patch.stylePresetId;
    if (patch.styleCustomText !== undefined) campaign.styleCustomText = patch.styleCustomText;
    if (patch.allowBlood !== undefined) campaign.allowBlood = patch.allowBlood;
    if (patch.referenceMode !== undefined) campaign.referenceMode = patch.referenceMode;
    if (patch.language !== undefined) campaign.language = patch.language;
    if (patch.journeyTheme !== undefined) campaign.journeyTheme = patch.journeyTheme;
    await this.writeCampaignMeta(campaign);
    return campaign;
    });
  }

  async addCharacter(id: string, name: string, description: string, playerName?: string, extra: Pick<CharacterPatch, "visual" | "photoLocation"> = {}): Promise<Campaign> {
    return this.exclusive(id, async () => {
    const character: CampaignCharacter = { id: randomUUID(), name, description, playerName };
    this.markVisualStale(character);
    if (extra.visual !== undefined) character.visual = extra.visual;
    if (extra.photoLocation !== undefined) character.photoLocation = extra.photoLocation;
    await this.writeCharacter(id, character);
    this.emit("visual-input", id);
    return this.readCampaign(id);
    });
  }

  async updateCharacter(id: string, characterId: string, patch: CharacterPatch): Promise<Campaign> {
    return this.exclusive(id, async () => {
    const campaign = await this.readCampaign(id);
    const character = campaign.characters.find((c) => c.id === characterId);
    if (!character) throw new Error(`Unknown character: ${characterId}`);
    const visualAffectingChange = (patch.name !== undefined && patch.name !== character.name)
      || (patch.description !== undefined && patch.description !== character.description);
    if (patch.name !== undefined) character.name = patch.name;
    if (patch.description !== undefined) character.description = patch.description;
    if (patch.playerName !== undefined) character.playerName = patch.playerName;
    if (patch.visual !== undefined) character.visual = patch.visual;
    if (patch.anchor !== undefined) character.anchor = patch.anchor;
    if (patch.photoLocation !== undefined) {
      character.photoLocation = patch.photoLocation;
    }
    if (visualAffectingChange) this.markVisualStale(character);
    await this.writeCharacter(id, character);
    this.emit("visual-input", id);
    return { ...campaign, characters: campaign.characters.map((c) => (c.id === characterId ? character : c)) };
    });
  }

  /** Atomically capture the revision that this job is allowed to commit. */
  async beginVisual(id: string, characterId: string): Promise<CampaignCharacter | undefined> {
    return this.exclusive(id, async () => {
      const campaign = await this.readCampaign(id);
      const character = campaign.characters.find(c => c.id === characterId);
      if (!character || isVisualReady(character)) return undefined;
      character.visualRevision ??= 0;
      character.visualStatus = "generating";
      character.visualError = undefined;
      await this.writeCharacter(id, character);
      return { ...character };
    });
  }

  async finishVisual(id: string, characterId: string, revision: number, result: { visual: string; anchor?: string } | { error: string; retryAt?: string }): Promise<boolean> {
    return this.exclusive(id, async () => {
      const campaign = await this.readCampaign(id);
      const character = campaign.characters.find(c => c.id === characterId);
      if (!character || (character.visualRevision ?? 0) !== revision) return false;
      if ("visual" in result && result.visual.trim()) {
        character.visual = result.visual.trim();
        if (result.anchor?.trim()) character.anchor = result.anchor.trim();
        character.visualStatus = "ready";
        character.visualReadyRevision = revision;
        character.visualError = undefined;
        character.visualRetryAt = undefined;
      } else {
        character.visualStatus = "failed";
        character.visualError = "error" in result ? result.error : "Empty appearance response";
        character.visualErrorAt = new Date().toISOString();
        character.visualRetryAt = "error" in result ? result.retryAt : undefined;
      }
      await this.writeCharacter(id, character);
      return true;
    });
  }

  async removeCharacter(id: string, characterId: string): Promise<Campaign> {
    return this.exclusive(id, async () => {
    const campaign = await this.readCampaign(id);
    const removed = campaign.characters.find((c) => c.id === characterId);
    if (removed?.activeReferenceImageId) {
      await this.pool.query(
        "UPDATE images SET deleted_at = COALESCE(deleted_at, now()) WHERE campaign_id = $1 AND character_id = $2 AND kind = 'character_reference'",
        [id, characterId],
      );
    } else if (removed) {
      await this.unlinkCrop(id, removed);
    }
    await this.deleteCharacterRow(id, characterId);
    return { ...campaign, characters: campaign.characters.filter((c) => c.id !== characterId) };
    });
  }

  async getCurrentCampaignId(accountId: number = SELF_HOST_ACCOUNT_ID): Promise<string | undefined> {
    const res = await this.pool.query<{ campaign_id: string }>(
      "SELECT campaign_id FROM current_campaign_selection WHERE account_id = $1", [accountId],
    );
    return res.rows[0]?.campaign_id;
  }

  async setCurrentCampaignId(id: string, accountId: number = SELF_HOST_ACCOUNT_ID): Promise<void> {
    await this.pool.query(
      `INSERT INTO current_campaign_selection (account_id, campaign_id) VALUES ($1, $2)
       ON CONFLICT (account_id) DO UPDATE SET campaign_id = $2, updated_at = now()`,
      [accountId, id],
    );
  }

  /** Stores one uploaded campaign photo. It is used only as the session image model's reference input. */
  async setCampaignPhoto(id: string, buffer: Buffer, _declaredMimeType?: string): Promise<Campaign> {
    return this.exclusive(id, async () => {
    if (buffer.length === 0) throw new Error("Campaign photo is empty");
    if (buffer.length > MAX_CAMPAIGN_PHOTO_BYTES) {
      throw new Error(`Campaign photo exceeds ${MAX_CAMPAIGN_PHOTO_BYTES} byte limit`);
    }
    const mimeType = sniffImageMimeType(buffer);
    if (!mimeType || !["image/jpeg", "image/png", "image/webp"].includes(mimeType)) {
      throw new Error("Campaign photo must be JPEG, PNG, or WebP");
    }

    const campaign = await this.readCampaign(id);
    const dirs = campaignDirs(this.campaignsDir, id);
    await this.ensureDir(dirs.root);
    if (campaign.campaignPhotoPath) await this.deleteBinary(campaign.campaignPhotoPath);
    if (campaign.campaignPhotoReferencePath) await this.deleteBinary(campaign.campaignPhotoReferencePath);

    const ext = extensionForMimeType(mimeType);
    const imagePath = path.join(dirs.root, `campaign-photo.${ext}`);
    await this.putBinary(imagePath, buffer, mimeType);
    campaign.campaignPhotoPath = imagePath;
    campaign.campaignPhotoUrl = `/media/${id}/campaign-photo.${ext}`;
    campaign.campaignPhotoReferencePath = await this.writeReferenceDerivative(dirs, buffer, mimeType, imagePath);
    for (const character of campaign.characters) this.markVisualStale(character);
    await this.writeCampaignMeta(campaign);
    for (const character of campaign.characters) await this.writeCharacter(id, character);
    this.emit("visual-input", id);
    return campaign;
    });
  }

  /**
   * Writes the downscaled JPEG derivative that is actually sent to the image
   * model. Returns undefined (and logs) when no resizer is available — the
   * original is then used, so an upload never fails because of this.
   * The returned (stored) path is a sibling of `originalStoredPath` so it
   * lives in the same coordinate system as the original (see resolveStoredPath).
   */
  private async writeReferenceDerivative(dirs: CampaignFsDirs, buffer: Buffer, mimeType: string, originalStoredPath: string): Promise<string | undefined> {
    try {
      const resized = await resizeForReference(buffer, mimeType);
      await this.putBinary(path.join(dirs.root, REFERENCE_DERIVATIVE_NAME), resized.buffer, resized.mimeType);
      return path.join(path.dirname(originalStoredPath), REFERENCE_DERIVATIVE_NAME);
    } catch (err) {
      console.warn(`campaign photo reference derivative not created (${(err as Error).message}); the original upload will be sent to the image model`);
      return undefined;
    }
  }

  /**
   * Lazily creates the reference derivative for a photo uploaded before
   * derivatives existed. Called from getCampaignPhoto so the first image
   * request after this code lands migrates the campaign in place.
   */
  async ensureReferenceDerivative(id: string): Promise<Campaign> {
    return this.exclusive(id, async () => {
    const campaign = await this.readCampaign(id);
    if (!campaign.campaignPhotoPath || campaign.campaignPhotoReferencePath) return campaign;
    const original = await this.resolveStoredPath(id, campaign.campaignPhotoPath);
    const buffer = await this.readBinary(original);
    const referencePath = await this.writeReferenceDerivative(campaignDirs(this.campaignsDir, id), buffer, mimeTypeForPath(original), campaign.campaignPhotoPath);
    if (!referencePath) return campaign;
    campaign.campaignPhotoReferencePath = referencePath;
    await this.writeCampaignMeta(campaign);
    return campaign;
    });
  }

  async clearCampaignPhoto(id: string): Promise<Campaign> {
    return this.exclusive(id, async () => {
    const campaign = await this.readCampaign(id);
    if (campaign.campaignPhotoPath) await this.deleteBinary(await this.resolveStoredPath(id, campaign.campaignPhotoPath));
    if (campaign.campaignPhotoReferencePath) await this.deleteBinary(await this.resolveStoredPath(id, campaign.campaignPhotoReferencePath));
    campaign.campaignPhotoPath = undefined;
    campaign.campaignPhotoUrl = undefined;
    campaign.campaignPhotoReferencePath = undefined;
    for (const character of campaign.characters) this.markVisualStale(character);
    await this.writeCampaignMeta(campaign);
    for (const character of campaign.characters) await this.writeCharacter(id, character);
    this.emit("visual-input", id);
    return campaign;
    });
  }

  // ---- per-character reference images ----

  private referenceUrl(campaignId: string, storageKey: string): string {
    const normalized = storageKey.split(path.sep).join("/");
    if (!path.isAbsolute(storageKey) && normalized.startsWith(`${campaignId}/`)) return `/media/${normalized}`;
    return `/media/${campaignId}/${REFS_DIR_NAME}/${path.basename(storageKey)}`;
  }

  private referencePath(storageKey: string): string {
    return path.isAbsolute(storageKey) ? storageKey : path.join(this.campaignsDir, storageKey);
  }

  private async resolveReferencePath(id: string, storageKey: string): Promise<string> {
    const storedPath = this.referencePath(storageKey);
    if (await this.existsBinary(storedPath)) return storedPath;
    return path.join(campaignDirs(this.campaignsDir, id).root, REFS_DIR_NAME, path.basename(storageKey));
  }

  private async referenceRow(id: string, characterId: string, imageId: string): Promise<CharacterReferenceRow> {
    const result = await this.pool.query<CharacterReferenceRow>(
      `SELECT id, storage_key, source, model, style_preset_id, style_fragment_hash, created_at
       FROM images
       WHERE id = $1 AND campaign_id = $2 AND character_id = $3
         AND kind = 'character_reference' AND deleted_at IS NULL`,
      [imageId, id, characterId],
    );
    if (!result.rows[0]) throw new Error("Unknown character reference version");
    return result.rows[0];
  }

  private async selectReference(id: string, character: CampaignCharacter, row: CharacterReferenceRow): Promise<void> {
    const storedPath = await this.resolveReferencePath(id, row.storage_key);
    if (!await this.existsBinary(storedPath)) throw new Error("Character reference file is missing");
    character.activeReferenceImageId = row.id;
    character.referenceCropPath = storedPath;
    character.referenceCropUrl = this.referenceUrl(id, row.storage_key);
    character.referenceCropSource = "manual";
    this.markVisualStale(character);
    await this.writeCharacter(id, character);
  }

  private async unlinkCrop(id: string, character: CampaignCharacter): Promise<void> {
    if (!character.referenceCropPath) return;
    await this.deleteBinary(await this.resolveCropPath(id, character.referenceCropPath));
    character.referenceCropPath = undefined;
    character.referenceCropUrl = undefined;
    character.referenceCropSource = undefined;
    character.activeReferenceImageId = undefined;
  }

  private async resolveCropPath(id: string, stored: string): Promise<string> {
    try {
      await stat(stored);
      return stored;
    } catch {
      return path.join(campaignDirs(this.campaignsDir, id).root, REFS_DIR_NAME, path.basename(stored));
    }
  }

  async listCharacterReferences(id: string, characterId: string): Promise<CharacterReferenceImage[]> {
    const campaign = await this.readCampaign(id);
    const character = campaign.characters.find((c) => c.id === characterId);
    if (!character) throw new Error(`Unknown character: ${characterId}`);
    const result = await this.pool.query<CharacterReferenceRow>(
      `SELECT id, storage_key, source, model, style_preset_id, style_fragment_hash, created_at
       FROM images
       WHERE campaign_id = $1 AND character_id = $2
         AND kind = 'character_reference' AND deleted_at IS NULL
       ORDER BY created_at DESC, id DESC`,
      [id, characterId],
    );
    return result.rows.map((row) => ({
      id: row.id,
      url: this.referenceUrl(id, row.storage_key),
      source: row.source,
      model: row.model ?? undefined,
      stylePresetId: row.style_preset_id ?? undefined,
      styleFragmentHash: row.style_fragment_hash ?? undefined,
      createdAt: new Date(row.created_at).toISOString(),
      active: row.id === character.activeReferenceImageId,
    }));
  }

  /**
   * Stores an image-model-generated reference version WITHOUT activating it
   * — `generated` (from anchor/description alone) and `stylized` (from the
   * character's own photo fed back in as a reference) both need an explicit
   * user confirm (existing activateCharacterReference) before they replace
   * what scene generation actually uses; see the character-consistency
   * card's "every generation needs confirmation" rule.
   */
  async proposeGeneratedReference(
    id: string,
    characterId: string,
    buffer: Buffer,
    mimeType: string,
    meta: { source: Extract<CharacterReferenceSource, "generated" | "stylized">; model: string; stylePresetId?: string; styleFragmentHash?: string; costUsd?: number | null; generationCostId?: number },
  ): Promise<CharacterReferenceImage> {
    return this.exclusive(id, async () => {
      const campaign = await this.readCampaign(id);
      const character = campaign.characters.find((c) => c.id === characterId);
      if (!character) throw new Error(`Unknown character: ${characterId}`);
      const refsDir = path.join(campaignDirs(this.campaignsDir, id).root, REFS_DIR_NAME);
      await this.ensureDir(refsDir);
      let out: { buffer: Buffer; mimeType: string } = { buffer, mimeType };
      try {
        out = await resizeForReference(buffer, mimeType);
      } catch (err) {
        console.warn(`generated character reference not downscaled (${(err as Error).message}); storing the original`);
      }
      const versionId = randomUUID();
      const ext = extensionForMimeType(out.mimeType);
      const storedPath = path.join(refsDir, `${character.id}-${versionId}.${ext}`);
      await this.putBinary(storedPath, out.buffer, out.mimeType);
      const storageKey = this.keyFor(await this.resolveCropPath(id, storedPath));
      const dimensions = await getImageDimensions(out.buffer);
      const createdAt = new Date();
      try {
        await this.pool.query(
          `INSERT INTO images (id, campaign_id, kind, character_id, storage_key, width, height, mime, source, byte_size, model, style_preset_id, style_fragment_hash, cost_usd, cost_micros, generation_cost_id, created_at)
           VALUES ($1, $2, 'character_reference', $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)`,
          [
            versionId, id, characterId, storageKey, dimensions?.width ?? null, dimensions?.height ?? null, out.mimeType, meta.source, out.buffer.length,
            meta.model, meta.stylePresetId ?? null, meta.styleFragmentHash ?? null, meta.costUsd ?? null,
            meta.costUsd == null ? null : usdToMicros(meta.costUsd), meta.generationCostId ?? null, createdAt,
          ],
        );
      } catch (error) {
        await this.deleteBinary(storedPath);
        throw error;
      }
      return {
        id: versionId,
        url: this.referenceUrl(id, storageKey),
        source: meta.source,
        model: meta.model,
        stylePresetId: meta.stylePresetId,
        styleFragmentHash: meta.styleFragmentHash,
        createdAt: createdAt.toISOString(),
        active: false,
      };
    });
  }

  /** Stores a new immutable reference version and selects it without touching older versions. */
  async setCharacterReference(id: string, characterId: string, buffer: Buffer, _declaredMimeType?: string, source: Extract<CharacterReferenceSource, "uploaded" | "crop"> = "uploaded"): Promise<Campaign> {
    return this.exclusive(id, async () => {
      if (buffer.length === 0) throw new Error("Reference image is empty");
      if (buffer.length > MAX_CAMPAIGN_PHOTO_BYTES) throw new Error(`Reference image exceeds ${MAX_CAMPAIGN_PHOTO_BYTES} byte limit`);
      const mimeType = sniffImageMimeType(buffer);
      if (!mimeType || !ACCEPTED_IMAGE_TYPES.includes(mimeType)) throw new Error("Reference image must be JPEG, PNG, or WebP");

      const campaign = await this.readCampaign(id);
      const character = campaign.characters.find((c) => c.id === characterId);
      if (!character) throw new Error(`Unknown character: ${characterId}`);
      const refsDir = path.join(campaignDirs(this.campaignsDir, id).root, REFS_DIR_NAME);
      await this.ensureDir(refsDir);
      let out: { buffer: Buffer; mimeType: string } = { buffer, mimeType };
      try {
        out = await resizeForReference(buffer, mimeType);
      } catch (err) {
        console.warn(`character reference not downscaled (${(err as Error).message}); storing the original`);
      }
      const versionId = randomUUID();
      const ext = extensionForMimeType(out.mimeType);
      const storedPath = path.join(refsDir, `${character.id}-${versionId}.${ext}`);
      await this.putBinary(storedPath, out.buffer, out.mimeType);
      const storageKey = this.keyFor(await this.resolveCropPath(id, storedPath));
      const dimensions = await getImageDimensions(out.buffer);
      let recorded = false;
      try {
        await this.pool.query(
          `INSERT INTO images (id, campaign_id, kind, character_id, storage_key, width, height, mime, source, byte_size)
           VALUES ($1, $2, 'character_reference', $3, $4, $5, $6, $7, $8, $9)`,
          [versionId, id, characterId, storageKey, dimensions?.width ?? null, dimensions?.height ?? null, out.mimeType, source, out.buffer.length],
        );
        recorded = true;
        await this.selectReference(id, character, { id: versionId, storage_key: storageKey, source, model: null, style_preset_id: null, style_fragment_hash: null, created_at: new Date() });
      } catch (error) {
        if (recorded) await this.pool.query("DELETE FROM images WHERE id = $1", [versionId]).catch(() => undefined);
        await this.deleteBinary(storedPath);
        throw error;
      }
      this.emit("visual-input", id);
      return { ...campaign, characters: campaign.characters.map((c) => (c.id === characterId ? character : c)) };
    });
  }

  /**
   * Crops the campaign photo to `rect` (fractions of its own dimensions) and
   * stores the result as a new personal reference version for `characterId`,
   * same path as an upload (source='crop'). Used by "Take from campaign
   * photo" on a character's reference tile when they have no photo of their
   * own — the campaign photo itself is never sent to the image model as a
   * reference (reference-set.ts's Variant B), only these per-person crops are.
   */
  async setCharacterReferenceFromCampaignPhotoCrop(id: string, characterId: string, rect: CropRect): Promise<Campaign> {
    const campaign = await this.readCampaign(id);
    if (!campaign.campaignPhotoPath) throw new Error("This campaign has no campaign photo to crop from");
    const original = await this.resolveStoredPath(id, campaign.campaignPhotoPath);
    const buffer = await this.readBinary(original);
    const mimeType = mimeTypeForPath(original);
    const cropped = await cropForReference(buffer, rect, mimeType);
    return this.setCharacterReference(id, characterId, cropped.buffer, cropped.mimeType, "crop");
  }

  async activateCharacterReference(id: string, characterId: string, imageId: string): Promise<Campaign> {
    return this.exclusive(id, async () => {
      const campaign = await this.readCampaign(id);
      const character = campaign.characters.find((c) => c.id === characterId);
      if (!character) throw new Error(`Unknown character: ${characterId}`);
      const row = await this.referenceRow(id, characterId, imageId);
      await this.selectReference(id, character, row);
      this.emit("visual-input", id);
      return { ...campaign, characters: campaign.characters.map((c) => (c.id === characterId ? character : c)) };
    });
  }

  async deleteCharacterReference(id: string, characterId: string, imageId: string): Promise<void> {
    return this.exclusive(id, async () => {
      const campaign = await this.readCampaign(id);
      const character = campaign.characters.find((c) => c.id === characterId);
      if (!character) throw new Error(`Unknown character: ${characterId}`);
      await this.referenceRow(id, characterId, imageId);
      if (character.activeReferenceImageId === imageId) {
        throw new ActiveReferenceDeleteError("Choose another active reference before moving this version to trash");
      }
      await this.pool.query("UPDATE images SET deleted_at = now() WHERE id = $1", [imageId]);
    });
  }

  /** Legacy endpoint: active references must first be replaced, so clearing cannot silently lose the selected image. */
  async clearCharacterReference(id: string, characterId: string): Promise<Campaign> {
    const campaign = await this.readCampaign(id);
    const character = campaign.characters.find((c) => c.id === characterId);
    if (!character) throw new Error(`Unknown character: ${characterId}`);
    if (!character.activeReferenceImageId) return campaign;
    throw new ActiveReferenceDeleteError("Choose another active reference before moving this version to trash");
  }

  /** This character's own active reference image, resolved to a readable path — used by character-sheet-generator.ts to attach it as a stylize-source reference. Undefined when absent or the file can't be read. */
  async getCharacterReferenceFile(id: string, characterId: string): Promise<{ path: string; mimeType: string } | undefined> {
    const campaign = await this.readCampaign(id);
    const character = campaign.characters.find((c) => c.id === characterId);
    if (!character?.activeReferenceImageId) return undefined;
    const row = await this.referenceRow(id, characterId, character.activeReferenceImageId);
    const resolved = await this.resolveReferencePath(id, row.storage_key);
    if (!(await this.existsBinary(resolved))) return undefined;
    return { path: resolved, mimeType: mimeTypeForPath(resolved) };
  }

  /** Roster with each character's manual reference image resolved to a readable path. */
  async getRosterWithReferences(id: string): Promise<ReferenceCharacter[]> {
    const campaign = await this.readCampaign(id);
    const out: ReferenceCharacter[] = [];
    for (const c of campaign.characters) {
      const entry: ReferenceCharacter = { name: c.name, visual: c.visual, photoLocation: c.photoLocation, anchor: c.anchor };
      if (c.activeReferenceImageId) {
        const row = await this.referenceRow(id, c.id, c.activeReferenceImageId);
        const resolved = await this.resolveReferencePath(id, row.storage_key);
        if (await this.existsBinary(resolved)) {
          entry.referenceCrop = { path: resolved, mimeType: mimeTypeForPath(resolved) };
        }
      } else if (c.referenceCropPath) {
        const resolved = await this.resolveCropPath(id, c.referenceCropPath);
        if (await this.existsBinary(resolved)) {
          entry.referenceCrop = { path: resolved, mimeType: mimeTypeForPath(resolved) };
        }
      }
      out.push(entry);
    }
    return out;
  }

  /**
   * Narrow read used by the chunk processor to attach the campaign photo to
   * scene image requests. Prefers the downscaled derivative (creating it on
   * first use for legacy uploads); falls back to the original.
   */
  async getCampaignPhoto(id: string): Promise<{ path: string; mimeType: string } | undefined> {
    const campaign = await this.ensureReferenceDerivative(id);
    if (!campaign.campaignPhotoPath) return undefined;
    const chosen = await this.resolveStoredPath(id, campaign.campaignPhotoReferencePath ?? campaign.campaignPhotoPath);
    return { path: chosen, mimeType: mimeTypeForPath(chosen) };
  }

  /** The full-size original, for anything that shows the photo to a human or a vision LLM. */
  async getCampaignPhotoOriginal(id: string): Promise<{ path: string; mimeType: string } | undefined> {
    const campaign = await this.readCampaign(id);
    if (!campaign.campaignPhotoPath) return undefined;
    const original = await this.resolveStoredPath(id, campaign.campaignPhotoPath);
    return { path: original, mimeType: mimeTypeForPath(original) };
  }
}

type CampaignSummaryRow = { id: string; name: string; owner_account_id: number | string; created_at: string; updated_at: string; character_count: string };

function campaignSummaries(rows: CampaignSummaryRow[]): CampaignSummary[] {
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    ownerId: accountIdToOwnerId(row.owner_account_id),
    characterCount: Number(row.character_count),
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  }));
}

export async function listCampaigns(pool: pg.Pool, accountId: number): Promise<CampaignSummary[]> {
  const res = await pool.query<CampaignSummaryRow>(
    `SELECT c.id, c.name, c.owner_account_id, c.created_at, c.updated_at,
            (SELECT count(*) FROM characters ch WHERE ch.campaign_id = c.id) AS character_count
     FROM campaigns c
     WHERE EXISTS (SELECT 1 FROM memberships m WHERE m.campaign_id = c.id AND m.account_id = $1)
     ORDER BY c.created_at DESC`, [accountId],
  );
  return campaignSummaries(res.rows);
}

export async function listAllCampaignsForBootRecovery(pool: pg.Pool): Promise<CampaignSummary[]> {
  const res = await pool.query<CampaignSummaryRow>(
    `SELECT c.id, c.name, c.owner_account_id, c.created_at, c.updated_at,
            (SELECT count(*) FROM characters ch WHERE ch.campaign_id = c.id) AS character_count
     FROM campaigns c ORDER BY c.created_at DESC`,
  );
  return campaignSummaries(res.rows);
}
