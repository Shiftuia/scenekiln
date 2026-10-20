import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";

const html = await readFile("public/tv/index.html", "utf8");
const script = html.split("<script>")[1].split("</script>")[0];

function fakeImage() {
  return {
    _src: undefined as string | undefined,
    onload: null as null | (() => void),
    onerror: null as null | (() => void),
    classList: {
      list: new Set<string>(),
      add(name: string) { this.list.add(name); },
      remove(name: string) { this.list.delete(name); },
      toggle(name: string, on: boolean) { if (on) this.list.add(name); else this.list.delete(name); },
      contains(name: string) { return this.list.has(name); },
    },
    style: {} as Record<string, unknown>,
    removeAttribute() { this._src = undefined; },
    set src(v: string) { this._src = v; },
    get src() { return this._src as string; },
  };
}

test("a failed image load keeps the previous frame and retries the same URL with backoff instead of getting stuck", () => {
  const imgA = fakeImage();
  const imgB = fakeImage();
  const placeholder = { style: {} as Record<string, unknown>, textContent: "" };
  const contextBadge = { classList: { toggle() {}, remove() {} } };
  const timers: { fn: () => void; delay: number }[] = [];
  const sandbox = {
    document: {
      getElementById: (id: string) => (id === "imgA" ? imgA : id === "imgB" ? imgB : id === "placeholder" ? placeholder : contextBadge),
      addEventListener: () => {},
    },
    window: { location: { pathname: "/campaign/c/session/s/tv" } },
    requestAnimationFrame: (fn: () => void) => fn(),
    setTimeout: (fn: () => void, delay: number) => { timers.push({ fn, delay }); return timers.length; },
    clearTimeout: () => {},
    setInterval: () => {},
    fetch: async () => ({ status: 204, ok: false }),
  };
  const run = runInNewContext(`
    ${script.slice(0, script.indexOf("// URL is"))}
    showImage;
  `, sandbox);

  // First image loads successfully — it becomes the visible frame.
  run("http://example/scene-1.png", false);
  imgA.onload!();
  assert.ok(imgA.classList.contains("visible"));

  // A new URL arrives on the other layer; while it's loading the previously
  // visible frame must not be touched, and a failed load must schedule a retry.
  run("http://example/scene-2.png", false);
  assert.equal(timers.length, 0, "no retry scheduled until onerror actually fires");
  imgB.onerror!();
  assert.equal(timers.length, 1, "a failed load should schedule exactly one retry");
  assert.ok(timers[0].delay > 0);
  assert.ok(imgA.classList.contains("visible"), "the last good frame must still be shown after a failed load");
  assert.ok(!imgB.classList.contains("visible"), "the failed layer must not be revealed");

  // The scheduled retry re-issues the same URL (with a fresh cache-buster).
  timers[0].fn();
  assert.match(imgB._src ?? "", /^http:\/\/example\/scene-2\.png\?t=/);

  // A later poll superseding the URL before the retry fires must cancel the
  // stale retry path (showImage() clears retry state whenever the target changes).
  run("http://example/scene-3.png", false);
  imgA.onerror!();
  assert.equal(timers.length, 2);
});

// §2/§3: poll() must toggle the processing indicator purely
// off the server's `processing.active` field — no separate client-side
// timeout/heuristic duplicating that source of truth.
test("poll() shows the processing indicator while processing.active is true and hides it once a chunk completes", async () => {
  function fakeBadge() {
    return { classList: { list: new Set<string>(), toggle(n: string, on: boolean) { if (on) this.list.add(n); else this.list.delete(n); }, add(n: string) { this.list.add(n); }, remove(n: string) { this.list.delete(n); }, contains(n: string) { return this.list.has(n); } }, textContent: "" };
  }
  const indicator = fakeBadge();
  const elements: Record<string, unknown> = {
    imgA: fakeImage(), imgB: fakeImage(),
    placeholder: { style: {} as Record<string, unknown>, textContent: "" },
    contextBadge: fakeBadge(), positionBadge: fakeBadge(), identityLabel: fakeBadge(),
    pausedBadge: fakeBadge(), processingIndicator: indicator, connStatus: fakeBadge(),
  };
  let detail: Record<string, unknown> = { id: "s1", images: ["http://example/scene-1.png"], processing: { active: true } };
  const sandbox = {
    document: { getElementById: (id: string) => elements[id], addEventListener: () => {} },
    window: { location: { pathname: "/campaign/c/session/s/tv" } },
    requestAnimationFrame: (fn: () => void) => fn(),
    setTimeout: () => 0,
    clearTimeout: () => {},
    setInterval: () => {},
    fetch: async () => ({ status: 200, ok: true, json: async () => detail }),
  };
  const run = runInNewContext(`
    ${script.slice(0, script.indexOf("document.addEventListener('keydown'"))}
    poll;
  `, sandbox);

  await run();
  assert.ok(indicator.classList.contains("visible"), "processing.active true must show the indicator");

  detail = { id: "s1", images: ["http://example/scene-1.png"], processing: { active: false } };
  await run();
  assert.ok(!indicator.classList.contains("visible"), "processing.active false must hide the indicator");
});

// F14/F15: updatePositionBadge() shows the history position (and whether
// it's historical vs the latest), and must go blank once the session/images
// are cleared (e.g. after a 404) rather than leaving a stale count on screen.
test("F14/F15: updatePositionBadge reports N/total, flags historical vs latest, and clears when there is nothing to browse", () => {
  function run(images: unknown[], manualIndex: number) {
    const badge = { textContent: "", classList: { list: new Set<string>(), add(n: string) { this.list.add(n); }, remove(n: string) { this.list.delete(n); }, toggle(n: string, on: boolean) { if (on) this.list.add(n); else this.list.delete(n); }, contains(n: string) { return this.list.has(n); } } };
    runInNewContext(`
      let images = ${JSON.stringify(images)}, manualIndex = ${manualIndex};
      ${script.slice(script.indexOf("function updatePositionBadge"), script.indexOf("async function poll("))}
      updatePositionBadge();
    `, { document: { getElementById: () => badge } });
    return badge;
  }

  const none = run([], -1);
  assert.equal(none.classList.contains("visible"), false);

  const single = run(["a"], 0);
  assert.equal(single.classList.contains("visible"), false, "a single image has nothing to browse — no badge");

  const latest = run(["a", "b", "c"], 2);
  assert.equal(latest.classList.contains("visible"), true);
  assert.equal(latest.classList.contains("historical"), false);
  assert.equal(latest.textContent, "3 / 3");

  const historical = run(["a", "b", "c"], 0);
  assert.equal(historical.classList.contains("visible"), true);
  assert.equal(historical.classList.contains("historical"), true);
  assert.equal(historical.textContent, "1 / 3 (past)");
});

test("TV page: never shows raw session id in DOM text, uses session name or empty", async () => {
  function fakeBadge() {
    return { classList: { list: new Set<string>(), toggle(n: string, on: boolean) { if (on) this.list.add(n); else this.list.delete(n); }, add(n: string) { this.list.add(n); }, remove(n: string) { this.list.delete(n); }, contains(n: string) { return this.list.has(n); } }, textContent: "" };
  }
  const identityLabel = fakeBadge();
  const elements: Record<string, unknown> = {
    imgA: fakeImage(), imgB: fakeImage(),
    placeholder: { style: {} as Record<string, unknown>, textContent: "" },
    contextBadge: fakeBadge(), positionBadge: fakeBadge(), identityLabel,
    pausedBadge: fakeBadge(), processingIndicator: fakeBadge(), connStatus: fakeBadge(),
  };
  let detail: Record<string, unknown> = { id: "2026-10-01_204339-0b71", name: "Уезжаем на корабле", images: [] };
  const sandbox = {
    document: { getElementById: (id: string) => elements[id], addEventListener: () => {} },
    window: { location: { pathname: "/campaign/c/session/2026-10-01_204339-0b71/tv" } },
    requestAnimationFrame: (fn: () => void) => fn(),
    setTimeout: () => 0,
    clearTimeout: () => {},
    setInterval: () => {},
    fetch: async () => ({ status: 200, ok: true, json: async () => detail }),
  };
  const run = runInNewContext(`
    ${script.slice(0, script.indexOf("document.addEventListener('keydown'"))}
    poll;
  `, sandbox);

  await run();
  assert.equal(identityLabel.textContent, "Уезжаем на корабле");
  assert.ok(!identityLabel.textContent.includes("2026-10-01_204339-0b71"), "raw session id must not be in identityLabel");

  detail = { id: "2026-10-01_204339-0b71", images: [] };
  await run();
  assert.ok(!identityLabel.textContent.includes("2026-10-01_204339-0b71"), "raw session id must not be shown even when session has no name");
});

test("TV page: context badge shows 'Last time: <session name>' instead of 'FROM PREVIOUS SESSION'", async () => {
  function fakeBadge() {
    return { classList: { list: new Set<string>(), toggle(n: string, on: boolean) { if (on) this.list.add(n); else this.list.delete(n); }, add(n: string) { this.list.add(n); }, remove(n: string) { this.list.delete(n); }, contains(n: string) { return this.list.has(n); } }, textContent: "" };
  }
  const contextBadge = fakeBadge();
  const elements: Record<string, unknown> = {
    imgA: fakeImage(), imgB: fakeImage(),
    placeholder: { style: {} as Record<string, unknown>, textContent: "" },
    contextBadge, positionBadge: fakeBadge(), identityLabel: fakeBadge(),
    pausedBadge: fakeBadge(), processingIndicator: fakeBadge(), connStatus: fakeBadge(),
  };
  const detail: Record<string, unknown> = { id: "s-fresh", name: "Уезжаем на корабле", isFresh: true, images: ["http://example/prev.png"] };
  const sandbox = {
    document: { getElementById: (id: string) => elements[id], addEventListener: () => {} },
    window: { location: { pathname: "/campaign/c/session/s-fresh/tv" } },
    requestAnimationFrame: (fn: () => void) => fn(),
    setTimeout: () => 0,
    clearTimeout: () => {},
    setInterval: () => {},
    fetch: async () => ({ status: 200, ok: true, json: async () => detail }),
  };
  const run = runInNewContext(`
    ${script.slice(0, script.indexOf("document.addEventListener('keydown'"))}
    poll;
  `, sandbox);

  await run();
  assert.equal(contextBadge.textContent, "Last time: Уезжаем на корабле");
  assert.ok(contextBadge.classList.contains("visible"), "context badge must be visible for fresh sessions");

  // Check static HTML does not contain "From previous session"
  assert.ok(!html.includes("From previous session"), "HTML template must not contain 'From previous session'");
  assert.ok(!html.includes("FROM PREVIOUS SESSION"), "HTML template must not contain 'FROM PREVIOUS SESSION'");
});
