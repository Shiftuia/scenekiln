# Image generation pipeline — audit (2026-09-19)

Ground truth for eliminating merged-character / face-drift / stray-line /
redundant-object artifacts (root idea the root image-artifact idea). Investigation only, no
code changed. Historical images + exact prompts are attached to kanban task
the image-sample review and saved at `the operator's image-artifact samples (not in this repository)`
(not committed to this repo — campaign data, not code).

## 1. Call chain (user speech -> stored image)

1. Browser `MediaRecorder` (`public/control/index.html`) records mic audio,
   POSTs finished chunks to the server.
2. `SessionManager.createChunk()` (`src/session/session-manager.ts:593-607`)
   persists a `ChunkRecord`; `RecordingController` runs chunks through
   `processChunk()` (`src/pipeline/chunk-processor.ts:54-236`) sequentially.
3. `processChunk()`: audio -> transcript (59-111) -> scene analysis
   (116-157) -> image (163-235). Every stage catches its own errors
   (`handleFailure()`, line 295); one stage failing never throws past the
   chunk.
4. Scene analysis = two LLM calls:
   - **Analyst** (`runAnalyst()`, `src/llm/scene-analysis.ts:127-152`),
     system prompt `prompts/analyst.md` (v5). Produces `current_scene`
     (location/description/characters_present) — explicitly forbidden from
     describing party appearance.
   - **Prompt writer** (`runPromptWriter()`, `scene-analysis.ts:223-257`),
     system prompt `prompts/prompt-writer.md` (v1), only called when the
     analyst set `generate_image: true`. Turns `current_scene` into
     shot/environment/lighting/characters[]/focal_element, flattened by
     `renderSceneDirection()` (lines 260-266) into `analysis.image_prompt`.
5. `composeImagePrompt()` (`src/image/compose-prompt.ts:120-160`) — pure
   code, no LLM — concatenates: world anchor -> campaign style prompt ->
   `"Scene: " + image_prompt` -> one bullet per present character (roster
   `visual` card + action) -> reference/identity closing instruction.
6. `sanitizeImagePromptDetailed()` (`src/image/prompt-sanitizer.ts`) does a
   regex-only gore/violence word substitution before the request.
7. `OpenRouterImageProvider.generateImage()` (`src/image/openrouter.ts`)
   POSTs to OpenRouter images endpoint; response buffer written straight to
   `data/campaigns/<id>/sessions/<sid>/images/chunk-NNN.jpg` — no
   post-processing.

Full file-by-file detail (prompt assembly internals, state model, reference
image plumbing) already written up in
`the operator's image-prompt notes (not in this repository)` — that
document is the authoritative deep-dive; this file is the audit summary +
evidence log for this task.

## 2. Prompt template — verbatim structure

No single static template; `composeImagePrompt()` assembles 4-5 blocks,
joined by blank lines:

```
World and era: Dungeons & Dragons dark fantasy; a pre-industrial medieval
magical world. No modern technology: no electricity, phones, cars,
skyscrapers, contemporary clothing, or contemporary objects.

<campaign.stylePrompt, verbatim>

Scene: <flattened prompt-writer output: shot + environment + lighting_mood
+ characters[].action/pose (LLM writes this per character but it's
discarded — compose-prompt.ts rebuilds character text from the roster
visual card, see below) + focal_element>

Characters in this scene (N):
- <Name>: <roster visual card sentence>. <"Currently in the form of X" if
  transformed>. <"Now: <action>" if the prompt-writer supplied one>.
(one bullet per present character, in roster order)

<reference-photo/crop instruction, if any reference images attached>
The written visual card is authoritative: when it conflicts with an
attached photo, follow the written visual details.
Keep these identities exactly as described; exactly N party member(s), do
not add or remove any.
```

Campaign `stylePrompt` in production (`001-campaign`), verbatim:

> Photorealistic live-action fantasy film still, shot on 35mm anamorphic.
> Grounded high-fantasy realism: natural anatomy, real skin and fabric
> textures, practical costumes. Natural cinematic lighting with
> atmospheric depth, subtle film grain, earthy slightly muted colour
> grade. Premium big-budget cinematography.

Full system prompts: `prompts/analyst.md` (v5), `prompts/prompt-writer.md`
(v1) — both version-stamped, both loaded once per process (edit requires a
restart, no hot reload).

## 3. Parameter table (current production config)

| Param | Value | Source |
|---|---|---|
| Image model | `black-forest-labs/flux.2-pro` | `config.ts:47`, default; overridable by `IMAGE_MODEL` env or admin settings |
| Analyst LLM | `google/gemini-3.1-flash-lite`, temp 0.2, maxTokens 2000, reasoningEffort minimal | `config.ts:41`, `scene-analysis.ts:127-152` |
| Prompt-writer LLM | `google/gemini-3.5-flash`, temp 0.5, maxTokens 2000, reasoningEffort minimal | `config.ts:45`, `scene-analysis.ts:223-257` |
| Resolution / size | not sent at all | `openrouter.ts:17-22` — no width/height param exists |
| Aspect ratio | hardcoded `"16:9"` | `chunk-processor.ts:259,279`; TS type only allows this literal (`provider.ts:8`) |
| Steps / sampler / scheduler | not sent — no such param in the request body or type | `openrouter.ts` |
| Guidance / CFG | not sent | `openrouter.ts` |
| Negative prompt | **none, ever** | `openrouter.ts` |
| Seed | **none, ever** — every call is an independent roll | `openrouter.ts` |
| n (images per call) | hardcoded `1` | `openrouter.ts:21` |
| Reference images | `input_references`, only per-character crops (group photo mode is dead code — see §4) | `openrouter.ts:24-32`, `reference-set.ts:24-53` |
| Retries | exactly 1, moderation-triggered only; any other failure -> chunk FAILED, no retry | `chunk-processor.ts:251-287` |
| Timeout | 120s per call (`REQUEST_TIMEOUT_MS`, `src/openrouter/client.ts`) | prior audit the prior code audit, not re-verified line-by-line here |
| Cost per image | not tracked/logged anywhere in this codebase | confirmed absent — no cost field on `ChunkRecord` or in logs |
| Prompt length cap | none | confirmed — no truncation anywhere from `composeImagePrompt()` to the request body |

## 4. Character reference / identity persistence

- Per-character reference crop: `data/campaigns/<id>/refs/<characterId>.<ext>`
  (`CampaignManager.setCharacterReference()`), one manual upload per
  character, no seed/embedding stored alongside it.
- Campaign group photo: `campaign-photo.<ext>` + downscaled derivative,
  **configured as `referenceMode: "crops+group"` but never actually sent**
  — `buildReferenceSet()` (`src/image/reference-set.ts:33-53`) ignores the
  mode and only ever pushes per-character crops. Confirmed live in
  `001-campaign/campaign.json`: `"referenceMode": "crops+group"` while the
  code path only attaches crops.
- No seed is ever persisted or reused per character — none is sent to the
  provider at all (see §3).
- No embeddings of any kind exist in this codebase (grepped; only the
  fuzzy string-match `namesMatch()` in `compose-prompt.ts`).
- Character identity text ("visual card") lives in
  `data/campaigns/<id>/campaign.json` -> `characters[].visual`, edited only
  via the roster UI; it does not change between chunks within a session.

## 5. Evidence: image composition review (anonymized)

All 14 images + `cover.jpg` (campaign reference photo) copied with their
exact `composedImagePrompt` to `the operator's image-artifact samples (not in this repository)`
and attached to task the image-sample review. Per-image visual findings (checked one by
one with vision inspection, not assumed):

| chunk | headcount in prompt | figures actually rendered | artifact observed |
|---|---|---|---|
| 001 | 3 | 3 party + 1 blurred NPC foreground | none obvious — correct count, clean |
| 003 | 3 | **2** (fighter, archer) | **missing character** — mage not rendered despite "exactly 3 party members, do not add or remove any" |
| 004 | 3 | **4** distinct human figures (jumping woman, crouching dwarf, plus two extra unexplained bystanders posed like party members in the mid-ground) | **redundant/extra figures** — clearest hit on failure mode (d); model added people beyond the 3 named |
| 005 | 3 | **2** (fighter, archer) | missing character again (mage absent) |
| 006 | 3 | 3 | none obvious |
| 007 | 3 | **2** (fighter, background woman) | missing character |
| 008 | 3 | 3 | none obvious, though composition is dim/busy |
| 009 | 3 | 3, but split across three separate side-by-side "rooms" in one frame | odd tiled composition — likely from the prompt-writer's `shot` field being ambiguous, not a merge, but a compositional artifact worth flagging |
| 010 | 3 (+2 named NPCs) | 3 party + 2 NPCs | correct, NPCs match prompt text |
| 011 | 3 (+2 named NPCs) | looks correct, several extra background bystanders (consistent with "crowd", not a defect) | none obvious |
| 012 | 3 (+1 orc NPC) | 3 + orc, correct | none obvious |
| 013 | 3 (+1 NPC) | 3 + NPC, correct | none obvious |
| 014 | 3 (+1 NPC) | 3 + NPC, correct | none obvious |
| 015 | 3 | 3, correct | clean — best image in the set |
| cover.jpg (campaign reference) | n/a (manual upload, not generated by this pipeline) | **4** figures | reference photo itself has a 4th person not on the current 3-person roster — currently harmless since group-photo mode is dead code (§4), but a live risk if that mode is ever re-enabled |

No literal "two characters merged into one body" (fused torso/faces) was
found in this specific 14-image sample — the dominant observed defects in
this batch are **undercounting** (chunks 003, 005, 007: a named party
member silently omitted from a 3-person scene) and one clear
**overcounting** (chunk 004: extra unexplained figures). Anatomy
glitches/stray lines were not visually obvious at the resolution inspected
in this sample; a merged-body defect may be present in other historical
sessions not covered by this one (only one session directory exists on
disk currently — see gap note below).

**Gap**: this campaign has only one recorded session on disk
(`2026-01-01_120000-demo`, 14 completed images). the operator's reported "two
characters merging into one body" and "face drift" symptoms are not
reproduced in this sample set — either they occurred in a session that was
since deleted/rotated, or they're rarer than the count-mismatch defects
found here. Whoever picks up the benchmark-harness task (the benchmark-harness work)
should treat count-mismatch (missing/extra figures) as a confirmed,
reproducible defect class from this data, and treat merge/face-drift as
plausible-but-unconfirmed pending either more historical sessions or new
test generations.

## 6. Suspected contributors to the four reported failure modes

Ranked by directness of evidence (see also
`the operator's image-prompt notes (not in this repository)` §8 for
the original code-reading pass this builds on):

1. **No negative prompt at all** (confirmed, §3) — flux.2-pro is never
   told to avoid merged limbs/extra people/artifacts; total absence is a
   real gap regardless of a specific incident.
2. **No seed control** (confirmed, §3) — every retry is a fully
   independent roll; no way to lock in a good result or diagnose a bad one
   deterministically.
3. **No headcount enforcement beyond a text instruction** (confirmed by
   evidence: chunks 003/005/007 undercounted, chunk 004 overcounted, despite
   the prompt's explicit "exactly N party members, do not add or remove
   any" line every time) — this is the single most directly evidenced
   defect in this audit: the instruction is present but not obeyed roughly
   30% of the time in this 14-image sample.
4. **Multiple named characters in one text block with no positional
   anchoring** (confirmed by code reading, §2) — each character gets a full
   appearance paragraph but no explicit spatial instruction ("Mira Thornfield on the
   left") beyond whatever the prompt-writer's free-text `shot` field
   supplies inconsistently (chunk 009's tiled-rooms artifact is a plausible
   symptom of this).
5. **Group-photo reference mode configured but dead code** (confirmed,
   §4) — `referenceMode: "crops+group"` is stored and shown as active in
   settings but `buildReferenceSet()` never attaches the group photo,
   silently degrading identity grounding for any character without an
   individual crop.
6. **No post-generation quality check or automatic reroll** (confirmed,
   §3 retries row) — any of the above defects reaches the TV on the first
   and only roll; there's no vision-critique pass to catch a wrong headcount
   or a garbled figure before display.

## Explicit non-findings

- No resolution, step count, sampler, scheduler, or CFG parameter exists to
  tune — flux.2-pro via this OpenRouter integration doesn't expose them
  here (no code change would add them without touching both
  `GenerateImageRequest` and `openrouter.ts`'s body builder).
- No cost-per-image tracking exists anywhere in the codebase.
- This sample did not reproduce a literal merged-body or clear face-drift
  incident; the confirmed defects here are headcount mismatches (missing
  and extra figures), which is itself listed among the four originally
  reported symptoms ("unrelated, obviously redundant objects in frame").
