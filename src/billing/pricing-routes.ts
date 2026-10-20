import type { Express, Request, Response } from "express";
import type pg from "pg";
import { z } from "zod";
import { config } from "../config.js";
import { PRICE_LIST, ceilToCentMicros } from "../costs/price-list.js";
import { PlatformBillingSettings } from "./platform-billing-settings.js";
import { computeMonthEstimate, feePercentForMode, validateCalculatorInput, InvalidCalculatorInputError, type CalculatorInput, type CalculatorMode } from "./pricing-calculator.js";
import { computeTypicalGameEstimate } from "./typical-game.js";
import { renderPricingHtml } from "./pricing-page.js";

export interface PricingRouteDeps {
  pool: pg.Pool;
}

const EstimateQuerySchema = z.object({
  gamesPerMonth: z.coerce.number().finite(),
  hoursPerGame: z.coerce.number().finite(),
  imagesPerHour: z.coerce.number().finite(),
  recapEnabled: z.coerce.boolean().default(true),
  mode: z.enum(["platform", "byo"]).default("platform"),
});

/** Per-unit prices WITH platform markup applied — the "price by feature" table never shows a bare provider cost, only what the player actually pays (task brief: public copy shows priced-to-player numbers, not internal cost). */
function markedUpPriceList(markupPercent: number) {
  const markup = (micros: number) => ceilToCentMicros(Math.ceil((micros * (100 + markupPercent)) / 100));
  return {
    imagePerImageMicros: markup(PRICE_LIST.imagePerImageMicros),
    transcriptionPerHourMicros: markup(PRICE_LIST.transcriptionPerHourMicros),
    ttsPerMinuteMicros: markup(PRICE_LIST.ttsPerSecondAudioMicros * 60),
  };
}

/**
 * Mounts the hosted-only public pricing surface: the marketing page itself,
 * and the two JSON endpoints that back both it and (indirectly, via the
 * same computeMonthEstimate) the self-host settings calculator. Deliberately
 * never registered when deploymentMode is self-host — a self-host instance
 * must 404 on /pricing and /api/public/pricing, not just hide the link
 * (task brief §"Разделение self-host / hosted"), matching how admin-routes.ts
 * stays unregistered when adminToolsEnabled is false.
 */
export function mountPublicPricingRoutes(app: Express, deps: PricingRouteDeps): void {
  if (!config.isHosted()) return;

  const billingSettings = new PlatformBillingSettings(deps.pool);

  app.get("/pricing", async (_req: Request, res: Response) => {
    const rates = await billingSettings.get();
    const typical = await computeTypicalGameEstimate(deps.pool, { providerCostUsd: 1.92 });
    res.type("html").send(renderPricingHtml({ rates, typical, priceList: markedUpPriceList(rates.markupPercent) }));
  });

  app.get("/api/public/pricing", async (_req: Request, res: Response) => {
    const rates = await billingSettings.get();
    const typical = await computeTypicalGameEstimate(deps.pool, { providerCostUsd: 1.92 });
    res.json({
      rates,
      priceList: markedUpPriceList(rates.markupPercent),
      typicalGame: {
        source: typical.source,
        sampleSize: typical.sampleSize,
        totalMicros: Math.ceil((typical.providerCostMicros * (100 + feePercentForMode("platform", rates))) / 100),
        breakdown: typical.breakdown,
      },
    });
  });

  app.get("/api/public/pricing/estimate", async (req: Request, res: Response) => {
    const parsed = EstimateQuerySchema.safeParse(req.query);
    if (!parsed.success) { res.status(400).json({ ok: false, error: parsed.error.message }); return; }
    const rates = await billingSettings.get();
    const input: CalculatorInput = {
      gamesPerMonth: parsed.data.gamesPerMonth,
      hoursPerGame: parsed.data.hoursPerGame,
      imagesPerHour: parsed.data.imagesPerHour,
      recapEnabled: parsed.data.recapEnabled,
    };
    try {
      res.json(computeMonthEstimate(input, parsed.data.mode as CalculatorMode, rates));
    } catch (err) {
      if (err instanceof InvalidCalculatorInputError) { res.status(400).json({ ok: false, error: err.message }); return; }
      throw err;
    }
  });
}

const SelfHostEstimateQuerySchema = z.object({
  gamesPerMonth: z.coerce.number().finite(),
  hoursPerGame: z.coerce.number().finite(),
  imagesPerHour: z.coerce.number().finite(),
  recapEnabled: z.coerce.boolean().default(true),
});

/**
 * Self-host-only authenticated calculator endpoint — always mode="self-host"
 * (0% platform fee, "your own cost at your providers" per the task brief).
 * Never registered in hosted mode: the settings-page calculator card is a
 * self-host-only UI, and an unused hosted route is a route nobody can
 * explain the ownership of (security-route-registry.ts's own standard).
 */
export function mountSelfHostPricingRoutes(app: Express): void {
  if (config.isHosted()) return;
  app.get("/api/pricing/estimate", (req: Request, res: Response) => {
    const parsed = SelfHostEstimateQuerySchema.safeParse(req.query);
    if (!parsed.success) { res.status(400).json({ ok: false, error: parsed.error.message }); return; }
    const input: CalculatorInput = {
      gamesPerMonth: parsed.data.gamesPerMonth,
      hoursPerGame: parsed.data.hoursPerGame,
      imagesPerHour: parsed.data.imagesPerHour,
      recapEnabled: parsed.data.recapEnabled,
    };
    try {
      validateCalculatorInput(input);
      res.json(computeMonthEstimate(input, "self-host", { markupPercent: 0, byoFeePercent: 0 }));
    } catch (err) {
      if (err instanceof InvalidCalculatorInputError) { res.status(400).json({ ok: false, error: err.message }); return; }
      throw err;
    }
  });
}
