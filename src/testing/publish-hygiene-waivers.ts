import type { Waiver } from "./publish-hygiene.js";

/**
 * The only place a publish-hygiene exception lives. Every entry is intentional
 * Russian-language support (or vendored/synthetic data) and doubles as the
 * report's list of Cyrillic that is kept on purpose. A waiver that matches no
 * finding is an error: delete it when the file is translated.
 */
const ru = (path: string, reason: string): Waiver => ({ path, kinds: ["cyrillic"], reason });

export const PUBLISH_HYGIENE_WAIVERS: Waiver[] = [
  ru("src/rollcall/phrase.ts", "Russian voice check-in phrase templates (the ru locale)"),
  ru("src/rollcall/phrase.test.ts", "Tests the Russian phrase templates and Cyrillic character names"),
  ru("src/rollcall/rollcall-validator.ts", "Russian self-introduction cues for check-in verification"),
  ru("src/rollcall/rollcall-validator.test.ts", "Tests Russian self-introduction detection and Cyrillic name matching"),
  ru("src/rollcall/trim-segments.test.ts", "Tests Russian self-introduction matching of Cyrillic character names"),
  ru("src/pipeline/chunk-processor.ts", "Russian words for the game master used as speaker aliases"),
  ru("src/pipeline/chunk-processor.test.ts", "Proves a code-switched Russian and English transcript is kept verbatim"),
  ru("src/recap/script-source.ts", "Russian bridge sentence used when a segment has no caption"),
  ru("src/recap/script-source.test.ts", "Asserts the Russian no-caption bridge sentence"),
  ru("src/knowledge/qa.ts", "Russian question detection and the Russian not-in-the-record reply"),
  ru("public-src/src/components/knowledge/KnowledgeAskPanel.tsx", "Mirrors the server's Russian not-in-the-record reply to show the empty state"),
  ru("src/knowledge/retrieve.ts", "Russian month stems and last-session cues for date-aware retrieval"),
  ru("src/knowledge/retrieval-qa.test.ts", "Tests Russian date cues and the Russian not-in-the-record reply"),
  ru("src/knowledge/notes/overlap.ts", "Cyrillic yo/ye folding when comparing quotes"),
  ru("src/knowledge/notes/verification.ts", "Cyrillic yo/ye folding when verifying quotes"),
  ru("src/knowledge/notes/overlap-and-verification.test.ts", "Proves yo/ye folding and Cyrillic quote verification"),
  ru("src/knowledge/eval-harness.ts", "Cyrillic yo/ye folding in the eval line normalizer"),
  ru("src/facts/extraction.ts", "Cyrillic yo/ye folding when matching roster names and temporary node names"),
  ru("src/facts/ask.ts", "Cyrillic yo/ye folding when matching question text to entity names"),
  ru("src/facts/eval.ts", "Cyrillic yo/ye folding in the golden-set name normalizer"),
  ru("src/facts/yo-folding.test.ts", "Proves yo/ye folding in the fact graph helpers"),
  ru("src/facts/graph-manager.test.ts", "Tests the migration 0030 yo/ye role backfill"),
  ru("scripts/facts-repair-dangling-report.ts", "Cyrillic yo/ye folding copied from the fact extraction rule"),
  ru("migrations/0030_fact_node_role_backfill.sql", "Applied migration: executable SQL folds Cyrillic yo/ye and must not change"),
  ru("swagger-ui/", "Vendored third-party Swagger UI bundle (its top-level domain list contains Cyrillic)"),
  { path: "test-data/example.wav", kinds: ["unshippable-path"], reason: "Synthetic tone sweep used as the sample audio fixture; no recorded voice" },
];
