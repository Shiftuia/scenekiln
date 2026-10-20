import type { Server } from "node:http";
import type pg from "pg";
import { sendDiscordAlert } from "../costs/spend-guard.js";

const SHUTDOWN_TIMEOUT_MS = 10_000;

type Exit = (code?: number) => never;

/** Stops new HTTP work, gives active requests ten seconds, then closes Postgres. */
export function installShutdownHandlers(server: Server, pool: pg.Pool, stopBoss?: () => Promise<void>, exit: Exit = process.exit): void {
  let shuttingDown = false;

  const shutdown = async (reason: string, code: number) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.error(`[shutdown] ${reason}`);
    await new Promise<void>((resolve) => {
      const timeout = setTimeout(() => {
        console.error(`[shutdown] timed out after ${SHUTDOWN_TIMEOUT_MS / 1000}s; closing remaining connections`);
        server.closeAllConnections();
        resolve();
      }, SHUTDOWN_TIMEOUT_MS);
      timeout.unref();
      server.close(() => {
        clearTimeout(timeout);
        resolve();
      });
    });
    if (stopBoss) await stopBoss().catch((err) => console.error("[shutdown] pg-boss stop failed:", err));
    await pool.end();
    exit(code);
  };

  const fatal = (kind: string, error: unknown) => {
    const stack = error instanceof Error ? error.stack ?? error.message : String(error);
    console.error(`[fatal] ${kind}: ${stack}`);
    void sendDiscordAlert(`⚠️ scenekiln fatal ${kind}\n\`\`\`\n${stack}\n\`\`\``);
    void shutdown(kind, 1);
  };

  process.once("SIGTERM", () => { void shutdown("SIGTERM", 0); });
  process.once("SIGINT", () => { void shutdown("SIGINT", 0); });
  process.once("unhandledRejection", (reason) => fatal("unhandledRejection", reason));
  process.once("uncaughtException", (error) => fatal("uncaughtException", error));
}
