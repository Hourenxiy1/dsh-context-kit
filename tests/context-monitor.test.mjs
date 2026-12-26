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
  evalMainExecTier,
  evalSubagentWarn,
  inject,
  name,
  resolveDualCapThreshold
} from "../src/context-monitor/index.js";
import { withFileLock } from "../src/shared/atomic-fs.js";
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
    },
    async runToolExecute(exec, nextResult = { content: [{ type: "text", text: "ok" }] }) {
      const list = handlers.get("tools/execute") ?? [];
      assert.equal(list.length, 1);
      return list[0].fn(exec, async () => nextResult);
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
  assert.equal(DEFAULTS.warnPct, 0.60);
  assert.equal(DEFAULTS.highTokens, 150000);
  assert.equal(DEFAULTS.planWarnPct, 0.50);
  assert.equal(DEFAULTS.planWarnTokens, 150000);
  assert.equal(DEFAULTS.execYellowPct, 0.60);
  assert.equal(DEFAULTS.execYellowTokens, 250000);
  assert.equal(DEFAULTS.execRedPct, 0.75);
  assert.equal(DEFAULTS.execRedTokens, 350000);
  assert.equal(DEFAULTS.execPhysicalPct, 0.75);
  assert.equal(DEFAULTS.execResetPct, 0.50);
  assert.equal(DEFAULTS.execResetTokens, 200000);
  assert.equal(DEFAULTS.subagentWarnPct, 0.60);
  assert.equal(DEFAULTS.subagentWarnTokens, 180000);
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

test("stays silent with zero disk I/O for low-water subagent, warns once at dual-cap, and flags official compaction", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "dsh-cm-sub-"));
  try {
    // Low-water subagent with only spine-checkpoint -> completely silent & zero disk write
    let subPressure = 120000;
    const ctx = {
      handlers: new Map(),
      on(event, fn, opts) {
        this.handlers.set(event, { fn, opts });
        return () => {};
      },
      get(service) {
        if (service === "tokenMeter") {
          return { contextPressure: () => ({ pressureTokens: subPressure, contextWindow: 1000000 }) };
        }
        return undefined;
      }
    };
    apply(ctx, { stateDir });

    const lowSub = makeSession(
      "sub-low",
      [
        { type: "user/message", time: 1000, data: { source: { kind: "spine-checkpoint", compactionId: "sp1" } } },
        { type: "assistant/message", time: 2000, data: { usage: { inputTokens: 10000, cacheReadTokens: 110000, cacheWriteTokens: 0 } } }
      ],
      { origin: "subagent", parentSession: "root-1" }
    );
    const outLow = await ctx.handlers.get("agent/pre-step").fn(
      { agent: { id: "agent-sub-low", session: lowSub }, messages: [{ role: "user" }], step: 1, turn: 1 },
      async () => ({ kind: "allow", messages: [{ role: "user" }] })
    );
    assert.equal(outLow.messages.length, 1);
    assert.equal(existsSync(join(stateDir, "sub-low.json")), false);

    // High-water subagent (>= 180k on 1M window) -> warns once without mentioning "热切"
    subPressure = 185000;
    const warnSub = makeSession(
      "sub-warn",
      [
        { type: "user/message", time: 1000, data: { source: { kind: "spine-checkpoint", compactionId: "sp1" } } },
        { type: "assistant/message", time: 2000, data: { usage: { inputTokens: 15000, cacheReadTokens: 170000, cacheWriteTokens: 0 } } }
      ],
      { origin: "subagent", parentSession: "root-1" }
    );
    const outWarn1 = await ctx.handlers.get("agent/pre-step").fn(
      { agent: { id: "agent-sub-w", session: warnSub }, messages: [{ role: "user" }], step: 1, turn: 1 },
      async () => ({ kind: "allow", messages: [{ role: "user" }] })
    );
    assert.equal(outWarn1.messages.length, 2);
    assert.match(outWarn1.messages[1].content[0].text, /子代理防爆黄灯/);
    assert.doesNotMatch(outWarn1.messages[1].content[0].text, /热切/);

    const outWarn2 = await ctx.handlers.get("agent/pre-step").fn(
      { agent: { id: "agent-sub-w", session: warnSub }, messages: [{ role: "user" }], step: 2, turn: 1 },
      async () => ({ kind: "allow", messages: [{ role: "user" }] })
    );
    assert.equal(outWarn2.messages.length, 1);

    // Official compact-checkpoint on subagent -> emits [已触发压缩 1 次] without mentioning "热切"
    const compactSub = makeSession(
      "sub-compact",
      [
        { type: "user/message", time: 1000, data: { source: { kind: "compact-checkpoint", compactionId: "c1" } } },
        { type: "assistant/message", time: 2000, data: { usage: { inputTokens: 10000, cacheReadTokens: 80000, cacheWriteTokens: 10000 } } }
      ],
      { origin: "subagent", parentSession: "root-1" }
    );
    const outCmp = await ctx.handlers.get("agent/pre-step").fn(
      { agent: { id: "agent-sub-c", session: compactSub }, messages: [{ role: "user" }], step: 1, turn: 1 },
      async () => ({ kind: "allow", messages: [{ role: "user" }] })
    );
    assert.equal(outCmp.messages.length, 2);
    assert.match(outCmp.messages[1].content[0].text, /\[已触发压缩 1 次\]/);
    assert.doesNotMatch(outCmp.messages[1].content[0].text, /热切/);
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

    // Case C: Genuine human message AFTER assistant message > 5 min ago AND contextTokens >= 50k -> pre-turn idle notice (no false "转冷")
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
    assert.match(resC.messages[1].content[0].text, /轮前已闲置 10 分钟（上轮命中 83%；本轮生成后缓存将重新预热，是否变冷取决于后续等待时长）/);
    assert.doesNotMatch(resC.messages[1].content[0].text, /转冷/);

    // Assistant message WITHOUT usage must NOT reuse stale usage or clear lastReportedPreTurnIdle!
    const noUsageReplySession = makeSession("sess-cold-c", [
      {
        type: "assistant/message",
        time: 1000,
        data: { usage: { inputTokens: 5000, cacheReadTokens: 50000, cacheWriteTokens: 5000 } }
      },
      { type: "user/message", time: fakeNow - 100, data: { content: [{ type: "text", text: "I am back" }], source: { kind: "user" } } },
      {
        type: "assistant/message",
        time: fakeNow + 20,
        data: {}
      }
    ]);
    const resCNoUsage = await ctx.runPreStep(
      { agent: { session: noUsageReplySession }, messages: [{ role: "user" }], step: 2, turn: 1 },
      { kind: "allow", messages: [{ role: "user" }] }
    );
    assert.equal(resCNoUsage.messages.length, 1);

    // Even if an intra-turn jump happens while usage is still stale, label hit rate as last-turn AND keep pending refresh!
    const jumpCtxPressure = { pressureTokens: 80000, contextWindow: 128000 };
    const ctxJump = {
      handlers: new Map(),
      on(event, fn, opts) {
        this.handlers.set(event, { fn, opts });
        return () => {};
      },
      get(service) {
        if (service === "tokenMeter") return { contextPressure: () => jumpCtxPressure };
        return undefined;
      }
    };
    apply(ctxJump, { stateDir, now: () => fakeNow });
    const jumpStateSess = makeSession("sess-cold-jump", [
      {
        type: "assistant/message",
        time: 1000,
        data: { usage: { inputTokens: 5000, cacheReadTokens: 50000, cacheWriteTokens: 5000 } }
      },
      { type: "user/message", time: fakeNow - 100, data: { content: [{ type: "text", text: "I am back" }], source: { kind: "user" } } }
    ]);
    jumpCtxPressure.pressureTokens = 60000;
    const j1 = await ctxJump.handlers.get("agent/pre-step").fn(
      { agent: { session: jumpStateSess }, messages: [{ role: "user" }], step: 1, turn: 1 },
      async () => ({ kind: "allow", messages: [{ role: "user" }] })
    );
    assert.match(j1.messages[1].content[0].text, /轮前已闲置 10 分钟/);

    jumpCtxPressure.pressureTokens = 80000;
    const jumpNoUsageSess = makeSession("sess-cold-jump", [
      {
        type: "assistant/message",
        time: 1000,
        data: { usage: { inputTokens: 5000, cacheReadTokens: 50000, cacheWriteTokens: 5000 } }
      },
      { type: "user/message", time: fakeNow - 100, data: { content: [{ type: "text", text: "I am back" }], source: { kind: "user" } } },
      { type: "assistant/message", time: fakeNow + 20, data: {} }
    ]);
    const j2 = await ctxJump.handlers.get("agent/pre-step").fn(
      { agent: { session: jumpNoUsageSess }, messages: [{ role: "user" }], step: 2, turn: 1 },
      async () => ({ kind: "allow", messages: [{ role: "user" }] })
    );
    assert.equal(j2.messages.length, 2);
    assert.match(j2.messages[1].content[0].text, /上轮命中 83%（待本轮实测更新）/);
    assert.equal(JSON.parse(readFileSync(join(stateDir, "sess-cold-jump.json"), "utf8")).lastReportedPreTurnIdle, true);

    const jumpFreshSess = makeSession("sess-cold-jump", [
      {
        type: "assistant/message",
        time: 1000,
        data: { usage: { inputTokens: 5000, cacheReadTokens: 50000, cacheWriteTokens: 5000 } }
      },
      { type: "user/message", time: fakeNow - 100, data: { content: [{ type: "text", text: "I am back" }], source: { kind: "user" } } },
      { type: "assistant/message", time: fakeNow + 50, data: { usage: { inputTokens: 2000, cacheReadTokens: 78000, cacheWriteTokens: 0 } } }
    ]);
    const j3 = await ctxJump.handlers.get("agent/pre-step").fn(
      { agent: { session: jumpFreshSess }, messages: [{ role: "user" }], step: 3, turn: 1 },
      async () => ({ kind: "allow", messages: [{ role: "user" }] })
    );
    assert.equal(j3.messages.length, 2);
    assert.match(j3.messages[1].content[0].text, /缓存命中 98%/);
    assert.equal(JSON.parse(readFileSync(join(stateDir, "sess-cold-jump.json"), "utf8")).lastReportedPreTurnIdle, false);

    // Once fresh assistant usage arrives in the SAME turn, monitor refreshes back to live hit rate!
    const refreshedSession = makeSession("sess-cold-c", [
      {
        type: "assistant/message",
        time: 1000,
        data: { usage: { inputTokens: 5000, cacheReadTokens: 50000, cacheWriteTokens: 5000 } }
      },
      { type: "user/message", time: fakeNow - 100, data: { content: [{ type: "text", text: "I am back" }], source: { kind: "user" } } },
      {
        type: "assistant/message",
        time: fakeNow + 50,
        data: { usage: { inputTokens: 2000, cacheReadTokens: 58000, cacheWriteTokens: 0 } }
      }
    ]);
    const resCRefresh = await ctx.runPreStep(
      { agent: { session: refreshedSession }, messages: [{ role: "user" }], step: 3, turn: 1 },
      { kind: "allow", messages: [{ role: "user" }] }
    );
    assert.equal(resCRefresh.messages.length, 2);
    assert.match(resCRefresh.messages[1].content[0].text, /缓存命中 97%/);
    assert.doesNotMatch(resCRefresh.messages[1].content[0].text, /轮前已闲置/);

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

    // Turn 1 step 4 -> 86k (+30k >= 15k, 67% >= 60% yellow on 128k) -> re-notifies with handoff warning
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

test("formats unknown contextWindow cleanly, triggers on unknown-window planWarn >= 150k, and omits TTFT when no first-token sample exists", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "dsh-cm-edge-"));
  try {
    const warnings = [];
    const arrayStateFile = join(stateDir, "sess-edge.json");
    writeFileSync(arrayStateFile, "[]", "utf8");

    const ctx = createMockContext({ pressureTokens: 155000 }); // contextWindow unknown -> planWarn = 150k
    apply(ctx, { stateDir, warn: (m) => warnings.push(m), now: () => 20000 });

    const session = makeSession("sess-edge", [
      { type: "step/start", time: "2026-12-14T15:00:00.000Z", data: { turn: 0, step: 1 } },
      {
        type: "assistant/message",
        time: "2026-12-14T15:00:02.500Z",
        data: {
          turn: 0,
          step: 1,
          usage: { inputTokens: 5000, cacheReadTokens: 150000, cacheWriteTokens: 0 }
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
    assert.match(text, /水位：已用 155,000 tokens/);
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

test("dual-cap thresholds match 1M / 200k / 128k / unknown window specification", () => {
  // 1M window
  assert.equal(resolveDualCapThreshold(1_000_000, DEFAULTS.planWarnPct, DEFAULTS.planWarnTokens), 150_000);
  const t1M_0 = evalMainExecTier(200_000, 1_000_000);
  assert.equal(t1M_0.tier, 0);
  assert.equal(t1M_0.belowReset, false);
  assert.equal(t1M_0.yellowAt, 250_000);
  assert.equal(t1M_0.redAt, 350_000);
  assert.equal(t1M_0.resetAt, 200_000);
  assert.equal(t1M_0.physicalAt, 750_000);
  assert.equal(t1M_0.overrideBuffer, 25_000);
  assert.equal(evalMainExecTier(199_999, 1_000_000).belowReset, true);
  assert.equal(evalMainExecTier(250_000, 1_000_000).tier, 1);
  assert.equal(evalMainExecTier(350_000, 1_000_000).tier, 2);
  assert.equal(evalMainExecTier(750_000, 1_000_000).tier, 3);
  assert.equal(evalSubagentWarn(179_999, 1_000_000), false);
  assert.equal(evalSubagentWarn(180_000, 1_000_000), true);

  // 200k window (physical 150k === red 150k -> no separate Tier 3)
  assert.equal(resolveDualCapThreshold(200_000, DEFAULTS.planWarnPct, DEFAULTS.planWarnTokens), 100_000);
  const t200 = evalMainExecTier(160_000, 200_000);
  assert.equal(t200.tier, 2);
  assert.equal(t200.yellowAt, 120_000);
  assert.equal(t200.redAt, 150_000);
  assert.equal(t200.overrideBuffer, 16_000);
  assert.equal(evalSubagentWarn(120_000, 200_000), true);

  // 128k window (red 96k < 80% = 102.4k)
  assert.equal(resolveDualCapThreshold(128_000, DEFAULTS.planWarnPct, DEFAULTS.planWarnTokens), 64_000);
  const t128 = evalMainExecTier(96_000, 128_000);
  assert.equal(t128.tier, 2);
  assert.equal(t128.yellowAt, 76_800);
  assert.equal(t128.redAt, 96_000);
  assert.equal(t128.overrideBuffer, 10_240);
  assert.equal(evalSubagentWarn(76_800, 128_000), true);

  // Unknown window
  const tUnk = evalMainExecTier(NaN, undefined);
  assert.equal(tUnk.tier, 0);
  assert.equal(tUnk.belowReset, true);
  assert.equal(tUnk.yellowAt, 250_000);
  assert.equal(tUnk.redAt, 350_000);
  assert.equal(tUnk.physicalAt, null);
  assert.equal(tUnk.overrideBuffer, 12_000);
  assert.equal(evalMainExecTier(350_000, null).tier, 2);
  assert.equal(evalSubagentWarn(180_000, undefined), true);
  assert.equal(evalSubagentWarn(-1, 1_000_000), false);
});

test("main execution braking state machine: buffer, yellow, red, physical Tier 3, reset, and official compact re-arm", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "dsh-cm-brake-"));
  try {
    let pressure = 260_000;
    const ctx = {
      handlers: new Map(),
      on(event, fn, opts) {
        this.handlers.set(event, { fn, opts });
        return () => {};
      },
      get(service) {
        if (service === "tokenMeter") {
          return { contextPressure: () => ({ pressureTokens: pressure, contextWindow: 1_000_000 }) };
        }
        return undefined;
      }
    };
    apply(ctx, { stateDir, now: () => 50_000 });
    const preStep = (session, step, turn) =>
      ctx.handlers.get("agent/pre-step").fn(
        { agent: { session }, messages: [{ role: "user" }], step, turn },
        async () => ({ kind: "allow", messages: [{ role: "user" }] })
      );

    // Turn 1: planning warning at 260k (1M window -> Tier 1)
    const planEvents = [
      { type: "turn/start", time: 1000, data: { turn: 1 } },
      { type: "user/message", time: 1100, data: { content: [{ type: "text", text: "给我出方案" }], source: { kind: "user" } } },
      { type: "assistant/message", time: 2000, data: { usage: { inputTokens: 10000, cacheReadTokens: 250000, cacheWriteTokens: 0 } } }
    ];
    const rPlan = await preStep(makeSession("sess-brake", planEvents), 1, 1);
    assert.equal(rPlan.messages.length, 2);
    assert.match(rPlan.messages[1].content[0].text, /建议：/);

    // Turn 2: standalone "开工" -> silent + sets 25k override buffer (base 260k)
    const goEvents = [
      ...planEvents,
      { type: "turn/start", time: 3000, data: { turn: 2 } },
      { type: "user/message", time: 3100, data: { content: [{ type: "text", text: "开工" }], source: { kind: "user" } } }
    ];
    const rGo = await preStep(makeSession("sess-brake", goEvents), 1, 2);
    assert.equal(rGo.messages.length, 1);

    // Turn 2 step 2: 280k (+20k < 25k buffer) -> suppressed
    pressure = 280_000;
    assert.equal((await preStep(makeSession("sess-brake", goEvents), 2, 2)).messages.length, 1);

    // Turn 2 step 3: 290k (+30k >= 25k buffer) -> yellow warning ONCE
    pressure = 290_000;
    const rYellow = await preStep(makeSession("sess-brake", goEvents), 3, 2);
    assert.equal(rYellow.messages.length, 2);
    assert.match(rYellow.messages[1].content[0].text, /执行期黄灯预警/);
    assert.equal((await preStep(makeSession("sess-brake", goEvents), 4, 2)).messages.length, 1);

    // Turn 2 step 5: 355k -> Tier 2 red stop-line brake (NOT blocked by buffer)
    pressure = 355_000;
    const rRed = await preStep(makeSession("sess-brake", goEvents), 5, 2);
    assert.equal(rRed.messages.length, 2);
    assert.match(rRed.messages[1].content[0].text, /执行期红灯强刹/);
    assert.match(rRed.messages[1].content[0].text, /执行期防爆刹车/);
    assert.equal((await preStep(makeSession("sess-brake", goEvents), 6, 2)).messages.length, 1);

    // Turn 3: user replies "继续" at 360k -> silent, keeps execWarnTier=2 so red won't nag again
    pressure = 360_000;
    const contEvents = [
      ...goEvents,
      { type: "turn/start", time: 4000, data: { turn: 3 } },
      { type: "user/message", time: 4100, data: { content: [{ type: "text", text: "继续" }], source: { kind: "user" } } }
    ];
    assert.equal((await preStep(makeSession("sess-brake", contEvents), 1, 3)).messages.length, 1);
    pressure = 420_000;
    assert.equal((await preStep(makeSession("sess-brake", contEvents), 2, 3)).messages.length, 1);

    // Turn 3 step 3: 750k -> Tier 3 physical last-chance stop on 1M window!
    pressure = 750_000;
    const rPhys = await preStep(makeSession("sess-brake", contEvents), 3, 3);
    assert.equal(rPhys.messages.length, 2);
    assert.match(rPhys.messages[1].content[0].text, /大窗极限物理刹车/);

    // Official compact-checkpoint arrives -> stop-line + resets execWarnTier so climbing re-arms!
    pressure = 180_000;
    const afterCmpEvents = [
      ...contEvents,
      { type: "user/message", time: 5000, data: { source: { kind: "compact-checkpoint", compactionId: "off-1" } } }
    ];
    const rCmp = await preStep(makeSession("sess-brake", afterCmpEvents), 4, 3);
    assert.equal(rCmp.messages.length, 2);
    assert.match(rCmp.messages[1].content[0].text, /官方大压缩止损/);

    // Climb back to 260k after re-arm -> yellow fires again!
    pressure = 260_000;
    const rReYellow = await preStep(makeSession("sess-brake", afterCmpEvents), 5, 3);
    assert.equal(rReYellow.messages.length, 2);
    assert.match(rReYellow.messages[1].content[0].text, /执行期黄灯预警/);

    // Slim down below reset (< 200k on 1M) -> auto-resets execWarnTier silently
    pressure = 150_000;
    assert.equal((await preStep(makeSession("sess-brake", afterCmpEvents), 6, 3)).messages.length, 1);
    pressure = 260_000;
    const rAfterReset = await preStep(makeSession("sess-brake", afterCmpEvents), 7, 3);
    assert.equal(rAfterReset.messages.length, 2);
    assert.match(rAfterReset.messages[1].content[0].text, /执行期黄灯预警/);
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("execution channel detection respects tools/execute passive observation, handoff auto-execute, and rejects '热切开工'", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "dsh-cm-exec-chan-"));
  const workDir = mkdtempSync(join(tmpdir(), "dsh-cm-work-"));
  try {
    let pressure = 260_000;
    const ctx = {
      handlers: new Map(),
      on(event, fn, opts) {
        this.handlers.set(event, { fn, opts });
        return () => {};
      },
      get(service) {
        if (service === "tokenMeter") {
          return { contextPressure: () => ({ pressureTokens: pressure, contextWindow: 1_000_000 }) };
        }
        return undefined;
      }
    };
    apply(ctx, { stateDir, now: () => 10_000 });
    const preStep = (session, step, turn) =>
      ctx.handlers.get("agent/pre-step").fn(
        { agent: { session }, messages: [{ role: "user" }], step, turn },
        async () => ({ kind: "allow", messages: [{ role: "user" }] })
      );
    const toolExec = (exec, nextRes) =>
      ctx.handlers.get("tools/execute").fn(exec, async () => nextRes);

    // 1. "热切开工" stays in PLANNING channel (does NOT unlock current window execution channel)
    const handoffSession = makeSession("sess-handoff-stay", [
      { type: "turn/start", time: 1000, data: { turn: 1 } },
      { type: "user/message", time: 1100, data: { content: [{ type: "text", text: "热切开工" }], source: { kind: "user" } } },
      { type: "assistant/message", time: 2000, data: { usage: { inputTokens: 10000, cacheReadTokens: 250000, cacheWriteTokens: 0 } } }
    ]);
    const h1 = await preStep(handoffSession, 1, 1);
    assert.equal(h1.messages.length, 2);
    assert.doesNotMatch(h1.messages[1].content[0].text, /执行期黄灯预警/);

    // GO_GUARD_BLOCKED, safe-dir writes, and read-only shell commands touching `.md` files MUST NOT mark executing
    await toolExec(
      { tool: "write", arguments: { path: "real.txt" }, session: handoffSession, cwd: workDir, turn: 1 },
      { isError: true, error: { info: { code: "GO_GUARD_BLOCKED" } } }
    );
    await toolExec(
      { tool: "write", arguments: { path: ".scratch/draft.md" }, session: handoffSession, cwd: workDir, turn: 1 },
      { content: [{ type: "text", text: "ok" }] }
    );
    await toolExec(
      { tool: "bash", arguments: { command: "cat README.md" }, session: handoffSession, cwd: workDir, turn: 1 },
      { content: [{ type: "text", text: "readme" }] }
    );
    await toolExec(
      { tool: "pwsh", arguments: { command: "Get-Content README.md" }, session: handoffSession, cwd: workDir, turn: 1 },
      { content: [{ type: "text", text: "readme" }] }
    );
    pressure = 360_000;
    const h2 = await preStep(handoffSession, 2, 1);
    assert.equal(h2.messages.length, 2);
    assert.doesNotMatch(h2.messages[1].content[0].text, /执行期红灯强刹/);

    // Successful PowerShell call-operator write (`& Set-Content`) must switch to active execution!
    const ampSession = makeSession("sess-ps-amp", [
      { type: "turn/start", time: 1000, data: { turn: 1 } },
      { type: "user/message", time: 1100, data: { content: [{ type: "text", text: "热切开工" }], source: { kind: "user" } } },
      { type: "assistant/message", time: 2000, data: { usage: { inputTokens: 10000, cacheReadTokens: 250000, cacheWriteTokens: 0 } } }
    ]);
    pressure = 260_000;
    await preStep(ampSession, 1, 1);
    await toolExec(
      { tool: "pwsh", arguments: { command: "& Set-Content out.md hello" }, session: ampSession, cwd: workDir, turn: 1 },
      { content: [{ type: "text", text: "ok" }] }
    );
    pressure = 360_000;
    const hAmp = await preStep(ampSession, 2, 1);
    assert.equal(hAmp.messages.length, 2);
    assert.match(hAmp.messages[1].content[0].text, /执行期红灯强刹/);

    // Successful piped mutating shell command switches to active execution!
    await toolExec(
      { tool: "pwsh", arguments: { command: "Get-Content README.md | Set-Content out.md" }, session: handoffSession, cwd: workDir, turn: 1 },
      { content: [{ type: "text", text: "ok" }] }
    );
    const hPipe = await preStep(handoffSession, 3, 1);
    assert.equal(hPipe.messages.length, 2);
    assert.match(hPipe.messages[1].content[0].text, /执行期红灯强刹/);

    // Planning-state drop below reset (< 200k) without emitting notice MUST still clear execWarnTier!
    const planResetSess = makeSession("sess-plan-reset", [
      { type: "turn/start", time: 1000, data: { turn: 1 } },
      { type: "user/message", time: 1100, data: { content: [{ type: "text", text: "先看方案" }], source: { kind: "user" } } },
      { type: "assistant/message", time: 2000, data: { usage: { inputTokens: 10000, cacheReadTokens: 350000, cacheWriteTokens: 0 } } }
    ]);
    pressure = 360_000;
    writeFileSync(
      join(stateDir, "sess-plan-reset.json"),
      JSON.stringify({
        seenOfficialIds: [],
        seenSpineIds: [],
        lastNotifiedTurn: 1,
        lastNotifiedTokens: 360_000,
        execWarnTier: 2,
        execOverrideBaseTokens: 0,
        execOverrideBaseWindow: 0,
        lastReportedPreTurnIdle: false,
        subagentWarned: false
      }),
      "utf8"
    );
    // Drop below 200k in same planning turn -> silent, but persists execWarnTier = 0!
    pressure = 150_000;
    assert.equal((await preStep(planResetSess, 2, 1)).messages.length, 1);
    const persistedReset = JSON.parse(readFileSync(join(stateDir, "sess-plan-reset.json"), "utf8"));
    assert.equal(persistedReset.execWarnTier, 0);

    // Verify observed write expires after TTL and across new turn/start even when turn & humanKey are null
    const unkeyedBase = [
      { type: "turn/start", time: 1000, data: {} },
      { type: "assistant/message", time: 2000, data: { usage: { inputTokens: 10000, cacheReadTokens: 250000, cacheWriteTokens: 0 } } }
    ];
    let fakeNow = 10_000;
    const ttlCtx = {
      handlers: new Map(),
      on(event, fn, opts) {
        this.handlers.set(event, { fn, opts });
        return () => {};
      },
      get(service) {
        if (service === "tokenMeter") {
          return { contextPressure: () => ({ pressureTokens: 360_000, contextWindow: 1_000_000 }) };
        }
        return undefined;
      }
    };
    apply(ttlCtx, { stateDir, now: () => fakeNow });
    const unkeyedSess1 = makeSession("sess-ttl", unkeyedBase);
    await ttlCtx.handlers.get("agent/pre-step").fn(
      { agent: { session: unkeyedSess1 }, messages: [{ role: "user" }], step: 1, turn: 1 },
      async () => ({ kind: "allow", messages: [{ role: "user" }] })
    );
    await ttlCtx.handlers.get("tools/execute").fn(
      { tool: "write", arguments: { path: "formal.txt" }, session: unkeyedSess1, cwd: workDir },
      async () => ({ content: [{ type: "text", text: "ok" }] })
    );
    // Advance past 30-min TTL -> write observation must expire and NOT trigger exec red brake
    fakeNow = 10_000 + 31 * 60 * 1000;
    const afterTtl = await ttlCtx.handlers.get("agent/pre-step").fn(
      { agent: { session: unkeyedSess1 }, messages: [{ role: "user" }], step: 2, turn: 1 },
      async () => ({ kind: "allow", messages: [{ role: "user" }] })
    );
    assert.equal(afterTtl.messages.length, 1);

    // Record fresh write then cross new turn/start -> must invalidate observation
    await ttlCtx.handlers.get("tools/execute").fn(
      { tool: "write", arguments: { path: "formal.txt" }, session: unkeyedSess1, cwd: workDir },
      async () => ({ content: [{ type: "text", text: "ok" }] })
    );
    const unkeyedSess2 = makeSession("sess-ttl", [
      ...unkeyedBase,
      { type: "turn/start", time: 3000, data: {} }
    ]);
    const afterNewTurnStart = await ttlCtx.handlers.get("agent/pre-step").fn(
      { agent: { session: unkeyedSess2 }, messages: [{ role: "user" }], step: 3, turn: 1 },
      async () => ({ kind: "allow", messages: [{ role: "user" }] })
    );
    assert.equal(afterNewTurnStart.messages.length, 1);

    // 2. Trusted handoff auto-execute notice (with no human message) activates execution channel
    pressure = 260_000;
    const childAuto = makeSession("sess-child-auto", [
      { type: "turn/start", time: 1000, data: { turn: 1 } },
      {
        type: "user/message",
        time: 1100,
        data: {
          content: [{ type: "text", text: "auto" }],
          source: {
            kind: "session-handoff",
            form: "notice",
            autoExecute: true,
            parentSessionId: "p-1",
            authorizedByParentSessionId: "p-1"
          }
        }
      },
      { type: "assistant/message", time: 2000, data: { usage: { inputTokens: 10000, cacheReadTokens: 250000, cacheWriteTokens: 0 } } }
    ]);
    await preStep(childAuto, 1, 1); // turn-start snapshot (turn 1)
    pressure = 360_000;
    const autoRed = await preStep(childAuto, 2, 1);
    assert.equal(autoRed.messages.length, 2);
    assert.match(autoRed.messages[1].content[0].text, /执行期红灯强刹/);
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
    rmSync(workDir, { recursive: true, force: true });
  }
});

test("supports v1.1.0 legacy state/config compatibility and degrades safely on lock timeout", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "dsh-cm-compat-"));
  try {
    // Legacy state file missing v1.2.0 fields loads cleanly
    writeFileSync(
      join(stateDir, "sess-legacy.json"),
      JSON.stringify({ seenOfficialIds: ["old-1"], seenSpineIds: ["sp-1"], lastNotifiedTurn: 0, lastNotifiedTokens: 50000 }),
      "utf8"
    );

    const ctx = createMockContext({ pressureTokens: 120_000, contextWindow: 1_000_000 });
    // Legacy config: highTokens=110000 maps to planWarnTokens when planWarnTokens omitted
    apply(ctx, { stateDir, highTokens: 110_000, warnPct: 0.55, now: () => 5000 });

    const legacySess = makeSession("sess-legacy", [
      { type: "assistant/message", time: 2000, data: { usage: { inputTokens: 20000, cacheReadTokens: 100000, cacheWriteTokens: 0 } } }
    ]);
    const rLegacy = await ctx.runPreStep(
      { agent: { session: legacySess }, messages: [{ role: "user" }], step: 1, turn: 1 },
      { kind: "allow", messages: [{ role: "user" }] }
    );
    assert.equal(rLegacy.messages.length, 2);
    assert.match(rLegacy.messages[1].content[0].text, /官方大压缩 1 次 \/ 边做边压轻切 1 次/);
    assert.match(rLegacy.messages[1].content[0].text, /建议：/);

    // Lock timeout degrades cleanly to memory state without crashing or overwriting disk file
    const lockTarget = join(stateDir, "sess-locked.json");
    writeFileSync(lockTarget, JSON.stringify({ seenOfficialIds: ["keep-me"], seenSpineIds: [], lastNotifiedTurn: 0, lastNotifiedTokens: 10000 }), "utf8");
    const warnings = [];
    const ctxLock = createMockContext({ pressureTokens: 50_000, contextWindow: 1_000_000 });
    apply(ctxLock, { stateDir, lockTimeoutMs: 60, warn: (m) => warnings.push(m), now: () => 5000 });

    const lockedSess = makeSession("sess-locked", [
      { type: "assistant/message", time: 2000, data: { usage: { inputTokens: 5000, cacheReadTokens: 45000, cacheWriteTokens: 0 } } }
    ]);

    await withFileLock(`${lockTarget}.lock`, async () => {
      const rLocked = await ctxLock.runPreStep(
        { agent: { session: lockedSess }, messages: [{ role: "user" }], step: 1, turn: 1 },
        { kind: "allow", messages: [{ role: "user" }] }
      );
      assert.equal(rLocked.messages.length, 2);
    });
    assert.ok(warnings.some((w) => w.includes("获取状态锁失败")));
    assert.deepEqual(JSON.parse(readFileSync(lockTarget, "utf8")).seenOfficialIds, ["keep-me"]);
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

