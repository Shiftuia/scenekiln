# ADR 0003 — Knowledge layer v2: session notes + campaign core + retrieval (graph disabled)

Status: **Accepted** (the operator, 2026-10-08). Supersedes the "typed fact graph as source of truth" direction of the facts pipeline (`story → map → reduce`). [ADR 0002](0002-pipeline-stage-framework.md)'s stage framework stays.

## 1. Context
The campaign-knowledge goal ("what does the GM need to remember between sessions") is right; the implementation was not. The fact graph was built chunk-by-chunk: a cheap model rewrites each chunk as a story, a map step extracts typed triples per chunk, a reduce step merges them. Each step only sees a paraphrase of a fragment.

Measured on a real 3-session campaign against a hand-built golden set (50 entities, 46 core relations) and 34 GM questions with reference answers, scored by an LLM judge that was spot-checked by hand (83% agreement, no bias toward any model family):

| source the answerer sees | entities | core relations | GM questions correct | extraction cost |
|---|---|---|---|---|
| current fact graph (story→map→reduce, cheap model) | 72% | 28% (strict 11–17%) | 15–21% | ~$0.16 / session |
| whole-session notes, `openai/gpt-6-luna`, 2 calls per session | 80% | 76% (strict 52%) | 41–47% | ~$0.024 / 3 h session |
| full raw transcript | — | — | 41–44% | — |

- The story step alone drops ~¾ of relations; ~50 tuning cards and five paid reruns moved strict relation recall from 11% to 17%. More tuning of map/reduce is not worth it.
- Larger/pricier extractors (Sonnet, Gemini Pro, Opus) did **not** beat luna; a stronger *answerer* (Sonnet vs flash-lite) did not change QA either (41% vs 44%, noise ±1 question).
- 14 of 34 questions were answered by no source/answerer combination — the question set's ceiling is ~59%; the original 70% acceptance bar was mis-set.
- Graph schema skewed to low-value edges (66% "fought / was present / met"); quests and promises — what a GM actually asks about — were 2 of 140 edges. The graph Q&A endpoint was never used in production.

## 2. Decision
1. **The fact graph is disabled by default** (`knowledgeGraphEnabled=false`; existing installs are switched off once by a settings migration and may switch it back on manually). Graph pipeline, `/graph/ask` and graph edit routes are gated server-side. Code and data are kept until v2 has run on two real sessions; then the `story → map → reduce` code is removed (separate change).
2. Campaign knowledge v2 has three layers:
   - **Session notes** — after a session ends, the whole de-overlapped raw transcript goes to one model in 2 calls (entities; then relations / threads / places over that entity list). Every claim carries verbatim quotes; quotes not found verbatim in the transcript are dropped in code. Immutable per session. Model via config, default `openai/gpt-6-luna`.
   - **Campaign core** — entity cards (player characters always, key NPCs, factions, places) and open threads (quests, promises, debts, mysteries), merged after each session with deterministic merge ops, capped at ~5k tokens, GM-editable (pin, rename, merge, split). Always in the Q&A context.
   - **Retrieval index** — atomic note records + transcript passages in pgvector (FTS fallback when no embedding provider), session/date filter, MMR de-duplication. A question = core + top-8 records + top-3 passages (~4.5k tokens), answered by a cheap model, must cite; no citation → "not in the record".
3. Why not long context only: notes grow ~11k tokens per session (≈128k by session 12, ≈366k by session 33). Why not GraphRAG: the graph lost more than it organised; a relation view, if wanted, is derived from card cross-links and is never the source of truth.

## 3. Consequences
- Knowledge cost per session drops ~6×; per-question cost is flat in campaign length.
- Entity merges are the main failure mode of every model tested → GM merge/split is a first-class feature, not an afterthought.
- Evaluation moves from triple recall to GM-question accuracy with a fixed question set and a stricter judge (contradiction = incorrect; confident invention = hallucination).
- Journey (route map) is unaffected by this ADR; moving it onto note `places` is a separate decision.
