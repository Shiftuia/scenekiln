#!/usr/bin/env node
import * as esbuild from "esbuild";
import { readdirSync, copyFileSync, symlinkSync, existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const scriptsDir = path.join(rootDir, "scripts");
const outDir = path.join(rootDir, "dist", "scripts");

if (!existsSync(outDir)) {
  mkdirSync(outDir, { recursive: true });
}

function findTsFiles(dir) {
  const entries = readdirSync(dir, { withFileTypes: true });
  const results = [];
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory() && e.name !== "git-hooks") {
      results.push(...findTsFiles(full));
    } else if (e.isFile() && e.name.endsWith(".ts")) {
      results.push(full);
    }
  }
  return results;
}

const tsFiles = findTsFiles(scriptsDir);

if (tsFiles.length > 0) {
  esbuild.buildSync({
    entryPoints: tsFiles,
    platform: "node",
    format: "esm",
    outdir: outDir,
    outbase: scriptsDir,
    logLevel: "warning",
  });
}

const entries = readdirSync(scriptsDir, { withFileTypes: true });
for (const e of entries) {
  if (e.isFile() && e.name.endsWith(".mjs") && e.name !== "build-scripts.mjs") {
    copyFileSync(path.join(scriptsDir, e.name), path.join(outDir, e.name));
  }
}

const distSrc = path.join(rootDir, "dist", "src");
if (!existsSync(distSrc)) {
  symlinkSync(".", distSrc);
}
