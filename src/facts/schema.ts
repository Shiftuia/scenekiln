import { z } from "zod";

/** Map-step output: entities/relations proposed from one chunk (or small batch), not yet resolved against the campaign graph. */
export const ExtractedEntitySchema = z.object({
  name: z.string(),
  type: z.enum(["character", "item", "place", "monster", "event", "faction", "quest"]),
  description: z.string().default(""),
});

export const ExtractedRelationSchema = z.object({
  // Parsed as a free string, not z.enum: an unfamiliar type is normalized to
  // "related_to" by normalizeFactEdgeType() rather than failing the whole
  // chunk's extraction over one bad label (see FACT_EDGE_TYPES in types.ts).
  type: z.string(),
  from: z.string(),
  to: z.string(),
  description: z.string().default(""),
  when: z.enum(["now", "past"]).default("now"),
  certainty: z.enum(["high", "medium", "low", "stated", "suspected"]).default("high"),
});

export const FactExtractionOutputSchema = z.object({
  entities: z.array(ExtractedEntitySchema).default([]),
  relations: z.array(ExtractedRelationSchema).default([]),
});

// zodToStrictJsonSchema (see json-schema.ts) supports only the handful of
// Zod node kinds this repo's schemas use so far, which does not include
// z.enum — the strict-dialect twin uses z.string() for `type` instead,
// same as AnalystStrictSchema.image_class; the prompt spells out the
// allowed values and the parsing schema above still constrains them.
export const FactExtractionStrictSchema = z.object({
  entities: z.array(
    z.object({
      name: z.string(),
      type: z.string(),
      description: z.string(),
    }),
  ),
  relations: z.array(
    z.object({
      type: z.string(),
      from: z.string(),
      to: z.string(),
      description: z.string(),
      when: z.string(),
      certainty: z.string(),
    }),
  ),
});

/** Reduce-step output: proposed nodes matched (or not) against the existing graph roster, plus edges referencing them by tempName. */
export const ReducedNodeSchema = z.object({
  tempName: z.string(),
  matchedNodeId: z.string().nullish(),
  type: z.enum(["character", "item", "place", "monster", "event", "faction", "quest"]),
  // Display name as spoken at the table — distinct from tempName, which is
  // only a within-response label for edges to reference (see
  // extraction.ts's use of n.name over n.tempName).
  name: z.string().default(""),
  aliases: z.array(z.string()).default([]),
  description: z.string().default(""),
  confidence: z.enum(["high", "medium", "low"]).default("high"),
});

export const ReducedEdgeSchema = z.object({
  type: z.string(),
  fromTempName: z.string(),
  toTempName: z.string(),
  description: z.string().default(""),
  chunkId: z.string().default(""),
  when: z.enum(["now", "past"]).default("now"),
  certainty: z.enum(["high", "medium", "low", "stated", "suspected"]).default("high"),
  supersedes: z.string().nullish(),
});

export const FactReductionOutputSchema = z.object({
  nodes: z.array(ReducedNodeSchema).default([]),
  edges: z.array(ReducedEdgeSchema).default([]),
});

export const FactReductionStrictSchema = z.object({
  nodes: z.array(
    z.object({
      tempName: z.string(),
      matchedNodeId: z.string().nullable(),
      type: z.string(),
      name: z.string(),
      aliases: z.array(z.string()),
      description: z.string(),
      confidence: z.string(),
    }),
  ),
  edges: z.array(
    z.object({
      type: z.string(),
      fromTempName: z.string(),
      toTempName: z.string(),
      description: z.string(),
      chunkId: z.string(),
      when: z.string(),
      certainty: z.string(),
      supersedes: z.string().nullable(),
    }),
  ),
});
