import type pg from "pg";
import { foldLabel } from "../facts/extraction.js";
import type { SceneAnalysis } from "../types.js";
import type { StoryLog } from "../pipelines/chunk/story.stage.js";

/** Closed vocabulary for the icon shown on a route leg — see docs/architecture.md Journey section. */
export const JOURNEY_EVENT_KINDS = ["fight", "danger", "meeting", "discovery", "other"] as const;
export type JourneyEventKind = (typeof JOURNEY_EVENT_KINDS)[number];

export interface JourneyStop {
  id: string;
  name: string;
  imageUrl?: string;
  summary?: string;
  firstVisitAt: string;
  lastVisitAt: string;
  visitCount: number;
}

export interface JourneyLeg {
  id: string;
  fromStopId: string;
  toStopId: string;
  eventKind: JourneyEventKind;
  summary?: string;
  chunkCount: number;
  occurredAt: string;
}

export interface JourneySessionMark {
  sessionId: string;
  name?: string;
  occurredAt: string;
}

export interface Journey {
  stops: JourneyStop[];
  legs: JourneyLeg[];
  sessionMarks: JourneySessionMark[];
  current?: string;
}

interface ChunkRow {
  status: string;
  off_topic: boolean | null;
  skip_reason: string | null;
  analysis: SceneAnalysis | null;
  image_key: string | null;
  started_at: string;
}

interface SessionRow {
  id: number;
  slug: string;
  name: string | null;
  created_at: string;
}

interface ChunkEntry {
  sessionSlug: string;
  startedAt: string;
  isFull: boolean;
  location: string;
  summary?: string;
  imageKey?: string;
  events: StoryLog["events"];
}

/** StoryLog.events[].kind (a closed vocabulary already produced by the story stage) mapped onto the route's own closed icon set — never string-matched against free text (fact-extraction-analysis.md-style rule: classify from structured fields or fall back to "other", never guess from keywords). */
const EVENT_KIND_PRIORITY: JourneyEventKind[] = ["fight", "danger", "meeting", "discovery", "other"];
function mapStoryEventKind(kind: StoryLog["events"][number]["kind"]): JourneyEventKind {
  switch (kind) {
    case "fought": return "fight";
    case "met": return "meeting";
    case "gave": case "got": case "learned": return "discovery";
    // moved / agreed / present / other — all fall through to "other", listed
    // explicitly so adding a StoryLog kind fails this switch instead of
    // silently landing in the fallback.
    case "moved": case "agreed": case "present": case "other": return "other";
    default: return "other";
  }
}

function bestEventKind(events: StoryLog["events"]): JourneyEventKind {
  let best: JourneyEventKind = "other";
  for (const event of events) {
    const mapped = mapStoryEventKind(event.kind);
    if (EVENT_KIND_PRIORITY.indexOf(mapped) < EVENT_KIND_PRIORITY.indexOf(best)) best = mapped;
  }
  return best;
}

/** A run counts as a stop when it has real content: at least one non-skipped, non-off-topic chunk, or at least one story event even from an otherwise-skipped chunk. Otherwise it's folded into the surrounding leg (a passed-through location with nothing to show for it). */
function runQualifiesAsStop(run: ChunkEntry[]): boolean {
  return run.some((c) => c.isFull) || run.some((c) => c.events.length > 0);
}

/** Constructs a clean media URL for an image key, avoiding redundant slashes or double-prefixes. */
export function toMediaUrl(imageKey?: string | null): string | undefined {
  if (!imageKey) return undefined;
  const trimmed = imageKey.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith("http://") || trimmed.startsWith("https://") || trimmed.startsWith("data:")) {
    return trimmed;
  }
  const clean = trimmed.replace(/^\/+/, "");
  if (clean.startsWith("media/")) {
    return `/${clean}`;
  }
  return `/media/${clean}`;
}

/**
 * Deterministic pure computation (no DB) — chunks already in chronological
 * order, campaign-scoped and soft-deleted-session-filtered by the caller.
 * See docs/architecture.md's Journey section for the stop/leg/significance
 * rules this implements.
 */
export function buildJourneyFromChunks(chunks: ChunkEntry[], sessions: JourneySessionMark[]): Journey {
  const stops = new Map<string, JourneyStop>();
  const legs: JourneyLeg[] = [];
  let pendingLeg: ChunkEntry[] = [];
  let previousStopId: string | undefined;
  let legIndex = 0;

  const flushLeg = (toStopId: string) => {
    if (!previousStopId) { pendingLeg = []; return; }
    // Even with zero transit chunks in between (two stops recorded back to
    // back), still record a leg so the map stays connected — "other"/no
    // summary rather than silently dropping the edge.
    const eventKind = bestEventKind(pendingLeg.flatMap((c) => c.events));
    const summaries = pendingLeg.map((c) => c.summary).filter((s): s is string => !!s?.trim());
    legs.push({
      id: `leg-${legIndex++}`,
      fromStopId: previousStopId,
      toStopId,
      eventKind,
      summary: summaries.length ? summaries[summaries.length - 1] : "Not enough data about what happened along the way.",
      chunkCount: pendingLeg.length,
      occurredAt: pendingLeg[0]?.startedAt ?? stops.get(toStopId)!.lastVisitAt,
    });
    pendingLeg = [];
  };

  // Group consecutive chunks by effective key: folded location, or a shared
  // transit marker for chunks with no location at all.
  let i = 0;
  while (i < chunks.length) {
    const key = chunks[i].location ? foldLabel(chunks[i].location) : null;
    let j = i;
    while (j < chunks.length && (chunks[j].location ? foldLabel(chunks[j].location) : null) === key) j++;
    const run = chunks.slice(i, j);
    i = j;

    if (key && runQualifiesAsStop(run)) {
      const existing = stops.get(key);
      const lastFull = [...run].reverse().find((c) => c.summary?.trim());
      const lastImage = [...run].reverse().find((c) => c.imageKey && c.imageKey.trim().length > 0);
      const displayName = run[run.length - 1].location.trim();
      const imageUrl = toMediaUrl(lastImage?.imageKey) ?? existing?.imageUrl;
      const stop: JourneyStop = existing
        ? { ...existing, name: displayName, lastVisitAt: run[run.length - 1].startedAt, visitCount: existing.visitCount + 1, summary: lastFull?.summary ?? existing.summary, imageUrl }
        : { id: key, name: displayName, firstVisitAt: run[0].startedAt, lastVisitAt: run[run.length - 1].startedAt, visitCount: 1, summary: lastFull?.summary, imageUrl };
      stops.set(key, stop);
      flushLeg(key);
      previousStopId = key;
    } else {
      pendingLeg.push(...run);
    }
  }

  return {
    stops: [...stops.values()].sort((a, b) => a.firstVisitAt.localeCompare(b.firstVisitAt)),
    legs,
    sessionMarks: sessions,
    current: previousStopId,
  };
}

/** Reads a campaign's own chunks/sessions and computes its Journey (read-only; never mutates). Excludes soft-deleted sessions and any session outside this campaign. */
export async function buildJourney(pool: pg.Pool, campaignId: string): Promise<Journey> {
  const sessionsRes = await pool.query<SessionRow>(
    `SELECT id, slug, name, created_at FROM game_sessions WHERE campaign_id = $1 AND deleted_at IS NULL ORDER BY created_at ASC, id ASC`,
    [campaignId],
  );
  const chunks: ChunkEntry[] = [];
  const sessionMarks: JourneySessionMark[] = [];
  for (const session of sessionsRes.rows) {
    sessionMarks.push({ sessionId: session.slug, name: session.name ?? undefined, occurredAt: new Date(session.created_at).toISOString() });
    const chunksRes = await pool.query<ChunkRow>(
      `SELECT status, off_topic, skip_reason, analysis, image_key, started_at FROM chunks WHERE session_id = $1 ORDER BY index ASC`,
      [session.id],
    );
    for (const row of chunksRes.rows) {
      chunks.push({
        sessionSlug: session.slug,
        startedAt: new Date(row.started_at).toISOString(),
        isFull: row.status === "DONE" && !row.skip_reason && !row.off_topic,
        location: row.analysis?.current_scene?.location?.trim() ?? "",
        summary: row.analysis?.summary,
        imageKey: row.image_key?.trim() || undefined,
        events: row.analysis?.story?.events ?? [],
      });
    }
  }
  return buildJourneyFromChunks(chunks, sessionMarks);
}

