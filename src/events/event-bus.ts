import type { EventMessage } from "./notify.js";

/** Structural subset of pg.Client this module needs — lets tests inject a fake without a real Postgres connection. */
export interface ListenClient {
  connect(): Promise<void>;
  query(sql: string): Promise<unknown>;
  on(event: "notification", cb: (msg: { channel: string; payload?: string }) => void): void;
  on(event: "error" | "end", cb: (err?: unknown) => void): void;
  end(): Promise<void>;
}

const RECONNECT_BASE_DELAY_MS = 500;
const RECONNECT_MAX_DELAY_MS = 30_000;

/**
 * ADR 0001 §5: one dedicated `LISTEN scenekiln_events` connection per pod,
 * outside the pool (a pooled connection can be handed back and reused by
 * an unrelated query, which would silently drop the LISTEN — see the ADR's
 * own note). Reconnects with backoff on `error`/`end` so a dropped
 * connection doesn't leave a pod permanently deaf to other pods' writes;
 * a fresh SSE connection always re-reads from DB regardless; this bus is
 * an eventual-fanout convenience, not a delivery guarantee.
 */
export class EventBus {
  private client?: ListenClient;
  private stopped = false;
  private reconnectDelayMs = RECONNECT_BASE_DELAY_MS;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private readonly handlers = new Set<(message: EventMessage) => void>();

  constructor(private readonly createClient: () => ListenClient) {}

  on(handler: (message: EventMessage) => void): void {
    this.handlers.add(handler);
  }

  async start(): Promise<void> {
    this.stopped = false;
    await this.connect();
  }

  private async connect(): Promise<void> {
    if (this.stopped) return;
    const client = this.createClient();
    this.client = client;
    client.on("notification", (msg) => this.handleNotification(msg));
    client.on("error", (err) => { console.error("[events] LISTEN connection error:", err); this.scheduleReconnect(); });
    client.on("end", () => { if (!this.stopped) this.scheduleReconnect(); });
    try {
      await client.connect();
      await client.query("LISTEN scenekiln_events");
      this.reconnectDelayMs = RECONNECT_BASE_DELAY_MS;
    } catch (err) {
      console.error("[events] failed to establish LISTEN connection:", err);
      this.scheduleReconnect();
    }
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    const delay = this.reconnectDelayMs;
    this.reconnectDelayMs = Math.min(this.reconnectDelayMs * 2, RECONNECT_MAX_DELAY_MS);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      void this.connect();
    }, delay);
    this.reconnectTimer.unref?.();
  }

  private handleNotification(msg: { channel: string; payload?: string }): void {
    if (!msg.payload) return;
    let message: EventMessage;
    try {
      message = JSON.parse(msg.payload) as EventMessage;
    } catch (err) {
      console.error("[events] dropped malformed NOTIFY payload:", err);
      return;
    }
    for (const handler of this.handlers) {
      try {
        handler(message);
      } catch (err) {
        console.error("[events] handler threw:", err);
      }
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = undefined; }
    if (this.client) await this.client.end().catch(() => undefined);
  }
}
