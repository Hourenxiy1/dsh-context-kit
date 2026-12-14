import { randomUUID } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

import { readJsonSafe, stripBom, withFileLock, writeJsonAtomic } from "../shared/atomic-fs.js";
import { normalizeForCompare } from "../shared/path-safety.js";
import {
  fallbackCreateUserMessage,
  getOptionalService,
  loadDshAgentOptional,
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
        description: "Optional extra read-only focus instruction for the prewarm message."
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
          archiveScheduled: { type: "boolean" },
          uiOpened: { type: "boolean" },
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
      const archiveCurrent = parseOptionalBoolean(args?.archiveCurrent, false);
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
      const wsReg = getOptionalService(ctx, "workspaceRegistry") ?? null;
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

      const unpinCurrent = parseOptionalBoolean(
        args?.unpinCurrent,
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

      // Background read-only prewarm
      let prewarmed = false;
      let prewarmNote = "";
      try {
        if (typeof newAgent.followup === "function") {
          const prewarmText = buildReadOnlyPrewarmPrompt({
            resolvedHandoffFile,
            title: trimmedTitle,
            parentTitle,
            customPrompt: args?.prewarmPrompt
          });
          const msg = createUserMessageFn({
            content: [{ type: "text", text: prewarmText }],
            source: {
              kind: "session-handoff",
              form: "notice",
              summary: "只读预热交接上下文"
            }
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
          prewarmNote = "已提交只读预热指令。";
        }
      } catch {
        prewarmed = false;
        prewarmNote = "只读预热入队失败（可进入新窗口后手动触发）。";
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

      // UI jump (feature-detected)
      let uiOpened = false;
      const uiWorkspace = getOptionalService(ctx, "uiWorkspace");
      try {
        if (uiWorkspace && typeof uiWorkspace.openSession === "function") {
          const opened = await uiWorkspace.openSession(newSessionId);
          uiOpened = opened !== false;
        }
      } catch {
        uiOpened = false;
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
          : `已创建新会话「${trimmedTitle}」（ID: ${newSessionId}），${pinned ? "已在左侧边栏置顶（Pinned）" : "可在左侧边栏工作区列表找到"}；当前环境暂不支持自动跳转，请点击左侧边栏中的「${trimmedTitle}」继续。交接文件：${resolvedHandoffFile}。${prewarmNote}${currentWindowNote}${warningsNote}${lineageNote}`;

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
