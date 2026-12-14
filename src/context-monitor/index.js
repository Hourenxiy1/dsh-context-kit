import { homedir } from "node:os";
import { join } from "node:path";
import { readJsonSafe, writeJsonAtomic } from "../shared/atomic-fs.js";
import {
  fallbackCreateUserMessage,
  getOptionalService,
  isGenuineHumanMessage,
  isSubagentSession,
  loadDshLlmOptional,
  loadSchemasteryOptional,
  safeSessionFileKey
} from "../shared/session-utils.js";

const OFFICIAL_COMPACT_KIND = "compact-checkpoint";
const LIVE_COMPACT_KIND = "spine-checkpoint";
const SOURCE_KIND = "dsh-context-monitor";

let dshLlm = null;
try {
  dshLlm = await loadDshLlmOptional();
} catch {
  dshLlm = null;
}

let Schema = null;
try {
  Schema = await loadSchemasteryOptional();
} catch {
  Schema = null;
}

export const DEFAULTS = Object.freeze({
  warnPct: 0.65,
  highTokens: 100000,
  intraTurnJumpTokens: 15000,
  coldIdleMs: 300000,
  coldMinTokens: 50000,
  slowTtftMs: 8000
});

function unwrapReactive(value) {
  if (value && typeof value === "object" && typeof value.get === "function") {
    return value.get();
  }
  return value;
}

function finiteNumber(value, fallback, { min = -Infinity, max = Infinity } = {}) {
  const raw = unwrapReactive(value);
  if (typeof raw !== "number" || !Number.isFinite(raw)) return fallback;
  if (raw < min || raw > max) return fallback;
  return raw;
}

function resolveOptions(opts = {}) {
  const rawConfig = opts?.config && typeof opts.config === "object" ? opts.config : {};
  const merged = { ...rawConfig, ...opts };

  const warnPct = finiteNumber(merged.warnPct, DEFAULTS.warnPct, { min: 0, max: 1 });
  const highTokens = finiteNumber(merged.highTokens, DEFAULTS.highTokens, { min: 0 });
  const intraTurnJumpTokens = finiteNumber(
    merged.intraTurnJumpTokens,
    DEFAULTS.intraTurnJumpTokens,
    { min: 0 }
  );
  const coldIdleMs = finiteNumber(merged.coldIdleMs, DEFAULTS.coldIdleMs, { min: 0 });
  const coldMinTokens = finiteNumber(merged.coldMinTokens, DEFAULTS.coldMinTokens, { min: 0 });
  const slowTtftMs = finiteNumber(merged.slowTtftMs, DEFAULTS.slowTtftMs, { min: 0 });

  const rawStateDir = unwrapReactive(merged.stateDir);
  const stateDir =
    typeof rawStateDir === "string" && rawStateDir.trim().length > 0
      ? rawStateDir.trim()
      : join(homedir(), ".dsh", "context-monitor-state");

  const createUserMessage =
    typeof merged.createUserMessage === "function"
      ? merged.createUserMessage
      : typeof dshLlm?.createUserMessage === "function"
        ? dshLlm.createUserMessage
        : fallbackCreateUserMessage;

  const lastAssistantStreamChunk =
    typeof merged.lastAssistantStreamChunk === "function"
      ? merged.lastAssistantStreamChunk
      : typeof dshLlm?.lastAssistantStreamChunk === "function"
        ? dshLlm.lastAssistantStreamChunk
        : null;

  const assistantStreamFirstTokenTime =
    typeof merged.assistantStreamFirstTokenTime === "function"
      ? merged.assistantStreamFirstTokenTime
      : typeof dshLlm?.assistantStreamFirstTokenTime === "function"
        ? dshLlm.assistantStreamFirstTokenTime
        : null;

  const now = typeof merged.now === "function" ? merged.now : () => Date.now();
  const warn =
    typeof merged.warn === "function"
      ? merged.warn
      : (msg) => console.warn(msg);

  return {
    warnPct,
    highTokens,
    intraTurnJumpTokens,
    coldIdleMs,
    coldMinTokens,
    slowTtftMs,
    stateDir,
    createUserMessage,
    lastAssistantStreamChunk,
    assistantStreamFirstTokenTime,
    now,
    warn
  };
}

function buildConfigSchema(z) {
  if (!z) return undefined;
  return z.object({
    warnPct: z.number().min(0).max(1).default(DEFAULTS.warnPct)
      .description("上下文水位告警阈值比例（0-1），达到后提醒换窗交接。"),
    highTokens: z.number().step(1).min(0).default(DEFAULTS.highTokens)
      .description("上下文绝对高水位阈值（tokens），达到后提醒换窗交接。"),
    intraTurnJumpTokens: z.number().step(1).min(0).default(DEFAULTS.intraTurnJumpTokens)
      .description("同一轮内 tokens 增量达到该值时再次推送监控提醒。"),
    coldIdleMs: z.number().step(1).min(0).default(DEFAULTS.coldIdleMs)
      .description("新轮次距上次助手回复超过该闲置毫秒数时提示缓存可能转冷。"),
    coldMinTokens: z.number().step(1).min(0).default(DEFAULTS.coldMinTokens)
      .description("触发转冷提醒的最小上下文 tokens 下限。"),
    slowTtftMs: z.number().step(1).min(0).default(DEFAULTS.slowTtftMs)
      .description("首字响应时间（TTFT）超过该毫秒数时标记为偏慢。"),
    stateDir: z.string()
      .description("可选：自定义状态持久化目录（默认 ~/.dsh/context-monitor-state）。")
  });
}

function parseTimestampMs(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function nonNegFinite(value, fallback = 0) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback;
}

function extractStreamUsageFallback(stream) {
  if (!Array.isArray(stream)) return undefined;
  for (let i = stream.length - 1; i >= 0; i--) {
    const chunk = stream[i];
    if (chunk && chunk.type === "usage" && chunk.usage && typeof chunk.usage === "object") {
      return chunk.usage;
    }
    if (chunk && chunk.usage && typeof chunk.usage === "object") {
      return chunk.usage;
    }
  }
  return undefined;
}

function resolveUsage(ev, lastAssistantStreamChunk) {
  const direct = ev?.data?.usage ?? ev?.data?.message?.usage;
  if (direct && typeof direct === "object") return direct;

  const stream = ev?.data?.stream;
  if (!stream) return undefined;

  if (typeof lastAssistantStreamChunk === "function") {
    try {
      const chunk = lastAssistantStreamChunk(stream, "usage");
      if (chunk?.usage && typeof chunk.usage === "object") return chunk.usage;
    } catch {
      return undefined;
    }
    return undefined;
  }

  return extractStreamUsageFallback(stream);
}

function inspectFirstTokenTimeFallback(stream) {
  if (!Array.isArray(stream)) return { hasToken: false, time: undefined };
  for (const chunk of stream) {
    if (!chunk || typeof chunk !== "object") continue;
    if (chunk.type === "reasoning-chunks" || chunk.type === "text-chunks") {
      if (
        Array.isArray(chunk.texts) &&
        chunk.texts.some((t) => typeof t === "string" && t.length > 0)
      ) {
        return { hasToken: true, time: parseTimestampMs(chunk.time0) };
      }
      continue;
    }
    if (chunk.type === "chunk" && chunk.chunk && typeof chunk.chunk === "object") {
      const inner = chunk.chunk;
      const isInnerDelta =
        inner.type === "text-delta" ||
        inner.type === "reasoning-delta" ||
        inner.type === "text" ||
        inner.type === "delta";
      const hasInnerContent =
        (typeof inner.delta === "string" && inner.delta.length > 0) ||
        (typeof inner.text === "string" && inner.text.length > 0);
      if (isInnerDelta && hasInnerContent) {
        return { hasToken: true, time: parseTimestampMs(chunk.time ?? inner.time ?? inner.timestamp) };
      }
      continue;
    }
    const isDeltaChunk =
      chunk.type === "text-delta" ||
      chunk.type === "reasoning-delta" ||
      chunk.type === "text" ||
      chunk.type === "delta";
    const hasContent =
      (typeof chunk.delta === "string" && chunk.delta.length > 0) ||
      (typeof chunk.text === "string" && chunk.text.length > 0);
    if (isDeltaChunk && hasContent) {
      return { hasToken: true, time: parseTimestampMs(chunk.time ?? chunk.timestamp) };
    }
  }
  return { hasToken: false, time: undefined };
}

function resolveFirstTokenTime(ev, matchingAttempts, assistantStreamFirstTokenTime) {
  const primaryStream = ev?.data?.stream;
  const attemptList = Array.isArray(matchingAttempts)
    ? matchingAttempts
    : matchingAttempts
      ? [matchingAttempts]
      : [];

  if (typeof assistantStreamFirstTokenTime === "function") {
    try {
      for (const attempt of attemptList) {
        const attemptStream = attempt?.data?.stream;
        if (attemptStream !== undefined) {
          const t = parseTimestampMs(assistantStreamFirstTokenTime(attemptStream));
          if (t !== undefined) return t;
          if (inspectFirstTokenTimeFallback(attemptStream).hasToken) return undefined;
        }
      }
      if (primaryStream !== undefined) {
        const t = parseTimestampMs(assistantStreamFirstTokenTime(primaryStream));
        if (t !== undefined) return t;
        if (inspectFirstTokenTimeFallback(primaryStream).hasToken) return undefined;
      }
    } catch {
      return undefined;
    }
    return undefined;
  }

  for (const attempt of attemptList) {
    const attemptStream = attempt?.data?.stream;
    if (attemptStream === undefined) continue;
    const inspected = inspectFirstTokenTimeFallback(attemptStream);
    if (inspected.hasToken) {
      return inspected.time;
    }
  }

  if (primaryStream !== undefined) {
    const inspected = inspectFirstTokenTimeFallback(primaryStream);
    if (inspected.hasToken) {
      return inspected.time;
    }
  }

  return undefined;
}

function stepKeyOf(ev) {
  const t = ev?.data?.turn ?? ev?.turn;
  const s = ev?.data?.step ?? ev?.step;
  if (Number.isInteger(t) && Number.isInteger(s)) {
    return `${t}:${s}`;
  }
  return null;
}

/**
 * Collect context telemetry from tokenMeter and session surface events.
 */
export function collectTelemetry(ctx, session, deps = {}) {
  const nowFn = typeof deps.now === "function" ? deps.now : () => Date.now();
  const nowMs = parseTimestampMs(nowFn()) ?? Date.now();

  let pressureTokens;
  let contextWindow;
  try {
    const tokenMeter = getOptionalService(ctx, "tokenMeter");
    const pressure =
      typeof tokenMeter?.contextPressure === "function"
        ? tokenMeter.contextPressure(session)
        : undefined;
    if (typeof pressure?.pressureTokens === "number" && Number.isFinite(pressure.pressureTokens) && pressure.pressureTokens >= 0) {
      pressureTokens = pressure.pressureTokens;
    }
    if (typeof pressure?.contextWindow === "number" && Number.isFinite(pressure.contextWindow) && pressure.contextWindow > 0) {
      contextWindow = pressure.contextWindow;
    }
  } catch {
    pressureTokens = undefined;
    contextWindow = undefined;
  }

  const officialIds = [];
  const officialSet = new Set();
  const spineIds = [];
  const spineSet = new Set();

  const stepStartByKey = new Map();
  let latestStepStartTime;
  const attemptsByKey = new Map();
  const unkeyedAttempts = [];

  let latestAssistantEvent = null;
  let latestAssistantIdx = -1;
  let latestAssistantSeq;
  let latestAssistantTime;
  let latestUsage = null;
  let latestTtftMs = null;

  const nodes = Array.isArray(session?.surface?.nodes) ? session.surface.nodes : [];
  const events = [];

  for (let i = 0; i < nodes.length; i++) {
    const seq = nodes[i];
    let ev;
    try {
      ev = session.eventAt?.(seq);
    } catch {
      ev = undefined;
    }
    events.push(ev);
    if (!ev || typeof ev !== "object") continue;

    if (ev.type === "user/message") {
      const src = ev.data?.source;
      if (src?.kind === OFFICIAL_COMPACT_KIND) {
        const id =
          typeof src.compactionId === "string" && src.compactionId.length > 0
            ? src.compactionId
            : `seq:${seq}`;
        if (!officialSet.has(id)) {
          officialSet.add(id);
          officialIds.push(id);
        }
      } else if (src?.kind === LIVE_COMPACT_KIND) {
        const id =
          typeof src.compactionId === "string" && src.compactionId.length > 0
            ? src.compactionId
            : `seq:${seq}`;
        if (!spineSet.has(id)) {
          spineSet.add(id);
          spineIds.push(id);
        }
      }
      continue;
    }

    if (ev.type === "turn/start") {
      latestStepStartTime = undefined;
      unkeyedAttempts.length = 0;
      continue;
    }

    if (ev.type === "step/start") {
      unkeyedAttempts.length = 0;
      const startTime = parseTimestampMs(ev.time ?? ev.data?.time ?? ev.timestamp);
      const key = stepKeyOf(ev);
      if (key !== null) {
        latestStepStartTime = undefined;
        if (startTime !== undefined) {
          stepStartByKey.set(key, startTime);
        }
      } else {
        latestStepStartTime = startTime;
      }
      continue;
    }

    if (ev.type === "assistant/attempt") {
      const key = stepKeyOf(ev);
      if (key !== null) {
        let list = attemptsByKey.get(key);
        if (!list) {
          list = [];
          attemptsByKey.set(key, list);
        }
        list.push(ev);
      } else {
        unkeyedAttempts.push(ev);
      }
      continue;
    }

    if (ev.type === "assistant/message") {
      latestAssistantEvent = ev;
      latestAssistantIdx = i;
      latestAssistantSeq = seq;
      latestAssistantTime = parseTimestampMs(ev.time ?? ev.data?.time ?? ev.timestamp);

      const usage = resolveUsage(ev, deps.lastAssistantStreamChunk);
      if (usage) {
        latestUsage = usage;
      }

      const key = stepKeyOf(ev);
      const stepStartTime = key !== null ? stepStartByKey.get(key) : latestStepStartTime;
      const matchingAttempts = key !== null ? (attemptsByKey.get(key) ?? []) : unkeyedAttempts;
      if (stepStartTime !== undefined) {
        const firstTokenTime = resolveFirstTokenTime(
          ev,
          matchingAttempts,
          deps.assistantStreamFirstTokenTime
        );
        if (firstTokenTime !== undefined) {
          latestTtftMs = Math.max(0, firstTokenTime - stepStartTime);
        } else {
          latestTtftMs = null;
        }
      } else {
        latestTtftMs = null;
      }
      if (key === null) {
        latestStepStartTime = undefined;
        unkeyedAttempts.length = 0;
      }
    }
  }

  // Fallback for real DSH sessions where step/start & assistant/attempt lack surfaceOp
  // and therefore live in session.eventAt(seq) rather than session.surface.nodes.
  if (
    latestAssistantEvent !== null &&
    latestTtftMs === null &&
    typeof session?.eventAt === "function"
  ) {
    const assistantSeq = Number.isInteger(latestAssistantEvent.seq)
      ? latestAssistantEvent.seq
      : latestAssistantSeq;
    if (Number.isInteger(assistantSeq) && assistantSeq > 0) {
      const targetKey = stepKeyOf(latestAssistantEvent);
      let matchedStepStartTime;
      const matchedAttempts = [];
      for (let s = assistantSeq - 1; s >= 0; s--) {
        let ev;
        try {
          ev = session.eventAt(s);
        } catch {
          ev = undefined;
        }
        if (!ev || typeof ev !== "object") continue;

        if (ev.type === "assistant/attempt") {
          if (targetKey === null || stepKeyOf(ev) === targetKey) {
            matchedAttempts.unshift(ev);
          }
          continue;
        }

        if (ev.type === "step/start") {
          if (targetKey === null || stepKeyOf(ev) === targetKey) {
            matchedStepStartTime = parseTimestampMs(ev.time ?? ev.data?.time ?? ev.timestamp);
          }
          break;
        }

        if (ev.type === "turn/start" || ev.type === "assistant/message") {
          break;
        }
      }

      if (matchedStepStartTime !== undefined) {
        const firstTokenTime = resolveFirstTokenTime(
          latestAssistantEvent,
          matchedAttempts,
          deps.assistantStreamFirstTokenTime
        );
        if (firstTokenTime !== undefined) {
          latestTtftMs = Math.max(0, firstTokenTime - matchedStepStartTime);
        }
      }
    }
  }

  let contextTokens = 0;
  let cacheHitRate = null;
  if (latestUsage) {
    const inputTokens = nonNegFinite(latestUsage.inputTokens);
    const cacheReadTokens = nonNegFinite(latestUsage.cacheReadTokens);
    const cacheWriteTokens = nonNegFinite(latestUsage.cacheWriteTokens);
    contextTokens = inputTokens + cacheReadTokens + cacheWriteTokens;
    cacheHitRate = contextTokens > 0 ? cacheReadTokens / contextTokens : null;
  }

  let hasHumanAfterLastAssistant = false;
  if (latestAssistantIdx >= 0) {
    for (let i = latestAssistantIdx + 1; i < events.length; i++) {
      if (isGenuineHumanMessage(events[i])) {
        hasHumanAfterLastAssistant = true;
        break;
      }
    }
  }

  let idleMs = null;
  if (hasHumanAfterLastAssistant && latestAssistantTime !== undefined) {
    const diff = nowMs - latestAssistantTime;
    if (Number.isFinite(diff) && diff >= 0) {
      idleMs = diff;
    }
  }

  return {
    nowMs,
    pressureTokens,
    contextWindow,
    contextTokens,
    hasUsage: latestUsage !== null,
    hasAssistantReply: latestAssistantEvent !== null,
    cacheHitRate,
    ttftMs: latestTtftMs,
    lastAssistantTime: latestAssistantTime ?? null,
    hasHumanAfterLastAssistant,
    idleMs,
    officialIds,
    spineIds
  };
}

function createEmptyState() {
  return {
    seenOfficialIds: [],
    seenSpineIds: [],
    lastNotifiedTurn: -1,
    lastNotifiedTokens: 0
  };
}

function normalizeState(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  return {
    seenOfficialIds: Array.isArray(raw.seenOfficialIds)
      ? raw.seenOfficialIds.filter((x) => typeof x === "string")
      : [],
    seenSpineIds: Array.isArray(raw.seenSpineIds)
      ? raw.seenSpineIds.filter((x) => typeof x === "string")
      : [],
    lastNotifiedTurn: Number.isInteger(raw.lastNotifiedTurn) ? raw.lastNotifiedTurn : -1,
    lastNotifiedTokens:
      typeof raw.lastNotifiedTokens === "number" && Number.isFinite(raw.lastNotifiedTokens)
        ? raw.lastNotifiedTokens
        : 0
  };
}

function formatCount(n) {
  return Math.round(n).toLocaleString("en-US");
}

function formatDuration(ms) {
  const totalSec = Math.round(ms / 1000);
  if (totalSec < 60) return `${totalSec} 秒`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return secs > 0 ? `${mins} 分 ${secs} 秒` : `${mins} 分钟`;
}

/**
 * Format concise Chinese context monitor notice text and summary.
 */
export function formatMonitorNotice({
  telemetry,
  officialCount,
  spineCount,
  newOfficial,
  isNewTurn,
  cfg
}) {
  const displayTokens = telemetry.pressureTokens ?? telemetry.contextTokens ?? 0;
  const pct =
    telemetry.contextWindow && telemetry.contextWindow > 0
      ? displayTokens / telemetry.contextWindow
      : null;

  const waterPart =
    pct !== null
      ? `水位：已用 ${formatCount(displayTokens)} / 上限 ${formatCount(telemetry.contextWindow)} (${Math.round(pct * 100)}%)`
      : `水位：已用 ${formatCount(displayTokens)} tokens`;

  const isColdCache =
    isNewTurn &&
    telemetry.hasHumanAfterLastAssistant &&
    telemetry.idleMs !== null &&
    telemetry.idleMs >= cfg.coldIdleMs &&
    telemetry.contextTokens >= cfg.coldMinTokens;

  let cachePart =
    telemetry.cacheHitRate !== null
      ? `缓存命中 ${Math.round(telemetry.cacheHitRate * 100)}%`
      : "缓存命中 暂无";
  if (isColdCache) {
    cachePart += `（⚠️ 距上次回复已闲置 ${formatDuration(telemetry.idleMs)}，提示缓存可能已转冷）`;
  }

  const parts = [waterPart, cachePart];

  if (telemetry.ttftMs !== null) {
    let ttftPart = `首字响应 ${(telemetry.ttftMs / 1000).toFixed(1)}s`;
    if (telemetry.ttftMs >= cfg.slowTtftMs) {
      ttftPart += "（偏慢）";
    }
    parts.push(ttftPart);
  }

  parts.push(`双轨压缩：官方大压缩 ${officialCount} 次 / 边做边压轻切 ${spineCount} 次`);

  const shouldRecommendHandoff =
    (pct !== null && pct >= cfg.warnPct) ||
    displayTokens >= cfg.highTokens ||
    officialCount >= 1;

  if (shouldRecommendHandoff) {
    if (newOfficial) {
      parts.push(
        `建议：当前已触发第 ${officialCount} 次官方大压缩，早期细节已被摘要，请在回复结尾提醒用户适时总结交接并开启新对话。`
      );
    } else if (officialCount >= 1) {
      parts.push(
        `建议：当前累计已发生 ${officialCount} 次官方大压缩，信息损失风险升高，请在回复结尾提醒用户尽快总结交接并开启新对话。`
      );
    } else {
      parts.push("建议：当前上下文水位偏高，请在回复结尾提醒用户适时总结交接并开启新对话。");
    }
  }

  const summaryWater = pct !== null ? `${Math.round(pct * 100)}%` : `${formatCount(displayTokens)}t`;
  const summary = `水位 ${summaryWater} · 官方压缩 ${officialCount} 次 · 轻切 ${spineCount} 次${
    shouldRecommendHandoff ? " · 建议换窗" : ""
  }`;

  return {
    summary,
    text: `[上下文监控] ${parts.join("｜")}`,
    shouldRecommendHandoff,
    isColdCache
  };
}

export const name = "context-monitor";
export const inject = [];
export const Config = Schema ? buildConfigSchema(Schema) : undefined;

/**
 * Create a standalone/testable context-monitor controller.
 */
export function createContextMonitor(opts = {}) {
  const baseOpts = resolveOptions(opts);
  const memoryFallbackStates = new Map();

  function loadSessionState(sessionId, cfg) {
    const file = join(cfg.stateDir, `${safeSessionFileKey(sessionId)}.json`);
    const res = readJsonSafe(file, createEmptyState());
    if (!res.ok) {
      cfg.warn(
        `[context-monitor] 状态文件读取失败或损坏 (${file}: ${res.code ?? "ERROR"})，已降级为内存状态且不覆盖原文件。`
      );
      let mem = memoryFallbackStates.get(sessionId);
      if (!mem) {
        mem = createEmptyState();
        memoryFallbackStates.set(sessionId, mem);
      }
      return { file, state: mem, canPersist: false };
    }

    if (!res.existed) {
      const mem = memoryFallbackStates.get(sessionId);
      return { file, state: mem ?? createEmptyState(), canPersist: true };
    }

    const normalized = normalizeState(res.data);
    if (!normalized) {
      cfg.warn(
        `[context-monitor] 状态文件结构非法 (${file})，已降级为内存状态且不覆盖原文件。`
      );
      let mem = memoryFallbackStates.get(sessionId);
      if (!mem) {
        mem = createEmptyState();
        memoryFallbackStates.set(sessionId, mem);
      }
      return { file, state: mem, canPersist: false };
    }

    return { file, state: normalized, canPersist: true };
  }

  function saveSessionState(file, sessionId, nextState, canPersist, cfg) {
    memoryFallbackStates.set(sessionId, nextState);
    if (!canPersist) return;
    try {
      writeJsonAtomic(file, nextState);
    } catch (err) {
      cfg.warn(
        `[context-monitor] 状态文件原子写入失败 (${file}: ${err?.message ?? String(err)})。`
      );
    }
  }

  function applyToContext(ctx, runtimeConfig = {}) {
    const cfg = resolveOptions({ ...opts, ...runtimeConfig });

    return ctx.on(
      "agent/pre-step",
      async ({ agent, messages, signal, step, turn }, next) => {
        const decision = await next();
        if (!decision || decision.kind === "reject" || signal?.aborted) {
          return decision;
        }

        const origMsgLen = Array.isArray(messages) ? messages.length : 0;
        const decMessages = decision.messages;
        if (
          !Array.isArray(decMessages) ||
          (decMessages.length === 0 && (step === 1 || origMsgLen > 0))
        ) {
          return decision;
        }

        const session = agent?.session;
        const sessionId = session?.id;
        if (!session || !sessionId) return decision;

        if (isSubagentSession(ctx, session, agent)) {
          return decision;
        }

        const telemetry = collectTelemetry(ctx, session, {
          now: cfg.now,
          lastAssistantStreamChunk: cfg.lastAssistantStreamChunk,
          assistantStreamFirstTokenTime: cfg.assistantStreamFirstTokenTime
        });

        // First-turn zero-overhead path: no telemetry & no checkpoints at all.
        if (
          telemetry.pressureTokens === undefined &&
          telemetry.contextTokens === 0 &&
          telemetry.officialIds.length === 0 &&
          telemetry.spineIds.length === 0
        ) {
          return decision;
        }

        // First turn before any assistant reply / usage / compaction stays silent.
        if (
          !telemetry.hasAssistantReply &&
          !telemetry.hasUsage &&
          telemetry.officialIds.length === 0 &&
          telemetry.spineIds.length === 0
        ) {
          return decision;
        }

        const { file, state, canPersist } = loadSessionState(sessionId, cfg);

        const seenOfficial = new Set(state.seenOfficialIds);
        let newOfficial = false;
        for (const id of telemetry.officialIds) {
          if (!seenOfficial.has(id)) {
            seenOfficial.add(id);
            newOfficial = true;
          }
        }

        const seenSpine = new Set(state.seenSpineIds);
        for (const id of telemetry.spineIds) {
          if (!seenSpine.has(id)) {
            seenSpine.add(id);
          }
        }

        const turnNum = Number.isInteger(turn) ? turn : -1;
        const isNewTurn = turnNum !== state.lastNotifiedTurn;
        const currentTokens = telemetry.pressureTokens ?? telemetry.contextTokens;
        const prevTokens = Number.isFinite(state.lastNotifiedTokens) ? state.lastNotifiedTokens : 0;
        const intraTurnJump =
          typeof currentTokens === "number" &&
          Number.isFinite(currentTokens) &&
          currentTokens - prevTokens >= cfg.intraTurnJumpTokens;

        if (!isNewTurn && !newOfficial && !intraTurnJump) {
          return decision;
        }

        const nextState = {
          seenOfficialIds: [...seenOfficial],
          seenSpineIds: [...seenSpine],
          lastNotifiedTurn: turnNum,
          lastNotifiedTokens: typeof currentTokens === "number" ? currentTokens : prevTokens
        };
        saveSessionState(file, sessionId, nextState, canPersist, cfg);

        const { summary, text } = formatMonitorNotice({
          telemetry,
          officialCount: seenOfficial.size,
          spineCount: seenSpine.size,
          newOfficial,
          isNewTurn,
          cfg
        });

        const noticeMsg = cfg.createUserMessage({
          content: [{ type: "text", text }],
          source: {
            kind: SOURCE_KIND,
            form: "notice",
            summary
          }
        });

        return {
          ...decision,
          messages: [...decMessages, noticeMsg]
        };
      },
      { prepend: true }
    );
  }

  return {
    name,
    inject,
    Config,
    defaults: baseOpts,
    apply: applyToContext,
    collectTelemetry: (ctx, session) =>
      collectTelemetry(ctx, session, {
        now: baseOpts.now,
        lastAssistantStreamChunk: baseOpts.lastAssistantStreamChunk,
        assistantStreamFirstTokenTime: baseOpts.assistantStreamFirstTokenTime
      }),
    formatMonitorNotice
  };
}

export function apply(ctx, config = {}) {
  return createContextMonitor(config).apply(ctx, config);
}
