import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

test("the control room keeps its responsive workspace guard", async () => {
  const html = await readFile("public/control/index.html", "utf8");
  assert.match(html, /\.workspace\s*\{/);
  assert.match(html, /@media\s*\(max-width:\s*\d+px\)/);
  assert.match(html, /overflow\s*:\s*auto/);
});
