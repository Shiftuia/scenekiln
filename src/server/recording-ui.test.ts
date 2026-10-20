import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { Script } from "node:vm";

const html = await readFile("public/control/index.html", "utf8");
const script = html.split("<script>")[1].split("</script>")[0];

test("control panel script parses", () => {
  new Script(script);
});

test("visual cards are internal: the roster editor exposes only user-controlled source inputs", () => {
  assert.doesNotMatch(html, /id="ed-visual"/);
  assert.doesNotMatch(html, /id="ed-pos"/);
  assert.doesNotMatch(html, /Generate from campaign photo|Save all appearance cards/);
  assert.match(html, /id="ed-name"/);
  assert.match(html, /id="ed-desc"/);
  assert.match(html, /id="ed-player"/);
  assert.match(html, /description takes priority/i);
});

test("control page presents global readiness feedback and disables session creation until it is ready", () => {
  assert.match(html, /id="visualReadiness"/);
  assert.match(html, /id="retryVisualsBtn"/);
  assert.match(html, /id="readinessPhotoBtn"/);
  assert.match(script, /CAMPAIGN_PHOTO_REQUIRED/);
  assert.match(script, /VISUALS_GENERATING/);
  assert.match(script, /VISUALS_STALE/);
  assert.match(script, /createSessionBtn'\)\.disabled = recordingStarting \|\| state\.recording \|\| !visualReadiness\?\.ready/);
  assert.match(script, /addEventListener\('visual-state'/);
});

test("new-session readiness is fetched on demand and the retry action uses the background workflow endpoint", () => {
  assert.match(script, /function refreshVisualReadiness\(\)/);
  assert.match(script, /\/api\/campaigns\/\$\{id\}\/readiness/);
  assert.match(script, /\/api\/campaigns\/\$\{currentCampaignId\}\/visuals\/retry/);
  assert.match(script, /newSessionBtn'\)\.onclick = \(\) => .*refreshVisualReadiness\(\)/);
});

test("visual retry reports request failures instead of leaving the operator without feedback", () => {
  assert.match(script, /\$\('retryVisualsBtn'\)\.onclick = async \(\) => \{\s*try \{/);
  assert.match(script, /Could not retry appearances:/);
});

test("recording controls remain explicit; neither creating nor continuing a session starts the microphone", () => {
  assert.match(script, /createSessionBtn'\)\.onclick = async \(\) =>/);
  assert.match(script, /recordBtn'\)\.onclick = async \(\) =>/);
  const createBlock = script.slice(script.indexOf("$('createSessionBtn').onclick"), script.indexOf("$('recordBtn').onclick"));
  assert.doesNotMatch(createBlock, /beginBrowserRecordingForActiveSession/);
});

/* ---------- "who's talking" speaker attribution is no longer
   surfaced by this legacy page (recording UI + rollcall recording moved to
   the React /app); backend routes/redaction untouched. */
