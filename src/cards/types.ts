import { FACT_NODE_TYPES, type FactNodeType } from "../facts/types.js";

/** Entity cards reuse the fact graph's type vocabulary so the two pipelines describe the same kinds of thing, even though they never read each other's data. */
export const CARD_TYPES = FACT_NODE_TYPES;
export type CardType = FactNodeType;

export interface CardLink {
  cardId: string;
  /** The OTHER card's name at link time — denormalized so the UI never needs a second lookup to render a link row; refreshed on every merge() that touches either side. */
  name: string;
  /** Short free-text relation label, e.g. "ally of", "owns", "located in" — model-written, not a closed vocabulary like the graph's edge types (cards are prose, not a query surface). */
  label: string;
}

export interface EntityCardQuote {
  text: string;
  sessionId: string;
  chunkId?: string;
  timecode?: string | null;
}

export interface EntityCard {
  id: string;
  campaignId: string;
  type: CardType;
  name: string;
  aliases: string[];
  description: string;
  links: CardLink[];
  quotes: EntityCardQuote[];
  firstSeenSessionId: string;
  lastSeenSessionId: string;
  confidence: "high" | "medium" | "low";
  reviewStatus: "unreviewed" | "confirmed" | "rejected";
  createdAt: string;
  updatedAt: string;
}

/** One entity as proposed by a single session's extraction call, before merging into the persisted roster (see card-manager.ts's merge()). */
export interface ExtractedCard {
  name: string;
  type: CardType;
  aliases: string[];
  description: string;
  links: { name: string; label: string }[];
  quotes: { text: string; chunkId?: string; timecode?: string | null }[];
  confidence: "high" | "medium" | "low";
}
