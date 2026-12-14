import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

import { readJsonSafe, stripBom, withFileLock, writeJsonAtomic } from "../shared/atomic-fs.js";
import { normalizeForCompare } from "../shared/path-safety.js";
import {
  fallbackCreateUserMessage,
  loadDshLlmOptional,
  loadDshToolsOptional,
  loadSchemasteryOptional
} from "../shared/session-utils.js";

const MAX_ANCESTORS = 50;
const DEFAULT_ARCHIVE_FALLBACK_MS = 3000;
const MAX_FALLBACK_POLLS = 10;

export const name = "session-handoff";
export const inject = ["tools", "agents"];

let Schema = null;
try {
  Schema = await loadSchemasteryOptional();
} catch {
  Schema = null;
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
 * Build strict read-only background prewarm prompt for the newly created session.
 * @param {{ resolvedHandoffFile: string, title: string, customPrompt?: string }} opts
 * @returns {string}
 */
function buildReadOnlyPrewarmPrompt({ resolvedHandoffFile, title, customPrompt }) {
  const lines = [
    `[只读预热 / READ-ONLY PREWARM] 新会话「${title}」已创建。`,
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

  const sessionsSvc = ctx.get?.("sessions") ?? ctx.sessions;
  const sessionTitleSvc = ctx.get?.("sessionTitle") ?? ctx.sessionTitle;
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
      const latestAgent = agentsSvc?.get?.(currentSessionId) ?? currentAgent;
      if (latestAgent?.status === "idle") {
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
export async function apply(ctx, config = {}) {
  const toolsSvc = ctx.get?.("tools") ?? ctx.tools;
  const agentsSvc = ctx.get?.("agents") ?? ctx.agents;

  if (!toolsSvc || typeof toolsSvc.register !== "function") {
    throw new Error("session-handoff plugin requires `tools` service with `register()`");
  }
  if (!agentsSvc || typeof agentsSvc.create !== "function") {
    throw new Error("session-handoff plugin requires `agents` service with `create()`");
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

  const defineToolFn =
    typeof config?.defineTool === "function"
      ? config.defineTool
      : typeof dshTools?.defineTool === "function"
        ? dshTools.defineTool
        : (def) => def;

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

  const toolDef = defineToolFn({
    name: "session_handoff",
    description:
      "Create a new DSH session from a UTF-8 handoff markdown file with optional cross-workspace anti-collision check, sidebar pinning, multi-hop lineage tracking, read-only background prewarm, and idle-deferred archiving of the current session.",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["title", "handoffFile"],
      properties: {
        title: { type: "string", description: "New session title." },
        handoffFile: {
          type: "string",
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
          description: "Optional extra read-only focus instruction for the prewarm message."
        },
        pinNew: {
          type: "boolean",
          default: true,
          description: "Whether to pin the new session in the sidebar (default true)."
        },
        archiveCurrent: {
          type: "boolean",
          description:
            "Whether to archive the current session once idle (default true for handoff, false for dispatch)."
        },
        forceNew: {
          type: "boolean",
          default: false,
          description: "Bypass active session collision checks and force creation of a new session."
        }
      }
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        required: ["status", "message"],
        properties: {
          status: { type: "string", enum: ["ok", "conflict", "error"] },
          mode: { type: "string" },
          newSessionId: { type: "string" },
          title: { type: "string" },
          handoffFile: { type: "string" },
          targetWorkspaceId: { type: "string" },
          targetWorkspacePath: { type: "string" },
          pinned: { type: "boolean" },
          prewarmed: { type: "boolean" },
          archiveScheduled: { type: "boolean" },
          uiOpened: { type: "boolean" },
          ancestors: { type: "array", items: { type: "string" } },
          conflicts: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              required: ["sessionId", "title", "status"],
              properties: {
                sessionId: { type: "string" },
                title: { type: "string" },
                status: { type: "string" }
              }
            }
          },
          message: { type: "string" }
        }
      },
      render: (_args, value) => [{ type: "text", text: renderToolResult(value) }]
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
      const archiveCurrent = parseOptionalBoolean(args?.archiveCurrent, mode === "handoff");
      const forceNew = parseOptionalBoolean(args?.forceNew, false);

      const currentAgent = exec?.agent ?? null;
      const currentSession = exec?.session ?? currentAgent?.session ?? null;
      const currentSessionId = currentSession?.id ?? currentAgent?.id ?? exec?.sessionId ?? null;
      const currentCwd = currentSession?.header?.cwd ?? exec?.cwd ?? process.cwd();

      const fileCheck = readHandoffFileUtf8(args?.handoffFile, currentCwd);
      if (!fileCheck.ok) {
        return { status: "error", mode, message: fileCheck.error };
      }
      const resolvedHandoffFile = fileCheck.resolvedPath;

      // Resolve target workspace
      const wsReg = ctx.get?.("workspaceRegistry") ?? ctx.workspaceRegistry ?? null;
      let targetWorkspace = null;

      if (typeof args?.targetWorkspaceId === "string" && args.targetWorkspaceId.trim().length > 0) {
        const wsId = args.targetWorkspaceId.trim();
        targetWorkspace = wsReg?.get?.(wsId) ?? null;
        if (!targetWorkspace && wsReg) {
          return {
            status: "error",
            mode,
            message: `未找到目标工作区 ID: ${wsId}`
          };
        }
      } else if (typeof args?.targetWorkspacePath === "string" && args.targetWorkspacePath.trim().length > 0) {
        if (wsReg && typeof wsReg.resolveByPath === "function") {
          targetWorkspace = await wsReg.resolveByPath(args.targetWorkspacePath.trim());
        }
      } else if (currentCwd && wsReg && typeof wsReg.resolveByPath === "function") {
        targetWorkspace = await wsReg.resolveByPath(currentCwd);
      }

      const targetCwd =
        targetWorkspace?.path ??
        targetWorkspace?.cwd ??
        (typeof args?.targetWorkspacePath === "string" && args.targetWorkspacePath.trim().length > 0
          ? args.targetWorkspacePath.trim()
          : currentCwd);

      const targetWorkspaceId = targetWorkspace?.id ?? undefined;

      // Determine whether target workspace differs from current workspace
      let currentWorkspace = null;
      if (wsReg && currentCwd && typeof wsReg.resolveByPath === "function") {
        currentWorkspace = await wsReg.resolveByPath(currentCwd);
      }

      let isCrossWorkspace = false;
      if (targetWorkspace && currentWorkspace && targetWorkspace.id && currentWorkspace.id) {
        isCrossWorkspace = targetWorkspace.id !== currentWorkspace.id;
      } else if (targetCwd && currentCwd) {
        isCrossWorkspace = normalizeForCompare(targetCwd) !== normalizeForCompare(currentCwd);
      }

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

        const defaults = ctx.get?.("agentDefaultModel") ?? ctx.agentDefaultModel;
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

        const created = await agentsSvc.create({
          agentOptions,
          meta: { cwd: targetCwd }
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

        if (targetWorkspace && typeof targetWorkspace.attachSession === "function") {
          await targetWorkspace.attachSession(newSessionId);
        }

        return {
          kind: "created",
          newAgent,
          newSession,
          newSessionId
        };
      });

      if (creationOutcome.kind !== "created") {
        return creationOutcome.result;
      }
      const { newAgent, newSession, newSessionId } = creationOutcome;

      // Rename passing the live Session object (never string sessionId)
      const sessionTitleSvc = ctx.get?.("sessionTitle") ?? ctx.sessionTitle;
      if (sessionTitleSvc && typeof sessionTitleSvc.rename === "function" && newSession) {
        await sessionTitleSvc.rename(newSession, trimmedTitle);
      }

      // Pin new session
      let pinned = false;
      if (pinNew && wsReg && typeof wsReg.pinSession === "function") {
        await wsReg.pinSession(newSessionId);
        pinned = true;
      }

      // Record multi-hop lineage (never abort returning an already-created session if lineage write fails)
      let lineageResult;
      try {
        lineageResult = await recordLineage(
          lineageFile,
          {
            newSessionId,
            parentSessionId: currentSessionId ?? null,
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

      // Background read-only prewarm
      let prewarmed = false;
      let prewarmNote = "";
      if (typeof newAgent.followup === "function") {
        const prewarmText = buildReadOnlyPrewarmPrompt({
          resolvedHandoffFile,
          title: trimmedTitle,
          customPrompt: args?.prewarmPrompt
        });
        const msg = createUserMessageFn({
          content: [{ type: "text", text: prewarmText }]
        });
        try {
          const followupPromise = newAgent.followup(msg);
          if (followupPromise && typeof followupPromise.then === "function") {
            followupPromise.catch((err) => {
              ctx.logger?.warn?.(
                `session-handoff: prewarm followup failed for ${newSessionId}: ${err?.message ?? String(err)}`
              );
            });
          }
          prewarmed = true;
          prewarmNote = "已提交只读预热指令。";
        } catch {
          prewarmed = false;
          prewarmNote = "只读预热入队失败（可进入新窗口后手动触发）。";
        }
      }

      // Deferred safe archive (only once currentAgent reaches "idle")
      let archiveScheduled = false;
      if (
        archiveCurrent &&
        currentSessionId &&
        currentSessionId !== newSessionId &&
        wsReg &&
        typeof wsReg.archiveSession === "function"
      ) {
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

      // UI jump (feature-detected)
      let uiOpened = false;
      const uiWorkspace = ctx.get?.("uiWorkspace") ?? ctx.uiWorkspace;
      if (uiWorkspace && typeof uiWorkspace.openSession === "function") {
        try {
          const opened = await uiWorkspace.openSession(newSessionId);
          uiOpened = opened !== false;
        } catch {
          uiOpened = false;
        }
      }

      const lineageNote = lineageResult.ok ? "" : `（谱系记录告警：${lineageResult.error}）`;
      const archiveNote = archiveScheduled ? "当前会话将在本轮回到 idle 后自动安全归档。" : "";
      const message = uiOpened
        ? `已创建并切换至新会话「${trimmedTitle}」（ID: ${newSessionId}），交接文件：${resolvedHandoffFile}。${prewarmNote}${archiveNote}${lineageNote}`
        : `已创建新会话「${trimmedTitle}」（ID: ${newSessionId}），${pinned ? "已在左侧边栏置顶（Pinned）" : "可在左侧边栏工作区列表找到"}；当前环境暂不支持自动跳转，请点击左侧边栏中的「${trimmedTitle}」继续。交接文件：${resolvedHandoffFile}。${prewarmNote}${archiveNote}${lineageNote}`;

      return {
        status: "ok",
        mode,
        newSessionId,
        title: trimmedTitle,
        handoffFile: resolvedHandoffFile,
        ...(targetWorkspaceId ? { targetWorkspaceId } : {}),
        ...(targetCwd ? { targetWorkspacePath: targetCwd } : {}),
        pinned,
        prewarmed,
        archiveScheduled,
        uiOpened,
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
