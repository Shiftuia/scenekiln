import pg from "pg";
import { config } from "../config.js";

const { Pool } = pg;

/** Single shared pool for the process — nothing queries it yet (see plans doc §9 card ordering); this only proves the connection and runs migrations on startup. */
export function createPool(): pg.Pool {
  return new Pool({ connectionString: config.databaseUrl });
}
