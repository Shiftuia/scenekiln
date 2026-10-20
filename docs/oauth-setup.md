# Google + GitHub sign-in — provider app registration (for the operator)

Scenekiln's OAuth code is done and safe to leave configured with nothing
set (both providers' routes are simply not mounted until their client
id/secret are present — see `src/identity/oauth-routes.ts`). This doc is
what YOU need to do in each provider's console to turn it on. The agent
does not register OAuth applications — see the task card's "чего не
делать" rule.

## Environment variables to set

```
GOOGLE_CLIENT_ID=...
GOOGLE_CLIENT_SECRET=...
GITHUB_CLIENT_ID=...
GITHUB_CLIENT_SECRET=...
PUBLIC_BASE_URL=https://your-real-hosted-domain
```

`PUBLIC_BASE_URL` must be the exact origin the app is reachable at in
production — it's used to build the OAuth `redirect_uri` (`{PUBLIC_BASE_URL}/api/auth/google/callback`
and `.../github/callback`), and that must exactly match what you register
below. No `next`/redirect override is ever accepted from a query string
(open-redirect protection) — the redirect target is these two fixed paths
only.

You can set either provider alone; each is only mounted once both its
client id and secret are set.

## Google

1. https://console.cloud.google.com/apis/credentials → Create Credentials →
   OAuth client ID → Application type: **Web application**.
2. Authorized redirect URI (exact, no trailing slash):
   `{PUBLIC_BASE_URL}/api/auth/google/callback`
3. Under "OAuth consent screen", scopes needed: `openid`, `email` — that's
   all the app requests.
4. Copy the generated Client ID / Client Secret into
   `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET`.

The app only ever trusts the ID token's `email` when Google's own
`email_verified` claim is `true`; an unverified Google email is rejected
before an account is ever created or linked.

## GitHub

1. https://github.com/settings/developers → OAuth Apps → New OAuth App.
2. Authorization callback URL (exact):
   `{PUBLIC_BASE_URL}/api/auth/github/callback`
3. Scope requested at sign-in: `user:email`. The app only ever reads
   `GET /user/emails` and uses the one entry that is both `primary: true`
   and `verified: true` — GitHub's profile `email` field is never used
   (it can be blank or unverified).
4. Copy the generated Client ID, and generate + copy a Client Secret, into
   `GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET`.

## What happens after that (no further setup needed)

- Sign-in entry points: `GET /api/auth/google/start` and
  `GET /api/auth/github/start` (redirect straight into the provider's
  consent screen; the "Sign in" UI just needs to link to these).
- Authorization Code + PKCE (S256) both ways, `state` checked against a
  short-lived HttpOnly cookie (CSRF), Google's ID token additionally
  checked for `nonce`, signature (against Google's live JWKS), `aud`, and
  `iss`.
- One email, one account — but **only once verified**: a
  (provider, provider-subject-id) identity links to an *existing* account
  only if that account's own email is already verified; otherwise a new
  account is created. Two providers presenting the same verified email
  land on the same account. See `src/identity/oauth-account.ts` for the
  exact precedence.
- Whichever provider (or the sibling magic-link/password cards) a person
  used, they land in the same `web_sessions` cookie/session mechanism —
  no separate account system.
