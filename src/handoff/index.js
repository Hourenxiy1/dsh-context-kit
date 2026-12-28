import { randomUUID } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

import { readJsonSafe, stripBom, withFileLock, writeJsonAtomic } from "../shared/atomic-fs.js";
import {
  EVENT_READ_ERROR,
  GO_GUARD_STATES,
  classifyHumanIntent,
  hasExplicitStayInCurrentWindow,
  hasPositiveHandoffTrigger,
  isHandoffAutoExecuteRequest,
  isHandoffContinuationMessage,
  isTrustedHandoffAutoExecuteEvent,
  readSessionEvents
} from "../shared/go-intent.js";
import { normalizeForCompare } from "../shared/path-safety.js";
import {
  extractMessageText,
  fallbackCreateUserMessage,
  getOptionalService,
  isGenuineHumanMessage,
  loadDshAgentOptional,
  loadDshLlmOptional,
  loadDshToolsOptional,
  loadSchemasteryOptional,
  resolveRootSessionId
} from "../shared/session-utils.js";

const MAX_ANCESTORS = 50;
const MAX_HANDOFF_CHILDREN = 30;
const EMPTY_HANDOFF_CHILDREN = Object.freeze([]);
const DEFAULT_ARCHIVE_FALLBACK_MS = 3000;
const MAX_FALLBACK_POLLS = 10;

export const name = "session-handoff";
export const inject = ["tools", "agents"];

/**
 * Resolve a workspace's main directory across DSH v0.4.0+ multi-directory environments
 * and legacy v0.2/v0.3 `workspace.path` / `workspace.cwd` fields.
 * @param {any} wsReg
 * @param {any} workspace
 * @returns {string | undefined}
 */
export function resolveWorkspaceMainDirectory(wsReg, workspace) {
  if (!workspace || typeof workspace !== "object") return undefined;

  let envId = "";
  try {
    if (typeof workspace.defaultEnvironmentId === "string") {
      envId = workspace.defaultEnvironmentId.trim();
    }
  } catch {
    envId = "";
  }

  if (envId) {
    let envs = null;
    try {
      envs = wsReg?.environments ?? null;
    } catch {
      envs = null;
    }
    if (envs) {
      try {
        if (typeof envs.mainDirectory === "function") {
          const mainDir = envs.mainDirectory(envId);
          if (typeof mainDir === "string" && mainDir.trim().length > 0) {
            return mainDir.trim();
          }
        }
      } catch {
        // Fall through to environments.get(envId).resources lookup.
      }
      try {
        if (typeof envs.get === "function") {
          const env = envs.get(envId);
          const resources = Array.isArray(env?.resources) ? env.resources : [];
          for (const res of resources) {
            if (res && res.kind === "dir" && typeof res.path === "string" && res.path.trim().length > 0) {
              return res.path.trim();
            }
          }
        }
      } catch {
        // Fall through to legacy path/cwd fields.
      }
    }
  }

  try {
    if (typeof workspace.path === "string" && workspace.path.trim().length > 0) {
      return workspace.path.trim();
    }
  } catch {
    // Fall through to workspace.cwd.
  }
  try {
    if (typeof workspace.cwd === "string" && workspace.cwd.trim().length > 0) {
      return workspace.cwd.trim();
    }
  } catch {
    // Ignore inaccessible cwd getter.
  }
  return undefined;
}

/**
 * Safely resolve workspace by session ID (DSH v0.4.0+ authoritative multi-workspace lookup).
 * @param {any} wsReg
 * @param {string | null | undefined} sessionId
 * @returns {Promise<any | null>}
 */
async function safeResolveWorkspaceBySession(wsReg, sessionId) {
  if (!wsReg) return null;
  if (typeof sessionId !== "string" || sessionId.trim().length === 0) return null;
  try {
    if (typeof wsReg.resolveBySession !== "function") return null;
    return (await wsReg.resolveBySession(sessionId.trim())) ?? null;
  } catch {
    return null;
  }
}

/**
 * Safely resolve workspace by path (guards against DSH v0.4.0 realpathNormalize rejections).
 * @param {any} wsReg
 * @param {string | null | undefined} targetPath
 * @returns {Promise<any | null>}
 */
async function safeResolveWorkspaceByPath(wsReg, targetPath) {
  if (!wsReg) return null;
  if (typeof targetPath !== "string" || targetPath.trim().length === 0) return null;
  try {
    if (typeof wsReg.resolveByPath !== "function") return null;
    return (await wsReg.resolveByPath(targetPath.trim())) ?? null;
  } catch {
    return null;
  }
}

/**
 * Validate and normalize a persisted/wire handoff parent projection value.
 * Accepts `null` or `{ parentSessionId, parentTitle?, handoffFile?, mode? }`.
 * @param {unknown} value
 * @returns {{ parentSessionId: string, parentTitle?: string, handoffFile?: string, mode?: "handoff" | "dispatch" } | null}
 */
export function parseHandoffParentRecord(value) {
  if (value === null) return null;
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new Error("handoffParent projection value must be null or a plain object");
  }
  const rawParentId = value.parentSessionId;
  if (typeof rawParentId !== "string" || rawParentId.trim().length === 0) {
    throw new Error("handoffParent.parentSessionId must be a non-empty string");
  }
  const out = { parentSessionId: rawParentId.trim() };
  if (value.parentTitle !== undefined) {
    if (typeof value.parentTitle !== "string") {
      throw new Error("handoffParent.parentTitle must be a string when present");
    }
    const trimmedTitle = value.parentTitle.trim();
    if (trimmedTitle.length > 0) {
      out.parentTitle = trimmedTitle;
    }
  }
  if (value.handoffFile !== undefined) {
    if (typeof value.handoffFile !== "string") {
      throw new Error("handoffParent.handoffFile must be a string when present");
    }
    const trimmedFile = value.handoffFile.trim();
    if (trimmedFile.length > 0) {
      out.handoffFile = trimmedFile;
    }
  }
  if (value.mode !== undefined) {
    if (value.mode !== "handoff" && value.mode !== "dispatch") {
      throw new Error("handoffParent.mode must be 'handoff' or 'dispatch' when present");
    }
    out.mode = value.mode;
  }
  return out;
}

const HANDOFF_PARENT_SCHEMA = {
  parse: parseHandoffParentRecord
};

/**
 * DSH session projection that extracts the parent session reference from the
 * durable `user/message` prewarm notice (`source.kind === "session-handoff"`).
 */
export const HANDOFF_PARENT_PROJECTION = {
  key: "handoffParent",
  stateVersion: 1,
  stateSchema: HANDOFF_PARENT_SCHEMA,
  init: () => null,
  apply(state, event) {
    if (state !== null) return state;
    if (!event || event.type !== "user/message") return state;
    const src = event.data?.source;
    if (!src || typeof src !== "object" || src.kind !== "session-handoff") return state;
    if (typeof src.parentSessionId !== "string" || src.parentSessionId.trim().length === 0) {
      return state;
    }
    const next = {
      parentSessionId: src.parentSessionId.trim()
    };
    if (typeof src.parentTitle === "string" && src.parentTitle.trim().length > 0) {
      next.parentTitle = src.parentTitle.trim();
    }
    if (typeof src.handoffFile === "string" && src.handoffFile.trim().length > 0) {
      next.handoffFile = src.handoffFile.trim();
    }
    if (src.mode === "handoff" || src.mode === "dispatch") {
      next.mode = src.mode;
    }
    return Object.freeze(next);
  },
  wire: {
    viewSchema: HANDOFF_PARENT_SCHEMA,
    view: (state) => state,
    summary: true
  }
};

/**
 * Validate and normalize a persisted/wire handoff children projection value.
 * Accepts an array of `{ sessionId, title?, mode?, time? }`, deduplicated by `sessionId`
 * keeping the latest entry at the end and capped at MAX_HANDOFF_CHILDREN.
 * @param {unknown} value
 * @returns {Array<{ sessionId: string, title?: string, mode?: "handoff" | "dispatch", time?: number }>}
 */
export function parseHandoffChildrenRecord(value) {
  if (!Array.isArray(value)) {
    throw new Error("handoffChildren projection value must be an array");
  }
  /** @type {Array<{ sessionId: string, title?: string, mode?: "handoff" | "dispatch", time?: number } | null>} */
  const deduped = [];
  const seenIdx = new Map();

  for (const item of value) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) {
      throw new Error("handoffChildren entry must be a plain object");
    }
    if (typeof item.sessionId !== "string" || item.sessionId.trim().length === 0) {
      throw new Error("handoffChildren[].sessionId must be a non-empty string");
    }
    /** @type {{ sessionId: string, title?: string, mode?: "handoff" | "dispatch", time?: number }} */
    const out = { sessionId: item.sessionId.trim() };

    if (item.title !== undefined) {
      if (typeof item.title !== "string") {
        throw new Error("handoffChildren[].title must be a string when present");
      }
      const trimmedTitle = item.title.trim();
      if (trimmedTitle.length > 0) {
        out.title = trimmedTitle;
      }
    }
    if (item.mode !== undefined) {
      if (item.mode !== "handoff" && item.mode !== "dispatch") {
        throw new Error("handoffChildren[].mode must be 'handoff' or 'dispatch' when present");
      }
      out.mode = item.mode;
    }
    if (item.time !== undefined) {
      if (typeof item.time !== "number" || !Number.isFinite(item.time) || item.time < 0) {
        throw new Error("handoffChildren[].time must be a non-negative finite number when present");
      }
      out.time = item.time;
    }

    const prevIdx = seenIdx.get(out.sessionId);
    if (prevIdx !== undefined) {
      deduped[prevIdx] = null;
    }
    seenIdx.set(out.sessionId, deduped.length);
    deduped.push(out);
  }

  const compacted = deduped.filter((entry) => entry !== null);
  return compacted.length > MAX_HANDOFF_CHILDREN
    ? compacted.slice(-MAX_HANDOFF_CHILDREN)
    : compacted;
}

const HANDOFF_CHILDREN_SCHEMA = {
  parse: parseHandoffChildrenRecord
};

/**
 * DSH session projection that collects child sessions created from this session via
 * `session_handoff` durable `tool/result` events (`meta.kind === "dsh-context-kit/handoff"`).
 */
export const HANDOFF_CHILDREN_PROJECTION = {
  key: "handoffChildren",
  stateVersion: 1,
  stateSchema: HANDOFF_CHILDREN_SCHEMA,
  init: () => EMPTY_HANDOFF_CHILDREN,
  apply(state, event) {
    const prevList = Array.isArray(state) ? state : EMPTY_HANDOFF_CHILDREN;
    if (!event || event.type !== "tool/result") return state;
    if (event.data?.message?.isError === true) return state;

    const meta = event.data?.meta;
    if (!meta || typeof meta !== "object" || Array.isArray(meta)) return state;
    if (meta.kind !== "dsh-context-kit/handoff" || meta.status !== "ok") return state;

    const newSessionId = typeof meta.newSessionId === "string" ? meta.newSessionId.trim() : "";
    if (!newSessionId) return state;

    const parentSessionId =
      typeof meta.parentSessionId === "string" ? meta.parentSessionId.trim() : "";
    if (parentSessionId && parentSessionId === newSessionId) return state;

    const title =
      typeof meta.title === "string" && meta.title.trim().length > 0
        ? meta.title.trim()
        : undefined;
    const mode =
      meta.mode === "handoff" || meta.mode === "dispatch"
        ? meta.mode
        : undefined;
    const time =
      typeof event.time === "number" && Number.isFinite(event.time) && event.time >= 0
        ? event.time
        : undefined;

    const existingIdx = prevList.findIndex((item) => item && item.sessionId === newSessionId);
    const existing = existingIdx >= 0 ? prevList[existingIdx] : null;
    const nextTitle = title !== undefined ? title : existing?.title;
    const nextMode = mode !== undefined ? mode : existing?.mode;
    const nextTime = time !== undefined ? time : existing?.time;

    if (
      existing &&
      existingIdx === prevList.length - 1 &&
      existing.title === nextTitle &&
      existing.mode === nextMode &&
      existing.time === nextTime
    ) {
      return state;
    }

    const nextEntry = { sessionId: newSessionId };
    if (nextTitle !== undefined) nextEntry.title = nextTitle;
    if (nextMode !== undefined) nextEntry.mode = nextMode;
    if (nextTime !== undefined) nextEntry.time = nextTime;

    const filtered =
      existingIdx >= 0 ? prevList.filter((_, idx) => idx !== existingIdx) : prevList.slice();
    filtered.push(Object.freeze(nextEntry));
    const bounded =
      filtered.length > MAX_HANDOFF_CHILDREN
        ? filtered.slice(-MAX_HANDOFF_CHILDREN)
        : filtered;
    return Object.freeze(bounded);
  },
  wire: {
    viewSchema: HANDOFF_CHILDREN_SCHEMA,
    view: (state) => state,
    summary: true
  }
};

let Schema = null;
try {
  Schema = await loadSchemasteryOptional();
} catch {
  Schema = null;
}

let dshTools = null;
try {
  dshTools = await loadDshToolsOptional();
} catch {
  dshTools = null;
}

let dshLlm = null;
try {
  dshLlm = await loadDshLlmOptional();
} catch {
  dshLlm = null;
}

let dshAgent = null;
try {
  dshAgent = await loadDshAgentOptional();
} catch {
  dshAgent = null;
}

export const Config = Schema
  ? (() => {
      try {
        return Schema.object({
          lineageFile: Schema.string().description("Path to the multi-hop handoff lineage JSON file."),
          archiveFallbackMs: Schema.number()
            .default(DEFAULT_ARCHIVE_FALLBACK_MS)
            .description("Fallback polling interval (ms) for deferred archive when idle.")
        });
      } catch {
        return undefined;
      }
    })()
  : undefined;

/**
 * Resolve default path for multi-hop handoff lineage ledger.
 * @returns {string}
 */
export function getDefaultLineageFile() {
  return join(homedir(), ".dsh", "handoff-lineage.json");
}

/**
 * Parse an optional boolean value strictly without falling for truthy non-empty strings like "false".
 * @param {unknown} value
 * @param {boolean} fallback
 * @returns {boolean}
 */
function parseOptionalBoolean(value, fallback) {
  if (typeof value === "boolean") return value;
  if (value === "true") return true;
  if (value === "false") return false;
  return fallback;
}

/**
 * Resolve handoff markdown path (absolute or relative to baseDir) and read UTF-8 text cleanly.
 * @param {string} rawPath
 * @param {string} baseDir
 * @returns {{ ok: true, resolvedPath: string, content: string } | { ok: false, error: string }}
 */
function readHandoffFileUtf8(rawPath, baseDir) {
  if (typeof rawPath !== "string" || rawPath.trim().length === 0 || rawPath.includes("\0")) {
    return { ok: false, error: "handoffFile 必须是非空的有效文件路径。" };
  }
  const trimmed = rawPath.trim();
  const resolvedPath = isAbsolute(trimmed)
    ? resolve(trimmed)
    : resolve(baseDir || process.cwd(), trimmed);

  let st;
  try {
    st = statSync(resolvedPath);
  } catch (err) {
    const code = err?.code ? ` (${err.code})` : "";
    return { ok: false, error: `交接文件不存在或无法访问: ${resolvedPath}${code}` };
  }

  if (!st.isFile()) {
    return { ok: false, error: `交接路径不是有效文件: ${resolvedPath}` };
  }

  try {
    const rawBytes = readFileSync(resolvedPath);
    const decoded = new TextDecoder("utf-8", { fatal: true }).decode(rawBytes);
    return { ok: true, resolvedPath, content: stripBom(decoded) };
  } catch (err) {
    return {
      ok: false,
      error: `读取 UTF-8 交接文件失败 (${resolvedPath}): ${err instanceof Error ? err.message : String(err)}`
    };
  }
}

/**
 * Verify on the server side (fail-closed) whether the current parent session has genuine
 * human authorization for the newly handed-off session to execute immediately (`autoExecute: true`).
 * @param {any} ctx
 * @param {any} currentSession
 * @param {string | null | undefined} currentSessionId
 * @param {any} [currentAgent]
 * @returns {{ allowed: true, rule: "A" | "B", parentSessionId: string } | { allowed: false, reason: string }}
 */
export function verifyParentAutoExecuteAuth(ctx, currentSession, currentSessionId, currentAgent) {
  const trimmedCurId = typeof currentSessionId === "string" ? currentSessionId.trim() : "";
  if (!trimmedCurId) {
    return { allowed: false, reason: "缺少有效的当前会话标识" };
  }

  let rootSessionId = trimmedCurId;
  try {
    rootSessionId = resolveRootSessionId(ctx, currentSession, currentAgent) || trimmedCurId;
  } catch {
    return { allowed: false, reason: "解析当前根会话失败" };
  }

  let rootSession = null;
  try {
    const sessionsSvc = getOptionalService(ctx, "sessions");
    const agentsSvc = getOptionalService(ctx, "agents");
    rootSession =
      sessionsSvc?.get?.(rootSessionId) ??
      agentsSvc?.get?.(rootSessionId)?.session ??
      (currentSession?.id === rootSessionId ? currentSession : null);
  } catch {
    return { allowed: false, reason: "读取上一窗口会话对象失败" };
  }

  if (!rootSession) {
    return { allowed: false, reason: "未找到上一窗口根会话，无法核验直接开工授权" };
  }

  const { events, failed } = readSessionEvents(rootSession);
  if (failed || !Array.isArray(events) || events.length === 0) {
    return { allowed: false, reason: "上一窗口会话事件未就绪或读取失败，已按安全策略降级为只读预热" };
  }

  let sawHuman = false;
  let historyState = GO_GUARD_STATES.PLANNING;
  let prevHistoryState = GO_GUARD_STATES.PLANNING;
  let pendingHandoffAutoExecute = false;
  let latestHumanText = null;
  let latestHumanIntent = null;

  for (let i = 0; i < events.length; i++) {
    const ev = events[i];
    if (ev === EVENT_READ_ERROR) {
      return { allowed: false, reason: "上一窗口存在未完整读取的事件，已按安全策略降级为只读预热" };
    }
    if (!sawHuman && isTrustedHandoffAutoExecuteEvent(ev)) {
      const parentId = ev.data.source.parentSessionId.trim();
      if (parentId !== rootSessionId) {
        historyState = GO_GUARD_STATES.EXECUTING;
      }
      continue;
    }
    if (!isGenuineHumanMessage(ev)) continue;

    sawHuman = true;
    prevHistoryState = historyState;
    latestHumanText = extractMessageText(ev);
    latestHumanIntent = classifyHumanIntent(latestHumanText);

    const handoffAutoExec = isHandoffAutoExecuteRequest(latestHumanText);
    const handoffContinueInExec =
      !handoffAutoExec &&
      historyState === GO_GUARD_STATES.EXECUTING &&
      hasPositiveHandoffTrigger(latestHumanText) &&
      isHandoffContinuationMessage(latestHumanText);

    if (handoffAutoExec || handoffContinueInExec) {
      historyState = GO_GUARD_STATES.PLANNING;
      pendingHandoffAutoExecute = true;
    } else if (latestHumanIntent !== null) {
      if (
        !(
          pendingHandoffAutoExecute &&
          latestHumanIntent === GO_GUARD_STATES.EXECUTING &&
          !hasExplicitStayInCurrentWindow(latestHumanText)
        )
      ) {
        historyState = latestHumanIntent;
        pendingHandoffAutoExecute = false;
      }
    }
  }

  if (!sawHuman || latestHumanText === null) {
    return { allowed: false, reason: "上一窗口缺少真实用户指令，已降级为只读预热" };
  }

  if (hasExplicitStayInCurrentWindow(latestHumanText)) {
    return { allowed: false, reason: "上一窗口最新用户指令明确要求留在当前窗口或拒绝换窗" };
  }

  if (
    latestHumanIntent === GO_GUARD_STATES.EXECUTING ||
    isHandoffAutoExecuteRequest(latestHumanText)
  ) {
    return { allowed: true, rule: "A", parentSessionId: trimmedCurId };
  }

  if (prevHistoryState === GO_GUARD_STATES.EXECUTING && isHandoffContinuationMessage(latestHumanText)) {
    return { allowed: true, rule: "B", parentSessionId: trimmedCurId };
  }

  return { allowed: false, reason: "上一窗口最新用户指令未明确授权新窗口直接开工" };
}

/**
 * Build strict read-only background prewarm prompt for the newly created session.
 * @param {{ resolvedHandoffFile: string, title: string, parentTitle?: string | null, customPrompt?: string }} opts
 * @returns {string}
 */
function buildReadOnlyPrewarmPrompt({ resolvedHandoffFile, title, parentTitle, customPrompt }) {
  const lines = [
    `[只读预热 / READ-ONLY PREWARM] 新会话「${title}」已创建。`,
    ...(parentTitle ? [`上一窗口标题：「${parentTitle}」`] : []),
    `请先以严格只读方式读取交接文件：${resolvedHandoffFile}`,
    "要求：",
    "1. 仅读取并理解交接上下文，严禁新建、修改、删除任何文件，严禁执行任何写入或状态变更命令。",
    "2. 用 1-2 句简洁中文概括你已掌握的当前背景与待办准备状态。",
    "3. 概括完成后立即停止并等待用户指令，不要擅自开工。"
  ];
  if (typeof customPrompt === "string" && customPrompt.trim().length > 0) {
    lines.push("", `补充关注点（仍须严格保持只读待命）：${customPrompt.trim()}`);
  }
  return lines.join("\n");
}

/**
 * Build authorized auto-execute prompt for a handed-off session when parent authorization succeeded.
 * @param {{ resolvedHandoffFile: string, title: string, parentTitle?: string | null, customPrompt?: string }} opts
 * @returns {string}
 */
function buildAutoExecutePrompt({ resolvedHandoffFile, title, parentTitle, customPrompt }) {
  const lines = [
    `[热切直接开工 / HANDOFF AUTO-EXECUTE] 新会话「${title}」已创建，并已获得用户在上一窗口的明确开工授权（本窗口门禁已自动解锁为执行态）。`,
    ...(parentTitle ? [`上一窗口标题：「${parentTitle}」`] : []),
    `请先完整读取交接文档：${resolvedHandoffFile}`,
    "执行要求：",
    "1. 先完整读取交接文档，并核对相关目标文件现状与边界是否与交接单一致。",
    "2. 修改重要正式文件前，必须先按规范在工作区 `_backups/YYYY-MM-DD/` 目录下保留原件副本；若当日同名备份已存在，务必追加时分后缀（如 `_HHmm`），严禁覆盖当日已有旧备份。",
    "3. 核对无重大矛盾后，直接按交接单中的定稿方案落盘执行、验证结果并向用户汇报产出，无需再次索要「开工」。",
    "4. 仅在发现重大前提冲突、关键文件缺失或超出交接范围的高风险改动时才暂停请示；若用户中途回复「暂停 / 先别改 / 回方案态」等叫停词，须立即停手。"
  ];
  if (typeof customPrompt === "string" && customPrompt.trim().length > 0) {
    lines.push("", `补充执行关注点：${customPrompt.trim()}`);
  }
  return lines.join("\n");
}

/**
 * Format tool result for output.render (strictly free of internal session-link protocols).
 * @param {any} value
 * @returns {string}
 */
function renderToolResult(value) {
  if (!value || typeof value !== "object") {
    return String(value ?? "");
  }
  if (value.status === "conflict") {
    const conflictLines = Array.isArray(value.conflicts)
      ? value.conflicts.map((c) => `- [${c.status}] ${c.title} (${c.sessionId})`)
      : [];
    return [value.message || "检测到目标工作区已有活跃会话。", ...conflictLines].join("\n");
  }
  return value.message || JSON.stringify(value);
}

/**
 * Scan targetWorkspace for active/running non-archived sessions to prevent duplicate dispatches.
 * @param {any} ctx
 * @param {any} targetWorkspace
 * @param {any} wsReg
 * @param {any} agentsSvc
 * @param {string | null} currentSessionId
 * @returns {Array<{ sessionId: string, title: string, status: string }>}
 */
function findWorkspaceConflicts(ctx, targetWorkspace, wsReg, agentsSvc, currentSessionId) {
  if (!targetWorkspace) return [];
  const rawIds = targetWorkspace.sessionIds;
  if (!rawIds) return [];

  const sessionIds = Array.from(rawIds);
  const archivedRaw = wsReg?.archivedSessionIds;
  const archivedSet =
    archivedRaw instanceof Set
      ? archivedRaw
      : new Set(Array.isArray(archivedRaw) ? archivedRaw : archivedRaw ? Array.from(archivedRaw) : []);

  const sessionsSvc = getOptionalService(ctx, "sessions");
  const sessionTitleSvc = getOptionalService(ctx, "sessionTitle");
  const conflicts = [];

  for (const sid of sessionIds) {
    if (typeof sid !== "string" || sid.length === 0) continue;
    if (archivedSet.has(sid)) continue;
    if (currentSessionId && sid === currentSessionId) continue;

    const agent = agentsSvc?.get?.(sid) ?? null;
    const session = agent?.session ?? sessionsSvc?.get?.(sid) ?? null;
    if (!agent && !session) continue;

    const title =
      sessionTitleSvc?.get?.(session)?.title ??
      session?.title ??
      session?.header?.title ??
      "(未命名会话)";
    const status = String(agent?.status ?? "active");
    conflicts.push({ sessionId: sid, title: String(title), status });
  }

  return conflicts;
}

/**
 * Record multi-hop handoff lineage atomically under an exclusive file lock.
 * @param {string} lineageFile
 * @param {{
 *   newSessionId: string,
 *   parentSessionId: string | null,
 *   title: string,
 *   mode: string,
 *   handoffFile: string,
 *   workspacePath: string | null
 * }} entry
 * @returns {Promise<{ ok: boolean, ancestors: string[], error?: string }>}
 */
async function recordLineage(lineageFile, entry, lockTimeoutMs) {
  const lockPath = `${lineageFile}.lock`;
  return withFileLock(
    lockPath,
    async () => {
    const loaded = readJsonSafe(lineageFile, { version: 1, sessions: {} });
    if (!loaded.ok) {
      return {
        ok: false,
        ancestors: [],
        error: `lineage 文件读取失败，已保留原文件未覆盖 (${loaded.code}): ${loaded.error?.message ?? "unknown"}`
      };
    }

    let db;
    if (!loaded.existed) {
      db = { version: 1, sessions: {} };
    } else {
      const raw = loaded.data;
      const validRoot =
        raw !== null &&
        typeof raw === "object" &&
        !Array.isArray(raw) &&
        raw.version === 1 &&
        raw.sessions !== null &&
        typeof raw.sessions === "object" &&
        !Array.isArray(raw.sessions);
      if (!validRoot) {
        return {
          ok: false,
          ancestors: [],
          error: "lineage 文件结构损坏或版本不匹配，已保留原文件未覆盖"
        };
      }
      db = {
        ...raw,
        sessions: { ...raw.sessions }
      };
    }

    const parentEntry = entry.parentSessionId ? db.sessions[entry.parentSessionId] : null;
    const prevAncestors = Array.isArray(parentEntry?.ancestors)
      ? parentEntry.ancestors.filter((id) => typeof id === "string" && id.length > 0)
      : [];

    let ancestors = entry.parentSessionId
      ? [...prevAncestors, entry.parentSessionId]
      : [...prevAncestors];
    if (ancestors.length > MAX_ANCESTORS) {
      ancestors = ancestors.slice(-MAX_ANCESTORS);
    }

    db.sessions[entry.newSessionId] = {
      sessionId: entry.newSessionId,
      title: entry.title,
      mode: entry.mode,
      parentSessionId: entry.parentSessionId,
      ...(entry.parentTitle ? { parentTitle: entry.parentTitle } : {}),
      ancestors,
      handoffFile: entry.handoffFile,
      workspacePath: entry.workspacePath,
      createdAt: new Date().toISOString()
    };

    writeJsonAtomic(lineageFile, db);
    return { ok: true, ancestors };
  }, lockTimeoutMs ? { timeoutMs: lockTimeoutMs } : undefined);
}

/**
 * Schedule deferred archiving of currentSessionId strictly after currentAgent becomes "idle".
 * Never archives synchronously during tool execution.
 * @param {{
 *   ctx: any,
 *   wsReg: any,
 *   agentsSvc: any,
 *   currentAgent: any,
 *   currentSessionId: string,
 *   fallbackMs: number,
 *   activeCleanups: Set<() => void>
 * }} opts
 */
function scheduleDeferredArchive({
  ctx,
  wsReg,
  agentsSvc,
  currentAgent,
  currentSessionId,
  fallbackMs,
  activeCleanups
}) {
  let settled = false;
  let disposeListener = null;
  let timer = null;
  let polls = 0;

  const cleanup = () => {
    activeCleanups.delete(cleanup);
    if (disposeListener) {
      try {
        disposeListener();
      } catch {
        // Ignore listener cleanup errors.
      }
      disposeListener = null;
    }
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const doArchive = () => {
    if (settled) return;
    settled = true;
    cleanup();
    try {
      const res = wsReg.archiveSession(currentSessionId);
      if (res && typeof res.then === "function") {
        res.catch(() => {});
      }
    } catch {
      // Best-effort deferred archive.
    }
  };

  activeCleanups.add(cleanup);

  if (typeof ctx.on === "function") {
    disposeListener = ctx.on("agent/status", (arg1, arg2) => {
      if (settled) return;
      const evtAgent = arg1?.agent ?? arg1;
      const evtStatus = arg2 ?? arg1?.status;
      if (evtAgent?.id === currentSessionId && evtStatus === "idle") {
        doArchive();
      }
    });
  }

  const armFallbackTimer = () => {
    if (settled) return;
    timer = setTimeout(() => {
      timer = null;
      if (settled) return;
      let agentStatus;
      try {
        const latestAgent = agentsSvc?.get?.(currentSessionId) ?? currentAgent;
        agentStatus = latestAgent?.status;
      } catch {
        agentStatus = undefined;
      }
      if (agentStatus === "idle") {
        doArchive();
        return;
      }
      polls += 1;
      if (polls < MAX_FALLBACK_POLLS) {
        armFallbackTimer();
      } else {
        // Stop only polling timer; keep agent/status listener alive until idle or dispose.
        timer = null;
      }
    }, fallbackMs);
    if (typeof timer.unref === "function") {
      timer.unref();
    }
  };

  armFallbackTimer();
}

const ANNOTATION_KEYS = ["description", "title", "default", "examples"];
const SCALAR_DSL_TYPES = new Set(["string", "number", "integer", "boolean", "null"]);

function isScalarValueForType(type, value) {
  switch (type) {
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value) && !Object.is(value, -0);
    case "integer":
      return (
        typeof value === "number" &&
        Number.isFinite(value) &&
        !Object.is(value, -0) &&
        Number.isInteger(value)
      );
    case "boolean":
      return typeof value === "boolean";
    case "null":
      return value === null;
    default:
      return false;
  }
}

function isPlainRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertAllowedDslKeys(node, path, allowed) {
  for (const key of Object.keys(node)) {
    if (!allowed.includes(key)) {
      throw new Error(`${path}.${key} is not supported by the value schema DSL`);
    }
  }
}

function copyDslAnnotations(source, target) {
  for (const key of ANNOTATION_KEYS) {
    if (Object.hasOwn(source, key)) {
      target[key] = source[key];
    }
  }
}

function compileValueSchemaNode(node, path, allowRequired, seen) {
  if (!isPlainRecord(node)) {
    throw new Error(`${path} must be a value schema object`);
  }
  if (seen.has(node)) {
    throw new Error(`${path} is circular`);
  }
  seen.add(node);
  try {
    const baseKeys = allowRequired ? [...ANNOTATION_KEYS, "required"] : [...ANNOTATION_KEYS];

    if (Object.hasOwn(node, "oneOf")) {
      assertAllowedDslKeys(node, path, [...baseKeys, "oneOf", "type"]);
      if (Object.hasOwn(node, "type")) {
        throw new Error(`${path} cannot declare both type and oneOf`);
      }
      if (!Array.isArray(node.oneOf) || node.oneOf.length < 2) {
        throw new Error(`${path}.oneOf must be an array of at least two value schemas`);
      }
      const out = {};
      copyDslAnnotations(node, out);
      out.oneOf = node.oneOf.map((branch, idx) =>
        compileValueSchemaNode(branch, `${path}.oneOf[${idx}]`, false, seen)
      );
      return out;
    }

    switch (node.type) {
      case "json": {
        assertAllowedDslKeys(node, path, [...baseKeys, "type"]);
        const out = {};
        copyDslAnnotations(node, out);
        return out;
      }
      case "object": {
        assertAllowedDslKeys(node, path, [...baseKeys, "type", "properties", "additionalProperties"]);
        if (
          !Object.hasOwn(node, "additionalProperties") ||
          typeof node.additionalProperties !== "boolean"
        ) {
          throw new Error(`${path}.additionalProperties must be explicitly true or false`);
        }
        const out = { type: "object" };
        copyDslAnnotations(node, out);
        out.additionalProperties = node.additionalProperties;
        if (Object.hasOwn(node, "properties")) {
          const compiled = compilePropertyMapSpec(node.properties, `${path}.properties`, seen);
          out.properties = compiled.properties;
          if (compiled.required) {
            out.required = compiled.required;
          }
        }
        return out;
      }
      case "array": {
        assertAllowedDslKeys(node, path, [...baseKeys, "type", "items"]);
        const out = { type: "array" };
        copyDslAnnotations(node, out);
        if (Object.hasOwn(node, "items")) {
          out.items = compileValueSchemaNode(node.items, `${path}.items`, false, seen);
        }
        return out;
      }
      default: {
        if (SCALAR_DSL_TYPES.has(node.type)) {
          assertAllowedDslKeys(node, path, [...baseKeys, "type", "enum", "const"]);
          const out = { type: node.type };
          copyDslAnnotations(node, out);
          if (Object.hasOwn(node, "enum")) {
            if (
              !Array.isArray(node.enum) ||
              node.enum.length === 0 ||
              !node.enum.every((entry) => isScalarValueForType(node.type, entry))
            ) {
              throw new Error(`${path}.enum must be a non-empty array of ${node.type} values`);
            }
            out.enum = [...node.enum];
          }
          if (Object.hasOwn(node, "const")) {
            if (!isScalarValueForType(node.type, node.const)) {
              throw new Error(`${path}.const must be a ${node.type} value`);
            }
            if (out.enum && !out.enum.includes(node.const)) {
              throw new Error(`${path}.const must be one of ${path}.enum when both are declared`);
            }
            out.const = node.const;
          }
          return out;
        }
        throw new Error(
          `${path}.type must be string/number/integer/boolean/null/array/object/json, or use oneOf`
        );
      }
    }
  } finally {
    seen.delete(node);
  }
}

function compilePropertyMapSpec(map, path, seen) {
  if (!isPlainRecord(map)) {
    throw new Error(`${path} must be an object of value schemas`);
  }
  if (seen.has(map)) {
    throw new Error(`${path} is circular`);
  }
  seen.add(map);
  try {
    const properties = {};
    const required = [];
    for (const [key, propSpec] of Object.entries(map)) {
      if (!isPlainRecord(propSpec)) {
        throw new Error(`${path}.${key} must be a value schema object`);
      }
      if (Object.hasOwn(propSpec, "required")) {
        if (propSpec.required !== true) {
          throw new Error(`${path}.${key}.required must be true when present`);
        }
        required.push(key);
      }
      const compiledProp = compileValueSchemaNode(propSpec, `${path}.${key}`, true, seen);
      Object.defineProperty(properties, key, {
        value: compiledProp,
        enumerable: true,
        configurable: true,
        writable: true
      });
    }
    return required.length > 0 ? { properties, required } : { properties };
  } finally {
    seen.delete(map);
  }
}

/**
 * Compile DSH flat parameter property-map DSL into raw JSON Schema for offline tests.
 * @param {Record<string, any>} spec
 */
export function compileParameterSchemaSpec(spec) {
  const compiled = compilePropertyMapSpec(spec, "parameters", new Set());
  return {
    type: "object",
    properties: compiled.properties,
    ...(compiled.required ? { required: compiled.required } : {})
  };
}

/**
 * Compile DSH value schema DSL into raw JSON Schema for offline tests.
 * @param {Record<string, any>} spec
 */
export function compileValueSchemaSpec(spec) {
  return compileValueSchemaNode(spec, "schema", false, new Set());
}

/**
 * Offline fallback equivalent to `@deepseek-ai/dsh-tools`'s `defineTool`.
 * @param {any} options
 */
export function fallbackDefineTool(options) {
  const parameters = compileParameterSchemaSpec(options.parameters);
  const schema = compileValueSchemaSpec(options.output.schema);
  return {
    ...options,
    parameters,
    output: {
      ...options.output,
      schema
    }
  };
}

/**
 * Cordis plugin entrypoint for `session-handoff`.
 * @param {any} ctx
 * @param {{
 *   lineageFile?: string,
 *   archiveFallbackMs?: number,
 *   defineTool?: Function,
 *   createUserMessage?: Function
 * }} [config]
 */
export function apply(ctx, config = {}) {
  const toolsSvc = getOptionalService(ctx, "tools");
  const agentsSvc = getOptionalService(ctx, "agents");

  if (!toolsSvc || typeof toolsSvc.register !== "function") {
    throw new Error("session-handoff plugin requires `tools` service with `register()`");
  }
  if (!agentsSvc || typeof agentsSvc.create !== "function") {
    throw new Error("session-handoff plugin requires `agents` service with `create()`");
  }

  const defineToolFn =
    typeof config?.defineTool === "function"
      ? config.defineTool
      : typeof dshTools?.defineTool === "function"
        ? dshTools.defineTool
        : fallbackDefineTool;

  const createUserMessageFn =
    typeof config?.createUserMessage === "function"
      ? config.createUserMessage
      : typeof dshLlm?.createUserMessage === "function"
        ? dshLlm.createUserMessage
        : fallbackCreateUserMessage;

  const lineageFile =
    typeof config?.lineageFile === "string" && config.lineageFile.trim().length > 0
      ? config.lineageFile
      : getDefaultLineageFile();

  const fallbackMs =
    Number.isFinite(config?.archiveFallbackMs) && config.archiveFallbackMs > 0
      ? config.archiveFallbackMs
      : DEFAULT_ARCHIVE_FALLBACK_MS;
  const lineageLockTimeoutMs =
    Number.isFinite(config?.lineageLockTimeoutMs) && config.lineageLockTimeoutMs > 0
      ? config.lineageLockTimeoutMs
      : undefined;

  const activeCleanups = new Set();
  const workspaceQueues = new Map();

  function serializeByWorkspace(queueKey, task) {
    const prev = workspaceQueues.get(queueKey) ?? Promise.resolve();
    const run = prev.then(task, task);
    const tail = run.then(
      () => {
        if (workspaceQueues.get(queueKey) === tail) {
          workspaceQueues.delete(queueKey);
        }
      },
      () => {
        if (workspaceQueues.get(queueKey) === tail) {
          workspaceQueues.delete(queueKey);
        }
      }
    );
    workspaceQueues.set(queueKey, tail);
    return run;
  }

  if (typeof ctx.on === "function") {
    ctx.on("dispose", () => {
      for (const fn of Array.from(activeCleanups)) {
        fn();
      }
      activeCleanups.clear();
    });
  }

  const registerSingleProjection = (projSvc, projectionDef) => {
    let disposed = false;
    let reg;
    try {
      reg = projSvc.register(projectionDef);
    } catch {
      return undefined;
    }
    if (reg && typeof reg.catch === "function") {
      reg.catch(() => {});
    }
    const release = () => {
      if (disposed) return;
      disposed = true;
      try {
        if (typeof reg === "function") {
          const out = reg();
          if (out && typeof out.catch === "function") out.catch(() => {});
        } else if (reg && typeof reg.dispose === "function") {
          const out = reg.dispose();
          if (out && typeof out.catch === "function") out.catch(() => {});
        }
      } catch {
        // Ignore projection dispose errors.
      }
    };
    if (reg && typeof reg.then === "function" && typeof reg !== "function") {
      reg.then(
        (handle) => {
          if (typeof handle === "function") {
            if (disposed) {
              try {
                const out = handle();
                if (out && typeof out.catch === "function") out.catch(() => {});
              } catch {
                // Ignore late projection dispose errors.
              }
              return;
            }
            reg = handle;
            return;
          }
          if (handle && typeof handle.dispose === "function") {
            if (disposed) {
              try {
                const out = handle.dispose();
                if (out && typeof out.catch === "function") out.catch(() => {});
              } catch {
                // Ignore late projection dispose errors.
              }
              return;
            }
            reg = handle;
          }
        },
        () => {}
      );
    }
    return release;
  };

  const mountHandoffProjection = (targetCtx) => {
    const projSvc = getOptionalService(targetCtx, "sessionProjections");
    if (!projSvc || typeof projSvc.register !== "function") return undefined;
    const childCleanups = [];
    for (const def of [HANDOFF_PARENT_PROJECTION, HANDOFF_CHILDREN_PROJECTION]) {
      const release = registerSingleProjection(projSvc, def);
      if (typeof release === "function") {
        childCleanups.push(release);
      }
    }
    if (childCleanups.length === 0) return undefined;
    let disposed = false;
    const releaseAll = () => {
      if (disposed) return;
      disposed = true;
      activeCleanups.delete(releaseAll);
      for (const fn of childCleanups) {
        fn();
      }
    };
    activeCleanups.add(releaseAll);
    return releaseAll;
  };

  let injectFn = null;
  try {
    if (typeof ctx.inject === "function") {
      injectFn = ctx.inject.bind(ctx);
    }
  } catch {
    injectFn = null;
  }

  if (injectFn) {
    try {
      const stopInject = injectFn(["sessionProjections"], (scopedCtx) =>
        mountHandoffProjection(scopedCtx)
      );
      if (typeof stopInject === "function") {
        activeCleanups.add(stopInject);
      }
    } catch {
      mountHandoffProjection(ctx);
    }
  } else {
    mountHandoffProjection(ctx);
  }

  const toolDef = defineToolFn({
    name: "session_handoff",
    description:
      "Create a new DSH session from a UTF-8 handoff markdown file with optional cross-workspace anti-collision check, pinning of the new session, auto-unpinning of the previous session in same-workspace handoff (kept unarchived and viewable by default), multi-hop lineage tracking, read-only background prewarm, and optional idle-deferred archiving.",
    parameters: {
      title: { type: "string", required: true, description: "New session title." },
      handoffFile: {
        type: "string",
        required: true,
        description: "Absolute or workspace-relative path to the UTF-8 handoff markdown file."
      },
      mode: {
        type: "string",
        enum: ["handoff", "dispatch"],
        default: "handoff",
        description: "Operation mode: 'handoff' (default) or 'dispatch'."
      },
      targetWorkspacePath: {
        type: "string",
        description: "Optional target workspace directory path."
      },
      targetWorkspaceId: {
        type: "string",
        description: "Optional target workspace ID."
      },
      prewarmPrompt: {
        type: "string",
        description: "Optional extra focus instruction for the prewarm or auto-execute message."
      },
      autoExecute: {
        type: "boolean",
        default: false,
        description:
          "Whether the new session may start executing immediately without asking for '开工' again (default false; server-verified against parent human messages and downgraded to read-only prewarm if unauthorized)."
      },
      pinNew: {
        type: "boolean",
        default: true,
        description: "Whether to pin the new session in the sidebar (default true)."
      },
      unpinCurrent: {
        type: "boolean",
        description:
          "Whether to unpin the current session after creating the new session (default true for same-workspace handoff, false for dispatch or cross-workspace; skipped when archiveCurrent is true)."
      },
      archiveCurrent: {
        type: "boolean",
        default: false,
        description:
          "Whether to archive the current session once idle (default false; DSH archived sessions cannot be viewed directly without unarchiving)."
      },
      forceNew: {
        type: "boolean",
        default: false,
        description: "Bypass active session collision checks and force creation of a new session."
      },
      autoSwitch: {
        type: "boolean",
        description:
          "Whether to automatically switch the desktop UI to the new session upon completion (default true for same-workspace handoff, false for dispatch or cross-workspace)."
      }
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          status: { type: "string", enum: ["ok", "conflict", "error"], required: true },
          mode: { type: "string" },
          newSessionId: { type: "string" },
          title: { type: "string" },
          handoffFile: { type: "string" },
          targetWorkspaceId: { type: "string" },
          targetWorkspacePath: { type: "string" },
          pinned: { type: "boolean" },
          unpinnedCurrent: { type: "boolean" },
          prewarmed: { type: "boolean" },
          autoExecute: { type: "boolean" },
          autoExecuteDowngraded: { type: "boolean" },
          archiveScheduled: { type: "boolean" },
          uiOpened: { type: "boolean" },
          autoSwitch: { type: "boolean" },
          parentSessionId: { type: "string" },
          parentTitle: { type: "string" },
          ancestors: { type: "array", items: { type: "string" } },
          conflicts: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              properties: {
                sessionId: { type: "string", required: true },
                title: { type: "string", required: true },
                status: { type: "string", required: true }
              }
            }
          },
          message: { type: "string", required: true }
        }
      },
      render: (_args, value) => [{ type: "text", text: renderToolResult(value) }],
      presentationMeta: (_args, value) => {
        if (
          value &&
          typeof value === "object" &&
          value.status === "ok" &&
          typeof value.newSessionId === "string" &&
          value.newSessionId.length > 0
        ) {
          const meta = {
            kind: "dsh-context-kit/handoff",
            status: "ok",
            mode: value.mode === "dispatch" ? "dispatch" : "handoff",
            autoSwitch: value.autoSwitch === true && value.uiOpened !== true,
            newSessionId: value.newSessionId
          };
          if (typeof value.title === "string" && value.title.length > 0) {
            meta.title = value.title;
          }
          if (typeof value.parentSessionId === "string" && value.parentSessionId.length > 0) {
            meta.parentSessionId = value.parentSessionId;
          }
          if (typeof value.parentTitle === "string" && value.parentTitle.length > 0) {
            meta.parentTitle = value.parentTitle;
          }
          return meta;
        }
        return {
          kind: "dsh-context-kit/handoff",
          status: typeof value?.status === "string" && value.status.length > 0 ? value.status : "error",
          autoSwitch: false
        };
      }
    },
    async execute(args, exec) {
      const trimmedTitle = typeof args?.title === "string" ? args.title.trim() : "";
      if (!trimmedTitle) {
        return { status: "error", message: "参数错误：title 不能为空。" };
      }

      const mode = args?.mode === undefined ? "handoff" : args.mode;
      if (mode !== "handoff" && mode !== "dispatch") {
        return { status: "error", message: `参数错误：不支持的 mode "${String(mode)}"，仅支持 handoff 或 dispatch。` };
      }

      const pinNew = parseOptionalBoolean(args?.pinNew, true);
      const archiveCurrent = parseOptionalBoolean(args?.archiveCurrent, false);
      const forceNew = parseOptionalBoolean(args?.forceNew, false);
      const requestedAutoExecute = parseOptionalBoolean(args?.autoExecute, false);

      const currentAgent = exec?.agent ?? null;
      const currentSession = exec?.session ?? currentAgent?.session ?? null;
      const rawCurrentSessionId = currentSession?.id ?? currentAgent?.id ?? exec?.sessionId ?? null;
      const currentSessionId =
        typeof rawCurrentSessionId === "string" && rawCurrentSessionId.trim().length > 0
          ? rawCurrentSessionId.trim()
          : null;
      const currentCwd = currentSession?.header?.cwd ?? exec?.cwd ?? process.cwd();

      let autoExecute = false;
      let autoExecuteDowngraded = false;
      let downgradeReason = "";
      if (requestedAutoExecute) {
        const auth = verifyParentAutoExecuteAuth(ctx, currentSession, currentSessionId, currentAgent);
        if (auth.allowed) {
          autoExecute = true;
        } else {
          autoExecute = false;
          autoExecuteDowngraded = true;
          downgradeReason = auth.reason || "未通过父窗口授权核验";
        }
      }

      const fileCheck = readHandoffFileUtf8(args?.handoffFile, currentCwd);
      if (!fileCheck.ok) {
        return { status: "error", mode, message: fileCheck.error };
      }
      const resolvedHandoffFile = fileCheck.resolvedPath;

      // Resolve current & target workspaces (prefer DSH v0.4.0 resolveBySession + environments.mainDirectory)
      const wsReg = getOptionalService(ctx, "workspaceRegistry") ?? null;
      const requestedWorkspaceId =
        typeof args?.targetWorkspaceId === "string" ? args.targetWorkspaceId.trim() : "";
      const requestedWorkspacePath =
        typeof args?.targetWorkspacePath === "string" ? args.targetWorkspacePath.trim() : "";

      let currentWorkspace = null;
      if (wsReg) {
        if (currentSessionId) {
          currentWorkspace = await safeResolveWorkspaceBySession(wsReg, currentSessionId);
        }
        if (!currentWorkspace && currentCwd) {
          currentWorkspace = await safeResolveWorkspaceByPath(wsReg, currentCwd);
        }
      }

      let targetWorkspace = null;
      if (requestedWorkspaceId.length > 0) {
        try {
          targetWorkspace =
            wsReg && typeof wsReg.get === "function" ? (wsReg.get(requestedWorkspaceId) ?? null) : null;
        } catch {
          targetWorkspace = null;
        }
        if (!targetWorkspace) {
          return {
            status: "error",
            mode,
            message: wsReg
              ? `未找到目标工作区 ID: ${requestedWorkspaceId}`
              : `工作区服务不可用，无法解析目标工作区 ID: ${requestedWorkspaceId}`
          };
        }
      } else if (requestedWorkspacePath.length > 0) {
        const currentWsMainDir = resolveWorkspaceMainDirectory(wsReg, currentWorkspace);
        if (
          currentWorkspace &&
          currentWsMainDir &&
          normalizeForCompare(requestedWorkspacePath) === normalizeForCompare(currentWsMainDir)
        ) {
          targetWorkspace = currentWorkspace;
        } else {
          targetWorkspace = await safeResolveWorkspaceByPath(wsReg, requestedWorkspacePath);
        }
      } else {
        targetWorkspace = currentWorkspace;
      }

      const resolvedTargetMainDir = resolveWorkspaceMainDirectory(wsReg, targetWorkspace);
      if (
        requestedWorkspaceId.length > 0 &&
        !resolvedTargetMainDir &&
        requestedWorkspacePath.length === 0
      ) {
        return {
          status: "error",
          mode,
          message: `无法解析目标工作区（${requestedWorkspaceId}）的主目录，请检查工作区环境配置或显式传入 targetWorkspacePath。`
        };
      }

      const targetCwd =
        resolvedTargetMainDir ??
        (requestedWorkspacePath.length > 0 ? requestedWorkspacePath : currentCwd);

      const targetWorkspaceId = targetWorkspace?.id ?? undefined;

      let isCrossWorkspace = false;
      if (targetWorkspace && currentWorkspace && targetWorkspace.id && currentWorkspace.id) {
        isCrossWorkspace = targetWorkspace.id !== currentWorkspace.id;
      } else if (targetCwd && currentCwd) {
        isCrossWorkspace = normalizeForCompare(targetCwd) !== normalizeForCompare(currentCwd);
      }

      const unpinCurrent = parseOptionalBoolean(
        args?.unpinCurrent,
        mode === "handoff" && !isCrossWorkspace
      );
      const autoSwitch = parseOptionalBoolean(
        args?.autoSwitch,
        mode === "handoff" && !isCrossWorkspace
      );

      // Serialize conflict scan + session creation + workspace attach per target workspace
      const workspaceQueueKey =
        targetWorkspace?.id ?? (targetCwd ? normalizeForCompare(targetCwd) : "__default__");

      const creationOutcome = await serializeByWorkspace(workspaceQueueKey, async () => {
        if ((mode === "dispatch" || isCrossWorkspace) && !forceNew && targetWorkspace) {
          const conflicts = findWorkspaceConflicts(ctx, targetWorkspace, wsReg, agentsSvc, currentSessionId);
          if (conflicts.length > 0) {
            return {
              kind: "conflict",
              result: {
                status: "conflict",
                mode,
                ...(targetWorkspaceId ? { targetWorkspaceId } : {}),
                ...(targetCwd ? { targetWorkspacePath: targetCwd } : {}),
                conflicts,
                message: `检测到目标工作区（${targetCwd ?? targetWorkspaceId}）存在 ${conflicts.length} 个活跃会话，已暂停创建以避免重复窗口；如需强制新建请传入 forceNew: true。`
              }
            };
          }
        }

        const defaults = getOptionalService(ctx, "agentDefaultModel");
        const agentOptions =
          defaults && typeof defaults.currentSelection === "function"
            ? {
                get provider() {
                  return defaults.currentSelection()?.provider;
                },
                get model() {
                  return defaults.currentSelection()?.model;
                },
                get reasoningEffort() {
                  return defaults.currentSelection()?.reasoningEffort;
                }
              }
            : {};

        const sessionId = `session-${randomUUID()}`;
        const presetsSvc = getOptionalService(ctx, "agentPresets");
        let resolvedPresetId;
        if (
          presetsSvc &&
          typeof presetsSvc.resolve === "function" &&
          typeof presetsSvc.mount === "function"
        ) {
          try {
            const preferredPreset =
              typeof presetsSvc.presetForSession === "function" && currentSession
                ? presetsSvc.presetForSession(currentSession)
                : undefined;
            const resolved = await presetsSvc.resolve(preferredPreset);
            if (typeof resolved?.id === "string" && resolved.id.length > 0) {
              resolvedPresetId = resolved.id;
            }
          } catch {
            resolvedPresetId = undefined;
          }
        }

        const setup =
          typeof dshAgent?.installModelSelection === "function" || resolvedPresetId
            ? async (agentCtx) => {
                if (typeof dshAgent?.installModelSelection === "function") {
                  dshAgent.installModelSelection(agentCtx);
                }
                if (resolvedPresetId && presetsSvc && typeof presetsSvc.mount === "function") {
                  await presetsSvc.mount(agentCtx, resolvedPresetId);
                }
              }
            : undefined;

        const created = await agentsSvc.create({
          sessionId,
          agentOptions,
          meta: {
            cwd: targetCwd,
            ...(resolvedPresetId ? { agentPreset: resolvedPresetId } : {})
          },
          ...(setup ? { setup } : {})
        });
        const newAgent = created?.agent ?? created;
        const newSession = newAgent?.session ?? created?.session ?? null;
        const newSessionId = newAgent?.id ?? newSession?.id;

        if (!newAgent || typeof newSessionId !== "string" || newSessionId.length === 0) {
          return {
            kind: "error",
            result: {
              status: "error",
              mode,
              message: "创建新会话失败：agents.create 未返回有效的 agent/session 对象。"
            }
          };
        }

        let attachWarning = "";
        try {
          if (targetWorkspace && typeof targetWorkspace.attachSession === "function") {
            await targetWorkspace.attachSession(newSessionId);
          }
        } catch (err) {
          attachWarning = `关联工作区失败：${err?.message ?? String(err)}`;
        }

        return {
          kind: "created",
          newAgent,
          newSession,
          newSessionId,
          attachWarning
        };
      });

      if (creationOutcome.kind !== "created") {
        return creationOutcome.result;
      }
      const { newAgent, newSession, newSessionId, attachWarning } = creationOutcome;
      if (
        autoExecute &&
        (!currentSessionId ||
          String(currentSessionId).trim().length === 0 ||
          String(currentSessionId).trim() === newSessionId)
      ) {
        autoExecute = false;
        autoExecuteDowngraded = true;
        downgradeReason = "当前会话标识无效或与新会话冲突";
      }
      const warnings = [];
      if (attachWarning) warnings.push(attachWarning);

      // Resolve previous (current) session title for lineage & user reference
      const sessionsSvc = getOptionalService(ctx, "sessions");
      const sessionTitleSvc = getOptionalService(ctx, "sessionTitle");
      let currentTitleSession = currentSession;
      if (!currentTitleSession && currentSessionId) {
        try {
          currentTitleSession = sessionsSvc?.get?.(currentSessionId) ?? null;
        } catch {
          currentTitleSession = null;
        }
      }
      let rawParentTitle = null;
      try {
        const titleEntry = currentTitleSession ? sessionTitleSvc?.get?.(currentTitleSession) : undefined;
        rawParentTitle = typeof titleEntry === "string" ? titleEntry : titleEntry?.title;
      } catch {
        rawParentTitle = null;
      }
      if (typeof rawParentTitle !== "string" || rawParentTitle.trim().length === 0) {
        try {
          rawParentTitle = currentTitleSession?.title ?? currentTitleSession?.header?.title ?? null;
        } catch {
          rawParentTitle = null;
        }
      }
      const parentTitle =
        typeof rawParentTitle === "string" && rawParentTitle.trim().length > 0
          ? rawParentTitle.trim()
          : null;

      // Rename passing the live Session object (never string sessionId)
      try {
        if (sessionTitleSvc && typeof sessionTitleSvc.rename === "function" && newSession) {
          await sessionTitleSvc.rename(newSession, trimmedTitle);
        }
      } catch (err) {
        warnings.push(`设置新窗口标题失败：${err?.message ?? String(err)}`);
      }

      // Pin new session
      let pinned = false;
      try {
        if (pinNew && wsReg && typeof wsReg.pinSession === "function") {
          const pinRes = await wsReg.pinSession(newSessionId);
          pinned = pinRes !== false;
        }
      } catch (err) {
        pinned = false;
        warnings.push(`置顶新窗口失败：${err?.message ?? String(err)}`);
      }

      // Auto-unpin current session (same-workspace handoff default) while keeping it unarchived
      let unpinnedCurrent = false;
      if (unpinCurrent && !archiveCurrent && currentSessionId && currentSessionId !== newSessionId && wsReg) {
        try {
          if (typeof wsReg.unpinSession === "function") {
            const unpinRes = await wsReg.unpinSession(currentSessionId);
            unpinnedCurrent = unpinRes !== false;
          }
        } catch {
          unpinnedCurrent = false;
        }
      }

      // Record multi-hop lineage (never abort returning an already-created session if lineage write fails)
      let lineageResult;
      try {
        lineageResult = await recordLineage(
          lineageFile,
          {
            newSessionId,
            parentSessionId: currentSessionId ?? null,
            parentTitle,
            title: trimmedTitle,
            mode,
            handoffFile: resolvedHandoffFile,
            workspacePath: targetCwd ?? null
          },
          lineageLockTimeoutMs
        );
      } catch (err) {
        lineageResult = {
          ok: false,
          ancestors: [],
          error: `谱系写入异常，新会话已创建：${err?.message ?? String(err)}`
        };
      }
      const ancestors = lineageResult.ancestors;

      // Background prewarm or server-authorized auto-execute followup
      if (autoExecute) {
        const recheck = verifyParentAutoExecuteAuth(ctx, currentSession, currentSessionId, currentAgent);
        if (!recheck.allowed) {
          autoExecute = false;
          autoExecuteDowngraded = true;
          downgradeReason = recheck.reason || "父窗口最新状态已变更，未通过入队前授权复验";
        }
      }

      let prewarmed = false;
      let prewarmNote = "";
      const wasAutoExecute = autoExecute;
      try {
        if (typeof newAgent.followup === "function") {
          const authParentId = currentSessionId ?? "";
          const followupText = wasAutoExecute
            ? buildAutoExecutePrompt({
                resolvedHandoffFile,
                title: trimmedTitle,
                parentTitle,
                customPrompt: args?.prewarmPrompt
              })
            : buildReadOnlyPrewarmPrompt({
                resolvedHandoffFile,
                title: trimmedTitle,
                parentTitle,
                customPrompt: args?.prewarmPrompt
              });
          const msgSource = wasAutoExecute
            ? {
                kind: "session-handoff",
                form: "notice",
                summary: "热切交接并直接开工",
                parentSessionId: authParentId,
                ...(parentTitle ? { parentTitle } : {}),
                handoffFile: resolvedHandoffFile,
                mode,
                autoExecute: true,
                authorizedByParentSessionId: authParentId
              }
            : {
                kind: "session-handoff",
                form: "notice",
                summary: "只读预热交接上下文",
                ...(currentSessionId ? { parentSessionId: currentSessionId } : {}),
                ...(parentTitle ? { parentTitle } : {}),
                handoffFile: resolvedHandoffFile,
                mode
              };
          const msg = createUserMessageFn({
            content: [{ type: "text", text: followupText }],
            source: msgSource
          });
          const followupPromise = newAgent.followup(msg);
          if (followupPromise && typeof followupPromise.then === "function") {
            followupPromise.catch((err) => {
              try {
                const logger = getOptionalService(ctx, "logger");
                const logTarget = typeof logger === "function" ? logger("session-handoff") : logger;
                logTarget?.warn?.(
                  `session-handoff: prewarm followup failed for ${newSessionId}: ${err?.message ?? String(err)}`
                );
              } catch {
                // Ignore logger errors to prevent unhandled rejection.
              }
            });
          }
          prewarmed = true;
          prewarmNote = wasAutoExecute
            ? "已通过父窗口授权核验并提交新窗口直接开工指令。"
            : autoExecuteDowngraded
              ? `未通过父窗口直接开工授权核验（${downgradeReason}），已自动降级并提交只读预热指令。`
              : "已提交只读预热指令。";
        } else {
          prewarmed = false;
          autoExecute = false;
          prewarmNote = wasAutoExecute
            ? "已通过父窗口授权核验，但新窗口暂不支持自动入队（未自动解锁，请进入新窗口后手动触发）。"
            : autoExecuteDowngraded
              ? `未通过父窗口直接开工授权核验（${downgradeReason}），已降级为只读待命，且新窗口暂不支持自动入队（请进入新窗口后手动触发）。`
              : "新窗口暂不支持自动预热入队（请进入新窗口后手动触发）。";
        }
      } catch {
        prewarmed = false;
        autoExecute = false;
        prewarmNote = wasAutoExecute
          ? "已通过父窗口授权核验，但直接开工指令入队失败（未自动解锁，请进入新窗口后手动触发）。"
          : autoExecuteDowngraded
            ? `未通过父窗口直接开工授权核验（${downgradeReason}），已降级为只读待命，且只读预热入队失败（请进入新窗口后手动触发）。`
            : "只读预热入队失败（可进入新窗口后手动触发）。";
      }

      // Deferred safe archive (only once currentAgent reaches "idle")
      let archiveScheduled = false;
      if (archiveCurrent && currentSessionId && currentSessionId !== newSessionId && wsReg) {
        try {
          if (typeof wsReg.archiveSession === "function") {
            scheduleDeferredArchive({
              ctx,
              wsReg,
              agentsSvc,
              currentAgent,
              currentSessionId,
              fallbackMs,
              activeCleanups
            });
            archiveScheduled = true;
          }
        } catch (err) {
          archiveScheduled = false;
          warnings.push(`延迟归档调度失败：${err?.message ?? String(err)}`);
        }
      }

      // UI jump (feature-detected, gated by autoSwitch)
      let uiOpened = false;
      if (autoSwitch) {
        const uiWorkspace = getOptionalService(ctx, "uiWorkspace");
        try {
          if (uiWorkspace && typeof uiWorkspace.openSession === "function") {
            const opened = await uiWorkspace.openSession(newSessionId);
            uiOpened = opened !== false;
          }
        } catch {
          uiOpened = false;
        }
      }

      const lineageNote = lineageResult.ok ? "" : `（谱系记录告警：${lineageResult.error}）`;
      const warningsNote = warnings.length > 0 ? `（附属操作告警：${warnings.join("；")}）` : "";
      const parentLabel = parentTitle ? `原窗口「${parentTitle}」` : "原窗口";
      const currentWindowNote = archiveScheduled
        ? `${parentLabel}将在本轮回到 idle 后自动安全归档。`
        : unpinnedCurrent
          ? `${parentLabel}已取消置顶并保留未归档，随时可在左侧栏点开回看。`
          : `${parentLabel}保持未归档，随时可在左侧栏点开回看。`;
      const attachFailed = Boolean(attachWarning);
      const message = uiOpened
        ? `已创建并切换至新会话「${trimmedTitle}」（ID: ${newSessionId}），交接文件：${resolvedHandoffFile}。${prewarmNote}${currentWindowNote}${warningsNote}${lineageNote}`
        : attachFailed && !pinned
          ? `已创建新会话「${trimmedTitle}」（ID: ${newSessionId}），但工作区关联失败，左侧边栏可见性暂未确认。交接文件：${resolvedHandoffFile}。${prewarmNote}${currentWindowNote}${warningsNote}${lineageNote}`
          : autoSwitch
            ? `已创建新会话「${trimmedTitle}」（ID: ${newSessionId}），${pinned ? "已在左侧边栏置顶（Pinned）" : "可在左侧边栏工作区列表找到"}；桌面端将自动切换至新窗口；如未自动跳转，请点击左侧边栏中的「${trimmedTitle}」继续。交接文件：${resolvedHandoffFile}。${prewarmNote}${currentWindowNote}${warningsNote}${lineageNote}`
            : `已创建新会话「${trimmedTitle}」（ID: ${newSessionId}），${pinned ? "已在左侧边栏置顶（Pinned）" : "可在左侧边栏工作区列表找到"}；已保持当前窗口不自动跳转，需要时请点击左侧边栏中的「${trimmedTitle}」查看。交接文件：${resolvedHandoffFile}。${prewarmNote}${currentWindowNote}${warningsNote}${lineageNote}`;

      return {
        status: "ok",
        mode,
        newSessionId,
        title: trimmedTitle,
        handoffFile: resolvedHandoffFile,
        ...(targetWorkspaceId ? { targetWorkspaceId } : {}),
        ...(targetCwd ? { targetWorkspacePath: targetCwd } : {}),
        pinned,
        unpinnedCurrent,
        prewarmed,
        autoExecute,
        autoExecuteDowngraded,
        archiveScheduled,
        uiOpened,
        autoSwitch,
        ...(currentSessionId ? { parentSessionId: currentSessionId } : {}),
        ...(parentTitle ? { parentTitle } : {}),
        ancestors,
        message
      };
    }
  });

  const disposeTool = toolsSvc.register(toolDef);
  if (typeof disposeTool === "function" && typeof ctx.on === "function") {
    ctx.on("dispose", () => {
      try {
        disposeTool();
      } catch {
        // Ignore tool dispose errors.
      }
    });
  }
}
