import { z } from "zod";

/** End-of-session narration pass output — see prompts/recap-narrator.md. One segment per input beat, same order, never merged/dropped. */
export const RecapSegmentSchema = z.object({
  chunkId: z.string(),
  text: z.string(),
});

export const RecapNarrationOutputSchema = z.object({
  segments: z.array(RecapSegmentSchema).default([]),
});

export const RecapNarrationStrictSchema = z.object({
  segments: z.array(
    z.object({
      chunkId: z.string(),
      text: z.string(),
    }),
  ),
});
