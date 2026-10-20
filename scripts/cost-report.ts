// Cost report over generation_costs. Usage:
//   npx tsx scripts/cost-report.ts [--days N]
// Default: last 7 days.
import pg from "pg";
import { config } from "../src/config.js";
import { parseMicros, microsToUsdString } from "../src/costs/money.js";

const { Pool } = pg;

const daysArg = process.argv.indexOf("--days");
const days = daysArg !== -1 ? Number.parseInt(process.argv[daysArg + 1] ?? "7", 10) : 7;
if (!Number.isFinite(days) || days <= 0) {
  console.error("Usage: cost-report.ts [--days N] (N must be a positive integer)");
  process.exit(1);
}

interface Row {
  call_type: string;
  model: string;
  session_id: number | null;
  provider_cost_micros: string | null;
  succeeded: boolean;
}

async function main() {
  const pool = new Pool({ connectionString: config.databaseUrl });
  try {
    const { rows } = await pool.query<Row>(
      `SELECT call_type, model, session_id, provider_cost_micros, succeeded
       FROM generation_costs
       WHERE created_at >= now() - $1::interval
       ORDER BY created_at`,
      [`${days} days`],
    );

    if (rows.length === 0) {
      console.log(`No generation_costs rows in the last ${days} day(s).`);
      return;
    }

    // NULL = provider didn't report a cost ("we don't know"); 0 = confirmed free.
    // Keep them separate everywhere below — never coalesce null to 0.
    const known = rows.filter((r) => r.provider_cost_micros !== null);
    const nullCost = rows.filter((r) => r.provider_cost_micros === null);
    const totalMicros = known.reduce((sum, r) => parseMicros(sum + parseMicros(r.provider_cost_micros!)), 0);

    console.log(`Cost report — last ${days} day(s), ${rows.length} call(s)`);
    console.log(`Total spend (known-cost calls only): $${microsToUsdString(totalMicros)}`);
    console.log(`Calls with unknown (null) cost: ${nullCost.length} / ${rows.length}`);
    console.log();

    console.log("By call type:");
    const byType = groupSum(known, (r) => r.call_type);
    for (const [type, sum] of byType) console.log(`  ${type.padEnd(16)} $${microsToUsdString(sum)}`);
    console.log();

    console.log("By model:");
    const byModel = groupSum(known, (r) => r.model);
    for (const [model, sum] of byModel) console.log(`  ${model.padEnd(40)} $${microsToUsdString(sum)}`);
    console.log();

    const images = known.filter((r) => r.call_type === "image");
    if (images.length > 0) {
      const avgImage = Math.round(images.reduce((s, r) => parseMicros(s + parseMicros(r.provider_cost_micros!)), 0) / images.length);
      console.log(`Average cost per image: $${microsToUsdString(avgImage)} (n=${images.length})`);
    }

    const sessionSums = groupSum(known, (r) => String(r.session_id ?? "unassigned"));
    if (sessionSums.length > 0) {
      const avgSession = Math.round(sessionSums.reduce((s, [, v]) => parseMicros(s + v), 0) / sessionSums.length);
      console.log(`Average cost per session: $${microsToUsdString(avgSession)} (n=${sessionSums.length} session(s))`);
    }
    console.log();

    if (nullCost.length > 0) {
      console.log("Calls with unknown cost, by call type (data gap — check provider hook wiring):");
      const byTypeNull = countBy(nullCost, (r) => r.call_type);
      for (const [type, n] of byTypeNull) console.log(`  ${type.padEnd(16)} ${n}`);
    }

    const failed = rows.filter((r) => !r.succeeded);
    if (failed.length > 0) {
      console.log();
      console.log(`Failed calls (still billed if cost is non-null): ${failed.length}`);
    }
  } finally {
    await pool.end();
  }
}

function groupSum<T>(rows: T[], key: (r: T) => string): [string, number][] {
  const sums = new Map<string, number>();
  for (const r of rows) {
    const k = key(r);
    const cost = parseMicros((r as unknown as Row).provider_cost_micros!);
    sums.set(k, parseMicros((sums.get(k) ?? 0) + cost));
  }
  return [...sums.entries()].sort((a, b) => b[1] - a[1]);
}

function countBy<T>(rows: T[], key: (r: T) => string): [string, number][] {
  const counts = new Map<string, number>();
  for (const r of rows) {
    const k = key(r);
    counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1]);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
