import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { chromium, type Browser } from "playwright";

// The page's own poll() hits a relative /api/... URL which 404s/fails against
// file://, but that's caught internally (see onPollFailure) and irrelevant to
// the fullscreen toggle under test, so loading the static file directly
// avoids standing up the full server + DB just for this.
const tvUrl = `file://${path.resolve("public/tv/index.html")}`;

test("TV page: F toggles fullscreen (stubbed), Ctrl+F is ignored, and the hint fades", async () => {
  let browser: Browser | undefined;
  try {
    browser = await chromium.launch({ headless: true, args: ["--no-sandbox", "--disable-dev-shm-usage"] });
    const page = await browser.newPage();

    // Headless Chromium has no real fullscreen; stub the Fullscreen API so the
    // page's own toggle logic is exercised and observable via call counts and
    // the fullscreenchange event the page already listens for.
    await page.addInitScript(`
      (function () {
        let el = null;
        Object.defineProperty(document, "fullscreenElement", { get: () => el });
        window.__requestCalls = 0;
        window.__exitCalls = 0;
        Element.prototype.requestFullscreen = function () {
          window.__requestCalls++;
          el = this;
          document.dispatchEvent(new Event("fullscreenchange"));
          return Promise.resolve();
        };
        document.exitFullscreen = function () {
          window.__exitCalls++;
          el = null;
          document.dispatchEvent(new Event("fullscreenchange"));
          return Promise.resolve();
        };
      })();
    `);

    await page.goto(tvUrl);

    const isFullscreen = () => page.evaluate(() => !!document.fullscreenElement);
    const calls = () => page.evaluate(() => ({
      requests: (window as unknown as Record<string, number>).__requestCalls,
      exits: (window as unknown as Record<string, number>).__exitCalls,
    }));

    assert.equal(await isFullscreen(), false, "starts out of fullscreen");

    await page.keyboard.press("F");
    assert.equal(await isFullscreen(), true, "F enters fullscreen");
    assert.deepEqual(await calls(), { requests: 1, exits: 0 });

    await page.keyboard.press("F");
    assert.equal(await isFullscreen(), false, "F again exits fullscreen");
    assert.deepEqual(await calls(), { requests: 1, exits: 1 });

    await page.keyboard.down("Control");
    await page.keyboard.press("F");
    await page.keyboard.up("Control");
    assert.equal(await isFullscreen(), false, "Ctrl+F is ignored");
    assert.deepEqual(await calls(), { requests: 1, exits: 1 }, "Ctrl+F must not call either fullscreen API");

    // Hint starts visible, then fades a few seconds after load.
    const hintVisible = () => page.evaluate(() => document.getElementById("fullscreenHint")!.classList.contains("visible"));
    assert.equal(await hintVisible(), true, "hint visible shortly after load");
    await page.waitForTimeout(5200);
    assert.equal(await hintVisible(), false, "hint fades out after a few seconds");

    // Hint must not reappear while in fullscreen.
    await page.keyboard.press("F");
    assert.equal(await isFullscreen(), true);
    assert.equal(await hintVisible(), false, "hint stays hidden in fullscreen");
  } finally {
    await browser?.close();
  }
});

test("TV page: overlay fades out after timeout, reappears on key press, I toggles it, and session id is never in DOM", async () => {
  let browser: Browser | undefined;
  try {
    browser = await chromium.launch({ headless: true, args: ["--no-sandbox", "--disable-dev-shm-usage"] });
    const page = await browser.newPage();

    await page.addInitScript(`
      (function () {
        let el = null;
        Object.defineProperty(document, "fullscreenElement", { get: () => el });
        Element.prototype.requestFullscreen = function () {
          el = this;
          document.dispatchEvent(new Event("fullscreenchange"));
          return Promise.resolve();
        };
        document.exitFullscreen = function () {
          el = null;
          document.dispatchEvent(new Event("fullscreenchange"));
          return Promise.resolve();
        };
        window.fetch = async (url) => {
          if (String(url).includes('/api/campaigns/')) {
            return {
              status: 200,
              ok: true,
              json: async () => ({
                id: "secret-session-id-1234",
                campaignId: "c1",
                name: "Уезжаем на корабле",
                images: ["http://example/1.png", "http://example/2.png"],
                isFresh: false,
                processing: { active: false },
              }),
            };
          }
          return { status: 404, ok: false };
        };
      })();
    `);

    await page.goto(tvUrl);

    // Give poll() a moment to settle
    await page.waitForTimeout(300);

    const isVisible = (id: string) => page.evaluate((elId) => document.getElementById(elId)?.classList.contains("visible"), id);

    // Raw session id must never appear in DOM text
    const bodyText = await page.evaluate(() => document.body.innerText);
    assert.ok(!bodyText.includes("secret-session-id-1234"), "session id must not be in DOM text");

    // Initially overlay elements are visible (within the first 3s)
    assert.equal(await isVisible("identityLabel"), true, "identityLabel visible on load");
    assert.equal(await isVisible("positionBadge"), true, "positionBadge visible on load");
    assert.equal(await isVisible("fullscreenHint"), true, "fullscreenHint visible on load");

    // After ~3s timeout, overlay fades out
    await page.waitForTimeout(3200);
    assert.equal(await isVisible("identityLabel"), false, "identityLabel hidden after timeout");
    assert.equal(await isVisible("positionBadge"), false, "positionBadge hidden after timeout");
    assert.equal(await isVisible("fullscreenHint"), false, "fullscreenHint hidden after timeout");

    // Any key press brings overlay back for ~3s
    await page.keyboard.press("ArrowLeft");
    assert.equal(await isVisible("identityLabel"), true, "identityLabel appears on key press");
    assert.equal(await isVisible("positionBadge"), true, "positionBadge appears on key press");
    assert.equal(await isVisible("fullscreenHint"), true, "fullscreenHint appears on key press");

    // Fades out again
    await page.waitForTimeout(3200);
    assert.equal(await isVisible("identityLabel"), false, "identityLabel hidden again after timeout");

    // 'I' key toggles overlay permanently
    await page.keyboard.press("KeyI");
    assert.equal(await isVisible("identityLabel"), true, "identityLabel visible after pressing I");
    assert.equal(await isVisible("positionBadge"), true, "positionBadge visible after pressing I");
    assert.equal(await isVisible("fullscreenHint"), true, "fullscreenHint visible after pressing I");

    // Wait more than 3s to prove it's permanent
    await page.waitForTimeout(3500);
    assert.equal(await isVisible("identityLabel"), true, "identityLabel remains visible while pinned by I");
    assert.equal(await isVisible("positionBadge"), true, "positionBadge remains visible while pinned by I");
    assert.equal(await isVisible("fullscreenHint"), true, "fullscreenHint remains visible while pinned by I");

    // Pressing 'I' again unpins / hides the overlay
    await page.keyboard.press("KeyI");
    assert.equal(await isVisible("identityLabel"), false, "identityLabel hidden after unpinning with I");
    assert.equal(await isVisible("positionBadge"), false, "positionBadge hidden after unpinning with I");
    assert.equal(await isVisible("fullscreenHint"), false, "fullscreenHint hidden after unpinning with I");
  } finally {
    await browser?.close();
  }
});
