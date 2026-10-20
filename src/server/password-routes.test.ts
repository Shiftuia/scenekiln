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

// A password that's long, unpredictable and near-certainly absent from HIBP's
// corpus, so tests aren't at the mercy of the (offline-blocked, fails-open)
// pwned-password check ever actually returning pwned:true here.
function freshPassword(): string {
  return `Str0ng-${crypto.randomUUID()}-Pw`;
}

async function bootHostedServer(pool: pg.Pool, mailer: MagicLinkMailer, platformAdminEmails: string[] = []) {
  const dir = await mkdtemp(path.join(tmpdir(), "dnd-password-boot-"));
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

test("password registration happy path: register, confirm email, then log in with the same password", async () => {
  const pool = await testPool();
  const mailer = new CapturingMailer();
  const { base, close } = await bootHostedServer(pool, mailer);
  try {
    const email = `pw-happy-${crypto.randomUUID()}@example.test`;
    const password = freshPassword();
    const register = await fetch(`${base}/api/auth/register`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, password }),
    });
    assert.equal(register.status, 200);
    assert.ok(mailer.lastUrl, "mailer received a confirm link");

    // No account row exists yet — the hash lives on the invite until confirmation.
    const before = await pool.query("SELECT id FROM accounts WHERE email = $1", [email]);
    assert.equal(before.rows.length, 0, "no account row before email confirmation");

    const token = tokenFromUrl(mailer.lastUrl!);
    const confirm = await fetch(`${base}/api/auth/email-confirm?token=${token}`, { method: "POST" });
    assert.equal(confirm.status, 200);
    const setCookie = confirm.headers.get("set-cookie");
    assert.ok(setCookie?.startsWith("dnd_session="), "confirming logs the caller straight in");

    const after = await pool.query<{ email_verified_at: Date | null }>("SELECT email_verified_at FROM accounts WHERE email = $1", [email]);
    assert.ok(after.rows[0]?.email_verified_at, "confirming registration verifies the email");

    const login = await fetch(`${base}/api/auth/login`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, password }),
    });
    assert.equal(login.status, 200);
    assert.ok(login.headers.get("set-cookie")?.startsWith("dnd_session="));
  } finally {
    await close();
  }
});

test("login rejects a wrong password, and a nonexistent account gets the identical error/status (no enumeration)", async () => {
  const pool = await testPool();
  const mailer = new CapturingMailer();
  const email = `pw-wrong-${crypto.randomUUID()}@example.test`;
  const password = freshPassword();
  {
    const { base, close } = await bootHostedServer(pool, mailer);
    try {
      await fetch(`${base}/api/auth/register`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, password }),
      });
      const token = tokenFromUrl(mailer.lastUrl!);
      await fetch(`${base}/api/auth/email-confirm?token=${token}`, { method: "POST" });
    } finally {
      await close();
    }
  }

  // Separate server instances (fresh in-memory LoginBackoff each) so the two checks below
  // don't trip each other's shared-IP backoff and turn into an unrelated 429.
  const wrongPasswordServer = await bootHostedServer(pool, mailer);
  let wrongBody: { error: string };
  try {
    const wrong = await fetch(`${wrongPasswordServer.base}/api/auth/login`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, password: "not-the-password" }),
    });
    assert.equal(wrong.status, 401);
    wrongBody = await wrong.json() as { error: string };
  } finally {
    await wrongPasswordServer.close();
  }

  const noSuchAccountServer = await bootHostedServer(pool, mailer);
  try {
    const noSuchAccount = await fetch(`${noSuchAccountServer.base}/api/auth/login`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: `nobody-${crypto.randomUUID()}@example.test`, password }),
    });
    assert.equal(noSuchAccount.status, 401);
    const noSuchBody = await noSuchAccount.json() as { error: string };
    assert.equal(wrongBody.error, noSuchBody.error, "wrong-password and no-such-account must be indistinguishable");
  } finally {
    await noSuchAccountServer.close();
  }
});

test("repeated failed logins for the same account trip the backoff with a 429 and Retry-After", async () => {
  const pool = await testPool();
  const mailer = new CapturingMailer();
  const { base, close } = await bootHostedServer(pool, mailer);
  try {
    const email = `pw-backoff-${crypto.randomUUID()}@example.test`;
    const password = freshPassword();
    await fetch(`${base}/api/auth/register`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, password }),
    });
    const token = tokenFromUrl(mailer.lastUrl!);
    await fetch(`${base}/api/auth/email-confirm?token=${token}`, { method: "POST" });

    let sawThrottled = false;
    for (let i = 0; i < 8; i++) {
      const res = await fetch(`${base}/api/auth/login`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, password: "still-wrong" }),
      });
      if (res.status === 429) {
        sawThrottled = true;
        assert.ok(res.headers.get("retry-after"), "429 carries Retry-After");
        break;
      }
      assert.equal(res.status, 401);
    }
    assert.ok(sawThrottled, "enough failed attempts eventually trip the backoff");
  } finally {
    await close();
  }
});

test("password reset: request, confirm with a new password, old password stops working, and other sessions are ended", async () => {
  const pool = await testPool();
  const mailer = new CapturingMailer();
  const { base, close } = await bootHostedServer(pool, mailer);
  try {
    const email = `pw-reset-${crypto.randomUUID()}@example.test`;
    const oldPassword = freshPassword();
    await fetch(`${base}/api/auth/register`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, password: oldPassword }),
    });
    const confirmToken = tokenFromUrl(mailer.lastUrl!);
    const confirm = await fetch(`${base}/api/auth/email-confirm?token=${confirmToken}`, { method: "POST" });
    const oldSessionCookie = confirm.headers.get("set-cookie")!.split(";")[0];

    const resetRequest = await fetch(`${base}/api/auth/password-reset`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email }),
    });
    assert.equal(resetRequest.status, 200);
    const resetToken = tokenFromUrl(mailer.lastUrl!);

    const newPassword = freshPassword();
    const resetConfirm = await fetch(`${base}/api/auth/password-reset/confirm?token=${resetToken}`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ password: newPassword }),
    });
    assert.equal(resetConfirm.status, 200);

    const oldLogin = await fetch(`${base}/api/auth/login`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, password: oldPassword }),
    });
    assert.equal(oldLogin.status, 401, "old password no longer works");
    await close();

    // Fresh server (fresh in-memory LoginBackoff) so the failed old-password attempt just
    // above doesn't trip this account's IP-level backoff and turn the next check into a 429.
    const afterReset = await bootHostedServer(pool, mailer);
    try {
      const newLogin = await fetch(`${afterReset.base}/api/auth/login`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, password: newPassword }),
      });
      assert.equal(newLogin.status, 200, "new password works");

      const meWithOldSession = await fetch(`${afterReset.base}/api/auth/me`, { headers: { cookie: oldSessionCookie } });
      const meBody = await meWithOldSession.json() as { ownerId?: string };
      assert.ok(!meBody.ownerId, "the session from before the reset was ended");
    } finally {
      await afterReset.close();
    }
  } finally {
    // already closed above in the success path; harmless if double-closed via listen state, but
    // guard for the assertion-throws-before-close case.
    await close().catch(() => undefined);
  }
});

test("a password-reset link cannot be replayed, and an unknown email gets the same 200 response (no enumeration)", async () => {
  const pool = await testPool();
  const mailer = new CapturingMailer();
  const { base, close } = await bootHostedServer(pool, mailer);
  try {
    const unknownReset = await fetch(`${base}/api/auth/password-reset`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: `nobody-${crypto.randomUUID()}@example.test` }),
    });
    assert.equal(unknownReset.status, 200);

    const email = `pw-replay-${crypto.randomUUID()}@example.test`;
    const password = freshPassword();
    await fetch(`${base}/api/auth/register`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, password }),
    });
    const confirmToken = tokenFromUrl(mailer.lastUrl!);
    await fetch(`${base}/api/auth/email-confirm?token=${confirmToken}`, { method: "POST" });

    await fetch(`${base}/api/auth/password-reset`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email }),
    });
    const resetToken = tokenFromUrl(mailer.lastUrl!);
    const first = await fetch(`${base}/api/auth/password-reset/confirm?token=${resetToken}`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ password: freshPassword() }),
    });
    assert.equal(first.status, 200);
    const second = await fetch(`${base}/api/auth/password-reset/confirm?token=${resetToken}`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ password: freshPassword() }),
    });
    assert.equal(second.status, 400);
    const body = await second.json() as { error: string };
    assert.match(body.error, /already been used/i);
  } finally {
    await close();
  }
});

test("registration rejects a policy-violating password (too short) before ever touching the mailer", async () => {
  const pool = await testPool();
  const mailer = new CapturingMailer();
  const { base, close } = await bootHostedServer(pool, mailer);
  try {
    const email = `pw-short-${crypto.randomUUID()}@example.test`;
    const res = await fetch(`${base}/api/auth/register`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, password: "short" }),
    });
    assert.equal(res.status, 400);
    assert.ok(!mailer.lastUrl, "no confirm link was ever sent for a rejected password");
  } finally {
    await close();
  }
});

test("password-change requires the current password and a session, and ends every other session but the caller's own", async () => {
  const pool = await testPool();
  const mailer = new CapturingMailer();
  const { base, close } = await bootHostedServer(pool, mailer);
  try {
    const email = `pw-change-${crypto.randomUUID()}@example.test`;
    const oldPassword = freshPassword();
    await fetch(`${base}/api/auth/register`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, password: oldPassword }),
    });
    const confirmToken = tokenFromUrl(mailer.lastUrl!);
    const confirm = await fetch(`${base}/api/auth/email-confirm?token=${confirmToken}`, { method: "POST" });
    const firstSessionCookie = confirm.headers.get("set-cookie")!.split(";")[0];

    const secondLogin = await fetch(`${base}/api/auth/login`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, password: oldPassword }),
    });
    const secondSessionCookie = secondLogin.headers.get("set-cookie")!.split(";")[0];

    const unauth = await fetch(`${base}/api/auth/password-change`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ currentPassword: oldPassword, newPassword: freshPassword() }),
    });
    assert.equal(unauth.status, 401);

    const newPassword = freshPassword();
    const wrongCurrent = await fetch(`${base}/api/auth/password-change`, {
      method: "POST", headers: { "Content-Type": "application/json", cookie: secondSessionCookie }, body: JSON.stringify({ currentPassword: "nope", newPassword }),
    });
    assert.equal(wrongCurrent.status, 401);

    const change = await fetch(`${base}/api/auth/password-change`, {
      method: "POST", headers: { "Content-Type": "application/json", cookie: secondSessionCookie }, body: JSON.stringify({ currentPassword: oldPassword, newPassword }),
    });
    assert.equal(change.status, 200);

    const staleSession = await fetch(`${base}/api/auth/me`, { headers: { cookie: firstSessionCookie } });
    const staleBody = await staleSession.json() as { ownerId?: string };
    assert.ok(!staleBody.ownerId, "the other session was ended by the password change");

    const survivingSession = await fetch(`${base}/api/auth/me`, { headers: { cookie: secondSessionCookie } });
    const survivingBody = await survivingSession.json() as { ownerId?: string };
    assert.ok(survivingBody.ownerId, "the session that made the change survives");
  } finally {
    await close();
  }
});

test("register and password-reset URLs use config.publicBaseUrl and are not poisoned by Host header (SEC-AUTH-02)", async () => {
  const pool = await testPool();
  const mailer = new CapturingMailer();
  const { base, close } = await bootHostedServer(pool, mailer);
  const originalBaseUrl = config.publicBaseUrl;
  config.publicBaseUrl = "https://app.scenekiln.com";
  try {
    const email = `victim-${crypto.randomUUID()}@example.test`;
    // Register
    const reg = await fetch(`${base}/api/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Host": "evil.attacker.example.com" },
      body: JSON.stringify({ email, password: freshPassword() }),
    });
    assert.equal(reg.status, 200);
    assert.ok(mailer.lastUrl, "Mailer did not receive registration confirmation url");
    assert.ok(mailer.lastUrl.startsWith("https://app.scenekiln.com/api/auth/email-confirm"), `Expected https://app.scenekiln.com/..., got ${mailer.lastUrl}`);
    assert.ok(!mailer.lastUrl.includes("evil.attacker.example.com"), `Registration URL poisoned: ${mailer.lastUrl}`);

    // Confirm email to make account eligible for password-reset
    const token = tokenFromUrl(mailer.lastUrl);
    const confirm = await fetch(`${base}/api/auth/email-confirm?token=${token}`, { method: "POST" });
    assert.equal(confirm.status, 200);

    // Password reset
    const resetMailer = new CapturingMailer();
    const { base: resetBase, close: resetClose } = await bootHostedServer(pool, resetMailer);
    try {
      const reset = await fetch(`${resetBase}/api/auth/password-reset`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Host": "evil.attacker.example.com" },
        body: JSON.stringify({ email }),
      });
      assert.equal(reset.status, 200);
      assert.ok(typeof resetMailer.lastUrl === "string", "Mailer did not receive reset url");
      assert.ok(resetMailer.lastUrl.startsWith("https://app.scenekiln.com/api/auth/password-reset/confirm"), `Expected https://app.scenekiln.com/..., got ${resetMailer.lastUrl}`);
      assert.ok(!resetMailer.lastUrl.includes("evil.attacker.example.com"), `Password-reset URL poisoned: ${resetMailer.lastUrl}`);
    } finally {
      await resetClose();
    }
  } finally {
    config.publicBaseUrl = originalBaseUrl;
    await close();
  }
});

