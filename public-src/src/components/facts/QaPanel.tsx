import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { Sparkles } from "lucide-react";
import { Button, Panel, Textarea } from "../ui/index.js";
import { askCampaignGraph } from "../../hooks/useCampaignGraph.js";
import type { CampaignGraph } from "../../lib/types.js";

interface QaPanelProps {
  campaignId: string;
  graph: CampaignGraph;
  paidCallsEnabled: boolean;
}

/** Splits an answer on any known session id and turns it into a deep link into the Session tab (task 5 point 8). */
function renderAnswerWithLinks(answer: string, sessionIds: string[], campaignId: string, navigate: (to: string) => void) {
  if (sessionIds.length === 0) return answer;
  const pattern = new RegExp(`(${sessionIds.map((id) => id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})`, "g");
  return answer.split(pattern).map((part, i) =>
    sessionIds.includes(part) ? (
      <button
        key={i}
        className="text-accent-strong underline decoration-dotted hover:text-accent"
        onClick={() => navigate(`/session?campaign=${encodeURIComponent(campaignId)}&session=${encodeURIComponent(part)}`)}
      >
        {part}
      </button>
    ) : (
      <span key={i}>{part}</span>
    ),
  );
}

/** Free-text Q&A over the campaign fact graph, redesigned but functionally ported from public/graph/app.js's ask form. */
export function QaPanel({ campaignId, graph, paidCallsEnabled }: QaPanelProps) {
  const navigate = useNavigate();
  const [question, setQuestion] = useState("");
  const [answer, setAnswer] = useState<string | null>(null);
  const [costUsd, setCostUsd] = useState<number | null>(null);
  const [asking, setAsking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const sessionIds = [...new Set(graph.edges.map((e) => e.sessionId))];

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    const trimmed = question.trim();
    if (!trimmed || asking || !paidCallsEnabled) return;
    setAsking(true);
    setError(null);
    setAnswer(null);
    setCostUsd(null);
    try {
      const res = await askCampaignGraph(campaignId, trimmed);
      setAnswer(res.answer);
      setCostUsd(res.costUsd);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setAsking(false);
    }
  }

  return (
    <Panel className="mx-auto max-w-3xl p-4">
      <h3 className="flex items-center gap-2 font-display text-lg text-text-primary">
        <Sparkles className="h-4 w-4 text-accent-strong" /> Ask the graph
      </h3>
      <form onSubmit={submit} className="mt-2 flex flex-col gap-2 sm:flex-row">
        <Textarea
          value={question}
          onChange={(e) => setQuestion(e.target.value)}
          placeholder="e.g. who did Mira fight at the battle of Silver Orchard?"
          rows={1}
          className="flex-1 resize-none"
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              void submit(e as unknown as React.FormEvent);
            }
          }}
        />
        <Button type="submit" disabled={asking || !question.trim() || !paidCallsEnabled} title={paidCallsEnabled ? undefined : "Paid calls are disabled on this server"}>
          {asking ? "Thinking…" : "Ask"}
        </Button>
      </form>
      <p className="text-xs text-text-faint">Uses the analyst model (one paid call per question).</p>
      {error && <p className="mt-2 text-sm text-state-error">{error}</p>}
      {answer !== null && (
        <div className="ph-no-capture mt-3 rounded-md border border-surface-4 bg-surface-1 p-3 text-sm leading-relaxed text-text-primary">
          {renderAnswerWithLinks(answer, sessionIds, campaignId, navigate)}
          {costUsd !== null && <p className="mt-2 text-xs text-text-faint">Cost: ${costUsd.toFixed(4)}</p>}
        </div>
      )}
    </Panel>
  );
}
