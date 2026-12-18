# Speech-to-text with speaker diarization

Decision record for switching Scenekiln's transcription from Groq whisper to
OpenRouter `microsoft/mai-transcribe-2` with diarization (2026-09-09), and
the design for how speaker labels feed the scene analyst.

## What was verified live (2026-09-09, real session audio)

All calls went to `POST https://openrouter.ai/api/v1/audio/transcriptions`
with `model: microsoft/mai-transcribe-2`, `response_format: verbose_json`,
`language: ru`, `provider.options.azure.diarization.enabled: true`.

| Finding | Result |
| --- | --- |
| Input format `webm` (browser MediaRecorder, opus 48 kHz mono) | **400 "Provider returned 400"** |
| `ogg` (opus) | 400 |
| `m4a` | 400 (from the earlier standalone test) |
| `wav` 16 kHz mono | 200 |
| `mp3` 64 kbps mono | 200, transcript identical to wav |
| `flac` | 200 |
| 10.5-minute WAV, 20 MB | **400 "The selected model does not support large audio inputs"** |
| 10.5-minute MP3, 5 MB | 200 in 3.4 s, all 628 s transcribed (last word at 623 s) |
| 5.6-minute mixed MP3, 2 real speakers | 200, 23 segments, 505/506 words, 2 speaker indices |
| Diarization without the azure option | no `speaker` field at all |
| Speaker index stability across calls | **Restart at 0 every request.** The same 46 s two-speaker clip split in half: full clip labels A=0/B=1, first half labels A=1/B=0, second half A=0/B=1. |
| `azure.phraseList.phrases` (keyword biasing) | accepted (200), **no observable effect**. Microsoft's docs: phrase lists are supported only on mai-transcribe-1.5; on -2 they are ignored. Not sent. |
| Unknown azure option | not tested; Azure forwards fields as-is, so an invalid one would surface as a provider error. |
| Latency | 1.3–9 s for 20–63 s clips; 3.4 s for 10.5 min. |

Compared with the previous stored transcripts, the reviewed samples had
fewer name and word-recognition errors without vocabulary hints. Private
session identifiers and transcript excerpts are omitted from this record.

## Cost

OpenRouter endpoints API: `pricing.prompt = 0.1` per hour of audio (Azure
endpoint). Real bills from `usage.cost`: 40 s → $0.00111, 63 s → $0.00175,
628 s → $0.01747 — i.e. exactly **$0.10 / audio-hour**, billed per second
(rounded up to whole seconds). No surcharge for diarization on OpenRouter.

| | per 10-min chunk | per 3-hour session | Notes |
| --- | --- | --- | --- |
| Groq whisper-large-v3 | $0.0185 | $0.33 | $0.111/h list price; no diarization |
| Groq whisper-large-v3-turbo | $0.0067 | $0.12 | $0.04/h; no diarization |
| **mai-transcribe-2 (OpenRouter)** | **$0.0167** | **$0.30** | $0.10/h, diarization + word timestamps included; promo price through end of 2026 per Microsoft |

Diarized transcription is cheaper than what `data/settings.json` was actually
running (`whisper-large-v3`, non-turbo) and ~2.5× the turbo price for a
qualitatively better transcript. The LLM/image side dwarfs it either way.

## Architecture

```
browser webm chunk
  └─ OpenRouterDiarizedTranscriptionProvider (src/transcription/openrouter-diarized.ts)
       ├─ ffmpeg → mono 16 kHz 64 kbps mp3 in memory (src/transcription/transcode.ts)
       ├─ POST /audio/transcriptions, azure diarization on, segment timestamps
       ├─ segments[] {start,end,text,speaker}  → transcripts/chunk-NNN.segments.json
       └─ formatDiarizedTranscript() (src/transcription/format.ts)
            "[mm:ss] Speaker 0: ...\n[mm:ss] Speaker 1: ..."  → transcripts/chunk-NNN.txt
                └─ analyst LLM (src/llm/scene-analysis.ts)
```

`TranscribeResult` gained an optional `segments` array; `text` stays the
single thing downstream reads, so the Groq/generic providers are unchanged
apart from sharing the formatter.

### Speaker index → identity: the decision

Speaker indices are per-request, so any code-level map "speaker 1 = Mira Thornfield's
player" would be wrong from the second chunk on. Options considered:

1. Transcribe the whole session in one call — impossible live (chunks arrive
   every 10 min) and the model caps input size anyway.
2. Voice enrollment / cross-chunk embedding matching — OpenRouter exposes no
   speaker embeddings; we would need a second local diarization stack. Not
   worth it for a 4-person table.
3. **Accept per-chunk anonymity and let the analyst LLM resolve identity from
   content within the chunk.** Chosen.

Why 3 works well enough: within one chunk the labels ARE consistent (verified
on 5.6 min of mixed audio), and identity is almost always recoverable from
content — the GM narrates and voices NPCs, players speak in first person
about their own character, and others address them by name. The prompt now
tells the analyst exactly this:

- "Speaker N" is an anonymous per-segment voice index, restarts at 0 each
  chunk, never to be carried over from previous scene state, never to be
  output in any field.
- Identify the GM voice by function (narration, NPC voices, calling rolls);
  GM lines are the trusted source for location / description / visual
  elements.
- Identify players by self-reference and being addressed; a player's lines
  describe their OWN character — attribute the action to the speaker's
  character, not to whoever was named in the sentence.
- Table talk is not an in-game event regardless of who says it.
- A single narrating voice (one player recapping) falls back to name-based
  attribution, as before.

Real player names still go to the analyst only as `(player: X)` roster
context and are still forbidden in every output field; the diarized format
adds no new path for them (labels are numeric). Synthetic attribution tests
cover mentioning another character while describing one's own action.

### GM detection in code?

Deliberately not done. Heuristics like "the GM speaks most / first" are
wrong exactly when it matters (a player recapping, a long in-character
argument), and a wrong hard label would poison the whole chunk. The LLM
does this per chunk from content, which is cheap and self-correcting.
If a real need appears, the raw `.segments.json` files carry everything
needed to add a "dominant speaker" hint later without re-transcribing.

## Interplay with the gen-flow batch

- **the analyst/prompt-writer split (analyst / prompt-writer split)**: consumes the transcript
  exactly as today — `input.transcript` is now the speaker-labeled text. The
  speaker-label instructions live in the analyst system prompt and must move
  with it into `prompts/analyst.md`. Suggested addition to the richer scene
  state: nothing speaker-related — speaker indices must not be persisted.
- **the vocabulary-hint follow-up (vocabulary hint + silent-chunk guard)**: the vocabulary hint
  has no working mechanism on mai-transcribe-2 (phraseList is 1.5-only) and
  the observed mishearings are gone without it. The silent-chunk guard is
  still wanted and is provider-agnostic. The diarized provider also makes
  "empty" easy to detect: `segments.length === 0`.
- Groq provider left intact for rollback: `TRANSCRIPTION_PROVIDER=groq`.

## Deploy notes

- ffmpeg is already installed in the container (Dockerfile) for the image
  resizer; the transcoder reuses it. Host dev also has it.
- `data/settings.json` on the host still says `whisper-large-v3`; the
  startup guard in `src/index.ts` resets a Groq-style id when the provider
  is OpenRouter (and vice versa) and logs a warning.
- `.env`: `TRANSCRIPTION_PROVIDER=openrouter-diarized`,
  `TRANSCRIPTION_MODEL=microsoft/mai-transcribe-2`.
