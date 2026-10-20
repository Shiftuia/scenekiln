import { PgBoss } from "pg-boss";
import { config } from "../config.js";

/**
 * Single pg-boss instance for the process (ADR 0001 §3). pg-boss owns its
 * own `pgboss` schema and migrates it on start() — our `schema_migrations`
 * is untouched. Started only when JOBS_BACKEND=pgboss; the inline backend
 * never imports this module's start(), so a self-host deployment that
 * hasn't flipped the flag pays no pg-boss schema/connection cost at all.
 */
export function createBoss(): PgBoss {
  return new PgBoss({ connectionString: config.databaseUrl });
}

/** Queue names shared between enqueue call sites and work() handlers (ADR §3.1). */
export const QUEUES = {
  chunkProcess: "chunk.process",
  factsExtract: "facts.extract",
  cardsExtract: "cards.extract",
  recapGenerate: "recap.generate",
  visualCharacter: "visual.character",
  sessionWatchdog: "session.watchdog",
  retentionSweep: "retention.sweep",
} as const;
