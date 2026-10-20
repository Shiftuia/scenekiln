import { FACT_EDGE_TYPES } from "../../facts/types.js";

const str = { type: "string" };

const quoteSchema = {
  type: "object",
  additionalProperties: false,
  required: ["chunk", "text"],
  properties: { chunk: { type: "integer" }, text: str },
};

export const ENTITY_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["entities"],
  properties: {
    entities: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["name", "type", "role", "aliases", "description", "status", "known", "quotes"],
        properties: {
          name: str,
          type: { type: "string", enum: ["character", "item", "place", "monster", "event", "faction", "quest"] },
          role: { type: "string", enum: ["pc", "npc", "pet", "none"] },
          aliases: { type: "array", items: str },
          description: str,
          status: str,
          known: { type: "boolean" },
          quotes: { type: "array", items: quoteSchema },
        },
      },
    },
  },
};

export const RELATIONS_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["relations", "threads", "route"],
  properties: {
    relations: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["from", "to", "label", "type_hint", "when", "certainty", "quote"],
        properties: {
          from: str,
          to: str,
          label: str,
          type_hint: { type: "string", enum: FACT_EDGE_TYPES },
          when: { type: "string", enum: ["now", "past"] },
          certainty: { type: "string", enum: ["high", "medium", "low"] },
          quote: quoteSchema,
        },
      },
    },
    threads: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["title", "status", "description", "given_by", "involved", "quote"],
        properties: {
          title: str,
          status: { type: "string", enum: ["open", "closed"] },
          description: str,
          given_by: str,
          involved: { type: "array", items: str },
          quote: quoteSchema,
        },
      },
    },
    route: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["place", "parent", "chunk_from", "chunk_to", "what_happened", "quote"],
        properties: {
          place: str,
          parent: str,
          chunk_from: { type: "integer" },
          chunk_to: { type: "integer" },
          what_happened: str,
          quote: quoteSchema,
        },
      },
    },
  },
};

export interface QuoteData {
  chunk: number;
  text: string;
}

export interface EntityItem {
  name: string;
  type: "character" | "item" | "place" | "monster" | "event" | "faction" | "quest";
  role: "pc" | "npc" | "pet" | "none";
  aliases: string[];
  description: string;
  status: string;
  known: boolean;
  quotes: QuoteData[];
  unsupported?: boolean;
}

export interface RelationItem {
  from: string;
  to: string;
  label: string;
  type_hint: string;
  when: "now" | "past";
  certainty: "high" | "medium" | "low";
  quote: QuoteData | null;
  unsupported?: boolean;
}

export interface ThreadItem {
  title: string;
  status: "open" | "closed";
  description: string;
  given_by: string;
  involved: string[];
  quote: QuoteData | null;
  unsupported?: boolean;
}

export interface RouteItem {
  place: string;
  parent: string;
  chunk_from: number;
  chunk_to: number;
  what_happened: string;
  quote: QuoteData | null;
  unsupported?: boolean;
}

export interface Call1Output {
  entities: EntityItem[];
}

export interface Call2Output {
  relations: RelationItem[];
  threads: ThreadItem[];
  route: RouteItem[];
}

export interface SessionNotesData {
  entities: EntityItem[];
  relations: RelationItem[];
  threads: ThreadItem[];
  route: RouteItem[];
}
