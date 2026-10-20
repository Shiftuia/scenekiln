/**
 * ENFORCED frontend/backend type-contract gate — the compiler is the gate.
 *
 * `src/types.ts` (backend, canonical) and `public-src/src/lib/types.ts`
 * (frontend copy) are two copies of one wire contract. This file is
 * type-checked by `tsconfig.type-contract.json`, which `npm run typecheck`
 * runs, so drift fails the normal CI typecheck path instead of waiting for a
 * human to notice the "keep in sync by hand" note.
 *
 * Two relations are asserted per exported name (see type-contract/helpers.ts):
 *
 *   Exact<FE, BE>   — the frontend copy IS the backend type: identical key
 *                     sets and identical property types, nothing extra on
 *                     either side.
 *   Mirror<FE, BE>  — the frontend copy is a deliberate projection: every
 *                     property it declares must exist on the backend with an
 *                     identical type, so a backend-side rename, type change,
 *                     required/optional flip or nullability flip fails here.
 *                     Backend-only keys are allowed (that IS the projection).
 *                     Frontend-only keys must be passed explicitly with a
 *                     reason — an undeclared one means the UI reads a field
 *                     the server never sends.
 *
 * Both sides reject `any` on any compared property, so a field cannot pass by
 * widening; `unknown` fails the bidirectional comparison against a concrete
 * type on the other side. A missing export is an unresolved import, so
 * deleting a type on either side cannot pass silently. The frontend is always
 * the projection of the backend, never the reverse.
 */

import type * as Backend from "../src/types.js";
import type * as Frontend from "../public-src/src/lib/types.js";
import type { Exact, Expect, Mirror } from "./helpers.js";

// --- Exact contracts: the two copies are the same contract ------------------

/** Session lifecycle enum, sent verbatim. */
export type SessionStatus = Expect<Exact<Frontend.SessionStatus, Backend.SessionStatus>>;
/** Scene-image generation enum. */
export type ImageGenStatus = Expect<Exact<Frontend.ImageGenStatus, Backend.ImageGenStatus>>;
/** Recap lifecycle enum. */
export type RecapStatus = Expect<Exact<Frontend.RecapStatus, Backend.RecapStatus>>;
/** Which reference images a generated scene receives. */
export type ReferenceMode = Expect<Exact<Frontend.ReferenceMode, Backend.ReferenceMode>>;
/** How a reference image was produced. */
export type CharacterReferenceSource = Expect<Exact<Frontend.CharacterReferenceSource, Backend.CharacterReferenceSource>>;
/** Journey map theme choice — each side derives it from its own JOURNEY_THEMES const. */
export type JourneyTheme = Expect<Exact<Frontend.JourneyTheme, Backend.JourneyTheme>>;
/** Reference-image row as the roster/manage-samples UI receives it. */
export type CharacterReferenceImage = Expect<Exact<Frontend.CharacterReferenceImage, Backend.CharacterReferenceImage>>;
/** Server log line streamed to the session inspector. */
export type LogEntry = Expect<Exact<Frontend.LogEntry, Backend.LogEntry>>;
/** Per-character presence inside a scene state. */
export type ScenePresence = Expect<Exact<Frontend.ScenePresence, Backend.ScenePresence>>;
/** Scene state: location, description, who is present, notable visual elements. */
export type SceneState = Expect<Exact<Frontend.SceneState, Backend.SceneState>>;
/** Session list row — the UI reads all of it. */
export type SessionSummary = Expect<Exact<Frontend.SessionSummary, Backend.SessionSummary>>;
/** Live session snapshot. currentScene is spelled SceneState on the frontend and SceneAnalysis["current_scene"] on the backend; both resolve to the same type, so the spelling difference is not drift. */
export type SessionStateSnapshot = Expect<Exact<Frontend.SessionStateSnapshot, Backend.SessionStateSnapshot>>;

// --- Projections: the frontend deliberately reads a subset -------------------

/**
 * Roster entry as the UI consumes it. Backend-only on purpose: visualRevision /
 * visualReadyRevision (monotonic counters, prompt/cache internals), photoLocation
 * (only read when composing an image prompt) and referenceCropSource (always
 * "manual" now, kept so old campaign.json rows still parse).
 */
export type CampaignCharacter = Expect<Mirror<Frontend.CampaignCharacter, Backend.CampaignCharacter>>;
/** Campaign record. Backend-only: ownerId (tenant isolation, never rendered), campaignPhotoReferencePath (the resized derivative actually sent to the image model) and stylePrompt (legacy, migrated at read time). */
export type Campaign = Expect<Mirror<Frontend.Campaign, Backend.Campaign>>;
/** Campaign list row — ownerId is not part of what the list renders. */
export type CampaignSummary = Expect<Mirror<Frontend.CampaignSummary, Backend.CampaignSummary>>;
/** Chunk record. Backend-only: audioPath, transcriptPath, outOfCredits, the recapCaption* trio, offTopic and speakerAttribution — persisted pipeline/bookkeeping the UI never reads. */
export type ChunkRecord = Expect<Mirror<Frontend.ChunkRecord, Backend.ChunkRecord>>;
/** Chunk analysis. Backend-only: story, character_actions, visual, recapCaption, models, in_game — pipeline-internal. */
export type SceneAnalysis = Expect<Mirror<Frontend.SceneAnalysis, Backend.SceneAnalysis>>;
/**
 * Settings. transcriptionProvider is backend-only in this contract (the
 * settings UI surfaces llmProvider only). paidCallsEnabled, deploymentMode,
 * analyticsAvailable, posthogKey and posthogHost are frontend-only on
 * purpose: the server merges them into the /api/settings response from
 * config (src/index.ts getSettings) instead of from the GlobalSettings shape.
 */
export type GlobalSettings = Expect<
  Mirror<Frontend.GlobalSettings, Backend.GlobalSettings, ["paidCallsEnabled", "deploymentMode", "analyticsAvailable", "posthogKey", "posthogHost"]>
>;
/** GET /api/edition response — the two copies are identical, unlike GlobalSettings above which the server merges from config at the /api/settings seam. */
export type EditionInfo = Expect<Exact<Frontend.EditionInfo, Backend.EditionInfo>>;