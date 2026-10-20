# Test coverage

Coverage is measured, not enforced — no CI gate fails on a percentage. It
exists so you can see which code paths the test suite actually exercises.

## Running locally

```
scripts/test-local.sh test:coverage
```

This spins up the same ephemeral Postgres container as `scripts/test-local.sh
test` (the default `npm test` target), runs the full `node:test` suite under
`c8` (V8-native coverage, via the `c8` npm package — no code transformation,
works directly with `tsx`), and writes reports to `coverage/`:

- `coverage/coverage-summary.json` — machine-readable, consumed by
  `scripts/coverage-by-area.mjs`.
- `coverage/lcov-report/index.html` — open this in a browser for line-by-line
  coverage per file.
- `coverage/lcov.info` — standard lcov, for editor/IDE coverage gutters.
- stdout also prints a `text-summary`.

`coverage/` is gitignored; regenerate it locally or download the CI artifact
below.

## What's counted

All of `src/` (server, pipeline, business logic) and the frontend logic in
`public-src/src/` (hooks, `lib/`, pure graph/render helpers, `recap-playback`,
etc. — not just its 3 test files). Excluded: `*.test.ts`, `src/testing/`,
`scripts/`, the built/checked-in `public/app/` bundle, and `.d.ts` files.

`npm test` runs both `src/**/*.test.ts` and `public-src/src/**/*.test.ts` — the
latter existed before this change but were never wired into the default test
run.

## Area breakdown

```
node scripts/coverage-by-area.mjs
```

Reads `coverage/coverage-summary.json` (must exist — run `test:coverage`
first) and groups files into product areas (recording/sessions, transcription,
image generation, facts graph, recap/TTS, billing, auth, privacy, server,
frontend), printing lines/branches/functions % per area plus its 5
worst-covered files. Area buckets are regex path prefixes defined in the
script's `AREAS` array — update them if `src/` or `public-src/src/` gets
reorganized.

## CI

`.github/workflows/ci.yml` runs `npm run test:coverage` after `npm test`
(coverage is a report, not a second/different test run) and:

- tees the `text-summary` reporter output into the job's step summary,
- appends the by-area breakdown from `scripts/coverage-by-area.mjs`,
- uploads `coverage/lcov-report/` as a build artifact named `coverage-html`.

No coverage threshold fails the build. Download the artifact from the run's
Summary page to browse the HTML report.
