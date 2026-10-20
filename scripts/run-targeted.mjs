import { ensureTestPostgres, ensureTestMinio } from "../src/testing/testcontainers-setup.ts";
import { spawn } from "node:child_process";

const files = process.argv.slice(2);
const [pg, minio] = await Promise.all([ensureTestPostgres(), ensureTestMinio()]);
let code = 1;
try {
  const child = spawn("npx", ["tsx", "--tsconfig", "public-src/tsconfig.json", "--import", "./src/testing/offline-network-guard.ts", "--test", "--test-force-exit", "--test-concurrency=2", ...files], { stdio: "inherit", env: process.env });
  code = await new Promise((resolve) => child.on("exit", (c, s) => resolve(s ? 1 : (c ?? 1))));
} finally {
  await Promise.all([pg.stop(), minio.stop()]);
  process.exit(code);
}
