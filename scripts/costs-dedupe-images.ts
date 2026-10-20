// Report-and-optionally-clean duplicate `generation_costs` rows for the same
// image generation (item 4 — OR-02's one-row-per-image guarantee
// was only fixed going forward by 7b6866b/1fc23dd; any image billed under
// the old code path before that fix can still have 2+ rows live in prod).
//
// A "duplicate pair" is two succeeded, call_type='image' rows in the same
// session with the same chunk_index and the same provider_cost_usd, created
// within WINDOW_SECONDS of each other — the old double-log path always
// wrote the same cost twice back-to-back, so timing + cost + chunk_index is
// enough to identify it without needing an images.generation_cost_id link
// (pre-fix rows may predate that column's backfill).
//
// Usage:
//   npm run costs:dedupe -- [--campaign <campaignId>] [--window-seconds N]
// Dry run by default: only reports what it found. Pass --apply to actually
// delete the later (duplicate) row of each pair, keeping the earliest.
//
// Per instructions: NEVER run this against the live DB (not
// even dry-run) without the operator's explicit go-ahead — this script only exists
// so the decision is ready when he wants it.
import pg from "pg";
import { config } from "../src/config.js";

const { Pool } = pg;

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i !== -1 ? process.argv[i + 1] : undefined;
}
const apply = process.argv.includes("--apply");
const windowSeconds = Number.parseInt(arg("window-seconds") ?? "5", 10);
if (!Number.isFinite(windowSeconds) || windowSeconds <= 0) {
  console.error("Usage: costs-dedupe-images.ts [--campaign <campaignId>] [--window-seconds N] [--apply]");
  process.exit(1);
}

interface DupRow {
  id: string;
  session_id: number;
  chunk_index: number;
  provider_cost_usd: string;
  created_at: Date;
}

async function main() {
  const campaignId = arg("campaign");
  const pool = new Pool({ connectionString: config.databaseUrl });
  try {
    // Groups by the fields that identify "the same image's cost row": same
    // session, same chunk, same billed amount. image-cost.test.ts's own
    // post-fix invariant is "1 row per image" — any group with >1 row here
    // is exactly the regression this script exists to find.
    const groupsRes = await pool.query<{ session_id: number; chunk_index: number; provider_cost_usd: string; ids: string[] }>(
      `SELECT session_id, chunk_index, provider_cost_usd, array_agg(id ORDER BY created_at ASC) AS ids
       FROM generation_costs
       WHERE call_type = 'image' AND succeeded = true AND session_id IS NOT NULL AND chunk_index IS NOT NULL
         ${campaignId ? "AND campaign_id = $1" : ""}
       GROUP BY session_id, chunk_index, provider_cost_usd
       HAVING count(*) > 1`,
      campaignId ? [campaignId] : [],
    );

    if (groupsRes.rowCount === 0) {
      console.log("No candidate duplicate image-cost rows found — nothing to do.");
      return;
    }

    let confirmedGroups = 0;
    let confirmedDupes = 0;
    for (const group of groupsRes.rows) {
      const rowsRes = await pool.query<DupRow>(
        `SELECT id, session_id, chunk_index, provider_cost_usd, created_at FROM generation_costs WHERE id = ANY($1) ORDER BY created_at ASC`,
        [group.ids],
      );
      // Only rows actually within the timing window of the EARLIEST row in
      // the group are treated as the same duplicate incident — two
      // genuinely separate image generations for the same chunk (a manual
      // regenerate hours later) can coincidentally share a cost and must
      // not be collapsed.
      const [first, ...rest] = rowsRes.rows;
      const withinWindow = rest.filter((r) => (r.created_at.getTime() - first.created_at.getTime()) / 1000 <= windowSeconds);
      if (withinWindow.length === 0) continue;

      confirmedGroups++;
      confirmedDupes += withinWindow.length;
      console.log(`\nsession ${group.session_id} chunk ${group.chunk_index} ($${group.provider_cost_usd}): ${withinWindow.length + 1} row(s) — keeping ${first.id} (${first.created_at.toISOString()})`);
      for (const dup of withinWindow) {
        console.log(`  would delete ${dup.id} (${dup.created_at.toISOString()}, +${((dup.created_at.getTime() - first.created_at.getTime()) / 1000).toFixed(1)}s)`);
      }

      if (apply) {
        await pool.query(`DELETE FROM generation_costs WHERE id = ANY($1)`, [withinWindow.map((r) => r.id)]);
      }
    }

    if (confirmedGroups === 0) {
      console.log(`${groupsRes.rowCount} candidate group(s) found, but none within the ${windowSeconds}s window — likely coincidental cost matches, not duplicates. Nothing to do.`);
      return;
    }
    console.log(apply
      ? `\nDeleted ${confirmedDupes} duplicate row(s) across ${confirmedGroups} group(s).`
      : `\nDry run only — would delete ${confirmedDupes} duplicate row(s) across ${confirmedGroups} group(s). Re-run with --apply to write.`);
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
