import { Section } from "../ui/index.js";
import type { LogEntry } from "../../lib/types.js";

/** Ported from the "Activity log" <details.fold> — with a live count badge on the collapsed summary
 *  (a collapsed live-updating section needs a visible signal that it is populating). */
export function ActivityLog({ logs }: { logs: LogEntry[] }) {
  return (
    <Section title="Activity log" badgeCount={logs.length}>
      {logs.length === 0 ? (
        <p className="text-sm text-text-faint">No activity yet.</p>
      ) : (
        <div className="flex max-h-48 flex-col-reverse gap-1 overflow-auto">
          {logs.map((l, i) => {
            const t = l.time ? new Date(l.time).toLocaleTimeString() : "";
            return (
              <div key={i} className="font-mono text-xs text-text-faint">
                {t ? `[${t}] ` : ""}
                {l.message}
              </div>
            );
          })}
        </div>
      )}
    </Section>
  );
}
