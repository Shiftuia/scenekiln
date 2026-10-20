# Product analytics (PostHog)

Scenekiln's hosted edition can optionally use [PostHog](https://posthog.com)
(EU Cloud region) for product analytics — understanding which features
people actually use. Self-hosted instances never load this code or contact
PostHog, regardless of any env var (see "Hosted-only" below). On the hosted
instance it is opt-in: nothing is captured until a signed-in account
explicitly answers "Allow" to the in-app consent question.

## What is collected

- Autocaptured clicks and page navigation.
- Session replays, with **all text and all form inputs masked**
  (`maskAllInputs: true`, `maskTextSelector: "*"`) before anything leaves the
  browser. Content panels (transcript/chunk detail, knowledge Q&A answers,
  entity cards) are additionally marked `ph-no-capture` in the markup, so
  they are excluded from replay capture outright — belt and suspenders.
- 6 named product events, with technical-only properties (no names,
  transcript text, questions, or campaign/character identifiers):
  - `session_recording_started`
  - `session_recording_stopped`
  - `scene_image_generated`
  - `knowledge_ask_used` (property: whether the question was scoped to one session)
  - `knowledge_card_edited` (property: `action` = `edit`/`merge`/`split`/`pin`)
  - `tv_view_opened`

## What is never collected

- Email address, real name, or anything that round-trips to a real identity.
  `identify()` is called only with a SHA-256 hash of the numeric account id.
- Transcript text, session notes, entity card text, or knowledge Q&A answers.
- Hosted signup/login events — not yet instrumented, because the hosted
  edition does not have a login UI yet as of this change (see the completion
  comment for what's live today).

## Retention

- Events: 1 year.
- Session replays: 1 month.

These are configured on the PostHog project itself (project settings →
data management), not in this app's code — see "Setting it up" below for
what to configure when registering the project.

## How it turns on

Three things all have to be true simultaneously, or nothing is captured:

1. `DEPLOYMENT_MODE=hosted` (self-host never loads `posthog-js` at all — see
   `src/identity/edition.ts`'s edition seam, not an inline mode check).
2. `POSTHOG_KEY` is set in the server's environment. Empty (the default) =
   analytics is fully off: `GET /api/settings` reports
   `analyticsAvailable: false`, the consent question is never shown, and the
   client never attempts to `import("posthog-js")`.
3. The signed-in account has explicitly answered "Allow" to the consent
   dialog (`AnalyticsConsentDialog.tsx`), or flipped the toggle on in
   Settings → Privacy → Product analytics (`AccountPrivacyCard.tsx`).
   Declining, or turning it off later, calls `posthog.opt_out_capturing()` +
   `posthog.reset()` — captures stop at that instant, no re-identification
   needed if the user opts back in later.

Consent is stored per-account (`accounts.analytics_opt_in`,
`accounts.analytics_consent_at` — migration `0058_analytics_consent.sql`,
additive, tri-state: `NULL` = never asked).

## Env vars

| Var | Default | Notes |
|---|---|---|
| `POSTHOG_KEY` | `""` (off) | PostHog project API key. This is a *public* client-side key by design (same trust model as a Google Analytics measurement id) — not a secret, safe to ship to the browser. |
| `POSTHOG_HOST` | `https://eu.i.posthog.com` | PostHog Cloud EU ingestion host. Must stay EU per the data-residency decision — do not switch to the US host without re-deciding that. |

## CSP

The Content-Security-Policy header only adds PostHog's EU domains
(`https://*.posthog.com https://*.i.posthog.com`) to `script-src`,
`img-src`, and `connect-src` when `config.isHosted() && config.posthogKey`
is true — a self-host instance or a hosted one without a key gets the exact
same CSP as before this feature existed (see `src/server/server.ts`).

## Setting it up (for whoever registers the PostHog project)

1. Create the project at https://posthog.com, **region: EU** (this choice
   cannot be changed later without migrating data — get it right at
   creation).
2. Project settings → recommended toggles before going live:
   - **Autocapture**: fine to leave on; this app also masks and gates it
     client-side as above.
   - **Session replay**: enable it, and set "mask all text input" + "mask
     all text" in the recording config (the client already sends
     `maskAllInputs: true` / `maskTextSelector: "*"` on every `init()` call,
     but setting the matching project default is the belt-and-suspenders
     move if anyone ever inits the client differently).
   - **IP anonymization**: enable "discard IP address" — this app's events
     never need geolocation, and there's no product reason to keep it on
     PostHog's side when it's dropped here.
   - **Data retention**: events 1 year, session replays 1 month (see above)
     — set these in project settings → data management.
3. Copy the project API key (Project Settings → "Project API Key", starts
   with `phc_`) and give it to the operator to put into `POSTHOG_KEY` at deploy
   time. **Do not put it in this repo or in CHANGELOG.md** — it's low-risk
   if it leaks (client-side key, no delete/export scope) but it has no
   reason to be committed either.
4. `POSTHOG_HOST` only needs setting if it differs from the default EU host
   (it shouldn't).

No deploy was performed as part of this change — see the completion comment
on for which edition is live today and what it would take
to turn this on there.
