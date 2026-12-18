import { randomUUID } from "node:crypto";
import type pg from "pg";
import type { CampaignGraph, FactChange, FactCharacterRole, FactEdge, FactNode, FactNodeType, FactOrigin, FactConfidence, FactReviewStatus } from "./types.js";
import { GraphConflictError, GraphNodeHasEdgesError, GraphNotFoundError } from "./types.js";

interface FactNodeRow {
  id: string;
  type: string;
  name: string;
  aliases: string[];
  description: string;
  role: FactCharacterRole | null;
  incidental: boolean;
  first_seen_session_id: string;
  confidence: FactConfidence;
  review_status: FactReviewStatus;
  origin: FactOrigin;
  version: number;
  updated_at: Date;
}

interface FactEdgeRow {
  id: string;
  type: string;
  from_id: string;
  to_id: string;
  description: string;
  session_id: string;
  chunk_id: string | null;
  when: "now" | "past" | null;
  certainty: "high" | "medium" | "low" | "stated" | "suspected" | null;
  review_status: FactReviewStatus;
  origin: FactOrigin;
  version: number;
  supersedes: string | null;
  created_at: Date;
}

interface ChangeEventRow {
  fact_kind: "node" | "edge";
  fact_id: string;
  action: FactChange["action"];
  actor: FactChange["actor"];
  session_id: string | null;
  occurred_at: Date;
  before: Record<string, string> | null;
}

/**
 * Pure computation (no DB) shared by CampaignGraphManager.load()'s live
 * hide-while-trashed filter and purgeSessionContributions()'s actual purge —
 * both need the exact same "what does this session own" answer, and must
 * never diverge (that's the "graph byte-for-byte as before deletion" test
 * requirement: hiding must never mutate anything a later restore needs).
 * `hiddenSessionIds` is usually one session (the one being deleted/purged)
 * but load() passes every currently-trashed session in the campaign at
 * once, since two trashed sessions can each keep the other's contribution
 * visible ("no OTHER session has touched it" must mean no OTHER *live*
 * session).
 *
 * A model-authored edge (origin='model') whose session_id is a hidden
 * session is that session's own contribution — removed outright. A node
 * one of these sessions first-saw is removed only if no session/human
 * OUTSIDE this hidden set has touched it since (any fact_change_events row
 * beyond a hidden session's own 'created' one) AND it has no live edge left
 * from anyone else once these sessions' own edges are accounted for —
 * otherwise another (live) session built on it and it stays. A human edit
 * tagged with a hidden session's exact id (not the "manual"/untagged
 * default — see CampaignGraphManager class doc) is reverted to its
 * `before` snapshot, but only when nothing has touched that fact since — an
 * edit made truly outside any session (a manual human edit) never
 * carries a session id and so is never touched here.
 */
export function computeSessionContribution(
  hiddenSessionIds: Set<string>,
  nodes: FactNodeRow[],
  edges: FactEdgeRow[],
  events: ChangeEventRow[],
): { nodeIdsToRemove: Set<string>; edgeIdsToRemove: Set<string>; nodeReverts: Map<string, { name: string; description: string; type: string }>; edgeReverts: Map<string, { type: string; description: string }> } {
  const edgeIdsToRemove = new Set(edges.filter((e) => e.session_id && hiddenSessionIds.has(e.session_id) && e.origin === "model").map((e) => e.id));

  const eventsByFact = new Map<string, ChangeEventRow[]>();
  for (const event of events) {
    const key = `${event.fact_kind}:${event.fact_id}`;
    if (!eventsByFact.has(key)) eventsByFact.set(key, []);
    eventsByFact.get(key)!.push(event);
  }

  const nodeIdsToRemove = new Set<string>();
  for (const node of nodes) {
    if (!hiddenSessionIds.has(node.first_seen_session_id)) continue;
    const nodeEvents = eventsByFact.get(`node:${node.id}`) ?? [];
    const touchedByOthers = nodeEvents.some((e) => !(e.action === "created" && e.session_id && hiddenSessionIds.has(e.session_id)));
    if (touchedByOthers) continue;
    // Only from_id counts as "another session built on it": a live edge whose
    // subject is this node means some other session is actively asserting
    // something about it, so it must stay. Being merely the object of a live
    // edge (to_id) isn't enough — the node's own contribution (the fact that
    // introduced it) was still exclusively this hidden session's, and the
    // referencing edge survives independently once this node is gone (a
    // dangling to_id is no worse than any other edge into a node nobody
    // asserts exists anymore — the UI already tolerates edges whose endpoint
    // was hidden/purged, same as it does today for a purged node's own edges).
    const hasLiveEdgeFromOthers = edges.some((e) => e.from_id === node.id && !edgeIdsToRemove.has(e.id));
    if (hasLiveEdgeFromOthers) continue;
    nodeIdsToRemove.add(node.id);
  }

  const nodeReverts = new Map<string, { name: string; description: string; type: string }>();
  const edgeReverts = new Map<string, { type: string; description: string }>();
  for (const [key, factEvents] of eventsByFact) {
    const [kind, factId] = key.split(":") as ["node" | "edge", string];
    const latest = factEvents[factEvents.length - 1];
    if (!latest.session_id || !hiddenSessionIds.has(latest.session_id) || latest.action !== "updated" || !latest.before) continue;
    if (kind === "node") {
      if (nodeIdsToRemove.has(factId)) continue;
      nodeReverts.set(factId, latest.before as { name: string; description: string; type: string });
    } else {
      if (edgeIdsToRemove.has(factId)) continue;
      edgeReverts.set(factId, latest.before as { type: string; description: string });
    }
  }

  return { nodeIdsToRemove, edgeIdsToRemove, nodeReverts, edgeReverts };
}

function rowToNode(r: FactNodeRow): FactNode {
  return {
    id: r.id,
    type: r.type as FactNodeType,
    name: r.name,
    aliases: r.aliases,
    description: r.description,
    ...(r.role ? { role: r.role } : {}),
    ...(r.incidental ? { incidental: true } : {}),
    firstSeenSessionId: r.first_seen_session_id,
    confidence: r.confidence,
    reviewStatus: r.review_status,
    origin: r.origin,
    version: r.version,
    updatedAt: r.updated_at.toISOString(),
  };
}

function rowToEdge(r: FactEdgeRow): FactEdge {
  return {
    id: r.id,
    type: r.type,
    fromId: r.from_id,
    toId: r.to_id,
    description: r.description,
    sessionId: r.session_id,
    chunkId: r.chunk_id ?? undefined,
    ...(r.when ? { when: r.when } : {}),
    ...(r.certainty ? { certainty: r.certainty } : {}),
    reviewStatus: r.review_status,
    origin: r.origin,
    version: r.version,
    createdAt: r.created_at.toISOString(),
    supersedes: r.supersedes ?? undefined,
  };
}

const NODE_COLUMNS = "id, type, name, aliases, description, role, incidental, first_seen_session_id, confidence, review_status, origin, version, updated_at";
const EDGE_COLUMNS = "id, type, from_id, to_id, description, session_id, chunk_id, \"when\", certainty, review_status, origin, version, supersedes, created_at";

type Queryable = Pick<pg.Pool, "query">;

async function recordChange(client: Queryable, campaignId: string, factKind: "node" | "edge", factId: string, action: FactChange["action"], actor: FactChange["actor"], sessionId?: string, before?: Record<string, unknown>): Promise<void> {
  await client.query(
    `INSERT INTO fact_change_events (campaign_id, fact_kind, fact_id, action, actor, session_id, before)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [campaignId, factKind, factId, action, actor, sessionId ?? null, before ? JSON.stringify(before) : null],
  );
}

/**
 * Loads/persists one campaign's fact graph on Postgres (fact_nodes/
 * fact_edges — was graph.json, see design doc §1/§5 card 5). Two distinct
 * write paths share this table:
 *  - merge() is the LLM extraction pipeline's append-only path: it only
 *    ever INSERTs, and a fact that contradicts an earlier one is a new row
 *    whose `supersedes` points at the old edge's id, never an UPDATE.
 *  - createNode/updateNode/deleteNode (and the edge equivalents) are the
 *    human graph-edit API's path (card: manual graph editing): a
 *    human editing an existing fact really does correct that SAME row in
 *    place (typo/mistake fix) rather than fork a new one, so these DO
 *    UPDATE — origin flips to `human_edited` and `version` increments,
 *    guarding against a lost concurrent edit (see updateNode/updateEdge).
 *    Deletes are soft (`deleted_at`), never a real DELETE, so an in-flight
 *    extraction merge can never resurrect a fact a human just removed —
 *    load()/merge() both filter `deleted_at IS NULL`.
 */
export class CampaignGraphManager {
  constructor(private readonly pool: pg.Pool) {}

  /**
   * Sessions currently in the trash (soft-deleted, `game_sessions.deleted_at
   * IS NOT NULL`) for this campaign — used by load() to compute which fact
   * rows to hide live, without ever mutating them (that only happens once,
   * destructively, in purgeSessionContributions() after the 30-day window —
   * see its doc comment). Matched by slug, since fact_nodes/fact_edges/
   * fact_change_events all key session_id by the session's TEXT slug, not
   * game_sessions' internal bigint id.
   */
  private async trashedSessionSlugs(campaignId: string): Promise<Set<string>> {
    const res = await this.pool.query<{ slug: string }>(
      `SELECT slug FROM game_sessions WHERE campaign_id = $1 AND deleted_at IS NOT NULL`,
      [campaignId],
    );
    return new Set(res.rows.map((r) => r.slug));
  }

  async load(campaignId: string): Promise<CampaignGraph> {
    const nodesRes = await this.pool.query<FactNodeRow>(
      `SELECT ${NODE_COLUMNS} FROM fact_nodes WHERE campaign_id = $1 AND deleted_at IS NULL ORDER BY created_at ASC`,
      [campaignId],
    );
    const edgesRes = await this.pool.query<FactEdgeRow>(
      `SELECT fe.id, fe.type, fe.from_id, fe.to_id, fe.description, fe.session_id, fe.chunk_id, fe."when", fe.certainty, fe.review_status, fe.origin, fe.version, fe.supersedes, fe.created_at
       FROM fact_edges fe JOIN fact_nodes fn ON fe.from_id = fn.id
       WHERE fn.campaign_id = $1 AND fe.deleted_at IS NULL AND fn.deleted_at IS NULL ORDER BY fe.created_at ASC`,
      [campaignId],
    );

    const trashed = await this.trashedSessionSlugs(campaignId);
    // computeSessionContribution() needs the FULL change history to decide
    // reverts/removals correctly (it walks every event per fact), but that's
    // only relevant while something is actually trashed — the common case
    // (nothing trashed) only needs each fact's single latest change for
    // lastChange, so DISTINCT ON avoids scanning fact_change_events end to
    // end on every load() (351 rows at 104 facts and growing).
    const changesRes = trashed.size > 0
      ? await this.pool.query<ChangeEventRow>(
          `SELECT fact_kind, fact_id, action, actor, session_id, occurred_at, before FROM fact_change_events WHERE campaign_id = $1 ORDER BY occurred_at ASC, id ASC`,
          [campaignId],
        )
      : await this.pool.query<ChangeEventRow>(
          `SELECT DISTINCT ON (fact_kind, fact_id) fact_kind, fact_id, action, actor, session_id, occurred_at, before
           FROM fact_change_events WHERE campaign_id = $1 ORDER BY fact_kind, fact_id, occurred_at DESC, id DESC`,
          [campaignId],
        );
    const latest = new Map<string, FactChange>();
    for (const change of changesRes.rows) {
      latest.set(`${change.fact_kind}:${change.fact_id}`, { action: change.action, actor: change.actor, sessionId: change.session_id ?? undefined, occurredAt: change.occurred_at.toISOString() });
    }

    let nodeRows = nodesRes.rows;
    let edgeRows = edgesRes.rows;
    if (trashed.size > 0) {
      const { nodeIdsToRemove, edgeIdsToRemove, nodeReverts, edgeReverts } = computeSessionContribution(trashed, nodeRows, edgeRows, changesRes.rows);
      nodeRows = nodeRows.filter((n) => !nodeIdsToRemove.has(n.id)).map((n) => (nodeReverts.has(n.id) ? { ...n, ...nodeReverts.get(n.id)! } : n));
      // Edge removal cascades only from the FROM side: an edge is this
      // hidden session's own contribution (already in edgeIdsToRemove) or it
      // dies when the node making the assertion (its source) is gone. The
      // destination node can still be hidden/purged independently — the
      // live session's edge into it survives, same as any edge into a
      // node nobody currently asserts exists (the UI already tolerates
      // dangling references, matching a purged node's own edges).
      edgeRows = edgeRows.filter((e) => !edgeIdsToRemove.has(e.id) && !nodeIdsToRemove.has(e.from_id)).map((e) => (edgeReverts.has(e.id) ? { ...e, ...edgeReverts.get(e.id)! } : e));
    }

    const nodes = nodeRows.map(rowToNode);
    const edges = edgeRows.map(rowToEdge);
    for (const node of nodes) node.lastChange = latest.get(`node:${node.id}`);
    for (const edge of edges) edge.lastChange = latest.get(`edge:${edge.id}`);
    return { nodes, edges };
  }

  /**
   * Read-only preview for the pre-delete confirmation dialog (card step 4):
   * how many facts/edges this session's deletion would actually remove from
   * the live graph right now, and how many of its contributions instead
   * stay because another (non-trashed) session/human has since built on
   * them. Pure read — computes the same hide-set load() would produce with
   * this one extra session added to the trash, without touching any row.
   */
  async previewSessionRemoval(campaignId: string, sessionId: string): Promise<{ nodesRemoved: number; edgesRemoved: number; nodesRetained: number }> {
    const nodesRes = await this.pool.query<FactNodeRow>(`SELECT ${NODE_COLUMNS} FROM fact_nodes WHERE campaign_id = $1 AND deleted_at IS NULL`, [campaignId]);
    const edgesRes = await this.pool.query<FactEdgeRow>(
      `SELECT fe.id, fe.type, fe.from_id, fe.to_id, fe.description, fe.session_id, fe.chunk_id, fe."when", fe.certainty, fe.review_status, fe.origin, fe.version, fe.supersedes, fe.created_at
       FROM fact_edges fe JOIN fact_nodes fn ON fe.from_id = fn.id
       WHERE fn.campaign_id = $1 AND fe.deleted_at IS NULL AND fn.deleted_at IS NULL`,
      [campaignId],
    );
    const changesRes = await this.pool.query<ChangeEventRow>(
      `SELECT fact_kind, fact_id, action, actor, session_id, occurred_at, before FROM fact_change_events WHERE campaign_id = $1 ORDER BY occurred_at ASC, id ASC`,
      [campaignId],
    );
    const { nodeIdsToRemove, edgeIdsToRemove } = computeSessionContribution(new Set([sessionId]), nodesRes.rows, edgesRes.rows, changesRes.rows);
    const contributedNodeCount = nodesRes.rows.filter((n) => n.first_seen_session_id === sessionId).length;
    return { nodesRemoved: nodeIdsToRemove.size, edgesRemoved: edgeIdsToRemove.size, nodesRetained: contributedNodeCount - nodeIdsToRemove.size };
  }

  /**
   * Destructive, one-way graph rollback for a session that has just passed
   * its 30-day trash window (retention-sweep-job.ts) — never called for the
   * soft-delete/undo path itself (see load()'s live hide, which is what
   * makes undo free: nothing here has run yet). Applies exactly what
   * load()/previewSessionRemoval() already compute: this session's own
   * model-authored edges and any node it introduced that nothing else has
   * touched are soft-deleted (deleted_at, matching every other delete path
   * in this class — never a hard DELETE, so the "restored" fact_change_events
   * action a bug-fix could someday add stays possible); an edit this
   * session made to an older fact is reverted to its recorded `before`,
   * with a `restored` event so the reversal itself is auditable and a human
   * edit made after the session is never touched (recordChange gate).
   */
  async purgeSessionContributions(campaignId: string, sessionId: string, transaction?: pg.PoolClient): Promise<void> {
    const client = transaction ?? await this.pool.connect();
    try {
      if (!transaction) await client.query("BEGIN");
      const nodesRes = await client.query<FactNodeRow>(`SELECT ${NODE_COLUMNS} FROM fact_nodes WHERE campaign_id = $1 AND deleted_at IS NULL FOR UPDATE`, [campaignId]);
      const edgesRes = await client.query<FactEdgeRow>(
        `SELECT fe.id, fe.type, fe.from_id, fe.to_id, fe.description, fe.session_id, fe.chunk_id, fe."when", fe.certainty, fe.review_status, fe.origin, fe.version, fe.supersedes, fe.created_at
         FROM fact_edges fe JOIN fact_nodes fn ON fe.from_id = fn.id
         WHERE fn.campaign_id = $1 AND fe.deleted_at IS NULL AND fn.deleted_at IS NULL FOR UPDATE OF fe`,
        [campaignId],
      );
      const changesRes = await client.query<ChangeEventRow>(
        `SELECT fact_kind, fact_id, action, actor, session_id, occurred_at, before FROM fact_change_events WHERE campaign_id = $1 ORDER BY occurred_at ASC, id ASC`,
        [campaignId],
      );
      const { nodeIdsToRemove, edgeIdsToRemove, nodeReverts, edgeReverts } = computeSessionContribution(new Set([sessionId]), nodesRes.rows, edgesRes.rows, changesRes.rows);

      for (const edgeId of edgeIdsToRemove) {
        await client.query(`UPDATE fact_edges SET deleted_at = now() WHERE id = $1`, [edgeId]);
        await recordChange(client, campaignId, "edge", edgeId, "deleted", "unknown", sessionId);
      }
      for (const nodeId of nodeIdsToRemove) {
        await client.query(`UPDATE fact_nodes SET deleted_at = now() WHERE id = $1`, [nodeId]);
        await recordChange(client, campaignId, "node", nodeId, "deleted", "unknown", sessionId);
      }
      for (const [nodeId, before] of nodeReverts) {
        await client.query(`UPDATE fact_nodes SET name = $2, description = $3, type = $4 WHERE id = $1`, [nodeId, before.name, before.description, before.type]);
        await recordChange(client, campaignId, "node", nodeId, "restored", "unknown", sessionId);
      }
      for (const [edgeId, before] of edgeReverts) {
        // before.type is absent on legacy fact_change_events rows recorded before this method
        // started snapshotting type alongside description (bug fixed alongside this comment) —
        // fall back to the edge's current live type rather than writing a NULL and violating the
        // NOT NULL constraint.
        const fallbackType = edgesRes.rows.find((e) => e.id === edgeId)?.type;
        await client.query(`UPDATE fact_edges SET type = $2, description = $3 WHERE id = $1`, [edgeId, before.type ?? fallbackType, before.description]);
        await recordChange(client, campaignId, "edge", edgeId, "restored", "unknown", sessionId);
      }
      if (!transaction) await client.query("COMMIT");
    } catch (err) {
      if (!transaction) await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      if (!transaction) client.release();
    }
  }

  /**
   * Appends a batch of newly-resolved nodes/edges (already coreference-
   * resolved against the existing roster by the reduce step — see
   * extractSessionFacts) to the campaign graph. `newNodes`/`newEdges` are
   * inserted as-is (their ids are freshly minted by the caller via
   * newNodeId()/newEdgeId()); conflicts are expressed via `supersedes`
   * rather than in-place mutation — this method never UPDATEs an existing
   * row, except for the same-(from,to,type) dedup below. origin defaults to
   * 'model' since this is the extraction pipeline's write path; version
   * starts at 1.
   *
   * Dedup: an edge that is not superseding anything and is (or defaults to)
   * when='now' must be unique per (from_id, to_id, type) across the whole
   * campaign — the reduce prompt's same-type/same-endpoints-merge rule
   * (fact-reducer.md) only merges duplicates it sees within a single reduce
   * call, not across the several CHUNKS_PER_REDUCE_BATCH-sized calls one
   * session runs (see extraction.ts), so a repeated fact from a later
   * batch/session is caught here instead: if a live match already exists,
   * no new row is inserted — its description gains the new one only if not
   * already covered, and its chunk_id (already the earliest, since it was
   * written first) is left untouched.
   */
  async merge(campaignId: string, newNodes: FactNode[], newEdges: FactEdge[]): Promise<CampaignGraph> {
    if (newNodes.length || newEdges.length) {
      const client = await this.pool.connect();
      try {
        await client.query("BEGIN");
        for (const n of newNodes) {
          const rejected = await client.query(`SELECT 1 FROM fact_nodes WHERE campaign_id = $1 AND lower(name) = lower($2) AND type = $3 AND review_status = 'rejected' LIMIT 1`, [campaignId, n.name, n.type]);
          if (rejected.rowCount) continue;
          await client.query(
            `INSERT INTO fact_nodes (id, campaign_id, type, name, aliases, description, role, incidental, first_seen_session_id, confidence, origin, version, updated_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
            [n.id, campaignId, n.type, n.name, JSON.stringify(n.aliases), n.description, n.role ?? null, n.incidental ?? false, n.firstSeenSessionId, n.confidence ?? "high", n.origin ?? "model", n.version ?? 1, n.updatedAt],
          );
          await recordChange(client, campaignId, "node", n.id, "created", "model", n.firstSeenSessionId);
        }
        // A node minted `incidental` (no relation in the reduce response that introduced it) may
        // still gain one right here, in the SAME merge call, if a later batch/session or the
        // dangling-rescue path wired an edge to it after the fact — clear the flag the moment
        // that happens rather than leaving a now-connected node permanently hidden.
        const touchedNodeIds = new Set(newEdges.flatMap((e) => [e.fromId, e.toId]));
        if (touchedNodeIds.size) {
          await client.query(
            `UPDATE fact_nodes SET incidental = false WHERE id = ANY($1) AND incidental = true`,
            [[...touchedNodeIds]],
          );
        }
        for (const e of newEdges) {
          const endpoints = await client.query(`SELECT 1 FROM fact_nodes WHERE id = ANY($1) AND deleted_at IS NULL`, [[e.fromId, e.toId]]);
          if (endpoints.rowCount !== (e.fromId === e.toId ? 1 : 2)) continue;
          const rejected = await client.query(`SELECT 1 FROM fact_edges WHERE from_id = $1 AND to_id = $2 AND type = $3 AND review_status = 'rejected' LIMIT 1`, [e.fromId, e.toId, e.type]);
          if (rejected.rowCount) continue;
          const dedupeAgainst = !e.supersedes && e.when !== "past"
            ? await client.query<{ id: string; description: string; type: string }>(
                `SELECT fe.id, fe.description, fe.type FROM fact_edges fe JOIN fact_nodes fn ON fe.from_id = fn.id
                 WHERE fn.campaign_id = $1 AND fe.from_id = $2 AND fe.to_id = $3 AND fe.type = $4
                   AND fe.deleted_at IS NULL AND fn.deleted_at IS NULL AND (fe."when" IS NULL OR fe."when" = 'now')
                 FOR UPDATE OF fe LIMIT 1`,
                [campaignId, e.fromId, e.toId, e.type],
              )
            : undefined;
          const existing = dedupeAgainst?.rows[0];
          if (existing) {
            const addition = e.description.trim();
            if (addition && !existing.description.includes(addition)) {
              const reviewed = await client.query(`SELECT 1 FROM fact_edges WHERE id = $1 AND review_status = 'confirmed'`, [existing.id]);
              if (reviewed.rowCount) continue;
              const merged = existing.description.trim() ? `${existing.description.trim()} ${addition}` : addition;
              await client.query(`UPDATE fact_edges SET description = $2 WHERE id = $1`, [existing.id, merged]);
              // before must carry `type` too, not just `description` — purgeSessionContributions's
              // edgeReverts path (computeSessionContribution) writes both columns back from this
              // snapshot; a `type`-less before crashed the revert with a NOT NULL violation.
              await recordChange(client, campaignId, "edge", existing.id, "updated", "model", e.sessionId, { description: existing.description, type: existing.type });
            }
            continue;
          }
          await client.query(
            `INSERT INTO fact_edges (id, type, from_id, to_id, description, session_id, chunk_id, "when", certainty, origin, version, supersedes, created_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
            [e.id, e.type, e.fromId, e.toId, e.description, e.sessionId, e.chunkId ?? null, e.when ?? null, e.certainty === "stated" ? "high" : e.certainty === "suspected" ? "medium" : e.certainty ?? null, e.origin ?? "model", e.version ?? 1, e.supersedes ?? null, e.createdAt],
          );
          await recordChange(client, campaignId, "edge", e.id, "created", "model", e.sessionId);
        }
        await client.query("COMMIT");
      } catch (err) {
        await client.query("ROLLBACK");
        throw err;
      } finally {
        client.release();
      }
    }
    return this.load(campaignId);
  }

  async rejectedFacts(campaignId: string): Promise<{ nodes: string[]; edges: string[] }> {
    const nodes = await this.pool.query<{ name: string; type: string }>(`SELECT name, type FROM fact_nodes WHERE campaign_id = $1 AND review_status = 'rejected'`, [campaignId]);
    const edges = await this.pool.query<{ from_name: string; to_name: string; type: string }>(`SELECT source.name AS from_name, target.name AS to_name, fe.type FROM fact_edges fe JOIN fact_nodes source ON source.id = fe.from_id JOIN fact_nodes target ON target.id = fe.to_id WHERE source.campaign_id = $1 AND fe.review_status = 'rejected'`, [campaignId]);
    return { nodes: nodes.rows.map((n) => `${n.name} [${n.type}]`), edges: edges.rows.map((e) => `${e.from_name} --${e.type}--> ${e.to_name}`) };
  }

  async review(campaignId: string, kind: "node" | "edge", ids: string[], decision: "confirmed" | "rejected"): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      for (const id of ids) {
        if (kind === "edge") {
          const row = await client.query<{ id: string }>(`SELECT fe.id FROM fact_edges fe JOIN fact_nodes fn ON fn.id = fe.from_id WHERE fe.id = $1 AND fn.campaign_id = $2 AND fe.deleted_at IS NULL AND fe.review_status = 'unreviewed' FOR UPDATE OF fe`, [id, campaignId]);
          if (!row.rowCount) throw new GraphNotFoundError("edge");
          await client.query(`UPDATE fact_edges SET review_status = $2, certainty = CASE WHEN $2 = 'confirmed' THEN 'high' ELSE certainty END, origin = 'human_edited', deleted_at = CASE WHEN $2 = 'rejected' THEN now() ELSE NULL END, version = version + 1 WHERE id = $1`, [id, decision]);
        } else {
          const row = await client.query<{ id: string }>(`SELECT id FROM fact_nodes WHERE id = $1 AND campaign_id = $2 AND deleted_at IS NULL AND review_status = 'unreviewed' FOR UPDATE`, [id, campaignId]);
          if (!row.rowCount) throw new GraphNotFoundError("node");
          if (decision === "rejected") {
            const edges = await client.query<{ id: string }>(`UPDATE fact_edges SET deleted_at = now() WHERE (from_id = $1 OR to_id = $1) AND deleted_at IS NULL RETURNING id`, [id]);
            for (const edge of edges.rows) await recordChange(client, campaignId, "edge", edge.id, "deleted", "human");
          }
          await client.query(`UPDATE fact_nodes SET review_status = $2, confidence = CASE WHEN $2 = 'confirmed' THEN 'high' ELSE confidence END, origin = 'human_edited', deleted_at = CASE WHEN $2 = 'rejected' THEN now() ELSE NULL END, version = version + 1, updated_at = now() WHERE id = $1`, [id, decision]);
        }
        await recordChange(client, campaignId, kind, id, decision === "rejected" ? "deleted" : "updated", "human");
      }
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }

  // ---- human graph-edit API -------------------------------------------

  /** A human directly adding an entity the extraction pipeline hasn't (or wrongly hasn't) proposed. */
  async createNode(campaignId: string, input: { name: string; type: FactNodeType; description: string }, sessionId = "manual"): Promise<FactNode> {
    const now = new Date().toISOString();
    const row = await this.pool.query<FactNodeRow>(
      `INSERT INTO fact_nodes (id, campaign_id, type, name, aliases, description, first_seen_session_id, origin, version, updated_at)
       VALUES ($1, $2, $3, $4, '[]', $5, $6, 'human_added', 1, $7)
       RETURNING ${NODE_COLUMNS}`,
      [randomUUID(), campaignId, input.type, input.name, input.description, sessionId, now],
    );
    await recordChange(this.pool, campaignId, "node", row.rows[0].id, "created", "human", sessionId === "manual" ? undefined : sessionId);
    return rowToNode(row.rows[0]);
  }

  /**
   * Corrects an existing node's name/description/type in place (not a new
   * row — see class doc). `expectedVersion`, when given, must match the
   * current row or this throws GraphConflictError instead of silently
   * clobbering a concurrent edit (card: never silently lose someone else's changes).
   */
  async updateNode(campaignId: string, nodeId: string, patch: { name?: string; description?: string; type?: FactNodeType }, expectedVersion?: number, sessionId?: string): Promise<FactNode> {
    const current = await this.pool.query<FactNodeRow>(
      `SELECT ${NODE_COLUMNS} FROM fact_nodes WHERE id = $1 AND campaign_id = $2 AND deleted_at IS NULL`,
      [nodeId, campaignId],
    );
    if (current.rowCount === 0) throw new GraphNotFoundError("node");
    if (expectedVersion !== undefined && current.rows[0].version !== expectedVersion) throw new GraphConflictError();

    const next = { ...rowToNode(current.rows[0]), ...patch };
    const row = await this.pool.query<FactNodeRow>(
      `UPDATE fact_nodes SET name = $3, description = $4, type = $5, origin = 'human_edited', version = version + 1, updated_at = now()
       WHERE id = $1 AND campaign_id = $2 RETURNING ${NODE_COLUMNS}`,
      [nodeId, campaignId, next.name, next.description, next.type],
    );
    await recordChange(this.pool, campaignId, "node", nodeId, "updated", "human", sessionId, { name: current.rows[0].name, description: current.rows[0].description, type: current.rows[0].type });
    return rowToNode(row.rows[0]);
  }

  /**
   * Removes a node. A node with live (non-deleted) edges is refused unless
   * `cascade` is true, in which case its edges are soft-deleted alongside
   * it — the card's stated hard requirement is that orphaned edges must
   * never be left dangling, silent orphaning is not an option.
   */
  async deleteNode(campaignId: string, nodeId: string, opts: { cascade?: boolean } = {}): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const existing = await client.query<{ id: string }>(
        `SELECT id FROM fact_nodes WHERE id = $1 AND campaign_id = $2 AND deleted_at IS NULL FOR UPDATE`,
        [nodeId, campaignId],
      );
      if (existing.rowCount === 0) { await client.query("ROLLBACK"); throw new GraphNotFoundError("node"); }

      const edges = await client.query<{ id: string }>(
        `SELECT id FROM fact_edges WHERE (from_id = $1 OR to_id = $1) AND deleted_at IS NULL`,
        [nodeId],
      );
      if (edges.rowCount! > 0 && !opts.cascade) {
        await client.query("ROLLBACK");
        throw new GraphNodeHasEdgesError(edges.rowCount!);
      }
      if (edges.rowCount! > 0) {
        const deletedEdges = await client.query<{ id: string }>(
          `UPDATE fact_edges SET deleted_at = now() WHERE (from_id = $1 OR to_id = $1) AND deleted_at IS NULL RETURNING id`,
          [nodeId],
        );
        for (const edge of deletedEdges.rows) await recordChange(client, campaignId, "edge", edge.id, "deleted", "human");
      }
      await client.query(`UPDATE fact_nodes SET deleted_at = now() WHERE id = $1`, [nodeId]);
      await recordChange(client, campaignId, "node", nodeId, "deleted", "human");
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  /** A human directly asserting a relation between two existing live nodes. */
  async createEdge(campaignId: string, input: { fromId: string; toId: string; type: string; description: string }, sessionId = "manual"): Promise<FactEdge> {
    const endpoints = await this.pool.query<{ id: string }>(
      `SELECT id FROM fact_nodes WHERE id = ANY($1) AND campaign_id = $2 AND deleted_at IS NULL`,
      [[input.fromId, input.toId], campaignId],
    );
    if (endpoints.rowCount !== 2) throw new GraphNotFoundError("node");

    const now = new Date().toISOString();
    const row = await this.pool.query<FactEdgeRow>(
      `INSERT INTO fact_edges (id, type, from_id, to_id, description, session_id, origin, version, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'human_added', 1, $7)
       RETURNING ${EDGE_COLUMNS}`,
      [randomUUID(), input.type, input.fromId, input.toId, input.description, sessionId, now],
    );
    await recordChange(this.pool, campaignId, "edge", row.rows[0].id, "created", "human", sessionId === "manual" ? undefined : sessionId);
    return rowToEdge(row.rows[0]);
  }

  /** Corrects an existing edge's type/description in place — same "fix a mistake, don't fork history" semantics as updateNode. */
  async updateEdge(campaignId: string, edgeId: string, patch: { type?: string; description?: string }, expectedVersion?: number, sessionId?: string): Promise<FactEdge> {
    const current = await this.pool.query<FactEdgeRow & { campaign_id: string }>(
      `SELECT fe.id, fe.type, fe.from_id, fe.to_id, fe.description, fe.session_id, fe.chunk_id, fe."when", fe.certainty, fe.review_status, fe.origin, fe.version, fe.supersedes, fe.created_at, fn.campaign_id
       FROM fact_edges fe JOIN fact_nodes fn ON fe.from_id = fn.id
       WHERE fe.id = $1 AND fn.campaign_id = $2 AND fe.deleted_at IS NULL`,
      [edgeId, campaignId],
    );
    if (current.rowCount === 0) throw new GraphNotFoundError("edge");
    if (expectedVersion !== undefined && current.rows[0].version !== expectedVersion) throw new GraphConflictError();

    const next = { ...rowToEdge(current.rows[0]), ...patch };
    const row = await this.pool.query<FactEdgeRow>(
      `UPDATE fact_edges SET type = $2, description = $3, origin = 'human_edited', version = version + 1
       WHERE id = $1 RETURNING ${EDGE_COLUMNS}`,
      [edgeId, next.type, next.description],
    );
    await recordChange(this.pool, campaignId, "edge", edgeId, "updated", "human", sessionId, { type: current.rows[0].type, description: current.rows[0].description });
    return rowToEdge(row.rows[0]);
  }

  async deleteEdge(campaignId: string, edgeId: string, sessionId?: string): Promise<void> {
    const res = await this.pool.query(
      `UPDATE fact_edges fe SET deleted_at = now() FROM fact_nodes fn
       WHERE fe.id = $1 AND fe.from_id = fn.id AND fn.campaign_id = $2 AND fe.deleted_at IS NULL`,
      [edgeId, campaignId],
    );
    if (res.rowCount === 0) throw new GraphNotFoundError("edge");
    await recordChange(this.pool, campaignId, "edge", edgeId, "deleted", "human", sessionId);
  }

  /**
   * Replaces an EXISTING node's description with the reduce step's fresh,
   * single-best-sentence description for a coreference hit (matchedNodeId)
   * — not a human correction, so this doesn't touch `origin`/`version`
   * (those track the human-edit optimistic-concurrency path) but does write
   * an `updated` change event with `actor: "model"` so `load()`'s "existing
   * nodes are never updated" gap stays closed and the update is auditable
   *. Per fact-reducer.md the reducer already folds old +
   * new information into one complete sentence, so this REPLACES the stored
   * description rather than concatenating — concatenating old text is what
   * grew descriptions past ~200 chars and left them cut off mid-sentence
   *.
   */
  async appendNodeDescription(campaignId: string, nodeId: string, description: string, sessionId: string): Promise<void> {
    const current = await this.pool.query<{ name: string; description: string; type: string }>(
      `SELECT name, description, type FROM fact_nodes WHERE id = $1 AND campaign_id = $2 AND deleted_at IS NULL AND review_status = 'unreviewed'`,
      [nodeId, campaignId],
    );
    if (current.rowCount === 0) return; // node vanished (deleted) between reduce and merge — nothing to update
    const before = current.rows[0];
    if (before.description.trim() === description.trim()) return;
    await this.pool.query(`UPDATE fact_nodes SET description = $3, updated_at = now() WHERE id = $1 AND campaign_id = $2`, [nodeId, campaignId, description]);
    await recordChange(this.pool, campaignId, "node", nodeId, "updated", "model", sessionId, before);
  }

  newNodeId(): string {
    return randomUUID();
  }

  newEdgeId(): string {
    return randomUUID();
  }
}
