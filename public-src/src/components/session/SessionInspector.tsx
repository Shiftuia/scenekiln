import { useEffect, useMemo, useRef, useState } from "react";
import { Maximize2 } from "lucide-react";
import { Panel, Section, ImageViewer, Banner, Button } from "../ui/index.js";
import { getJson } from "../../lib/api.js";
import type { SessionSummary } from "../../lib/types.js";

interface InspectorChunk {
  id?: string;
  chunkId?: string;
  status?: string;
  error?: string;
  reason?: string;
  imageUrl?: string;
  offTopic?: boolean;
}

type ChunkDetail = Record<string, unknown>;

function segmentNumber(id: string): string {
  return String(Number(id.match(/\d+/)?.[0] ?? id));
}

function detailText(detail: ChunkDetail): string | null {
  for (const key of ["transcript", "text", "content"]) {
    if (typeof detail[key] === "string") return detail[key];
  }
  return null;
}

function detailReason(detail: ChunkDetail): string | null {
  const analysis = detail.analysis;
  if (analysis && typeof analysis === "object" && "reason" in analysis && typeof analysis.reason === "string") return analysis.reason;
  return typeof detail.reason === "string" ? detail.reason : null;
}

function detailImageUrl(detail: ChunkDetail): string | null {
  if (typeof detail.imageUrl === "string") return detail.imageUrl;
  const visual = detail.visual;
  return visual && typeof visual === "object" && "imageUrl" in visual && typeof visual.imageUrl === "string" ? visual.imageUrl : null;
}

/** "seedream-5-0-lite · Cinematic · 26.09 21:44" style summary line from images.imageMeta (migration 0035) — undefined until a passport row exists for this chunk. */
function detailImageMetaLine(detail: ChunkDetail): string | null {
  const meta = detail.imageMeta;
  if (!meta || typeof meta !== "object") return null;
  const m = meta as { model?: string; stylePresetId?: string; createdAt?: string };
  const parts = [m.model, m.stylePresetId, m.createdAt ? new Date(m.createdAt).toLocaleString() : undefined].filter(Boolean);
  return parts.length ? parts.join(" · ") : null;
}

/** Read-only browser for a past session's segments, independent of the active session. Only opened for a non-active (i.e. already-ended) session — SessionList's "View" button is hidden for the active row. */
export function SessionInspector({
  campaignId,
  session,
  initialChunkId,
  recordingBusy,
  onContinue,
}: {
  campaignId: string;
  session: SessionSummary;
  initialChunkId?: string | null;
  recordingBusy: boolean;
  onContinue: (id: string) => void;
}) {
  const [chunks, setChunks] = useState<InspectorChunk[] | null>(null);
  const [selected, setSelected] = useState<string | null>(initialChunkId ?? null);
  const [detail, setDetail] = useState<ChunkDetail | null>(null);
  const [viewerIndex, setViewerIndex] = useState<number | null>(null);
  const request = useRef(0);

  useEffect(() => {
    request.current++;
    setChunks(null);
    setSelected(initialChunkId ?? null);
    setDetail(null);
    setViewerIndex(null);
    getJson<{ chunks?: InspectorChunk[] } | InspectorChunk[]>(`/api/campaigns/${encodeURIComponent(campaignId)}/sessions/${encodeURIComponent(session.id)}/chunks`)
      .then((data) => {
        const loadedChunks = (Array.isArray(data) ? data : data.chunks) || [];
        setChunks(loadedChunks);
        if (initialChunkId) {
          const matching = loadedChunks.find((c) => (c.id || c.chunkId) === initialChunkId);
          if (matching) void selectChunk(matching);
        }
      })
      .catch(() => setChunks([]));
  }, [campaignId, session.id, initialChunkId]);

  const imageChunks = useMemo(() => (chunks || []).filter((c): c is InspectorChunk & { imageUrl: string } => !!c.imageUrl), [chunks]);
  const imageUrls = useMemo(() => imageChunks.map((c) => c.imageUrl), [imageChunks]);

  async function selectChunk(chunk: InspectorChunk) {
    const id = chunk.id || chunk.chunkId!;
    const reqId = ++request.current;
    setSelected(id);
    setDetail(null);
    const data = await getJson<ChunkDetail>(`/api/campaigns/${encodeURIComponent(campaignId)}/sessions/${encodeURIComponent(session.id)}/chunks/${encodeURIComponent(id)}`);
    if (reqId !== request.current) return;
    setDetail(data);
  }

  const transcript = detail ? detailText(detail) : null;
  const reason = detail ? detailReason(detail) : null;
  const imageUrl = detail ? detailImageUrl(detail) : null;
  const imageMetaLine = detail ? detailImageMetaLine(detail) : null;

  return (
    <Section title="Session inspector" defaultOpen>
      <p className="mb-2 text-xs text-text-faint">Viewing {session.name || "an untitled session"}. Read-only — does not change the active session.</p>
      <Banner tone="info" className="mb-2">
        <span className="flex flex-wrap items-center gap-3">
          <span>Session ended</span>
          <Button
            variant="secondary"
            disabled={recordingBusy}
            onClick={() => {
              if (!window.confirm(`Continue session ${session.sequenceNumber}? The recording will be appended to the end of this session.`)) return;
              onContinue(session.id);
            }}
          >
            Continue
          </Button>
        </span>
      </Banner>
      {chunks === null ? (
        <p className="text-sm text-text-faint">Loading…</p>
      ) : chunks.length === 0 ? (
        <p className="text-sm text-text-faint">This session has no segments yet.</p>
      ) : (
        <div className="flex flex-wrap gap-1.5">
          {chunks.map((chunk) => {
            const id = chunk.id || chunk.chunkId!;
            return (
              <button
                key={id}
                type="button"
                onClick={() => void selectChunk(chunk)}
                title={chunk.error || (chunk.reason ? (chunk.reason.startsWith("skipped:") ? chunk.reason : `No new scene image: ${chunk.reason}`) : chunk.status)}
                className={`rounded-md px-2 py-1 text-xs ${
                  chunk.status === "DONE" ? "bg-state-success/15 text-state-success" : chunk.status === "FAILED" ? "bg-state-error/15 text-state-error" : "bg-surface-3 text-text-muted"
                }`}
              >
                Segment {segmentNumber(id)}{chunk.imageUrl ? " 🖼" : ""}{chunk.offTopic ? " · off-topic" : ""}
              </button>
            );
          })}
        </div>
      )}
      {imageChunks.length > 0 && (
        <div className="mt-3 flex flex-wrap gap-2">
          {imageChunks.map((chunk, index) => (
            <button
              key={chunk.id || chunk.chunkId}
              type="button"
              onClick={() => setViewerIndex(index)}
              className="group relative h-16 w-16 shrink-0 overflow-hidden rounded-md border border-surface-5"
            >
              <img src={chunk.imageUrl} alt={`Segment ${segmentNumber(chunk.id || chunk.chunkId!)} scene`} className="h-full w-full object-cover" />
              <span className="absolute inset-0 flex items-center justify-center bg-ink-950/0 opacity-0 transition-opacity group-hover:bg-ink-950/40 group-hover:opacity-100">
                <Maximize2 className="h-4 w-4 text-text-primary" />
              </span>
            </button>
          ))}
        </div>
      )}
      {selected && (
        <Panel className="mt-3 space-y-3 p-3">
          {detail === null ? <p className="text-sm text-text-faint">Loading segment…</p> : (
            <>
              {imageUrl && <img src={imageUrl} alt={`Segment ${segmentNumber(selected)} scene`} className="max-h-[60vh] w-full rounded-md border border-surface-5 bg-surface-0 object-contain" />}
              {imageMetaLine && <p className="text-xs text-text-faint">{imageMetaLine}</p>}
              {reason && <p className="text-sm text-text-muted"><strong className="text-text-primary">Why this scene image changed:</strong> {reason}</p>}
              {transcript && <p className="whitespace-pre-wrap break-words text-sm leading-relaxed text-text-primary">{transcript}</p>}
              <details>
                <summary className="cursor-pointer text-xs text-text-muted">Raw data</summary>
                <pre className="mt-2 max-h-72 overflow-auto whitespace-pre-wrap break-words font-mono text-xs leading-relaxed text-text-muted">{JSON.stringify(detail, null, 2)}</pre>
              </details>
            </>
          )}
        </Panel>
      )}
      {viewerIndex !== null && (
        <ImageViewer
          images={imageUrls}
          index={viewerIndex}
          open={viewerIndex !== null}
          onClose={() => setViewerIndex(null)}
          onIndexChange={setViewerIndex}
          alt={`Session ${session.name || session.id} scene`}
        />
      )}
    </Section>
  );
}
