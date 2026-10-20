/**
 * ADR 0001 card 8, self-host side: the same "no chunk lost across a
 * restart" guarantee multipod gets from JOBS_BACKEND=pgboss/pg-boss
 * redelivery must also hold for self-host's one-container, default-config
 * (ROLE=all, JOBS_BACKEND=inline, STORAGE_DRIVER=disk) deployment — a
 * `docker restart` mid-recording must not lose a chunk that was already
 * accepted (202) before the restart.
 *
 * Runs on a throwaway compose profile with its own container names/ports/DB
 * (scenekiln-selfhost-restart-verify / scenekiln-selfhost-restart-verify-pg,
 * port 9204/9254), never the live `scenekiln`/`scenekiln-postgres` — per
 * standing instructions, the live site/DB are never touched by a verify
 * script. Torn down in a `finally` block.
 *
 * Usage:
 *   npx tsx scripts/verify-selfhost-restart.ts
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { writeFileSync, unlinkSync, existsSync, readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import pg from "pg";

const COMPOSE_FILE = "docker-compose.selfhost-restart-verify.yml";
const ENV_FILE = ".env.selfhost-restart-verify";
const BASE = "http://127.0.0.1:9204";
const PG_PORT = 9254;

function sh(cmd: string, args: string[]): string {
  return execFileSync(cmd, args, { encoding: "utf-8", stdio: ["ignore", "pipe", "inherit"] });
}
function compose(...args: string[]): string {
  return sh("docker", ["compose", "-f", COMPOSE_FILE, "--env-file", ENV_FILE, ...args]);
}

let failures: string[] = [];
function check(label: string, cond: boolean, detail?: string) {
  if (cond) console.log(`  PASS: ${label}`);
  else { console.log(`  FAIL: ${label}${detail ? ` — ${detail}` : ""}`); failures.push(label); }
}

async function waitForHealth(base: string, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const res = await fetch(`${base}/health`);
      if (res.ok) return;
    } catch { /* not up yet */ }
    if (Date.now() > deadline) throw new Error(`${base}/health did not become healthy within ${timeoutMs}ms`);
    await sleep(500);
  }
}

async function postChunk(campaignId: string, sessionId: string): Promise<Response> {
  const body = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), randomBytes(64)]);
  return fetch(`${BASE}/api/campaigns/${campaignId}/sessions/${sessionId}/chunks`, {
    method: "POST",
    headers: { "Content-Type": "audio/webm", "X-Chunk-Local-Id": randomBytes(8).toString("hex") },
    body,
  });
}

async function countChunks(pool: pg.Pool, campaignId: string): Promise<number> {
  const res = await pool.query<{ count: string }>(
    `SELECT count(*) FROM chunks c JOIN game_sessions s ON s.id = c.session_id WHERE s.campaign_id = $1`,
    [campaignId],
  );
  return Number(res.rows[0].count);
}

async function main() {
  writeFileSync(ENV_FILE, `SELFHOST_VERIFY_PG_PASSWORD=${randomBytes(16).toString("hex")}\n`);

  console.log("Building and starting the self-host (ROLE=all, one container) verify stack...");
  compose("up", "-d", "--build");

  try {
    await waitForHealth(BASE, 120_000);

    const pool = new pg.Pool({ host: "127.0.0.1", port: PG_PORT, user: "scenekiln", password: readPgPassword(), database: "scenekiln" });
    const created = await fetch(`${BASE}/api/campaigns`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: "Self-host Restart Verify", gameMasterName: "Game Master" }) }).then((r) => r.json()) as { id: string };
    const campaignId = created.id;
    await fetch(`${BASE}/api/campaigns/${campaignId}/characters`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: "Grimm", description: "a dwarf" }) });
    const onePixelPng = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
    await fetch(`${BASE}/api/campaigns/${campaignId}/photo`, { method: "POST", headers: { "Content-Type": "image/png" }, body: onePixelPng });
    await pool.query(
      `UPDATE characters SET data = jsonb_set(jsonb_set(data, '{visualStatus}', '"ready"'), '{visual}', '"a dwarf, stocky, red beard"') WHERE campaign_id = $1`,
      [campaignId],
    );
    await pool.query(`UPDATE characters SET data = jsonb_set(data, '{visualReadyRevision}', COALESCE(data->'visualRevision', '0'::jsonb)) WHERE campaign_id = $1`, [campaignId]);
    await fetch(`${BASE}/api/campaigns/${campaignId}/consent`, { method: "POST" });
    const startRes = await fetch(`${BASE}/api/campaigns/${campaignId}/sessions/start`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: "Restart test session" }) });
    check("session start succeeds", startRes.ok, `status ${startRes.status}`);
    const sessionsRes = await fetch(`${BASE}/api/campaigns/${campaignId}/sessions`).then((r) => r.json()) as { id: string }[];
    if (sessionsRes.length === 0) throw new Error("no session was created");
    const sessionId = sessionsRes[0].id;

    console.log("\nUploading a chunk, then docker restart-ing the single self-host container mid-recording —");
    const before = await countChunks(pool, campaignId);
    const uploadRes = await postChunk(campaignId, sessionId);
    check("chunk upload before restart is accepted (202)", uploadRes.status === 202, `status ${uploadRes.status}`);
    await sleep(300); // let the write actually commit before the restart cuts the connection
    sh("docker", ["restart", "scenekiln-selfhost-restart-verify"]);
    await waitForHealth(BASE, 60_000);
    const after = await countChunks(pool, campaignId);
    check("chunk uploaded right before the restart is still in the DB after the container comes back", after === before + 1, `expected ${before + 1}, got ${after}`);

    console.log("\nA second chunk after the restart still uploads and processes normally —");
    const postRestartUpload = await postChunk(campaignId, sessionId);
    check("upload after restart succeeds", postRestartUpload.ok, `status ${postRestartUpload.status}`);
    const afterSecond = await countChunks(pool, campaignId);
    check("no chunk lost across the restart (before+2 total)", afterSecond === before + 2, `expected ${before + 2}, got ${afterSecond}`);

    await pool.end();
    console.log(`\n${failures.length === 0 ? "ALL SCENARIOS PASSED" : `${failures.length} SCENARIO(S) FAILED`}`);
    if (failures.length > 0) { console.log("Failed:", failures.join("; ")); process.exitCode = 1; }
  } finally {
    console.log("\nTearing down the self-host restart verify stack...");
    compose("down", "-v");
    if (existsSync(ENV_FILE)) unlinkSync(ENV_FILE);
  }
}

function readPgPassword(): string {
  const line = readFileSync(ENV_FILE, "utf-8").split("\n").find((l: string) => l.startsWith("SELFHOST_VERIFY_PG_PASSWORD="));
  if (!line) throw new Error(`SELFHOST_VERIFY_PG_PASSWORD not found in ${ENV_FILE}`);
  return line.split("=")[1];
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
