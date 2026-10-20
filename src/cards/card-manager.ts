import { randomUUID } from "node:crypto";
import type pg from "pg";
import type { CardLink, CardType, EntityCard, EntityCardQuote } from "./types.js";

interface CardRow {
  id: string;
  type: string;
  name: string;
  aliases: string[];
  description: string;
  links: CardLink[];
  quotes: EntityCardQuote[];
  first_seen_session_id: string;
  last_seen_session_id: string;
  confidence: "high" | "medium" | "low";
  review_status: "unreviewed" | "confirmed" | "rejected";
  created_at: Date;
  updated_at: Date;
}

function rowToCard(campaignId: string, r: CardRow): EntityCard {
  return {
    id: r.id,
    campaignId,
    type: r.type as CardType,
    name: r.name,
    aliases: r.aliases,
    description: r.description,
    links: r.links,
    quotes: r.quotes,
    firstSeenSessionId: r.first_seen_session_id,
    lastSeenSessionId: r.last_seen_session_id,
    confidence: r.confidence,
    reviewStatus: r.review_status,
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
  };
}

const COLUMNS = "id, type, name, aliases, description, links, quotes, first_seen_session_id, last_seen_session_id, confidence, review_status, created_at, updated_at";

/** New entity to merge in, before an id/campaign exist (see EntityCardManager.merge). */
export interface NewCard {
  tempName: string;
  matchedCardId?: string;
  type: CardType;
  name: string;
  aliases: string[];
  description: string;
  confidence: "high" | "medium" | "low";
  links: { targetTempName: string; label: string }[];
}

export interface NewQuote {
  cardTempName: string;
  text: string;
  sessionId: string;
  chunkId?: string;
  timecode?: string | null;
}

/** Max quotes kept per card — same "don't let one field grow unbounded" reasoning as the fact graph's description length: the newest quotes win, oldest drop. */
const MAX_QUOTES_PER_CARD = 5;

/**
 * Persists the entity-cards pipeline's roster (entity_cards table, migration 0049) —
 * a second, independent read of session data from the fact graph:
 * one card per entity, mutable in place (not append-only like fact_edges), since a
 * card is "the current best description of this entity", not a history of claims.
 */
export class EntityCardManager {
  constructor(private readonly pool: pg.Pool) {}

  async load(campaignId: string): Promise<EntityCard[]> {
    const res = await this.pool.query<CardRow>(
      `SELECT ${COLUMNS} FROM entity_cards WHERE campaign_id = $1 AND deleted_at IS NULL ORDER BY name ASC`,
      [campaignId],
    );
    return res.rows.map((r) => rowToCard(campaignId, r));
  }

  async get(campaignId: string, cardId: string): Promise<EntityCard | undefined> {
    const res = await this.pool.query<CardRow>(
      `SELECT ${COLUMNS} FROM entity_cards WHERE id = $1 AND campaign_id = $2 AND deleted_at IS NULL`,
      [cardId, campaignId],
    );
    return res.rows[0] ? rowToCard(campaignId, res.rows[0]) : undefined;
  }

  /**
   * Appends/updates this session's proposed cards+quotes. tempName resolution and link
   * wiring mirror CampaignGraphManager.merge()'s node/edge dance, but cards UPDATE an
   * existing row in place (new description replaces the old, same "reducer sends the
   * single best up-to-date sentence" contract as appendNodeDescription) rather than
   * only ever inserting — a card is a living summary, not an append-only claim log.
   */
  async merge(campaignId: string, sessionId: string, cards: NewCard[], quotes: NewQuote[]): Promise<EntityCard[]> {
    if (!cards.length) return this.load(campaignId);
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const tempNameToId = new Map<string, string>();
      const now = new Date().toISOString();

      for (const c of cards) {
        if (c.matchedCardId) {
          const existing = await client.query<{ id: string }>(
            `SELECT id FROM entity_cards WHERE id = $1 AND campaign_id = $2 AND deleted_at IS NULL FOR UPDATE`,
            [c.matchedCardId, campaignId],
          );
          if (existing.rowCount) {
            tempNameToId.set(c.tempName, c.matchedCardId);
            await client.query(
              `UPDATE entity_cards SET description = $3, aliases = $4, last_seen_session_id = $5, updated_at = now()
               WHERE id = $1 AND campaign_id = $2`,
              [c.matchedCardId, campaignId, c.description || "", JSON.stringify([...new Set(c.aliases)]), sessionId],
            );
            continue;
          }
        }
        // No match (or the matched id vanished, e.g. deleted since) — a (campaign, name, type)
        // collision still reuses the live row rather than violating the unique index / forking
        // a silent duplicate (two sessions independently "discovering" the same NPC by name).
        const byName = await client.query<{ id: string }>(
          `SELECT id FROM entity_cards WHERE campaign_id = $1 AND lower(name) = lower($2) AND type = $3 AND deleted_at IS NULL FOR UPDATE`,
          [campaignId, c.name || c.tempName, c.type],
        );
        if (byName.rowCount) {
          const id = byName.rows[0].id;
          tempNameToId.set(c.tempName, id);
          await client.query(
            `UPDATE entity_cards SET description = $3, last_seen_session_id = $4, updated_at = now() WHERE id = $1 AND campaign_id = $2`,
            [id, campaignId, c.description || "", sessionId],
          );
          continue;
        }
        const id = randomUUID();
        tempNameToId.set(c.tempName, id);
        await client.query(
          `INSERT INTO entity_cards (id, campaign_id, type, name, aliases, description, links, quotes, first_seen_session_id, last_seen_session_id, confidence, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, '[]', '[]', $7, $7, $8, $9, $9)`,
          [id, campaignId, c.type, c.name || c.tempName, JSON.stringify(c.aliases), c.description, sessionId, c.confidence, now],
        );
      }

      // Links reference tempNames resolved above; an unresolved target (model referenced a
      // card it never listed) is dropped, same "dangling -> drop, don't crash" posture as the
      // fact graph's dangling-edge handling, just without the rescue-mint step (a card's links
      // are advisory navigation, not load-bearing facts).
      for (const c of cards) {
        const sourceId = tempNameToId.get(c.tempName);
        if (!sourceId || !c.links.length) continue;
        const resolved: CardLink[] = [];
        for (const link of c.links) {
          const targetId = tempNameToId.get(link.targetTempName);
          if (!targetId || targetId === sourceId) continue;
          const target = await client.query<{ name: string }>(`SELECT name FROM entity_cards WHERE id = $1`, [targetId]);
          if (!target.rows[0]) continue;
          resolved.push({ cardId: targetId, name: target.rows[0].name, label: link.label });
        }
        if (resolved.length) {
          const current = await client.query<{ links: CardLink[] }>(`SELECT links FROM entity_cards WHERE id = $1`, [sourceId]);
          const merged = [...(current.rows[0]?.links ?? []).filter((l) => !resolved.some((r) => r.cardId === l.cardId)), ...resolved];
          await client.query(`UPDATE entity_cards SET links = $2 WHERE id = $1`, [sourceId, JSON.stringify(merged)]);
        }
      }

      for (const q of quotes) {
        const cardId = tempNameToId.get(q.cardTempName);
        if (!cardId || !q.text.trim()) continue;
        const current = await client.query<{ quotes: EntityCardQuote[] }>(`SELECT quotes FROM entity_cards WHERE id = $1`, [cardId]);
        const next = [...(current.rows[0]?.quotes ?? []), { text: q.text.trim(), sessionId, chunkId: q.chunkId, timecode: q.timecode ?? null }].slice(-MAX_QUOTES_PER_CARD);
        await client.query(`UPDATE entity_cards SET quotes = $2 WHERE id = $1`, [cardId, JSON.stringify(next)]);
      }

      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
    return this.load(campaignId);
  }

  async review(campaignId: string, cardId: string, decision: "confirmed" | "rejected"): Promise<void> {
    const res = await this.pool.query(
      `UPDATE entity_cards SET review_status = $3, confidence = CASE WHEN $3 = 'confirmed' THEN 'high' ELSE confidence END,
         deleted_at = CASE WHEN $3 = 'rejected' THEN now() ELSE NULL END, updated_at = now()
       WHERE id = $1 AND campaign_id = $2 AND deleted_at IS NULL AND review_status = 'unreviewed'`,
      [cardId, campaignId, decision],
    );
    if (res.rowCount === 0) throw new CardNotFoundError();
  }

  /** A human directly adding an entity the extraction pipeline hasn't (or wrongly hasn't). */
  async createCard(campaignId: string, input: { name: string; type: CardType; description: string }): Promise<EntityCard> {
    const now = new Date().toISOString();
    const row = await this.pool.query<CardRow>(
      `INSERT INTO entity_cards (id, campaign_id, type, name, aliases, description, links, quotes, first_seen_session_id, last_seen_session_id, confidence, review_status, created_at, updated_at)
       VALUES ($1, $2, $3, $4, '[]', $5, '[]', '[]', 'manual', 'manual', 'high', 'confirmed', $6, $6)
       RETURNING ${COLUMNS}`,
      [randomUUID(), campaignId, input.type, input.name, input.description, now],
    );
    return rowToCard(campaignId, row.rows[0]);
  }

  async updateCard(campaignId: string, cardId: string, patch: { name?: string; description?: string; type?: CardType }): Promise<EntityCard> {
    const current = await this.get(campaignId, cardId);
    if (!current) throw new CardNotFoundError();
    const next = { ...current, ...patch };
    const row = await this.pool.query<CardRow>(
      `UPDATE entity_cards SET name = $3, description = $4, type = $5, updated_at = now() WHERE id = $1 AND campaign_id = $2 RETURNING ${COLUMNS}`,
      [cardId, campaignId, next.name, next.description, next.type],
    );
    return rowToCard(campaignId, row.rows[0]);
  }

  async deleteCard(campaignId: string, cardId: string): Promise<void> {
    const res = await this.pool.query(
      `UPDATE entity_cards SET deleted_at = now() WHERE id = $1 AND campaign_id = $2 AND deleted_at IS NULL`,
      [cardId, campaignId],
    );
    if (res.rowCount === 0) throw new CardNotFoundError();
  }

  /**
   * Permanently purges contributions from a deleted session (PIPE-05).
   * - Strips quotes originating from sessionId.
   * - Deletes cards that were exclusive to sessionId (first_seen_session_id === sessionId and last_seen_session_id === sessionId with no remaining quotes).
   * - For surviving cards, cleans up links pointing to deleted cards and updates last_seen_session_id / first_seen_session_id if needed.
   */
  async purgeSessionContributions(campaignId: string, sessionId: string, transaction?: pg.PoolClient): Promise<void> {
    const client = transaction ?? await this.pool.connect();
    try {
      if (!transaction) await client.query("BEGIN");
      const res = await client.query<CardRow>(
        `SELECT ${COLUMNS} FROM entity_cards WHERE campaign_id = $1 AND deleted_at IS NULL FOR UPDATE`,
        [campaignId],
      );

      const deletedCardIds = new Set<string>();

      for (const r of res.rows) {
        const quotes = (r.quotes || []).filter((q) => q.sessionId !== sessionId);
        const wasIntroducedInThisSession = r.first_seen_session_id === sessionId;
        const wasOnlyInThisSession = wasIntroducedInThisSession && (r.last_seen_session_id === sessionId) && quotes.length === 0;

        if (wasOnlyInThisSession) {
          deletedCardIds.add(r.id);
          await client.query(`UPDATE entity_cards SET deleted_at = now() WHERE id = $1`, [r.id]);
        } else {
          let updated = false;
          let firstSeen = r.first_seen_session_id;
          let lastSeen = r.last_seen_session_id;

          if (wasIntroducedInThisSession) {
            firstSeen = quotes[0]?.sessionId || r.last_seen_session_id;
            updated = true;
          }
          if (r.last_seen_session_id === sessionId) {
            lastSeen = quotes[quotes.length - 1]?.sessionId || firstSeen;
            updated = true;
          }
          if (quotes.length !== (r.quotes || []).length) {
            updated = true;
          }

          if (updated) {
            await client.query(
              `UPDATE entity_cards SET quotes = $2, first_seen_session_id = $3, last_seen_session_id = $4, updated_at = now() WHERE id = $1`,
              [r.id, JSON.stringify(quotes), firstSeen, lastSeen],
            );
          }
        }
      }

      // If any cards were deleted, prune links pointing to them
      if (deletedCardIds.size > 0) {
        for (const r of res.rows) {
          if (deletedCardIds.has(r.id)) continue;
          const links = (r.links || []).filter((l) => !deletedCardIds.has(l.cardId));
          if (links.length !== (r.links || []).length) {
            await client.query(
              `UPDATE entity_cards SET links = $2, updated_at = now() WHERE id = $1`,
              [r.id, JSON.stringify(links)],
            );
          }
        }
      }

      if (!transaction) await client.query("COMMIT");
    } catch (err) {
      if (!transaction) await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      if (!transaction) client.release();
    }
  }
}

export class CardNotFoundError extends Error {
  constructor() { super("Unknown card"); }
}
