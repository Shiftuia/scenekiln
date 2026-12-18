# AGENTS.md

Instructions and guidelines for AI coding agents working on scenekiln.

## Project Overview & Structure

scenekiln is a local/hosted D&D session "atmosphere" and knowledge pipeline (audio recording, transcription, scene analysis, image generation, session recap, and knowledge extraction).

Key directories:
- `src/index.ts` — Server entry point and composition root.
- `src/server/` — Express app (`server.ts`), route modules in `src/server/routes/`.
- `src/pipeline/` — Session recording, audio processing, analysis, image generation pipelines.
- `src/facts/` — Legacy knowledge graph and entity cards extraction code.
- `src/knowledge/` — Knowledge layer v2 (ADR 0003): notes extraction (`notes/`), campaign core (`core/`), indexing & embeddings (`indexing.ts`, `embeddings.ts`), hybrid retrieval (`retrieve.ts`), Q&A (`qa.ts`), and offline evaluation harness (`eval-harness.ts`, `scripts/eval/knowledge-v2.ts`).
- `src/billing/` & `src/costs/` — Spend guard, pricing, and ledger operations.
- `public-src/` — React SPA frontend source (Vite + Tailwind CSS).
- `public/` — Built static assets (including `public/app/`).
- `migrations/` — Idempotent PostgreSQL schema migrations (numbered SQL files).
- `docs/adr/` — Architecture Decision Records (e.g. ADR 0001, ADR 0002, ADR 0003).

## Developer Commands

Run commands from the repository root:
- Install: `npm install`
- Typecheck: `npm run typecheck` (`tsc --noEmit` across `src/` and `public-src/`)
- Lint: `npm run lint` (`eslint src public-src`)
- Build: `npm run build` (tsc compile + frontend Vite build)
- Build Docker: `docker compose build` or `docker build .`
- Test (DB-free unit tests): `npm run test:unit`
- Test (Targeted single file): `node scripts/run-targeted.mjs <test-file-path>`
- Test (Full suite): `npm test` (requires Docker running for testcontainers Postgres + MinIO)
- Build session notes: `node dist/scripts/notes-build.js <campaignId> <sessionId> [--force] [--dry-run]`
- Eval knowledge v2: `tsx scripts/eval/knowledge-v2.ts [--dry-run]` (or `node dist/scripts/eval/knowledge-v2.js`)

**Offline Network Guard**: Tests run with `./src/testing/offline-network-guard.ts` imported. Any attempt by a test to make real external outbound network calls fails immediately.

## Core Rules & Constraints

1. **Money & Paid Operations**: Paid external LLM/image provider calls must go through `openPaidOperation` and the billing ledger (`generation_costs`, `spend_reservations`). Never make paid provider calls in automated tests or when `paidCallsEnabled` is false.
2. **Routes & Snapshots**: Every new or changed route must be registered in `src/server/security-route-registry.ts` and verified against `src/server/route-table.snapshot.txt`. Snapshot tests enforce byte-for-byte fidelity.
3. **Database Migrations**: Migrations in `migrations/` are strictly additive and idempotent (`IF NOT EXISTS`, safe defaults). Never edit past applied migrations.
4. **UI Localization**: The user interface is strictly in English. All UI strings, labels, and error messages must be English.
5. **No Unauthorized Deployment**: Agents do not deploy to production or external environments. Deployment occurs solely on direct human owner command.
6. **Commits & Changelog**: Use Conventional Commits format. Every change touching `src/`, `public-src/`, or `prompts/` requires an entry in `CHANGELOG.md` under `[Unreleased]` (or `[skip changelog]` in the commit message).
7. **Publish hygiene**: Everything tracked is English: code, comments, docs, prompts, fixtures, commit-facing files. Intentional Russian support (e.g. `ru` rollcall templates, yo/ye folding of Russian text) lives only in files listed, each with a reason, in `src/testing/publish-hygiene-waivers.ts`; `src/testing/publish-hygiene.test.ts` fails on any other Cyrillic, home-network host/IP, or unshippable path (local data, env files, audio, build output). Fixtures use the synthetic cast of "The Lantern Road", never real players or campaigns. Before making the repo public run `npm run audit:publish -- --history` (needs `gitleaks` on PATH) and read the report.

## Feature Flags and Disabled Features

| Flag | Default | What it Gates | Status / Notes |
|---|---|---|---|
| `knowledgeGraphEnabled` | `false` | Fact graph extraction, graph routes (`/api/campaigns/:id/graph/*`), UI graph canvas & QA panel | **OFF since 2026-10-08**. Chunk-by-chunk story→map→reduce lost ~¾ of relations at the story step; evaluations gave 15–21% correct GM answers vs 41–47% for whole-session notes at ~6× the cost. See [ADR 0003](docs/adr/0003-knowledge-layer-v2.md). **Do not tune or extend story→map→reduce / graph-ask; new knowledge work goes into v2 (ADR 0003)**. Code is kept until v2 has run on two real sessions. |
| `knowledgeCardsEnabled` | `true` | Entity cards roster extraction and cards UI panel | Active. Extracts entity character/location/item cards from sessions. |
| `knowledgeNotesEnabled` | `false` | Knowledge layer v2 (ADR 0003): session notes extraction, chunk indexing, and Q&A route (`/api/campaigns/:id/knowledge/ask`) | Active when enabled. Extracts whole-session notes (entities, relations, threads, route) with verbatim quotes, maintains retrieval chunks, and powers knowledge Q&A. |
| `paidCallsEnabled` | `false` | Outbound paid LLM and image provider API requests | Kill switch; blocks external provider calls when disabled. |
| `imageMotionEnabled` | `true` | Ken Burns pan/zoom animation on TV view images | Display preference. |
| `focalCapEnabled` | `false` | Limits detected faces per generated frame | Composition preference. |
| `testMode` | `false` | Uses cheaper test-mode models for pipeline stages | Testing aid; displays banner in UI. |
