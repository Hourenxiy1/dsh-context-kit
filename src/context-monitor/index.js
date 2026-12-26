import { homedir } from "node:os";
import { join } from "node:path";
import { readJsonSafe, withFileLock, writeJsonAtomic } from "../shared/atomic-fs.js";
import {
  GO_GUARD_STATES,
  classifyHumanIntent,
  isContinueExecutionIntent,
  isHandoffAutoExecuteRequest,
  isStandaloneExecutionConfirm,
  isTrustedHandoffAutoExecuteEvent,
  readSessionEvents
} from "../shared/go-intent.js";
import { isWithinSafeDir } from "../shared/path-safety.js";
import {
  extractMessageText,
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
const DEFAULT_SAFE_DIRS = ["_交接", ".scratch", "_backups"];
const WRITE_TOOLS = new Set(["write", "edit", "apply_patch", "str_replace_editor"]);
const SHELL_TOOLS = new Set(["bash", "pwsh", "bash_persistent", "pwsh_persistent"]);
const TERMINAL_WRITE_TOOLS = new Set(["terminal_open", "terminal_send"]);

const READONLY_SHELL_HEADS = new Set([
  "ls",
  "dir",
  "pwd",
  "echo",
  "cat",
  "head",
  "tail",
  "wc",
  "uniq",
  "grep",
  "rg",
  "findstr",
  "where",
  "where.exe",
  "which",
  "type",
  "stat",
  "file",
  "get-childitem",
  "get-content",
  "get-location",
  "select-string",
  "test-path",
  "resolve-path",
  "measure-object",
  "select-object",
  "format-table",
  "out-string",
  "write-output",
  "write-host"
]);

const GIT_READONLY_SUBS = new Set([
  "status",
  "log",
  "diff",
  "show",
  "branch",
  "rev-parse",
  "ls-files",
  "remote"
]);

const SHELL_MUTATION_HINT_RE =
  /(?:[<>]|>>|\$\(|`)/;
const OBSERVED_WRITE_TTL_MS = 30 * 60 * 1000;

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
  warnPct: 0.60,
  highTokens: 150000,
  planWarnPct: 0.50,
  planWarnTokens: 150000,
  execYellowPct: 0.60,
  execYellowTokens: 250000,
  execRedPct: 0.75,
  execRedTokens: 350000,
  execPhysicalPct: 0.75,
  execResetPct: 0.50,
  execResetTokens: 200000,
  subagentWarnPct: 0.60,
  subagentWarnTokens: 180000,
  overrideBufferRatio: 0.08,
  overrideBufferMinTokens: 10000,
  overrideBufferMaxTokens: 25000,
  overrideBufferFallbackTokens: 12000,
  intraTurnJumpTokens: 15000,
  coldIdleMs: 300000,
  coldMinTokens: 50000,
  slowTtftMs: 8000,
  lockTimeoutMs: 1500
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

function isPositiveFinite(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

/**
 * Compute dual-cap threshold: min(round(contextWindow * ratio), capTokens).
 * Falls back to capTokens when contextWindow is unknown/invalid.
 * @param {number | undefined | null} contextWindow
 * @param {number} ratio
 * @param {number} capTokens
 * @returns {number}
 */
export function resolveDualCapThreshold(contextWindow, ratio, capTokens) {
  if (isPositiveFinite(contextWindow)) {
    return Math.min(Math.round(contextWindow * ratio), capTokens);
  }
  return capTokens;
}

/**
 * Evaluate main-session execution braking tier under dual-cap thresholds.
 * Tier 0: safe, Tier 1: yellow warning, Tier 2: red stop-line, Tier 3: physical last-chance stop (when physicalAt > redAt).
 * @param {number | undefined | null} tokens
 * @param {number | undefined | null} contextWindow
 * @param {Partial<typeof DEFAULTS>} [cfg]
 */
export function evalMainExecTier(tokens, contextWindow, cfg = DEFAULTS) {
  const yellowPct = cfg?.execYellowPct ?? DEFAULTS.execYellowPct;
  const yellowTokens = cfg?.execYellowTokens ?? DEFAULTS.execYellowTokens;
  const redPct = cfg?.execRedPct ?? DEFAULTS.execRedPct;
  const redTokens = cfg?.execRedTokens ?? DEFAULTS.execRedTokens;
  const physicalPct = cfg?.execPhysicalPct ?? DEFAULTS.execPhysicalPct;
  const resetPct = cfg?.execResetPct ?? DEFAULTS.execResetPct;
  const resetTokens = cfg?.execResetTokens ?? DEFAULTS.execResetTokens;
  const bufRatio = cfg?.overrideBufferRatio ?? DEFAULTS.overrideBufferRatio;
  const bufMin = cfg?.overrideBufferMinTokens ?? DEFAULTS.overrideBufferMinTokens;
  const bufMax = cfg?.overrideBufferMaxTokens ?? DEFAULTS.overrideBufferMaxTokens;
  const bufFallback = cfg?.overrideBufferFallbackTokens ?? DEFAULTS.overrideBufferFallbackTokens;

  const hasWindow = isPositiveFinite(contextWindow);
  const yellowAt = resolveDualCapThreshold(contextWindow, yellowPct, yellowTokens);
  const redAt = resolveDualCapThreshold(contextWindow, redPct, redTokens);
  const resetAt = resolveDualCapThreshold(contextWindow, resetPct, resetTokens);
  const physicalAt = hasWindow ? Math.round(contextWindow * physicalPct) : null;
  const overrideBuffer = hasWindow
    ? Math.min(bufMax, Math.max(bufMin, Math.round(contextWindow * bufRatio)))
    : bufFallback;

  if (!isPositiveFinite(tokens)) {
    return {
      tier: 0,
      belowReset: true,
      ratio: null,
      yellowAt,
      redAt,
      resetAt,
      physicalAt,
      overrideBuffer
    };
  }

  let tier = 0;
  if (physicalAt !== null && physicalAt > redAt && tokens >= physicalAt) {
    tier = 3;
  } else if (tokens >= redAt) {
    tier = 2;
  } else if (tokens >= yellowAt) {
    tier = 1;
  }

  return {
    tier,
    belowReset: tier === 0 && tokens < resetAt,
    ratio: hasWindow ? tokens / contextWindow : null,
    yellowAt,
    redAt,
    resetAt,
    physicalAt,
    overrideBuffer
  };
}

/**
 * Evaluate whether a subagent session has reached its dual-cap warning line.
 * @param {number | undefined | null} tokens
 * @param {number | undefined | null} contextWindow
 * @param {Partial<typeof DEFAULTS>} [cfg]
 * @returns {boolean}
 */
export function evalSubagentWarn(tokens, contextWindow, cfg = DEFAULTS) {
  if (!isPositiveFinite(tokens)) return false;
  const pct = cfg?.subagentWarnPct ?? DEFAULTS.subagentWarnPct;
  const cap = cfg?.subagentWarnTokens ?? DEFAULTS.subagentWarnTokens;
  return tokens >= resolveDualCapThreshold(contextWindow, pct, cap);
}

function resolveOptions(opts = {}) {
  const rawConfig = opts?.config && typeof opts.config === "object" ? opts.config : {};
  const merged = { ...rawConfig, ...opts };

  const rawWarnPct = unwrapReactive(merged.warnPct);
  const hasExplicitWarnPct =
    typeof rawWarnPct === "number" && Number.isFinite(rawWarnPct) && rawWarnPct >= 0 && rawWarnPct <= 1;
  const warnPct = hasExplicitWarnPct ? rawWarnPct : DEFAULTS.warnPct;

  const rawHighTokens = unwrapReactive(merged.highTokens);
  const hasExplicitHighTokens =
    typeof rawHighTokens === "number" && Number.isFinite(rawHighTokens) && rawHighTokens >= 0;
  const highTokens = hasExplicitHighTokens ? rawHighTokens : DEFAULTS.highTokens;

  const rawPlanWarnTokens = unwrapReactive(merged.planWarnTokens);
  const hasExplicitPlanWarnTokens = rawPlanWarnTokens !== undefined && rawPlanWarnTokens !== null;
  const planWarnTokens = hasExplicitPlanWarnTokens
    ? finiteNumber(rawPlanWarnTokens, DEFAULTS.planWarnTokens, { min: 0 })
    : hasExplicitHighTokens
      ? rawHighTokens
      : DEFAULTS.planWarnTokens;

  const planWarnPct = finiteNumber(merged.planWarnPct, DEFAULTS.planWarnPct, { min: 0, max: 1 });

  const rawExecYellowPct = unwrapReactive(merged.execYellowPct);
  const hasExplicitExecYellowPct = rawExecYellowPct !== undefined && rawExecYellowPct !== null;
  const execYellowPct = hasExplicitExecYellowPct
    ? finiteNumber(rawExecYellowPct, DEFAULTS.execYellowPct, { min: 0, max: 1 })
    : hasExplicitWarnPct
      ? rawWarnPct
      : DEFAULTS.execYellowPct;

  const execYellowTokens = finiteNumber(merged.execYellowTokens, DEFAULTS.execYellowTokens, { min: 0 });
  const execRedPct = finiteNumber(merged.execRedPct, DEFAULTS.execRedPct, { min: 0, max: 1 });
  const execRedTokens = finiteNumber(merged.execRedTokens, DEFAULTS.execRedTokens, { min: 0 });
  const execPhysicalPct = finiteNumber(merged.execPhysicalPct, DEFAULTS.execPhysicalPct, { min: 0, max: 1 });
  const execResetPct = finiteNumber(merged.execResetPct, DEFAULTS.execResetPct, { min: 0, max: 1 });
  const execResetTokens = finiteNumber(merged.execResetTokens, DEFAULTS.execResetTokens, { min: 0 });
  const subagentWarnPct = finiteNumber(merged.subagentWarnPct, DEFAULTS.subagentWarnPct, { min: 0, max: 1 });
  const subagentWarnTokens = finiteNumber(merged.subagentWarnTokens, DEFAULTS.subagentWarnTokens, { min: 0 });
  const overrideBufferRatio = finiteNumber(merged.overrideBufferRatio, DEFAULTS.overrideBufferRatio, { min: 0, max: 1 });
  const overrideBufferMinTokens = finiteNumber(merged.overrideBufferMinTokens, DEFAULTS.overrideBufferMinTokens, { min: 0 });
  const overrideBufferMaxTokens = finiteNumber(merged.overrideBufferMaxTokens, DEFAULTS.overrideBufferMaxTokens, { min: 0 });
  const overrideBufferFallbackTokens = finiteNumber(merged.overrideBufferFallbackTokens, DEFAULTS.overrideBufferFallbackTokens, { min: 0 });
  const intraTurnJumpTokens = finiteNumber(merged.intraTurnJumpTokens, DEFAULTS.intraTurnJumpTokens, { min: 0 });
  const coldIdleMs = finiteNumber(merged.coldIdleMs, DEFAULTS.coldIdleMs, { min: 0 });
  const coldMinTokens = finiteNumber(merged.coldMinTokens, DEFAULTS.coldMinTokens, { min: 0 });
  const slowTtftMs = finiteNumber(merged.slowTtftMs, DEFAULTS.slowTtftMs, { min: 0 });
  const lockTimeoutMs = finiteNumber(merged.lockTimeoutMs, DEFAULTS.lockTimeoutMs, { min: 50 });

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
    planWarnPct,
    planWarnTokens,
    execYellowPct,
    execYellowTokens,
    execRedPct,
    execRedTokens,
    execPhysicalPct,
    execResetPct,
    execResetTokens,
    subagentWarnPct,
    subagentWarnTokens,
    overrideBufferRatio,
    overrideBufferMinTokens,
    overrideBufferMaxTokens,
    overrideBufferFallbackTokens,
    intraTurnJumpTokens,
    coldIdleMs,
    coldMinTokens,
    slowTtftMs,
    lockTimeoutMs,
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
    warnPct: z.number().min(0).max(1)
      .description("兼容旧版：告警比例阈值（0-1），未显式配置 execYellowPct 时作为黄灯比例回退（默认 0.60）。"),
    highTokens: z.number().step(1).min(0)
      .description("兼容旧版：高水位绝对值（tokens），未显式配置 planWarnTokens 时作为规划软提醒上限回退（默认 150000）。"),
    planWarnPct: z.number().min(0).max(1).default(DEFAULTS.planWarnPct)
      .description("事前规划软提醒比例（与 planWarnTokens 取最小值双封顶）。"),
    planWarnTokens: z.number().step(1).min(0)
      .description("事前规划软提醒绝对上限（tokens）；未显式配置时优先回退 highTokens，否则默认 150000。"),
    execYellowPct: z.number().min(0).max(1)
      .description("执行期黄灯预警比例；未显式配置时优先回退 warnPct，否则默认 0.60。"),
    execYellowTokens: z.number().step(1).min(0).default(DEFAULTS.execYellowTokens)
      .description("执行期黄灯预警绝对上限（tokens）。"),
    execRedPct: z.number().min(0).max(1).default(DEFAULTS.execRedPct)
      .description("执行期红灯强刹比例（与 execRedTokens 取最小值双封顶）。"),
    execRedTokens: z.number().step(1).min(0).default(DEFAULTS.execRedTokens)
      .description("执行期红灯强刹绝对上限（tokens）。"),
    execPhysicalPct: z.number().min(0).max(1).default(DEFAULTS.execPhysicalPct)
      .description("超大窗口物理极限兜底比例（仅当 窗口*该比例 高于红灯上限时启用 Tier 3）。"),
    execResetPct: z.number().min(0).max(1).default(DEFAULTS.execResetPct)
      .description("压缩瘦身后自动复位比例（与 execResetTokens 取最小值双封顶）。"),
    execResetTokens: z.number().step(1).min(0).default(DEFAULTS.execResetTokens)
      .description("压缩瘦身后自动复位绝对上限（tokens）。"),
    subagentWarnPct: z.number().min(0).max(1).default(DEFAULTS.subagentWarnPct)
      .description("子代理黄灯预警比例（与 subagentWarnTokens 取最小值双封顶）。"),
    subagentWarnTokens: z.number().step(1).min(0).default(DEFAULTS.subagentWarnTokens)
      .description("子代理黄灯预警绝对上限（tokens）。"),
    overrideBufferRatio: z.number().min(0).max(1).default(DEFAULTS.overrideBufferRatio)
      .description("规划黄灯后用户回复开工/继续的自适应缓冲比例。"),
    overrideBufferMinTokens: z.number().step(1).min(0).default(DEFAULTS.overrideBufferMinTokens)
      .description("用户覆盖缓冲最小值（tokens）。"),
    overrideBufferMaxTokens: z.number().step(1).min(0).default(DEFAULTS.overrideBufferMaxTokens)
      .description("用户覆盖缓冲最大值（tokens）。"),
    overrideBufferFallbackTokens: z.number().step(1).min(0).default(DEFAULTS.overrideBufferFallbackTokens)
      .description("未知上下文窗口时的用户覆盖缓冲默认值（tokens）。"),
    intraTurnJumpTokens: z.number().step(1).min(0).default(DEFAULTS.intraTurnJumpTokens)
      .description("规划态同一轮内 tokens 增量达到该值时再次推送监控提醒。"),
    coldIdleMs: z.number().step(1).min(0).default(DEFAULTS.coldIdleMs)
      .description("新轮次距上次助手回复超过该闲置毫秒数时提示轮前闲置与缓存重新预热。"),
    coldMinTokens: z.number().step(1).min(0).default(DEFAULTS.coldMinTokens)
      .description("触发轮前闲置提示的最小上下文 tokens 下限。"),
    slowTtftMs: z.number().step(1).min(0).default(DEFAULTS.slowTtftMs)
      .description("首字响应时间（TTFT）超过该毫秒数时标记为偏慢。"),
    lockTimeoutMs: z.number().step(1).min(50).default(DEFAULTS.lockTimeoutMs)
      .description("状态文件跨进程锁等待超时毫秒数。"),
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
 * Collect ordered session events safely (preferring full session event log over surface nodes).
 */
function readOrderedEvents(session) {
  const readRes = readSessionEvents(session);
  if (!readRes.failed && Array.isArray(readRes.events)) {
    return readRes.events;
  }
  const nodes = Array.isArray(session?.surface?.nodes) ? session.surface.nodes : [];
  const out = [];
  for (let i = 0; i < nodes.length; i++) {
    try {
      const ev = session.eventAt?.(nodes[i]);
      if (ev && typeof ev === "object") out.push(ev);
    } catch {
      // Skip unreadable event slot.
    }
  }
  return out;
}

function computeHumanEventKey(ev, idx) {
  if (!ev || typeof ev !== "object") return `none:${idx}`;
  const text = extractMessageText(ev);
  const idPart = ev.id ?? ev.seq ?? ev.data?.id ?? idx;
  const timePart = ev.time ?? ev.timestamp ?? "";
  return `${String(idPart)}:${String(timePart)}:${text.length}`;
}

function extractTurnExecutionContext(session) {
  const events = readOrderedEvents(session);
  let lastTurnStartIdx = -1;
  let turnStartCount = 0;
  let anyHumanMsg = false;
  let hasHandoffAutoExecSignal = false;

  for (let i = 0; i < events.length; i++) {
    const ev = events[i];
    if (!ev || typeof ev !== "object") continue;
    if (ev.type === "turn/start") {
      lastTurnStartIdx = i;
      turnStartCount += 1;
    }
    if (isGenuineHumanMessage(ev)) anyHumanMsg = true;
    else if (isTrustedHandoffAutoExecuteEvent(ev)) hasHandoffAutoExecSignal = true;
  }

  let lastHumanEvent = null;
  let lastHumanIdx = -1;
  const scanStart = lastTurnStartIdx >= 0 ? lastTurnStartIdx + 1 : 0;
  for (let i = events.length - 1; i >= scanStart; i--) {
    const ev = events[i];
    if (isGenuineHumanMessage(ev)) {
      lastHumanEvent = ev;
      lastHumanIdx = i;
      break;
    }
  }

  const lastHumanText = lastHumanEvent ? extractMessageText(lastHumanEvent) : "";
  const humanEventKey = lastHumanEvent ? computeHumanEventKey(lastHumanEvent, lastHumanIdx) : null;
  const isStandaloneGoTurn = lastHumanEvent ? isStandaloneExecutionConfirm(lastHumanText) : false;
  const humanIntent = lastHumanEvent ? classifyHumanIntent(lastHumanText) : null;
  const hasHumanExecSignal = lastHumanEvent
    ? isStandaloneGoTurn ||
      (humanIntent === GO_GUARD_STATES.EXECUTING && !isHandoffAutoExecuteRequest(lastHumanText)) ||
      isContinueExecutionIntent(lastHumanText)
    : false;

  return {
    anyHumanMsg,
    turnStartCount,
    lastHumanEvent,
    lastHumanText,
    humanEventKey,
    humanIntent,
    isStandaloneGoTurn,
    hasHumanExecSignal,
    hasHandoffAutoExecSignal: !anyHumanMsg && hasHandoffAutoExecSignal
  };
}

function stripQuotes(raw) {
  const s = String(raw ?? "").trim();
  if (s.length >= 2 && ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))) {
    return s.slice(1, -1).trim();
  }
  return s;
}

function extractPatchPathsLite(patchText) {
  if (typeof patchText !== "string" || patchText.trim().length === 0) return [];
  const found = [];
  for (const line of patchText.split(/\r?\n/)) {
    const codexMatch = line.match(/^\*\*\*\s+(?:Update File|Add File|Delete File|Move to):\s*(.+)$/);
    if (codexMatch) {
      const p = stripQuotes(codexMatch[1]);
      if (p) found.push(p);
      continue;
    }
    const diffMatch = line.match(/^(?:---|\+\+\+)\s+(?:[ab]\/)?(.+)$/);
    if (diffMatch) {
      const raw = stripQuotes(diffMatch[1].split("\t")[0]);
      if (raw && raw !== "/dev/null") found.push(raw);
    }
  }
  return found;
}

function extractTouchedPathsLite(toolName, rawArgs) {
  let args = rawArgs;
  if (typeof args === "string") {
    try {
      args = JSON.parse(args);
    } catch {
      return toolName === "apply_patch" ? extractPatchPathsLite(rawArgs) : [];
    }
  }
  if (!args || typeof args !== "object") return [];

  const paths = [];
  for (const key of ["path", "filePath", "file_path", "target", "targetPath", "destination"]) {
    if (typeof args[key] === "string" && args[key].trim().length > 0) {
      paths.push(args[key].trim());
    }
  }
  if (Array.isArray(args.files)) {
    for (const item of args.files) {
      if (typeof item === "string" && item.trim().length > 0) paths.push(item.trim());
      else if (item && typeof item.path === "string" && item.path.trim().length > 0) paths.push(item.path.trim());
    }
  }
  const patchText = args.patch ?? args.input ?? args.diff;
  if (typeof patchText === "string" && toolName === "apply_patch") {
    paths.push(...extractPatchPathsLite(patchText));
  }
  return [...new Set(paths)];
}

function isLikelyReadOnlyShellLite(cmd) {
  if (typeof cmd !== "string" || cmd.trim().length === 0) return true;
  const trimmed = cmd.trim();
  if (SHELL_MUTATION_HINT_RE.test(trimmed)) return false;

  // Split by command separators AND single pipe so piped mutators like `| Set-Content` are caught.
  const segments = trimmed.split(/(?:;|&&|\|\||\||[\r\n])+/).map((s) => s.trim()).filter(Boolean);
  if (segments.length === 0) return true;

  for (const seg of segments) {
    const tokens = seg.split(/\s+/).filter(Boolean);
    if (tokens.length === 0) continue;
    // Fail closed on PowerShell dot-sourcing (`. ./script.ps1`) and skip standalone `&` call operators.
    if (tokens[0] === ".") return false;
    let idx = 0;
    while (idx < tokens.length && tokens[idx] === "&") idx += 1;
    if (idx >= tokens.length) return false;

    const head = tokens[idx].replace(/^[&"']+|["']+$/g, "").toLowerCase();
    if (!head) return false;
    if (head === "git") {
      const sub = (tokens[idx + 1] ?? "").toLowerCase();
      if (!GIT_READONLY_SUBS.has(sub)) return false;
      continue;
    }
    if (head === "sed" && tokens.slice(idx + 1).some((t) => /^-[a-z]*i/i.test(t) || t === "--in-place")) {
      return false;
    }
    if (!READONLY_SHELL_HEADS.has(head)) return false;
  }
  return true;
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
  let latestUsageIdx = -1;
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
        latestUsageIdx = i;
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

  let hasFreshUsageAfterHuman = false;
  if (latestUsageIdx >= 0) {
    hasFreshUsageAfterHuman = true;
    for (let i = latestUsageIdx + 1; i < events.length; i++) {
      if (isGenuineHumanMessage(events[i])) {
        hasFreshUsageAfterHuman = false;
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
    hasFreshUsageAfterHuman,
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
    lastNotifiedTokens: 0,
    execWarnTier: 0,
    execOverrideBaseTokens: 0,
    execOverrideBaseWindow: 0,
    lastReportedPreTurnIdle: false,
    subagentWarned: false
  };
}

function normalizeState(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const execWarnTier =
    Number.isInteger(raw.execWarnTier) && raw.execWarnTier >= 0 && raw.execWarnTier <= 3
      ? raw.execWarnTier
      : 0;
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
        : 0,
    execWarnTier,
    execOverrideBaseTokens:
      typeof raw.execOverrideBaseTokens === "number" && Number.isFinite(raw.execOverrideBaseTokens) && raw.execOverrideBaseTokens >= 0
        ? raw.execOverrideBaseTokens
        : 0,
    execOverrideBaseWindow:
      typeof raw.execOverrideBaseWindow === "number" && Number.isFinite(raw.execOverrideBaseWindow) && raw.execOverrideBaseWindow >= 0
        ? raw.execOverrideBaseWindow
        : 0,
    lastReportedPreTurnIdle: raw.lastReportedPreTurnIdle === true,
    subagentWarned: raw.subagentWarned === true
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

function formatWaterPart(displayTokens, contextWindow) {
  if (isPositiveFinite(contextWindow)) {
    const pct = Math.round((displayTokens / contextWindow) * 100);
    return {
      text: `水位：已用 ${formatCount(displayTokens)} / 上限 ${formatCount(contextWindow)} (${pct}%)`,
      short: `${pct}%`
    };
  }
  return {
    text: `水位：已用 ${formatCount(displayTokens)} tokens`,
    short: `${formatCount(displayTokens)}t`
  };
}

/**
 * Format concise Chinese planning/turn-start context monitor notice text and summary.
 */
export function formatMonitorNotice({
  telemetry,
  officialCount,
  spineCount,
  newOfficial,
  isNewTurn,
  staleUsage = false,
  cfg
}) {
  const effectiveCfg = { ...DEFAULTS, ...(cfg ?? {}) };
  const displayTokens = telemetry.pressureTokens ?? telemetry.contextTokens ?? 0;
  const water = formatWaterPart(displayTokens, telemetry.contextWindow);
  const tierInfo = evalMainExecTier(displayTokens, telemetry.contextWindow, effectiveCfg);
  const planWarnAt = resolveDualCapThreshold(
    telemetry.contextWindow,
    effectiveCfg.planWarnPct,
    effectiveCfg.planWarnTokens
  );

  const isPreTurnIdle =
    isNewTurn &&
    telemetry.hasHumanAfterLastAssistant &&
    telemetry.idleMs !== null &&
    telemetry.idleMs >= effectiveCfg.coldIdleMs &&
    telemetry.contextTokens >= effectiveCfg.coldMinTokens;

  let cachePart;
  if (isPreTurnIdle) {
    const prevHitNote =
      telemetry.cacheHitRate !== null
        ? `上轮命中 ${Math.round(telemetry.cacheHitRate * 100)}%；`
        : "";
    cachePart = `轮前已闲置 ${formatDuration(telemetry.idleMs)}（${prevHitNote}本轮生成后缓存将重新预热，是否变冷取决于后续等待时长）`;
  } else if (staleUsage && telemetry.cacheHitRate !== null) {
    cachePart = `上轮命中 ${Math.round(telemetry.cacheHitRate * 100)}%（待本轮实测更新）`;
  } else {
    cachePart =
      telemetry.cacheHitRate !== null
        ? `缓存命中 ${Math.round(telemetry.cacheHitRate * 100)}%`
        : "缓存命中 暂无";
  }

  const parts = [water.text, cachePart];

  if (telemetry.ttftMs !== null) {
    let ttftPart = `首字响应 ${(telemetry.ttftMs / 1000).toFixed(1)}s`;
    if (telemetry.ttftMs >= effectiveCfg.slowTtftMs) {
      ttftPart += "（偏慢）";
    }
    parts.push(ttftPart);
  }

  parts.push(`双轨压缩：官方大压缩 ${officialCount} 次 / 边做边压轻切 ${spineCount} 次`);

  const shouldRecommendHandoff =
    displayTokens >= planWarnAt ||
    tierInfo.tier >= 1 ||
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
    } else if (tierInfo.tier >= 2) {
      parts.push(
        "建议：当前上下文已达红灯高位，请勿在本窗继续铺开重活，建议在回复结尾提醒用户热切到新窗口后再开工。"
      );
    } else {
      parts.push("建议：当前上下文水位偏高，请在回复结尾提醒用户适时总结交接并开启新对话。");
    }
  }

  const summary = `水位 ${water.short} · 官方压缩 ${officialCount} 次 · 轻切 ${spineCount} 次${
    shouldRecommendHandoff ? " · 建议换窗" : ""
  }`;

  return {
    summary,
    text: `[上下文监控] ${parts.join("｜")}`,
    shouldRecommendHandoff,
    isColdCache: isPreTurnIdle,
    isPreTurnIdle
  };
}

function formatExecNotice({ kind, telemetry, tierInfo, officialCount, spineCount }) {
  const displayTokens = telemetry.pressureTokens ?? telemetry.contextTokens ?? 0;
  const water = formatWaterPart(displayTokens, telemetry.contextWindow);

  if (kind === "official-compact") {
    return {
      summary: `执行期官方大压缩 ${officialCount} 次 · 止损提醒`,
      text:
        `[上下文监控｜🔴 官方大压缩止损] ${water.text}｜双轨压缩：官方大压缩 ${officialCount} 次 / 边做边压轻切 ${spineCount} 次。` +
        `本轮已触发官方大压缩，早期细节可能已丢失。请立即收束到最小安全检查点并停手，禁止继续启动新波次或大段读盘；` +
        `严禁未经口令自动建新窗。请在回复末尾原样输出以下 3 行提示等待用户选择：\n` +
        `> 🛑 **执行期防爆刹车｜已安全停在阶段检查点**\n` +
        `> - **下一步**：回复 **「热切开工」**（换干净新窗继续执行）、**「先热切」**（换新窗先只读待命），或 **「继续」**（在本窗硬跑剩余步骤）。\n` +
        `> - **依据**：当前${water.text}，已触发第 ${officialCount} 次官方大压缩；已完成当前安全检查点，请确认后续节奏。`
    };
  }

  if (kind === "yellow") {
    return {
      summary: `执行期黄灯 ${water.short} · 注意收口`,
      text:
        `[上下文监控｜🟡 执行期黄灯预警] ${water.text}（已达执行黄灯线 ${formatCount(tierInfo.yellowAt)}）｜` +
        `双轨压缩：官方大压缩 ${officialCount} 次 / 边做边压轻切 ${spineCount} 次。` +
        `请暂停在主窗新增大段读盘或新开重波次，尽快完成当前手头子步并评估是否需要阶段收口；若仍需少量收尾可直接完成，接近红灯线（${formatCount(tierInfo.redAt)}）时将要求原地停手。`
    };
  }

  const label = kind === "physical" ? "🔴 大窗极限物理刹车" : "🔴 执行期红灯强刹";
  const lineText =
    kind === "physical"
      ? `已达大窗物理兜底线 ${formatCount(tierInfo.physicalAt)}`
      : `已达执行红灯线 ${formatCount(tierInfo.redAt)}`;

  return {
    summary: `执行期${kind === "physical" ? "物理" : "红灯"}刹车 ${water.short}`,
    text:
      `[上下文监控｜${label}] ${water.text}（${lineText}）｜` +
      `双轨压缩：官方大压缩 ${officialCount} 次 / 边做边压轻切 ${spineCount} 次。` +
      `请立即在最小安全检查点原地停手，禁止继续发起新波次、批量写入或大段读盘；严禁未经口令自动建新窗。` +
      `请在回复末尾原样输出以下 3 行提示等待用户拍板：\n` +
      `> 🛑 **执行期防爆刹车｜已安全停在阶段检查点**\n` +
      `> - **下一步**：回复 **「热切开工」**（换干净新窗继续执行）、**「先热切」**（换新窗先只读待命），或 **「继续」**（在本窗硬跑剩余步骤）。\n` +
      `> - **依据**：当前${water.text}（${lineText}），官方大压缩 ${officialCount} 次；已停在安全检查点等待决定。`
  };
}

function formatSubagentNotice({ kind, telemetry, officialCount, spineCount }) {
  const displayTokens = telemetry.pressureTokens ?? telemetry.contextTokens ?? 0;
  const water = formatWaterPart(displayTokens, telemetry.contextWindow);

  if (kind === "official-compact") {
    return {
      summary: `子代理压缩 ${officialCount} 次 · 交棒提醒`,
      text:
        `[已触发压缩 ${officialCount} 次] [子代理防爆止损] ${water.text}｜` +
        `双轨压缩：官方大压缩 ${officialCount} 次 / 边做边压轻切 ${spineCount} 次。` +
        `当前分身已发生官方大压缩，早期细节可能损失。请立即停止扩面，将已完成进展、已改文件清单、验证结果与踩坑点精炼落盘到工作区 \`.scratch/\` 交接稿，` +
        `并在回报父主控时首行保留 \`[已触发压缩 ${officialCount} 次]\` 标记，由父主控另开干净新分身接棒。`
    };
  }

  return {
    summary: `子代理黄灯 ${water.short} · 尽快收束`,
    text:
      `[子代理防爆黄灯] ${water.text}｜双轨压缩：官方大压缩 ${officialCount} 次 / 边做边压轻切 ${spineCount} 次。` +
      `当前分身上下文已逼近健康上限，请停止新开大范围读盘，尽快收束当前子任务并将结果与交接摘要精炼落盘到 \`.scratch/\` 后回报父主控，必要时由父主控另开干净新分身接棒。`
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
  const observedWriteBySession = new Map();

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

  async function runWithStateLock(sessionId, cfg, handler) {
    const file = join(cfg.stateDir, `${safeSessionFileKey(sessionId)}.json`);
    const lockPath = `${file}.lock`;
    try {
      return await withFileLock(
        lockPath,
        async () => {
          const loaded = loadSessionState(sessionId, cfg);
          return handler(loaded);
        },
        { timeoutMs: cfg.lockTimeoutMs }
      );
    } catch (err) {
      cfg.warn(
        `[context-monitor] 获取状态锁失败 (${lockPath}: ${err?.code ?? err?.message ?? String(err)})，已降级为内存状态且不覆盖原文件。`
      );
      let mem = memoryFallbackStates.get(sessionId);
      if (!mem) {
        mem = createEmptyState();
        memoryFallbackStates.set(sessionId, mem);
      }
      return handler({ file, state: mem, canPersist: false });
    }
  }

  function applyToContext(ctx, runtimeConfig = {}) {
    const cfg = resolveOptions({ ...opts, ...runtimeConfig });
    const disposers = [];

    const disposePreStep = ctx.on(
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

        const telemetry = collectTelemetry(ctx, session, {
          now: cfg.now,
          lastAssistantStreamChunk: cfg.lastAssistantStreamChunk,
          assistantStreamFirstTokenTime: cfg.assistantStreamFirstTokenTime
        });

        const currentTokens = telemetry.pressureTokens ?? telemetry.contextTokens;
        const turnNum = Number.isInteger(turn) ? turn : -1;

        // Subagent independent guard: zero disk I/O below threshold and without official compaction.
        if (isSubagentSession(ctx, session, agent)) {
          const hasOfficial = telemetry.officialIds.length > 0;
          const isSubWarn = evalSubagentWarn(currentTokens, telemetry.contextWindow, cfg);
          if (!hasOfficial && !isSubWarn) {
            return decision;
          }

          const subOutcome = await runWithStateLock(sessionId, cfg, ({ file, state, canPersist }) => {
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
              seenSpine.add(id);
            }

            if (newOfficial) {
              const nextState = {
                ...state,
                seenOfficialIds: [...seenOfficial],
                seenSpineIds: [...seenSpine],
                lastNotifiedTurn: turnNum,
                lastNotifiedTokens: typeof currentTokens === "number" ? currentTokens : state.lastNotifiedTokens,
                lastReportedPreTurnIdle: false
              };
              saveSessionState(file, sessionId, nextState, canPersist, cfg);
              return formatSubagentNotice({
                kind: "official-compact",
                telemetry,
                officialCount: seenOfficial.size,
                spineCount: seenSpine.size
              });
            }

            if (!hasOfficial && isSubWarn && !state.subagentWarned) {
              const nextState = {
                ...state,
                seenSpineIds: [...seenSpine],
                lastNotifiedTurn: turnNum,
                lastNotifiedTokens: typeof currentTokens === "number" ? currentTokens : state.lastNotifiedTokens,
                lastReportedPreTurnIdle: false,
                subagentWarned: true
              };
              saveSessionState(file, sessionId, nextState, canPersist, cfg);
              return formatSubagentNotice({
                kind: "yellow",
                telemetry,
                officialCount: seenOfficial.size,
                spineCount: seenSpine.size
              });
            }

            return null;
          });

          if (!subOutcome) return decision;
          const noticeMsg = cfg.createUserMessage({
            content: [{ type: "text", text: subOutcome.text }],
            source: {
              kind: SOURCE_KIND,
              form: "notice",
              summary: subOutcome.summary
            }
          });
          return {
            ...decision,
            messages: [...decMessages, noticeMsg]
          };
        }

        // Main session first-turn zero-overhead path.
        if (
          telemetry.pressureTokens === undefined &&
          telemetry.contextTokens === 0 &&
          telemetry.officialIds.length === 0 &&
          telemetry.spineIds.length === 0
        ) {
          return decision;
        }

        if (
          !telemetry.hasAssistantReply &&
          !telemetry.hasUsage &&
          telemetry.officialIds.length === 0 &&
          telemetry.spineIds.length === 0
        ) {
          return decision;
        }

        const turnCtx = extractTurnExecutionContext(session);
        const obs = observedWriteBySession.get(sessionId);
        let observedWriteMatchesCurrentTurn = false;
        if (obs) {
          const nowMs = parseTimestampMs(cfg.now()) ?? Date.now();
          const ageMs = nowMs - obs.ts;
          const notExpired = Number.isFinite(ageMs) && ageMs >= 0 && ageMs <= OBSERVED_WRITE_TTL_MS;
          const sameTurnStartCount = obs.turnStartCount === turnCtx.turnStartCount;
          const hasTurnMatch = obs.turn !== null && turnNum >= 0 && obs.turn === turnNum;
          const hasHumanKeyMatch = obs.humanEventKey !== null && obs.humanEventKey === turnCtx.humanEventKey;
          const noConflictingTurn = obs.turn === null || turnNum < 0 || obs.turn === turnNum;
          const noConflictingHuman = obs.humanEventKey === turnCtx.humanEventKey;

          if (
            notExpired &&
            sameTurnStartCount &&
            noConflictingTurn &&
            noConflictingHuman &&
            (hasTurnMatch || hasHumanKeyMatch || obs.turnStartCount > 0)
          ) {
            observedWriteMatchesCurrentTurn = true;
          } else {
            observedWriteBySession.delete(sessionId);
          }
        }

        const isTurnActivelyExecuting =
          turnCtx.humanIntent === GO_GUARD_STATES.PLANNING
            ? false
            : turnCtx.hasHumanExecSignal ||
              turnCtx.hasHandoffAutoExecSignal ||
              observedWriteMatchesCurrentTurn;

        const tierInfo = evalMainExecTier(currentTokens, telemetry.contextWindow, cfg);
        const curWindowKey = telemetry.contextWindow ?? 0;

        const outcome = await runWithStateLock(sessionId, cfg, ({ file, state, canPersist }) => {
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
            seenSpine.add(id);
          }

          const isNewTurn = turnNum !== state.lastNotifiedTurn;
          const prevTokens = Number.isFinite(state.lastNotifiedTokens) ? state.lastNotifiedTokens : 0;
          const prevEvalTier = evalMainExecTier(prevTokens, telemetry.contextWindow, cfg).tier;
          const planWarnAt = resolveDualCapThreshold(
            telemetry.contextWindow,
            cfg.planWarnPct,
            cfg.planWarnTokens
          );

          // Branch 1: new turn opened by standalone execution confirm ("开工" / "继续" etc.)
          if (isNewTurn && turnCtx.isStandaloneGoTurn && !newOfficial) {
            let nextWarnTier = state.execWarnTier;
            let nextOverrideBaseTokens = 0;
            let nextOverrideBaseWindow = 0;

            if (tierInfo.tier < 2) {
              nextWarnTier = 0;
              const wasWarnedInPlan = prevEvalTier >= 1 || prevTokens >= planWarnAt || tierInfo.tier === 1;
              if (wasWarnedInPlan) {
                nextOverrideBaseTokens = Math.max(
                  prevTokens,
                  typeof currentTokens === "number" && Number.isFinite(currentTokens) ? currentTokens : 0
                );
                nextOverrideBaseWindow = curWindowKey;
              }
            }

            const nextState = {
              seenOfficialIds: [...seenOfficial],
              seenSpineIds: [...seenSpine],
              lastNotifiedTurn: turnNum,
              lastNotifiedTokens: typeof currentTokens === "number" ? currentTokens : prevTokens,
              execWarnTier: nextWarnTier,
              execOverrideBaseTokens: nextOverrideBaseTokens,
              execOverrideBaseWindow: nextOverrideBaseWindow,
              lastReportedPreTurnIdle: false,
              subagentWarned: state.subagentWarned
            };
            saveSessionState(file, sessionId, nextState, canPersist, cfg);
            return null;
          }

          // Branch 2: intra-turn active execution braking state machine
          if (!isNewTurn && isTurnActivelyExecuting) {
            if (newOfficial) {
              const nextState = {
                seenOfficialIds: [...seenOfficial],
                seenSpineIds: [...seenSpine],
                lastNotifiedTurn: turnNum,
                lastNotifiedTokens: typeof currentTokens === "number" ? currentTokens : prevTokens,
                execWarnTier: 0,
                execOverrideBaseTokens: 0,
                execOverrideBaseWindow: 0,
                lastReportedPreTurnIdle: false,
                subagentWarned: state.subagentWarned
              };
              saveSessionState(file, sessionId, nextState, canPersist, cfg);
              return formatExecNotice({
                kind: "official-compact",
                telemetry,
                tierInfo,
                officialCount: seenOfficial.size,
                spineCount: seenSpine.size
              });
            }

            if (tierInfo.tier === 0) {
              if (
                tierInfo.belowReset &&
                (state.execWarnTier > 0 ||
                  state.execOverrideBaseTokens > 0 ||
                  state.execOverrideBaseWindow > 0)
              ) {
                const nextState = {
                  ...state,
                  seenOfficialIds: [...seenOfficial],
                  seenSpineIds: [...seenSpine],
                  lastNotifiedTokens: typeof currentTokens === "number" ? currentTokens : prevTokens,
                  execWarnTier: 0,
                  execOverrideBaseTokens: 0,
                  execOverrideBaseWindow: 0
                };
                saveSessionState(file, sessionId, nextState, canPersist, cfg);
              }
              return null;
            }

            if (tierInfo.tier === 1) {
              const sameWindow = state.execOverrideBaseWindow === curWindowKey;
              const inBuffer =
                state.execOverrideBaseTokens > 0 &&
                sameWindow &&
                typeof currentTokens === "number" &&
                currentTokens - state.execOverrideBaseTokens < tierInfo.overrideBuffer;
              if (inBuffer) {
                return null;
              }
              if (state.execWarnTier < 1) {
                const nextState = {
                  seenOfficialIds: [...seenOfficial],
                  seenSpineIds: [...seenSpine],
                  lastNotifiedTurn: turnNum,
                  lastNotifiedTokens: typeof currentTokens === "number" ? currentTokens : prevTokens,
                  execWarnTier: 1,
                  execOverrideBaseTokens: 0,
                  execOverrideBaseWindow: 0,
                  lastReportedPreTurnIdle: false,
                  subagentWarned: state.subagentWarned
                };
                saveSessionState(file, sessionId, nextState, canPersist, cfg);
                return formatExecNotice({
                  kind: "yellow",
                  telemetry,
                  tierInfo,
                  officialCount: seenOfficial.size,
                  spineCount: seenSpine.size
                });
              }
              return null;
            }

            // Tier 2 (red stop-line) or Tier 3 (1M physical last-chance stop) - never suppressed by buffer
            if (state.execWarnTier < tierInfo.tier) {
              const nextState = {
                seenOfficialIds: [...seenOfficial],
                seenSpineIds: [...seenSpine],
                lastNotifiedTurn: turnNum,
                lastNotifiedTokens: typeof currentTokens === "number" ? currentTokens : prevTokens,
                execWarnTier: tierInfo.tier,
                execOverrideBaseTokens: 0,
                execOverrideBaseWindow: 0,
                lastReportedPreTurnIdle: false,
                subagentWarned: state.subagentWarned
              };
              saveSessionState(file, sessionId, nextState, canPersist, cfg);
              return formatExecNotice({
                kind: tierInfo.tier === 3 ? "physical" : "red",
                telemetry,
                tierInfo,
                officialCount: seenOfficial.size,
                spineCount: seenSpine.size
              });
            }
            return null;
          }

          // Branch 3: planning channel / turn-start snapshot
          const intraTurnJump =
            typeof currentTokens === "number" &&
            Number.isFinite(currentTokens) &&
            currentTokens - prevTokens >= cfg.intraTurnJumpTokens;
          const crossedTierUp = tierInfo.tier > prevEvalTier;
          const needsFreshHitRefresh =
            state.lastReportedPreTurnIdle === true &&
            telemetry.hasFreshUsageAfterHuman === true;

          const shouldResetExec = newOfficial || tierInfo.belowReset;
          const needsResetPersist =
            shouldResetExec &&
            (state.execWarnTier > 0 ||
              state.execOverrideBaseTokens > 0 ||
              state.execOverrideBaseWindow > 0);

          if (!isNewTurn && !newOfficial && !intraTurnJump && !crossedTierUp && !needsFreshHitRefresh) {
            if (needsResetPersist) {
              const resetState = {
                seenOfficialIds: [...seenOfficial],
                seenSpineIds: [...seenSpine],
                lastNotifiedTurn: turnNum,
                lastNotifiedTokens: typeof currentTokens === "number" ? currentTokens : prevTokens,
                execWarnTier: 0,
                execOverrideBaseTokens: 0,
                execOverrideBaseWindow: 0,
                lastReportedPreTurnIdle: state.lastReportedPreTurnIdle,
                subagentWarned: state.subagentWarned
              };
              saveSessionState(file, sessionId, resetState, canPersist, cfg);
            }
            return null;
          }

          const staleUsage =
            state.lastReportedPreTurnIdle === true &&
            telemetry.hasFreshUsageAfterHuman !== true;

          const notice = formatMonitorNotice({
            telemetry,
            officialCount: seenOfficial.size,
            spineCount: seenSpine.size,
            newOfficial,
            isNewTurn,
            staleUsage,
            cfg
          });

          const nextLastReportedPreTurnIdle = notice.isPreTurnIdle
            ? true
            : state.lastReportedPreTurnIdle === true &&
              telemetry.hasFreshUsageAfterHuman !== true;

          const nextState = {
            seenOfficialIds: [...seenOfficial],
            seenSpineIds: [...seenSpine],
            lastNotifiedTurn: turnNum,
            lastNotifiedTokens: typeof currentTokens === "number" ? currentTokens : prevTokens,
            execWarnTier: shouldResetExec ? 0 : state.execWarnTier,
            execOverrideBaseTokens: shouldResetExec ? 0 : state.execOverrideBaseTokens,
            execOverrideBaseWindow: shouldResetExec ? 0 : state.execOverrideBaseWindow,
            lastReportedPreTurnIdle: nextLastReportedPreTurnIdle,
            subagentWarned: state.subagentWarned
          };
          saveSessionState(file, sessionId, nextState, canPersist, cfg);
          return { summary: notice.summary, text: notice.text };
        });

        if (!outcome) return decision;

        const noticeMsg = cfg.createUserMessage({
          content: [{ type: "text", text: outcome.text }],
          source: {
            kind: SOURCE_KIND,
            form: "notice",
            summary: outcome.summary
          }
        });

        return {
          ...decision,
          messages: [...decMessages, noticeMsg]
        };
      },
      { prepend: true }
    );
    if (typeof disposePreStep === "function") disposers.push(disposePreStep);

    // Passive non-blocking observation of non-exempt successful writes in current turn.
    // Registered after agent/pre-step to stay compatible with legacy test mocks reading handlers[0].
    try {
      const disposeExec = ctx.on(
        "tools/execute",
        async (exec, next) => {
          const res = await next();
          try {
            if (!res || res.isError || res?.error?.info?.code === "GO_GUARD_BLOCKED") {
              return res;
            }
            const toolName = String(exec?.tool ?? exec?.name ?? exec?.toolName ?? "").trim();
            if (
              !WRITE_TOOLS.has(toolName) &&
              !SHELL_TOOLS.has(toolName) &&
              !TERMINAL_WRITE_TOOLS.has(toolName)
            ) {
              return res;
            }

            const sessionsSvc = getOptionalService(ctx, "sessions");
            const agent = exec?.agent;
            const session =
              exec?.session ??
              agent?.session ??
              (exec?.sessionId ? sessionsSvc?.get?.(exec.sessionId) : undefined);
            const sessionId = session?.id ?? exec?.sessionId;
            if (!sessionId) return res;

            let isNonExemptWrite = false;
            if (TERMINAL_WRITE_TOOLS.has(toolName)) {
              isNonExemptWrite = true;
            } else if (SHELL_TOOLS.has(toolName)) {
              let args = exec?.arguments;
              if (typeof args === "string") {
                try {
                  args = JSON.parse(args);
                } catch {
                  args = null;
                }
              }
              const cmd = args?.command ?? args?.cmd ?? args?.script;
              isNonExemptWrite = !isLikelyReadOnlyShellLite(cmd);
            } else {
              const touchedPaths = extractTouchedPathsLite(toolName, exec?.arguments);
              if (touchedPaths.length === 0) {
                isNonExemptWrite = true;
              } else {
                const workspaceCwd =
                  exec?.cwd ??
                  exec?.workspace ??
                  exec?.workspaceDir ??
                  session?.cwd ??
                  session?.workspace ??
                  session?.header?.cwd ??
                  agent?.session?.header?.cwd ??
                  getOptionalService(ctx, "cwd") ??
                  process.cwd();
                const allSafe = touchedPaths.every((p) =>
                  isWithinSafeDir(p, workspaceCwd, DEFAULT_SAFE_DIRS)
                );
                isNonExemptWrite = !allSafe;
              }
            }

            if (isNonExemptWrite) {
              const turnInfo = Number.isInteger(exec?.turn) ? exec.turn : null;
              const turnCtx = session
                ? extractTurnExecutionContext(session)
                : { humanEventKey: null, turnStartCount: 0 };
              observedWriteBySession.set(sessionId, {
                turn: turnInfo,
                humanEventKey: turnCtx.humanEventKey,
                turnStartCount: turnCtx.turnStartCount,
                ts: parseTimestampMs(cfg.now()) ?? Date.now()
              });
            }
          } catch {
            // Side-channel observation error must never affect tool execution.
          }
          return res;
        }
      );
      if (typeof disposeExec === "function") disposers.push(disposeExec);
    } catch {
      // Ignore strict proxy or host lacking tools/execute hook.
    }

    return () => {
      for (const d of disposers) {
        try {
          d();
        } catch {
          // Ignore dispose failures.
        }
      }
    };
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
    formatMonitorNotice,
    resolveDualCapThreshold,
    evalMainExecTier,
    evalSubagentWarn
  };
}

export function apply(ctx, config = {}) {
  return createContextMonitor(config).apply(ctx, config);
}
