import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import path from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = path.dirname(fileURLToPath(import.meta.url));

// Source lives in public-src/, built into public/app/ (served by Express as
// a static mount — see src/server/server.ts). base: "/app/" matches that
// mount so asset URLs resolve correctly regardless of which tab route the
// app was loaded under (client-side routing means index.html can be served
// for many different paths).
export default defineConfig({
  root: rootDir,
  base: "/app/",
  plugins: [react(), tailwindcss()],
  build: {
    outDir: "../public/app",
    emptyOutDir: true,
  },
  server: {
    port: 5173,
    proxy: {
      "/api": "http://localhost:9004",
      "/events": "http://localhost:9004",
      "/media": "http://localhost:9004",
    },
  },
});
