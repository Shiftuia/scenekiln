import { z } from "zod";

export const CardLinkSchema = z.object({
  targetTempName: z.string(),
  label: z.string().default(""),
});

export const ExtractedCardSchema = z.object({
  tempName: z.string(),
  matchedCardId: z.string().nullish(),
  type: z.enum(["character", "item", "place", "monster", "event", "faction", "quest"]),
  name: z.string().default(""),
  aliases: z.array(z.string()).default([]),
  description: z.string().default(""),
  confidence: z.enum(["high", "medium", "low"]).default("high"),
  links: z.array(CardLinkSchema).default([]),
});

export const ExtractedQuoteSchema = z.object({
  cardTempName: z.string(),
  text: z.string(),
  chunkId: z.string().default(""),
  timecode: z.string().nullish(),
});

export const CardExtractionOutputSchema = z.object({
  cards: z.array(ExtractedCardSchema).default([]),
  quotes: z.array(ExtractedQuoteSchema).default([]),
});

// Strict provider schema (see facts/schema.ts's identical convention — zodToStrictJsonSchema
// doesn't support z.enum, so every field the prompt otherwise constrains to a closed
// vocabulary is a plain string here and validated/coerced by the parsing schema above instead).
export const CardExtractionStrictSchema = z.object({
  cards: z.array(
    z.object({
      tempName: z.string(),
      matchedCardId: z.string().nullable(),
      type: z.string(),
      name: z.string(),
      aliases: z.array(z.string()),
      description: z.string(),
      confidence: z.string(),
      links: z.array(z.object({ targetTempName: z.string(), label: z.string() })),
    }),
  ),
  quotes: z.array(
    z.object({
      cardTempName: z.string(),
      text: z.string(),
      chunkId: z.string(),
      timecode: z.string().nullable(),
    }),
  ),
});
