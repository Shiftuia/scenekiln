/*
 * Shared Express Swagger/OpenAPI mounting helper — copy this file verbatim
 * into any Node/Express service (do not reimplement per-service; if the
 * convention changes, update the copy in the operator's service template and re-sync).
 *
 * Usage in your server setup, after `const app = express()`:
 *
 *   import { mountSwagger } from "./swagger-docs.js";
 *   mountSwagger(app, serviceRoot); // serviceRoot = dir containing openapi.json + swagger-ui/
 *
 * Requires:
 *   - openapi.json in the service root (hand-written OpenAPI 3.0 spec —
 *     document every real route, including /health).
 *   - The vendored swagger-ui/ static assets copied into the service root
 *     (same folder as the Python template uses), with index.html.template
 *     renamed to index.html and <SERVICE_NAME> filled in.
 */
import path from "node:path";
import type { Express } from "express";
import express from "express";

export function mountSwagger(app: Express, serviceRoot: string): void {
  app.get("/openapi.json", (_req, res) => {
    res.sendFile(path.join(serviceRoot, "openapi.json"));
  });
  // Serve the UI directly at /docs (without Express static's /docs -> /docs/
  // redirect) so the documented endpoint itself returns HTTP 200.
  app.get("/docs", (_req, res) => {
    res.sendFile(path.join(serviceRoot, "swagger-ui", "index.html"));
  });
  app.use("/docs", express.static(path.join(serviceRoot, "swagger-ui")));
}
