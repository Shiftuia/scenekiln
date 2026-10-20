import type pg from "pg";

/** Single channel every writer/listener shares (ADR 0001 §5). */
export const EVENTS_CHANNEL = "scenekiln_events";

/** Postgres NOTIFY payloads are capped at 8000 bytes server-side; keep well under it (ADR §5: ids and type only, never row data). */
export const NOTIFY_PAYLOAD_LIMIT_BYTES = 8000;

export type EventMessageType = "session.state" | "campaign.visual-state" | "settings.changed";

export interface EventMessage {
  v: 1;
  type: EventMessageType;
  /** Absent for settings.changed (ADR §5, §4.4) — app_settings has no campaign scope. */
  campaignId?: string;
  /** game_sessions.id — only present for session.state. */
  sessionId?: number;
  /** Lets a pod ignore the NOTIFY it triggered itself — it already applied the write and emitted locally. */
  originPodId: string;
}

function encode(message: EventMessage): string {
  const json = JSON.stringify(message);
  if (Buffer.byteLength(json, "utf-8") > NOTIFY_PAYLOAD_LIMIT_BYTES) {
    throw new Error(`NOTIFY payload for ${message.type} exceeds ${NOTIFY_PAYLOAD_LIMIT_BYTES} bytes (${json.length} chars) — payload must stay ids-and-type only`);
  }
  return json;
}

/**
 * ADR 0001 §5: cross-replica fan-out for a state-changing write. Fired
 * after the write's own query resolves rather than inside the same
 * transaction — SessionManager/CampaignManager already queue their DB
 * writes onto an async chain (see SessionManager.schedule()) decoupled
 * from the synchronous emit() call sites, so coupling NOTIFY to the same
 * transaction would need a larger rework of that write path. A NOTIFY lost
 * to a crash between the write and this call only costs a stale SSE
 * snapshot on other pods until the next write or a client reconnect
 * (which always re-reads from DB) — never a lost write — so that's an
 * acceptable trade for card 4; noted here rather than silently deviating
 * from the ADR text.
 */
export async function notify(pool: pg.Pool, message: Omit<EventMessage, "v">): Promise<void> {
  const payload = encode({ v: 1, ...message });
  try {
    await pool.query("SELECT pg_notify($1, $2)", [EVENTS_CHANNEL, payload]);
  } catch (err) {
    console.error(`[events] pg_notify failed for ${message.type}:`, err);
  }
}

/** Callbacks for each EventMessage type dispatchEventMessage routes to — index.ts's three branches, extracted so they're unit-testable without a live EventBus/Postgres LISTEN connection. */
export interface EventMessageHandlers {
  onSessionState: (campaignId: string, sessionId: number) => void;
  onCampaignVisualState: (campaignId: string) => void;
  onSettingsChanged: () => void;
}

/**
 * F6/M12 (code review mutate.log): mutation-tested survivor —
 * dropping the `message.originPodId === podId` self-ignore check left every
 * existing test green (none of them actually NOTIFYing to this same pod
 * and checking it's ignored), but in production it's a ping-pong: a pod's
 * own write already applied locally and emitted; re-applying it again from
 * its own NOTIFY is at best redundant, and for session.state calls through
 * to handleRemoteSessionState's re-read every single write makes.
 */
export function dispatchEventMessage(message: EventMessage, podId: string, handlers: EventMessageHandlers): void {
  if (message.originPodId === podId) return;
  if (message.type === "session.state" && message.campaignId !== undefined && message.sessionId !== undefined) {
    handlers.onSessionState(message.campaignId, message.sessionId);
  } else if (message.type === "campaign.visual-state" && message.campaignId !== undefined) {
    handlers.onCampaignVisualState(message.campaignId);
  } else if (message.type === "settings.changed") {
    handlers.onSettingsChanged();
  }
}
