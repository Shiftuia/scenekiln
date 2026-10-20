import type { Express } from "express";

/**
 * One entry per route that spends real provider money (transcription/LLM/
 * image/TTS) or spins up per-account resource limits, and the middleware it
 * must carry. Same pattern as security-route-registry.ts: a live-diffed
 * table that fails the build the moment a paying route is added without its
 * guard wired — see spend-route-registry.test.ts, which walks the real
 * Express app (extractLiveGuardedRoutes below) instead of trusting this
 * list to stay accurate by hand.
 *
 * `spendCap` is false only for routes that are deliberately rate-limited
 * but not cap-gated: campaign creation (capped by count, maxCampaignsPerAccount,
 * not by the USD spend guard).
 */
export interface SpendRouteEntry {
  method: string;
  path: string;
  /** True if this route must carry rateLimiter(...) middleware (by account and/or IP). */
  rateLimited: boolean;
  /** True if this route must carry spendGuard's middleware. */
  spendCap: boolean;
  reason: string;
}

export const SPEND_ROUTE_REGISTRY: SpendRouteEntry[] = [
  { method: "POST", path: "/api/campaigns", rateLimited: true, spendCap: false, reason: "cheap to spam and seeds in-memory state per campaign; capped by count (maxCampaignsPerAccount) below, not USD spend" },
  { method: "POST", path: "/api/campaigns/:campaignId/characters", rateLimited: true, spendCap: true, reason: "triggers visual generation" },
  { method: "POST", path: "/api/campaigns/:campaignId/graph/ask", rateLimited: true, spendCap: true, reason: "LLM call" },
  { method: "POST", path: "/api/campaigns/:campaignId/knowledge/ask", rateLimited: true, spendCap: true, reason: "LLM call for knowledge Q&A" },
  { method: "POST", path: "/api/campaigns/:campaignId/knowledge/notes/:sessionId/build", rateLimited: true, spendCap: true, reason: "triggers session notes extraction stage" },
  { method: "POST", path: "/api/campaigns/:campaignId/visuals/retry", rateLimited: true, spendCap: true, reason: "image generation" },
  { method: "PUT", path: "/api/campaigns/:campaignId/characters/:characterId", rateLimited: true, spendCap: true, reason: "can trigger visual regeneration" },
  { method: "POST", path: "/api/campaigns/:campaignId/characters/:characterId/reference", rateLimited: true, spendCap: true, reason: "triggers visual generation" },
  { method: "POST", path: "/api/campaigns/:campaignId/characters/:characterId/reference/from-campaign-photo", rateLimited: true, spendCap: true, reason: "triggers visual generation" },
  { method: "POST", path: "/api/campaigns/:campaignId/characters/:characterId/reference/generate", rateLimited: true, spendCap: true, reason: "paid image generation" },
  { method: "POST", path: "/api/campaigns/:campaignId/photo", rateLimited: true, spendCap: true, reason: "triggers visual generation" },
  { method: "POST", path: "/api/campaigns/:campaignId/sessions/start", rateLimited: true, spendCap: true, reason: "starts transcription/LLM/image pipeline" },
  { method: "POST", path: "/api/campaigns/:campaignId/sessions/:id/continue", rateLimited: true, spendCap: true, reason: "resumes transcription/LLM/image pipeline" },
  { method: "POST", path: "/api/campaigns/:campaignId/sessions/:id/recap", rateLimited: true, spendCap: true, reason: "hosted: billed to the campaign owner via openPaidOperation (402 at $0, MR-05); rate-limited and spend-capped like other spend routes" },
  { method: "POST", path: "/api/campaigns/:campaignId/sessions/:id/chunks", rateLimited: true, spendCap: true, reason: "the pipeline's actual audio ingestion — largest-volume spend trigger" },
  { method: "POST", path: "/api/campaigns/:campaignId/sessions/:id/rollcall/verify", rateLimited: true, spendCap: true, reason: "post-rollcall STT verification run" },
  { method: "POST", path: "/api/campaigns/:campaignId/chunks/:id/retry", rateLimited: true, spendCap: true, reason: "re-runs transcription/LLM/image for one chunk" },
];

/** Reads which routes Express actually registered, and for each, whether a rateLimiter/spendGuard middleware sits in its layer stack — identified by the names rate-limit.ts/spend-guard.ts stamp onto their returned middleware functions. */
export function extractLiveGuardedRoutes(app: Express): { method: string; path: string; rateLimited: boolean; spendCap: boolean }[] {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Express exposes the mounted route table only as `_router`; there is no typed public accessor.
  const stack = (app as any)._router?.stack as Array<any> | undefined;
  if (!stack) return [];
  const routes: { method: string; path: string; rateLimited: boolean; spendCap: boolean }[] = [];

  type ExpressLayer = {
    path?: string;
    regexp?: RegExp;
    name?: string;
    keys?: Array<{ name: string }>;
    route?: {
      methods: Record<string, boolean>;
      path: string | string[];
      stack: Array<{ handle: { name?: string } }>;
    };
    handle?: {
      stack?: ExpressLayer[];
    };
  };

  function layerPrefix(layer: ExpressLayer): string {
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
        const names = layer.route.stack.map((l) => l.handle.name ?? "");
        const rateLimited = names.some((n) => n.startsWith("rateLimiter:"));
        const spendCap = names.includes("spendGuard");
        const methods = Object.keys(layer.route.methods).filter((m) => layer.route!.methods[m]);
        const paths = Array.isArray(layer.route.path) ? layer.route.path : [layer.route.path];
        for (const method of methods) {
          for (const p of paths) {
            const sub = p.replace(/^\//, "");
            const fullPath = basePath ? (sub ? `${basePath.replace(/\/$/, "")}/${sub}` : basePath.replace(/\/$/, "") || "/") : p;
            routes.push({ method: method.toUpperCase(), path: fullPath, rateLimited, spendCap });
          }
        }
      } else if (layer.name === "router" && layer.handle?.stack) {
        const prefix = layerPrefix(layer);
        processStack(layer.handle.stack, `${basePath}${prefix}`);
      }
    }
  }

  processStack(stack);
  return routes;
}
