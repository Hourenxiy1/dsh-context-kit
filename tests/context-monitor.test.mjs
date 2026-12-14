import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  Config,
  DEFAULTS,
  apply,
  collectTelemetry,
  createContextMonitor,
  inject,
  name
} from "../src/context-monitor/index.js";
import { safeSessionFileKey } from "../src/shared/session-utils.js";

function createMockContext({ pressureTokens, contextWindow, sessions } = {}) {
  const handlers = new Map();
  const tokenMeter =
    pressureTokens !== undefined || contextWindow !== undefined
      ? {
          contextPressure: () => ({ pressureTokens, contextWindow })
        }
      : undefined;

  return {
    on(event, fn, opts) {
      const list = handlers.get(event) ?? [];
      list.push({ fn, opts });
      handlers.set(event, list);
      return () => {};
    },
    get(service) {
      if (service === "tokenMeter") return tokenMeter;
      if (service === "sessions" && sessions) return { get: (id) => sessions.get(id) };
      return undefined;
    },
    async runPreStep(payload, nextResult = { kind: "allow", messages: [{ role: "user", content: "hi" }] }) {
      const list = handlers.get("agent/pre-step") ?? [];
      assert.equal(list.length, 1);
      assert.equal(list[0].opts?.prepend, true);
      return list[0].fn(payload, async () => nextResult);
    }
  };
}

function makeSession(id, events, header = { origin: "user" }) {
  return {
    id,
    header,
    surface: {
      nodes: events.map((_, idx) => idx)
    },
    eventAt(seq) {
      return events[seq];
    }
  };
}

test("exports standard Cordis plugin metadata and works without DSH peer packages", () => {
  assert.equal(name, "context-monitor");
  assert.deepEqual(inject, []);
  assert.equal(typeof apply, "function");
  assert.equal(typeof createContextMonitor, "function");
  assert.equal(Config === undefined || typeof Config === "object" || typeof Config === "function", true);
  assert.equal(DEFAULTS.warnPct, 0.65);
  assert.equal(DEFAULTS.highTokens, 100000);
  assert.equal(DEFAULTS.intraTurnJumpTokens, 15000);
});

test("respects reject decision, aborted signal, empty messages, and first-turn zero-overhead silence", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "dsh-cm-empty-"));
  try {
    const ctx = createMockContext();
    apply(ctx, { stateDir });

    const session = makeSession("sess-empty", [
      { type: "user/message", time: 1000, data: { content: [{ type: "text", text: "你好" }], source: { kind: "user" } } }
    ]);

    const rejected = await ctx.runPreStep(
      { agent: { session }, messages: [{ role: "user" }], step: 1, turn: 0 },
      { kind: "reject", messages: [{ role: "user" }] }
    );
    assert.equal(rejected.kind, "reject");
    assert.equal(rejected.messages.length, 1);

    const aborted = await ctx.runPreStep(
      { agent: { session }, messages: [{ role: "user" }], signal: { aborted: true }, step: 1, turn: 0 },
      { kind: "allow", messages: [{ role: "user" }] }
    );
    assert.equal(aborted.messages.length, 1);

    const emptyStep1 = await ctx.runPreStep(
      { agent: { session }, messages: [], step: 1, turn: 0 },
      { kind: "allow", messages: [] }
    );
    assert.equal(emptyStep1.messages.length, 0);

    // First turn with no tokenMeter, no assistant reply, no compaction -> zero disk overhead
    const firstTurn = await ctx.runPreStep(
      { agent: { session }, messages: [{ role: "user" }], step: 1, turn: 0 },
      { kind: "allow", messages: [{ role: "user" }] }
    );
    assert.equal(firstTurn.messages.length, 1);
    assert.equal(existsSync(join(stateDir, "sess-empty.json")), false);

    // First turn even WITH tokenMeter estimate, but no assistant reply/compaction yet -> still silent
    const ctxWithMeter = createMockContext({ pressureTokens: 1200, contextWindow: 128000 });
    apply(ctxWithMeter, { stateDir });
    const firstTurnWithMeter = await ctxWithMeter.runPreStep(
      { agent: { session }, messages: [{ role: "user" }], step: 1, turn: 0 },
      { kind: "allow", messages: [{ role: "user" }] }
    );
    assert.equal(firstTurnWithMeter.messages.length, 1);
    assert.equal(existsSync(join(stateDir, "sess-empty.json")), false);
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("stays completely silent for subagent sessions", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "dsh-cm-sub-"));
  try {
    const ctx = createMockContext({ pressureTokens: 110000, contextWindow: 128000 });
    apply(ctx, { stateDir });

    const subSession = makeSession(
      "sub-1",
      [
        { type: "user/message", time: 1000, data: { source: { kind: "compact-checkpoint", compactionId: "c1" } } },
        {
          type: "assistant/message",
          time: 2000,
          data: { usage: { inputTokens: 10000, cacheReadTokens: 80000, cacheWriteTokens: 10000, outputTokens: 500 } }
        }
      ],
      { origin: "subagent", parentSession: "root-1" }
    );

    const out = await ctx.runPreStep(
      { agent: { id: "agent-sub", session: subSession }, messages: [{ role: "user" }], step: 1, turn: 1 },
      { kind: "allow", messages: [{ role: "user" }] }
    );

    assert.equal(out.messages.length, 1);
    assert.equal(existsSync(join(stateDir, "sub-1.json")), false);
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("computes non-overlapping contextTokens, cacheHitRate, and TTFT across stream & attempt fallbacks", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "dsh-cm-tel-"));
  try {
    const ctx = createMockContext({ pressureTokens: 25000, contextWindow: 128000 });

    const events = [
      { type: "user/message", time: 1000, data: { content: [{ type: "text", text: "q1" }], source: { kind: "user" } } },
      { type: "step/start", time: 10000, data: { turn: 0, step: 1 } },
      {
        type: "assistant/attempt",
        time: 10200,
        data: { turn: 0, step: 1, stream: [{ kind: "attempt-token", ts: 11200 }] }
      },
      {
        type: "assistant/message",
        time: 13000,
        data: {
          turn: 0,
          step: 1,
          stream: [{ kind: "usage-only" }],
          // No direct usage -> resolved via lastAssistantStreamChunk
        }
      },
      { type: "user/message", time: 14000, data: { content: [{ type: "text", text: "q2" }], source: { kind: "user" } } }
    ];
    const session = makeSession("sess/tel:1", events);

    const monitor = createContextMonitor({
      stateDir,
      now: () => 20000,
      lastAssistantStreamChunk: (stream, type) => {
        if (type === "usage" && stream?.[0]?.kind === "usage-only") {
          return {
            usage: {
              inputTokens: 2000,
              cacheReadTokens: 16000,
              cacheWriteTokens: 2000,
              outputTokens: 9999 // Must NOT be counted in contextTokens!
            }
          };
        }
        return undefined;
      },
      assistantStreamFirstTokenTime: (stream) => {
        // Primary stream has no first-token ts; should fall back to matching assistant/attempt stream
        return stream?.[0]?.ts;
      }
    });

    const telemetry = monitor.collectTelemetry(ctx, session);
    assert.equal(telemetry.contextTokens, 20000);
    assert.equal(telemetry.cacheHitRate, 0.8);
    assert.equal(telemetry.ttftMs, 1200);
    assert.equal(telemetry.hasHumanAfterLastAssistant, true);
    assert.equal(telemetry.idleMs, 7000);

    monitor.apply(ctx);
    const out = await ctx.runPreStep(
      { agent: { session }, messages: [{ role: "user" }], step: 1, turn: 1 },
      { kind: "allow", messages: [{ role: "user" }] }
    );

    assert.equal(out.messages.length, 2);
    const notice = out.messages[1];
    assert.equal(notice.source.kind, "dsh-context-monitor");
    assert.equal(notice.source.form, "notice");
    const text = notice.content[0].text;
    assert.match(text, /水位：已用 25,000 \/ 上限 128,000 \(20%\)/);
    assert.match(text, /缓存命中 80%/);
    assert.match(text, /首字响应 1\.2s/);
    assert.match(text, /官方大压缩 0 次 \/ 边做边压轻切 0 次/);
    assert.doesNotMatch(text, /转冷/);
    assert.doesNotMatch(text, /建议：/);

    // Verify atomic state file uses safeSessionFileKey
    const stateFile = join(stateDir, `${safeSessionFileKey("sess/tel:1")}.json`);
    assert.equal(existsSync(stateFile), true);
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("separates official compact-checkpoint from dsh-live-compact spine-checkpoint and persists cumulative counts", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "dsh-cm-ckpt-"));
  try {
    const ctx = createMockContext({ pressureTokens: 32000, contextWindow: 128000 });
    apply(ctx, { stateDir, now: () => 5000 });

    // Only spine checkpoints (live compact) -> officialCount must stay 0 and no false handoff recommendation
    const spineOnlySession = makeSession("sess-ckpt", [
      { type: "user/message", time: 1000, data: { source: { kind: "spine-checkpoint", compactionId: "sp-1" } } },
      { type: "user/message", time: 1500, data: { source: { kind: "spine-checkpoint", compactionId: "sp-2" } } },
      {
        type: "assistant/message",
        time: 2000,
        data: { usage: { inputTokens: 2000, cacheReadTokens: 28000, cacheWriteTokens: 2000 } }
      },
      { type: "user/message", time: 3000, data: { content: [{ type: "text", text: "continue" }], source: { kind: "user" } } }
    ]);

    const res1 = await ctx.runPreStep(
      { agent: { session: spineOnlySession }, messages: [{ role: "user" }], step: 1, turn: 1 },
      { kind: "allow", messages: [{ role: "user" }] }
    );
    const text1 = res1.messages[1].content[0].text;
    assert.match(text1, /官方大压缩 0 次 \/ 边做边压轻切 2 次/);
    assert.doesNotMatch(text1, /建议换窗|建议：/);

    // Now an official compact-checkpoint occurs in the SAME turn, and old spine-1 scrolled out of surface
    const withOfficialSession = makeSession("sess-ckpt", [
      { type: "user/message", time: 1500, data: { source: { kind: "spine-checkpoint", compactionId: "sp-2" } } },
      { type: "user/message", time: 3500, data: { source: { kind: "compact-checkpoint", compactionId: "off-1" } } },
      {
        type: "assistant/message",
        time: 4000,
        data: { usage: { inputTokens: 1000, cacheReadTokens: 15000, cacheWriteTokens: 1000 } }
      }
    ]);

    const res2 = await ctx.runPreStep(
      { agent: { session: withOfficialSession }, messages: [{ role: "user" }], step: 2, turn: 1 },
      { kind: "allow", messages: [{ role: "user" }] }
    );
    assert.equal(res2.messages.length, 2);
    const text2 = res2.messages[1].content[0].text;
    assert.match(text2, /官方大压缩 1 次 \/ 边做边压轻切 2 次/);
    assert.match(text2, /建议：当前已触发第 1 次官方大压缩/);
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("cold-cache anti-false-alarm vs genuine cold-cache warning on new turn", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "dsh-cm-cold-"));
  try {
    let fakeNow = 1000 + 10 * 60 * 1000; // 10 minutes after assistant message
    const ctx = createMockContext({ pressureTokens: 60000, contextWindow: 128000 });
    apply(ctx, { stateDir, now: () => fakeNow });

    // Case A: Assistant JUST replied in current turn, followed only by tool/result (no human turn gap) -> NO cold warning
    const toolLoopSession = makeSession("sess-cold-a", [
      { type: "user/message", time: 500, data: { content: [{ type: "text", text: "run slow tool" }], source: { kind: "user" } } },
      {
        type: "assistant/message",
        time: 1000,
        data: { usage: { inputTokens: 5000, cacheReadTokens: 50000, cacheWriteTokens: 5000 } }
      },
      { type: "tool/result", time: 600000, data: { output: "done" } },
      { type: "user/message", time: 600500, data: { source: { kind: "dsh-context-monitor", form: "notice" } } }
    ]);

    const resA = await ctx.runPreStep(
      { agent: { session: toolLoopSession }, messages: [{ role: "user" }], step: 2, turn: 1 },
      { kind: "allow", messages: [{ role: "user" }] }
    );
    assert.doesNotMatch(resA.messages[1].content[0].text, /转冷/);

    // Case B: Future clock skew (now < lastAssistantTime) -> NO cold warning
    const futureSkewSession = makeSession("sess-cold-b", [
      {
        type: "assistant/message",
        time: fakeNow + 60000,
        data: { usage: { inputTokens: 5000, cacheReadTokens: 50000, cacheWriteTokens: 5000 } }
      },
      { type: "user/message", time: fakeNow + 61000, data: { content: [{ type: "text", text: "next" }], source: { kind: "user" } } }
    ]);
    const resB = await ctx.runPreStep(
      { agent: { session: futureSkewSession }, messages: [{ role: "user" }], step: 1, turn: 1 },
      { kind: "allow", messages: [{ role: "user" }] }
    );
    assert.doesNotMatch(resB.messages[1].content[0].text, /转冷/);

    // Case C: Genuine human message AFTER assistant message > 5 min ago AND contextTokens >= 50k -> cold warning!
    const coldSession = makeSession("sess-cold-c", [
      {
        type: "assistant/message",
        time: 1000,
        data: { usage: { inputTokens: 5000, cacheReadTokens: 50000, cacheWriteTokens: 5000 } }
      },
      { type: "user/message", time: fakeNow - 100, data: { content: [{ type: "text", text: "I am back" }], source: { kind: "user" } } }
    ]);
    const resC = await ctx.runPreStep(
      { agent: { session: coldSession }, messages: [{ role: "user" }], step: 1, turn: 1 },
      { kind: "allow", messages: [{ role: "user" }] }
    );
    assert.match(resC.messages[1].content[0].text, /已闲置 10 分钟，提示缓存可能已转冷/);

    // Case D: Same gap, but contextTokens < coldMinTokens (10k < 50k) -> NO cold warning
    const smallSession = makeSession("sess-cold-d", [
      {
        type: "assistant/message",
        time: 1000,
        data: { usage: { inputTokens: 2000, cacheReadTokens: 8000, cacheWriteTokens: 0 } }
      },
      { type: "user/message", time: fakeNow - 100, data: { content: [{ type: "text", text: "small" }], source: { kind: "user" } } }
    ]);
    const resD = await ctx.runPreStep(
      { agent: { session: smallSession }, messages: [{ role: "user" }], step: 1, turn: 1 },
      { kind: "allow", messages: [{ role: "user" }] }
    );
    assert.doesNotMatch(resD.messages[1].content[0].text, /转冷/);
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("re-notifies on intra-turn token jump >= 15000 and suppresses small intra-turn increments", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "dsh-cm-jump-"));
  try {
    let pressure = 40000;
    const ctx = {
      handlers: [],
      on(event, fn, opts) {
        this.handlers.push({ event, fn, opts });
      },
      get(service) {
        if (service === "tokenMeter") {
          return { contextPressure: () => ({ pressureTokens: pressure, contextWindow: 128000 }) };
        }
        return undefined;
      }
    };

    apply(ctx, { stateDir, now: () => 20000 });
    const session = makeSession("sess-jump", [
      { type: "step/start", time: 1000, data: { turn: 1, step: 1 } },
      {
        type: "assistant/message",
        time: 10000,
        data: {
          turn: 1,
          step: 1,
          stream: [{ type: "text-delta", delta: "ok", time: 10000 }],
          usage: { inputTokens: 5000, cacheReadTokens: 35000, cacheWriteTokens: 0 }
        }
      }
    ]);

    const run = (step, turn) =>
      ctx.handlers[0].fn(
        { agent: { session }, messages: [{ role: "user" }], step, turn },
        async () => ({ kind: "allow", messages: [{ role: "user" }] })
      );

    // Turn 1 step 1 -> notifies (40k, also TTFT 9.0s >= 8s flagged slow)
    const r1 = await run(1, 1);
    assert.equal(r1.messages.length, 2);
    assert.match(r1.messages[1].content[0].text, /首字响应 9\.0s（偏慢）/);

    // Turn 1 step 2 -> 48k (+8k < 15k) -> suppressed
    pressure = 48000;
    const r2 = await run(2, 1);
    assert.equal(r2.messages.length, 1);

    // Turn 1 step 3 -> 56k (+16k >= 15k) -> re-notifies!
    pressure = 56000;
    const r3 = await run(3, 1);
    assert.equal(r3.messages.length, 2);
    assert.match(r3.messages[1].content[0].text, /已用 56,000 \/ 上限 128,000/);

    // Turn 1 step 4 -> 86k (+30k >= 15k, 67% >= 65%) -> re-notifies with handoff warning
    pressure = 86000;
    const r4 = await run(4, 1);
    assert.equal(r4.messages.length, 2);
    assert.match(r4.messages[1].content[0].text, /建议：当前上下文水位偏高/);
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("handles corrupt state JSON gracefully without crashing or silently overwriting disk file", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "dsh-cm-corrupt-"));
  try {
    const stateFile = join(stateDir, "sess-corrupt.json");
    const corruptRaw = "{corrupt-json-payload";
    writeFileSync(stateFile, corruptRaw, "utf8");

    const warnings = [];
    const ctx = createMockContext({ pressureTokens: 30000, contextWindow: 128000 });
    apply(ctx, {
      stateDir,
      warn: (msg) => warnings.push(msg),
      now: () => 5000
    });

    const session = makeSession("sess-corrupt", [
      {
        type: "assistant/message",
        time: 2000,
        data: { usage: { inputTokens: 3000, cacheReadTokens: 27000, cacheWriteTokens: 0 } }
      }
    ]);

    // Step 1 on turn 1: warns, runs with in-memory defaults, emits notice, preserves corrupt file
    const r1 = await ctx.runPreStep(
      { agent: { session }, messages: [{ role: "user" }], step: 1, turn: 1 },
      { kind: "allow", messages: [{ role: "user" }] }
    );
    assert.equal(r1.messages.length, 2);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /状态文件读取失败或损坏/);
    assert.equal(readFileSync(stateFile, "utf8"), corruptRaw);

    // Step 2 on same turn 1 without jump: in-memory fallback deduplicates and does not spam
    const r2 = await ctx.runPreStep(
      { agent: { session }, messages: [{ role: "user" }], step: 2, turn: 1 },
      { kind: "allow", messages: [{ role: "user" }] }
    );
    assert.equal(r2.messages.length, 1);
    assert.equal(readFileSync(stateFile, "utf8"), corruptRaw);

    // Also test BOM-prefixed valid JSON state loads cleanly
    const bomFile = join(stateDir, "sess-bom.json");
    writeFileSync(
      bomFile,
      "\uFEFF" + JSON.stringify({ seenOfficialIds: ["c-0"], seenSpineIds: [], lastNotifiedTurn: 0, lastNotifiedTokens: 10000 }),
      "utf8"
    );
    const bomSession = makeSession("sess-bom", [
      {
        type: "assistant/message",
        time: 2000,
        data: { usage: { inputTokens: 3000, cacheReadTokens: 27000, cacheWriteTokens: 0 } }
      }
    ]);
    const rBom = await ctx.runPreStep(
      { agent: { session: bomSession }, messages: [{ role: "user" }], step: 1, turn: 1 },
      { kind: "allow", messages: [{ role: "user" }] }
    );
    assert.equal(rBom.messages.length, 2);
    assert.match(rBom.messages[1].content[0].text, /官方大压缩 1 次/);
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("formats unknown contextWindow cleanly, triggers on highTokens >= 100k, and omits TTFT when no first-token sample exists", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "dsh-cm-edge-"));
  try {
    const warnings = [];
    const arrayStateFile = join(stateDir, "sess-edge.json");
    writeFileSync(arrayStateFile, "[]", "utf8");

    const ctx = createMockContext({ pressureTokens: 105000 }); // contextWindow unknown
    apply(ctx, { stateDir, warn: (m) => warnings.push(m), now: () => 20000 });

    const session = makeSession("sess-edge", [
      { type: "step/start", time: "2026-12-14T15:00:00.000Z", data: { turn: 0, step: 1 } },
      {
        type: "assistant/message",
        time: "2026-12-14T15:00:02.500Z",
        data: {
          turn: 0,
          step: 1,
          usage: { inputTokens: 5000, cacheReadTokens: 100000, cacheWriteTokens: 0 }
        }
      }
    ]);

    const res = await ctx.runPreStep(
      { agent: { session }, messages: [{ role: "user" }], step: 1, turn: 1 },
      { kind: "allow", messages: [{ role: "user" }] }
    );
    assert.equal(res.messages.length, 2);
    assert.equal(warnings.length, 1);
    assert.equal(readFileSync(arrayStateFile, "utf8"), "[]");
    const text = res.messages[1].content[0].text;
    assert.match(text, /水位：已用 105,000 tokens/);
    assert.doesNotMatch(text, /首字响应/);
    assert.match(text, /建议：当前上下文水位偏高/);

    // Verify stream whose 1st delta chunk lacks timestamp does NOT misreport 2nd chunk's timestamp as TTFT
    const untimedFirstSession = makeSession("sess-untimed-first", [
      { type: "step/start", time: 1000, data: { turn: 0, step: 1 } },
      {
        type: "assistant/message",
        time: 9500,
        data: {
          turn: 0,
          step: 1,
          stream: [
            { type: "text-delta", delta: "first" },
            { type: "text-delta", delta: "second", time: 9000 }
          ],
          usage: { inputTokens: 1000, cacheReadTokens: 9000, cacheWriteTokens: 0 }
        }
      }
    ]);
    const resUntimed = await ctx.runPreStep(
      { agent: { session: untimedFirstSession }, messages: [{ role: "user" }], step: 1, turn: 1 },
      { kind: "allow", messages: [{ role: "user" }] }
    );
    assert.equal(resUntimed.messages.length, 2);
    assert.doesNotMatch(resUntimed.messages[1].content[0].text, /首字响应/);
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("resolves TTFT from non-surface step/start + compact reasoning-chunks and ignores non-human system messages for cold cache", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "dsh-cm-real-"));
  try {
    let fakeNow = 1000 + 10 * 60 * 1000;
    const ctx = createMockContext({ pressureTokens: 60000, contextWindow: 128000 });
    apply(ctx, { stateDir, now: () => fakeNow });

    // step/start is at seq 1 (NOT in surface.nodes!), assistant/message is at seq 3 (in surface.nodes)
    const fullLog = [
      { seq: 0, type: "turn/start", time: 900, data: { turn: 1 } },
      { seq: 1, type: "step/start", time: 1000, data: { turn: 1, step: 1 } },
      {
        seq: 2,
        type: "user/message",
        time: 1005,
        data: { content: [{ type: "text", text: "q1" }], source: { kind: "user" } }
      },
      {
        seq: 3,
        type: "assistant/message",
        time: 3200,
        data: {
          turn: 1,
          step: 1,
          usage: { inputTokens: 5000, cacheReadTokens: 50000, cacheWriteTokens: 5000 },
          stream: [
            { type: "chunk", time: 1800, chunk: { type: "block-start", index: 0, blockType: "reasoning" } },
            { type: "reasoning-chunks", time0: 2100, index: 0, dt: [10], texts: ["Thinking"] }
          ]
        }
      },
      // Non-human injections after assistant reply must NOT trigger cold-cache warning
      {
        seq: 4,
        type: "user/message",
        time: fakeNow - 50,
        data: { content: [{ type: "text", text: "time snapshot" }], source: { kind: "time-context", form: "snapshot" } }
      },
      {
        seq: 5,
        type: "user/message",
        time: fakeNow - 20,
        data: { content: [{ type: "text", text: "AGENTS" }], source: { kind: "agent-instructions", form: "instructions" } }
      }
    ];

    const session = {
      id: "sess-real-ttft",
      header: { origin: "user" },
      surface: { nodes: [2, 3, 4, 5] },
      eventAt(seq) {
        return fullLog[seq];
      }
    };

    const out = await ctx.runPreStep(
      { agent: { session }, messages: [{ role: "user" }], step: 2, turn: 1 },
      { kind: "allow", messages: [{ role: "user" }] }
    );
    assert.equal(out.messages.length, 2);
    const text = out.messages[1].content[0].text;
    assert.match(text, /首字响应 1\.1s/);
    assert.doesNotMatch(text, /转冷/);

    // Backward scan MUST stop at turn/start even when stepKey is null (unkeyed step/turn)
    const crossTurnLog = [
      { seq: 0, type: "step/start", time: 1000, data: {} },
      { seq: 1, type: "turn/start", time: 5000, data: {} },
      {
        seq: 2,
        type: "assistant/message",
        time: 9000,
        data: {
          usage: { inputTokens: 1000, cacheReadTokens: 9000, cacheWriteTokens: 0 },
          stream: [{ type: "text-chunks", time0: 8500, texts: ["hi"] }]
        }
      }
    ];
    const crossTurnSession = {
      id: "sess-cross-turn",
      header: { origin: "user" },
      surface: { nodes: [2] },
      eventAt: (seq) => crossTurnLog[seq]
    };
    const crossTurnTel = createContextMonitor({ stateDir }).collectTelemetry(ctx, crossTurnSession);
    assert.equal(crossTurnTel.ttftMs, null);

    // Three-state fallback: untimed first token in attempt/primary must NOT fall back to a later stream's timestamp
    const untimedAttemptLog = [
      { seq: 0, type: "step/start", time: 1000, data: { turn: 1, step: 1 } },
      {
        seq: 1,
        type: "assistant/attempt",
        time: 2000,
        data: {
          turn: 1,
          step: 1,
          stream: [{ type: "reasoning-chunks", texts: ["untimed"] }]
        }
      },
      {
        seq: 2,
        type: "assistant/message",
        time: 4000,
        data: {
          turn: 1,
          step: 1,
          usage: { inputTokens: 1000, cacheReadTokens: 9000, cacheWriteTokens: 0 },
          stream: [{ type: "text-chunks", time0: 3500, texts: ["late"] }]
        }
      }
    ];
    const untimedAttemptSession = {
      id: "sess-untimed-attempt",
      header: { origin: "user" },
      surface: { nodes: [2] },
      eventAt: (seq) => untimedAttemptLog[seq]
    };
    const untimedAttemptTel = createContextMonitor({ stateDir }).collectTelemetry(ctx, untimedAttemptSession);
    assert.equal(untimedAttemptTel.ttftMs, null);

    // Retry scenario: attempt 1 empty (no token), attempt 2 succeeded with token, so earliest valid attempt wins
    const retryLog = [
      { seq: 0, type: "step/start", time: 1000, data: { turn: 1, step: 1 } },
      {
        seq: 1,
        type: "assistant/attempt",
        time: 1500,
        data: { turn: 1, step: 1, stream: [] }
      },
      {
        seq: 2,
        type: "assistant/attempt",
        time: 2000,
        data: {
          turn: 1,
          step: 1,
          stream: [{ type: "reasoning-chunks", time0: 2300, texts: ["retry-1"] }]
        }
      },
      {
        seq: 3,
        type: "assistant/attempt",
        time: 3000,
        data: {
          turn: 1,
          step: 1,
          stream: [{ type: "reasoning-chunks", time0: 3600, texts: ["retry-2"] }]
        }
      },
      {
        seq: 4,
        type: "assistant/message",
        time: 4000,
        data: {
          turn: 1,
          step: 1,
          usage: { inputTokens: 1000, cacheReadTokens: 9000, cacheWriteTokens: 0 },
          stream: [{ type: "text-chunks", time0: 3900, texts: ["final"] }]
        }
      }
    ];
    const retrySession = {
      id: "sess-retry-ttft",
      header: { origin: "user" },
      surface: { nodes: [4] },
      eventAt: (seq) => retryLog[seq]
    };
    const retryTel = createContextMonitor({ stateDir }).collectTelemetry(ctx, retrySession);
    assert.equal(retryTel.ttftMs, 1300);

    // Official assistantStreamFirstTokenTime branch must also preserve three-state untimed-token rule
    const injectedMonitor = createContextMonitor({
      stateDir,
      assistantStreamFirstTokenTime: (stream) => stream?.[0]?.time0
    });
    const injectedUntimedTel = injectedMonitor.collectTelemetry(ctx, untimedAttemptSession);
    assert.equal(injectedUntimedTel.ttftMs, null);

    // Forward scan with two consecutive unkeyed steps must isolate unkeyedAttempts per step
    const twoUnkeyedStepsSession = makeSession("sess-two-unkeyed", [
      { type: "step/start", time: 1000, data: {} },
      {
        type: "assistant/attempt",
        time: 1200,
        data: { stream: [{ type: "reasoning-chunks", time0: 1500, texts: ["step1"] }] }
      },
      {
        type: "assistant/message",
        time: 2000,
        data: { usage: { inputTokens: 1000, cacheReadTokens: 9000, cacheWriteTokens: 0 } }
      },
      { type: "step/start", time: 5000, data: {} },
      {
        type: "assistant/attempt",
        time: 5200,
        data: { stream: [{ type: "reasoning-chunks", time0: 5500, texts: ["step2"] }] }
      },
      {
        type: "assistant/message",
        time: 6000,
        data: { usage: { inputTokens: 1000, cacheReadTokens: 9000, cacheWriteTokens: 0 } }
      }
    ]);
    const twoUnkeyedTel = createContextMonitor({ stateDir }).collectTelemetry(ctx, twoUnkeyedStepsSession);
    assert.equal(twoUnkeyedTel.ttftMs, 500);
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("collectTelemetry and pre-step hook tolerate strict Cordis Proxy missing tokenMeter/agents", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "dsh-cm-strict-"));
  try {
    const base = createMockContext();
    const allowed = new Set(["get", "on", "runPreStep"]);
    const strictCtx = new Proxy(base, {
      get(target, prop, receiver) {
        if (typeof prop === "string" && !allowed.has(prop)) {
          throw new Error(`cannot get property "${prop}" without inject`);
        }
        return Reflect.get(target, prop, receiver);
      }
    });
    apply(strictCtx, { stateDir });
    const session = makeSession("sess-cm-strict", [
      { type: "user/message", time: 1000, data: { content: [{ type: "text", text: "你好" }], source: { kind: "user" } } },
      {
        type: "assistant/message",
        time: 2000,
        data: { usage: { inputTokens: 1000, cacheReadTokens: 4000, cacheWriteTokens: 0 } }
      }
    ]);
    const res = await strictCtx.runPreStep({ agent: { session }, messages: [{ role: "user" }], step: 1, turn: 1 });
    assert.equal(res.messages.length, 2);
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

