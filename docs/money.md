# Money in scenekiln

Canonical unit: integer micro-USD (1 USD = 1,000,000 micros), PostgreSQL `BIGINT`, JavaScript safe integers. `null` means unknown provider charge, whereas `0` means confirmed free. Provider-reported amounts are authoritative; list prices are only estimates. `usdToMicros` rounds positive decimal strings half-up, including scientific notation; any sub-micro charge rounds to zero for one call, not after summation.

| Where | Unit / type | Writer | Reader |
| --- | --- | --- | --- |
| `generation_costs.provider_cost_micros` | micro-USD / nullable BIGINT | `cost-recorder.ts` for each attempted provider call | `spend-guard.ts`, `typical-game.ts`, admin API, `scripts/cost-report.ts` |
| `generation_costs.provider_cost_usd` (deprecated) | USD / nullable NUMERIC | same dual write | migration 0051 only; retained for rollback |
| `images.cost_micros` | micro-USD / nullable BIGINT | `image-recorder.ts`, generated references in `campaign-manager.ts` | image provenance |
| `images.cost_usd` (deprecated) | USD / nullable NUMERIC | same dual write | migration 0051 only |
| `stage_results.cost_micros` | micro-USD / nullable BIGINT | `pipelines/core/results.ts` | stage replay |
| `stage_results.cost_usd` (deprecated) | USD / nullable DOUBLE PRECISION | same dual write | migration 0051 only |
| `billing_transactions.delta_micros_usd`/`provider_cost_micros_usd`/`markup_micros_usd`, `account_balance.balance_micros_usd`, promo grants and `audit.amount_micros_usd` | micro-USD / BIGINT | `billing/ledger.ts` | billing API, admin audit, spend gate |
| `GenerationCostInput.costUsd`, provider `usage.cost`, TTS/STT/image/LLM `costUsd`, `ProviderCostError.costUsd` | USD / nullable JS number compatibility DTO (quantized to micros at provider ingress) | OpenRouter integrations; Groq cost is unknown | `cost-recorder.ts` converts before persistence; chunk/server reserve settlement converts before ledger |
| `StageResultRow.costUsd`, `SaveStageResultInput.costUsd`, image passport `costUsd` | USD / nullable JS number (compatibility DTO) | pipeline/provider | dual-written in micros and USD; replay converts stored micros to compatibility DTO |
| `config.spendCap*Usd`, `generationReserveUsd`, pricing default `providerCostUsd` | USD / JS number | config | `spend-guard.ts`, reserve, typical-game convert before comparison |
| `PRICE_LIST.*Micros`, `TypicalGameEstimate.providerCostMicros`, pricing calculator lines/fees and `SpendGate` reserve/settle | micro-USD / safe JS integer | `price-list.ts`, `typical-game.ts`, provider boundary | ledger, pricing page; no dollar arithmetic |
| `/api/admin/generation-costs` `providerCostUsd`, `/api/account/openrouter-key` `spendUsd` | USD / decimal string or null | admin/BYOK routes via `microsToUsdString` | API consumers |
| `/api/billing/*` amounts and `/api/pricing` calculator | micro-USD / JSON number safe integer | ledger/pricing routes | billing/pricing UI |
| recap `estimatedCostUsd`, `RecapRecord.costUsd`, graph Q&A `costUsd` | USD / JS number (compatibility DTO) | recap/graph pipeline | recap display, UI; see residual work below |

Migration 0051 adds three nullable BIGINT columns and backfills `round(old_usd * 1000000)::bigint` (DOUBLE first cast to numeric), preserving null and zero. It is additive and idempotent. Keep old columns dual-written until a separately scheduled cleanup after all deployed readers and rollback versions have been retired; do not drop in 0051. Historical values retain at most micro-USD precision (the original DOUBLE stage values cannot regain lost precision).

OpenRouter's [generation `total_cost`](https://openrouter.ai/docs/api/api-reference/generations/get-request-&-usage-metadata-for-a-generation) is documented in USD; its chat, image, transcription and TTS integrations use `usage.cost` or that generation endpoint. Groq's chat/transcription integrations do not report a cost here; they record `null`, not an invented price or an unconverted currency. Pricing catalogue entries are USD estimates and are not substituted for a missing reported cost.

Presentation: billing totals should round to cents; per-call/report amounts show up to six decimal places to avoid rendering a known $0.000012 as $0.00. `estimateRecapCostUsd` still deliberately rounds the quoted estimate to cents with a minimum $0.01 for positive estimates; it is a UX estimate, not the provider charge. For exact accounting use the micros ledger or generation costs, not the compatibility `costUsd` DTO.

Residual migration work: provider DTOs and recap/graph UI still carry USD JS numbers for API compatibility; OpenRouter JSON parsing also receives a JS number before micro-USD quantization (the existing transport already parsed JSON). Moving those DTOs to micros end-to-end (and removing legacy USD columns after rollout) requires a coordinated API/UI compatibility change. The canonical ledger and report paths never sum these floats.
