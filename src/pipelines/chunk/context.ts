import { chunkIdForIndex, type SessionManager } from "../../session/session-manager.js";
import type { StoryLog } from "./story.stage.js";

export interface ChunkContext {
  /** Same-session predecessor's transcript, trimmed to a line/sentence boundary and capped at `tailChars` — never mid-word. Undefined for the first chunk, a disabled feature, a predecessor with no transcript yet (or none at all). */
  previousTranscriptTail?: string;
  /** The predecessor chunk's own story log, when it has one — same value story.stage.ts's "PREVIOUS CHUNK STORY" field carried before the pipeline refactor, now sourced from here instead of story.stage.ts's caller re-deriving it. */
  previousStory?: StoryLog;
}

export interface ChunkContextSettings {
  enabled: boolean;
  /** Max characters of the predecessor's transcript kept in previousTranscriptTail. */
  tailChars: number;
}

/**
 * Same-session predecessor context for one chunk, keyed by (session,
 * chunkIndex) — the single source every chunk-pipeline stage that wants
 * "what did the previous chunk say/decide" reads from (ADR 0002 — "stages
 * borrow context from here, none of them go back to the DB/files
 * themselves"). A missing predecessor (first chunk, or one still mid-
 * processing / failed with nothing persisted yet) yields an empty context
 * rather than waiting or throwing — the caller proceeds with whatever is
 * actually on record right now.
 */
export function buildChunkContext(session: SessionManager, chunkIndex: number, settings: ChunkContextSettings): ChunkContext {
  if (!settings.enabled || chunkIndex <= 0) return {};
  const previous = session.getChunk(chunkIdForIndex(chunkIndex - 1));
  if (!previous) return {};
  return {
    previousTranscriptTail: previous.transcript ? tailAtBoundary(previous.transcript, settings.tailChars) : undefined,
    previousStory: previous.analysis?.story,
  };
}

/**
 * Last `maxChars` characters of `text`, backed off to the nearest preceding
 * line break (diarized transcripts are one line per turn) or sentence-ending
 * punctuation so the tail never starts mid-word or mid-sentence. Falls back
 * to the raw window when neither boundary appears in it (one very long
 * unbroken line).
 */
function tailAtBoundary(text: string, maxChars: number): string | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  if (trimmed.length <= maxChars) return trimmed;
  const window = trimmed.slice(trimmed.length - maxChars);
  const lineBreak = window.indexOf("\n");
  if (lineBreak >= 0 && lineBreak < window.length - 1) return window.slice(lineBreak + 1).trim();
  const sentenceEnd = window.search(/[.!?]\s+/);
  if (sentenceEnd >= 0 && sentenceEnd + 2 < window.length) return window.slice(sentenceEnd + 2).trim();
  return window.trim();
}
