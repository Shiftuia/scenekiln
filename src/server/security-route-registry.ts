import type { Express } from "express";

/**
 * One entry per route the real Express app registers. This is the "does
 * every route have an intentional security answer" ledger the three
 * 2026-09-22 security audits (see the 2026-09-22 security audits (not in this repository)) asked
 * for — see security-route-registry.test.ts, which fails the build the
 * moment a route exists in the app but not here (or vice versa), so this
 * can never silently drift the way a hand-maintained doc would.
 *
 * `ownership` reflects what's actually enforced, not an aspiration:
 *  - "none": no user data reachable (static asset/health/redirect) — safe by construction.
 *  - "self-scoped": correctly filtered to req.owner today (billing/admin routes,
 *    campaign creation).
 *  - "campaign-scoped": gated by requireCampaignMembership (src/identity/membership.ts)
 *    — 404s a campaign the caller has no `memberships` row on, then optionally
 *    requireRole(minRole) escalates for write/GM-only actions. See `minRole`.
 */
export type OwnershipClass = "none" | "self-scoped" | "campaign-scoped";
export type BodyValidation = "zod" | "manual" | "n/a";
export type CampaignMinRole = "owner" | "player" | "viewer";

export interface RouteSecurityEntry {
  method: string;
  path: string;
  ownership: OwnershipClass;
  /** Set only when ownership === "campaign-scoped": the minimum campaign role requireRole() enforces past the base membership gate. "viewer" means membership alone (no requireRole call — every member, including viewers, can do this). */
  minRole?: CampaignMinRole;
  bodyValidation: BodyValidation;
  /** Why this route's ownership/validation posture is what it is — required for every entry, mandatory reading for "none"/"legacy-unscoped" per the card ("no silent exception"). */
  reason: string;
}

export const ROUTE_SECURITY_REGISTRY: RouteSecurityEntry[] = [
  { method: "GET", path: "/health", ownership: "none", bodyValidation: "n/a", reason: "no user data, liveness probe only" },
  { method: "GET", path: "/", ownership: "none", bodyValidation: "n/a", reason: "static landing page" },
  { method: "GET", path: "/privacy", ownership: "none", bodyValidation: "n/a", reason: "static privacy policy draft, no user data" },
  { method: "GET", path: "/terms", ownership: "none", bodyValidation: "n/a", reason: "static terms of service draft, no user data" },
  { method: "GET", path: "/features", ownership: "none", bodyValidation: "n/a", reason: "static features overview page, no user data" },
  { method: "GET", path: "/how-to-start", ownership: "none", bodyValidation: "n/a", reason: "static tutorial scaffold page, no user data" },
  { method: "GET", path: "/pricing", ownership: "none", bodyValidation: "n/a", reason: "hosted-only public pricing page (mountPublicPricingRoutes no-ops in self-host, so this route only exists when deploymentMode=hosted); shows only aggregate price-list/markup/typical-game figures, no account data" },
  { method: "GET", path: "/api/public/pricing", ownership: "none", bodyValidation: "n/a", reason: "hosted-only; same aggregate-only data as /pricing, cached via PlatformBillingSettings' 60s TTL" },
  { method: "GET", path: "/api/public/pricing/estimate", ownership: "none", bodyValidation: "zod", reason: "hosted-only; pure calculator over caller-supplied game-shape numbers, no account/session data read or returned" },
  { method: "GET", path: "/api/pricing/estimate", ownership: "none", bodyValidation: "zod", reason: "self-host-only (mountSelfHostPricingRoutes no-ops in hosted mode); authenticated-app-local calculator always run at 0% platform fee, no account data" },
  { method: "GET", path: "/app/*", ownership: "none", bodyValidation: "n/a", reason: "static SPA asset / index.html fallback" },
  { method: "GET", path: "/atmosphere", ownership: "none", bodyValidation: "n/a", reason: "redirect to /app/session" },
  { method: "GET", path: "/graph", ownership: "none", bodyValidation: "n/a", reason: "redirect to /app/facts" },
  { method: "GET", path: "/tv", ownership: "self-scoped", bodyValidation: "n/a", reason: "hosted redirects only campaign members to the active TV session; self-host serves the no-session page" },
  { method: "GET", path: "/tv/", ownership: "self-scoped", bodyValidation: "n/a", reason: "same membership-checked redirect as /tv (trailing-slash variant)" },
  { method: "GET", path: "/campaign/:campaignId/session/:sessionId/tv", ownership: "none", bodyValidation: "n/a", reason: "serves the static tv/index.html shell only (no data in the response itself); the data it then polls comes from /api/campaigns/:campaignId/sessions/:id and /events, both membership-gated below" },
  { method: "GET", path: "/media", ownership: "campaign-scoped", minRole: "viewer", bodyValidation: "n/a", reason: "serves session media files from disk/S3; gated by inline campaign membership check (req.owner and getCampaignRole in server.ts:308-329) and checks soft-deleted session status" },
  { method: "GET", path: "/docs", ownership: "none", bodyValidation: "n/a", reason: "static Swagger UI shell" },
  { method: "GET", path: "/openapi.json", ownership: "none", bodyValidation: "n/a", reason: "static API spec file, no runtime data" },
  { method: "GET", path: "/api/style-presets", ownership: "none", bodyValidation: "n/a", reason: "static reference list, not campaign data" },
  { method: "GET", path: "/api/edition", ownership: "none", bodyValidation: "n/a", reason: "deployment-mode + PostHog client key only; posthogKey is a public client-side key by design (docs/analytics.md), never a secret — lets the client gate the analytics consent dialog before /api/settings (operator-only, 403s for a hosted account) is reachable" },
  { method: "GET", path: "/api/settings", ownership: "self-scoped", bodyValidation: "n/a", reason: "authenticated self-host operator only; hosted global configuration is unavailable until settings are partitioned" },
  { method: "PATCH", path: "/api/settings", ownership: "self-scoped", bodyValidation: "zod", reason: "authenticated self-host operator only; hosted global configuration cannot be mutated by tenants" },
  { method: "GET", path: "/api/state", ownership: "campaign-scoped", minRole: "viewer", bodyValidation: "n/a", reason: "requireCampaignMembershipFromQuery reads campaignId off the query string (same gate as the path-param routes) before returning the live session snapshot" },
  { method: "GET", path: "/events", ownership: "campaign-scoped", minRole: "viewer", bodyValidation: "n/a", reason: "SSE variant of /api/state — same requireCampaignMembershipFromQuery gate before the stream opens" },
  { method: "GET", path: "/api/campaigns", ownership: "self-scoped", bodyValidation: "n/a", reason: "requires an authenticated owner; listCampaigns(pool, accountId) always filters by membership" },
  { method: "GET", path: "/api/campaigns/current", ownership: "self-scoped", bodyValidation: "n/a", reason: "requires an owner and only reveals the self-host pointer to its campaign members" },
  { method: "POST", path: "/api/campaigns", ownership: "self-scoped", bodyValidation: "manual", reason: "stamps ownerId = req.owner.ownerId on creation and inserts the creator's own 'owner' membership row; name/gameMasterName validated manually via String()/zod .optional(), not a single schema" },
  { method: "POST", path: "/api/campaigns/import", ownership: "self-scoped", bodyValidation: "zod", reason: "gzip archive is schema-validated before a transaction; imported campaign is assigned to the requesting account and never imports accounts, memberships, billing, or keys" },
  { method: "GET", path: "/api/campaigns/:campaignId/export", ownership: "campaign-scoped", minRole: "owner", bodyValidation: "n/a", reason: "owner-only complete campaign export" },
  { method: "GET", path: "/api/campaigns/:campaignId", ownership: "campaign-scoped", minRole: "viewer", bodyValidation: "n/a", reason: "app.use(\"/api/campaigns/:campaignId\", requireCampaignMembership(pool)) gates every route below this one; viewer role suffices for a read" },
  { method: "GET", path: "/api/campaigns/:campaignId/style-preview", ownership: "campaign-scoped", minRole: "viewer", bodyValidation: "zod", reason: "read-only dry-run of a pending style change's reference impact, no state change — same viewer floor as the campaign read above" },
  { method: "PUT", path: "/api/campaigns/:campaignId", ownership: "campaign-scoped", minRole: "owner", bodyValidation: "zod", reason: "campaign settings edit — GM/owner only" },
  { method: "POST", path: "/api/campaigns/:campaignId/select", ownership: "campaign-scoped", minRole: "owner", bodyValidation: "n/a", reason: "switches the active self-host campaign pointer — owner action" },
  { method: "POST", path: "/api/campaigns/:campaignId/characters", ownership: "campaign-scoped", minRole: "owner", bodyValidation: "manual", reason: "roster write — owner only; body via String() defaults" },
  { method: "GET", path: "/api/campaigns/:campaignId/readiness", ownership: "campaign-scoped", minRole: "viewer", bodyValidation: "n/a", reason: "read-only visual-generation status" },
  { method: "GET", path: "/api/campaigns/:campaignId/graph", ownership: "campaign-scoped", minRole: "viewer", bodyValidation: "n/a", reason: "read-only fact graph" },
  { method: "GET", path: "/api/campaigns/:campaignId/journey", ownership: "campaign-scoped", minRole: "viewer", bodyValidation: "n/a", reason: "read-only journey route, computed on demand from the same chunks the fact graph reads — same viewer floor as the graph" },
  { method: "POST", path: "/api/campaigns/:campaignId/graph/ask", ownership: "campaign-scoped", minRole: "player", bodyValidation: "zod", reason: "asking the graph a question is a read, but gated to player+ per the card's explicit role list (viewers cannot query); question string is zod-validated" },
  { method: "POST", path: "/api/campaigns/:campaignId/graph/review", ownership: "campaign-scoped", minRole: "owner", bodyValidation: "zod", reason: "fact review — owner only" },
  { method: "POST", path: "/api/campaigns/:campaignId/graph/nodes", ownership: "campaign-scoped", minRole: "owner", bodyValidation: "zod", reason: "graph edit — owner only" },
  { method: "PATCH", path: "/api/campaigns/:campaignId/graph/nodes/:nodeId", ownership: "campaign-scoped", minRole: "owner", bodyValidation: "zod", reason: "graph edit — owner only" },
  { method: "DELETE", path: "/api/campaigns/:campaignId/graph/nodes/:nodeId", ownership: "campaign-scoped", minRole: "owner", bodyValidation: "n/a", reason: "graph edit — owner only" },
  { method: "POST", path: "/api/campaigns/:campaignId/graph/edges", ownership: "campaign-scoped", minRole: "owner", bodyValidation: "zod", reason: "graph edit — owner only" },
  { method: "PATCH", path: "/api/campaigns/:campaignId/graph/edges/:edgeId", ownership: "campaign-scoped", minRole: "owner", bodyValidation: "zod", reason: "graph edit — owner only" },
  { method: "DELETE", path: "/api/campaigns/:campaignId/graph/edges/:edgeId", ownership: "campaign-scoped", minRole: "owner", bodyValidation: "n/a", reason: "graph edit — owner only" },
  { method: "GET", path: "/api/campaigns/:campaignId/cards", ownership: "campaign-scoped", minRole: "viewer", bodyValidation: "n/a", reason: "read-only entity-card roster, same viewer floor as the fact graph" },
  { method: "POST", path: "/api/campaigns/:campaignId/cards/review", ownership: "campaign-scoped", minRole: "owner", bodyValidation: "zod", reason: "card review — owner only, mirrors graph/review" },
  { method: "POST", path: "/api/campaigns/:campaignId/cards", ownership: "campaign-scoped", minRole: "owner", bodyValidation: "zod", reason: "card edit — owner only, mirrors graph/nodes" },
  { method: "PATCH", path: "/api/campaigns/:campaignId/cards/:cardId", ownership: "campaign-scoped", minRole: "owner", bodyValidation: "zod", reason: "card edit — owner only, mirrors graph/nodes" },
  { method: "DELETE", path: "/api/campaigns/:campaignId/cards/:cardId", ownership: "campaign-scoped", minRole: "owner", bodyValidation: "n/a", reason: "card edit — owner only, mirrors graph/nodes" },
  { method: "GET", path: "/api/campaigns/:campaignId/knowledge/core", ownership: "campaign-scoped", minRole: "viewer", bodyValidation: "n/a", reason: "read-only campaign core (rendered markdown + structured cards/threads), viewer floor" },
  { method: "PATCH", path: "/api/campaigns/:campaignId/knowledge/entities/:id", ownership: "campaign-scoped", minRole: "owner", bodyValidation: "zod", reason: "campaign core GM edit — owner only, locks edited fields" },
  { method: "POST", path: "/api/campaigns/:campaignId/knowledge/entities/:id/merge", ownership: "campaign-scoped", minRole: "owner", bodyValidation: "zod", reason: "campaign core entity merge — owner only" },
  { method: "POST", path: "/api/campaigns/:campaignId/knowledge/entities/:id/split", ownership: "campaign-scoped", minRole: "owner", bodyValidation: "zod", reason: "campaign core entity split — owner only" },
  { method: "PATCH", path: "/api/campaigns/:campaignId/knowledge/threads/:id", ownership: "campaign-scoped", minRole: "owner", bodyValidation: "zod", reason: "campaign core thread edit — owner only, locks edited fields" },
  { method: "POST", path: "/api/campaigns/:campaignId/knowledge/threads/:id/close", ownership: "campaign-scoped", minRole: "owner", bodyValidation: "n/a", reason: "campaign core thread close — owner only" },
  { method: "POST", path: "/api/campaigns/:campaignId/knowledge/ask", ownership: "campaign-scoped", minRole: "player", bodyValidation: "zod", reason: "asking campaign knowledge a question is a read, but gated to player+ per the card's explicit role list (viewers cannot query); question string is zod-validated" },
  { method: "GET", path: "/api/campaigns/:campaignId/knowledge/citations/:id", ownership: "campaign-scoped", minRole: "viewer", bodyValidation: "n/a", reason: "citation fragment read, viewer floor" },
  { method: "GET", path: "/api/campaigns/:campaignId/knowledge/notes", ownership: "campaign-scoped", minRole: "viewer", bodyValidation: "n/a", reason: "session notes status list, viewer floor" },
  { method: "GET", path: "/api/campaigns/:campaignId/knowledge/notes/:sessionId/estimate", ownership: "campaign-scoped", minRole: "player", bodyValidation: "n/a", reason: "session notes cost estimate, player floor" },
  { method: "POST", path: "/api/campaigns/:campaignId/knowledge/notes/:sessionId/build", ownership: "campaign-scoped", minRole: "owner", bodyValidation: "n/a", reason: "triggering session notes extraction stage — GM/owner only" },
  { method: "POST", path: "/api/campaigns/:campaignId/visuals/retry", ownership: "campaign-scoped", minRole: "owner", bodyValidation: "n/a", reason: "triggers paid generation — owner only" },
  { method: "PUT", path: "/api/campaigns/:campaignId/characters/:characterId", ownership: "campaign-scoped", minRole: "owner", bodyValidation: "zod", reason: "roster write — owner only" },
  { method: "DELETE", path: "/api/campaigns/:campaignId/characters/:characterId", ownership: "campaign-scoped", minRole: "owner", bodyValidation: "n/a", reason: "roster write — owner only" },
  { method: "GET", path: "/api/campaigns/:campaignId/characters/:characterId/references", ownership: "campaign-scoped", minRole: "viewer", bodyValidation: "n/a", reason: "read-only character reference history" },
  { method: "POST", path: "/api/campaigns/:campaignId/characters/:characterId/references/:imageId/activate", ownership: "campaign-scoped", minRole: "owner", bodyValidation: "n/a", reason: "selects an existing character reference version — owner only" },
  { method: "DELETE", path: "/api/campaigns/:campaignId/characters/:characterId/references/:imageId", ownership: "campaign-scoped", minRole: "owner", bodyValidation: "n/a", reason: "soft-deletes an inactive character reference version — owner only" },
  { method: "POST", path: "/api/campaigns/:campaignId/characters/:characterId/reference", ownership: "campaign-scoped", minRole: "owner", bodyValidation: "manual", reason: "roster write — owner only; body is raw image bytes, type/size checked by express.raw() whitelist + sniffImageMimeType, not zod" },
  { method: "POST", path: "/api/campaigns/:campaignId/characters/:characterId/reference/from-campaign-photo", ownership: "campaign-scoped", minRole: "owner", bodyValidation: "zod", reason: "roster write — owner only; crops the campaign photo server-side by coordinates, no image bytes in the request" },
  { method: "DELETE", path: "/api/campaigns/:campaignId/characters/:characterId/reference", ownership: "campaign-scoped", minRole: "owner", bodyValidation: "n/a", reason: "roster write — owner only" },
  { method: "POST", path: "/api/campaigns/:campaignId/characters/:characterId/reference/generate", ownership: "campaign-scoped", minRole: "owner", bodyValidation: "zod", reason: "triggers paid image generation — owner only" },
  { method: "POST", path: "/api/campaigns/:campaignId/photo", ownership: "campaign-scoped", minRole: "owner", bodyValidation: "manual", reason: "campaign write — owner only; body via express.raw() whitelist + sniffImageMimeType" },
  { method: "DELETE", path: "/api/campaigns/:campaignId/photo", ownership: "campaign-scoped", minRole: "owner", bodyValidation: "n/a", reason: "campaign write — owner only" },
  { method: "GET", path: "/api/billing/ledger", ownership: "self-scoped", bodyValidation: "n/a", reason: "resolveAccountId(req.owner.ownerId) — the one non-admin, non-campaign route with its own ownership check (audit 3/3 §1)" },
  { method: "POST", path: "/api/admin/accounts/:accountId/promo-grants", ownership: "self-scoped", bodyValidation: "zod", reason: "isPlatformAdmin(actorAccountId) gate before body validation, before write (audit 3/3 §3.2) — global platform-admin role, never conflated with campaign ownership" },
  { method: "DELETE", path: "/api/campaigns/:campaignId/sessions/:id", ownership: "campaign-scoped", minRole: "owner", bodyValidation: "n/a", reason: "validateSessionIds checks ID FORMAT (path-traversal guard); requireRole(\"owner\") is the membership check" },
  { method: "GET", path: "/api/campaigns/:campaignId/sessions/:id/delete-preview", ownership: "campaign-scoped", minRole: "owner", bodyValidation: "n/a", reason: "read-only preview of a pending session delete's graph impact — owner only, no state change" },
  { method: "GET", path: "/api/campaigns/:campaignId/sessions/trash", ownership: "campaign-scoped", minRole: "owner", bodyValidation: "n/a", reason: "read-only list of soft-deleted sessions within the 30-day trash window — owner only" },
  { method: "POST", path: "/api/campaigns/:campaignId/sessions/:id/restore", ownership: "campaign-scoped", minRole: "owner", bodyValidation: "n/a", reason: "validateSessionIds checks ID FORMAT; requireRole(\"owner\") is the membership check" },
  { method: "DELETE", path: "/api/campaigns/:campaignId/sessions/:id/purge", ownership: "campaign-scoped", minRole: "owner", bodyValidation: "n/a", reason: "irreversible \"delete forever now\" — validateSessionIds checks ID FORMAT; requireRole(\"owner\") is the membership check" },
  { method: "POST", path: "/api/campaigns/:campaignId/sessions/delete-test-sessions", ownership: "campaign-scoped", minRole: "owner", bodyValidation: "n/a", reason: "target set is server-computed from session.json testMode, not client-supplied (audit 1/3 note), limiting blast radius; requireRole(\"owner\") adds the actual membership check" },
  { method: "GET", path: "/api/campaigns/:campaignId/sessions", ownership: "campaign-scoped", minRole: "viewer", bodyValidation: "n/a", reason: "read-only session list" },
  { method: "POST", path: "/api/campaigns/:campaignId/sessions/start", ownership: "campaign-scoped", minRole: "owner", bodyValidation: "manual", reason: "starts a paid recording session — owner only; body fields destructured directly, no zod schema" },
  { method: "POST", path: "/api/campaigns/:campaignId/sessions/:id/continue", ownership: "campaign-scoped", minRole: "owner", bodyValidation: "n/a", reason: "resumes a paid recording session — owner only" },
  { method: "PATCH", path: "/api/campaigns/:campaignId/sessions/:id", ownership: "campaign-scoped", minRole: "owner", bodyValidation: "manual", reason: "session metadata write — owner only; body fields destructured directly" },
  { method: "GET", path: "/api/campaigns/:campaignId/sessions/:id", ownership: "campaign-scoped", minRole: "viewer", bodyValidation: "n/a", reason: "read-only session detail" },
  { method: "GET", path: "/api/campaigns/:campaignId/sessions/:id/chunks", ownership: "campaign-scoped", minRole: "viewer", bodyValidation: "n/a", reason: "validateSessionIds is a format guard; membership gate is the requireCampaignMembership app.use()" },
  { method: "GET", path: "/api/campaigns/:campaignId/sessions/:id/chunks/:chunkId", ownership: "campaign-scoped", minRole: "viewer", bodyValidation: "n/a", reason: "read-only chunk detail" },
  { method: "POST", path: "/api/campaigns/:campaignId/sessions/:id/chunks", ownership: "campaign-scoped", minRole: "owner", bodyValidation: "manual", reason: "audio ingestion — owner only; raw audio is limited to 10 MiB, accepts only browser MediaRecorder's audio/webm or audio/ogg types, and checks the matching EBML/OggS container signature before uploadChunk can write it" },
  { method: "GET", path: "/api/campaigns/:campaignId/sessions/:id/rollcall", ownership: "campaign-scoped", minRole: "viewer", bodyValidation: "n/a", reason: "read-only rollcall status/roster coverage (ADR 0002) — same membership gate as the chunks read above" },
  { method: "POST", path: "/api/campaigns/:campaignId/sessions/:id/rollcall/:characterId", ownership: "campaign-scoped", minRole: "owner", bodyValidation: "manual", reason: "one character's self-intro sample upload — owner only, same raw-audio container-signature guard as the chunk-upload route above" },
  { method: "DELETE", path: "/api/campaigns/:campaignId/sessions/:id/rollcall/:characterId", ownership: "campaign-scoped", minRole: "owner", bodyValidation: "n/a", reason: "deletes one slot's recorded sample (§1) — owner only, no request body; resets session verification to unverified since the old result no longer describes the stored samples" },
  { method: "DELETE", path: "/api/campaigns/:campaignId/sessions/:id/rollcall", ownership: "campaign-scoped", minRole: "owner", bodyValidation: "n/a", reason: "deletes every recorded rollcall sample for the session (\"Delete all\", §1) — owner only, UI requires a confirmation before calling this; resets session verification to unverified" },
  { method: "POST", path: "/api/campaigns/:campaignId/sessions/:id/rollcall/reuse", ownership: "campaign-scoped", minRole: "owner", bodyValidation: "manual", reason: "\"use previous rollcall\" reuse action (card §2) — owner only; fromSessionId is validated to be a finite number before reuseFromSession, which itself only ever copies within the same campaignId" },
  { method: "POST", path: "/api/campaigns/:campaignId/sessions/:id/rollcall/verify", ownership: "campaign-scoped", minRole: "owner", bodyValidation: "manual", reason: "post-rollcall STT verification run or accepting partial status — owner only" },
  { method: "POST", path: "/api/campaigns/:campaignId/sessions/:id/recording/start", ownership: "campaign-scoped", minRole: "owner", bodyValidation: "n/a", reason: "recording control — owner only" },
  { method: "POST", path: "/api/campaigns/:campaignId/session/stop", ownership: "campaign-scoped", minRole: "owner", bodyValidation: "n/a", reason: "recording control — owner only" },
  { method: "POST", path: "/api/campaigns/:campaignId/session/recording/pause", ownership: "campaign-scoped", minRole: "owner", bodyValidation: "n/a", reason: "recording control — owner only" },
  { method: "POST", path: "/api/campaigns/:campaignId/session/recording/resume", ownership: "campaign-scoped", minRole: "owner", bodyValidation: "n/a", reason: "recording control — owner only" },
  { method: "POST", path: "/api/campaigns/:campaignId/session/recording/heartbeat", ownership: "campaign-scoped", minRole: "owner", bodyValidation: "n/a", reason: "recording control — owner only; deliberately kept off the mutation() queue for latency, does not change the ownership posture" },
  { method: "POST", path: "/api/campaigns/:campaignId/chunks/:id/retry", ownership: "campaign-scoped", minRole: "owner", bodyValidation: "n/a", reason: "retries paid chunk processing — owner only" },
  { method: "GET", path: "/api/campaigns/:campaignId/chunks/:id", ownership: "campaign-scoped", minRole: "viewer", bodyValidation: "n/a", reason: "read-only chunk detail poll" },
  { method: "POST", path: "/api/campaigns/:campaignId/sessions/:id/recap", ownership: "campaign-scoped", minRole: "player", bodyValidation: "n/a", reason: "recap generation is free (no credit gating) so it's opened to player+, not owner-only; validateSessionIds is a format guard, not the membership check; no request body, just a trigger" },
  { method: "GET", path: "/api/campaigns/:campaignId/sessions/:id/recap/status", ownership: "campaign-scoped", minRole: "viewer", bodyValidation: "n/a", reason: "read-only recap status poll" },
  { method: "GET", path: "/api/campaigns/:campaignId/sessions/:id/recap", ownership: "campaign-scoped", minRole: "viewer", bodyValidation: "n/a", reason: "read-only recap manifest" },
  { method: "GET", path: "/api/admin/accounts", ownership: "self-scoped", bodyValidation: "n/a", reason: "requirePlatformAdmin gate (admin-routes.ts) before any account row is returned; never reachable while impersonating" },
  { method: "GET", path: "/api/admin/audit-log", ownership: "self-scoped", bodyValidation: "n/a", reason: "requirePlatformAdmin gate; read-only journal of every admin action" },
  { method: "POST", path: "/api/admin/impersonate", ownership: "self-scoped", bodyValidation: "zod", reason: "requirePlatformAdmin gate; starts a short-lived, revocable impersonation session, audited on start (the admin console work item 4)" },
  { method: "POST", path: "/api/admin/impersonate/end", ownership: "self-scoped", bodyValidation: "n/a", reason: "deliberately NOT platform-admin gated — ends the caller's own current impersonation cookie, the one action an impersonating admin must be able to take; audited on end" },
  { method: "DELETE", path: "/api/admin/campaigns/:campaignId", ownership: "self-scoped", bodyValidation: "zod", reason: "requirePlatformAdmin gate; destructive action requires a non-empty reason, audited before the row (and its audit FK target) is deleted" },
  { method: "GET", path: "/api/admin/accounts/:accountId/billing/transactions", ownership: "self-scoped", bodyValidation: "n/a", reason: "requirePlatformAdmin gate; read-only ledger view for support" },
  { method: "POST", path: "/api/admin/accounts/:accountId/balance-adjustments", ownership: "self-scoped", bodyValidation: "zod", reason: "requirePlatformAdmin gate; signed correction with mandatory reason, idempotency-keyed like promo-grants" },
  { method: "GET", path: "/api/admin/generation-costs", ownership: "self-scoped", bodyValidation: "n/a", reason: "requirePlatformAdmin gate; read-only generation_costs rollup, companion to npm run cost:report" },
  { method: "GET", path: "/api/admin/accounts/:accountId/reference-storage", ownership: "self-scoped", bodyValidation: "n/a", reason: "requirePlatformAdmin gate; read-only byte usage rollup for the character-reference library, no self-host limit enforced" },
  { method: "GET", path: "/api/admin/billing-rates", ownership: "self-scoped", bodyValidation: "n/a", reason: "requirePlatformAdmin gate; read-only platform markup/BYO-fee percentages that drive the public pricing page" },
  { method: "PATCH", path: "/api/admin/billing-rates", ownership: "self-scoped", bodyValidation: "zod", reason: "requirePlatformAdmin gate; updates platform markup/BYO-fee percentages, validated non-negative finite" },
  { method: "GET", path: "/api/account/export", ownership: "self-scoped", bodyValidation: "n/a", reason: "resolveAccountId(req.owner.ownerId) scopes the GDPR export to the caller's own account; req.owner presence is checked before any query" },
  { method: "DELETE", path: "/api/account", ownership: "self-scoped", bodyValidation: "n/a", reason: "resolveAccountId(req.owner.ownerId) scopes GDPR deletion to the caller's own account; self-host's reserved account is rejected explicitly by requestAccountDeletion, not silently no-op'd" },
  { method: "GET", path: "/api/account/analytics-consent", ownership: "self-scoped", bodyValidation: "n/a", reason: "resolveAccountId(req.owner.ownerId) scopes the PostHog opt-in read to the caller's own account; hosted-only (404s under self-host via config.isHosted())" },
  { method: "PATCH", path: "/api/account/analytics-consent", ownership: "self-scoped", bodyValidation: "zod", reason: "same account scoping as the GET above; body is a single zod-validated boolean, no free-form input" },
  { method: "GET", path: "/api/campaigns/:campaignId/consent", ownership: "campaign-scoped", minRole: "viewer", bodyValidation: "n/a", reason: "read-only consent-status check, gated by the requireCampaignMembership app.use() above" },
  { method: "POST", path: "/api/campaigns/:campaignId/consent", ownership: "campaign-scoped", minRole: "owner", bodyValidation: "n/a", reason: "records the confirming account's own consent for this campaign — owner only, no free-form body" },
  { method: "POST", path: "/api/auth/magic-link", ownership: "none", bodyValidation: "zod", reason: "same response whether or not the email is registered (no enumeration); link redemption is what actually creates/authenticates the account, this route only mails a token; rate-limited (magic-link-ip) and protected by floor global-ip rate limiter; link base URL derived from config.publicBaseUrl to prevent Host header poisoning" },
  { method: "POST", path: "/api/auth/magic-link/consume", ownership: "none", bodyValidation: "manual", reason: "token verified against the invites row (hash, single-use, expiry, FOR UPDATE against replay) before any account write" },
  { method: "POST", path: "/api/auth/logout", ownership: "none", bodyValidation: "n/a", reason: "deletes the session named by the caller's own cookie only — no account/session id is ever taken from the request body" },
  { method: "GET", path: "/api/auth/me", ownership: "self-scoped", bodyValidation: "n/a", reason: "echoes only req.owner.ownerId, already resolved from the caller's own session cookie upstream" },
  { method: "GET", path: "/api/auth/google/start", ownership: "none", bodyValidation: "n/a", reason: "no user data — issues state/nonce/PKCE cookies and redirects to Google's consent screen; only mounted when GOOGLE_CLIENT_ID/SECRET are both set" },
  { method: "GET", path: "/api/auth/google/callback", ownership: "none", bodyValidation: "manual", reason: "state/PKCE/nonce verified against the request's own cookies before any account lookup (src/identity/oauth-routes.ts); ID token signature/aud/iss/exp checked against Google's live JWKS (src/identity/oauth.ts); links/creates the caller's own account only, never another account" },
  { method: "GET", path: "/api/auth/github/start", ownership: "none", bodyValidation: "n/a", reason: "no user data — issues state/PKCE cookies and redirects to GitHub's consent screen; only mounted when GITHUB_CLIENT_ID/SECRET are both set" },
  { method: "GET", path: "/api/auth/github/callback", ownership: "none", bodyValidation: "manual", reason: "state/PKCE verified against the request's own cookies before any account lookup; only the primary+verified email from GET /user/emails is trusted (never the profile email field); links/creates the caller's own account only" },
  { method: "POST", path: "/api/auth/register", ownership: "none", bodyValidation: "zod", reason: "no account exists yet at this point — a password hash is stored on the invites row (purpose='email_confirm'), never on an accounts row, until the email link is redeemed (see password-account.ts); link base derived from config.publicBaseUrl to prevent Host header poisoning; rate-limited (password-auth-ip) and HIBP-checked (fails open on outage)" },
  { method: "POST", path: "/api/auth/email-confirm", ownership: "none", bodyValidation: "manual", reason: "token verified against the invites row (hash, single-use, expiry) before any account is created/linked, same pattern as magic-link consume" },
  { method: "POST", path: "/api/auth/login", ownership: "none", bodyValidation: "zod", reason: "verifyPasswordConstantTime always performs one real argon2 verify (dummy hash when there's no account/no password set) so 'no such user' and 'wrong password' are indistinguishable in both status code and timing; per-account+per-IP growing-delay backoff (login-backoff.ts), plus the route-level rate limiter" },
  { method: "POST", path: "/api/auth/password-reset", ownership: "none", bodyValidation: "zod", reason: "identical response whether or not the email is registered (no enumeration); link base derived from config.publicBaseUrl to prevent Host header poisoning; rate-limited" },
  { method: "POST", path: "/api/auth/password-reset/confirm", ownership: "none", bodyValidation: "zod", reason: "token verified against the invites row before any account write; HIBP-checked; ends every other session on success (src/identity/session.ts deleteOtherSessions)" },
  { method: "POST", path: "/api/auth/password-change", ownership: "self-scoped", bodyValidation: "zod", reason: "requires req.owner (401 otherwise) and the account's CURRENT password before accepting a new one; ends every other session except the one making the change" },
  { method: "GET", path: "/favicon.svg", ownership: "none", bodyValidation: "n/a", reason: "static file, fixed path list in server.ts, no user input" },
  { method: "GET", path: "/favicon.ico", ownership: "none", bodyValidation: "n/a", reason: "static file, fixed path list in server.ts, no user input" },
  { method: "GET", path: "/apple-touch-icon.png", ownership: "none", bodyValidation: "n/a", reason: "static file, fixed path list in server.ts, no user input" },
  { method: "GET", path: "/icon-192.png", ownership: "none", bodyValidation: "n/a", reason: "static file, fixed path list in server.ts, no user input" },
  { method: "GET", path: "/icon-512.png", ownership: "none", bodyValidation: "n/a", reason: "static file, fixed path list in server.ts, no user input" },
  { method: "POST", path: "/api/account/openrouter-key/exchange", ownership: "self-scoped", bodyValidation: "zod", reason: "requires req.owner (401 otherwise); the resulting raw OpenRouter key is encrypted and stored immediately (src/byok/crypto.ts), never logged, never echoed back" },
  { method: "GET", path: "/api/account/openrouter-key", ownership: "self-scoped", bodyValidation: "n/a", reason: "resolveAccountId(req.owner.ownerId) scopes the status/spend lookup to the caller's own account; only ever returns status metadata, never the decrypted key" },
  { method: "DELETE", path: "/api/account/openrouter-key", ownership: "self-scoped", bodyValidation: "n/a", reason: "resolveAccountId(req.owner.ownerId) scopes deletion to the caller's own stored key" },
];

/** Reads the routes Express actually registered off a live app instance — the source of truth security-route-registry.test.ts diffs the table above against. */
export function extractLiveRoutes(app: Express): { method: string; path: string }[] {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Express exposes the mounted route table only as `_router`; there is no typed public accessor.
  const stack = (app as any)._router?.stack as Array<any> | undefined;
  if (!stack) return [];
  const routes: { method: string; path: string }[] = [];
  const seen = new Set<string>();

  function addRoute(method: string, path: string) {
    const key = `${method} ${path}`;
    if (!seen.has(key)) {
      seen.add(key);
      routes.push({ method, path });
    }
  }

  type ExpressLayer = {
    path?: string;
    regexp?: RegExp;
    name?: string;
    route?: {
      methods: Record<string, boolean>;
      path: string | string[];
    };
    handle?: {
      stack?: ExpressLayer[];
    };
  };

  function layerPrefix(layer: ExpressLayer & { keys?: Array<{ name: string }> }): string {
    if (layer.path) return layer.path;
    const src = layer.regexp?.source;
    if (src) {
      let s = src.replace(/^\^/, "").replace(/\\\/\?\(\?=\\\/\|\$\)$/, "");
      let keyIndex = 0;
      s = s.replace(/\(\?:\\\/[^)]+\)\)/g, () => {
        const key = layer.keys?.[keyIndex++];
        return key ? `/:${key.name}` : "/:param";
      });
      s = s.replace(/\\\//g, "/");
      if (s.startsWith("/")) return s;
    }
    return "";
  }

  function processStack(layers: Array<ExpressLayer>, basePath = "") {
    for (const layer of layers) {
      if (layer.route) {
        const methods = Object.keys(layer.route.methods).filter((m) => layer.route!.methods[m]);
        const paths = Array.isArray(layer.route.path) ? layer.route.path : [layer.route.path];
        for (const method of methods) {
          for (const p of paths) {
            const sub = p.replace(/^\//, "");
            const fullPath = basePath ? (sub ? `${basePath.replace(/\/$/, "")}/${sub}` : basePath.replace(/\/$/, "") || "/") : p;
            addRoute(method.toUpperCase(), fullPath);
          }
        }
      } else if (layer.name === "router" && layer.handle?.stack) {
        const prefix = layerPrefix(layer);
        processStack(layer.handle.stack, `${basePath}${prefix}`);
      } else if (layer.regexp && !(layer.regexp as unknown as { fast_slash?: boolean }).fast_slash) {
        const prefix = layerPrefix(layer);
        if (prefix === "/media") {
          addRoute("GET", prefix);
        }
      }
    }
  }

  processStack(stack);
  return routes;
}

export interface LiveRouteDetail {
  method: string;
  path: string;
  middlewares: string[];
}

export function identifyMiddleware(fn: unknown): string {
  if (typeof fn !== "function") return "unknown";
  const fnObj = fn as { name?: string };
  if (fnObj.name && fnObj.name !== "anonymous") return fnObj.name;
  const str = fn.toString();
  if (str.includes("roleAtLeast")) {
    let role = "unknown";
    const fakeRes = {
      status: () => fakeRes,
      json: (body: { error?: string }) => {
        const m = body?.error?.match(/requires the "([^"]+)" role/);
        if (m) role = m[1];
      },
    };
    try {
      (fn as (...args: unknown[]) => unknown)({ campaignRole: undefined }, fakeRes, () => {});
    } catch {
      // ignore
    }
    return `requireRole(${role})`;
  }
  if (str.includes("mutationTail")) return "mutation";
  if (str.includes("Content-Security-Policy")) return "cspHeader";
  if (str.includes("X-Content-Type-Options")) return "securityHeaders";
  if (str.includes("impersonation")) return "impersonationGate";
  if (str.includes("audioMimeType")) return "audioMimeTypeGuard";
  if (str.includes("readCampaignId")) return "requireCampaignMembership";
  return fnObj.name || "handler";
}

export function extractLiveRouteTable(app: Express): LiveRouteDetail[] {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Express exposes the mounted route table only as `_router`
  const stack = (app as any)._router?.stack as Array<any> | undefined;
  if (!stack) return [];
  const routes: LiveRouteDetail[] = [];

  type ExpressLayer = {
    path?: string;
    regexp?: RegExp;
    name?: string;
    route?: {
      methods: Record<string, boolean>;
      path: string | string[];
      stack: Array<{ handle: unknown }>;
    };
    handle?: {
      stack?: ExpressLayer[];
    };
  };

  function layerPrefix(layer: ExpressLayer & { keys?: Array<{ name: string }> }): string {
    if (layer.path) return layer.path;
    const src = layer.regexp?.source;
    if (src) {
      let s = src.replace(/^\^/, "").replace(/\\\/\?\(\?=\\\/\|\$\)$/, "");
      let keyIndex = 0;
      s = s.replace(/\(\?:\\\/[^)]+\)\)/g, () => {
        const key = layer.keys?.[keyIndex++];
        return key ? `/:${key.name}` : "/:param";
      });
      s = s.replace(/\\\//g, "/");
      if (s.startsWith("/")) return s;
    }
    return "";
  }

  function processStack(layers: Array<ExpressLayer>, basePath = "") {
    for (const layer of layers) {
      if (layer.route) {
        const methods = Object.keys(layer.route.methods).filter((m) => layer.route!.methods[m]);
        const paths = Array.isArray(layer.route.path) ? layer.route.path : [layer.route.path];
        const mw = layer.route.stack.map((s) => identifyMiddleware(s.handle));
        for (const method of methods) {
          for (const p of paths) {
            const sub = p.replace(/^\//, "");
            const fullPath = basePath ? (sub ? `${basePath.replace(/\/$/, "")}/${sub}` : basePath.replace(/\/$/, "") || "/") : p;
            routes.push({ method: method.toUpperCase(), path: fullPath, middlewares: mw });
          }
        }
      } else if (layer.name === "router" && layer.handle?.stack) {
        const prefix = layerPrefix(layer);
        processStack(layer.handle.stack, `${basePath}${prefix}`);
      }
    }
  }

  processStack(stack);
  routes.sort((a, b) => {
    const cmp = a.path.localeCompare(b.path);
    return cmp !== 0 ? cmp : a.method.localeCompare(b.method);
  });
  return routes;
}

export function formatRouteTableSnapshot(routes: LiveRouteDetail[]): string {
  return routes.map((r) => `${r.method} ${r.path} → [${r.middlewares.join(", ")}]`).join("\n");
}

