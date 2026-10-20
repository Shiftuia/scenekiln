# Frontend Test Architecture & Guide

This document describes the structure, execution model, and testing conventions for the frontend codebase (`public-src/src`).

## Three-Layer Testing Model

The frontend test suite is structured into three complementary layers with zero paid provider calls and strict offline isolation:

### Layer 1: Pure Logic Unit Tests (`node:test`)
- **Execution:** Pure Node.js runner (`node:test`), lightning fast, no DOM/JSDOM required.
- **Scope:**
  - **Graph layout:** Deterministic coordinates, dagre hierarchical layout, d3-force organic layout, `focusId` calculation (`hovered ?? selected`), label bounding box scaling, humanized label names, superseded edge pruning (`latestEdges`), filtering of incidental and hidden entity types (`public-src/src/components/facts/graph-layout.test.ts`).
  - **Transport & session state:** Status badge calculations (`sessionLabel`), control button availability (`transportAvailability`), stale indicator threshold (>30s), exponential upload retry backoff (5s–40s) (`public-src/src/components/session/session-transport-logic.test.ts`).
  - **Render loop protection:** Character editor dirty tracking (`isCharacterDirty`) and stable `Set` reference updates (`updateDirtyIds`) preventing infinite re-render cascades (~60,000 renders/s) (`public-src/src/components/settings/party/character-dirty.test.ts`).
  - **Routing & confirmation logic:** Legacy deep link hash normalization (`redirectLegacyHash`), active campaign resolution (`resolveCurrentCampaignId`), case-insensitive `isDeleteConfirmed` validation (`public-src/src/lib/app-routing.test.ts`).
  - **Recap playback:** Frame persistence across audio drops, silent slides, and boundary conditions (`public-src/src/lib/recap-playback.test.ts`).

### Layer 2: Component Unit Tests (React Testing Library + JSDOM)
- **Execution:** `node:test` running in JSDOM simulated browser environment with React Testing Library (`@testing-library/react`).
- **Scope:**
  - **DetailPanel:** Edge connection click navigates to target node on canvas, superseded revisions collapsed in `<details>` history (`DetailPanel.test.ts`).
  - **CampaignSelector:** Empty state prompt, option labels with character counts, trimmed inline creation form (`CampaignSelector.test.ts`).
  - **ConsentDialog:** Closes only after server 200, handles retries on server error (`ConsentDialog.test.ts`).
  - **SessionList:** Recap button eligibility, custom and fallback `recapIneligibleReason`, disabled state during active recording (`SessionList.test.ts`).
  - **AccountPrivacyCard:** GDPR account export request, delete button disabled until typing "delete" (case-insensitive with trimming), server alert rendering (`AccountPrivacyCard.test.ts`).
  - **AppearanceRosterCard & CharacterEditor:** Character tab switching, `unsaved` dirty badges per tab, required name and description validation, reference photo upload preview and rollback on failure (`AppearanceRosterCard.test.ts`, `CharacterEditor.test.tsx`).
  - **ModelSettingsCard:** Setting form modification, success confirmation, and error reporting (`ModelSettingsCard.test.ts`).

### Layer 3: End-to-End Tests (Playwright E2E)
- **Execution:** Playwright running headless Chromium with loopback test server (`src/server/frontend-e2e.test.ts`).
- **Isolation:** Runs strictly offline with `--use-fake-ui-for-media-stream` and `--use-fake-device-for-media-stream`, container network guards, and deterministic mock providers.
- **Scenarios covered:**
  1. Full navigation across all application tabs (`/app/session`, `/app/facts`, `/app/journey`, `/app/settings`).
  2. Fact graph node selection -> `DetailPanel` opening -> connection click -> seamless node transition.
  3. Live session recording with fake microphone -> chunk cutting via transport bar -> chunk upload and appearance in session list -> clean stop.
  4. Mobile 375px viewport (iPhone SE) responsive check ensuring no horizontal scrollbar on any route (`scrollWidth <= clientWidth`).
  5. Account deletion with typed confirmation ("delete" / "DELETE") and server alert response.

---

## Test Commands

All test runners respect `--test-concurrency=2` and stay within the 7GB RAM limit:

- **Run all unit & component tests:**
  ```bash
  npm test
  ```
- **Run Playwright E2E tests:**
  ```bash
  npm run test:e2e
  ```
- **Run test coverage report:**
  ```bash
  npm run test:coverage
  node scripts/coverage-by-area.mjs
  ```
- **Build frontend UI assets:**
  ```bash
  npm run ui:build
  ```

---

## Mutation Testing Discipline

Per the engineering guidelines in `meaningful-tests.md`:
- Every test must verify actual behavior and contracts, not superficial markup snapshots.
- When adding or changing tests, a mutation verification step must be performed: introduce an intentional regression into the production code, verify that the test fails loudly with an informative assertion error, and then revert the mutation.
