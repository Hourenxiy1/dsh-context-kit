/**
 * Shared human intent classifier, trusted handoff auto-execute event guard,
 * and fail-closed session event reader shared by `go-guard` and `session-handoff`.
 */

export const GO_GUARD_STATES = Object.freeze({
  PLANNING: "PLANNING",
  EXECUTING: "EXECUTING"
});

export const EVENT_READ_ERROR = Symbol("go-guard.event-read-error");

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
  "确认执行",
  "直接执行"
];

const HARMLESS_IDIOM_RE =
  /没问题|没毛病|没错|不错|不用客气|不客气|不用谢|不管怎样|不管了|废话不多说|未完成项|未完成|未处理|未解决|未通过|未修改|未保存/g;
const QUESTION_WORD_RE = /(?:能不能|可不可以|要不要|是否|是不是|行不行|好不好)/;
const DEFERRAL_PREFIX_RE =
  /(?:等我|等确认|待确认|确认后|确定后|之后再|以后再|稍后再?|然后再|再说|再决定|之前|以前|如果|假如|倘若|要是|一旦|除非|等到|直到|明天\s*再?|后天\s*再?|下周\s*再?|下次\s*再?|下轮\s*再?|晚点\s*再?|过会儿?\s*再?|一会儿?\s*再?|先看|先查|先分析|先评估|先出方案|先定方案|后再|先别|暂不|暂时不|暂时别|还没|还未|尚未|别急|不急)/;
const STRONG_NEGATION_PREFIX_RE =
  /(?:不要|别|切勿|请勿|勿|莫|不能|不可|不可以|不得|不同意|不准|不许|不让|不叫|没让|没叫|未曾|尚未|还没|拒绝|禁止|取消|停止|暂停|无需|不必|不用)/;
const BARE_NEGATION_PREFIX_RE = /(?:未|不|没|非)\s*(?:去|再|直接|现在|马上|立刻|就|擅自|盲目|急着)?$/;
const NEGATION_SUFFIX_RE = /^(?:是不行|不可能|不允许|太早|还早|暂缓|先等等|先放一放|再说|吧\?|吗|呢|么)/;

const STANDBY_OR_READONLY_RE =
  /(?:待命|只读|预热|仅读|仅查看|别动|不动|别改|不改|暂缓|先等等|先停|暂停)/;
const STANDBY_CANCEL_RE =
  /(?:只读待命|保持只读|保持待命|改成只读|改为只读|切回只读|切到只读|先只读|先待命|仅待命|仅预热|先热切)/;
const CONTINUATION_RE = /(?:继续|接着|直接干|直接做)/g;
const HANDOFF_TRIGGER_RE = /(?:热切|换窗|换个窗|新窗|开新窗|切窗|切到新窗)/g;
const STAY_IN_WINDOW_RE = /(?:留在本窗|留在当前窗|就在本窗|就在当前窗|本窗直接|当前窗直接|本对话直接)/;
const NEGATED_HANDOFF_PREFIX_RE =
  /(?:不用|不必|无需|别|不要|切勿|请勿|勿|莫|不能|不可|不可以|不准|不许|停止|取消|先别|暂不|暂时不|暂时别)\s*(?:去|再|进行|执行)?$/;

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

    const standbyMatch = STANDBY_CANCEL_RE.exec(cleaned);
    if (standbyMatch) {
      const standbyPrefix = cleaned.slice(0, standbyMatch.index);
      if (
        !STRONG_NEGATION_PREFIX_RE.test(standbyPrefix) &&
        !BARE_NEGATION_PREFIX_RE.test(standbyPrefix)
      ) {
        nextIntent = GO_GUARD_STATES.PLANNING;
        continue;
      }
    }

    let sawGoPhraseInClause = false;
    let matchedPositiveGo = false;
    for (const phrase of GO_PHRASES) {
      let searchFrom = 0;
      while (searchFrom < cleaned.length) {
        const idx = cleaned.indexOf(phrase, searchFrom);
        if (idx === -1) break;
        sawGoPhraseInClause = true;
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
    } else if (sawGoPhraseInClause && nextIntent === GO_GUARD_STATES.EXECUTING) {
      // Later negated/deferred GO phrase in the same message cancels earlier positive GO.
      nextIntent = null;
    }
  }

  return nextIntent;
}

/**
 * Determine whether a human message clearly requests continuing an already-EXECUTING task
 * in the newly handed-off window (Rule B), failing closed on any question/negation/standby signal.
 * @param {string} text
 * @returns {boolean}
 */
export function isHandoffContinuationMessage(text) {
  if (typeof text !== "string" || text.trim().length === 0) return false;
  if (STOP_PHRASES.some((phrase) => text.includes(phrase))) return false;

  const parts = text.split(/([。！？!?\n\r；;，,]+)/);
  let matchedContinuation = false;

  for (let i = 0; i < parts.length; i += 2) {
    const clause = (parts[i] ?? "").trim();
    const delim = parts[i + 1] ?? "";
    if (!clause) continue;

    if (delim.includes("?") || delim.includes("？") || /[吗么呢]$/.test(clause)) {
      return false;
    }

    const cleaned = clause.replace(HARMLESS_IDIOM_RE, "");
    if (
      QUESTION_WORD_RE.test(cleaned) ||
      STANDBY_OR_READONLY_RE.test(cleaned) ||
      STRONG_NEGATION_PREFIX_RE.test(cleaned) ||
      DEFERRAL_PREFIX_RE.test(cleaned)
    ) {
      return false;
    }

    const re = new RegExp(CONTINUATION_RE.source, "g");
    let match;
    while ((match = re.exec(cleaned)) !== null) {
      const prefix = cleaned.slice(0, match.index);
      const suffix = cleaned.slice(match.index + match[0].length);
      if (BARE_NEGATION_PREFIX_RE.test(prefix) || NEGATION_SUFFIX_RE.test(suffix)) {
        return false;
      }
      matchedContinuation = true;
    }
  }

  return matchedContinuation;
}

/**
 * Analyze clause-by-clause handoff vs stay-in-current-window intent signals.
 * @param {string} text
 * @returns {{ hasPositiveHandoff: boolean, explicitStay: boolean }}
 */
function analyzeHandoffTriggerFlags(text) {
  if (typeof text !== "string" || text.trim().length === 0) {
    return { hasPositiveHandoff: false, explicitStay: false };
  }

  const parts = text.split(/([。！？!?\n\r；;，,]+)/);
  let hasPositiveHandoff = false;
  let explicitStay = false;

  for (let i = 0; i < parts.length; i += 2) {
    const clause = (parts[i] ?? "").trim();
    const delim = parts[i + 1] ?? "";
    if (!clause) continue;

    if (delim.includes("?") || delim.includes("？") || /[吗么呢]$/.test(clause)) {
      continue;
    }

    const cleaned = clause.replace(HARMLESS_IDIOM_RE, "");
    if (QUESTION_WORD_RE.test(cleaned)) {
      continue;
    }

    const stayMatch = STAY_IN_WINDOW_RE.exec(cleaned);
    let stayMatchedInClause = false;
    if (stayMatch) {
      const stayPrefix = cleaned.slice(0, stayMatch.index);
      if (!STRONG_NEGATION_PREFIX_RE.test(stayPrefix) && !BARE_NEGATION_PREFIX_RE.test(stayPrefix)) {
        hasPositiveHandoff = false;
        explicitStay = true;
        stayMatchedInClause = true;
      }
    }

    const re = new RegExp(HANDOFF_TRIGGER_RE.source, "g");
    let sawExplicitCancel = false;
    let matchedPositiveInClause = false;
    let match;
    while ((match = re.exec(cleaned)) !== null) {
      const prefix = cleaned.slice(0, match.index);
      const suffix = cleaned.slice(match.index + match[0].length);
      const negated =
        NEGATED_HANDOFF_PREFIX_RE.test(prefix) ||
        BARE_NEGATION_PREFIX_RE.test(prefix) ||
        NEGATION_SUFFIX_RE.test(suffix);
      if (negated) {
        sawExplicitCancel = true;
        continue;
      }
      if (!DEFERRAL_PREFIX_RE.test(prefix) && !STRONG_NEGATION_PREFIX_RE.test(prefix)) {
        matchedPositiveInClause = true;
        break;
      }
    }

    if (matchedPositiveInClause && !stayMatchedInClause) {
      hasPositiveHandoff = true;
      explicitStay = false;
    } else if (sawExplicitCancel) {
      hasPositiveHandoff = false;
      explicitStay = true;
    }
  }

  return { hasPositiveHandoff, explicitStay };
}

/**
 * Determine whether a human message explicitly requests handing off / switching to a new window,
 * respecting clause-level negations, deferrals, questions, and explicit "stay in current window" overrides.
 * @param {string} text
 * @returns {boolean}
 */
export function hasPositiveHandoffTrigger(text) {
  return analyzeHandoffTriggerFlags(text).hasPositiveHandoff;
}

/**
 * Determine whether a human message explicitly rejects handoff or requests staying in the current window.
 * @param {string} text
 * @returns {boolean}
 */
export function hasExplicitStayInCurrentWindow(text) {
  return analyzeHandoffTriggerFlags(text).explicitStay;
}

/**
 * Determine whether a human message is an explicit "handoff and auto-execute in new window"
 * instruction (e.g. "热切开工", "热切新窗开工", "换窗直接执行"), which MUST authorize the
 * newly created window while keeping the current window locked in PLANNING.
 * @param {string} text
 * @returns {boolean}
 */
export function isHandoffAutoExecuteRequest(text) {
  if (classifyHumanIntent(text) !== GO_GUARD_STATES.EXECUTING) return false;
  const { hasPositiveHandoff, explicitStay } = analyzeHandoffTriggerFlags(text);
  return hasPositiveHandoff && !explicitStay;
}

const STANDALONE_CONFIRM_RE =
  /^(?:开工|开始执行|动手|按方案执行|按此执行|直接执行|确认执行|直接干|直接改|继续|继续干|继续执行|继续跑|接着|接着干|接着做)(?:吧|啊|呀|了)?$/;

/**
 * Determine whether a human message expresses intent to continue current execution
 * (e.g. "继续", "继续干", "继续执行", "继续跑", "接着干"), failing closed on questions,
 * negations, deferrals, standby/readonly cues, or handoff triggers.
 * @param {string} text
 * @returns {boolean}
 */
export function isContinueExecutionIntent(text) {
  if (typeof text !== "string" || text.trim().length === 0) return false;
  if (STOP_PHRASES.some((phrase) => text.includes(phrase))) return false;
  if (hasPositiveHandoffTrigger(text)) return false;

  const parts = text.split(/([。！？!?\n\r；;，,]+)/);
  let matchedContinuation = false;

  for (let i = 0; i < parts.length; i += 2) {
    const clause = (parts[i] ?? "").trim();
    const delim = parts[i + 1] ?? "";
    if (!clause) continue;

    if (delim.includes("?") || delim.includes("？") || /[吗么呢]$/.test(clause)) {
      return false;
    }

    const cleaned = clause.replace(HARMLESS_IDIOM_RE, "");
    if (
      QUESTION_WORD_RE.test(cleaned) ||
      STANDBY_OR_READONLY_RE.test(cleaned) ||
      STRONG_NEGATION_PREFIX_RE.test(cleaned) ||
      DEFERRAL_PREFIX_RE.test(cleaned)
    ) {
      return false;
    }

    const re = new RegExp(CONTINUATION_RE.source, "g");
    let match;
    while ((match = re.exec(cleaned)) !== null) {
      const prefix = cleaned.slice(0, match.index);
      const suffix = cleaned.slice(match.index + match[0].length);
      if (BARE_NEGATION_PREFIX_RE.test(prefix) || NEGATION_SUFFIX_RE.test(suffix)) {
        return false;
      }
      matchedContinuation = true;
    }
  }

  return matchedContinuation;
}

/**
 * Determine whether a human message is solely a standalone execution confirmation
 * (e.g. "开工", "开始执行", "动手吧", "继续干"), strictly excluding handoff triggers
 * like "热切开工", questions, negations, deferrals, standby cues, and extra instructions.
 * @param {string} text
 * @returns {boolean}
 */
export function isStandaloneExecutionConfirm(text) {
  if (typeof text !== "string" || text.trim().length === 0) return false;
  if (/[?？]/.test(text)) return false;
  if (STOP_PHRASES.some((phrase) => text.includes(phrase))) return false;
  if (hasPositiveHandoffTrigger(text)) return false;

  const cleaned = text.replace(HARMLESS_IDIOM_RE, "");
  if (
    QUESTION_WORD_RE.test(cleaned) ||
    STANDBY_OR_READONLY_RE.test(cleaned) ||
    STRONG_NEGATION_PREFIX_RE.test(cleaned) ||
    DEFERRAL_PREFIX_RE.test(cleaned)
  ) {
    return false;
  }

  const stripped = text
    .trim()
    .replace(/^[。！!，,、~～·.\s]+|[。！!，,、~～·.\s]+$/g, "");
  if (!stripped) return false;

  return STANDALONE_CONFIRM_RE.test(stripped);
}

/**
 * Verify that an event is a server-signed trusted `session-handoff` auto-execute notice.
 * @param {any} event
 * @returns {boolean}
 */
export function isTrustedHandoffAutoExecuteEvent(event) {
  if (!event || event.type !== "user/message") return false;
  const src = event.data?.source;
  if (!src || typeof src !== "object" || Array.isArray(src)) return false;
  if (src.kind !== "session-handoff" || src.form !== "notice" || src.autoExecute !== true) {
    return false;
  }
  if (typeof src.parentSessionId !== "string" || typeof src.authorizedByParentSessionId !== "string") {
    return false;
  }
  const parentId = src.parentSessionId.trim();
  if (parentId.length === 0) return false;
  return src.parentSessionId === src.authorizedByParentSessionId;
}

/**
 * Resolve session events list from a session object if exposed.
 * Failed element reads via `eventAt(i)` are tagged with `EVENT_READ_ERROR`
 * and property/method throws set `failed: true` so callers never skip transient read errors.
 * @param {any} session
 * @returns {{ events: any[] | null, failed: boolean }}
 */
export function readSessionEvents(session) {
  if (!session) return { events: null, failed: false };
  let hadReadFailure = false;

  try {
    if (Array.isArray(session.events)) return { events: session.events, failed: false };
  } catch {
    hadReadFailure = true;
  }

  try {
    if (Array.isArray(session.messages)) return { events: session.messages, failed: false };
  } catch {
    hadReadFailure = true;
  }

  try {
    if (typeof session.snapshotEvents === "function") {
      const list = session.snapshotEvents();
      if (Array.isArray(list)) return { events: list, failed: false };
    }
  } catch {
    hadReadFailure = true;
  }

  try {
    if (typeof session.getEvents === "function") {
      const list = session.getEvents();
      if (Array.isArray(list)) return { events: list, failed: false };
    }
  } catch {
    hadReadFailure = true;
  }

  try {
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
  } catch {
    hadReadFailure = true;
  }

  return { events: null, failed: hadReadFailure };
}
