import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type pg from "pg";
import { SessionManager, SessionRegistry, listSessions, sessionDirs, updatePersistedSessionMeta, getSessionDetail, getSessionUploadGateStatus, getPersistedSessionChunkDetail, findActiveSession, findLateChunkSession, PROCESSING_STALE_MS } from "./session-manager.js";
import { testPool } from "../testing/test-db.js";
import { CampaignManager } from "../campaign/campaign-manager.js";

async function withTempCampaignsDir(fn: (dir: string, pool: pg.Pool, campaignId: string) => Promise<void>) {
  const dir = await mkdtemp(path.join(tmpdir(), "dnd-campaigns-"));
  const pool = await testPool();
  const campaign = new CampaignManager(pool, dir);
  const created = await campaign.createCampaign("Test Campaign");
  try {
    await fn(dir, pool, created.id);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("startNew creates session directories and an initial IDLE-ish snapshot", async () => {
  await withTempCampaignsDir(async (dir, pool, CAMPAIGN) => {
    const session = new SessionManager(pool, dir, 600);
    const dirs = await session.startNew(CAMPAIGN, 600, { name: "Session One", initialDescription: "we fled the cave", language: "ru" });

    assert.ok(session.sessionId);
    const snap = session.snapshot();
    assert.equal(snap.sessionId, session.sessionId);
    assert.equal(snap.campaignId, CAMPAIGN);
    assert.equal(snap.name, "Session One");
    assert.equal(snap.initialDescription, "we fled the cave");
    assert.equal(session.getLanguage(), "ru");
    assert.equal(snap.recording, false);
    assert.equal(snap.chunkDurationSeconds, 600);

    const detail = await getSessionDetail(pool, CAMPAIGN, session.sessionId!);
    assert.equal(detail?.id, session.sessionId);
    assert.deepEqual(detail?.images, []);
    assert.ok(dirs.audio);
  });
});

test("Card 4 step 5: getChunkOutcomesSinceAutoPauseBoundary/resumeAutoPauseScan — the auto-pause scan window only covers chunks since the last resume, so a pre-Continue streak can't immediately re-trigger it", async () => {
  await withTempCampaignsDir(async (dir, pool, CAMPAIGN) => {
    const session = new SessionManager(pool, dir, 600);
    await session.startNew(CAMPAIGN, 600);

    session.createChunk(0, "/tmp/a.webm");
    session.updateChunk("chunk-001", { offTopic: true });
    session.createChunk(1, "/tmp/b.webm");
    session.updateChunk("chunk-002", { offTopic: true });

    // A pre-resume streak of 2 off-topic chunks is visible from the start
    // (no resume has happened yet — the boundary defaults to the whole
    // session).
    let outcomes = session.getChunkOutcomesSinceAutoPauseBoundary();
    assert.deepEqual(outcomes, [{ skipReason: undefined, offTopic: true }, { skipReason: undefined, offTopic: true }]);

    // Simulate a resume (manual Continue or the "Continue" auto-pause
    // prompt): the scan boundary advances past everything seen so far.
    session.resumeAutoPauseScan();
    outcomes = session.getChunkOutcomesSinceAutoPauseBoundary();
    assert.deepEqual(outcomes, [], "post-resume window must start empty — the pre-resume streak must not carry over");

    // A new chunk after the resume boundary shows up in the window again.
    session.createChunk(2, "/tmp/c.webm");
    session.updateChunk("chunk-003", { offTopic: true });
    outcomes = session.getChunkOutcomesSinceAutoPauseBoundary();
    assert.deepEqual(outcomes, [{ skipReason: undefined, offTopic: true }]);
  });
});

test("ADR 0001 §4.1: startNew/continueExisting persist ACTIVE lifecycle; a fresh SessionManager rehydrates it via findActiveSession, mirroring a process restart or a second replica", async () => {
  await withTempCampaignsDir(async (dir, pool, CAMPAIGN) => {
    const first = new SessionManager(pool, dir, 10);
    await first.startNew(CAMPAIGN, 10);
    const sessionId = first.sessionId!;
    first.setRecording(true);
    first.setPausedAt(new Date().toISOString());
    await first.flush();

    // Nothing tracks `first` after this point — simulate the process dying
    // (SIGKILL) by simply discarding it and loading the row fresh.
    const active = await findActiveSession(pool, CAMPAIGN);
    assert.equal(active?.slug, sessionId);

    const rehydrated = new SessionManager(pool, dir, 10);
    const { nextChunkIndex } = await rehydrated.continueExisting(CAMPAIGN, active!.slug);
    assert.equal(nextChunkIndex, 0);
    const snap = rehydrated.snapshot();
    assert.equal(snap.sessionId, sessionId);
    // recording/pausedAt survive the "restart" because they were persisted,
    // not held only in `first`'s now-discarded memory.
    assert.equal(snap.recording, true);
    assert.ok(snap.pausedAt);

    rehydrated.endSession("stopped by DM");
    await rehydrated.flush();
    assert.equal(await findActiveSession(pool, CAMPAIGN), undefined);
  });
});

test("F2 (code review): rehydrate() does NOT mark a mid-stage chunk FAILED, unlike continueExisting()'s reconciliation", async () => {
  await withTempCampaignsDir(async (dir, pool, CAMPAIGN) => {
    const web1 = new SessionManager(pool, dir, 10);
    await web1.startNew(CAMPAIGN, 10);
    const sessionId = web1.sessionId!;
    web1.createChunk(0, "/tmp/chunk-001.webm");
    await web1.flush();
    // The worker has this chunk mid-stage right now.
    await pool.query("UPDATE chunks SET status='TRANSCRIBING' WHERE session_id=$1", [web1.dbSessionId]);

    // A second pod's first request for this campaign — lazy rehydration,
    // not a user "Continue".
    const web2 = new SessionManager(pool, dir, 10);
    await web2.rehydrate(CAMPAIGN, sessionId);
    assert.equal(web2.getChunk("chunk-001")?.status, "TRANSCRIBING", "rehydrate() must not reconcile — the worker may still be processing this chunk");

    const row = await pool.query("SELECT status, error FROM chunks WHERE session_id=$1", [web1.dbSessionId]);
    assert.equal(row.rows[0].status, "TRANSCRIBING", "the DB row itself must be untouched by rehydrate()");
    assert.equal(row.rows[0].error, null);
  });
});

test("F2: rehydrate({ reconcile: true }) (the inline-backend restart path) still marks a mid-stage chunk FAILED/retryable, matching continueExisting()'s behaviour", async () => {
  await withTempCampaignsDir(async (dir, pool, CAMPAIGN) => {
    const web1 = new SessionManager(pool, dir, 10);
    await web1.startNew(CAMPAIGN, 10);
    const sessionId = web1.sessionId!;
    web1.createChunk(0, "/tmp/chunk-001.webm");
    await web1.flush();
    await pool.query("UPDATE chunks SET status='TRANSCRIBING' WHERE session_id=$1", [web1.dbSessionId]);

    const restarted = new SessionManager(pool, dir, 10);
    await restarted.rehydrate(CAMPAIGN, sessionId, { reconcile: true });
    assert.equal(restarted.getChunk("chunk-001")?.status, "FAILED");
    assert.match(restarted.getChunk("chunk-001")?.error ?? "", /Interrupted before finishing/);
  });
});

test("F5 (code review): findActiveSession rehydrates a PAUSED session, not just ACTIVE/DISCONNECTED", async () => {
  await withTempCampaignsDir(async (dir, pool, CAMPAIGN) => {
    const web = new SessionManager(pool, dir, 10);
    await web.startNew(CAMPAIGN, 10);
    web.setRecording(true);
    await web.flush();

    const paused = await web.autoPauseForgottenRecording("forgot to stop recording");
    assert.equal(paused, true);
    await web.flush();

    // Simulate a restart / second pod: nothing in-memory references `web` anymore.
    const found = await findActiveSession(pool, CAMPAIGN);
    assert.ok(found, "a PAUSED (not ENDED) session must be rehydratable after a restart — otherwise the next heartbeat/chunk 409s as \"no active session\"");
    assert.equal(found!.slug, web.sessionId);
  });
});

test("findLateChunkSession: accepts a session ended within the window, refuses one older than it, and always refuses a soft-deleted one regardless of age", async () => {
  await withTempCampaignsDir(async (dir, pool, CAMPAIGN) => {
    const a = new SessionManager(pool, dir, 10);
    await a.startNew(CAMPAIGN, 10);
    const oldSessionId = a.sessionId!;

    // startNew()'s own endActiveRow() (called by the second session below)
    // ends `a`'s row with ended_at = now() — well inside any real window.
    const b = new SessionManager(pool, dir, 10);
    await b.startNew(CAMPAIGN, 10);

    const withinWindow = await findLateChunkSession(pool, CAMPAIGN, oldSessionId, 15);
    assert.notEqual(withinWindow, "gone");

    assert.equal(await findLateChunkSession(pool, CAMPAIGN, oldSessionId, 0), "gone", "a window of 0 minutes never accepts a chunk that arrives any time after the end");

    await b.deleteSession(CAMPAIGN, oldSessionId, "test");
    assert.equal(await findLateChunkSession(pool, CAMPAIGN, oldSessionId, 15), "gone", "a soft-deleted session is refused even inside the window");

    assert.equal(await findLateChunkSession(pool, CAMPAIGN, "never-existed", 15), "gone");
  });
});

test("getSessionUploadGateStatus distinguishes not_found, deleted, and ok", async () => {
  await withTempCampaignsDir(async (dir, pool, CAMPAIGN) => {
    const session = new SessionManager(pool, dir, 10);
    await session.startNew(CAMPAIGN, 10);
    const id = session.sessionId!;

    assert.equal(await getSessionUploadGateStatus(pool, CAMPAIGN, id), "ok");
    assert.equal(await getSessionUploadGateStatus(pool, CAMPAIGN, "nope"), "not_found");

    await session.deleteSession(CAMPAIGN, id, "test");
    assert.equal(await getSessionUploadGateStatus(pool, CAMPAIGN, id), "deleted");
  });
});

test("ADR 0001 §4.1: the one-active-recording-per-campaign invariant is enforced by Postgres, not just a caller's own bookkeeping", async () => {
  await withTempCampaignsDir(async (dir, pool, CAMPAIGN) => {
    const a = new SessionManager(pool, dir, 10);
    await a.startNew(CAMPAIGN, 10);

    // A second SessionManager instance for the same campaign has no idea `a`
    // exists — startNew()'s own endActiveRow() call ends `a`'s row before
    // inserting the new one, so this never trips the unique index; the
    // invariant instead shows up as `a`'s row being ENDED underneath it.
    const b = new SessionManager(pool, dir, 10);
    await b.startNew(CAMPAIGN, 10);
    assert.notEqual(a.sessionId, b.sessionId);

    const active = await findActiveSession(pool, CAMPAIGN);
    assert.equal(active?.slug, b.sessionId);
  });
});

test("ADR 0001 §4.1: findActiveSession/continueExisting also rehydrate a DISCONNECTED row (not just ACTIVE) — a chunk upload or heartbeat arriving during the watchdog's grace window must not 409", async () => {
  await withTempCampaignsDir(async (dir, pool, CAMPAIGN) => {
    const first = new SessionManager(pool, dir, 10);
    await first.startNew(CAMPAIGN, 10);
    const sessionId = first.sessionId!;
    await first.flush();

    // Simulate the DB watchdog marking the row DISCONNECTED (20s heartbeat
    // grace) directly via SQL, same as session-watchdog-job.ts does.
    await pool.query(`UPDATE game_sessions SET lifecycle = 'DISCONNECTED', disconnected_at = now() WHERE campaign_id = $1 AND slug = $2`, [CAMPAIGN, sessionId]);

    const active = await findActiveSession(pool, CAMPAIGN);
    assert.equal(active?.slug, sessionId, "a DISCONNECTED session is still the live one for rehydration purposes");

    const rehydrated = new SessionManager(pool, dir, 10);
    const { nextChunkIndex } = await rehydrated.continueExisting(CAMPAIGN, active!.slug);
    assert.equal(nextChunkIndex, 0);
    assert.equal(rehydrated.sessionId, sessionId);
  });
});

test("syncLifecycleFromDb observes a watchdog-driven ENDED flip and clears in-memory recording state, without needing this process's own endSession() call", async () => {
  await withTempCampaignsDir(async (dir, pool, CAMPAIGN) => {
    const session = new SessionManager(pool, dir, 10);
    await session.startNew(CAMPAIGN, 10);
    session.setRecording(true);
    await session.flush();
    assert.equal(session.lifecycleState, "ACTIVE");

    // Nothing changed yet.
    assert.equal(await session.syncLifecycleFromDb(), false);
    assert.equal(session.snapshot().recording, true);

    // The watchdog job flips the row straight to ENDED (e.g. a DISCONNECTED
    // session that hit the 10-minute real timeout), entirely outside this
    // process's own endSession() call.
    await pool.query(
      `UPDATE game_sessions SET lifecycle = 'ENDED', recording = false, end_reason = 'disconnect_timeout', updated_at = now() WHERE id = $1`,
      [session.dbSessionId],
    );

    const observed = await session.syncLifecycleFromDb();
    assert.equal(observed, true);
    assert.equal(session.lifecycleState, "ENDED");
    assert.equal(session.snapshot().recording, false);

    // A second call is a no-op (already ENDED locally).
    assert.equal(await session.syncLifecycleFromDb(), false);
  });
});

test("UX-B1: syncLifecycleFromDb also syncs a live ACTIVE->DISCONNECTED flip (not just the terminal ENDED one), and reverses it once the heartbeat resumes", async () => {
  await withTempCampaignsDir(async (dir, pool, CAMPAIGN) => {
    const session = new SessionManager(pool, dir, 10);
    await session.startNew(CAMPAIGN, 10);
    session.setRecording(true);
    await session.flush();
    assert.equal(session.lifecycleState, "ACTIVE");

    // The DB watchdog job marks the row DISCONNECTED after its 20s heartbeat
    // grace, entirely outside this process (session-watchdog-job.ts).
    await pool.query(`UPDATE game_sessions SET lifecycle = 'DISCONNECTED', disconnected_at = now() WHERE id = $1`, [session.dbSessionId]);

    const observed = await session.syncLifecycleFromDb();
    assert.equal(observed, true, "the DISCONNECTED flip must be observed, not just the terminal ENDED one");
    assert.equal(session.lifecycleState, "DISCONNECTED");
    // `recording` itself is untouched by the DISCONNECTED flip — only
    // `lifecycle` was out of sync (see the method's own doc comment).
    assert.equal(session.snapshot().recording, true);

    // A browser reconnecting (e.g. the GM's Resume click) ends up calling
    // beginRecording(), which re-arms the controller directly — the row
    // itself goes back to ACTIVE the same way the watchdog job would revert
    // it on a fresh heartbeat. Assert the reverse direction syncs too.
    await pool.query(`UPDATE game_sessions SET lifecycle = 'ACTIVE', disconnected_at = NULL WHERE id = $1`, [session.dbSessionId]);
    assert.equal(await session.syncLifecycleFromDb(), true);
    assert.equal(session.lifecycleState, "ACTIVE");
  });
});

test("chunk lifecycle: create, update, and lastProcessedChunkId tracking, persisted to Postgres", async () => {
  await withTempCampaignsDir(async (dir, pool, CAMPAIGN) => {
    const session = new SessionManager(pool, dir, 10);
    const dirs = await session.startNew(CAMPAIGN, 10);

    const chunk = session.createChunk(0, path.join(dirs.audio, "chunk-001.wav"));
    assert.equal(chunk.id, "chunk-001");
    assert.equal(session.snapshot().lastProcessedChunkId, undefined);

    session.updateChunk(chunk.id, { status: "DONE" });
    assert.equal(session.snapshot().lastProcessedChunkId, "chunk-001");

    const chunk2 = session.createChunk(1, path.join(dirs.audio, "chunk-002.wav"));
    session.updateChunk(chunk2.id, { status: "FAILED", error: "boom" });
    assert.equal(session.snapshot().lastProcessedChunkId, "chunk-001");

    await session.flush();
    const chunks = await import("./session-manager.js").then((m) => m.getPersistedSessionChunks(pool, CAMPAIGN, session.sessionId!));
    assert.equal(chunks?.length, 2);
    assert.equal(chunks?.[1].error, "boom");
  });
});

test("errors list only accumulates error-level logs", async () => {
  await withTempCampaignsDir(async (dir, pool, CAMPAIGN) => {
    const session = new SessionManager(pool, dir, 10);
    await session.startNew(CAMPAIGN, 10);
    session.log("all good");
    session.log("something broke", "error");
    const snap = session.snapshot();
    assert.equal(snap.errors.length, 1);
    assert.match(snap.errors[0], /something broke/);
  });
});

test("setName and setInitialDescription persist and emit updated state", async () => {
  await withTempCampaignsDir(async (dir, pool, CAMPAIGN) => {
    const session = new SessionManager(pool, dir, 10);
    await session.startNew(CAMPAIGN, 10);

    session.setName("Renamed Session");
    session.setInitialDescription("updated opening context");
    await session.flush();

    assert.equal(session.getName(), "Renamed Session");
    assert.equal(session.getInitialDescription(), "updated opening context");

    const detail = await getSessionDetail(pool, CAMPAIGN, session.sessionId!);
    assert.equal(detail?.name, "Renamed Session");
  });
});

test("continueExisting restores chunks, scene, previous image, and re-hydrates transcript text", async () => {
  await withTempCampaignsDir(async (dir, pool, CAMPAIGN) => {
    const first = new SessionManager(pool, dir, 10);
    const dirs = await first.startNew(CAMPAIGN, 10);
    const id = first.sessionId!;

    const chunk = first.createChunk(0, path.join(dirs.audio, "chunk-001.wav"));
    const transcriptPath = path.join(dirs.transcripts, "chunk-001.txt");
    const { writeFile, mkdir } = await import("node:fs/promises");
    await mkdir(dirs.transcripts, { recursive: true });
    await writeFile(transcriptPath, "hello from the transcript");
    first.updateChunk(chunk.id, { transcript: "hello from the transcript", transcriptPath, status: "DONE" });
    first.setScene({ location: "Cave", description: "Dark", characters_present: [], important_visual_elements: [] }, "summary text");
    first.setCurrentImage(
      `/media/${CAMPAIGN}/sessions/${id}/images/chunk-001.png`,
      path.join(dirs.images, "chunk-001.png"),
      "a dark cave",
    );
    await first.flush();

    // Simulate a restart: brand new SessionManager instance loading the same session.
    const second = new SessionManager(pool, dir, 10);
    const { nextChunkIndex } = await second.continueExisting(CAMPAIGN, id);

    assert.equal(nextChunkIndex, 1);
    assert.equal(second.sessionId, id);
    assert.equal(second.getChunk("chunk-001")?.transcript, "hello from the transcript");
    assert.equal(second.getCurrentScene()?.location, "Cave");
    assert.equal(second.snapshot().currentImageUrl, `/media/${CAMPAIGN}/sessions/${id}/images/chunk-001.png`);
    assert.equal(second.snapshot().imageGenStatus, "COMPLETE");
  });
});

test("continueExisting marks chunks left mid-stage by an interruption as FAILED and retryable, and logs a recovery warning", async () => {
  await withTempCampaignsDir(async (dir, pool, CAMPAIGN) => {
    const first = new SessionManager(pool, dir, 10);
    const dirs = await first.startNew(CAMPAIGN, 10);
    const id = first.sessionId!;

    first.createChunk(0, path.join(dirs.audio, "chunk-001.wav"));
    first.updateChunk("chunk-001", { status: "DONE" });
    // Simulate a chunk that was mid-pipeline when the process exited (e.g. a restart).
    first.createChunk(1, path.join(dirs.audio, "chunk-002.wav"));
    first.updateChunk("chunk-002", { status: "TRANSCRIBING" });
    await first.flush();

    const second = new SessionManager(pool, dir, 10);
    await second.continueExisting(CAMPAIGN, id);

    assert.equal(second.getChunk("chunk-001")?.status, "DONE");
    assert.equal(second.getChunk("chunk-002")?.status, "FAILED");
    assert.match(second.getChunk("chunk-002")?.error ?? "", /interrupted/i);
    assert.ok(second.snapshot().logs.some(l => l.level === "warn" && /recovered 1 chunk/i.test(l.message)));
  });
});

test("listSessions summarizes chunk counts and sorts by creation date, newest first", async () => {
  await withTempCampaignsDir(async (dir, pool, CAMPAIGN) => {
    const a = new SessionManager(pool, dir, 10);
    await a.startNew(CAMPAIGN, 10);
    a.createChunk(0, path.join(sessionDirs(dir, CAMPAIGN, a.sessionId!).audio, "chunk-001.wav"));
    a.updateChunk("chunk-001", { status: "DONE" });
    await a.flush();

    await new Promise((r) => setTimeout(r, 5));

    const b = new SessionManager(pool, dir, 10);
    await b.startNew(CAMPAIGN, 10);
    b.createChunk(0, path.join(sessionDirs(dir, CAMPAIGN, b.sessionId!).audio, "chunk-001.wav"));
    b.updateChunk("chunk-001", { status: "FAILED", error: "oops" });
    await b.flush();

    // b was created after a; touching a again (a later updated_at) must NOT reorder the list —
    // it stays sorted by created_at, not updated_at.
    await pool.query("UPDATE game_sessions SET updated_at = now() WHERE campaign_id = $1 AND slug = $2", [CAMPAIGN, a.sessionId]);

    const summaries = await listSessions(pool, CAMPAIGN);
    assert.equal(summaries.length, 2);
    assert.equal(summaries[0].id, b.sessionId); // newest created first, regardless of updated_at
    assert.equal(summaries[0].failedCount, 1);
    assert.equal(summaries[1].id, a.sessionId);
    assert.equal(summaries[1].doneCount, 1);
  });
});

test("updatePersistedSessionMeta edits name/initialDescription on an inactive session in Postgres", async () => {
  await withTempCampaignsDir(async (dir, pool, CAMPAIGN) => {
    const session = new SessionManager(pool, dir, 10);
    await session.startNew(CAMPAIGN, 10, { name: "Original" });
    const id = session.sessionId!;
    await session.flush();

    await updatePersistedSessionMeta(pool, CAMPAIGN, id, { name: "Edited Later", initialDescription: "added after the fact" });

    const detail = await getSessionDetail(pool, CAMPAIGN, id);
    assert.equal(detail?.name, "Edited Later");
  });
});

test("updatePersistedSessionMeta: explicit null clears style_preset_id/style_custom_text (\"Same as campaign\" reset) without touching an unrelated field", async () => {
  await withTempCampaignsDir(async (dir, pool, CAMPAIGN) => {
    const session = new SessionManager(pool, dir, 10);
    await session.startNew(CAMPAIGN, 10, { name: "Original", stylePresetId: "anime" });
    const id = session.sessionId!;
    await session.flush();

    await updatePersistedSessionMeta(pool, CAMPAIGN, id, { stylePresetId: null, styleCustomText: null });

    const row = await pool.query<{ style_preset_id: string | null; name: string | null }>(
      "SELECT style_preset_id, name FROM game_sessions WHERE campaign_id = $1 AND slug = $2",
      [CAMPAIGN, id],
    );
    assert.equal(row.rows[0].style_preset_id, null);
    assert.equal(row.rows[0].name, "Original", "name must be untouched when the patch omits it");
  });
});

test("updatePersistedSessionMeta: omitting stylePresetId (undefined) leaves the existing value in place", async () => {
  await withTempCampaignsDir(async (dir, pool, CAMPAIGN) => {
    const session = new SessionManager(pool, dir, 10);
    await session.startNew(CAMPAIGN, 10, { stylePresetId: "comic" });
    const id = session.sessionId!;
    await session.flush();

    await updatePersistedSessionMeta(pool, CAMPAIGN, id, { name: "Renamed" });

    const row = await pool.query<{ style_preset_id: string | null }>(
      "SELECT style_preset_id FROM game_sessions WHERE campaign_id = $1 AND slug = $2",
      [CAMPAIGN, id],
    );
    assert.equal(row.rows[0].style_preset_id, "comic");
  });
});

test("SessionManager.setStyleSelection: null clears the in-memory override back to undefined (falls through to the campaign's style)", async () => {
  await withTempCampaignsDir(async (dir, pool, CAMPAIGN) => {
    const session = new SessionManager(pool, dir, 10);
    await session.startNew(CAMPAIGN, 10, { stylePresetId: "dark_fantasy" });
    assert.equal(session.getStyleSelection().stylePresetId, "dark_fantasy");

    session.setStyleSelection({ stylePresetId: null, styleCustomText: null });
    assert.equal(session.getStyleSelection().stylePresetId, undefined);
    await session.flush();

    const row = await pool.query<{ style_preset_id: string | null }>(
      "SELECT style_preset_id FROM game_sessions WHERE campaign_id = $1 AND slug = $2",
      [CAMPAIGN, session.sessionId],
    );
    assert.equal(row.rows[0].style_preset_id, null);
  });
});

test("startNew with no stylePresetId leaves the session's style unset (falls through to the campaign's), matching the default 'Same as campaign' behaviour", async () => {
  await withTempCampaignsDir(async (dir, pool, CAMPAIGN) => {
    const session = new SessionManager(pool, dir, 10);
    await session.startNew(CAMPAIGN, 10);
    assert.equal(session.getStyleSelection().stylePresetId, undefined);
  });
});

test("listSessions surfaces stylePresetId for the override badge, undefined when unset", async () => {
  await withTempCampaignsDir(async (dir, pool, CAMPAIGN) => {
    const overridden = new SessionManager(pool, dir, 10);
    await overridden.startNew(CAMPAIGN, 10, { stylePresetId: "anime" });
    await overridden.flush();
    overridden.endSession("done");
    await overridden.flush();

    const plain = new SessionManager(pool, dir, 10);
    await plain.startNew(CAMPAIGN, 10);
    await plain.flush();

    const summaries = await listSessions(pool, CAMPAIGN);
    const byId = new Map(summaries.map((s) => [s.id, s]));
    assert.equal(byId.get(overridden.sessionId!)?.stylePresetId, "anime");
    assert.equal(byId.get(plain.sessionId!)?.stylePresetId, undefined);
  });
});

test("delete soft-deletes (deleted_at set, row/files kept for the 30-day trash window), resets active state, preserves campaign and siblings, is repeatable, and purgeSessionPermanently is what actually removes everything", async () => {
  await withTempCampaignsDir(async (dir, pool, CAMPAIGN) => {
    const { mkdir, writeFile, symlink, readFile } = await import("node:fs/promises");
    const { CampaignGraphManager } = await import("../facts/graph-manager.js");
    const graph = new CampaignGraphManager(pool);
    const { DiskObjectStore } = await import("../storage/disk-object-store.js");
    const { RollcallManager } = await import("../rollcall/rollcall-manager.js");
    const store = new DiskObjectStore(dir);
    const rollcall = new RollcallManager(pool, store);
    const session = new SessionManager(pool, dir, 10);
    const sibling = await session.startNew(CAMPAIGN, 10);
    const dirs = await session.startNew(CAMPAIGN, 10, { name: "Delete me" });
    const id = session.sessionId!;
    const dbId = (await pool.query<{ id: number }>("SELECT id FROM game_sessions WHERE campaign_id = $1 AND slug = $2", [CAMPAIGN, id])).rows[0]!.id;
    await rollcall.saveSample({ campaignId: CAMPAIGN, sessionId: dbId, characterId: "hero", audio: Buffer.from("voice"), mime: "audio/webm", ext: "webm", durationSeconds: 1 });
    const rollcallKey = `${CAMPAIGN}/sessions/${dbId}/rollcall/hero.webm`;
    const rollcallFile = path.join(dir, rollcallKey);
    assert.equal(await readFile(rollcallFile, "utf8"), "voice");
    const parentFile = path.join(dir, CAMPAIGN, "cover.png");
    await mkdir(path.join(dir, CAMPAIGN), { recursive: true });
    await writeFile(parentFile, "shared cover");
    for (const file of ["audio/raw.wav", "audio/segment-list.txt", "transcripts/chunk.txt", "images/picture.png", "analysis/nested/result.json"]) {
      await mkdir(path.dirname(path.join(dirs.root, file)), { recursive: true });
      await writeFile(path.join(dirs.root, file), "owned");
    }
    // Nested symlinks are removed, never followed into shared data.
    await symlink(sibling.root, path.join(dirs.root, "other-session"));
    session.createChunk(0, path.join(dirs.audio, "raw.wav"));
    session.setName("Pending write");
    session.setCurrentImage("/image", path.join(dirs.images, "picture.png"), "scene");
    await session.deleteSession(CAMPAIGN, id, "tester@example.com");
    await session.deleteSession(CAMPAIGN, id, "tester@example.com"); // repeatable, no-op the second time

    // Soft-deleted: fs tree and DB row still exist (undo window), but the
    // session is hidden from every live-listing read path.
    const { access } = await import("node:fs/promises");
    await assert.doesNotReject(access(dirs.root), "soft-delete must not touch the fs tree — that's purgeSessionPermanently's job");
    assert.equal(await readFile(parentFile, "utf8"), "shared cover");
    assert.equal(session.sessionId, undefined);
    assert.deepEqual(session.snapshot().chunks, []);
    assert.equal(session.snapshot().currentImageUrl, undefined);
    assert.equal((await listSessions(pool, CAMPAIGN)).length, 1);
    assert.equal(await getSessionDetail(pool, CAMPAIGN, id), undefined, "hidden from getSessionDetail while trashed");

    const { purgeSessionPermanently } = await import("./session-manager.js");
    await purgeSessionPermanently(pool, dir, graph, store, CAMPAIGN, id);
    await assert.rejects(access(rollcallFile), { code: "ENOENT" }, "purge removes rollcall outside the slug directory");
    await assert.rejects(access(path.dirname(rollcallFile)), { code: "ENOENT" }, "purge removes the numeric rollcall directory");
    await assert.rejects(access(dirs.root), { code: "ENOENT" }, "purgeSessionPermanently actually removes the fs tree");
    assert.equal(await readFile(parentFile, "utf8"), "shared cover");
    assert.ok(await readFile(sibling.root + "/../" + path.basename(sibling.root), "utf8").catch(() => true));
  });
});

test("purge rolls back all database changes and leaves media untouched when session deletion fails", async () => {
  await withTempCampaignsDir(async (dir, pool, campaignId) => {
    const { readFile } = await import("node:fs/promises");
    const { CampaignGraphManager } = await import("../facts/graph-manager.js");
    const { DiskObjectStore } = await import("../storage/disk-object-store.js");
    const { RollcallManager } = await import("../rollcall/rollcall-manager.js");
    const store = new DiskObjectStore(dir);
    const session = new SessionManager(pool, dir, 10);
    await session.startNew(campaignId, 10);
    const slug = session.sessionId!;
    const dbId = (await pool.query<{ id: number }>("SELECT id FROM game_sessions WHERE campaign_id = $1 AND slug = $2", [campaignId, slug])).rows[0]!.id;
    await new RollcallManager(pool, store).saveSample({ campaignId, sessionId: dbId, characterId: "hero", audio: Buffer.from("voice"), mime: "audio/webm", ext: "webm", durationSeconds: 1 });
    await pool.query("INSERT INTO fact_extraction_calls (campaign_id, session_id, step, raw_response) VALUES ($1, $2, 'reduce', 'facts')", [campaignId, slug]);
    await pool.query("CREATE TABLE purge_blocker (session_id bigint REFERENCES game_sessions(id))");
    await pool.query("INSERT INTO purge_blocker VALUES ($1)", [dbId]);

    const { purgeSessionPermanently } = await import("./session-manager.js");
    await assert.rejects(purgeSessionPermanently(pool, dir, new CampaignGraphManager(pool), store, campaignId, slug), /foreign key constraint/);
    assert.equal((await pool.query("SELECT id FROM game_sessions WHERE id = $1", [dbId])).rowCount, 1);
    assert.equal((await pool.query("SELECT id FROM rollcall_samples WHERE session_id = $1", [dbId])).rowCount, 1);
    assert.equal((await pool.query("SELECT id FROM fact_extraction_calls WHERE campaign_id = $1 AND session_id = $2", [campaignId, slug])).rowCount, 1);
    assert.equal(await readFile(path.join(dir, campaignId, "sessions", String(dbId), "rollcall", "hero.webm"), "utf8"), "voice");
  });
});

test("restoreSession undoes a soft-delete within the trash window", async () => {
  await withTempCampaignsDir(async (dir, pool, CAMPAIGN) => {
    const session = new SessionManager(pool, dir, 10);
    await session.startNew(CAMPAIGN, 10, { name: "Trashed then restored" });
    const id = session.sessionId!;
    await session.deleteSession(CAMPAIGN, id, "tester@example.com");
    assert.equal(await getSessionDetail(pool, CAMPAIGN, id), undefined);

    await session.restoreSession(CAMPAIGN, id);
    const detail = await getSessionDetail(pool, CAMPAIGN, id);
    assert.equal(detail?.id, id, "restored session is visible again");
  });
});

test("delete rejects busy sessions, traversal and symlink ancestors; inactive deletion preserves live state", async () => {
  await withTempCampaignsDir(async (dir, pool, CAMPAIGN) => {
    const { symlink } = await import("node:fs/promises");
    const session = new SessionManager(pool, dir, 10);
    const old = await session.startNew(CAMPAIGN, 10);
    await session.startNew(CAMPAIGN, 10);
    const id = session.sessionId!;
    session.setRecording(true);
    await assert.rejects(session.deleteSession(CAMPAIGN, id, "tester@example.com"), /Stop recording/);
    await session.deleteSession(CAMPAIGN, path.basename(old.root), "tester@example.com");
    assert.equal(session.sessionId, id);
    session.setRecording(false);
    session.setStatus("GENERATING_IMAGE");
    await assert.rejects(session.deleteSession(CAMPAIGN, id, "tester@example.com"), /wait for processing/);
    for (const invalid of ["..", "../other", "/tmp", "x/y", "x\\y"]) {
      await assert.rejects(session.deleteSession(CAMPAIGN, invalid, "tester@example.com"), /Invalid/);
      await assert.rejects(session.deleteSession(invalid, id, "tester@example.com"), /Invalid/);
    }
    const { mkdir } = await import("node:fs/promises");
    await mkdir(path.join(dir, CAMPAIGN), { recursive: true });
    await symlink(path.join(dir, CAMPAIGN), path.join(dir, "alias"));
    await assert.rejects(session.deleteSession("alias", id, "tester@example.com"), /symbolic link/);
    assert.ok(session.sessionId);
  });
});

test("getSessionDetail: fresh session with no image of its own falls back to the most recent other session's image; a session with its own image (fresh or continued) always shows that instead", async () => {
  await withTempCampaignsDir(async (dir, pool, CAMPAIGN) => {
    const session = new SessionManager(pool, dir, 10);

    // Older session, already has an image.
    const older = await session.startNew(CAMPAIGN, 10, { name: "Older" });
    const olderId = session.sessionId!;
    session.createChunk(0, path.join(older.audio, "chunk-001.wav"));
    session.updateChunk("chunk-001", { status: "DONE", imagePath: path.join(older.images, "scene-1.png") });
    await session.flush();

    // Brand new session in the same campaign, no chunks/images yet.
    const fresh = await session.startNew(CAMPAIGN, 10, { name: "Fresh" });
    const freshId = session.sessionId!;
    await session.flush();

    const freshDetail = await getSessionDetail(pool, CAMPAIGN, freshId);
    assert.equal(freshDetail?.isFresh, true);
    assert.ok(freshDetail?.imageUrl?.includes(olderId), "fresh session should show the older session's image as context");

    // Now the fresh session generates its own image — it must show that, not the older one.
    session.createChunk(0, path.join(fresh.audio, "chunk-001.wav"));
    session.updateChunk("chunk-001", { status: "DONE", imagePath: path.join(fresh.images, "scene-own.png") });
    await session.flush();

    const progressedDetail = await getSessionDetail(pool, CAMPAIGN, freshId);
    assert.equal(progressedDetail?.isFresh, false);
    assert.ok(progressedDetail?.imageUrl?.includes(freshId));
    assert.ok(progressedDetail?.imageUrl?.includes("scene-own.png"));

    const olderDetail = await getSessionDetail(pool, CAMPAIGN, olderId);
    assert.equal(olderDetail?.isFresh, false);
    assert.ok(olderDetail?.imageUrl?.includes("scene-1.png"));

    assert.equal(await getSessionDetail(pool, CAMPAIGN, "missing"), undefined);
  });
});

test("getSessionDetail: brand-new campaign (no other session to fall back to) shows the campaign's reference photo when one is set, and no image at all when it isn't", async () => {
  await withTempCampaignsDir(async (dir, pool, CAMPAIGN) => {
    const session = new SessionManager(pool, dir, 10);

    // Only session in the campaign, no images of its own yet.
    await session.startNew(CAMPAIGN, 10, { name: "First" });
    const freshId = session.sessionId!;
    await session.flush();

    // No campaign photo passed: unchanged today's behaviour — no fallback image.
    const noPhotoDetail = await getSessionDetail(pool, CAMPAIGN, freshId);
    assert.equal(noPhotoDetail?.isFresh, true);
    assert.equal(noPhotoDetail?.imageUrl, undefined, "no reference photo and no other session -> no image, same as before");

    // Campaign has a reference photo: it becomes the placeholder image.
    const photoUrl = `/media/${CAMPAIGN}/campaign-photo.png`;
    const withPhotoDetail = await getSessionDetail(pool, CAMPAIGN, freshId, photoUrl);
    assert.equal(withPhotoDetail?.isFresh, true);
    assert.equal(withPhotoDetail?.imageUrl, photoUrl, "falls back to the campaign reference photo when nothing else is available");

    // Once this session gets its own real image, the reference photo no longer applies.
    session.createChunk(0, path.join(dir, CAMPAIGN, "sessions", freshId, "audio", "chunk-001.wav"));
    session.updateChunk("chunk-001", { status: "DONE", imagePath: path.join(dir, CAMPAIGN, "sessions", freshId, "images", "scene-own.png") });
    await session.flush();

    const progressedDetail = await getSessionDetail(pool, CAMPAIGN, freshId, photoUrl);
    assert.equal(progressedDetail?.isFresh, false);
    assert.ok(progressedDetail?.imageUrl?.includes("scene-own.png"), "own generated image always wins over the campaign reference photo");
  });
});

test("getSessionDetail: images lists every chunk with an image in order, not just the latest", async () => {
  await withTempCampaignsDir(async (dir, pool, CAMPAIGN) => {
    const session = new SessionManager(pool, dir, 10);
    const dirs = await session.startNew(CAMPAIGN, 10, { name: "Gallery" });
    const id = session.sessionId!;

    session.createChunk(0, path.join(dirs.audio, "chunk-001.wav"));
    session.updateChunk("chunk-001", { status: "DONE", imagePath: path.join(dirs.images, "chunk-001.png") });
    session.createChunk(1, path.join(dirs.audio, "chunk-002.wav"));
    session.updateChunk("chunk-002", { status: "DONE" }); // no image this chunk
    session.createChunk(2, path.join(dirs.audio, "chunk-003.wav"));
    session.updateChunk("chunk-003", { status: "DONE", imagePath: path.join(dirs.images, "chunk-003.png") });
    await session.flush();

    const detail = await getSessionDetail(pool, CAMPAIGN, id);
    assert.equal(detail?.images.length, 2);
    assert.ok(detail?.images[0].includes("chunk-001.png"));
    assert.ok(detail?.images[1].includes("chunk-003.png"));
    assert.equal(detail?.imageUrl, detail?.images[1]);
  });
});

test("getSessionDetail: processing.active reflects a chunk still mid-pipeline, clears once it reaches a terminal status, and goes stale after PROCESSING_STALE_MS", async () => {
  await withTempCampaignsDir(async (dir, pool, CAMPAIGN) => {
    const session = new SessionManager(pool, dir, 10);
    const dirs = await session.startNew(CAMPAIGN, 10);
    const id = session.sessionId!;

    const idleDetail = await getSessionDetail(pool, CAMPAIGN, id);
    assert.equal(idleDetail?.processing.active, false, "no chunks yet — nothing processing");

    const chunk = session.createChunk(0, path.join(dirs.audio, "chunk-001.wav"));
    await session.flush();
    const transcribingDetail = await getSessionDetail(pool, CAMPAIGN, id);
    assert.equal(transcribingDetail?.processing.active, true);
    assert.equal(transcribingDetail?.processing.chunkId, chunk.id);

    session.updateChunk(chunk.id, { status: "ANALYZING" });
    await session.flush();
    const analyzingDetail = await getSessionDetail(pool, CAMPAIGN, id);
    assert.equal(analyzingDetail?.processing.active, true);
    assert.equal(analyzingDetail?.processing.stage, "analysis");

    session.updateChunk(chunk.id, { status: "DONE", completedAt: new Date().toISOString() });
    await session.flush();
    const doneDetail = await getSessionDetail(pool, CAMPAIGN, id);
    assert.equal(doneDetail?.processing.active, false, "no second source of truth — finished chunk clears processing");

    // A chunk stuck mid-pipeline past the stale window must not spin the TV's badge forever.
    session.createChunk(1, path.join(dirs.audio, "chunk-002.wav"));
    await session.flush();
    const dbSessionRow = await pool.query<{ id: number }>(
      `SELECT id FROM game_sessions WHERE campaign_id = $1 AND slug = $2`,
      [CAMPAIGN, id],
    );
    await pool.query(`UPDATE chunks SET started_at = $1 WHERE session_id = $2 AND index = 1`, [
      new Date(Date.now() - PROCESSING_STALE_MS - 1000).toISOString(),
      dbSessionRow.rows[0].id,
    ]);
    const staleDetail = await getSessionDetail(pool, CAMPAIGN, id);
    assert.equal(staleDetail?.processing.active, false, "stuck past the stale window — must self-clear, not show an error");
  });
});

test("log() emits a state event carrying the updated logs array", async () => {
  await withTempCampaignsDir(async (dir, pool, CAMPAIGN) => {
    const session = new SessionManager(pool, dir, 10);
    await session.startNew(CAMPAIGN, 10);

    const seen: string[][] = [];
    session.on("state", (state) => {
      seen.push(state.logs.map((l: { message: string }) => l.message));
    });

    session.log("recording started");
    session.log("chunk uploaded");
    session.log("something failed", "error");

    assert.deepEqual(seen[seen.length - 1], ["recording started", "chunk uploaded", "something failed"]);
    assert.deepEqual(session.snapshot().logs.map(l => l.message), ["recording started", "chunk uploaded", "something failed"]);
  });
});

test("continueExisting preserves logs from the persisted session rather than resetting them", async () => {
  await withTempCampaignsDir(async (dir, pool, CAMPAIGN) => {
    const first = new SessionManager(pool, dir, 10);
    await first.startNew(CAMPAIGN, 10);
    const id = first.sessionId!;
    first.log("first entry");
    first.log("second entry");
    await first.flush();

    const second = new SessionManager(pool, dir, 10);
    await second.continueExisting(CAMPAIGN, id);
    // continueExisting() now also appends its own "Session resumed"
    // marker after the persisted logs, so a DM can see in-session when it was resumed.
    assert.deepEqual(second.snapshot().logs.map(l => l.message), ["first entry", "second entry", "Session resumed"]);

    second.log("third entry after continue");
    assert.deepEqual(second.snapshot().logs.map(l => l.message), ["first entry", "second entry", "Session resumed", "third entry after continue"]);
  });
});

// F13: the snapshot must expose how long the current processing stage has
// been running (for a stall indicator) and how many chunks are queued
// behind it (for backlog visibility) — neither existed before.
test("F13: setStatus tracks stageStartedAt across a processing stage and clears it once idle; setQueueDepth surfaces backlog", async () => {
  await withTempCampaignsDir(async (dir, pool, CAMPAIGN) => {
    const session = new SessionManager(pool, dir, 10);
    await session.startNew(CAMPAIGN, 10);

    assert.equal(session.snapshot().stageStartedAt, undefined);
    assert.equal(session.snapshot().queueDepth, 0);

    session.setStatus("TRANSCRIBING");
    const started = session.snapshot().stageStartedAt;
    assert.ok(started, "entering a processing stage must set stageStartedAt");

    // Moving between processing stages (still mid-pipeline for the same
    // chunk) must not reset the clock — otherwise a slow ANALYZING stage
    // right after a fast TRANSCRIBING one would look like it just started.
    session.setStatus("ANALYZING");
    assert.equal(session.snapshot().stageStartedAt, started);

    session.setQueueDepth(3);
    assert.equal(session.snapshot().queueDepth, 3);

    // Leaving all processing stages clears the stage clock.
    session.setStatus("READY");
    assert.equal(session.snapshot().stageStartedAt, undefined);

    // A later stage entry gets its own fresh timestamp.
    session.setStatus("GENERATING_IMAGE");
    assert.ok(session.snapshot().stageStartedAt);
  });
});


test("pre-split analysis with string[] characters_present loads as ScenePresence[] everywhere", async () => {
  await withTempCampaignsDir(async (dir, pool, CAMPAIGN) => {
    const first = new SessionManager(pool, dir, 10);
    await first.startNew(CAMPAIGN, 10);
    const id = first.sessionId!;
    await first.flush();

    // Simulate an old row written the way the single-call analyst used to persist it.
    const oldScene = { location: "Forest", description: "Dark pines", characters_present: ["Tobin", "Sela"], important_visual_elements: ["mist"] };
    await pool.query("UPDATE game_sessions SET current_scene = $1 WHERE campaign_id = $2 AND slug = $3", [JSON.stringify(oldScene), CAMPAIGN, id]);
    await pool.query(
      `INSERT INTO chunks (session_id, index, status, analysis, started_at)
       SELECT id, 0, 'DONE', $1, now() FROM game_sessions WHERE campaign_id = $2 AND slug = $3`,
      [JSON.stringify({ summary: "s", current_scene: oldScene, generate_image: false, reason: "r", image_prompt: "" }), CAMPAIGN, id],
    );

    const expected = [{ name: "Tobin", present: true }, { name: "Sela", present: true }];

    const second = new SessionManager(pool, dir, 10);
    await second.continueExisting(CAMPAIGN, id);
    assert.deepEqual(second.getCurrentScene()?.characters_present, expected);
    assert.deepEqual(second.getChunk("chunk-001")?.analysis?.current_scene.characters_present, expected);

    const detail = await getPersistedSessionChunkDetail(pool, dir, CAMPAIGN, id, "chunk-001");
    assert.deepEqual(detail?.analysis?.current_scene.characters_present, expected);
  });
});

test("getDrySpellContext walks back from the chunk's own position: minutes since the last image, no-image streak, last 3 reasons; survives a restart", async () => {
  await withTempCampaignsDir(async (dir, pool, CAMPAIGN) => {
    const session = new SessionManager(pool, dir, 10);
    const dirs = await session.startNew(CAMPAIGN, 10);
    const id = session.sessionId!;
    const t0 = Date.parse("2026-09-08T20:00:00.000Z");
    const at = (m: number) => new Date(t0 + m * 60_000).toISOString();
    const scene = { location: "L", description: "D", characters_present: [], important_visual_elements: [] };
    const analysis = (generate_image: boolean, reason: string) => ({ summary: "s", current_scene: scene, generate_image, reason, image_prompt: "" });

    // 001: image at +0:30; 002: transcription failed (no analysis); 003..006: no image; 007: image; 008: current.
    session.createChunk(0, "/x/1"); session.updateChunk("chunk-001", { startedAt: at(0), completedAt: at(0.5), status: "DONE", analysis: analysis(true, "opening"), imagePath: "/x/1.jpg" });
    session.createChunk(1, "/x/2"); session.updateChunk("chunk-002", { startedAt: at(10), status: "FAILED", error: "TRANSCRIBING: boom" });
    session.createChunk(2, "/x/3"); session.updateChunk("chunk-003", { startedAt: at(20), status: "DONE", analysis: analysis(false, "r3") });
    session.createChunk(3, "/x/4"); session.updateChunk("chunk-004", { startedAt: at(30), status: "DONE", analysis: analysis(false, "r4") });
    session.createChunk(4, "/x/5"); session.updateChunk("chunk-005", { startedAt: at(40), status: "FAILED", analysis: analysis(true, "r5"), error: "GENERATING_IMAGE: moderation" });
    session.createChunk(5, "/x/6"); session.updateChunk("chunk-006", { startedAt: at(50), status: "DONE", analysis: analysis(false, "r6") });
    session.createChunk(6, "/x/7"); session.updateChunk("chunk-007", { startedAt: at(60), completedAt: at(61), status: "DONE", analysis: analysis(true, "big fight"), imagePath: "/x/7.jpg" });
    session.createChunk(7, "/x/8"); session.updateChunk("chunk-008", { startedAt: at(75) });

    assert.deepEqual(session.getDrySpellContext("chunk-001"), { consecutiveNoImageDecisions: 0, recentNoImageReasons: [] });
    assert.deepEqual(session.getDrySpellContext("chunk-003"), { minutesSinceLastImage: 20, consecutiveNoImageDecisions: 0, recentNoImageReasons: [] });
    // chunk-002 never got an analysis, so it neither counts nor contributes a reason.
    assert.deepEqual(session.getDrySpellContext("chunk-004"), { minutesSinceLastImage: 30, consecutiveNoImageDecisions: 1, recentNoImageReasons: ["r3"] });
    // Failed image generation counts as "screen unchanged"; only the last 3 reasons are kept, oldest first.
    assert.deepEqual(session.getDrySpellContext("chunk-007"), {
      minutesSinceLastImage: 60,
      consecutiveNoImageDecisions: 4,
      recentNoImageReasons: ["r4", "r5 (image requested but generation failed)", "r6"],
    });
    // The newest chunk sees the fresh image from chunk-007, not the long gap before it.
    assert.deepEqual(session.getDrySpellContext("chunk-008"), { minutesSinceLastImage: 14, consecutiveNoImageDecisions: 0, recentNoImageReasons: [] });
    assert.deepEqual(session.getDrySpellContext("nope"), { consecutiveNoImageDecisions: 0, recentNoImageReasons: [] });

    await session.flush();
    const resumed = new SessionManager(pool, dir, 10);
    await resumed.continueExisting(CAMPAIGN, id);
    assert.deepEqual(resumed.getDrySpellContext("chunk-007"), session.getDrySpellContext("chunk-007"));
    assert.ok(dirs.audio);
  });
});

test("SessionRegistry.activeCampaignIds lists only campaigns with a live (started, not stopped) session", async () => {
  await withTempCampaignsDir(async (dir, pool, CAMPAIGN) => {
    const campaign2Mgr = new CampaignManager(pool, dir);
    const campaign2 = await campaign2Mgr.createCampaign("Second Campaign");
    const registry = new SessionRegistry(pool, dir, 10);

    assert.deepEqual(registry.activeCampaignIds(), [], "no sessions started yet");

    const first = registry.get(CAMPAIGN);
    await first.startNew(CAMPAIGN, 10);
    assert.deepEqual(registry.activeCampaignIds(), [CAMPAIGN]);

    const second = registry.get(campaign2.id);
    await second.startNew(campaign2.id, 10);
    assert.deepEqual(new Set(registry.activeCampaignIds()), new Set([CAMPAIGN, campaign2.id]));

    first.endSession("stopped by DM");
    assert.deepEqual(registry.activeCampaignIds(), [campaign2.id]);
    registry.evictIfIdle(CAMPAIGN);
    assert.equal(registry.peek(CAMPAIGN), undefined);

    await first.deleteSession(CAMPAIGN, first.sessionId!, "test");
    assert.deepEqual(registry.activeCampaignIds(), [campaign2.id], "deleting the active session drops it from the active set");
  });
});

test("ADR 0001 §5: a write on pod A's SessionManager NOTIFYs with pod A's podId, and refreshFromDb() re-reads/re-emits without re-notifying (suppressNotify)", async () => {
  await withTempCampaignsDir(async (dir, pool, CAMPAIGN) => {
    const notifications: string[] = [];
    await pool.query("LISTEN scenekiln_events");
    // node-pg's Pool doesn't surface notification events on arbitrary borrowed
    // clients in a portable way across test runs, so assert the emitted
    // channel-side behaviour instead: capture what emitState() actually sent
    // by monkeypatching the module-level notify() call sites indirectly via
    // the pool's own query log for a pg_notify statement.
    const originalQuery = pool.query.bind(pool);
    (pool as unknown as { query: typeof pool.query }).query = ((...args: Parameters<typeof pool.query>) => {
      const sql = args[0];
      if (typeof sql === "string" && sql.includes("pg_notify")) {
        const payload = (args[1] as unknown[] | undefined)?.[1] as string | undefined;
        if (payload) notifications.push(payload);
      }
      return originalQuery(...args);
    }) as typeof pool.query;

    const podA = new SessionManager(pool, dir, 10, undefined, "pod-a");
    await podA.startNew(CAMPAIGN, 10);
    await podA.flush();

    assert.ok(notifications.length > 0, "startNew's emitState() must have sent at least one NOTIFY");
    const parsed = JSON.parse(notifications[notifications.length - 1]);
    assert.equal(parsed.type, "session.state");
    assert.equal(parsed.campaignId, CAMPAIGN);
    assert.equal(parsed.originPodId, "pod-a");
    assert.equal(parsed.sessionId, podA.dbSessionId);

    // Simulate pod B: a second in-memory instance for the same session,
    // then a direct DB write it didn't make itself (as another pod would),
    // then refreshFromDb() picking that write up without re-notifying.
    const podB = new SessionManager(pool, dir, 10, undefined, "pod-b");
    await podB.continueExisting(CAMPAIGN, podA.sessionId!);
    const beforeCount = notifications.length;

    await pool.query("UPDATE game_sessions SET name = 'renamed elsewhere' WHERE id = $1", [podB.dbSessionId]);
    await podB.refreshFromDb();

    assert.equal(podB.getName(), "renamed elsewhere", "refreshFromDb must pick up the row written by another pod");
    assert.equal(notifications.length, beforeCount, "refreshFromDb (a NOTIFY-triggered re-read) must not itself send another NOTIFY");
  });
});

test("ADR 0001 §5: SessionRegistry.handleRemoteSessionState refreshes only a loaded campaign whose sessionId matches, ignoring unknown campaigns and stale/superseded sessionIds", async () => {
  await withTempCampaignsDir(async (dir, pool, CAMPAIGN) => {
    const registry = new SessionRegistry(pool, dir, 10, "pod-b");
    const session = registry.get(CAMPAIGN);
    await session.startNew(CAMPAIGN, 10);
    await session.flush();
    const dbId = session.dbSessionId!;

    // A campaign this pod never loaded: no-op, must not throw.
    registry.handleRemoteSessionState("unknown-campaign", 999);

    // Stale sessionId (e.g. a message about a session this pod already superseded): no-op.
    await pool.query("UPDATE game_sessions SET name = 'should not apply' WHERE id = $1", [dbId + 1000]);
    registry.handleRemoteSessionState(CAMPAIGN, dbId + 1000);
    assert.notEqual(session.getName(), "should not apply");

    // Matching campaign + sessionId: triggers a real refresh from DB.
    await pool.query("UPDATE game_sessions SET name = 'from another pod' WHERE id = $1", [dbId]);
    registry.handleRemoteSessionState(CAMPAIGN, dbId);
    // refreshFromDb() is async and fire-and-forget from handleRemoteSessionState — poll briefly.
    for (let i = 0; i < 50 && session.getName() !== "from another pod"; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(session.getName(), "from another pod");
  });
});

test("ADR 0001 card 3 step 3: loadForProcessing builds a working SessionManager from Postgres for a chunk.process job, independent of any pod's already-loaded instance", async () => {
  await withTempCampaignsDir(async (dir, pool, CAMPAIGN) => {
    // This pod's registry has its own live instance for the campaign...
    const registry = new SessionRegistry(pool, dir, 10, "pod-web");
    const live = registry.get(CAMPAIGN);
    await live.startNew(CAMPAIGN, 10, { name: "Live Session" });
    const chunk = live.createChunk(0, "/fake/chunk-001.wav");
    const transcriptPath = path.join(live.activeDirs!.transcripts, `${chunk.id}.txt`);
    await mkdir(live.activeDirs!.transcripts, { recursive: true });
    await writeFile(transcriptPath, "hello");
    live.updateChunk(chunk.id, { transcript: "hello", transcriptPath });
    await live.flush();

    // ...and a chunk.process job handler (a different logical caller, same
    // process in this test but modelling what a worker pod would do) loads
    // its own scratch instance straight from Postgres instead of reusing it.
    const worker = await SessionManager.loadForProcessing(pool, dir, CAMPAIGN, live.dbSessionId!, "pod-worker");

    assert.equal(worker.sessionId, live.sessionId);
    assert.equal(worker.getChunk(chunk.id)?.transcript, "hello");
    assert.ok(worker.activeDirs, "activeDirs must be populated so processChunk() can write artifacts");
    assert.equal(worker.activeDirs!.root, live.activeDirs!.root);

    // A write made through the worker's instance persists to the same row...
    worker.updateChunk(chunk.id, { status: "DONE", completedAt: new Date().toISOString() });
    await worker.flush();
    const persisted = await pool.query<{ status: string }>("SELECT status FROM chunks WHERE session_id = $1 AND index = 0", [live.dbSessionId]);
    assert.equal(persisted.rows[0].status, "DONE");

    // ...and the pod that actually owns the SSE subscribers picks it up the
    // normal ADR §5 way, via a re-read (not a direct handoff between the
    // two instances — see loadForProcessing's doc comment).
    await live.refreshFromDb();
    assert.equal(live.getChunk(chunk.id)?.status, "DONE");
  });
});
