# OpenRouter: keys, limits, and failures

Use one server-held OpenRouter inference key for SceneKiln. Do not create or store a platform key per end user: OpenRouter states that extra accounts or API keys do not increase rate limits because capacity is governed globally. User-supplied BYO keys are a separate mode; a user provides that key directly, so the Management API is not involved.

## Attribution

SceneKiln identifies the app on every OpenRouter request with:

- `HTTP-Referer: <PUBLIC_APP_URL>` (default `https://scenekiln.com`; set
  `PUBLIC_APP_URL` to the URL your own deployment is served from)
- `X-Title: SceneKiln`

For the OpenRouter endpoints documented to support it (chat completions and image generation), requests also send `user: scenekiln-account-<account id>`. The suffix is the internal numeric account id, not an email, display name, campaign id, or session id. OpenRouter documents that it hashes this identity before forwarding it upstream. Campaign, session, chunk, call type, model, success, usage, and billed cost remain in our own `generation_costs` table; migration 0016 adds its direct account dimension and backfills it from campaign ownership.

OpenRouter documentation:

- https://openrouter.ai/docs/cookbook/administration/user-tracking
- https://openrouter.ai/docs/api_reference/overview

## Actual account limits

There is no published fixed paid-account RPM or concurrency number from which to calculate a safe number of simultaneous tables. Capacity depends on model/provider routing and current account state. Separate keys do not change that.

The published free-model limits are 20 requests/minute; daily allowance is 50 requests with under $10 purchased credits and 1,000 requests after that threshold. Paid calls are constrained by account balance, optional per-key credit caps, and an in-flight spending budget. The last is dynamic: OpenRouter holds an estimate while requests run, so it is not a fixed concurrency quota. Inspect the live key/account state with `GET /api/v1/key`; it returns credit-limit and free-model daily counters. The free-model RPM is not reported proactively; platform-limit errors carry `X-RateLimit-Limit`, `X-RateLimit-Remaining`, and `X-RateLimit-Reset`.

Source: https://openrouter.ai/docs/api_reference/limits

## Current 429 behavior

OpenRouter may try another provider for the same model before returning a provider-capacity/rate-limit error. It can also use configured fallback models. When a 429 or transient 5xx error occurs, chat completions are automatically retried by `withTransientRetry` (`src/llm/chat-body.ts`) with exponential backoff and jitter up to 3 attempts. If all retries are exhausted, the chunk pipeline catches the error, marks the current stage failed, and retains completed stages for manual or UI retry.

## Provisioning and BYO

OpenRouter Management API keys can create, rotate, limit, disable, and delete OpenRouter API keys. That is useful only if SceneKiln deliberately distributes restricted platform keys outside the backend. It is not needed for the server-held platform-key design, and it is not needed for BYO: users submit their own key. Provisioning adds a privileged management secret and a lifecycle/revocation surface without increasing capacity, so do not introduce it now.

Source: https://openrouter.ai/docs/features/provisioning-api-keys
