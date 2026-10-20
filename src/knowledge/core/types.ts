export type CoreEntityKind = "character" | "item" | "place" | "monster" | "event" | "faction" | "quest" | "unknown";
export type CoreEntityRole = "pc" | "npc" | "pet" | "none";

export interface CoreEntitySourceItem {
  id: string;
  sessionId: number;
  text: string;
  quotes?: unknown;
}

export interface CoreEntity {
  id: string;
  campaign_id: string;
  kind: string;
  role: CoreEntityRole;
  canonical_name: string;
  aliases: string[];
  summary: string;
  current_status: string;
  first_session_id: number | null;
  last_session_id: number | null;
  sessions_count: number;
  mention_count: number;
  pinned: boolean;
  locked_fields: string[];
  merged_into_id: string | null;
  created_at: string;
  updated_at: string;
  sources?: CoreEntitySourceItem[];
}

export type CoreThreadKind = "quest" | "promise" | "debt" | "mystery" | "threat";
export type CoreThreadStatus = "open" | "progressed" | "closed";

export interface CoreThread {
  id: string;
  campaign_id: string;
  kind: CoreThreadKind | string;
  title: string;
  summary: string;
  status: CoreThreadStatus | string;
  opened_session_id: number | null;
  last_session_id: number | null;
  closed_session_id: number | null;
  pinned: boolean;
  locked_fields: string[];
  created_at: string;
  updated_at: string;
}

export interface CoreEntitySource {
  core_entity_id: string;
  note_record_id: string;
}

export interface CoreThreadSource {
  core_thread_id: string;
  note_record_id: string;
}

export type CoreOperation =
  | { op: "link"; new_id: string; existing_id: string }
  | { op: "create"; new_id: string }
  | { op: "update_summary"; id: string; text: string }
  | { op: "set_status"; id: string; status: string }
  | { op: "close_thread"; id: string }
  | { op: "add_alias"; id: string; alias: string };

export interface RenderCoreResult {
  markdown: string;
  tokenCount: number;
  entities: CoreEntity[];
  threads: CoreThread[];
}
