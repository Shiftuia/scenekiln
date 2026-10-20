// Idempotent cleanup for the pre-existing (from_id, to_id, type) edge
// duplicates that CampaignGraphManager.merge's new dedup guard (kanban
//) prevents going forward, but does not retroactively fix — the
// 16 duplicate rows already live in the graph (13 groups) were written
// before that guard existed. Collapses each live duplicate group's rows
// into the earliest one (by created_at), merging descriptions, and
// soft-deletes the rest — the same merge semantics graph-manager.ts now
// applies at write time, just applied once after the fact.
//
// Only groups where every row is when IN (NULL,'now') and supersedes IS
// NULL are touched (a 'past' edge or a superseding edge is never a
// same-fact duplicate — see graph-manager.ts's merge() dedup guard).
//
// Usage:
//   npm run facts:dedupe -- [--campaign <campaignId>]
// Dry run by default: prints what would collapse, writes nothing. Pass
// --apply to actually soft-delete the duplicates and merge descriptions.
// Re-running after --apply finds nothing left to do (idempotent) since the
// surviving row is now the only live one per (from_id, to_id, type).
import pg from "pg";
import { config } from "../src/config.js";

const { Pool } = pg;

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i !== -1 ? process.argv[i + 1] : undefined;
}
const apply = process.argv.includes("--apply");

interface DupRow {
  id: string;
  campaign_id: string;
  description: string;
  created_at: Date;
}

async function main() {
  const campaignId = arg("campaign");
  const pool = new Pool({ connectionString: config.databaseUrl });
  try {
    const groupsRes = await pool.query<{ campaign_id: string; from_id: string; to_id: string; type: string; ids: string[] }>(
      `SELECT fn.campaign_id, fe.from_id, fe.to_id, fe.type, array_agg(fe.id ORDER BY fe.created_at ASC) AS ids
       FROM fact_edges fe JOIN fact_nodes fn ON fe.from_id = fn.id
       WHERE fe.deleted_at IS NULL AND fn.deleted_at IS NULL AND fe.supersedes IS NULL
         AND (fe."when" IS NULL OR fe."when" = 'now')
         ${campaignId ? "AND fn.campaign_id = $1" : ""}
       GROUP BY fn.campaign_id, fe.from_id, fe.to_id, fe.type
       HAVING count(*) > 1`,
      campaignId ? [campaignId] : [],
    );

    if (groupsRes.rowCount === 0) {
      console.log("No live (from,to,type) duplicate edges found — nothing to do.");
      return;
    }
    console.log(`${groupsRes.rowCount} duplicate group(s) found.`);

    let collapsedEdges = 0;
    for (const group of groupsRes.rows) {
      const rowsRes = await pool.query<DupRow>(
        `SELECT id, description, created_at FROM fact_edges WHERE id = ANY($1) ORDER BY created_at ASC`,
        [group.ids],
      );
      const [survivor, ...rest] = rowsRes.rows;
      console.log(`\n${group.type}: ${group.from_id} -> ${group.to_id} (${group.ids.length} rows) — keeping ${survivor.id} (earliest, ${survivor.created_at.toISOString()})`);

      let mergedDescription = survivor.description.trim();
      for (const dup of rest) {
        const addition = dup.description.trim();
        if (addition && !mergedDescription.includes(addition)) {
          mergedDescription = mergedDescription ? `${mergedDescription} ${addition}` : addition;
        }
        console.log(`  drop ${dup.id} (${dup.created_at.toISOString()}): ${dup.description}`);
      }

      if (apply) {
        const client = await pool.connect();
        try {
          await client.query("BEGIN");
          if (mergedDescription !== survivor.description) {
            await client.query(`UPDATE fact_edges SET description = $2 WHERE id = $1`, [survivor.id, mergedDescription]);
            await client.query(
              `INSERT INTO fact_change_events (campaign_id, fact_kind, fact_id, action, actor, before) VALUES ($1, 'edge', $2, 'updated', 'unknown', $3)`,
              [group.campaign_id, survivor.id, JSON.stringify({ description: survivor.description })],
            );
          }
          for (const dup of rest) {
            await client.query(`UPDATE fact_edges SET deleted_at = now() WHERE id = $1`, [dup.id]);
            await client.query(
              `INSERT INTO fact_change_events (campaign_id, fact_kind, fact_id, action, actor) VALUES ($1, 'edge', $2, 'deleted', 'unknown')`,
              [group.campaign_id, dup.id],
            );
          }
          await client.query("COMMIT");
        } catch (err) {
          await client.query("ROLLBACK");
          throw err;
        } finally {
          client.release();
        }
      }
      collapsedEdges += rest.length;
    }

    console.log(apply
      ? `\nCollapsed ${collapsedEdges} duplicate edge row(s) across ${groupsRes.rowCount} group(s).`
      : `\nDry run only — would collapse ${collapsedEdges} duplicate edge row(s) across ${groupsRes.rowCount} group(s). Re-run with --apply to write.`);
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
