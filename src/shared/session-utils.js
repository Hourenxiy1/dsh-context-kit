/**
 * Session & DSH optional module helpers shared across plugins and offline tests.
 */

const OFFICIAL_COMPACT_KIND = "compact-checkpoint";
const LIVE_COMPACT_KIND = "spine-checkpoint";
const MAX_PARENT_HOPS = 16;

/**
 * Safely read an optional Cordis service (or context property) without triggering
 * strict Proxy `cannot get property "<name>" without inject` errors.
 * Prefers `ctx.get(serviceName)` and falls back to guarded `ctx[serviceName]` for test mocks.
 * @param {any} ctx
 * @param {string} serviceName
 * @returns {any}
 */
export function getOptionalService(ctx, serviceName) {
  if (!ctx || (typeof ctx !== "object" && typeof ctx !== "function")) return undefined;
  if (typeof serviceName !== "string" || serviceName.length === 0) return undefined;
  try {
    if (typeof ctx.get === "function") {
      const svc = ctx.get(serviceName);
      if (svc !== undefined) return svc;
    }
  } catch {
    // Fall through to guarded property access.
  }
  try {
    return ctx[serviceName];
  } catch {
    return undefined;
  }
}

/**
 * Sanitize a session ID for safe filename usage.
 * @param {string | undefined | null} sessionId
 * @returns {string}
 */
export function safeSessionFileKey(sessionId) {
  const raw = typeof sessionId === "string" && sessionId.length > 0 ? sessionId : "default";
  return raw.replace(/[^a-zA-Z0-9_-]/g, "_");
}

/**
 * Detect whether a session/agent belongs to a spawned or forked subagent.
 * @param {any} ctx
 * @param {any} session
 * @param {any} [agent]
 * @returns {boolean}
 */
export function isSubagentSession(ctx, session, agent) {
  const header = session?.header;
  if (!header && !agent) return false;
  if (header?.origin === "subagent") return true;
  const parentId = header?.parentSession;
  if (typeof parentId === "string" && parentId.length > 0) return true;

  const agentsSvc = getOptionalService(ctx, "agents");
  if (agentsSvc && typeof agentsSvc.isOwnedBy === "function" && agent?.id && typeof parentId === "string") {
    const parentAgent = agentsSvc.get?.(parentId);
    if (parentAgent && agentsSvc.isOwnedBy(agent.id, parentAgent)) return true;
  }
  return false;
}

/**
 * Walk parentSession chain up to MAX_PARENT_HOPS with cycle detection to resolve root session ID.
 * @param {any} ctx
 * @param {any} session
 * @param {any} [agent]
 * @returns {string | undefined}
 */
export function resolveRootSessionId(ctx, session, agent) {
  let curSession = session ?? agent?.session;
  let curId = curSession?.id ?? agent?.id;
  if (typeof curId !== "string" || curId.length === 0) return undefined;

  const visited = new Set([curId]);
  const sessionsSvc = getOptionalService(ctx, "sessions");
  const agentsSvc = getOptionalService(ctx, "agents");

  for (let hop = 0; hop < MAX_PARENT_HOPS; hop++) {
    const parentId = curSession?.header?.parentSession;
    if (typeof parentId !== "string" || parentId.length === 0) break;
    if (visited.has(parentId)) break;
    visited.add(parentId);
    curId = parentId;

    const nextSession =
      sessionsSvc?.get?.(parentId) ??
      agentsSvc?.get?.(parentId)?.session ??
      null;
    if (!nextSession) break;
    curSession = nextSession;
  }

  return curId;
}

/**
 * Distinguish genuine human user messages (`source.kind === "user"`) from
 * system/agent instructions, runtime snapshots, compaction checkpoints, and plugin notices.
 * @param {any} event
 * @returns {boolean}
 */
export function isGenuineHumanMessage(event) {
  if (!event || event.type !== "user/message") return false;
  const src = event.data?.source;
  if (!src || typeof src !== "object") return false;
  if (src.kind !== "user") return false;
  if (src.form === "notice") return false;
  return true;
}

/**
 * Extract plain text from a session event (`user/message` or `assistant/message`).
 * @param {any} event
 * @returns {string}
 */
export function extractMessageText(event) {
  if (!event || !event.data) return "";
  const raw = event.data.content ?? event.data.message?.content;
  if (typeof raw === "string") return raw;
  if (!Array.isArray(raw)) return "";
  const parts = [];
  for (const block of raw) {
    if (block && block.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    }
  }
  return parts.join("\n");
}

/**
 * Load `@deepseek-ai/dsh-llm` if running inside DSH, or return null in standalone Node tests.
 * @returns {Promise<any | null>}
 */
export async function loadDshLlmOptional() {
  try {
    return await import("@deepseek-ai/dsh-llm");
  } catch {
    return null;
  }
}

/**
 * Load `@deepseek-ai/dsh-tools` if running inside DSH, or return null in standalone Node tests.
 * @returns {Promise<any | null>}
 */
export async function loadDshToolsOptional() {
  try {
    return await import("@deepseek-ai/dsh-tools");
  } catch {
    return null;
  }
}

/**
 * Load `@deepseek-ai/dsh-agent` if running inside DSH, or return null in standalone Node tests.
 * @returns {Promise<any | null>}
 */
export async function loadDshAgentOptional() {
  try {
    return await import("@deepseek-ai/dsh-agent");
  } catch {
    return null;
  }
}

/**
 * Load `@deepseek-ai/schemastery` if running inside DSH, or return null in standalone Node tests.
 * @returns {Promise<any | null>}
 */
export async function loadSchemasteryOptional() {
  try {
    const mod = await import("@deepseek-ai/schemastery");
    return mod?.default ?? mod;
  } catch {
    return null;
  }
}

/**
 * Fallback createUserMessage compatible with DSH event shape when @deepseek-ai/dsh-llm is absent in tests.
 * @param {{ content: Array<{ type: string, text?: string }>, source?: Record<string, unknown> }} opts
 */
export function fallbackCreateUserMessage({ content, source }) {
  return {
    role: "user",
    content,
    ...(source !== undefined ? { source } : {})
  };
}
