# Scenekiln

**The TV shows the room your players just walked into.**

Scenekiln records your tabletop session, transcribes it in chunks, and lets a
model decide whether the picture on the second screen is still the scene you
are in. When it isn't, a new image is generated — so nobody has to stop the
game and describe the tavern a second time.

![A generated scene: an adventuring party standing before mountains](public/landing/hero.jpg)

It works with any narrative tabletop game; no ruleset is built in. Recording
happens in the browser, on whatever device can open the admin page, so there
is no microphone to wire up on the server.

![The session dashboard with a fictional demo campaign and paid calls disabled](docs/images/self-host-dashboard.png)

The screenshot uses a synthetic campaign; it contains no player data.

- **At the table** — record the game; each audio chunk is transcribed with
  speaker labels, analysed, and (when the scene has moved) turned into a new
  image for a TV display.
- **After the game** — a second pass pulls the characters, places, items and
  events out of the transcripts into a knowledge layer you can browse and ask
  questions about.
- **Your characters** — a party roster with reference photos, so the party
  looks the same from scene to scene.
- **Yours to run** — self-host it with Docker Compose and your own
  [OpenRouter](https://openrouter.ai/keys) key. Session files are stored on your machine;
  processing sends audio, text and images to the configured providers.

The project is source-available (Functional Source License 1.1 — each release
becomes Apache 2.0 after two years). See [License](#license).

---

## Requirements

- Docker with Docker Compose (the compose file provisions everything else)
- Node.js >= 22.12 and `ffmpeg` on PATH — only if you run it without Docker
- An [OpenRouter API key](https://openrouter.ai/keys). Image generation
  always goes through OpenRouter; transcription and the LLM calls go through
  it too unless you point them at Groq instead (see `.env.example`)

Recording needs no host audio device — the browser does the capture.

## Quick start (self-host, from a clean clone)

```bash
git clone https://github.com/Shiftuia/scenekiln.git
cd scenekiln
cp .env.example .env
```

Edit `.env` and set a database password. Leave paid calls disabled for the
first startup; no working provider key is needed to check the app:

```bash
# a database password of your own
POSTGRES_PASSWORD=some-long-random-password

# the global kill switch for every billed provider call
PAID_CALLS_ENABLED=false
```

Then start it:

```bash
docker compose up -d --build
```

Open <http://localhost:9004/app/> — that is the admin app.
The root URL shows the project landing page. The API docs are at
`/docs`, the feature list at `/features`, a short setup guide at
`/how-to-start`, and a liveness probe at `/health`.

> **`PAID_CALLS_ENABLED` defaults to `false`.** With it off, every call to a
> paid provider is blocked before the request leaves the process, so a
> misconfigured install cannot spend money before you have checked it works.
> When you are ready to generate images, transcripts and analysis, set
> `DND_HELPER_OPENROUTER_API_KEY` to your key and `PAID_CALLS_ENABLED=true`
> in `.env`, then run `docker compose up -d` to apply the change.

> **Self-host mode has no login.** There is exactly one implicit account, and
> anyone who can reach the URL can use and administer the app. Keep it on
> your LAN, or put your own auth in front of it — see
> [Limitations](#limitations).

**Behind a reverse proxy?** The base compose file publishes port 9004
directly. For Traefik/Caddy/nginx, add a `docker-compose.override.yml`
(gitignored, picked up automatically by `docker compose up`; see
`docker-compose.override.example.yml` for a Traefik example) instead of
editing the base file, and set `BIND_ADDR=127.0.0.1` in `.env` so the port
is only reachable through the proxy. Restrict the proxy route too: a
source-IP allowlist on your home subnet (no password inside the LAN, 403
otherwise) or basic auth; the example file shows where the middleware goes.

**Data ownership (Docker).** The container runs as an unprivileged `node`
user (UID/GID 1000 by default) instead of root, so everything it writes
under the bind-mounted `./data` is owned by that UID/GID on the host. If
your host user isn't UID/GID 1000, set `APP_UID`/`APP_GID` (e.g. in `.env`)
to match `id -u`/`id -g` before building.

**Without Docker** (for development, against a Postgres you already have):

```bash
npm install
docker compose up -d postgres     # or point DATABASE_URL at your own
npm run dev
```

### Deploy on the maintainer's host (secrets)

`.env` is never committed in this repo — it is gitignored and lives on the
host with mode 600. On the maintainer's host the live file is kept
encrypted (sops + age) in the private service catalog repo, so a fresh
clone restores it instead of hand-copying `.env.example`:

```bash
~/dev/services/_maintenance/secrets/sops-secrets.sh decrypt scenekiln
cd ~/dev/services/scenekiln && docker compose up -d --build
```

Changing a value: edit the live `.env`, then
`~/dev/services/_maintenance/secrets/sops-secrets.sh encrypt scenekiln` and
commit the changed ciphertext in the catalog repo — that commit is the
change record. Credential rotation needs the owner's approval.

## Using it

1. **Create a campaign** and add the characters to its roster (name, a short
   description of how they look, and the player who runs them).
2. **Upload a party photo** (optional) so the scene images have the right
   faces in them.
3. **Start a session and hit Record.** Audio is captured in the browser and
   uploaded in chunks; each chunk is transcribed, analysed, and may produce a
   new TV image.
4. **Open the TV page** (`/campaign/:campaignId/session/:sessionId/tv`,
   linked from the admin app) on a second screen.

## Privacy and recording consent

Recording captures real people's voices. The browser tab streams live mic
audio to the server for every chunk; it is transcribed, analysed and (by
default) deleted right after processing succeeds
(`DELETE_AUDIO_AFTER_PROCESSING=true` — set `false` in `.env` to keep the raw
files for debugging). The transcript, scene analysis and any generated image
are kept regardless.

Getting consent from the people at the table before hitting Record is the
responsibility of whoever runs the session. Scenekiln asks you to confirm it
once per campaign and records that confirmation, but it has no opt-out flow
of its own. Full LLM request/response logging (`DEBUG_LLM_LOGGING=true`)
writes the entire transcript and player names to plaintext container logs;
leave it off outside active debugging.

## Limitations

- **No authentication by default.** Self-host mode (`DEPLOYMENT_MODE=self-host`,
  the default) has exactly one implicit account and no login screen — anyone
  who can reach the app's URL can use and administer it. That is fine for a
  LAN-only, single-owner deployment; do not expose it to the internet
  without your own auth layer in front.
- **Hosted (multi-account) mode is not ready.** `DEPLOYMENT_MODE=hosted`
  exists in the config, but public sign-up, billing and the hosted instance
  itself are not open yet. Until they are, self-hosting is the only way to
  run Scenekiln.
- **Self-host is designed for one owner/table.** Rate limits, spend caps and
  per-account campaign/session limits exist in the code for the hosted case
  but are exempted in self-host, which has exactly one permanent account.
- **The image and analysis quality is your model's.** Scenekiln decides
  *when* to draw a new picture; the drawing itself is done by the provider
  you configured. Every model id is configurable.

## Config

See [`.env.example`](./.env.example) — every variable is documented inline
there. The ones you are most likely to touch:

- `DND_HELPER_OPENROUTER_API_KEY` — required for image generation always, and
  for LLM/transcription by default.
- `PAID_CALLS_ENABLED` — the global kill switch for every billed provider
  call. `false` by default.
- `DEPLOYMENT_MODE` — `self-host` (default) or `hosted`. Leave it unset
  unless you are deliberately running the multi-account mode.
- `POSTGRES_USER` / `POSTGRES_PASSWORD` / `POSTGRES_DB` — required by
  `docker-compose.yml`, no fallback.
- `PUBLIC_APP_URL` — the public URL of your deployment. It is sent to
  OpenRouter as the `HTTP-Referer` attribution header (an identification
  header, not a secret).

To change a value that is not a live admin-panel setting, edit `.env` and
restart (`docker compose up -d --build` or `docker compose restart`).

## API documentation

Swagger UI is available at `/docs`, rendering the hand-written OpenAPI 3.0
document also served at `/openapi.json`. **That document is partial and can be
stale — it is not a registry of the API.** Measured on 2026-10-05 against the
current `main`: the spec describes 33 paths / 41 operations, while the app
registers 130 routes (union of both deployment modes); 12 documented operations
match no live route. Nothing fails when the two drift apart.

Treat the route code as the source of truth: `src/server/server.ts` plus the
per-feature route modules it mounts, and `src/server/security-route-registry.ts`
— the registry every live route must appear in, enforced in both directions by
`src/server/security-route-registry.test.ts`. Use Swagger for the endpoints it
does describe; read the route code for everything else.

## Testing

- `npm test` runs the full suite in the foreground with one testcontainers
  Postgres and one MinIO per run. Each DB-backed test file clones its own
  database from a migrated template (`src/testing/test-db.ts`). Never leave a
  background test run behind. See [docs/testing.md](./docs/testing.md).
- `npm run test:unit` — the subset of `npm test` that never touches Postgres
  (no `testing/test-db.js` import): no Docker/DB needed. Fast local iteration
  only; `npm test` is still the pre-commit/CI gate, since it is the only run
  that also covers DB-backed code paths.
- Quick loop while iterating (no Docker, no network):
  `npm run typecheck && npm run lint`.
- Coverage: `./scripts/test-local.sh test:coverage` runs the same suite under
  `c8` and writes an HTML report to `coverage/lcov-report/index.html` plus a
  by-area breakdown (`node scripts/coverage-by-area.mjs`). See
  [docs/coverage.md](./docs/coverage.md). CI runs only this (not `npm test`
  separately) — same tests, so a second uninstrumented pass is redundant.
- Smoke test: `./smoke_test.sh` — run after every deploy/redeploy; confirms
  the container is running and `/health` returns 200 against the real
  container.

**Measured timings.** Wall-clock on the development host (8-core Intel
i7-6700, Node 22+, warm `node_modules`), measured 2026-10-20 — indicative,
not a guarantee, and hardware-dependent:

| Command | Observed |
|---|---|
| `npm run typecheck` | ~18 s |
| `npm run lint` | ~27 s (0 errors, 14 warnings) |
| `npm run build` | ~32 s |
| `npm run test:unit` | ~72 s (579 tests: 574 pass, 5 skipped) |
| `npm test` | ~270 s (1088 tests, Docker-backed) |

`npm run test:unit` takes over a minute, not "a couple of seconds" — budget
real time for it and use `typecheck`+`lint` when you only need a
syntax/type signal. The full suite needs Docker and a few minutes.

## Development

```bash
npm install
npm run build      # tsc type-check + compile to dist/
npm test           # full suite (node:test via tsx), requires Postgres
npm run test:unit  # fast DB-free subset for local iteration
```

Run `npm run hooks:install` once per clone/worktree to enable the repo's git
hooks (`scripts/git-hooks/`): a `pre-push` check that blocks pushing to
`main` when `src/`, `public-src/` or `prompts/` changed without a matching
`CHANGELOG.md` entry (escape hatch: `[skip changelog]` in the commit message),
and a `pre-commit` hook that chains to the global gitleaks secret scan.

See [docs/architecture.md](./docs/architecture.md) for layout, the generation
pipeline, backups, and everything else past "get it running".
See [docs/development.md](./docs/development.md) for the operational facts:
canonical repo/remote, which checks are free, which commands make paid
provider calls, and the constraints the code enforces.
See [AGENTS.md](./AGENTS.md) for AI coding agent guidelines, commands, and
feature flag policies.

## Contributing

Contributions are welcome — see [CONTRIBUTING.md](./CONTRIBUTING.md). Every
pull request needs a signed [CLA](./CLA.md); the CLA Assistant bot prompts you
on your first PR. Participation is governed by the
[Code of Conduct](./CODE_OF_CONDUCT.md). Security issues go through the
private advisory channel described in [SECURITY.md](./SECURITY.md), not a
public issue.

## License

This project is **source-available**, licensed under the [Functional
Source License 1.1, ALv2 Future License](./LICENSE)
(FSL-1.1-Apache-2.0) — it is **not** open source in the OSI sense.

You may: freely download, read, study, modify, and self-host this software
for yourself or your team, using your own API keys.

You may not: offer this software (or a substantial part of its
functionality) to third parties as a hosted or managed service; remove or
work around its licensing mechanisms; or remove/obscure its copyright and
license notices.

**Each version converts to Apache License 2.0 two years after its
release** — the FSL's Grant of Future License clause, not something we
added on top. Older code becomes fully permissive on its own schedule; only
the most recent two years stay under the FSL terms above.

This summary does not replace the license text — see [LICENSE](./LICENSE)
for the governing terms, and [NOTICE](./NOTICE) for the third-party
components this project bundles. For commercial or hosted licensing, contact
the rights holder ([@Shiftuia](https://github.com/Shiftuia) on GitHub).
