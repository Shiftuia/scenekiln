import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  isLiveDatabase,
  assertSafeDatabase,
  runKnowledgeV2Eval,
  JUDGE_V3,
  JUDGE_SYSTEM,
  STAGE_PROMPTS,
  stageForSystemPrompt,
  type EvalQuestion,
} from "./eval-harness.js";
import { ENTITY_SYSTEM, RELATIONS_SYSTEM } from "./notes/prompts.js";
import { QA_SYSTEM_PROMPT } from "./qa.js";
import { CORE_MERGE_SYSTEM_PROMPT } from "./core/merge.js";
import type { LLMProvider, LLMCompletionRequest } from "../llm/provider.js";
import type { EmbeddingProvider, EmbedResult } from "./embeddings.js";

const { ensureTestPostgres } = await import("../testing/testcontainers-setup.js");
await ensureTestPostgres();

const { testPool } = await import("../testing/test-db.js");

class CountingFakeLlmProvider implements LLMProvider {
  public callCount = 0;

  async complete(request: LLMCompletionRequest): Promise<string> {
    this.callCount++;
    // Route on the same exported prompt constants the harness uses (no substring sniffing).
    const stage = stageForSystemPrompt(request.system);
    request.onUsage?.({ model: request.model ?? "test-model", costUsd: 0.001 });

    // Step K2: Call 1 (entities)
    if (request.system === ENTITY_SYSTEM) {
      return JSON.stringify({
        entities: [
          {
            name: "Tobin Ash",
            type: "character",
            role: "pc",
            aliases: ["Tobin the Bold"],
            description: "Dwarf warrior in heavy plate",
            status: "active",
            known: true,
            quotes: [{ chunk: 0, text: "I am Tobin Ash, a warrior of the Under-Kingdom." }],
          },
          {
            name: "Sela Vane",
            type: "character",
            role: "pc",
            aliases: [],
            description: "Elven rogue with daggers",
            status: "active",
            known: true,
            quotes: [{ chunk: 0, text: "My name is Sela Vane." }],
          },
          {
            name: "Old Harl",
            type: "character",
            role: "npc",
            aliases: ["Innkeeper"],
            description: "Owner of the Silver Stag tavern",
            status: "active",
            known: false,
            quotes: [{ chunk: 0, text: "Welcome to the Silver Stag." }],
          },
        ],
      });
    }

    // Step K2: Call 2 (relations/threads/route)
    if (request.system === RELATIONS_SYSTEM) {
      return JSON.stringify({
        relations: [
          {
            from: "Old Harl",
            to: "Tobin Ash",
            label: "gives a task",
            type_hint: "supports",
            when: "now",
            certainty: "high",
            quote: { chunk: 0, text: "Find the stolen amulet in the goblin caves." },
          },
        ],
        threads: [
          {
            title: "Search for the silver amulet",
            status: "open",
            description: "Old Harl asked for the amulet to be returned",
            given_by: "Old Harl",
            involved: ["Tobin Ash", "Sela Vane"],
            quote: { chunk: 0, text: "Find the stolen amulet in the goblin caves." },
          },
        ],
        route: [
          {
            place: "The Silver Stag tavern",
            parent: "Greywater",
            chunk_from: 0,
            chunk_to: 0,
            what_happened: "The party took the quest from Old Harl",
            quote: { chunk: 0, text: "Welcome to the Silver Stag." },
          },
        ],
      });
    }

    // Step K3: Core merge
    if (request.system === CORE_MERGE_SYSTEM_PROMPT) {
      return JSON.stringify({
        operations: [
          { op: "create", new_id: "Tobin Ash" },
          { op: "create", new_id: "Sela Vane" },
          { op: "create", new_id: "Old Harl" },
          { op: "create", new_id: "Search for the silver amulet" },
        ],
      });
    }

    // Step K4: Q&A answer
    if (request.system === QA_SYSTEM_PROMPT) {
      const userText = typeof request.user === "string" ? request.user : JSON.stringify(request.user);
      if (userText.includes("Old Harl") || userText.includes("quest")) {
        return JSON.stringify({
          answer: "The quest to find the amulet was given by the innkeeper Old Harl.",
          citations: [{ kind: "record", id: "dummy-id-1", session_id: 1, chunk_index: 0 }],
          confidence: "high",
        });
      }
      return JSON.stringify({
        answer: "Not in the record",
        citations: [],
        confidence: "low",
      });
    }

    // Step Judge: Judge v3
    if (stage === "judge") {
      const userText = typeof request.user === "string" ? request.user : "";
      const items = JSON.parse(userText) as Array<{ id: string; answerable: boolean; question: string }>;
      return JSON.stringify({
        verdicts: items.map((it) => ({
          id: it.id,
          verdict: it.answerable ? "correct" : "correct",
          reasoning: "Synthetic test verified verdict.",
        })),
      });
    }

    return "{}";
  }
}

class CountingFakeEmbeddingProvider implements EmbeddingProvider {
  public embedCount = 0;
  constructor(private readonly dim = 1024) {}

  async embed(texts: string[], _isQuery = false): Promise<EmbedResult> {
    this.embedCount++;
    const vectors = texts.map((t) => {
      const v = new Float32Array(this.dim);
      let hash = 0;
      for (let i = 0; i < t.length; i++) hash = (hash * 31 + t.charCodeAt(i)) | 0;
      for (let i = 0; i < this.dim; i++) v[i] = Math.sin(hash + i);
      const norm = Math.hypot(...v);
      return v.map((x) => x / (norm || 1));
    });
    return {
      vectors,
      costUsd: 0.0001,
      model: "qwen/qwen3-embedding-8b",
      totalTokens: texts.join(" ").length,
    };
  }
}

test("K6: refuses on live database unless KV2_EVAL_I_KNOW is set", () => {
  // Live candidates
  assert.equal(isLiveDatabase("postgresql://postgres:password@scenekiln-postgres:5432/dnd_helper"), true);
  assert.equal(isLiveDatabase("postgresql://postgres:password@localhost:5432/scenekiln"), true);
  assert.equal(isLiveDatabase("postgresql://postgres:password@127.0.0.1:5432/scenekiln"), true);
  assert.equal(isLiveDatabase("postgresql://postgres:password@127.0.0.1/scenekiln"), true);
  assert.equal(isLiveDatabase("postgresql://postgres:password@localhost/scenekiln_production"), true);

  // Safe disposable databases
  assert.equal(isLiveDatabase("postgresql://postgres:password@localhost:5433/temp_db"), false);
  assert.equal(isLiveDatabase("postgresql://postgres:password@127.0.0.1:32768/scenekiln_test"), false);

  // Refusal check throws without flag
  delete process.env.KV2_EVAL_I_KNOW;
  assert.throws(
    () => assertSafeDatabase("postgresql://postgres:password@scenekiln-postgres:5432/dnd_helper"),
    /Refusing to start on potentially live database/,
  );
  assert.throws(
    () => assertSafeDatabase("postgresql://postgres:password@localhost:5432/scenekiln"),
    /Refusing to start on potentially live database/,
  );

  // Safe does not throw
  assert.doesNotThrow(() => assertSafeDatabase("postgresql://postgres:password@localhost:5433/disposable_db"));

  // With KV2_EVAL_I_KNOW=1, does not throw
  process.env.KV2_EVAL_I_KNOW = "1";
  assert.doesNotThrow(() => assertSafeDatabase("postgresql://postgres:password@scenekiln-postgres:5432/dnd_helper"));
  delete process.env.KV2_EVAL_I_KNOW;
});

test("K6: dry-run mode estimates size and cost without calling DB or providers", async () => {
  const tmpDir = await mkdtemp(path.join(tmpdir(), "k6-eval-dryrun-"));
  try {
    const transcriptsDir = path.join(tmpDir, "transcripts");
    const sessionDir = path.join(transcriptsDir, "2026-09-10_sess1", "transcripts");
    await mkdir(sessionDir, { recursive: true });
    await writeFile(
      path.join(sessionDir, "chunk-001.txt"),
      "[00:01] Speaker 1: I am Tobin Ash, a warrior of the Under-Kingdom.\n[00:05] Speaker 2: My name is Sela Vane.",
    );

    const questionsPath = path.join(tmpDir, "questions.json");
    const questions: EvalQuestion[] = [
      {
        id: "q1",
        category: "characters",
        session: "2026-09-10_sess1",
        question: "What is the warrior called?",
        reference_answer: "Tobin Ash",
        must_include: ["Tobin Ash"],
        answerable: true,
      },
    ];
    await writeFile(questionsPath, JSON.stringify(questions, null, 2));

    const outDir = path.join(tmpDir, "out");
    const result = await runKnowledgeV2Eval({
      transcriptsDir,
      questionsPath,
      outDir,
      stopUsd: 1.0,
      dryRun: true,
    });

    assert.equal(result.scores.dryRun, true);
    assert.equal(result.totalSpentUsd, 0);
    assert.ok(result.reportMarkdown.includes("DRY RUN"));
    assert.ok(result.scores.spend?.by_stage.notes_est !== undefined);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("K6: requires KV2_EVAL_STOP_USD when not in dry-run mode", async () => {
  const tmpDir = await mkdtemp(path.join(tmpdir(), "k6-eval-stopusd-"));
  try {
    const transcriptsDir = path.join(tmpDir, "transcripts");
    await mkdir(transcriptsDir, { recursive: true });
    const questionsPath = path.join(tmpDir, "questions.json");
    await writeFile(questionsPath, "[]");

    await assert.rejects(
      async () => {
        await runKnowledgeV2Eval({
          transcriptsDir,
          questionsPath,
          outDir: path.join(tmpDir, "out"),
          stopUsd: NaN,
          dryRun: false,
        });
      },
      /KV2_EVAL_STOP_USD is required and must be a positive number/,
    );
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("K6: judge v3 prompt incorporates strict rules", () => {
  assert.ok(JUDGE_V3.includes("HARD RULES"));
  assert.ok(JUDGE_V3.includes("hallucination > incorrect > partial"));
  assert.ok(JUDGE_V3.includes('For answerable=true: "no data" -> no_data.'));
  assert.ok(!JUDGE_V3.includes("the hallucination verdict is not used"));
});

test("K6: JUDGE_V3 is a genuinely different prompt from JUDGE_SYSTEM", () => {
  assert.notEqual(JUDGE_V3, JUDGE_SYSTEM);
  assert.ok(!JUDGE_SYSTEM.includes("HARD RULES"));
});

test("K6: stage routing table maps each exported prompt constant to its stage", () => {
  assert.equal(stageForSystemPrompt(ENTITY_SYSTEM), "notes");
  assert.equal(stageForSystemPrompt(RELATIONS_SYSTEM), "notes");
  assert.equal(stageForSystemPrompt(CORE_MERGE_SYSTEM_PROMPT), "core");
  assert.equal(stageForSystemPrompt(QA_SYSTEM_PROMPT), "qa");
  assert.equal(stageForSystemPrompt(JUDGE_SYSTEM), "judge");
  assert.equal(stageForSystemPrompt(JUDGE_V3), "judge");
  assert.equal(stageForSystemPrompt("some unrelated prompt"), "general");
  assert.equal(stageForSystemPrompt(undefined), "general");
  // Every routed prompt is distinct, so no entry can shadow another.
  assert.equal(new Set(STAGE_PROMPTS.map(([prompt]) => prompt)).size, STAGE_PROMPTS.length);
});

test("K6: refuses to write into an outDir with a foreign REPORT.md unless force is set", async () => {
  const tmpDir = await mkdtemp(path.join(tmpdir(), "k6-eval-foreign-outdir-"));
  try {
    const transcriptsDir = path.join(tmpDir, "transcripts");
    const sessionDir = path.join(transcriptsDir, "2026-09-10_sess1", "transcripts");
    await mkdir(sessionDir, { recursive: true });
    await writeFile(path.join(sessionDir, "chunk-001.txt"), "[00:01] Speaker 1: Test.");

    const questionsPath = path.join(tmpDir, "questions.json");
    await writeFile(questionsPath, "[]");

    const outDir = path.join(tmpDir, "out");
    await mkdir(outDir, { recursive: true });
    // Simulate someone else's report already sitting in outDir (K7's bug).
    await writeFile(path.join(outDir, "REPORT.md"), "# Someone else's report\n");

    await assert.rejects(
      () => runKnowledgeV2Eval({ transcriptsDir, questionsPath, outDir, stopUsd: 1.0, dryRun: true }),
      /Refusing to write into .*REPORT\.md not produced by this harness/,
    );

    // force: true bypasses the guard and overwrites it
    const res = await runKnowledgeV2Eval({
      transcriptsDir,
      questionsPath,
      outDir,
      stopUsd: 1.0,
      dryRun: true,
      force: true,
    });
    assert.equal(res.scores.dryRun, true);

    // A second run of the SAME outDir (now carrying this harness's own marker) succeeds without force.
    await assert.doesNotReject(() =>
      runKnowledgeV2Eval({ transcriptsDir, questionsPath, outDir, stopUsd: 1.0, dryRun: true }),
    );
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("K7c: a core-index-done marker left over from a different campaign/session is not trusted", async () => {
  // Reproduces the K7c bug: copying a prior run's notes/ cache (including its
  // *.core-index-done markers) into a fresh outDir pointed at a brand-new,
  // empty campaign/DB silently skipped K3/K4 for that campaign, leaving
  // nothing indexed and every Q&A answer "no data in the record".
  const pool = await testPool();
  const tmpDir = await mkdtemp(path.join(tmpdir(), "k7c-stale-marker-"));

  try {
    const transcriptsDir = path.join(tmpDir, "transcripts");
    const sessDir = path.join(transcriptsDir, "sess1", "transcripts");
    await mkdir(sessDir, { recursive: true });
    await writeFile(
      path.join(sessDir, "chunk-001.txt"),
      "[00:01] Speaker 1: I am Tobin Ash, a warrior of the Under-Kingdom.\n[00:05] Speaker 2: My name is Sela Vane.\n[00:10] Speaker 3: Welcome to the Silver Stag. Find the stolen amulet in the goblin caves.",
      "utf-8",
    );

    const questions: EvalQuestion[] = [
      {
        id: "q1",
        category: "quests",
        session: "sess1",
        question: "Who gave the heroes the quest to find the amulet?",
        reference_answer: "The innkeeper Old Harl",
        must_include: ["Old Harl"],
        answerable: true,
      },
    ];
    const questionsPath = path.join(tmpDir, "questions.json");
    await writeFile(questionsPath, JSON.stringify(questions, null, 2), "utf-8");

    const outDir = path.join(tmpDir, "out");
    const notesOutDir = path.join(outDir, "notes");
    await mkdir(notesOutDir, { recursive: true });
    // Plant a stale marker as if a prior run (different campaign/session id,
    // now gone after a fresh DB restore) had already completed K3/K4.
    await writeFile(path.join(notesOutDir, "sess1.core-index-done"), "2020-01-01T00:00:00.000Z stale-campaign:999");

    const fakeLlm = new CountingFakeLlmProvider();
    const fakeEmbedder = new CountingFakeEmbeddingProvider();

    const res = await runKnowledgeV2Eval({
      transcriptsDir,
      questionsPath,
      outDir,
      stopUsd: 1.5,
      pool,
      llm: fakeLlm,
      embedder: fakeEmbedder,
    });

    assert.ok(fakeEmbedder.embedCount > 0, "K4 indexing must run despite the stale marker, not be silently skipped");
    assert.equal(
      res.scores.qa?.all.correct,
      1,
      "Q&A must find the indexed content instead of answering 'no data'",
    );
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("K7c: a cached notes JSON file is persisted into a fresh DB before K3/K4, not left as DB-less", async () => {
  // Reproduces the second half of the K7c bug: the notes/<slug>.json cache
  // only holds the parsed K2 output on disk, never a DB row. Copying it into
  // an outDir pointed at a brand-new DB (no stale core-index-done marker)
  // used to skip K2 (good, it's "cached") but K3's core merge read zero
  // note_records for the session and silently did nothing, so K4 indexed
  // nothing and every Q&A came back "not in the record".
  const pool = await testPool();
  const tmpDir = await mkdtemp(path.join(tmpdir(), "k7c-notes-cache-only-"));

  try {
    const transcriptsDir = path.join(tmpDir, "transcripts");
    const sessDir = path.join(transcriptsDir, "sess1", "transcripts");
    await mkdir(sessDir, { recursive: true });
    await writeFile(
      path.join(sessDir, "chunk-001.txt"),
      "[00:01] Speaker 1: I am Tobin Ash, a warrior of the Under-Kingdom.",
      "utf-8",
    );

    const questions: EvalQuestion[] = [
      {
        id: "q1",
        category: "quests",
        session: "sess1",
        question: "Who gave the heroes the quest to find the amulet?",
        reference_answer: "The innkeeper Old Harl",
        must_include: ["Old Harl"],
        answerable: true,
      },
    ];
    const questionsPath = path.join(tmpDir, "questions.json");
    await writeFile(questionsPath, JSON.stringify(questions, null, 2), "utf-8");

    const outDir = path.join(tmpDir, "out");
    const notesOutDir = path.join(outDir, "notes");
    await mkdir(notesOutDir, { recursive: true });
    // Only the on-disk notes cache exists — no DB rows, no core-index-done marker.
    await writeFile(
      path.join(notesOutDir, "sess1.json"),
      JSON.stringify({
        data: {
          entities: [
            {
              name: "Old Harl",
              type: "character",
              role: "npc",
              aliases: [],
              description: "Tavern owner",
              status: "active",
              known: false,
              quotes: [{ chunk: 0, text: "Find the stolen amulet in the goblin caves." }],
            },
          ],
          relations: [],
          threads: [],
          route: [],
        },
        metrics: { quotesTotal: 1, quotesDropped: 0 },
      }),
    );

    const fakeLlm = new CountingFakeLlmProvider();
    const fakeEmbedder = new CountingFakeEmbeddingProvider();

    const res = await runKnowledgeV2Eval({
      transcriptsDir,
      questionsPath,
      outDir,
      stopUsd: 1.5,
      pool,
      llm: fakeLlm,
      embedder: fakeEmbedder,
    });

    assert.ok(fakeEmbedder.embedCount > 0, "K4 indexing must run and embed the cached notes' content");
    assert.ok(
      (res.scores.quotes?.total ?? 0) > 0,
      "the cached note_record must have been persisted into the DB, not silently dropped",
    );
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("K6: end-to-end evaluation harness with fake provider, golden set, and resumability", async () => {
  const pool = await testPool();
  const tmpDir = await mkdtemp(path.join(tmpdir(), "k6-eval-e2e-"));

  try {
    // 1. Synthetic transcripts: 2 sessions
    const transcriptsDir = path.join(tmpDir, "transcripts");
    const s1Dir = path.join(transcriptsDir, "2026-09-10_sess1", "transcripts");
    const s2Dir = path.join(transcriptsDir, "2026-09-15_sess2", "transcripts");
    await mkdir(s1Dir, { recursive: true });
    await mkdir(s2Dir, { recursive: true });

    await writeFile(
      path.join(s1Dir, "chunk-001.txt"),
      "[00:01] Speaker 1: I am Tobin Ash, a warrior of the Under-Kingdom.\n[00:05] Speaker 2: My name is Sela Vane.\n[00:10] Speaker 3: Welcome to the Silver Stag. Find the stolen amulet in the goblin caves.",
      "utf-8",
    );

    await writeFile(
      path.join(s2Dir, "chunk-001.txt"),
      "[00:01] Speaker 1: We found the goblin caves.\n[00:05] Speaker 2: Here is the leader Snag! We beat him and took the silver amulet.",
      "utf-8",
    );

    // 2. Synthetic questions
    const questions: EvalQuestion[] = [
      {
        id: "q1",
        category: "quests",
        session: "2026-09-10_sess1",
        question: "Who gave the heroes the quest to find the amulet?",
        reference_answer: "The innkeeper Old Harl",
        must_include: ["Old Harl"],
        answerable: true,
      },
      {
        id: "q2",
        category: "monsters",
        session: "2026-09-15_sess2",
        question: "Who did the heroes take the amulet from?",
        reference_answer: "From the goblin Snag",
        must_include: ["Snag"],
        answerable: true,
      },
      {
        id: "q3",
        category: "meta",
        session: "multi",
        question: "How many gold coins did the innkeeper promise?",
        reference_answer: "The record does not give an exact amount",
        must_include: ["no data"],
        answerable: false,
      },
    ];
    const questionsPath = path.join(tmpDir, "questions.json");
    await writeFile(questionsPath, JSON.stringify(questions, null, 2), "utf-8");

    // 3. Synthetic golden set
    const golden = {
      nodes: [
        { id: "1", name: "Tobin Ash", aliases: ["Tobin the Bold"], confidence: "high" as const },
        { id: "2", name: "Sela Vane", confidence: "high" as const },
        { id: "3", name: "Old Harl", confidence: "high" as const },
      ],
      edges: [
        { id: "e1", from: "3", to: "1", type: "supports", importance: "core" as const, confidence: "high" as const },
      ],
      not_nodes: [],
    };
    const goldPath = path.join(tmpDir, "golden.json");
    await writeFile(goldPath, JSON.stringify(golden, null, 2), "utf-8");

    // 4. Fake providers
    const fakeLlm = new CountingFakeLlmProvider();
    const fakeEmbedder = new CountingFakeEmbeddingProvider();
    const outDir = path.join(tmpDir, "out");

    // --- Run 1: Execution from scratch ---
    const res1 = await runKnowledgeV2Eval({
      transcriptsDir,
      questionsPath,
      goldPath,
      outDir,
      stopUsd: 1.5,
      pool,
      llm: fakeLlm,
      embedder: fakeEmbedder,
    });

    assert.ok(fakeLlm.callCount > 0, "LLM should have been called on run 1");
    assert.ok(fakeEmbedder.embedCount > 0, "Embedder should have been called on run 1");

    // Verify scores structure
    assert.equal(res1.scores.qa?.all.total, 3);
    assert.equal(res1.scores.qa?.by_session["2026-09-10_sess1"].total, 1);
    assert.equal(res1.scores.qa?.by_session["2026-09-15_sess2"].total, 1);
    assert.equal(res1.scores.qa?.by_session["multi"].total, 1);
    assert.ok((res1.scores.quotes?.total ?? 0) > 0, "Quotes should be recorded");
    assert.ok((res1.scores.spend?.total_usd ?? 0) > 0, "Spend should be recorded");
    assert.ok(res1.scores.golden !== undefined, "Golden metrics should be present");
    assert.ok(res1.scores.golden?.nodes_total === 3);

    // Verify output files exist on disk
    const reportPath = path.join(outDir, "REPORT.md");
    const scoresPath = path.join(outDir, "scores.json");
    const spendPath = path.join(outDir, "spend.jsonl");
    assert.ok(await (await import("node:fs/promises")).stat(reportPath));
    assert.ok(await (await import("node:fs/promises")).stat(scoresPath));
    assert.ok(await (await import("node:fs/promises")).stat(spendPath));

    const callsAfterRun1 = fakeLlm.callCount;
    const embedsAfterRun1 = fakeEmbedder.embedCount;

    // --- Run 2: Resumability verification ---
    // A second run on the same outDir must make 0 new provider calls!
    const res2 = await runKnowledgeV2Eval({
      transcriptsDir,
      questionsPath,
      goldPath,
      outDir,
      stopUsd: 1.5,
      pool,
      llm: fakeLlm,
      embedder: fakeEmbedder,
    });

    assert.equal(
      fakeLlm.callCount,
      callsAfterRun1,
      `Second run must make 0 new LLM calls (had ${callsAfterRun1}, now ${fakeLlm.callCount})`,
    );
    assert.equal(
      fakeEmbedder.embedCount,
      embedsAfterRun1,
      `Second run must make 0 new Embedding calls (had ${embedsAfterRun1}, now ${fakeEmbedder.embedCount})`,
    );

    assert.equal(res2.scores.qa?.all.total, 3);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});
