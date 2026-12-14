import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { readJsonSafe, writeJsonAtomic } from "../shared/atomic-fs.js";
import { isWithinSafeDir } from "../shared/path-safety.js";
import {
  extractMessageText,
  getOptionalService,
  isGenuineHumanMessage,
  loadSchemasteryOptional,
  resolveRootSessionId,
  safeSessionFileKey
} from "../shared/session-utils.js";

export const name = "go-guard";
export const inject = [];

export const GO_GUARD_STATES = Object.freeze({
  PLANNING: "PLANNING",
  EXECUTING: "EXECUTING"
});

const DEFAULT_SAFE_DIRS = ["_交接", ".scratch", "_backups"];
const STRICT_SAFE_DIRS = ["_交接", "_backups"];

const WRITE_TOOLS = new Set(["write", "edit", "apply_patch", "str_replace_editor"]);
const SHELL_TOOLS = new Set(["bash", "pwsh", "bash_persistent", "pwsh_persistent"]);
const TERMINAL_WRITE_TOOLS = new Set(["terminal_open", "terminal_send"]);

const PLANNING_USER_GUIDANCE =
  "请立即停止继续尝试写入或变更操作，切勿向用户机械复述“尝试写入被系统拦截”等内部提示；请改用自然、平和的大白话向用户说明当前已核查到的现状与拟定的具体改动计划，并请用户确认后回复「开工」再落盘执行。";

const STOP_PHRASES = [
  "暂停",
  "先别改",
  "先停",
  "停一下",
  "回方案态",
  "只读模式",
  "重新定方案",
  "停止修改"
];

const GO_PHRASES = [
  "开工",
  "开始执行",
  "动手",
  "按方案执行",
  "直接改",
  "可以改",
  "同意修改",
  "同意方案",
  "确认执行"
];

const HARMLESS_IDIOM_RE =
  /没问题|没毛病|没错|不错|不用客气|不客气|不用谢|不管怎样|不管了|废话不多说|未完成项|未完成|未处理|未解决|未通过|未修改|未保存/g;
const QUESTION_WORD_RE = /(?:能不能|可不可以|要不要|是否|是不是|行不行|好不好)/;
const DEFERRAL_PREFIX_RE =
  /(?:等我|等确认|待确认|确认后|确定后|之后再|以后再|稍后再|然后再|再说|再决定|之前|以前|如果|假如|倘若|要是|一旦|除非|等到|直到|先看|先查|先分析|先评估|先出方案|先定方案|后再|先别|暂不|暂时不|暂时别|还没|还未|尚未|别急|不急)/;
const STRONG_NEGATION_PREFIX_RE =
  /(?:不要|别|切勿|请勿|勿|莫|不能|不可|不可以|不得|不同意|不准|不许|不让|不叫|没让|没叫|未曾|尚未|还没|拒绝|禁止|取消|停止|暂停|无需|不必|不用)/;
const BARE_NEGATION_PREFIX_RE = /(?:未|不|没|非)\s*(?:去|直接|现在|马上|立刻|就|擅自|盲目|急着)?$/;
const NEGATION_SUFFIX_RE = /^(?:是不行|不可能|不允许|太早|还早|暂缓|先等等|先放一放|再说|吧\?|吗|呢|么)/;

const PS_MUTATORS = new Set([
  "out-file",
  "set-content",
  "add-content",
  "remove-item",
  "move-item",
  "copy-item",
  "new-item",
  "rename-item",
  "clear-content",
  "invoke-expression",
  "iex",
  "start-process",
  "tee"
]);

const SIMPLE_READONLY_COMMANDS = new Set([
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

const GIT_READONLY_SUBCOMMANDS = new Set([
  "status",
  "log",
  "diff",
  "show",
  "branch",
  "rev-parse",
  "ls-files",
  "remote"
]);

const GIT_SAFE_GLOBAL_FLAGS_NO_VAL = new Set([
  "--no-pager",
  "-p",
  "--paginate",
  "--literal-pathspecs",
  "--glob-pathspecs",
  "--noglob-pathspecs",
  "--icase-pathspecs",
  "--no-optional-locks",
  "--bare"
]);

const GIT_SAFE_GLOBAL_FLAGS_WITH_VAL = new Set([
  "-c", // uppercase -C only; handled explicitly below
  "--git-dir",
  "--work-tree"
]);

const GIT_BRANCH_MUTATING_FLAGS = new Set([
  "-d",
  "-D",
  "--delete",
  "-m",
  "-M",
  "--move",
  "-c",
  "-C",
  "--copy",
  "-f",
  "--force",
  "-u",
  "--set-upstream-to",
  "--unset-upstream",
  "--edit-description",
  "--create-reflog",
  "--track",
  "--no-track"
]);

const GIT_BRANCH_LISTING_FLAGS = new Set([
  "--list",
  "-l",
  "--contains",
  "--no-contains",
  "--merged",
  "--no-merged",
  "--points-at"
]);

const GIT_REMOTE_MUTATING_ACTIONS = new Set([
  "add",
  "rename",
  "remove",
  "rm",
  "set-head",
  "set-branches",
  "set-url",
  "prune",
  "update"
]);

const GH_ALLOWED_PAIRS = new Set([
  "auth status",
  "repo view",
  "repo list",
  "issue list",
  "pr list"
]);

const FIND_FORBIDDEN_FLAGS = new Set([
  "-exec",
  "-execdir",
  "-ok",
  "-okdir",
  "-delete",
  "-fls",
  "-fprint",
  "-fprint0",
  "-fprintf"
]);

const Schema = await loadSchemasteryOptional();
export const Config = Schema
  ? (() => {
      try {
        return Schema.object({
          mode: Schema.union(["strict", "balanced", "off"]).default("balanced"),
          safeDirs: Schema.array(String).default(DEFAULT_SAFE_DIRS),
          stateDir: Schema.string()
        });
      } catch {
        return undefined;
      }
    })()
  : undefined;

/**
 * Build standard GO_GUARD_BLOCKED tool error response.
 * @param {string} message
 */
export function buildBlockedResponse(message) {
  return {
    content: [{ type: "text", text: `Error: ${message}` }],
    isError: true,
    error: {
      message,
      info: { name: "GoGuardBlockedError", code: "GO_GUARD_BLOCKED" }
    }
  };
}

/**
 * Classify genuine human message text into PLANNING / EXECUTING / null.
 * Evaluates clause-by-clause so negated or deferred GO phrases never unlock.
 * @param {string} text
 * @returns {"PLANNING" | "EXECUTING" | null}
 */
export function classifyHumanIntent(text) {
  if (typeof text !== "string" || text.trim().length === 0) return null;

  const parts = text.split(/([。！？!?\n\r；;，,]+)/);
  let nextIntent = null;

  for (let i = 0; i < parts.length; i += 2) {
    const clause = (parts[i] ?? "").trim();
    const delim = parts[i + 1] ?? "";
    if (!clause) continue;

    if (STOP_PHRASES.some((phrase) => clause.includes(phrase))) {
      nextIntent = GO_GUARD_STATES.PLANNING;
      continue;
    }

    if (delim.includes("?") || delim.includes("？") || /[吗么呢]$/.test(clause)) {
      continue;
    }

    const cleaned = clause.replace(HARMLESS_IDIOM_RE, "");
    if (QUESTION_WORD_RE.test(cleaned)) {
      continue;
    }

    let matchedPositiveGo = false;
    for (const phrase of GO_PHRASES) {
      let searchFrom = 0;
      while (searchFrom < cleaned.length) {
        const idx = cleaned.indexOf(phrase, searchFrom);
        if (idx === -1) break;
        const prefix = cleaned.slice(0, idx);
        const suffix = cleaned.slice(idx + phrase.length);
        const blocked =
          DEFERRAL_PREFIX_RE.test(prefix) ||
          STRONG_NEGATION_PREFIX_RE.test(prefix) ||
          BARE_NEGATION_PREFIX_RE.test(prefix) ||
          NEGATION_SUFFIX_RE.test(suffix);
        if (!blocked) {
          matchedPositiveGo = true;
          break;
        }
        searchFrom = idx + phrase.length;
      }
      if (matchedPositiveGo) break;
    }

    if (matchedPositiveGo) {
      nextIntent = GO_GUARD_STATES.EXECUTING;
    }
  }

  return nextIntent;
}

/**
 * Strip matching single or double quotes around a path string.
 * @param {string} raw
 * @returns {string}
 */
function stripWrappingQuotes(raw) {
  const s = raw.trim();
  if (s.length >= 2) {
    if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
      return s.slice(1, -1).trim();
    }
  }
  return s;
}

/**
 * Parse touched file path(s) from apply_patch payload text.
 * Supports Codex `*** Update/Add/Delete File:` / `*** Move to:` headers and unified `---`/`+++` diff headers.
 * @param {string} patchText
 * @returns {string[]}
 */
export function extractPathsFromPatchText(patchText) {
  if (typeof patchText !== "string" || patchText.trim().length === 0) return [];
  const lines = patchText.split(/\r?\n/);
  const found = [];
  let inHunk = false;

  for (const line of lines) {
    const codexMatch = line.match(/^\*\*\*\s+(?:Update File|Add File|Delete File|Move to):\s*(.+)$/);
    if (codexMatch) {
      inHunk = false;
      const p = stripWrappingQuotes(codexMatch[1]);
      if (p) found.push(p);
      continue;
    }

    if (/^@@\s/.test(line) || line === "@@") {
      inHunk = true;
      continue;
    }

    if (line.startsWith("diff --git ")) {
      inHunk = false;
      continue;
    }

    if (!inHunk) {
      if (line.startsWith("--- ")) {
        const raw = stripWrappingQuotes(line.slice(4).replace(/\t.*$/, ""));
        if (raw && raw !== "/dev/null") {
          found.push(raw.startsWith("a/") ? raw.slice(2) : raw);
        }
        continue;
      }
      if (line.startsWith("+++ ")) {
        const raw = stripWrappingQuotes(line.slice(4).replace(/\t.*$/, ""));
        if (raw && raw !== "/dev/null") {
          found.push(raw.startsWith("b/") ? raw.slice(2) : raw);
        }
        continue;
      }
    }
  }

  return found;
}

/**
 * Extract all touched file path(s) from a built-in write tool's arguments.
 * Returns deduplicated list (empty list indicates fail-closed block).
 * @param {string} toolName
 * @param {unknown} rawArguments
 * @returns {string[]}
 */
export function extractTouchedPaths(toolName, rawArguments) {
  let args = rawArguments;
  let rawString = null;

  if (typeof args === "string") {
    rawString = args;
    try {
      args = JSON.parse(args);
    } catch {
      if (toolName === "apply_patch") {
        return [...new Set(extractPathsFromPatchText(rawString))];
      }
      return [];
    }
  }

  if (!args || typeof args !== "object" || Array.isArray(args)) {
    return [];
  }

  const paths = [];
  const directKeys = ["path", "file_path", "filePath", "target_file", "filename"];
  for (const key of directKeys) {
    const val = args[key];
    if (typeof val === "string" && val.trim().length > 0) {
      paths.push(val.trim());
    }
  }

  if (toolName === "apply_patch") {
    const patchText =
      args.patch ?? args.input ?? args.diff ?? args.content ?? args.text ?? args.raw ?? "";
    if (typeof patchText === "string") {
      paths.push(...extractPathsFromPatchText(patchText));
    }
  }

  return [...new Set(paths)];
}

/**
 * Structurally tokenize a shell command respecting quotes/escapes and rejecting unsafe syntax.
 * @param {string} cmd
 * @returns {{ ok: boolean, segments?: Array<Array<{ text: string, wasQuoted: boolean }>> }}
 */
function tokenizeShellSegments(cmd) {
  if (typeof cmd !== "string" || cmd.trim().length === 0) {
    return { ok: false };
  }
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(cmd)) {
    return { ok: false };
  }

  const segments = [[]];
  let quote = null;
  let curToken = "";
  let hasToken = false;
  let curQuoted = false;
  let endedWithChainOp = false;
  let sawLeadingAmpersand = false;

  const currentSegment = () => segments[segments.length - 1];

  const flushToken = () => {
    if (!hasToken) return;
    currentSegment().push({ text: curToken, wasQuoted: curQuoted });
    curToken = "";
    hasToken = false;
    curQuoted = false;
  };

  const pushChainSegment = (requirePrev) => {
    flushToken();
    if (requirePrev && currentSegment().length === 0) {
      return false;
    }
    if (currentSegment().length > 0) {
      segments.push([]);
    }
    endedWithChainOp = requirePrev;
    sawLeadingAmpersand = false;
    return true;
  };

  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];

    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        curToken += ch;
      }
      hasToken = true;
      curQuoted = true;
      continue;
    }

    if (quote === '"') {
      if (ch === '"') {
        quote = null;
        hasToken = true;
        curQuoted = true;
        continue;
      }
      if (ch === "\\") {
        if (i + 1 >= cmd.length) return { ok: false };
        const nextCh = cmd[i + 1];
        if (nextCh === '"' || nextCh === "\\" || nextCh === "$" || nextCh === "`") {
          curToken += nextCh;
          i++;
        } else {
          curToken += ch;
        }
        hasToken = true;
        curQuoted = true;
        continue;
      }
      if (ch === "$" && cmd[i + 1] === "(") return { ok: false };
      if (ch === "`") return { ok: false };
      curToken += ch;
      hasToken = true;
      curQuoted = true;
      continue;
    }

    // Unquoted top-level
    if (ch === " " || ch === "\t") {
      flushToken();
      continue;
    }

    if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && cmd[i + 1] === "\n") i++;
      if (currentSegment().length > 0 || hasToken) {
        pushChainSegment(false);
      }
      continue;
    }

    if (ch === "'") {
      quote = "'";
      hasToken = true;
      curQuoted = true;
      endedWithChainOp = false;
      continue;
    }

    if (ch === '"') {
      quote = '"';
      hasToken = true;
      curQuoted = true;
      endedWithChainOp = false;
      continue;
    }

    if (ch === "\\") {
      if (i + 1 >= cmd.length) return { ok: false };
      curToken += cmd[i + 1];
      hasToken = true;
      endedWithChainOp = false;
      i++;
      continue;
    }

    if (ch === "`") return { ok: false };
    if (ch === "$" && cmd[i + 1] === "(") return { ok: false };
    if (ch === ">") return { ok: false };
    if (ch === "<" && (cmd[i + 1] === "(" || cmd[i + 1] === ">" || cmd[i + 1] === "<")) {
      return { ok: false };
    }
    if (ch === "(" || ch === ")" || ch === "{" || ch === "}") {
      return { ok: false };
    }

    if (ch === ";") {
      if (!pushChainSegment(true)) return { ok: false };
      continue;
    }

    if (ch === "|") {
      if (cmd[i + 1] === "|") i++;
      if (!pushChainSegment(true)) return { ok: false };
      continue;
    }

    if (ch === "&") {
      if (cmd[i + 1] === "&") {
        i++;
        if (!pushChainSegment(true)) return { ok: false };
        continue;
      }
      // PowerShell call operator `&` is only allowed once at the very start of a segment.
      if (currentSegment().length === 0 && !hasToken && !sawLeadingAmpersand) {
        sawLeadingAmpersand = true;
        endedWithChainOp = false;
        continue;
      }
      if (!pushChainSegment(true)) return { ok: false };
      continue;
    }

    curToken += ch;
    hasToken = true;
    endedWithChainOp = false;
  }

  if (quote !== null) return { ok: false };
  flushToken();

  if (currentSegment().length === 0) {
    if (endedWithChainOp || sawLeadingAmpersand) return { ok: false };
    segments.pop();
  }

  if (segments.length === 0) return { ok: false };
  return { ok: true, segments };
}

/**
 * Validate `git` subcommand and flags as strictly read-only.
 * @param {string[]} args
 * @returns {boolean}
 */
function isReadOnlyGitArgs(args) {
  let idx = 0;

  while (idx < args.length) {
    const arg = args[idx];
    if (arg === "-C" || arg === "--git-dir" || arg === "--work-tree") {
      if (idx + 1 >= args.length) return false;
      idx += 2;
      continue;
    }
    if (
      arg.startsWith("-C") ||
      arg.startsWith("--git-dir=") ||
      arg.startsWith("--work-tree=")
    ) {
      idx++;
      continue;
    }
    if (GIT_SAFE_GLOBAL_FLAGS_NO_VAL.has(arg) || GIT_SAFE_GLOBAL_FLAGS_NO_VAL.has(arg.toLowerCase())) {
      idx++;
      continue;
    }
    if (arg.startsWith("-")) {
      // Reject `-c`, `--exec-path`, `--upload-pack`, unknown global flags.
      return false;
    }
    break;
  }

  if (idx >= args.length) return false;
  const sub = args[idx];
  if (!GIT_READONLY_SUBCOMMANDS.has(sub)) return false;

  const rest = args.slice(idx + 1);

  for (const a of rest) {
    if (
      a === "--ext-diff" ||
      a === "--output" ||
      a.startsWith("--output=") ||
      a.startsWith("--exec=") ||
      a.startsWith("--upload-pack=") ||
      a.startsWith("--receive-pack=")
    ) {
      return false;
    }
  }

  if (sub === "branch") {
    let hasListFlag = false;
    let hasPositional = false;
    let skipNext = false;

    for (const a of rest) {
      if (skipNext) {
        skipNext = false;
        continue;
      }
      if (GIT_BRANCH_MUTATING_FLAGS.has(a) || /^-[^-]*[dDmMcCfu]/.test(a)) return false;
      if (a.startsWith("--set-upstream-to=") || a.startsWith("--delete=") || a.startsWith("--move=") || a.startsWith("--copy=")) {
        return false;
      }
      if (a === "--contains" || a === "--no-contains" || a === "--merged" || a === "--no-merged" || a === "--points-at" || a === "--sort" || a === "--format" || a === "--abbrev") {
        if (GIT_BRANCH_LISTING_FLAGS.has(a)) hasListFlag = true;
        skipNext = true;
        continue;
      }
      if (a.startsWith("--contains=") || a.startsWith("--no-contains=") || a.startsWith("--merged=") || a.startsWith("--no-merged=") || a.startsWith("--points-at=") || a.startsWith("--list")) {
        hasListFlag = true;
        continue;
      }
      if (GIT_BRANCH_LISTING_FLAGS.has(a)) {
        hasListFlag = true;
        continue;
      }
      if (!a.startsWith("-")) {
        hasPositional = true;
      }
    }

    if (hasPositional && !hasListFlag) return false;
  }

  if (sub === "remote") {
    for (const a of rest) {
      if (a.startsWith("-")) continue;
      if (GIT_REMOTE_MUTATING_ACTIONS.has(a)) return false;
      if (a !== "show" && a !== "get-url") return false;
      break;
    }
  }

  return true;
}

/**
 * Validate a single tokenized shell segment against strict read-only allowlist.
 * @param {Array<{ text: string, wasQuoted: boolean }>} seg
 * @returns {boolean}
 */
function isReadOnlySegment(seg) {
  let i = 0;
  while (i < seg.length && !seg[i].wasQuoted && /^[A-Za-z_][A-Za-z0-9_]*=/.test(seg[i].text)) {
    i++;
  }
  if (i >= seg.length) return false;

  const cmd = seg[i].text;
  const args = seg.slice(i + 1).map((t) => t.text);

  if (!cmd || cmd.includes("/") || cmd.includes("\\")) {
    return false;
  }

  const lower = cmd.toLowerCase();
  if (PS_MUTATORS.has(lower)) {
    return false;
  }

  if (SIMPLE_READONLY_COMMANDS.has(lower)) {
    return true;
  }

  if (lower === "sort") {
    for (const a of args) {
      if (a === "-o" || a.startsWith("-o") || a === "--output" || a.startsWith("--output=")) return false;
      if (/^-[A-Za-z]+$/.test(a) && a.includes("o")) return false;
    }
    return true;
  }

  if (lower === "git") {
    return isReadOnlyGitArgs(args);
  }

  if (lower === "node") {
    return args.length === 1 && (args[0] === "-v" || args[0] === "--version");
  }

  if (lower === "python") {
    return args.length === 1 && (args[0] === "--version" || args[0] === "-V");
  }

  if (lower === "gh") {
    return args.length >= 2 && GH_ALLOWED_PAIRS.has(`${args[0]} ${args[1]}`);
  }

  if (lower === "find") {
    return !args.some((a) => FIND_FORBIDDEN_FLAGS.has(a.toLowerCase()));
  }

  if (lower === "sed") {
    for (const a of args) {
      if (a === "--in-place" || a.startsWith("--in-place=") || /^-[^-]*i/.test(a)) {
        return false;
      }
    }
    return true;
  }

  return false;
}

/**
 * Structurally determine whether a shell command is strictly read-only.
 * @param {unknown} cmd
 * @returns {boolean}
 */
export function isReadOnlyShellCommand(cmd) {
  const parsed = tokenizeShellSegments(cmd);
  if (!parsed.ok || !parsed.segments) return false;
  return parsed.segments.every(isReadOnlySegment);
}

const EVENT_READ_ERROR = Symbol("go-guard.event-read-error");

/**
 * Resolve session events list from a session object if exposed.
 * Failed element reads via `eventAt(i)` are tagged with `EVENT_READ_ERROR`
 * so sync cursors never skip past transient read errors.
 * @param {any} session
 * @returns {any[] | null}
 */
function readSessionEvents(session) {
  if (!session) return { events: null, failed: false };
  if (Array.isArray(session.events)) return { events: session.events, failed: false };
  if (Array.isArray(session.messages)) return { events: session.messages, failed: false };
  let hadReadFailure = false;
  if (typeof session.snapshotEvents === "function") {
    try {
      const list = session.snapshotEvents();
      if (Array.isArray(list)) return { events: list, failed: false };
    } catch {
      hadReadFailure = true;
    }
  }
  if (typeof session.getEvents === "function") {
    try {
      const list = session.getEvents();
      if (Array.isArray(list)) return { events: list, failed: false };
    } catch {
      hadReadFailure = true;
    }
  }
  if (Number.isInteger(session.seq) && session.seq >= 0 && typeof session.eventAt === "function") {
    const list = [];
    for (let i = 0; i < session.seq; i++) {
      try {
        list.push(session.eventAt(i));
      } catch {
        list.push(EVENT_READ_ERROR);
      }
    }
    return { events: list, failed: false };
  }
  return { events: null, failed: hadReadFailure };
}

function getSessionEvents(session) {
  return readSessionEvents(session).events;
}

/**
 * Compute a deterministic event key when available.
 * @param {any} event
 * @param {number} [index]
 * @returns {string}
 */
function computeEventKey(event, index) {
  if (event?.id !== undefined && event?.id !== null) return `id:${String(event.id)}`;
  if (event?.seq !== undefined && event?.seq !== null) return `seq:${String(event.seq)}`;
  if (event?.data?.id !== undefined && event?.data?.id !== null) {
    return `dataId:${String(event.data.id)}`;
  }
  const text = extractMessageText(event);
  const ts = event?.time ?? event?.timestamp;
  if (ts !== undefined && ts !== null) {
    return `ts:${String(ts)}:${text}`;
  }
  if (typeof index === "number") return `idx:${index}:${text}`;
  return `txt:${text}`;
}

/**
 * Apply the `dsh-go-guard` Cordis plugin.
 * @param {any} ctx
 * @param {{ mode?: "strict" | "balanced" | "off", safeDirs?: string[], stateDir?: string }} [config]
 */
export function apply(ctx, config = {}) {
  const mode =
    config?.mode === "strict" || config?.mode === "balanced" || config?.mode === "off"
      ? config.mode
      : "balanced";

  const balancedSafeDirs = Array.isArray(config?.safeDirs) ? config.safeDirs : DEFAULT_SAFE_DIRS;
  const stateDir =
    typeof config?.stateDir === "string" && config.stateDir.trim().length > 0
      ? resolve(config.stateDir.trim())
      : join(homedir(), ".dsh", "go-guard-state");

  /** @type {Map<string, Set<string>>} */
  const seenEventKeysByRoot = new Map();
  /** @type {Map<string, number>} */
  const lastSyncedIndexByRoot = new Map();
  /** @type {Map<string, string[]>} */
  const pendingEventTextsByRoot = new Map();

  const getStateFile = (rootId) => join(stateDir, `${safeSessionFileKey(rootId)}.json`);

  const markSeenKey = (rootId, key) => {
    let set = seenEventKeysByRoot.get(rootId);
    if (!set) {
      set = new Set();
      seenEventKeysByRoot.set(rootId, set);
    }
    set.add(key);
  };

  const loadRootState = (rootId) => {
    const file = getStateFile(rootId);
    const res = readJsonSafe(file, null);
    if (!res.ok) {
      // Corrupt or unreadable state: fail-safe to PLANNING in memory without overwriting disk.
      return { corrupt: true, state: GO_GUARD_STATES.PLANNING };
    }
    if (!res.existed) {
      return { corrupt: false, state: GO_GUARD_STATES.PLANNING };
    }
    const rawState = res.data?.state;
    if (rawState !== GO_GUARD_STATES.PLANNING && rawState !== GO_GUARD_STATES.EXECUTING) {
      return { corrupt: true, state: GO_GUARD_STATES.PLANNING };
    }
    return { corrupt: false, state: rawState };
  };

  const applyHumanEvent = (rootId, event, eventKey) => {
    if (!isGenuineHumanMessage(event)) return;
    const text = extractMessageText(event);
    markSeenKey(rootId, eventKey);

    const intent = classifyHumanIntent(text);
    if (!intent) return;

    const current = loadRootState(rootId);
    if (current.corrupt) {
      // Never silently overwrite corrupt state.
      return;
    }

    writeJsonAtomic(getStateFile(rootId), {
      version: 1,
      rootSessionId: rootId,
      state: intent,
      lastEventKey: eventKey,
      updatedAt: Date.now()
    });
  };

  const syncFromRootSessionEvents = (rootId, rootSession) => {
    const { events, failed } = readSessionEvents(rootSession);
    if (failed) return { ok: false };
    if (!events || events.length === 0) return { ok: true };

    const lastIdx = lastSyncedIndexByRoot.get(rootId) ?? -1;
    if (lastIdx >= events.length - 1) return { ok: true };

    const pending = pendingEventTextsByRoot.get(rootId);
    const seen = seenEventKeysByRoot.get(rootId);
    let syncedUpTo = lastIdx;
    let hadReadError = false;

    for (let i = lastIdx + 1; i < events.length; i++) {
      const ev = events[i];
      if (ev === EVENT_READ_ERROR) {
        hadReadError = true;
        break;
      }
      syncedUpTo = i;
      if (!isGenuineHumanMessage(ev)) continue;

      const hasExplicitId =
        ev?.id !== undefined ||
        ev?.seq !== undefined ||
        ev?.data?.id !== undefined ||
        ev?.time !== undefined ||
        ev?.timestamp !== undefined;
      const evKey = computeEventKey(ev, i);

      if (hasExplicitId && seen?.has(evKey)) {
        continue;
      }

      const evText = extractMessageText(ev);
      if (pending && pending.length > 0) {
        const matchIdx = pending.indexOf(evText);
        if (matchIdx !== -1) {
          pending.splice(matchIdx, 1);
          continue;
        }
      }

      applyHumanEvent(rootId, ev, evKey);
    }

    lastSyncedIndexByRoot.set(rootId, syncedUpTo);
    return { ok: !hadReadError };
  };

  ctx.on("session/event", (session, event) => {
    if (!isGenuineHumanMessage(event)) return;
    const rootId = resolveRootSessionId(ctx, session);
    if (!rootId) return;

    const sessionsSvc = getOptionalService(ctx, "sessions");
    const rootSession = sessionsSvc?.get?.(rootId) ?? (session?.id === rootId ? session : null);
    const events = getSessionEvents(rootSession);
    const idx =
      events && events.length > 0 && events[events.length - 1] === event
        ? events.length - 1
        : undefined;

    if (typeof idx === "number") {
      lastSyncedIndexByRoot.set(rootId, idx);
    } else {
      let pending = pendingEventTextsByRoot.get(rootId);
      if (!pending) {
        pending = [];
        pendingEventTextsByRoot.set(rootId, pending);
      }
      pending.push(extractMessageText(event));
      if (pending.length > 50) pending.shift();
    }

    const evKey = computeEventKey(event, idx);
    applyHumanEvent(rootId, event, evKey);
  });

  ctx.on(
    "tools/execute",
    async (exec, next) => {
      if (mode === "off") {
        return next();
      }

      const sessionsSvc = getOptionalService(ctx, "sessions");
      const agentsSvc = getOptionalService(ctx, "agents");
      const agent = exec?.agent;
      const session =
        exec?.session ??
        agent?.session ??
        (exec?.sessionId
          ? (sessionsSvc?.get?.(exec.sessionId) ?? { id: exec.sessionId })
          : agent?.id
            ? (sessionsSvc?.get?.(agent.id) ?? { id: agent.id })
            : undefined);
      const rootId = resolveRootSessionId(ctx, session, agent);

      let currentState = GO_GUARD_STATES.PLANNING;
      let rootSession = null;
      if (rootId) {
        rootSession =
          sessionsSvc?.get?.(rootId) ??
          agentsSvc?.get?.(rootId)?.session ??
          (session?.id === rootId ? session : null);
        const syncRes = syncFromRootSessionEvents(rootId, rootSession);
        currentState = syncRes.ok ? loadRootState(rootId).state : GO_GUARD_STATES.PLANNING;
      }

      if (currentState === GO_GUARD_STATES.EXECUTING) {
        return next();
      }

      const toolName = String(exec?.tool ?? exec?.name ?? exec?.toolName ?? "").trim();

      if (WRITE_TOOLS.has(toolName)) {
        const touchedPaths = extractTouchedPaths(toolName, exec?.arguments);
        if (touchedPaths.length === 0) {
          return buildBlockedResponse(
            `当前处于方案确认阶段（PLANNING/${mode}），无法确定工具 "${toolName}" 的目标写入路径，暂不执行落盘。${PLANNING_USER_GUIDANCE}`
          );
        }

        const workspaceCwd =
          exec?.cwd ??
          exec?.workspace ??
          exec?.workspaceDir ??
          session?.cwd ??
          session?.workspace ??
          session?.header?.cwd ??
          agent?.session?.header?.cwd ??
          rootSession?.cwd ??
          rootSession?.header?.cwd ??
          getOptionalService(ctx, "cwd") ??
          process.cwd();

        const allowedSafeDirs = mode === "strict" ? STRICT_SAFE_DIRS : balancedSafeDirs;
        const allSafe = touchedPaths.every((p) =>
          isWithinSafeDir(p, workspaceCwd, allowedSafeDirs)
        );

        if (!allSafe) {
          return buildBlockedResponse(
            `当前处于方案确认阶段（PLANNING/${mode}），暂不修改正式文件或非草稿目录（${touchedPaths.join(", ")}）。${PLANNING_USER_GUIDANCE}`
          );
        }

        return next();
      }

      if (SHELL_TOOLS.has(toolName)) {
        let args = exec?.arguments;
        if (typeof args === "string") {
          try {
            args = JSON.parse(args);
          } catch {
            args = null;
          }
        }
        const cmd = args?.command ?? args?.cmd ?? args?.script;
        if (!isReadOnlyShellCommand(cmd)) {
          return buildBlockedResponse(
            `当前处于方案确认阶段（PLANNING/${mode}），工具 "${toolName}" 仅允许只读查看命令，暂不执行可能产生修改的命令。${PLANNING_USER_GUIDANCE}`
          );
        }

        return next();
      }

      if (TERMINAL_WRITE_TOOLS.has(toolName)) {
        return buildBlockedResponse(
          `当前处于方案确认阶段（PLANNING/${mode}），暂不通过终端工具 "${toolName}" 创建或发送变更命令。${PLANNING_USER_GUIDANCE}`
        );
      }

      return next();
    },
    { prepend: true }
  );
}
