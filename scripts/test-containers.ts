import { spawn } from "node:child_process";
import { ensureTestPostgres, ensureTestMinio } from "../src/testing/testcontainers-setup.js";

const npmScript = process.argv[2] ?? "test";

async function main(): Promise<number> {
  delete process.env.TESTCONTAINERS_SHARED_RUN;
  const [postgres, minio] = await Promise.all([ensureTestPostgres(), ensureTestMinio()]);
  if (!postgres || !minio) throw new Error("Test runner must own both containers");
  let child: ReturnType<typeof spawn> | undefined;
  let interrupted = false;
  const interrupt = (signal: NodeJS.Signals) => {
    interrupted = true;
    if (child?.pid) {
      try { process.kill(-child.pid, signal); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
    }
  };
  const onTerm = () => interrupt("SIGTERM");
  const onInt = () => interrupt("SIGINT");
  process.on("SIGTERM", onTerm);
  process.on("SIGINT", onInt);
  try {
    child = spawn("npm", ["run", npmScript], {
      stdio: "inherit", detached: true,
      env: { ...process.env, TESTCONTAINERS_SHARED_RUN: "1" },
    });
    const code = await new Promise<number>((resolve, reject) => {
      child!.on("error", reject);
      child!.on("exit", (exitCode, signal) => resolve(signal ? 1 : (exitCode ?? 1)));
    });
    return interrupted ? 1 : code;
  } finally {
    process.off("SIGTERM", onTerm);
    process.off("SIGINT", onInt);
    await Promise.all([postgres.stop(), minio.stop()]);
  }
}

main().then((code) => { process.exitCode = code; }).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
