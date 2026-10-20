import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type pg from "pg";
import { createServer, type ServerDeps } from "./server.js";
import { createIdentityProvider } from "../identity/identity.js";
import { CampaignManager } from "../campaign/campaign-manager.js";
import { testPool } from "../testing/test-db.js";
import type { MagicLinkMailer } from "../identity/mailer.js";
import { config } from "../config.js";

/** Captures the link instead of sending real email — see ConsoleMagicLinkMailer for the prod path. */
class CapturingMailer implements MagicLinkMailer {
  lastUrl: string | undefined;
  async sendLoginLink(_email: string, url: string): Promise<void> {
    this.lastUrl = url;
  }
}

async function bootHostedServer(pool: pg.Pool, mailer: MagicLinkMailer, platformAdminEmails: string[] = []) {
  const dir = await mkdtemp(path.join(tmpdir(), "dnd-hosted-boot-"));
  const identity = createIdentityProvider("hosted", pool);
  const campaign = new CampaignManager(pool, path.join(dir, "campaigns"));
  const app = createServer({
    campaignsDir: path.join(dir, "campaigns"),
    publicDir: path.resolve("public"),
    identity,
    auth: { pool, mailer, platformAdminEmails },
    campaign,
    pool,
  } as ServerDeps);
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return {
    base: `http://127.0.0.1:${address.port}`,
    close: async () => {
      await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
      await rm(dir, { recursive: true, force: true });
    },
  };
}

function tokenFromUrl(url: string): string {
  return new URL(url).searchParams.get("token")!;
}

test("hosted login happy path: request link, consume it, session cookie resolves to the owning account", async () => {
  const pool = await testPool();
  const mailer = new CapturingMailer();
  const { base, close } = await bootHostedServer(pool, mailer);
  try {
    const email = `happy-${crypto.randomUUID()}@example.test`;
    const req = await fetch(`${base}/api/auth/magic-link`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email }),
    });
    assert.equal(req.status, 200);
    assert.ok(mailer.lastUrl, "mailer received a link");
    const token = tokenFromUrl(mailer.lastUrl!);

    const consume = await fetch(`${base}/api/auth/magic-link/consume?token=${token}`, { method: "POST" });
    assert.equal(consume.status, 200);
    const setCookie = consume.headers.get("set-cookie");
    assert.ok(setCookie?.startsWith("dnd_session="));
    const cookie = setCookie!.split(";")[0];

    const me = await (await fetch(`${base}/api/auth/me`, { headers: { cookie } })).json() as { ownerId?: string };
    assert.ok(me.ownerId, "cookie resolves to an owner id");

    const account = await pool.query<{ email: string; email_verified_at: Date | null }>("SELECT email, email_verified_at FROM accounts WHERE id = $1", [Number(me.ownerId)]);
    assert.equal(account.rows[0].email, email);
    assert.ok(account.rows[0].email_verified_at, "consuming the link verifies the email — this is the starter-grant hook trigger");
  } finally {
    await close();
  }
});

test("expired magic link is rejected and grants no session", async () => {
  const pool = await testPool();
  const mailer = new CapturingMailer();
  const { base, close } = await bootHostedServer(pool, mailer);
  try {
    const email = `expired-${crypto.randomUUID()}@example.test`;
    // Insert an already-expired invite directly rather than waiting out the real TTL.
    const { createHash, randomBytes } = await import("node:crypto");
    const rawToken = randomBytes(32).toString("hex");
    await pool.query(
      "INSERT INTO invites (token_hash, email, purpose, expires_at) VALUES ($1, $2, 'login', now() - interval '1 minute')",
      [createHash("sha256").update(rawToken).digest("hex"), email],
    );
    const consume = await fetch(`${base}/api/auth/magic-link/consume?token=${rawToken}`, { method: "POST" });
    assert.equal(consume.status, 400);
    assert.equal(consume.headers.get("set-cookie"), null);
    const body = await consume.json() as { error: string };
    assert.match(body.error, /expired/i);
  } finally {
    await close();
  }
});

test("a consumed magic link cannot be replayed (single use)", async () => {
  const pool = await testPool();
  const mailer = new CapturingMailer();
  const { base, close } = await bootHostedServer(pool, mailer);
  try {
    const email = `reuse-${crypto.randomUUID()}@example.test`;
    await fetch(`${base}/api/auth/magic-link`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email }),
    });
    const token = tokenFromUrl(mailer.lastUrl!);

    const first = await fetch(`${base}/api/auth/magic-link/consume?token=${token}`, { method: "POST" });
    assert.equal(first.status, 200);

    const second = await fetch(`${base}/api/auth/magic-link/consume?token=${token}`, { method: "POST" });
    assert.equal(second.status, 400);
    const body = await second.json() as { error: string };
    assert.match(body.error, /already been used/i);
  } finally {
    await close();
  }
});

test("hosted login grants platform_admin when the email is in DND_HELPER_PLATFORM_ADMIN_EMAILS, and revokes it on a later login once removed", async () => {
  const pool = await testPool();
  const mailer = new CapturingMailer();
  const email = `user-${crypto.randomUUID()}@example.test`;

  const admin = await bootHostedServer(pool, mailer, [email]);
  try {
    await fetch(`${admin.base}/api/auth/magic-link`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email }),
    });
    const token = tokenFromUrl(mailer.lastUrl!);
    const consume = await fetch(`${admin.base}/api/auth/magic-link/consume?token=${token}`, { method: "POST" });
    const body = await consume.json() as { ownerId: string };
    const account = await pool.query<{ role: string }>("SELECT role FROM accounts WHERE id = $1", [Number(body.ownerId)]);
    assert.equal(account.rows[0].role, "platform_admin");
  } finally {
    await admin.close();
  }

  // Same account, second login, this time the email list no longer contains it.
  const nonAdmin = await bootHostedServer(pool, mailer, []);
  try {
    await fetch(`${nonAdmin.base}/api/auth/magic-link`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email }),
    });
    const token = tokenFromUrl(mailer.lastUrl!);
    const consume = await fetch(`${nonAdmin.base}/api/auth/magic-link/consume?token=${token}`, { method: "POST" });
    const body = await consume.json() as { ownerId: string };
    const account = await pool.query<{ role: string }>("SELECT role FROM accounts WHERE id = $1", [Number(body.ownerId)]);
    assert.equal(account.rows[0].role, "user");
  } finally {
    await nonAdmin.close();
  }
});

test("self-host mode has no /api/auth routes mounted at all — hosted auth wiring never leaks into self-host", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "dnd-selfhost-noauth-"));
  try {
    const pool = await testPool();
    const identity = createIdentityProvider("self-host");
    const campaign = new CampaignManager(pool, path.join(dir, "campaigns"));
    const app = createServer({
      campaignsDir: path.join(dir, "campaigns"),
      publicDir: path.resolve("public"),
      identity,
      campaign,
      pool,
    } as ServerDeps);
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const base = `http://127.0.0.1:${address.port}`;
    const res = await fetch(`${base}/api/auth/magic-link`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: "x@example.test" }),
    });
    assert.equal(res.status, 404, "no auth deps -> route was never mounted, not disabled");
    await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("magic-link URL uses config.publicBaseUrl and is not poisoned by Host header (SEC-AUTH-02)", async () => {
  const pool = await testPool();
  const mailer = new CapturingMailer();
  const { base, close } = await bootHostedServer(pool, mailer);
  const originalBaseUrl = config.publicBaseUrl;
  config.publicBaseUrl = "https://app.scenekiln.com";
  try {
    const email = `victim-${crypto.randomUUID()}@example.test`;
    const res = await fetch(`${base}/api/auth/magic-link`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Host": "evil-attacker.example.com",
      },
      body: JSON.stringify({ email }),
    });
    assert.equal(res.status, 200);
    assert.ok(mailer.lastUrl, "Mailer did not receive url");
    assert.ok(mailer.lastUrl.startsWith("https://app.scenekiln.com/api/auth/magic-link/consume"), `Expected https://app.scenekiln.com/..., got ${mailer.lastUrl}`);
    assert.ok(!mailer.lastUrl.includes("evil-attacker.example.com"), `Mailer URL was poisoned by Host header: ${mailer.lastUrl}`);
  } finally {
    config.publicBaseUrl = originalBaseUrl;
    await close();
  }
});

test("magic-link endpoint rate limits rapid requests from the same IP (SEC-AUTH-03)", async () => {
  const pool = await testPool();
  const mailer = new CapturingMailer();
  const { base, close } = await bootHostedServer(pool, mailer);
  try {
    let got429 = false;
    for (let i = 0; i < 20; i++) {
      const email = `rapid-${i}-${crypto.randomUUID()}@example.test`;
      const res = await fetch(`${base}/api/auth/magic-link`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email }),
      });
      if (res.status === 429) {
        got429 = true;
        break;
      }
    }
    assert.ok(got429, "Expected 429 Too Many Requests after rapid calls to /api/auth/magic-link");
  } finally {
    await close();
  }
});


