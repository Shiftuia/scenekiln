import type { Express, Request, Response } from "express";
import { z } from "zod";
import type pg from "pg";
import { resolveAccountId } from "../identity/identity.js";
import { accountSpendMicros } from "../costs/spend-guard.js";
import { microsToUsdString } from "../costs/money.js";
import { config } from "../config.js";
import { storeByokApiKey, getByokStatus, deleteByokApiKey } from "./store.js";

const OPENROUTER_KEY_EXCHANGE_URL = "https://openrouter.ai/api/v1/auth/keys";

const ExchangeSchema = z.object({
  code: z.string().trim().min(1),
  codeVerifier: z.string().trim().min(1),
  codeChallengeMethod: z.enum(["S256", "plain"]).optional(),
});

/**
 * BYOK (bring-your-own-key): lets a hosted-mode account connect their own
 * OpenRouter API key via OAuth PKCE (see docs §"Hosted") instead of relying
 * on the platform's shared key. The authorization-code -> API-key exchange
 * happens server-side so the raw key never round-trips through the browser
 * as anything other than the one response it's issued in — it's encrypted
 * and stored immediately (src/byok/store.ts), never logged, never echoed
 * back in any response after this one.
 *
 * The PKCE code_verifier/code_challenge dance itself (Step 1: redirect to
 * openrouter.ai/auth, generate verifier+challenge) happens entirely in the
 * browser — this server only ever sees the resulting `code` and
 * `codeVerifier` in the exchange call below, matching OpenRouter's
 * documented flow (https://openrouter.ai/docs/guides/overview/auth/oauth).
 */
export function mountByokRoutes(app: Express, pool: pg.Pool): void {
  app.post("/api/account/openrouter-key/exchange", async (req: Request, res: Response) => {
    if (!req.owner) { res.status(401).json({ ok: false, error: "Sign in first" }); return; }
    const parsed = ExchangeSchema.safeParse(req.body);
    if (!parsed.success) { res.status(400).json({ ok: false, error: "code and codeVerifier are required" }); return; }

    let response: globalThis.Response;
    try {
      response = await fetch(OPENROUTER_KEY_EXCHANGE_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          code: parsed.data.code,
          code_verifier: parsed.data.codeVerifier,
          code_challenge_method: parsed.data.codeChallengeMethod ?? "S256",
        }),
      });
    } catch (err) {
      res.status(502).json({ ok: false, error: `Could not reach OpenRouter: ${(err as Error).message}` });
      return;
    }
    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      res.status(502).json({ ok: false, error: `OpenRouter key exchange failed (${response.status}): ${detail.slice(0, 300)}` });
      return;
    }
    const json = (await response.json().catch(() => undefined)) as { key?: string } | undefined;
    if (!json?.key) { res.status(502).json({ ok: false, error: "OpenRouter key exchange returned no key" }); return; }

    try {
      const accountId = resolveAccountId(req.owner.ownerId);
      await storeByokApiKey(pool, accountId, json.key);
      res.json({ ok: true });
    } catch (err) {
      // A misconfigured BYOK_ENCRYPTION_KEY must fail loudly here, never
      // fall through to storing the plaintext key — see src/byok/crypto.ts.
      res.status(500).json({ ok: false, error: (err as Error).message });
    }
  });

  app.get("/api/account/openrouter-key", async (req: Request, res: Response) => {
    if (!req.owner) { res.status(401).json({ ok: false, error: "Sign in first" }); return; }
    try {
      const accountId = resolveAccountId(req.owner.ownerId);
      const status = await getByokStatus(pool, accountId);
      const spendUsd = microsToUsdString(await accountSpendMicros(pool, accountId, config.spendCapAccountWindowHours));
      res.json({ ok: true, ...status, spendUsd, spendCapUsd: config.spendCapAccountUsd, spendWindowHours: config.spendCapAccountWindowHours });
    } catch (err) {
      res.status(500).json({ ok: false, error: (err as Error).message });
    }
  });

  app.delete("/api/account/openrouter-key", async (req: Request, res: Response) => {
    if (!req.owner) { res.status(401).json({ ok: false, error: "Sign in first" }); return; }
    try {
      const accountId = resolveAccountId(req.owner.ownerId);
      await deleteByokApiKey(pool, accountId);
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ ok: false, error: (err as Error).message });
    }
  });
}
