window.__ModuleLoader__.load({
  id: "dsh-context-kit",
  factory(require) {
    const React = require("react");
    const h = React.createElement;
    let ReactDOM = null;
    try {
      ReactDOM = require("react-dom");
    } catch {
      ReactDOM = null;
    }

    const NS = "dshContextKit";
    const STYLE_ID = "dsh-context-kit/header-back-button.css";
    const MAX_AUTO_JUMP_AGE_MS = 60_000;
    const MAX_CLOCK_SKEW_MS = 5_000;
    const MAX_CONSUMED_RECORDS = 200;
    const MAX_HANDOFF_CHILDREN = 30;
    const EMPTY_CHILDREN = Object.freeze([]);
    const EMPTY_ARCHIVED_SET = new Set();

    const HEADER_BUTTON_CSS = [
      ".dsh-ck-back-btn,.dsh-ck-next-btn{",
      "display:inline-flex;align-items:center;gap:4px;",
      "min-height:26px;padding:2px 8px;",
      "border:.5px solid var(--dsw-alias-border-l4,rgba(128,128,128,.28));",
      "border-radius:var(--dsw-radius-sm,6px);",
      "background:transparent;color:var(--dsw-alias-label-tertiary,#6b7280);",
      "font-size:12px;line-height:18px;font-weight:500;",
      "cursor:pointer;white-space:nowrap;flex:none;",
      "-webkit-app-region:no-drag;transition:background-color .15s ease,color .15s ease;",
      "}",
      ".dsh-ck-back-btn:focus-visible,.dsh-ck-next-btn:focus-visible{",
      "outline:1.5px solid var(--dsw-alias-border-l4,rgba(128,128,128,.45));",
      "outline-offset:1px;color:var(--dsw-alias-label-primary,#111827);",
      "}",
      "@media (hover:hover){.dsh-ck-back-btn:not(:disabled):hover,.dsh-ck-next-btn:not(:disabled):hover{",
      "color:var(--dsw-alias-label-primary,#111827);",
      "background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.1));",
      "}}",
      ".dsh-ck-back-btn:disabled,.dsh-ck-next-btn:disabled{opacity:.48;cursor:not-allowed;}",
      ".dsh-ck-back-btn svg,.dsh-ck-next-btn svg{flex:none;display:block;}",
      ".dsh-ck-next-wrap{display:inline-flex;align-items:center;position:relative;flex:none;-webkit-app-region:no-drag;}",
      ".dsh-ck-next-btn[aria-expanded=\"true\"]{",
      "color:var(--dsw-alias-label-primary,#111827);",
      "background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.12));",
      "}",
      ".dsh-ck-next-chevron{transition:transform .12s ease;}",
      ".dsh-ck-next-chevron-open{transform:rotate(180deg);}",
      ".dsh-ck-menu{",
      "position:fixed;z-index:1000;box-sizing:border-box;",
      "min-width:220px;max-width:min(360px,calc(100vw - 24px));",
      "max-height:min(360px,calc(100vh - 96px));overflow-y:auto;",
      "padding:4px;margin:0;display:flex;flex-direction:column;gap:2px;",
      "background:var(--dsw-alias-bg-layer-1,var(--dsw-alias-bg-base,#ffffff));",
      "color:var(--dsw-alias-label-primary,#111827);",
      "border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.25));",
      "border-radius:var(--dsw-radius-md,8px);",
      "box-shadow:var(--dsw-elevation-prominent,0 8px 24px rgba(0,0,0,.18));",
      "-webkit-app-region:no-drag;",
      "}",
      ".dsh-ck-menu-header{",
      "padding:4px 8px;font-size:11px;line-height:16px;font-weight:500;",
      "color:var(--dsw-alias-label-caption,#9ca3af);user-select:none;",
      "}",
      ".dsh-ck-menu-item{",
      "display:flex;align-items:center;justify-content:space-between;gap:8px;",
      "width:100%;padding:6px 8px;border:0;text-align:left;",
      "border-radius:var(--dsw-radius-sm,6px);",
      "background:transparent;color:var(--dsw-alias-label-primary,#111827);",
      "font-size:12px;line-height:18px;cursor:pointer;",
      "}",
      "@media (hover:hover){.dsh-ck-menu-item:not(:disabled):hover{",
      "background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.1));",
      "}}",
      ".dsh-ck-menu-item:focus-visible{",
      "outline:1.5px solid var(--dsw-alias-border-l4,rgba(128,128,128,.45));outline-offset:-1px;",
      "background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.1));",
      "}",
      ".dsh-ck-menu-item:disabled{opacity:.5;cursor:not-allowed;color:var(--dsw-alias-label-tertiary,#6b7280);}",
      ".dsh-ck-menu-title{min-width:0;flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}",
      ".dsh-ck-menu-meta{display:inline-flex;align-items:center;gap:4px;flex:none;}",
      ".dsh-ck-menu-badge{",
      "display:inline-flex;align-items:center;padding:0 5px;height:18px;",
      "border-radius:var(--dsw-radius-xs,4px);font-size:10px;line-height:16px;font-weight:500;",
      "background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.12));",
      "color:var(--dsw-alias-label-secondary,#4b5563);",
      "}",
      ".dsh-ck-menu-badge-dispatch{",
      "color:var(--dsw-alias-label-primary-bluish,#2563eb);",
      "background:var(--dsw-alias-interactive-bg-hover-accent,rgba(37,99,235,.12));",
      "}",
      ".dsh-ck-menu-badge-status{color:var(--dsw-alias-label-caption,#9ca3af);}"
    ].join("");

    const zh = {
      backToParent: "上一窗口",
      backToParentTitle: "返回上一窗口：",
      backToParentFallback: "返回上一窗口",
      backToParentArchived: "上一窗口已归档，请先在归档列表恢复",
      backToParentUnavailable: "上一窗口已不存在或已被删除",
      nextWindow: "下一窗口",
      nextWindowTitle: "前往下一窗口：",
      nextWindowFallback: "前往下一窗口",
      nextWindowMenuTitle: "选择要跳转的下一窗口",
      nextWindowArchived: "该窗口已归档，请先在归档列表恢复",
      nextWindowUnavailable: "该窗口已不存在或已被删除",
      nextWindowArchivedTag: "已归档",
      nextWindowUnavailableTag: "已删除",
      modeHandoff: "热切",
      modeDispatch: "派单",
      untitledSession: "未命名窗口"
    };

    const en = {
      backToParent: "Previous",
      backToParentTitle: "Back to previous session: ",
      backToParentFallback: "Back to previous session",
      backToParentArchived: "Previous session is archived; unarchive it first",
      backToParentUnavailable: "Previous session is no longer available",
      nextWindow: "Next",
      nextWindowTitle: "Go to next session: ",
      nextWindowFallback: "Go to next session",
      nextWindowMenuTitle: "Choose next session",
      nextWindowArchived: "Session is archived; unarchive it first",
      nextWindowUnavailable: "Session is no longer available",
      nextWindowArchivedTag: "Archived",
      nextWindowUnavailableTag: "Deleted",
      modeHandoff: "Handoff",
      modeDispatch: "Dispatch",
      untitledSession: "Untitled session"
    };

    function recordConsumed(set, key) {
      if (set.size >= MAX_CONSUMED_RECORDS) {
        const oldest = set.values().next().value;
        if (oldest !== undefined) set.delete(oldest);
      }
      set.add(key);
    }

    function normalizeHandoffMeta(raw) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
      const parentId = typeof raw.parentSessionId === "string" ? raw.parentSessionId.trim() : "";
      if (!parentId) return null;
      const parentTitle =
        typeof raw.parentTitle === "string" && raw.parentTitle.trim().length > 0
          ? raw.parentTitle.trim()
          : "";
      return {
        parentSessionId: parentId,
        ...(parentTitle ? { parentTitle } : {})
      };
    }

    function extractParentFromEventSource(eventSource) {
      if (!eventSource || typeof eventSource.getSnapshot !== "function") return null;
      let snap;
      try {
        snap = eventSource.getSnapshot();
      } catch {
        return null;
      }
      const entries = snap && Array.isArray(snap.entries) ? snap.entries : [];
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i];
        const ev = entry && typeof entry === "object" ? (entry.event ?? entry) : null;
        if (!ev || ev.type !== "user/message") continue;
        const src = ev.data && ev.data.source;
        if (!src || typeof src !== "object" || src.kind !== "session-handoff") continue;
        const normalized = normalizeHandoffMeta(src);
        if (normalized) return normalized;
      }
      return null;
    }

    function normalizeHandoffChildren(raw) {
      if (!Array.isArray(raw) || raw.length === 0) return EMPTY_CHILDREN;
      const deduped = [];
      const idxMap = new Map();
      for (let i = 0; i < raw.length; i++) {
        const item = raw[i];
        if (!item || typeof item !== "object" || Array.isArray(item)) continue;
        const sid = typeof item.sessionId === "string" ? item.sessionId.trim() : "";
        if (!sid) continue;
        const title =
          typeof item.title === "string" && item.title.trim().length > 0
            ? item.title.trim()
            : "";
        const mode = item.mode === "handoff" || item.mode === "dispatch" ? item.mode : "";
        const time =
          typeof item.time === "number" && Number.isFinite(item.time) && item.time >= 0
            ? item.time
            : undefined;
        const prevIdx = idxMap.get(sid);
        const prev = prevIdx !== undefined ? deduped[prevIdx] : null;
        if (prevIdx !== undefined) {
          deduped[prevIdx] = null;
        }
        idxMap.set(sid, deduped.length);
        deduped.push({
          sessionId: sid,
          title: title || prev?.title || "",
          mode: mode || prev?.mode || "",
          time: time !== undefined ? time : prev?.time
        });
      }
      const compacted = deduped.filter((item) => item !== null);
      if (compacted.length === 0) return EMPTY_CHILDREN;
      return compacted.length > MAX_HANDOFF_CHILDREN
        ? compacted.slice(-MAX_HANDOFF_CHILDREN)
        : compacted;
    }

    function extractChildrenFromEventSource(eventSource) {
      if (!eventSource || typeof eventSource.getSnapshot !== "function") return EMPTY_CHILDREN;
      let snap;
      try {
        snap = eventSource.getSnapshot();
      } catch {
        return EMPTY_CHILDREN;
      }
      const entries = snap && Array.isArray(snap.entries) ? snap.entries : [];
      if (entries.length === 0) return EMPTY_CHILDREN;

      const collected = [];
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i];
        if (!entry || typeof entry !== "object" || entry.type === "transient") continue;
        const ev = entry.event ?? entry;
        if (!ev || ev.type !== "tool/result") continue;
        if (ev.data?.message?.isError === true) continue;
        const meta = ev.data?.meta;
        if (!meta || typeof meta !== "object" || Array.isArray(meta)) continue;
        if (meta.kind !== "dsh-context-kit/handoff" || meta.status !== "ok") continue;
        const sid = typeof meta.newSessionId === "string" ? meta.newSessionId.trim() : "";
        if (!sid) continue;
        collected.push({
          sessionId: sid,
          title: typeof meta.title === "string" ? meta.title.trim() : "",
          mode: meta.mode === "handoff" || meta.mode === "dispatch" ? meta.mode : "",
          time:
            typeof ev.time === "number" && Number.isFinite(ev.time) && ev.time >= 0
              ? ev.time
              : undefined
        });
      }
      return normalizeHandoffChildren(collected);
    }

    function areChildrenListsEqual(a, b) {
      if (a === b) return true;
      if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
      for (let i = 0; i < a.length; i++) {
        if (
          a[i].sessionId !== b[i].sessionId ||
          a[i].title !== b[i].title ||
          a[i].mode !== b[i].mode ||
          a[i].time !== b[i].time
        ) {
          return false;
        }
      }
      return true;
    }

    function areStringSetsEqual(a, b) {
      if (a === b) return true;
      if (!a || !b || a.size !== b.size) return false;
      for (const item of a) {
        if (!b.has(item)) return false;
      }
      return true;
    }

    function getOptionalWorkspacesList(ctx) {
      let workspaces = null;
      try {
        if (typeof ctx.get === "function") {
          workspaces = ctx.get("workspaces");
        }
      } catch {
        workspaces = null;
      }
      if (!workspaces) {
        try {
          workspaces = ctx.workspaces ?? null;
        } catch {
          workspaces = null;
        }
      }
      const list = workspaces && workspaces.list;
      if (!list || typeof list.getSnapshot !== "function") return null;
      return list;
    }

    function setupAutoJump(ctx) {
      let disposed = false;
      const consumedCallIds = new Set();
      const consumedTargets = new Set();
      let attachedSessionId = null;
      let attachedSource = null;
      let stopEventSub = null;

      function getActiveSessionId() {
        try {
          const sel = ctx.uiWorkspace?.selection?.getSnapshot?.();
          const sid = sel && typeof sel.sessionId === "string" ? sel.sessionId.trim() : "";
          return sid || null;
        } catch {
          return null;
        }
      }

      function handleEventSourceUpdate(sessionId, eventSource) {
        if (disposed) return;
        let snap;
        try {
          snap = eventSource?.getSnapshot?.();
        } catch {
          return;
        }
        if (!snap || snap.change?.kind !== "append" || !Array.isArray(snap.change.entries)) {
          return;
        }
        if (getActiveSessionId() !== sessionId) {
          return;
        }

        const now = Date.now();
        const entries = snap.change.entries;
        for (let i = 0; i < entries.length; i++) {
          const entry = entries[i];
          if (!entry || entry.type === "transient") continue;
          const ev = entry.event ?? entry;
          if (!ev || ev.type !== "tool/result") continue;
          if (ev.data?.message?.isError === true) continue;

          const meta = ev.data?.meta;
          if (!meta || typeof meta !== "object") continue;
          if (
            meta.kind !== "dsh-context-kit/handoff" ||
            meta.status !== "ok" ||
            (meta.mode !== "handoff" && meta.mode !== "dispatch") ||
            meta.autoSwitch !== true
          ) {
            continue;
          }

          const targetId = typeof meta.newSessionId === "string" ? meta.newSessionId.trim() : "";
          if (!targetId || targetId === sessionId) continue;

          if (typeof ev.time !== "number" || !Number.isFinite(ev.time)) continue;
          const ageMs = now - ev.time;
          if (ageMs < -MAX_CLOCK_SKEW_MS || ageMs > MAX_AUTO_JUMP_AGE_MS) continue;

          const rawToolCallId =
            typeof ev.data?.message?.toolCallId === "string" && ev.data.message.toolCallId.trim()
              ? ev.data.message.toolCallId.trim()
              : typeof ev.data?.message?.source?.callId === "string" && ev.data.message.source.callId.trim()
                ? ev.data.message.source.callId.trim()
                : ev.seq !== undefined && ev.seq !== null
                  ? "seq:" + String(ev.seq)
                  : "";
          if (!rawToolCallId) continue;
          const dedupKey = sessionId + "\0" + rawToolCallId;
          if (consumedCallIds.has(dedupKey) || consumedTargets.has(targetId)) continue;

          recordConsumed(consumedCallIds, dedupKey);
          recordConsumed(consumedTargets, targetId);

          queueMicrotask(() => {
            if (disposed || getActiveSessionId() !== sessionId) return;
            try {
              const res = ctx.uiWorkspace?.openSession?.(targetId);
              if (res && typeof res.catch === "function") {
                res.catch(() => {});
              }
            } catch {
              // Best-effort UI jump; user still has sidebar link.
            }
          });
        }
      }

      let stopSelectionSub = null;
      let stopListSub = null;

      function disposeAll() {
        disposed = true;
        if (stopEventSub) {
          try {
            stopEventSub();
          } catch {
            // Ignore cleanup errors.
          }
          stopEventSub = null;
        }
        if (stopSelectionSub) {
          try {
            stopSelectionSub();
          } catch {
            // Ignore cleanup errors.
          }
          stopSelectionSub = null;
        }
        if (stopListSub) {
          try {
            stopListSub();
          } catch {
            // Ignore cleanup errors.
          }
          stopListSub = null;
        }
      }

      function syncActiveBinding() {
        if (disposed) return;
        const activeId = getActiveSessionId();
        let nextSource = null;
        if (activeId) {
          try {
            nextSource = ctx.sessions?.binding?.(activeId)?.eventSource ?? null;
          } catch {
            nextSource = null;
          }
        }
        if (activeId === attachedSessionId && nextSource === attachedSource) {
          return;
        }
        if (stopEventSub) {
          try {
            stopEventSub();
          } catch {
            // Ignore unsubscribe errors.
          }
          stopEventSub = null;
        }
        attachedSessionId = null;
        attachedSource = null;
        if (activeId && nextSource && typeof nextSource.subscribe === "function") {
          try {
            stopEventSub = nextSource.subscribe(() => {
              handleEventSourceUpdate(activeId, nextSource);
            });
            attachedSessionId = activeId;
            attachedSource = nextSource;
          } catch {
            stopEventSub = null;
          }
          return;
        }
        attachedSessionId = activeId;
        attachedSource = nextSource;
      }

      try {
        stopSelectionSub =
          typeof ctx.uiWorkspace?.selection?.subscribe === "function"
            ? ctx.uiWorkspace.selection.subscribe(syncActiveBinding)
            : null;
        stopListSub =
          typeof ctx.sessions?.list?.subscribe === "function"
            ? ctx.sessions.list.subscribe(syncActiveBinding)
            : null;
        syncActiveBinding();
      } catch {
        disposeAll();
        return () => {};
      }

      return disposeAll;
    }

    function useFallbackEventSourceParent(sessionId, getBinding, sessionsList, skip) {
      const [state, setState] = React.useState(() => ({
        forSessionId: sessionId,
        value: null
      }));

      React.useEffect(() => {
        if (skip || !sessionId || typeof getBinding !== "function") {
          setState((prev) =>
            prev.forSessionId === sessionId && prev.value === null
              ? prev
              : { forSessionId: sessionId, value: null }
          );
          return undefined;
        }

        let currentSource = null;
        let stopEventSub = null;

        const readFromSource = (source) => {
          const found = extractParentFromEventSource(source);
          setState((prev) => {
            const sameSession = prev.forSessionId === sessionId;
            const sameVal =
              (prev.value === null && found === null) ||
              (prev.value !== null &&
                found !== null &&
                prev.value.parentSessionId === found.parentSessionId &&
                prev.value.parentTitle === found.parentTitle);
            if (sameSession && sameVal) return prev;
            return { forSessionId: sessionId, value: found };
          });
        };

        const cleanupSubs = () => {
          if (stopEventSub) {
            try {
              stopEventSub();
            } catch {
              // Ignore cleanup errors.
            }
            stopEventSub = null;
          }
          if (typeof stopListSub === "function") {
            try {
              stopListSub();
            } catch {
              // Ignore cleanup errors.
            }
          }
        };

        const syncBindingSource = () => {
          let nextSource = null;
          try {
            nextSource = getBinding()?.eventSource ?? null;
          } catch {
            nextSource = null;
          }
          if (nextSource !== currentSource) {
            if (stopEventSub) {
              try {
                stopEventSub();
              } catch {
                // Ignore cleanup errors.
              }
              stopEventSub = null;
            }
            currentSource = nextSource;
            if (nextSource && typeof nextSource.subscribe === "function") {
              try {
                stopEventSub = nextSource.subscribe(() => {
                  readFromSource(nextSource);
                });
              } catch {
                stopEventSub = null;
              }
            }
          }
          readFromSource(currentSource);
        };

        let stopListSub = null;
        try {
          syncBindingSource();
          stopListSub =
            sessionsList && typeof sessionsList.subscribe === "function"
              ? sessionsList.subscribe(syncBindingSource)
              : null;
        } catch {
          cleanupSubs();
          return undefined;
        }

        return cleanupSubs;
      }, [sessionId, getBinding, sessionsList, skip]);

      return state.forSessionId === sessionId ? state.value : null;
    }

    function useArchivedCheck(targetParentId, workspacesList) {
      const [archived, setArchived] = React.useState(false);

      React.useEffect(() => {
        if (!targetParentId || !workspacesList || typeof workspacesList.getSnapshot !== "function") {
          setArchived(false);
          return undefined;
        }

        const readArchived = () => {
          try {
            const snap = workspacesList.getSnapshot();
            const raw = snap && snap.archivedSessionIds;
            const hit = Array.isArray(raw)
              ? raw.includes(targetParentId)
              : raw instanceof Set
                ? raw.has(targetParentId)
                : false;
            setArchived((prev) => (prev === hit ? prev : hit));
          } catch {
            setArchived(false);
          }
        };

        readArchived();
        if (typeof workspacesList.subscribe !== "function") {
          return undefined;
        }
        const stop = workspacesList.subscribe(readArchived);
        return () => {
          if (typeof stop === "function") {
            try {
              stop();
            } catch {
              // Ignore cleanup errors.
            }
          }
        };
      }, [targetParentId, workspacesList]);

      return archived;
    }

    function useFallbackEventSourceChildren(sessionId, getBinding, sessionsList) {
      const [state, setState] = React.useState(() => ({
        forSessionId: sessionId,
        value: EMPTY_CHILDREN
      }));

      React.useEffect(() => {
        if (!sessionId || typeof getBinding !== "function") {
          setState((prev) =>
            prev.forSessionId === sessionId && prev.value.length === 0
              ? prev
              : { forSessionId: sessionId, value: EMPTY_CHILDREN }
          );
          return undefined;
        }

        let currentSource = null;
        let stopEventSub = null;

        const readFromSource = (source) => {
          const found = extractChildrenFromEventSource(source);
          setState((prev) => {
            if (prev.forSessionId === sessionId && areChildrenListsEqual(prev.value, found)) {
              return prev;
            }
            return { forSessionId: sessionId, value: found };
          });
        };

        const cleanupSubs = () => {
          if (stopEventSub) {
            try {
              stopEventSub();
            } catch {
              // Ignore cleanup errors.
            }
            stopEventSub = null;
          }
          if (typeof stopListSub === "function") {
            try {
              stopListSub();
            } catch {
              // Ignore cleanup errors.
            }
          }
        };

        const syncBindingSource = () => {
          let nextSource = null;
          try {
            nextSource = getBinding()?.eventSource ?? null;
          } catch {
            nextSource = null;
          }
          if (nextSource !== currentSource) {
            if (stopEventSub) {
              try {
                stopEventSub();
              } catch {
                // Ignore cleanup errors.
              }
              stopEventSub = null;
            }
            currentSource = nextSource;
            if (nextSource && typeof nextSource.subscribe === "function") {
              try {
                stopEventSub = nextSource.subscribe(() => {
                  readFromSource(nextSource);
                });
              } catch {
                stopEventSub = null;
              }
            }
          }
          readFromSource(currentSource);
        };

        let stopListSub = null;
        try {
          syncBindingSource();
          stopListSub =
            sessionsList && typeof sessionsList.subscribe === "function"
              ? sessionsList.subscribe(syncBindingSource)
              : null;
        } catch {
          cleanupSubs();
          return undefined;
        }

        return cleanupSubs;
      }, [sessionId, getBinding, sessionsList]);

      return state.forSessionId === sessionId ? state.value : EMPTY_CHILDREN;
    }

    function useArchivedSessionIds(workspacesList) {
      const [archivedIds, setArchivedIds] = React.useState(() => EMPTY_ARCHIVED_SET);

      React.useEffect(() => {
        if (!workspacesList || typeof workspacesList.getSnapshot !== "function") {
          setArchivedIds((prev) => (prev.size === 0 ? prev : EMPTY_ARCHIVED_SET));
          return undefined;
        }

        const readArchived = () => {
          try {
            const snap = workspacesList.getSnapshot();
            const raw = snap && snap.archivedSessionIds;
            const nextSet = new Set();
            if (Array.isArray(raw) || raw instanceof Set) {
              for (const id of raw) {
                if (typeof id === "string" && id.trim().length > 0) {
                  nextSet.add(id.trim());
                }
              }
            }
            const normalized = nextSet.size === 0 ? EMPTY_ARCHIVED_SET : nextSet;
            setArchivedIds((prev) => (areStringSetsEqual(prev, normalized) ? prev : normalized));
          } catch {
            setArchivedIds((prev) => (prev.size === 0 ? prev : EMPTY_ARCHIVED_SET));
          }
        };

        readArchived();
        if (typeof workspacesList.subscribe !== "function") {
          return undefined;
        }
        const stop = workspacesList.subscribe(readArchived);
        return () => {
          if (typeof stop === "function") {
            try {
              stop();
            } catch {
              // Ignore cleanup errors.
            }
          }
        };
      }, [workspacesList]);

      return archivedIds;
    }

    function HandoffBackButton({
      sessionId,
      useProjection,
      useSessions,
      t,
      openParent,
      getBinding,
      sessionsList,
      workspacesList
    }) {
      const rawProjected = typeof useProjection === "function" ? useProjection("handoffParent") : null;
      const rawListProjected =
        typeof useSessions === "function"
          ? useSessions((state) => state?.byId?.[sessionId]?.projectionValues?.handoffParent)
          : null;

      const projectedMeta = React.useMemo(() => normalizeHandoffMeta(rawProjected), [rawProjected]);
      const listMeta = React.useMemo(() => normalizeHandoffMeta(rawListProjected), [rawListProjected]);
      const fallbackMeta = useFallbackEventSourceParent(
        sessionId,
        getBinding,
        sessionsList,
        Boolean(projectedMeta || listMeta)
      );

      const handoffMeta = projectedMeta || listMeta || fallbackMeta;
      const targetParentId =
        handoffMeta && handoffMeta.parentSessionId !== sessionId ? handoffMeta.parentSessionId : "";

      const parentSummary =
        typeof useSessions === "function"
          ? useSessions((state) => (targetParentId ? state?.byId?.[targetParentId] : undefined))
          : undefined;
      const sessionsPhase =
        typeof useSessions === "function" ? useSessions((state) => state?.phase) : undefined;
      const isArchived = useArchivedCheck(targetParentId, workspacesList);

      if (!targetParentId) return null;

      const tr = (key, fallback) => {
        if (typeof t === "function") {
          const val = t(key);
          if (typeof val === "string" && val.length > 0) return val;
        }
        return fallback;
      };

      const rawTitle = parentSummary?.displayTitle || parentSummary?.title || handoffMeta?.parentTitle || "";
      const liveTitle = typeof rawTitle === "string" ? rawTitle.trim() : "";

      let disabled = false;
      let tooltip;
      if (isArchived) {
        disabled = true;
        tooltip = tr("backToParentArchived", zh.backToParentArchived);
      } else if (sessionsPhase === "ready" && !parentSummary) {
        disabled = true;
        tooltip = tr("backToParentUnavailable", zh.backToParentUnavailable);
      } else {
        tooltip = liveTitle
          ? tr("backToParentTitle", zh.backToParentTitle) + liveTitle
          : tr("backToParentFallback", zh.backToParentFallback);
      }

      return h(
        "button",
        {
          type: "button",
          className: "dsh-ck-back-btn",
          "data-dsh-ck-action": "back-to-parent",
          disabled,
          title: tooltip,
          "aria-label": tooltip,
          onClick: () => {
            if (!disabled && typeof openParent === "function") {
              openParent(targetParentId);
            }
          }
        },
        h(
          "svg",
          {
            width: 13,
            height: 13,
            viewBox: "0 0 16 16",
            fill: "none",
            "aria-hidden": true
          },
          h("path", {
            d: "M6.5 4.5L3 8l3.5 3.5M3.5 8H10a3 3 0 0 1 0 6H8.5",
            stroke: "currentColor",
            strokeWidth: 1.5,
            strokeLinecap: "round",
            strokeLinejoin: "round"
          })
        ),
        h("span", null, tr("backToParent", zh.backToParent))
      );
    }

    function HandoffNextButton({
      sessionId,
      useProjection,
      useSessions,
      t,
      openSession,
      getBinding,
      sessionsList,
      workspacesList
    }) {
      const rawProjected =
        typeof useProjection === "function" ? useProjection("handoffChildren") : null;
      const rawByIdProjected =
        typeof useSessions === "function"
          ? useSessions((state) => state?.byId?.[sessionId]?.projectionValues?.handoffChildren)
          : null;
      const rawStoreProjected =
        typeof useSessions === "function"
          ? useSessions(
              (state) => state?.projectionsBySession?.[sessionId]?.values?.handoffChildren
            )
          : null;
      const sessionsById =
        typeof useSessions === "function" ? useSessions((state) => state?.byId) : undefined;
      const projectionsBySession =
        typeof useSessions === "function"
          ? useSessions((state) => state?.projectionsBySession)
          : undefined;
      const sessionsPhase =
        typeof useSessions === "function" ? useSessions((state) => state?.phase) : undefined;

      const fallbackChildren = useFallbackEventSourceChildren(sessionId, getBinding, sessionsList);
      const archivedIds = useArchivedSessionIds(workspacesList);

      const [openSessionId, setOpenSessionId] = React.useState(null);
      const [menuStyle, setMenuStyle] = React.useState(() => ({
        position: "fixed",
        top: "44px",
        left: "12px"
      }));
      const wrapRef = React.useRef(null);
      const triggerRef = React.useRef(null);
      const menuRef = React.useRef(null);

      const mergedChildren = React.useMemo(() => {
        if (!sessionId) return EMPTY_CHILDREN;

        const byChildId = new Map();
        let orderCounter = 0;

        const mergeEntry = (item, isReverse) => {
          if (!item || typeof item.sessionId !== "string") return;
          const sid = item.sessionId.trim();
          if (!sid || sid === sessionId) return;
          const existing = byChildId.get(sid);
          const itemTitle =
            typeof item.title === "string" && item.title.trim().length > 0
              ? item.title.trim()
              : "";
          const itemMode =
            item.mode === "handoff" || item.mode === "dispatch" ? item.mode : "";
          const exactTime =
            !isReverse &&
            typeof item.time === "number" &&
            Number.isFinite(item.time) &&
            item.time >= 0
              ? item.time
              : undefined;
          const fallbackTime =
            isReverse &&
            typeof item.fallbackTime === "number" &&
            Number.isFinite(item.fallbackTime) &&
            item.fallbackTime >= 0
              ? item.fallbackTime
              : undefined;

          if (!existing) {
            byChildId.set(sid, {
              sessionId: sid,
              title: itemTitle,
              mode: itemMode,
              exactTime,
              fallbackTime,
              orderIndex: ++orderCounter
            });
            return;
          }

          if (itemTitle) existing.title = itemTitle;
          if (itemMode) existing.mode = itemMode;
          if (exactTime !== undefined) existing.exactTime = exactTime;
          if (fallbackTime !== undefined && existing.fallbackTime === undefined) {
            existing.fallbackTime = fallbackTime;
          }
          if (!isReverse) {
            existing.orderIndex = ++orderCounter;
          }
        };

        // Layer 3: reverse index from all sessions' handoffParent projection
        const seenReverse = new Set();
        const inspectReverse = (cid, hp, summary) => {
          if (typeof cid !== "string") return;
          const childId = cid.trim();
          if (!childId || childId === sessionId || seenReverse.has(childId)) return;
          const parentId =
            hp && typeof hp === "object" && typeof hp.parentSessionId === "string"
              ? hp.parentSessionId.trim()
              : "";
          if (parentId !== sessionId) return;
          seenReverse.add(childId);
          const rawCreated = summary?.createdAt;
          const rawUpdated = summary?.updatedAt;
          const fallbackTime =
            typeof rawCreated === "number" && Number.isFinite(rawCreated) && rawCreated >= 0
              ? rawCreated
              : typeof rawUpdated === "number" && Number.isFinite(rawUpdated) && rawUpdated >= 0
                ? rawUpdated
                : undefined;
          mergeEntry(
            {
              sessionId: childId,
              title: "",
              mode: hp.mode === "handoff" || hp.mode === "dispatch" ? hp.mode : "",
              fallbackTime
            },
            true
          );
        };

        if (sessionsById && typeof sessionsById === "object") {
          const ids = Object.keys(sessionsById);
          for (let i = 0; i < ids.length; i++) {
            const cid = ids[i];
            const summary = sessionsById[cid];
            const hp =
              summary?.projectionValues?.handoffParent ??
              projectionsBySession?.[cid]?.values?.handoffParent;
            inspectReverse(cid, hp, summary);
          }
        }
        if (projectionsBySession && typeof projectionsBySession === "object") {
          const pIds = Object.keys(projectionsBySession);
          for (let i = 0; i < pIds.length; i++) {
            const cid = pIds[i];
            if (seenReverse.has(cid)) continue;
            const hp = projectionsBySession[cid]?.values?.handoffParent;
            inspectReverse(cid, hp, sessionsById?.[cid]);
          }
        }

        // Layer 2: current session eventSource durable tool/result events
        for (let i = 0; i < fallbackChildren.length; i++) {
          mergeEntry(fallbackChildren[i], false);
        }

        // Layer 1: handoffChildren projection from projectionsBySession, byId, and active useProjection
        const storeProjected = normalizeHandoffChildren(rawStoreProjected);
        for (let i = 0; i < storeProjected.length; i++) {
          mergeEntry(storeProjected[i], false);
        }
        const byIdProjected = normalizeHandoffChildren(rawByIdProjected);
        for (let i = 0; i < byIdProjected.length; i++) {
          mergeEntry(byIdProjected[i], false);
        }
        const activeProjected = normalizeHandoffChildren(rawProjected);
        for (let i = 0; i < activeProjected.length; i++) {
          mergeEntry(activeProjected[i], false);
        }

        if (byChildId.size === 0) return EMPTY_CHILDREN;

        const list = Array.from(byChildId.values());
        list.sort((a, b) => {
          const ta = a.exactTime !== undefined ? a.exactTime : a.fallbackTime;
          const tb = b.exactTime !== undefined ? b.exactTime : b.fallbackTime;
          const hasTa = ta !== undefined;
          const hasTb = tb !== undefined;
          if (hasTa !== hasTb) {
            return hasTb ? 1 : -1;
          }
          if (hasTa && hasTb && ta !== tb) {
            return tb - ta;
          }
          return b.orderIndex - a.orderIndex;
        });

        return list.length > MAX_HANDOFF_CHILDREN ? list.slice(0, MAX_HANDOFF_CHILDREN) : list;
      }, [
        sessionId,
        rawProjected,
        rawByIdProjected,
        rawStoreProjected,
        fallbackChildren,
        sessionsById,
        projectionsBySession
      ]);

      const tr = (key, fallback) => {
        if (typeof t === "function") {
          const val = t(key);
          if (typeof val === "string" && val.length > 0) return val;
        }
        return fallback;
      };

      const resolvedChildren = React.useMemo(() => {
        if (mergedChildren.length === 0) return EMPTY_CHILDREN;
        return mergedChildren.map((item) => {
          const summary = sessionsById?.[item.sessionId];
          const rawTitle = summary?.displayTitle || summary?.title || item.title || "";
          const liveTitle = typeof rawTitle === "string" ? rawTitle.trim() : "";
          const isArchived = archivedIds.has(item.sessionId);
          const isUnavailable = !isArchived && sessionsPhase === "ready" && !summary;
          const disabled = isArchived || isUnavailable;
          const modeLabel =
            item.mode === "dispatch"
              ? tr("modeDispatch", zh.modeDispatch)
              : item.mode === "handoff"
                ? tr("modeHandoff", zh.modeHandoff)
                : "";
          const modePrefix = modeLabel ? "[" + modeLabel + "] " : "";
          const displayTitle = liveTitle || tr("untitledSession", zh.untitledSession);
          const statusLabel = isArchived
            ? tr("nextWindowArchivedTag", zh.nextWindowArchivedTag)
            : isUnavailable
              ? tr("nextWindowUnavailableTag", zh.nextWindowUnavailableTag)
              : "";
          let tooltip;
          if (isArchived) {
            tooltip = tr("nextWindowArchived", zh.nextWindowArchived);
          } else if (isUnavailable) {
            tooltip = tr("nextWindowUnavailable", zh.nextWindowUnavailable);
          } else {
            tooltip = liveTitle
              ? tr("nextWindowTitle", zh.nextWindowTitle) + modePrefix + liveTitle
              : modePrefix + tr("nextWindowFallback", zh.nextWindowFallback);
          }
          return {
            sessionId: item.sessionId,
            mode: item.mode,
            modeLabel,
            displayTitle,
            statusLabel,
            isArchived,
            isUnavailable,
            disabled,
            tooltip
          };
        });
      }, [mergedChildren, sessionsById, sessionsPhase, archivedIds, t]);

      const isOpen = openSessionId === sessionId && resolvedChildren.length >= 2;

      const computeMenuPosition = () => {
        const fallbackPos = { position: "fixed", top: "44px", left: "12px" };
        const triggerEl = triggerRef.current;
        if (!triggerEl || typeof triggerEl.getBoundingClientRect !== "function") {
          return fallbackPos;
        }
        const rect = triggerEl.getBoundingClientRect();
        if (!rect || !Number.isFinite(rect.bottom) || !Number.isFinite(rect.left)) {
          return fallbackPos;
        }
        const viewportW =
          typeof window !== "undefined" && Number.isFinite(window.innerWidth)
            ? window.innerWidth
            : 1024;
        const viewportH =
          typeof window !== "undefined" && Number.isFinite(window.innerHeight)
            ? window.innerHeight
            : 768;
        const menuRect =
          menuRef.current && typeof menuRef.current.getBoundingClientRect === "function"
            ? menuRef.current.getBoundingClientRect()
            : null;
        const menuW =
          menuRect && Number.isFinite(menuRect.width) && menuRect.width > 0 ? menuRect.width : 260;
        const menuH =
          menuRect && Number.isFinite(menuRect.height) && menuRect.height > 0 ? menuRect.height : 240;
        const left = Math.max(12, Math.min(rect.left, viewportW - menuW - 12));
        const maxTop = Math.max(12, viewportH - menuH - 12);
        const top = Math.max(12, Math.min(rect.bottom + 6, maxTop));
        return {
          position: "fixed",
          top: Math.round(top) + "px",
          left: Math.round(left) + "px"
        };
      };

      React.useEffect(() => {
        if (openSessionId !== null && (openSessionId !== sessionId || resolvedChildren.length < 2)) {
          setOpenSessionId(null);
        }
      }, [openSessionId, sessionId, resolvedChildren.length]);

      React.useEffect(() => {
        if (!isOpen) return undefined;

        const updatePosition = () => {
          const next = computeMenuPosition();
          setMenuStyle((prev) =>
            prev.top === next.top && prev.left === next.left ? prev : next
          );
        };
        updatePosition();

        const onPointerDown = (ev) => {
          const target = ev && ev.target;
          if (
            target &&
            ((wrapRef.current &&
              typeof wrapRef.current.contains === "function" &&
              wrapRef.current.contains(target)) ||
              (menuRef.current &&
                typeof menuRef.current.contains === "function" &&
                menuRef.current.contains(target)))
          ) {
            return;
          }
          setOpenSessionId(null);
        };

        const onKeyDown = (ev) => {
          if (ev && ev.key === "Escape") {
            if (typeof ev.preventDefault === "function") ev.preventDefault();
            setOpenSessionId(null);
            if (triggerRef.current && typeof triggerRef.current.focus === "function") {
              try {
                triggerRef.current.focus();
              } catch {
                // Ignore focus restore errors.
              }
            }
          }
        };

        const hasDoc = typeof document !== "undefined" && typeof document.addEventListener === "function";
        const hasWin = typeof window !== "undefined" && typeof window.addEventListener === "function";
        if (hasDoc) {
          document.addEventListener("pointerdown", onPointerDown, true);
          document.addEventListener("keydown", onKeyDown);
        }
        if (hasWin) {
          window.addEventListener("resize", updatePosition);
          window.addEventListener("scroll", updatePosition, true);
        }

        return () => {
          if (hasDoc && typeof document.removeEventListener === "function") {
            document.removeEventListener("pointerdown", onPointerDown, true);
            document.removeEventListener("keydown", onKeyDown);
          }
          if (hasWin && typeof window.removeEventListener === "function") {
            window.removeEventListener("resize", updatePosition);
            window.removeEventListener("scroll", updatePosition, true);
          }
        };
      }, [isOpen]);

      if (resolvedChildren.length === 0) return null;

      if (resolvedChildren.length === 1) {
        const only = resolvedChildren[0];
        return h(
          "button",
          {
            type: "button",
            className: "dsh-ck-next-btn",
            "data-dsh-ck-action": "go-next-single",
            disabled: only.disabled,
            title: only.tooltip,
            "aria-label": only.tooltip,
            onClick: () => {
              if (!only.disabled && typeof openSession === "function") {
                openSession(only.sessionId);
              }
            }
          },
          h("span", null, tr("nextWindow", zh.nextWindow)),
          h(
            "svg",
            {
              width: 13,
              height: 13,
              viewBox: "0 0 16 16",
              fill: "none",
              "aria-hidden": true
            },
            h("path", {
              d: "M9.5 4.5L13 8l-3.5 3.5M12.5 8H6a3 3 0 0 0 0 6h1.5",
              stroke: "currentColor",
              strokeWidth: 1.5,
              strokeLinecap: "round",
              strokeLinejoin: "round"
            })
          )
        );
      }

      const nextLabel = tr("nextWindow", zh.nextWindow) + " (" + resolvedChildren.length + ")";
      const menuTitle = tr("nextWindowMenuTitle", zh.nextWindowMenuTitle);

      const menuElement = isOpen
        ? h(
            "div",
            {
              ref: menuRef,
              role: "menu",
              "aria-label": menuTitle,
              "data-dsh-ck-role": "next-window-menu",
              className: "dsh-ck-menu",
              style: menuStyle
            },
            h(
              "div",
              { className: "dsh-ck-menu-header", "aria-hidden": true },
              menuTitle
            ),
            resolvedChildren.map((item) =>
              h(
                "button",
                {
                  key: item.sessionId,
                  type: "button",
                  role: "menuitem",
                  className: "dsh-ck-menu-item",
                  "data-dsh-ck-session-id": item.sessionId,
                  disabled: item.disabled,
                  title: item.tooltip,
                  onClick: () => {
                    if (item.disabled) return;
                    setOpenSessionId(null);
                    if (typeof openSession === "function") {
                      openSession(item.sessionId);
                    }
                  }
                },
                h("span", { className: "dsh-ck-menu-title" }, item.displayTitle),
                item.modeLabel || item.statusLabel
                  ? h(
                      "span",
                      { className: "dsh-ck-menu-meta" },
                      item.modeLabel
                        ? h(
                            "span",
                            {
                              className:
                                item.mode === "dispatch"
                                  ? "dsh-ck-menu-badge dsh-ck-menu-badge-dispatch"
                                  : "dsh-ck-menu-badge dsh-ck-menu-badge-handoff"
                            },
                            item.modeLabel
                          )
                        : null,
                      item.statusLabel
                        ? h(
                            "span",
                            { className: "dsh-ck-menu-badge dsh-ck-menu-badge-status" },
                            item.statusLabel
                          )
                        : null
                    )
                  : null
              )
            )
          )
        : null;

      const renderedMenu =
        menuElement &&
        ReactDOM &&
        typeof ReactDOM.createPortal === "function" &&
        typeof document !== "undefined" &&
        document.body
          ? ReactDOM.createPortal(menuElement, document.body)
          : menuElement;

      return h(
        "div",
        { ref: wrapRef, className: "dsh-ck-next-wrap" },
        h(
          "button",
          {
            ref: triggerRef,
            type: "button",
            className: "dsh-ck-next-btn",
            "data-dsh-ck-action": "go-next-menu-trigger",
            "aria-haspopup": "menu",
            "aria-expanded": isOpen,
            title: menuTitle,
            "aria-label": nextLabel,
            onClick: () => {
              if (isOpen) {
                setOpenSessionId(null);
              } else {
                setMenuStyle(computeMenuPosition());
                setOpenSessionId(sessionId);
              }
            }
          },
          h("span", null, nextLabel),
          h(
            "svg",
            {
              width: 12,
              height: 12,
              viewBox: "0 0 16 16",
              fill: "none",
              className: isOpen
                ? "dsh-ck-next-chevron dsh-ck-next-chevron-open"
                : "dsh-ck-next-chevron",
              "aria-hidden": true
            },
            h("path", {
              d: "M4 6l4 4 4-4",
              stroke: "currentColor",
              strokeWidth: 1.5,
              strokeLinecap: "round",
              strokeLinejoin: "round"
            })
          )
        ),
        renderedMenu
      );
    }

    return {
      inject: ["slots", "sessions", "uiWorkspace", "locale"],
      apply(ctx) {
        ctx.effect(() => {
          if (typeof document === "undefined" || !document.head) return undefined;
          const selector = `style[data-plugin-css=${JSON.stringify(STYLE_ID)}]`;
          if (document.querySelector(selector) !== null) return undefined;
          const tag = document.createElement("style");
          tag.dataset.plugin = "dsh-context-kit";
          tag.dataset.pluginCss = STYLE_ID;
          tag.textContent = HEADER_BUTTON_CSS;
          document.head.appendChild(tag);
          return () => {
            if (tag.parentNode) {
              tag.parentNode.removeChild(tag);
            }
          };
        }, "dsh-context-kit: header button styles");

        ctx.effect(
          () => ctx.locale.register(NS, { zh, en }),
          "dsh-context-kit: locale"
        );

        ctx.effect(
          () => setupAutoJump(ctx),
          "dsh-context-kit: auto-jump"
        );

        const openTargetSession = (targetSessionId) => {
          if (typeof targetSessionId !== "string" || targetSessionId.trim().length === 0) return;
          try {
            const res = ctx.uiWorkspace?.openSession?.(targetSessionId.trim());
            if (res && typeof res.catch === "function") {
              res.catch(() => {});
            }
          } catch {
            // Ignore UI navigation errors.
          }
        };

        const slotInject = (sessionId) => ({
          openParent: openTargetSession,
          openSession: openTargetSession,
          getBinding: () => ctx.sessions?.binding?.(sessionId),
          sessionsList: ctx.sessions?.list ?? null,
          workspacesList: getOptionalWorkspacesList(ctx)
        });

        ctx.effect(
          () =>
            ctx.slots.inject("conversation.session.header.actions", () =>
              ctx.slots.register(
                {
                  name: "conversation.session.header.actions",
                  id: "handoff-back-parent",
                  order: 5,
                  locale: NS,
                  inject: slotInject
                },
                HandoffBackButton
              )
            ),
          "dsh-context-kit: header back button"
        );

        ctx.effect(
          () =>
            ctx.slots.inject("conversation.session.header.actions", () =>
              ctx.slots.register(
                {
                  name: "conversation.session.header.actions",
                  id: "handoff-go-next",
                  order: 6,
                  locale: NS,
                  inject: slotInject
                },
                HandoffNextButton
              )
            ),
          "dsh-context-kit: header next button"
        );
      }
    };
  }
});
