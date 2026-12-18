import express, { type Express, type Request, type Response, type NextFunction, type RequestHandler } from "express";
import path from "node:path";
import type pg from "pg";
import type { SessionRegistry } from "../session/session-manager.js";
import { validateSessionIds } from "../session/session-manager.js";
import type { CampaignManager } from "../campaign/campaign-manager.js";
import type { CampaignGraphManager } from "../facts/graph-manager.js";
import type { Journey } from "../journey/journey.js";
import { listCampaigns } from "../campaign/campaign-manager.js";
import type { GlobalSettings } from "../types.js";
import { fileURLToPath } from "node:url";
import { mountSwagger } from "./swagger-docs.js";
import { listStylePresets } from "../image/style-presets.js";
import type { IdentityProvider } from "../identity/identity.js";
import { attachOwner, SelfHostIdentityProvider } from "../identity/identity.js";
import { mountAuthRoutes } from "../identity/auth-routes.js";
import { mountPasswordRoutes } from "../identity/password-routes.js";
import { mountOauthRoutes } from "../identity/oauth-routes.js";
import { mountByokRoutes } from "../byok/oauth-routes.js";
import { requireAuthenticatedOwner, getCampaignRole, requireCampaignMembership, requireRole, isValidCampaignId } from "../identity/membership.js";
import type { MagicLinkMailer } from "../identity/mailer.js";
import { BillingLedger } from "../billing/ledger.js";
import type { ObjectStore } from "../storage/object-store.js";
import { DiskObjectStore } from "../storage/disk-object-store.js";
import { resolveAccountId } from "../identity/identity.js";
import { rateLimiter, byIp, byAccount } from "./rate-limit.js";
import { spendGuard } from "../costs/spend-guard.js";
import { config } from "../config.js";
import type { RecapStore } from "../recap/recap-store.js";
import { mountPublicPricingRoutes, mountSelfHostPricingRoutes } from "../billing/pricing-routes.js";
import { PlatformBillingSettings } from "../billing/platform-billing-settings.js";
import { attachImpersonation } from "../identity/impersonation.js";
import { mountAdminRoutes } from "./admin-routes.js";
import { createSettingsRouter } from "./routes/settings.routes.js";
import { createBillingRouter, createAdminPromoRouter } from "./routes/billing.routes.js";
import { createGraphRouter } from "./routes/graph.routes.js";
import { createCardRouter } from "./routes/card.routes.js";
import { createKnowledgeRouter } from "./routes/knowledge.routes.js";
import type { EmbeddingProvider } from "../knowledge/embeddings.js";
import { createRecapRouter } from "./routes/recap.routes.js";
import { createRollcallRouter } from "./routes/rollcall.routes.js";
import { createSessionRouter } from "./routes/session.routes.js";
import { createChunkRouter } from "./routes/chunk.routes.js";
import { createCampaignCollectionRouter, createCampaignDetailRouter } from "./routes/campaign.routes.js";
import { createAccountRouter } from "./routes/account.routes.js";
import { createPagesRouter } from "./routes/page.routes.js";
import { createRealtimeRouter } from "./routes/realtime.routes.js";
import type { RollcallManager } from "../rollcall/rollcall-manager.js";
import type { TranscriptionProvider } from "../transcription/provider.js";
import type { SpendGate } from "../identity/edition.js";
import type { LLMProvider } from "../llm/provider.js";

// Service root (contains openapi.json + swagger-ui/) — this file lives at
// src/server/server.ts (or dist/server/server.js after a build), so the
// root is two directories up in both cases.
const serviceRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

export interface ServerDeps {
  /** Registry of per-campaign SessionManager instances — see SessionRegistry's doc comment for why one process-wide instance broke concurrent campaigns. */
  sessions: SessionRegistry;
  campaign: CampaignManager;
  /** Backs listCampaigns() — campaign metadata now lives in Postgres (src/campaign/campaign-manager.ts), not on disk. */
  pool: pg.Pool;
  billing?: BillingLedger;
  campaignsDir: string;
  /** ADR 0001 card 6: /media is served straight from disk when this is a DiskObjectStore (or unset — legacy back-compat), else it 302s to a presigned URL per request so hosted/S3 deployments never need campaignsDir mounted on the web pod. */
  objectStore?: ObjectStore;
  publicDir: string;
  identity?: IdentityProvider;
  /** Present only in hosted mode — mounts /api/auth/* (magic-link login/logout/me). Self-host has none of these routes at all. */
  auth?: { pool: pg.Pool; mailer: MagicLinkMailer; platformAdminEmails?: string[] };
  /** Present only when at least one OAuth provider is configured (hosted mode) — see src/identity/oauth-routes.ts. */
  oauth?: { pool: pg.Pool; google?: { clientId: string; clientSecret: string }; github?: { clientId: string; clientSecret: string }; publicBaseUrl: string; platformAdminEmails?: string[] };
  startSession: (campaignId: string, opts: { name?: string; initialDescription?: string; carryoverContext?: string; stylePresetId?: string; styleCustomText?: string }) => Promise<void>;
  continueSession: (campaignId: string, sessionId: string) => Promise<void>;
  deleteSession: (campaignId: string, sessionId: string, deletedBy: string) => Promise<void>;
  restoreSession: (campaignId: string, sessionId: string) => Promise<void>;
  purgeSessionNow: (campaignId: string, sessionId: string) => Promise<void>;
  previewSessionRemoval: (campaignId: string, sessionId: string) => Promise<{ nodesRemoved: number; edgesRemoved: number; nodesRetained: number }>;
  graph: CampaignGraphManager;
  stopSession: (campaignId: string) => Promise<void>;
  /** Browser announcing that its MediaRecorder is actually capturing for this exact session. */
  beginRecording: (campaignId: string, sessionId: string) => Promise<void>;
  /** Freezes capture without emitting a chunk (see RecordingController.pauseRecording()). */
  pauseRecording: (campaignId: string) => Promise<void>;
  /** Resumes the same chunk segment paused above. */
  resumeRecording: (campaignId: string) => Promise<void>;
  /** Browser keepalive while recording; a no-op if nothing is currently recording. */
  recordingHeartbeat: (campaignId: string) => Promise<void>;
  /** Moves an uploaded chunk blob into the pipeline (transcribe/analyze/image), same as the old ffmpeg segmenter's onChunk. `localId`, if supplied, dedups a browser retry of an already-received chunk. `sessionId` is only set (and differs from the request's `:id`) when the chunk landed in a late/superseded session — see index.ts's uploadChunk. */
  uploadChunk: (campaignId: string, sessionId: string, buffer: Buffer, contentType?: string, localId?: string) => Promise<{ chunkId: string; sessionId?: string }>;
  retryChunk: (campaignId: string, chunkId: string) => Promise<{ queued: boolean }>;
  updateSessionMeta: (campaignId: string, sessionId: string, patch: { name?: string; initialDescription?: string; stylePresetId?: string | null; styleCustomText?: string | null }) => Promise<void>;
  selectCampaign: (campaignId: string, accountId?: number) => Promise<void>;
  getSettings: () => GlobalSettings;
  updateSettings: (patch: Partial<GlobalSettings>) => Promise<GlobalSettings>;
  uploadCampaignPhoto: (campaignId: string, buffer: Buffer, contentType?: string) => Promise<unknown>;
  clearCampaignPhoto: (campaignId: string) => Promise<unknown>;
  /** Vision-LLM proposal of a visual card per roster character (nothing is persisted). */
  generateVisualCards?: (campaignId: string) => Promise<unknown>;
  retryVisualGeneration?: (campaignId: string) => Promise<void>;
  /** Starts an idempotent background regeneration after a visual-affecting save. */
  queueVisualGeneration?: (campaignId: string) => void;
  /** Reads the persisted campaign fact graph (nodes+edges) — see src/facts/graph-manager.ts. */
  getCampaignGraph: (campaignId: string) => Promise<unknown>;
  /** Deterministic stop/leg route (src/journey/journey.ts) — read-only, computed on demand, no separate persistence. */
  getCampaignJourney: (campaignId: string) => Promise<Journey>;
  /** Whole-graph-context Q&A over the campaign fact graph (see RFC section 4). costUsd surfaces the call's actual generation_costs spend to the UI. */
  askCampaignGraph: (campaignId: string, question: string) => Promise<{ answer: string; costUsd: number | null }>;
  /** Human graph-edit API — see src/facts/graph-manager.ts createNode/updateNode/deleteNode/createEdge/updateEdge/deleteEdge. */
  createGraphNode: (campaignId: string, input: { name: string; type: string; description: string }) => Promise<unknown>;
  updateGraphNode: (campaignId: string, nodeId: string, patch: { name?: string; description?: string; type?: string }, expectedVersion?: number) => Promise<unknown>;
  deleteGraphNode: (campaignId: string, nodeId: string, cascade: boolean) => Promise<void>;
  createGraphEdge: (campaignId: string, input: { fromId: string; toId: string; type: string; description: string }) => Promise<unknown>;
  updateGraphEdge: (campaignId: string, edgeId: string, patch: { type?: string; description?: string }, expectedVersion?: number) => Promise<unknown>;
  deleteGraphEdge: (campaignId: string, edgeId: string) => Promise<void>;
  /** Entity-cards pipeline — a second, independent read of session data from the fact graph; see src/cards/card-manager.ts. */
  getCampaignCards: (campaignId: string) => Promise<unknown>;
  reviewCard: (campaignId: string, cardId: string, decision: "confirmed" | "rejected") => Promise<void>;
  createCard: (campaignId: string, input: { name: string; type: string; description?: string }) => Promise<unknown>;
  updateCard: (campaignId: string, cardId: string, patch: { name?: string; description?: string; type?: string }) => Promise<unknown>;
  deleteCard: (campaignId: string, cardId: string) => Promise<void>;
  /** Absent when RECAP_ENABLED=false — the routes below are simply not mounted in that case. */
  recap?: RecapStore;
  recapThresholds?: { minImages: number; captionCoverageMin: number };
  /** Paid "character sheet" reference generation (research note point 3) — POST .../reference/generate. Absent only in tests that don't wire an image provider. */
  generateCharacterSheet?: (campaignId: string, characterId: string, usePhoto: boolean, ownerId?: string) => Promise<unknown>;
  /** "Who's talking" rollcall storage (ADR 0002) — absent means the rollcall routes below 404 and speaker-attribution always uses llm-context, same as chunk-processor's own opt-in. */
  rollcall?: RollcallManager;
  /** Transcription provider used for post-rollcall STT verification (card §5a). */
  transcription?: TranscriptionProvider;
  /** Spend gate for provider call reservations. */
  spendGate?: SpendGate;
  /** Knowledge v2 Layer 3 Q&A (ADR 0003, K4). */
  askKnowledge?: (campaignId: string, question: string, sessionId?: string | number) => Promise<unknown>;
  llm?: LLMProvider;
  embedder?: EmbeddingProvider;
  /** ADR 0001 card 8: stamped on /health and every response (X-Pod-Id) so a multipod chaos test can tell which pod actually served a request — same id NOTIFY already uses for dedup. Unset outside index.ts's own boot (e.g. most unit tests) is fine; the header/field are simply omitted. */
  podId?: string;
}

/** ROLE=worker (ADR §6): a minimal app exposing only /health — the worker process runs no other HTTP surface. */
export function createHealthOnlyApp(podId?: string): Express {
  const app = express();
  app.get("/health", (_req: Request, res: Response) => {
    res.json({ status: "ok", ...(podId ? { podId } : {}) });
  });
  return app;
}

export function createServer(deps: ServerDeps): Express {
  const app = express();
  app.set("trust proxy", config.trustProxy);
  // ADR 0001 card 8: every response carries the serving pod's id (unset in
  // most unit tests, which pass no podId) — the multipod chaos e2e reads
  // this header to confirm requests actually land on different web pods
  // behind the load balancer, not just that the LB responds.
  if (deps.podId) app.use((_req: Request, res: Response, next: NextFunction) => { res.set("X-Pod-Id", deps.podId!); next(); });
  // Character saves include portraits encoded as base64 data URLs.
  app.use(express.json({ limit: "15mb" }));
  // Tests build a partial ServerDeps without an identity provider; default
  // to the self-host seam so req.owner is always populated.
  const identity = deps.identity ?? new SelfHostIdentityProvider();
  app.use(attachOwner(identity));
  app.use(attachImpersonation(deps.pool));
  if (config.adminToolsEnabled) mountAdminRoutes(app, { pool: deps.pool, billing: deps.billing, campaign: deps.campaign, platformBillingSettings: new PlatformBillingSettings(deps.pool) });
  // Impersonation is read-only by design (card item 5): an admin looking
  // through a user's eyes must never be able to act as them. Mounted after
  // admin routes so /api/admin/impersonate/end (a POST, the one action an
  // impersonating admin must be able to take) still works; every other
  // mutating request while impersonating is rejected here, before it
  // reaches any handler.
  app.use((req: Request, res: Response, next) => {
    if (req.impersonation && req.method !== "GET" && req.method !== "HEAD" && req.method !== "OPTIONS") {
      res.status(403).json({ ok: false, error: "Impersonation is read-only; this action must be performed as the real user or via the admin console's own tools" });
      return;
    }
    next();
  });
  // Security headers on every response (audit 2/3 findings #1/#2: neither
  // nosniff nor a CSP existed anywhere in this app).
  app.use((_req: Request, res: Response, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    // PostHog EU domains are only added to the CSP when analytics is actually
    // configured (hosted + POSTHOG_KEY set) — a self-host instance or a
    // hosted one without a key gets the exact pre-existing policy, so
    // nothing changes for the common case.
    const posthogSrc = config.isHosted() && config.posthogKey ? " https://*.posthog.com https://*.i.posthog.com" : "";
    res.setHeader(
      "Content-Security-Policy",
      `default-src 'self'; script-src 'self'${posthogSrc}; style-src 'self' 'unsafe-inline'; img-src 'self' data:${posthogSrc}; media-src 'self'; connect-src 'self'${posthogSrc}; object-src 'none'; base-uri 'self'; frame-ancestors 'none'`,
    );
    next();
  });

  // Floor rate limit, every request, by IP — applies before any route-
  // specific limit below. Open registration means an unauthenticated
  // endpoint (magic-link request, once hosted identity lands) is as much a
  // target as a paid one: this alone stops basic scripted hammering.
  app.use(rateLimiter(deps.pool, { windowMs: config.rateLimitWindowMs, max: config.rateLimitPerIp, keyFn: byIp, label: "global-ip", backend: config.rateLimitBackend }));

  if (deps.auth) mountAuthRoutes(app, deps.auth.pool, deps.auth.mailer, deps.auth.platformAdminEmails);
  if (deps.auth) mountPasswordRoutes(app, deps.auth.pool, deps.auth.mailer, deps.auth.platformAdminEmails);
  if (deps.auth) mountByokRoutes(app, deps.auth.pool);
  if (deps.oauth) mountOauthRoutes(app, deps.oauth.pool, deps.oauth);
  mountSwagger(app, serviceRoot);

  // Spend-triggering routes get a tighter limit, by account AND by IP (IP
  // matters even with accounts, since a fresh/unauthenticated request still
  // resolves to *an* owner today — see rate-limit.ts's keyFn doc). Mounted
  // once here and reused by path below rather than repeated per route.
  const spendRateLimit = [
    rateLimiter(deps.pool, { windowMs: config.rateLimitWindowMs, max: config.rateLimitSpendPerAccount, keyFn: byAccount, label: "spend-account", backend: config.rateLimitBackend }),
    rateLimiter(deps.pool, { windowMs: config.rateLimitWindowMs, max: config.rateLimitSpendPerIp, keyFn: byIp, label: "spend-ip", backend: config.rateLimitBackend }),
  ];
  const spendGuardMiddleware = spendGuard(deps.pool, resolveAccountId);
  const spendCap: RequestHandler = (req, res, next) => { void spendGuardMiddleware(req, res, next); };
  Object.defineProperty(spendCap, "name", { value: "spendGuard" });

  // Active-session-count cap (item 5 of the card): counts campaigns this
  // account owns that currently have a live (started, not yet stopped)
  // session across the whole app, not just this campaign — a session holds
  // a real transcription/LLM/image pipeline for its lifetime. Same
  // self-host exemption as maxCampaignsPerAccount (one permanent account).
  async function checkActiveSessionLimit(ownerId: string): Promise<{ ok: false; error: string } | undefined> {
    if (config.deploymentMode === "self-host") return undefined;
    const owned = new Set((await listCampaigns(deps.pool, resolveAccountId(ownerId))).filter((c) => c.ownerId === ownerId).map((c) => c.id));
    const activeCount = deps.sessions.activeCampaignIds().filter((id) => owned.has(id)).length;
    if (activeCount >= config.maxActiveSessionsPerAccount) {
      return { ok: false, error: `Active session limit reached (${config.maxActiveSessionsPerAccount} per account). Stop an existing session before starting another.` };
    }
    return undefined;
  }

  app.get("/health", (_req: Request, res: Response) => {
    res.json({ status: "ok", ...(deps.podId ? { podId: deps.podId } : {}) });
  });

  // Media files are DM-uploaded/model-generated content (portraits, scene
  // images, recap audio) served back from the same origin — audit 2/3
  // finding #1: express.static alone lets a file whose extension resolves
  // to text/html execute as a page on this origin. Force every response to
  // a known-safe Content-Type, and anything outside that whitelist to
  // download instead of render inline.
  const MEDIA_MIME_WHITELIST: Record<string, string> = {
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    webp: "image/webp",
    gif: "image/gif",
    webm: "audio/webm",
    ogg: "audio/ogg",
    mp3: "audio/mpeg",
    wav: "audio/wav",
    txt: "text/plain; charset=utf-8",
    json: "application/json; charset=utf-8",
  };
  // A soft-deleted session's files stay on disk/object-store for the 30-day
  // trash window (restoreSession() needs them byte-for-byte), but its media
  // must stop resolving the instant DELETE succeeds — same "session state
  // says gone" contract the API delete gives immediately, before the
  // retention sweep ever removes the underlying object.
  app.use("/media", async (req: Request, res: Response, next: NextFunction) => {
    const parts = req.path.split("/").filter(Boolean);
    const campaignId = parts[0];
    if (!campaignId || !isValidCampaignId(campaignId) || !req.owner) {
      res.status(404).end();
      return;
    }
    try {
      if (!await getCampaignRole(deps.pool, campaignId, req.owner.ownerId)) {
        res.status(404).end();
        return;
      }
      if (parts[1] === "sessions" && parts.length > 2) {
        const deleted = await deps.pool.query(
          "SELECT 1 FROM game_sessions WHERE campaign_id = $1 AND slug = $2 AND deleted_at IS NOT NULL",
          [campaignId, parts[2]],
        );
        if (deleted.rowCount) { res.status(404).end(); return; }
      }
      next();
    } catch (error) { next(error); }
  });
  app.use(
    "/media",
    !deps.objectStore || deps.objectStore instanceof DiskObjectStore
      ? express.static(deps.campaignsDir, {
          setHeaders: (res, filePath) => {
            const ext = path.extname(filePath).slice(1).toLowerCase();
            const mimeType = MEDIA_MIME_WHITELIST[ext];
            if (mimeType) {
              res.setHeader("Content-Type", mimeType);
            } else {
              res.setHeader("Content-Type", "application/octet-stream");
              res.setHeader("Content-Disposition", "attachment");
            }
          },
        })
      // ADR 0001 card 6: STORAGE_DRIVER=s3 has no local file to serve on
      // this pod — the key IS the request path, so redirect to a freshly
      // signed GET rather than ever persisting (or serving from) a URL.
      : (req: Request, res: Response, _next: NextFunction) => {
          const key = req.path.replace(/^\/+/, "");
          deps.objectStore!.getObjectUrl(key)
            .then((url) => res.redirect(302, url))
            .catch(() => res.status(404).end());
        },
  );

  // The Vite SPA handles unknown /app routes by rendering its normal fallback.
  app.use("/app", express.static(path.join(deps.publicDir, "app")));
  // SPA fallback: any /app/* path that isn't a real built asset gets
  app.get("/app/*", (_req: Request, res: Response) => {
    res.sendFile(path.join(deps.publicDir, "app", "index.html"));
  });

  app.get("/atmosphere", (_req: Request, res: Response) => res.redirect(302, "/app/session"));
  app.get("/graph", (_req: Request, res: Response) => res.redirect(302, "/app/facts"));
  app.use("/atmosphere", express.static(path.join(deps.publicDir, "control")));
  // Legacy unscoped /tv: redirect to the active session's scoped URL when one
  // exists (so an old bookmark keeps working), otherwise show a clear
  // "no active session" state instead of silently polling IDs parsed out of
  // a URL that never had them and eventually claiming the session is gone.
  app.get(["/tv", "/tv/"], async (req: Request, res: Response, next: NextFunction) => {
    try {
      const active = deps.sessions.findActive();
      if (config.deploymentMode === "hosted" && (!req.owner || !active || !await getCampaignRole(deps.pool, active.campaignId, req.owner.ownerId))) {
        res.status(404).end();
        return;
      }
      if (active) {
        res.redirect(302, `/campaign/${encodeURIComponent(active.campaignId)}/session/${encodeURIComponent(active.sessionId)}/tv`);
        return;
      }
      res.type("html").send(`<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /><title>D&amp;D Helper — TV</title>
<style>
  html,body { margin:0; height:100%; background:#000; color:#999; font-family:-apple-system,sans-serif; display:flex; align-items:center; justify-content:center; text-align:center; }
  .msg { font-size:18px; letter-spacing:0.05em; }
  .msg a { color:#e6e3f0; }
</style>
</head>
<body>
  <div class="msg">No session is currently active.<br>Start or continue a session in <a href="/atmosphere">Atmosphere</a>, then open its display link.</div>
</body>
</html>`);
    } catch (error) { next(error); }
  });
  // Static assets (image, favicon, etc — the scoped route below always serves the same index.html directly).
  app.use("/tv", express.static(path.join(deps.publicDir, "tv")));

  // --- landing page ------------------------------------------------------
  // Serve site-wide favicon files at the root (shared across landing, app,
  // characters, tv). Explicit files only — no blanket static mount at "/",
  // that would also expose every subdir's contents at bare root paths.
  for (const file of ["favicon.svg", "favicon.ico", "apple-touch-icon.png", "icon-192.png", "icon-512.png"]) {
    app.get(`/${file}`, (_req: Request, res: Response) => res.sendFile(path.join(deps.publicDir, file)));
  }

  // Public marketing page for a logged-out visitor arriving via a shared
  // link — a stranger who has never seen this app before. Everything it
  // claims must exist today: no roadmap items presented as shipped, no
  // hosted-mode signup (that flow isn't built — see docs/architecture.md
  // #deployment-modes). Screenshots/images referenced below are real
  // pipeline output copied into public/landing/, not generated for this page.
  app.use("/landing", express.static(path.join(deps.publicDir, "landing")));

  app.use("/", createPagesRouter({ getIsHosted: () => config.isHosted() }));



  // --- pricing page + public pricing API (hosted only) --------------------
  // mountPublicPricingRoutes/mountSelfHostPricingRoutes each no-op unless
  // their own mode matches — see those functions' doc comments for why
  // "not registered at all" beats a 404'd-but-present route.
  mountPublicPricingRoutes(app, { pool: deps.pool });
  mountSelfHostPricingRoutes(app);



  app.use(
    createRealtimeRouter({
      pool: deps.pool,
      sessions: deps.sessions,
      campaign: deps.campaign,
    }),
  );


  // --- account (privacy/GDPR: export + deletion) ---------------------------
  // Self-host has no login, so there is nothing to export/delete beyond the
  // reserved id-1 row that IS the whole installation — these routes require
  // an authenticated owner and reject the self-host constant explicitly
  // (see SelfHostAccountDeletionError) rather than silently no-op.

  app.use(
    "/api/account",
    createAccountRouter({
      pool: deps.pool,
      billing: deps.billing,
      campaign: deps.campaign,
    }),
  );


  // --- campaigns -----------------------------------------------------------

  app.get("/api/style-presets", (_req: Request, res: Response) => {
    res.json(listStylePresets());
  });

  // Edition/analytics flags the client needs before it can know whether to
  // call /api/settings at all (that route is operator-only and 403s for a
  // hosted account — see security-route-registry.ts's note on
  // "unavailable until settings are partitioned"). Every field here is
  // non-sensitive by design: deploymentMode is already visible from which
  // pages render, and posthogKey is a public client-side key (see
  // docs/analytics.md), never a secret. No auth required, same posture as
  // /api/style-presets above.
  app.get("/api/edition", (_req: Request, res: Response) => {
    res.json({
      deploymentMode: config.deploymentMode,
      analyticsAvailable: config.isHosted() && !!config.posthogKey,
      posthogKey: config.isHosted() ? config.posthogKey : "",
      posthogHost: config.posthogHost,
    });
  });

  app.use(
    "/api/campaigns",
    createCampaignCollectionRouter({
      pool: deps.pool,
      campaign: deps.campaign,
      campaignsDir: deps.campaignsDir,
      objectStore: deps.objectStore,
      config,
      requireAuthenticatedOwner,
    }),
  );

  // Single gate for every /api/campaigns/:campaignId* route below (audit
  // 3/3 §2.2, finding #1): resolves the caller's membership row once,
  // 404s an unknown/foreign campaign (never 403 — that would confirm the id
  // exists to someone with no business knowing), and stamps req.campaignRole
  // for the per-route requireRole() escalations below. Registered after
  // /api/campaigns/current and the two campaign-less routes above so those
  // keep working with no membership check (there is no campaignId to check).
  app.use("/api/campaigns/:campaignId", requireCampaignMembership(deps.pool));

  app.use(
    "/api/campaigns/:campaignId",
    createCampaignDetailRouter({
      pool: deps.pool,
      campaign: deps.campaign,
      sessions: deps.sessions,
      graph: deps.graph,
      objectStore: deps.objectStore,
      campaignsDir: deps.campaignsDir,
      getSettings: deps.getSettings,
      generateCharacterSheet: deps.generateCharacterSheet,
      spendGate: deps.spendGate,
      uploadCampaignPhoto: deps.uploadCampaignPhoto,
      clearCampaignPhoto: deps.clearCampaignPhoto,
      queueVisualGeneration: deps.queueVisualGeneration,
      retryVisualGeneration: deps.retryVisualGeneration,
      selectCampaign: deps.selectCampaign,
      requireRole,
      spendRateLimit,
      spendCap,
      config,
    }),
  );


  // --- fact graph + Q&A -------------------------------------------------------

  app.use("/api/campaigns/:campaignId", createGraphRouter({
    getCampaignGraph: deps.getCampaignGraph,
    getCampaignJourney: deps.getCampaignJourney,
    askCampaignGraph: deps.askCampaignGraph,
    graph: deps.graph,
    createGraphNode: deps.createGraphNode,
    updateGraphNode: deps.updateGraphNode,
    deleteGraphNode: deps.deleteGraphNode,
    createGraphEdge: deps.createGraphEdge,
    updateGraphEdge: deps.updateGraphEdge,
    deleteGraphEdge: deps.deleteGraphEdge,
    spendGate: deps.spendGate,
    pool: deps.pool,
    generationReserveUsd: config.generationReserveUsd,
    spendRateLimit,
    spendCap,
    getSettings: deps.getSettings,
  }));

  // --- entity cards -------------------------------------------------------

  app.use("/api/campaigns/:campaignId/cards", createCardRouter({
    getCampaignCards: deps.getCampaignCards,
    reviewCard: deps.reviewCard,
    createCard: deps.createCard,
    updateCard: deps.updateCard,
    deleteCard: deps.deleteCard,
  }));

  // --- campaign core (ADR 0003, K3) ------------------------------------------

  app.use("/api/campaigns/:campaignId/knowledge", createKnowledgeRouter({
    pool: deps.pool,
    campaignsDir: config.campaignsDir,
    llm: deps.llm,
    embedder: deps.embedder,
    askKnowledge: deps.askKnowledge,
    spendGate: deps.spendGate,
    spendRateLimit,
    spendCap,
    getSettings: deps.getSettings,
  }));


  // --- billing ---------------------------------------------------------------

  app.use("/api/billing", createBillingRouter({ billing: deps.billing }));
  app.use("/api/admin/accounts", createAdminPromoRouter({ billing: deps.billing }));

  // --- global settings -------------------------------------------------------

  app.use("/api/settings", createSettingsRouter({
    getDeploymentMode: () => config.deploymentMode,
    getSettings: deps.getSettings,
    updateSettings: deps.updateSettings,
  }));

  // Hold the mutation queue until the handler settles, even if the client disconnects.
  let mutationTail: Promise<unknown> = Promise.resolve();
  function mutation(handler: (req: Request, res: Response) => Promise<unknown>) {
    return (req: Request, res: Response) => {
      const operation = mutationTail.then(() => handler(req, res));
      mutationTail = operation.catch(() => undefined);
      void operation.catch(err => {
        console.error("Session operation failed:", err);
        if (!res.headersSent) res.status(500).json({ ok: false, error: "Session operation failed" });
      });
    };
  }

  app.use(
    "/api/campaigns/:campaignId",
    createSessionRouter({
      deleteSession: deps.deleteSession,
      previewSessionRemoval: deps.previewSessionRemoval,
      pool: deps.pool,
      restoreSession: deps.restoreSession,
      purgeSessionNow: deps.purgeSessionNow,
      startSession: deps.startSession,
      continueSession: deps.continueSession,
      updateSessionMeta: deps.updateSessionMeta,
      campaign: deps.campaign,
      campaignsDir: deps.campaignsDir,
      sessions: deps.sessions,
      uploadChunk: deps.uploadChunk,
      beginRecording: deps.beginRecording,
      stopSession: deps.stopSession,
      pauseRecording: deps.pauseRecording,
      resumeRecording: deps.resumeRecording,
      recordingHeartbeat: deps.recordingHeartbeat,
      recapThresholds: deps.recapThresholds,
      config,
      checkActiveSessionLimit,
      requireRole,
      spendRateLimit,
      spendCap,
      mutation,
      validateSessionIds,
    }),
  );

  app.use("/api/campaigns/:campaignId/sessions/:id", createRecapRouter({
    recap: deps.recap,
    spendRateLimit,
    spendCap,
  }));

  app.use(
    "/api/campaigns/:campaignId/sessions/:id/rollcall",
    createRollcallRouter({
      rollcall: deps.rollcall,
      pool: deps.pool,
      campaign: deps.campaign,
      objectStore: deps.objectStore,
      transcription: deps.transcription,
      spendGate: deps.spendGate,
      config,
      requireRole,
      spendRateLimit,
      spendCap,
      mutation,
      validateSessionIds,
    }),
  );

  app.use(
    "/api/campaigns/:campaignId/chunks",
    createChunkRouter({
      retryChunk: deps.retryChunk,
      sessions: deps.sessions,
      requireRole,
      spendRateLimit,
      spendCap,
      mutation,
      config,
    }),
  );

  // --- session-scoped TV page (RESTful, replaces the old flat /tv) ---------

  app.get("/campaign/:campaignId/session/:sessionId/tv", (_req: Request, res: Response) => {
    res.sendFile(path.join(deps.publicDir, "tv", "index.html"));
  });

  // F9: express.raw()/express.json() reject an oversized/malformed body by
  // calling next(err) *before* any route handler runs, which otherwise falls
  // through to Express's default HTML error page — the browser's `r.json()`
  // then throws its own unrelated "Unexpected token" parse error, hiding the
  // real 5 MB-limit/oversized-upload cause from the DM entirely. Catch body
  // parser errors here and always respond with the same JSON shape routes use.
  app.use((err: unknown, _req: Request, res: Response, _next: (err?: unknown) => void) => {
    const status = (err as { status?: number; statusCode?: number } | undefined)?.status
      ?? (err as { status?: number; statusCode?: number } | undefined)?.statusCode
      ?? 400;
    const isPayloadTooLarge = (err as { type?: string } | undefined)?.type === "entity.too.large" || status === 413;
    const archiveLimitMb = Math.round(config.maxCampaignArchiveBytes / (1024 * 1024));
    const message = isPayloadTooLarge
      ? (_req.path === "/api/campaigns/import" || _req.path === "/api/campaigns/import/")
        ? `File is too large (limit ${archiveLimitMb} MB for campaign archives).`
        : `File is too large (limit ${Math.round(config.maxChunkUploadBytes / (1024 * 1024))} MB for audio chunks, 5 MB for images).`
      : (err as Error)?.message || "Invalid request body";
    res.status(status).json({ ok: false, error: message });
  });

  return app;
}
