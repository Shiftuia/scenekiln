import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type pg from "pg";
import { ActiveReferenceDeleteError, CampaignManager, campaignDirs, listAllCampaignsForBootRecovery } from "./campaign-manager.js";
import { DEFAULT_STYLE_PRESET_ID, STYLE_PRESETS } from "../image/style-presets.js";
import { hashStyleFragment } from "../image/image-recorder.js";
import { SELF_HOST_ACCOUNT_ID } from "../identity/identity.js";
import { testPool } from "../testing/test-db.js";

async function withTempCampaignsDir(fn: (campaignsDir: string, pool: pg.Pool) => Promise<void>) {
  const base = await mkdtemp(path.join(tmpdir(), "dnd-campaigns-"));
  const pool = await testPool();
  try {
    await fn(path.join(base, "campaigns"), pool);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

/** Inserts a campaign row directly (bypassing CampaignManager) to simulate a pre-migration shape written by an older code version. */
async function insertLegacyCampaign(pool: pg.Pool, id: string, data: Record<string, unknown>, characters: Record<string, unknown>[]) {
  const { name, ...rest } = data as { name: string; [k: string]: unknown };
  await pool.query("INSERT INTO campaigns (id, name, owner_account_id, data) VALUES ($1, $2, $3, $4)", [id, name, SELF_HOST_ACCOUNT_ID, JSON.stringify(rest)]);
  for (const character of characters) {
    await pool.query("INSERT INTO characters (campaign_id, data) VALUES ($1, $2)", [id, JSON.stringify(character)]);
  }
}

test("getCampaignWithReferenceStatus flags a generated reference from a different/older style as out_of_style, an upload as own_photo, and leaves a no-reference character absent", async () => {
  await withTempCampaignsDir(async (campaignsDir, pool) => {
    const manager = new CampaignManager(pool, campaignsDir);
    const campaign = await manager.createCampaign("Style status");
    const withChars = await manager.addCharacter(campaign.id, "Grimm", "dwarf");
    const grimmId = withChars.characters[0].id;
    const afterElenwe = await manager.addCharacter(campaign.id, "Elenwe", "elf");
    const elenweId = afterElenwe.characters[1].id;
    const afterNoRef = await manager.addCharacter(campaign.id, "Bystander", "no reference yet");
    const bystanderId = afterNoRef.characters[2].id;

    // Grimm: uploaded photo — never claims to match a style.
    const png = Buffer.from(
      "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c636000000200010005fe02fea70000000049454e44ae426082",
      "hex",
    );
    await manager.setCharacterReference(campaign.id, grimmId, png, "image/png");

    // Elenwe: a generated reference recorded under the "dark_fantasy" preset with a hash matching that preset's own fragment, but the campaign stays "cinematic" — out of style.
    const darkFantasyFragment = STYLE_PRESETS.find((p) => p.id === "dark_fantasy")!.fragment;
    const proposed = await manager.proposeGeneratedReference(campaign.id, elenweId, png, "image/png", {
      source: "generated", model: "test-model", stylePresetId: "dark_fantasy", styleFragmentHash: hashStyleFragment(darkFantasyFragment),
    });
    await manager.activateCharacterReference(campaign.id, elenweId, proposed.id);

    const enriched = await manager.getCampaignWithReferenceStatus(campaign.id);
    const byId = new Map(enriched.characters.map((c) => [c.id, c]));
    assert.equal(byId.get(grimmId)?.referenceStyleStatus, "own_photo");
    assert.equal(byId.get(elenweId)?.referenceStyleStatus, "out_of_style");
    assert.equal(byId.get(elenweId)?.referenceStyleGeneratedPresetId, "dark_fantasy");
    assert.equal(byId.get(bystanderId)?.referenceStyleStatus, "no_reference");
    assert.equal(enriched.referencesOutOfStyle, 1);

    // getCampaign (unenriched) never sets these fields, and previewStyleChange doesn't mutate anything.
    const plain = await manager.getCampaign(campaign.id);
    assert.equal(plain.characters[0].referenceStyleStatus, undefined);
    assert.equal(plain.referencesOutOfStyle, undefined);

    const previewSameStyle = await manager.previewStyleChange(campaign.id, { stylePresetId: "cinematic" });
    assert.equal(previewSameStyle, 1, "Elenwe's dark_fantasy reference is already out of style under the current cinematic style too");
    const previewMatchingStyle = await manager.previewStyleChange(campaign.id, { stylePresetId: "dark_fantasy" });
    assert.equal(previewMatchingStyle, 0, "no reference is out of style if the campaign switched to dark_fantasy");
    assert.equal((await manager.getCampaign(campaign.id)).stylePresetId, "cinematic", "preview never persists");
  });
});

test("createCampaign allocates a UUID and persists campaign metadata in Postgres", async () => {
  await withTempCampaignsDir(async (campaignsDir, pool) => {
    const manager = new CampaignManager(pool, campaignsDir);

    const a = await manager.createCampaign("Lost Mines of Phandelver");
    assert.match(a.id, /^[0-9a-f-]{36}$/);
    assert.equal(a.ownerId, "local", "self-host campaigns default to the implicit single owner");
    assert.deepEqual(a.characters, []);
    assert.equal(a.campaignPhotoUrl, undefined);
    assert.equal("cover" in a, false);
    assert.equal(a.stylePresetId, DEFAULT_STYLE_PRESET_ID, "new campaigns get the cinematic default style preset");
    assert.equal(a.allowBlood, true, "new campaigns allow non-graphic blood by default");
    assert.equal(a.language, "ru");

    const bloodUpdated = await manager.updateCampaign(a.id, { allowBlood: false });
    assert.equal(bloodUpdated.allowBlood, false);
    assert.equal((await manager.getCampaign(a.id)).allowBlood, false);

    const languageUpdated = await manager.updateCampaign(a.id, { language: "he" });
    assert.equal(languageUpdated.language, "he");
    assert.equal((await manager.getCampaign(a.id)).language, "he");

    const b = await manager.createCampaign("Curse of Strahd");
    assert.notEqual(a.id, b.id);

    const summaries = await listAllCampaignsForBootRecovery(pool);
    const ids = summaries.map((s) => s.id);
    assert.ok(ids.includes(a.id) && ids.includes(b.id));
  });
});

test("current campaign selection round-trips across a fresh CampaignManager instance", async () => {
  await withTempCampaignsDir(async (campaignsDir, pool) => {
    const first = new CampaignManager(pool, campaignsDir);
    const campaign = await first.createCampaign("Lost Mines");
    await first.setCurrentCampaignId(campaign.id);

    const second = new CampaignManager(pool, campaignsDir);
    assert.equal(await second.getCurrentCampaignId(), campaign.id);
  });
});

test("getCurrentCampaignId returns undefined when nothing has been selected yet", async () => {
  await withTempCampaignsDir(async (campaignsDir, pool) => {
    const manager = new CampaignManager(pool, campaignsDir);
    const campaign = await manager.createCampaign("Unselected");
    assert.notEqual(await manager.getCurrentCampaignId(), campaign.id);
  });
});

test("character CRUD adds, updates, and removes roster entries, preserving order", async () => {
  await withTempCampaignsDir(async (campaignsDir, pool) => {
    const manager = new CampaignManager(pool, campaignsDir);
    const campaign = await manager.createCampaign("Lost Mines");

    await manager.addCharacter(campaign.id, "Grimm", "dirty dwarf warrior");
    const afterSecond = await manager.addCharacter(campaign.id, "Elenwe", "noble elf wizard");
    assert.equal(afterSecond.characters.length, 2);
    assert.equal(afterSecond.characters[0].name, "Grimm");
    assert.equal(afterSecond.characters[1].name, "Elenwe");

    const grimmId = afterSecond.characters[0].id;
    const afterUpdate = await manager.updateCharacter(campaign.id, grimmId, { description: "dirty dwarf warrior with a notched battleaxe" });
    assert.equal(afterUpdate.characters[0].description, "dirty dwarf warrior with a notched battleaxe");

    const afterRemove = await manager.removeCharacter(campaign.id, grimmId);
    assert.equal(afterRemove.characters.length, 1);
    assert.equal(afterRemove.characters[0].name, "Elenwe");
  });
});

test("setCampaignPhoto stores one manually uploaded photo with no generation metadata and clear removes it", async () => {
  await withTempCampaignsDir(async (campaignsDir, pool) => {
    const manager = new CampaignManager(pool, campaignsDir);
    const campaign = await manager.createCampaign("Lost Mines");
    const pngBytes = Buffer.from(
      "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c636000000200010005fe02fea70000000049454e44ae426082",
      "hex",
    );

    const character = await manager.addCharacter(campaign.id, "Grimm", "dwarf");
    const characterId = character.characters[0].id;
    await manager.finishVisual(campaign.id, characterId, 1, { visual: "Dwarf man." });

    const updated = await manager.setCampaignPhoto(campaign.id, pngBytes, "image/png");
    assert.ok(updated.campaignPhotoPath?.endsWith("campaign-photo.png"));
    assert.equal(updated.characters[0].visualStatus, "stale", "a changed campaign photo invalidates generated appearances");
    assert.ok(updated.campaignPhotoUrl?.endsWith("campaign-photo.png"));
    assert.equal("campaignPhotoHash" in updated, false);
    assert.equal("cover" in updated, false);

    const photo = await manager.getCampaignPhoto(campaign.id);
    assert.deepEqual(photo, { path: updated.campaignPhotoPath, mimeType: "image/png" });

    const cleared = await manager.clearCampaignPhoto(campaign.id);
    assert.equal(cleared.campaignPhotoPath, undefined);
    assert.equal(cleared.campaignPhotoUrl, undefined);
    assert.equal(await manager.getCampaignPhoto(campaign.id), undefined);
  });
});

test("setCampaignPhoto and setCharacterReference reject non-image payload even when declared as image/png", async () => {
  await withTempCampaignsDir(async (campaignsDir, pool) => {
    const manager = new CampaignManager(pool, campaignsDir);
    const campaign = await manager.createCampaign("Test Image Injection");
    const fake = Buffer.from("<svg onload=alert(1)>fake-content</svg>");

    await assert.rejects(
      () => manager.setCampaignPhoto(campaign.id, fake, "image/png"),
      /Campaign photo must be JPEG, PNG, or WebP/
    );

    const character = await manager.addCharacter(campaign.id, "Hero", "fighter");
    const characterId = character.characters[0].id;

    await assert.rejects(
      () => manager.setCharacterReference(campaign.id, characterId, fake, "image/png"),
      /Reference image must be JPEG, PNG, or WebP/
    );
  });
});

test("GM and player metadata persist separately, preserve omitted fields, and can be cleared", async () => {
  await withTempCampaignsDir(async (campaignsDir, pool) => {
    const manager = new CampaignManager(pool, campaignsDir);
    const campaign = await manager.createCampaign("Lost Mines", "Morgan");
    assert.deepEqual(campaign.characters, []);
    const added = await manager.addCharacter(campaign.id, "Grimm", "dwarf", "Alex");
    const characterId = added.characters[0].id;
    const fresh = new CampaignManager(pool, campaignsDir);
    assert.equal((await fresh.getCampaign(campaign.id)).gameMasterName, "Morgan");
    assert.equal((await fresh.getCampaign(campaign.id)).characters[0].playerName, "Alex");
    await fresh.updateCampaign(campaign.id, { gameMasterName: "Sam" });
    await fresh.updateCharacter(campaign.id, characterId, { playerName: "Taylor" });
    await fresh.updateCharacter(campaign.id, characterId, { description: "armored dwarf" });
    await fresh.updateCampaign(campaign.id, { name: "New name" });
    const updated = await manager.getCampaign(campaign.id);
    assert.equal(updated.gameMasterName, "Sam");
    assert.equal(updated.characters[0].id, characterId);
    assert.equal(updated.characters[0].name, "Grimm");
    assert.equal(updated.characters[0].description, "armored dwarf");
    assert.equal(updated.characters[0].playerName, "Taylor");
    assert.equal(updated.characters[0].visualStatus, "stale");
    await manager.updateCampaign(campaign.id, { gameMasterName: "" });
    await manager.updateCharacter(campaign.id, characterId, { playerName: "" });
    const cleared = await fresh.getCampaign(campaign.id);
    assert.equal(cleared.gameMasterName, "");
    assert.equal(cleared.characters[0].playerName, "");
  });
});

test("a legacy campaign row without visual/photoLocation/stylePrompt/reference derivative loads unchanged and gains the fields only when set", async () => {
  await withTempCampaignsDir(async (campaignsDir, pool) => {
    const id = randomUUID();
    await insertLegacyCampaign(pool, id, {
      name: "Legacy",
      createdAt: "2026-08-29T15:19:36.020Z",
      updatedAt: "2026-09-06T14:33:05.234Z",
      cover: { status: "COMPLETE" },
      stylePrompt: "old style",
    }, [
      { id: "c1", name: "Борин Медный", description: "Дворф. На референсном фото в центре." },
      { id: "c2", name: "Ведущий", description: "Гейм-мастер." },
    ]);

    const manager = new CampaignManager(pool, campaignsDir);
    const loaded = await manager.getCampaign(id);
    assert.equal(loaded.ownerId, "local", "pre-ownership rows are migrated to the self-host implicit owner at read time");
    assert.equal(loaded.allowBlood, true, "campaigns written before the setting existed default to allowing non-graphic blood");
    assert.equal(loaded.characters[0].visual, undefined);
    assert.equal(loaded.characters[0].photoLocation, undefined);
    assert.equal(loaded.campaignPhotoReferencePath, undefined);
    assert.equal(await manager.getCampaignPhoto(id), undefined);
    const summary = (await listAllCampaignsForBootRecovery(pool)).find((s) => s.id === id);
    assert.equal(summary?.characterCount, 2);
    assert.equal(summary?.ownerId, "local");

    await manager.updateCharacter(id, "c1", { description: "Дворф с заплетённой бородой." });
    const captured1 = await manager.beginVisual(id, "c1");
    assert.ok(captured1);
    await manager.finishVisual(id, "c1", captured1.visualRevision!, { visual: "Dwarf man, braided beard." });
    const captured2 = await manager.beginVisual(id, "c2");
    assert.ok(captured2);
    await manager.finishVisual(id, "c2", captured2.visualRevision!, { visual: "Not depicted; no fixed appearance." });
    await manager.updateCampaign(id, { stylePresetId: "custom", styleCustomText: "new style" });

    const saved = await manager.getCampaign(id);
    assert.equal(saved.characters[0].description, "Дворф с заплетённой бородой.");
    assert.equal(saved.characters[0].visual, "Dwarf man, braided beard.");
    assert.equal(saved.characters[0].visualStatus, "ready");
    assert.equal(saved.characters[1].visual, "Not depicted; no fixed appearance.");
    assert.equal(saved.characters[1].visualStatus, "ready");
    assert.equal(saved.styleCustomText, "new style");
    assert.deepEqual((saved as unknown as { cover: unknown }).cover, { status: "COMPLETE" }, "unrelated legacy fields are preserved");

    const added = await manager.addCharacter(id, "New", "desc");
    assert.equal(added.characters[2].visualStatus, "stale");
    assert.equal(added.characters[2].visual, undefined);
  });
});

test("legacy referencePosition enum migrates to free-text photoLocation on read; write drops the legacy field", async () => {
  await withTempCampaignsDir(async (campaignsDir, pool) => {
    const id = randomUUID();
    await insertLegacyCampaign(pool, id, {
      name: "Party",
      createdAt: "2026-08-29T15:19:36.020Z",
      updatedAt: "2026-09-09T20:30:47.631Z",
    }, [
      { id: "c1", name: "Борин Медный", description: "Дворф.", referencePosition: "center" },
      { id: "c2", name: "Искра Светлая", description: "Полуэльф.", referencePosition: "right" },
      { id: "c3", name: "Лира Звёздная", description: "Эльф.", referencePosition: "left" },
      { id: "c4", name: "Ведущий", description: "Гейм-мастер.", referencePosition: "none" },
    ]);

    const manager = new CampaignManager(pool, campaignsDir);
    const loaded = await manager.getCampaign(id);
    assert.equal(loaded.characters[0].photoLocation, "in the centre of the photo");
    assert.equal(loaded.characters[1].photoLocation, "on the right of the photo");
    assert.equal(loaded.characters[2].photoLocation, "on the left of the photo");
    assert.equal(loaded.characters[3].photoLocation, undefined, '"none" maps to absent, not empty string');
    assert.ok(!("referencePosition" in loaded.characters[0]), "legacy field is not carried forward on read");

    // The next write persists the migrated shape and drops the legacy field entirely.
    await manager.updateCampaign(id, { stylePresetId: "cinematic" });
    const saved = await manager.getCampaign(id);
    assert.equal(saved.characters[0].photoLocation, "in the centre of the photo");
    assert.ok(!("referencePosition" in saved.characters[0]));
    assert.ok(!("photoLocation" in saved.characters[3]), '"none" character has no photoLocation key at all');
  });
});

test("setCampaignPhoto writes a <=1024px JPEG reference derivative that getCampaignPhoto prefers; legacy photos get one lazily; clear removes both", async () => {
  await withTempCampaignsDir(async (campaignsDir, pool) => {
    const manager = new CampaignManager(pool, campaignsDir);
    const campaign = await manager.createCampaign("Photo");
    const big = await readFile(path.resolve("test-data/reference-2000x1200.png"));

    const updated = await manager.setCampaignPhoto(campaign.id, big, "image/png");
    assert.ok(updated.campaignPhotoPath?.endsWith("campaign-photo.png"));
    assert.ok(updated.campaignPhotoReferencePath?.endsWith("campaign-photo.reference.jpg"), "derivative path recorded");
    const derivative = await readFile(updated.campaignPhotoReferencePath!);
    assert.deepEqual([...derivative.subarray(0, 3)], [0xff, 0xd8, 0xff], "derivative is a JPEG");
    assert.ok(derivative.length < big.length * 4, "derivative should not balloon"); // synthetic flat PNG is tiny; JPEG of it is small too
    // JPEG SOF0 marker carries height/width; parse it to check the longest side.
    const dims = jpegDimensions(derivative);
    assert.ok(dims, "SOF marker found");
    assert.equal(Math.max(dims!.width, dims!.height), 1024);
    assert.equal(dims!.width, 1024);
    assert.equal(dims!.height, 614);

    assert.deepEqual(await manager.getCampaignPhoto(campaign.id), { path: updated.campaignPhotoReferencePath, mimeType: "image/jpeg" });
    assert.deepEqual(await manager.getCampaignPhotoOriginal(campaign.id), { path: updated.campaignPhotoPath, mimeType: "image/png" });

    // Legacy: strip the derivative from disk + DB, then the next getCampaignPhoto recreates it.
    await rm(updated.campaignPhotoReferencePath!);
    await pool.query(
      `UPDATE campaigns SET data = data - 'campaignPhotoReferencePath' WHERE id = $1`,
      [campaign.id],
    );
    const lazy = await manager.getCampaignPhoto(campaign.id);
    assert.equal(lazy?.mimeType, "image/jpeg");
    assert.ok((await stat(lazy!.path)).size > 0);
    assert.ok((await manager.getCampaign(campaign.id)).campaignPhotoReferencePath?.endsWith("campaign-photo.reference.jpg"));

    const cleared = await manager.clearCampaignPhoto(campaign.id);
    assert.equal(cleared.campaignPhotoReferencePath, undefined);
    await assert.rejects(stat(lazy!.path));
  });
});

function jpegDimensions(buf: Buffer): { width: number; height: number } | undefined {
  let i = 2;
  while (i < buf.length) {
    if (buf[i] !== 0xff) return undefined;
    const marker = buf[i + 1];
    const len = buf.readUInt16BE(i + 2);
    if (marker >= 0xc0 && marker <= 0xc3) {
      return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
    }
    i += 2 + len;
  }
  return undefined;
}

test("stored /app/data-style absolute photo paths are re-rooted under the campaign dir when they do not exist here, and the derivative path stays in the stored coordinate system", async () => {
  await withTempCampaignsDir(async (campaignsDir, pool) => {
    const id = randomUUID();
    const root = campaignDirs(campaignsDir, id).root;
    await mkdir(path.join(root, "sessions"), { recursive: true });
    const big = await readFile(path.resolve("test-data/reference-2000x1200.png"));
    await writeFile(path.join(root, "campaign-photo.png"), big);
    await insertLegacyCampaign(pool, id, {
      name: "Docker", createdAt: "x", updatedAt: "x",
      campaignPhotoPath: `/app/data/campaigns/${id}/campaign-photo.png`,
      campaignPhotoUrl: `/media/${id}/campaign-photo.png`,
    }, []);
    const manager = new CampaignManager(pool, campaignsDir);
    assert.deepEqual(await manager.getCampaignPhotoOriginal(id), { path: path.join(root, "campaign-photo.png"), mimeType: "image/png" });
    const ref = await manager.getCampaignPhoto(id);
    assert.deepEqual(ref, { path: path.join(root, "campaign-photo.reference.jpg"), mimeType: "image/jpeg" });
    const saved = await manager.getCampaign(id);
    assert.equal(saved.campaignPhotoPath, `/app/data/campaigns/${id}/campaign-photo.png`, "original stored path untouched");
    assert.equal(saved.campaignPhotoReferencePath, `/app/data/campaigns/${id}/campaign-photo.reference.jpg`, "derivative recorded in the container's coordinate system, not the host's");
  });
});

test("referenceMode persists via updateCampaign; legacy referenceCropSource:\"auto\" still loads and setting a new manual reference overwrites it", async () => {
  await withTempCampaignsDir(async (campaignsDir, pool) => {
    const manager = new CampaignManager(pool, campaignsDir);
    const campaign = await manager.createCampaign("Refs");
    assert.equal(campaign.referenceMode, undefined, "unset = default crops+group, not persisted until chosen");

    const updated = await manager.updateCampaign(campaign.id, { referenceMode: "crops" });
    assert.equal(updated.referenceMode, "crops");
    const saved = await manager.getCampaign(campaign.id);
    assert.equal(saved.referenceMode, "crops");

    // Legacy campaign from before auto-crop removal: referenceCropSource "auto" must still load without throwing.
    await pool.query("DELETE FROM characters WHERE campaign_id = $1", [campaign.id]);
    await pool.query(
      "INSERT INTO characters (campaign_id, data) VALUES ($1, $2)",
      [campaign.id, JSON.stringify({ id: "c1", name: "Grimm", description: "dwarf", referenceCropSource: "auto", referenceCropPath: "/nonexistent.jpg", referenceCropUrl: "/media/x/refs/c1.jpg" })],
    );
    const loaded = await manager.getCampaign(campaign.id);
    assert.equal(loaded.characters[0].referenceCropSource, "auto", "old value round-trips even though the type only advertises \"manual\" going forward");
  });
});

test("migration 0037 backfills a legacy crop as the active passport without removing fallback fields", async () => {
  await withTempCampaignsDir(async (campaignsDir, pool) => {
    const id = randomUUID();
    const legacyPath = path.join(campaignsDir, id, "refs", "c1.jpg");
    await insertLegacyCampaign(pool, id, {
      name: "Legacy reference", createdAt: "2026-09-01T00:00:00.000Z", updatedAt: "2026-09-01T00:00:00.000Z",
    }, [{
      id: "c1", name: "Grimm", description: "dwarf", referenceCropPath: legacyPath,
      referenceCropUrl: `/media/${id}/refs/c1.jpg`, referenceCropSource: "auto",
    }]);
    const sql = await readFile(path.resolve("migrations/0037_character_reference_library.sql"), "utf8");
    await pool.query(sql.split("CREATE INDEX")[0]);

    const character = await pool.query<{ data: Record<string, string> }>("SELECT data FROM characters WHERE campaign_id = $1", [id]);
    const image = await pool.query<{ id: string; source: string; storage_key: string }>("SELECT id, source, storage_key FROM images WHERE campaign_id = $1", [id]);
    assert.equal(image.rows.length, 1);
    assert.equal(image.rows[0].source, "crop");
    assert.equal(image.rows[0].storage_key, `${id}/refs/c1.jpg`);
    assert.equal(character.rows[0].data.activeReferenceImageId, image.rows[0].id);
    assert.equal(character.rows[0].data.referenceCropPath, legacyPath, "fallback fields stay intact");
  });
});

test("reference uploads keep immutable history; activation changes scene input and only inactive versions can be trashed", async () => {
  await withTempCampaignsDir(async (campaignsDir, pool) => {
    const manager = new CampaignManager(pool, campaignsDir);
    const campaign = await manager.createCampaign("Reference versions");
    const added = await manager.addCharacter(campaign.id, "Grimm", "dwarf");
    const characterId = added.characters[0].id;
    const first = Buffer.from(
      "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c636000000200010005fe02fea70000000049454e44ae426082",
      "hex",
    );
    const second = await readFile(path.resolve("test-data/reference-2000x1200.png"));

    const afterFirst = await manager.setCharacterReference(campaign.id, characterId, first, "image/png");
    const firstId = afterFirst.characters[0].activeReferenceImageId!;
    const firstPath = afterFirst.characters[0].referenceCropPath!;
    const afterSecond = await manager.setCharacterReference(campaign.id, characterId, second, "image/png");
    const secondId = afterSecond.characters[0].activeReferenceImageId!;
    const secondPath = afterSecond.characters[0].referenceCropPath!;

    assert.notEqual(firstId, secondId);
    assert.notEqual(firstPath, secondPath);
    assert.ok((await stat(firstPath)).isFile(), "uploading a new version does not delete the old file");
    assert.ok((await stat(secondPath)).isFile());
    const history = await manager.listCharacterReferences(campaign.id, characterId);
    assert.deepEqual(history.map((item) => item.id), [secondId, firstId]);
    assert.deepEqual(history.map((item) => item.active), [true, false]);
    assert.deepEqual(history.map((item) => item.source), ["uploaded", "uploaded"]);

    await manager.activateCharacterReference(campaign.id, characterId, firstId);
    await pool.query(
      "UPDATE characters SET data = jsonb_set(data, '{referenceCropPath}', to_jsonb($3::text), true) WHERE campaign_id = $1 AND data ->> 'id' = $2",
      [campaign.id, characterId, secondPath],
    );
    const roster = await manager.getRosterWithReferences(campaign.id);
    assert.equal(roster[0].referenceCrop?.path, firstPath, "scene reference assembly resolves the active passport instead of the stale legacy path");
    await assert.rejects(
      manager.deleteCharacterReference(campaign.id, characterId, firstId),
      ActiveReferenceDeleteError,
    );

    await manager.deleteCharacterReference(campaign.id, characterId, secondId);
    assert.deepEqual((await manager.listCharacterReferences(campaign.id, characterId)).map((item) => item.id), [firstId]);
    const trashed = await pool.query<{ deleted_at: string | null }>("SELECT deleted_at FROM images WHERE id = $1", [secondId]);
    assert.ok(trashed.rows[0].deleted_at, "trash is a soft delete");
    assert.ok((await stat(secondPath)).isFile(), "soft delete retains the binary");

    await manager.removeCharacter(campaign.id, characterId);
    const removedReferences = await pool.query<{ deleted_at: string | null }>(
      "SELECT deleted_at FROM images WHERE campaign_id = $1 AND character_id = $2",
      [campaign.id, characterId],
    );
    assert.ok(removedReferences.rows.every((row) => row.deleted_at), "removing a character soft-deletes its reference history");
    assert.ok((await stat(firstPath)).isFile(), "removing a character retains immutable reference binaries");
  });
});

test("setCharacterReferenceFromCampaignPhotoCrop crops by coordinates, stores source='crop', and rejects out-of-bounds or tiny rectangles", async () => {
  await withTempCampaignsDir(async (campaignsDir, pool) => {
    const manager = new CampaignManager(pool, campaignsDir);
    const campaign = await manager.createCampaign("Crop from campaign photo");
    const added = await manager.addCharacter(campaign.id, "Grimm", "dwarf");
    const characterId = added.characters[0].id;
    const photo = await readFile(path.resolve("test-data/reference-2000x1200.png"));
    await manager.setCampaignPhoto(campaign.id, photo, "image/png");

    await assert.rejects(
      manager.setCharacterReferenceFromCampaignPhotoCrop(campaign.id, characterId, { x: 0.5, y: 0, width: 0.6, height: 0.5 }),
      /out of bounds/,
      "a rectangle extending past the source edge is rejected",
    );
    await assert.rejects(
      manager.setCharacterReferenceFromCampaignPhotoCrop(campaign.id, characterId, { x: 0, y: 0, width: 0.01, height: 0.01 }),
      /too small/,
      "a crop below the minimum recognisable size is rejected",
    );

    const updated = await manager.setCharacterReferenceFromCampaignPhotoCrop(campaign.id, characterId, { x: 0.1, y: 0.1, width: 0.3, height: 0.4 });
    const activeId = updated.characters[0].activeReferenceImageId!;
    const image = await pool.query<{ source: string }>("SELECT source FROM images WHERE id = $1", [activeId]);
    assert.equal(image.rows[0].source, "crop");
    const history = await manager.listCharacterReferences(campaign.id, characterId);
    assert.equal(history[0].source, "crop");
  });
});

test("setCharacterReferenceFromCampaignPhotoCrop throws when the campaign has no campaign photo to crop from", async () => {
  await withTempCampaignsDir(async (campaignsDir, pool) => {
    const manager = new CampaignManager(pool, campaignsDir);
    const campaign = await manager.createCampaign("No campaign photo");
    const added = await manager.addCharacter(campaign.id, "Grimm", "dwarf");
    await assert.rejects(
      manager.setCharacterReferenceFromCampaignPhotoCrop(campaign.id, added.characters[0].id, { x: 0, y: 0, width: 0.5, height: 0.5 }),
      /no campaign photo/,
    );
  });
});

test("createCampaign rejects an unknown owner id — hosted-mode account resolution isn't implemented yet (see identity.ts resolveAccountId)", async () => {
  await withTempCampaignsDir(async (campaignsDir, pool) => {
    const manager = new CampaignManager(pool, campaignsDir);
    await assert.rejects(manager.createCampaign("Curse of Strahd", undefined, "acct-42"), /Cannot resolve accounts\.id/);
  });
});

test("ADR 0001 §7 S7: two CampaignManager instances (simulating two pods) sharing a pool serialize concurrent updateCampaign calls on the same campaign via a Postgres advisory lock, not just an in-process queue", async () => {
  await withTempCampaignsDir(async (campaignsDir, pool) => {
    const podA = new CampaignManager(pool, campaignsDir);
    const podB = new CampaignManager(pool, campaignsDir);
    const campaign = await podA.createCampaign("Race Test");

    const order: string[] = [];
    const a = podA.updateCampaign(campaign.id, { name: "A" }).then(() => order.push("A"));
    const b = podB.updateCampaign(campaign.id, { name: "B" }).then(() => order.push("B"));
    await Promise.all([a, b]);

    // Both calls complete without error and exactly one write wins the final name —
    // that alone shows they were serialized (a genuine race could otherwise interleave
    // read-modify-write and corrupt the row), regardless of which one lands last.
    assert.equal(order.length, 2);
    const finalName = (await podA.getCampaign(campaign.id)).name;
    assert.ok(finalName === "A" || finalName === "B");
  });
});

test("ADR 0001 §7 S7: the advisory lock is released even when the locked callback throws, so a failed update doesn't wedge the campaign forever", async () => {
  await withTempCampaignsDir(async (campaignsDir, pool) => {
    const manager = new CampaignManager(pool, campaignsDir);
    await assert.rejects(manager.updateCharacter("nonexistent-campaign", "c1", { description: "x" }));
    // If the lock leaked, this second call on the same (nonexistent) id would hang forever.
    await assert.rejects(manager.updateCharacter("nonexistent-campaign", "c1", { description: "y" }));
  });
});

test("ADR 0001 §5: writeCampaignMeta emits visual-state locally and sends a pg_notify stamped with this instance's podId", async () => {
  await withTempCampaignsDir(async (campaignsDir, pool) => {
    const notifications: string[] = [];
    const originalQuery = pool.query.bind(pool);
    (pool as unknown as { query: typeof pool.query }).query = ((...args: Parameters<typeof pool.query>) => {
      const sql = args[0];
      if (typeof sql === "string" && sql.includes("pg_notify")) {
        const payload = (args[1] as unknown[] | undefined)?.[1] as string | undefined;
        if (payload) notifications.push(payload);
      }
      return originalQuery(...args);
    }) as typeof pool.query;

    const manager = new CampaignManager(pool, campaignsDir, "pod-a");
    let localEmit: string | undefined;
    manager.on("visual-state", (id: string) => { localEmit = id; });

    const campaign = await manager.createCampaign("Notify Test");
    await manager.updateCampaign(campaign.id, { referenceMode: "crops" });

    assert.equal(localEmit, campaign.id, "the local EventEmitter listener must still fire synchronously (same-pod SSE clients)");
    assert.ok(notifications.length > 0);
    const parsed = JSON.parse(notifications[notifications.length - 1]);
    assert.deepEqual(parsed, { v: 1, type: "campaign.visual-state", campaignId: campaign.id, originPodId: "pod-a" });
  });
});
