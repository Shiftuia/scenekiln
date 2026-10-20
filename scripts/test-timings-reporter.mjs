// Custom node:test reporter: aggregates per-file test duration and prints
// the top 10 slowest files at the end. Usage: --test-reporter=./scripts/test-timings-reporter.mjs
const durations = new Map();

export default async function* timingsReporter(source) {
  for await (const event of source) {
    if ((event.type === "test:pass" || event.type === "test:fail") && event.data.file && event.data.details?.type !== "suite") {
      const prev = durations.get(event.data.file) ?? 0;
      durations.set(event.data.file, prev + (event.data.details?.duration_ms ?? 0));
    }
    yield "";
  }
  const sorted = [...durations.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10);
  let out = "\nTop 10 slowest test files (sum of per-test durations, ms):\n";
  for (const [file, ms] of sorted) out += `  ${ms.toFixed(0).padStart(8)}  ${file}\n`;
  yield out;
}
