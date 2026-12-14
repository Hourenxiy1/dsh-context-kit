import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const REPO_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const CLIENT_FILE = resolve(REPO_ROOT, "src", "client", "index.js");

function createObservableStore(initialValue) {
  let value = initialValue;
  const listeners = new Set();
  return {
    getSnapshot() {
      return value;
    },
    setSnapshot(next) {
      value = next;
      for (const fn of Array.from(listeners)) {
        fn();
      }
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    listenerCount() {
      return listeners.size;
    }
  };
}

function createFakeDocument() {
  const headChildren = [];
  const listeners = new Map();
  const head = {
    appendChild(node) {
      node.parentNode = head;
      headChildren.push(node);
      return node;
    },
    removeChild(node) {
      const idx = headChildren.indexOf(node);
      if (idx !== -1) headChildren.splice(idx, 1);
      node.parentNode = null;
      return node;
    }
  };
  return {
    head,
    headChildren,
    body: { nodeName: "BODY" },
    createElement(tag) {
      return { tagName: String(tag).toUpperCase(), dataset: {}, textContent: "", parentNode: null };
    },
    querySelector(selector) {
      const match = /data-plugin-css="([^"]+)"/.exec(selector);
      if (!match) return null;
      return headChildren.find((n) => n.dataset?.pluginCss === match[1]) ?? null;
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent(type, ev) {
      const set = listeners.get(type);
      if (!set) return;
      for (const fn of Array.from(set)) {
        fn(ev);
      }
    },
    listenerCount(type) {
      if (type) return listeners.get(type)?.size ?? 0;
      let total = 0;
      for (const set of listeners.values()) total += set.size;
      return total;
    }
  };
}

function createHookHarness() {
  let activeStates = [];
  let activeEffects = [];
  let hookIdx = 0;

  const React = {
    createElement(type, props, ...children) {
      return { type, props: props ?? {}, children };
    },
    useState(init) {
      const idx = hookIdx++;
      if (!(idx in activeStates)) {
        activeStates[idx] = typeof init === "function" ? init() : init;
      }
      const setState = (updater) => {
        const next = typeof updater === "function" ? updater(activeStates[idx]) : updater;
        activeStates[idx] = next;
      };
      return [activeStates[idx], setState];
    },
    useMemo(factory, deps) {
      const idx = hookIdx++;
      const prev = activeStates[idx];
      if (
        prev &&
        Array.isArray(deps) &&
        Array.isArray(prev.deps) &&
        deps.length === prev.deps.length &&
        deps.every((d, i) => Object.is(d, prev.deps[i]))
      ) {
        return prev.value;
      }
      const value = factory();
      activeStates[idx] = { deps, value };
      return value;
    },
    useRef(init) {
      const idx = hookIdx++;
      if (!(idx in activeStates)) {
        activeStates[idx] = { current: init };
      }
      return activeStates[idx];
    },
    useEffect(effect, deps) {
      const idx = hookIdx++;
      const prev = activeEffects[idx];
      const changed =
        !prev ||
        !Array.isArray(deps) ||
        !Array.isArray(prev.deps) ||
        deps.length !== prev.deps.length ||
        deps.some((d, i) => !Object.is(d, prev.deps[i]));
      if (changed) {
        if (typeof prev?.cleanup === "function") {
          prev.cleanup();
        }
        activeEffects[idx] = { deps, pending: effect, cleanup: undefined };
      }
    }
  };

  function flushEffects() {
    for (let i = 0; i < activeEffects.length; i++) {
      const rec = activeEffects[i];
      if (rec && rec.pending) {
        const fn = rec.pending;
        rec.pending = null;
        rec.cleanup = fn();
      }
    }
  }

  return {
    React,
    render(Component, props) {
      hookIdx = 0;
      const tree = Component(props);
      flushEffects();
      // Allow state updates queued in effects to reflect on a follow-up render pass.
      hookIdx = 0;
      const settledTree = Component(props);
      flushEffects();
      return settledTree;
    },
    unmount() {
      for (const rec of activeEffects) {
        if (typeof rec?.cleanup === "function") {
          rec.cleanup();
        }
      }
      activeStates = [];
      activeEffects = [];
    }
  };
}

function loadClientPlugin({
  initialSelection = {},
  initialSessionsSnapshot = { phase: "ready", ids: [], byId: {} },
  initialWorkspacesSnapshot = { phase: "ready", items: [], archivedSessionIds: [] },
  withWorkspaces = true,
  withReactDom = true,
  windowSize = { innerWidth: 1280, innerHeight: 800 }
} = {}) {
  const source = readFileSync(CLIENT_FILE, "utf8");
  const harness = createHookHarness();
  const fakeDoc = createFakeDocument();

  let registeredModule = null;
  const slotsMap = new Map();
  const slotsById = new Map();
  const localeDicts = new Map();
  const effectCleanups = [];
  const openSessionCalls = [];
  const bindingsMap = new Map();
  const winListeners = new Map();

  const selectionStore = createObservableStore(initialSelection);
  const sessionsListStore = createObservableStore(initialSessionsSnapshot);
  const workspacesListStore = createObservableStore(initialWorkspacesSnapshot);

  const sandboxWindow = {
    innerWidth: windowSize.innerWidth,
    innerHeight: windowSize.innerHeight,
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      winListeners.get(type)?.delete(fn);
    },
    dispatchEvent(type, ev) {
      const set = winListeners.get(type);
      if (!set) return;
      for (const fn of Array.from(set)) fn(ev);
    },
    listenerCount(type) {
      if (type) return winListeners.get(type)?.size ?? 0;
      let total = 0;
      for (const set of winListeners.values()) total += set.size;
      return total;
    },
    __ModuleLoader__: {
      load(mod) {
        registeredModule = mod;
      }
    }
  };

  const sandbox = {
    window: sandboxWindow,
    document: fakeDoc,
    queueMicrotask,
    Date,
    Set,
    Map,
    JSON,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Math,
    Error
  };

  vm.runInNewContext(source, sandbox, { filename: CLIENT_FILE });

  const pluginDef = registeredModule.factory((id) => {
    if (id === "react") return harness.React;
    if (id === "react-dom" && withReactDom) {
      return {
        createPortal(node, container) {
          return { type: "__PORTAL__", props: { container }, children: [node] };
        }
      };
    }
    throw new Error(`Unexpected client require(${id})`);
  });

  const ctx = {
    slots: {
      inject(slotName, factory) {
        const reg = factory();
        const list = slotsMap.get(slotName) || [];
        list.push(reg);
        slotsMap.set(slotName, list);
        if (reg?.meta?.id) {
          slotsById.set(reg.meta.id, reg);
        }
        return () => {
          const cur = slotsMap.get(slotName);
          if (cur) {
            const idx = cur.indexOf(reg);
            if (idx !== -1) cur.splice(idx, 1);
            if (cur.length === 0) slotsMap.delete(slotName);
          }
          if (reg?.meta?.id && slotsById.get(reg.meta.id) === reg) {
            slotsById.delete(reg.meta.id);
          }
        };
      },
      register(meta, Component) {
        return { meta, Component };
      }
    },
    sessions: {
      list: sessionsListStore,
      binding(id) {
        return bindingsMap.get(id);
      }
    },
    uiWorkspace: {
      selection: selectionStore,
      async openSession(id) {
        openSessionCalls.push(id);
        return true;
      }
    },
    locale: {
      register(ns, dicts) {
        localeDicts.set(ns, dicts);
        return () => {
          localeDicts.delete(ns);
        };
      }
    },
    ...(withWorkspaces
      ? {
          workspaces: {
            list: workspacesListStore
          }
        }
      : {}),
    get(name) {
      if (name === "workspaces" && withWorkspaces) return { list: workspacesListStore };
      return this[name];
    },
    effect(fn) {
      const cleanup = fn();
      if (typeof cleanup === "function") {
        effectCleanups.push(cleanup);
      }
      return cleanup;
    }
  };

  pluginDef.apply(ctx);

  function dispose() {
    while (effectCleanups.length > 0) {
      const fn = effectCleanups.pop();
      fn();
    }
  }

  return {
    source,
    registeredModule,
    pluginDef,
    harness,
    fakeDoc,
    sandboxWindow,
    slotsMap,
    slotsById,
    localeDicts,
    selectionStore,
    sessionsListStore,
    workspacesListStore,
    bindingsMap,
    openSessionCalls,
    dispose
  };
}

function createEventSource(initialEntries = []) {
  const store = createObservableStore({
    entries: initialEntries,
    hasMore: false,
    revision: 0,
    change: { kind: "replace", entries: initialEntries }
  });
  return {
    getSnapshot: store.getSnapshot,
    subscribe: store.subscribe,
    listenerCount: store.listenerCount,
    pushChange(kind, entries) {
      const prev = store.getSnapshot();
      const nextEntries =
        kind === "append"
          ? [...prev.entries, ...entries]
          : kind === "prepend"
            ? [...entries, ...prev.entries]
            : entries;
      store.setSnapshot({
        entries: nextEntries,
        hasMore: prev.hasMore,
        revision: prev.revision + 1,
        change: { kind, entries }
      });
    }
  };
}

function makeHandoffToolResult({
  callId = "call_1",
  seq = 10,
  time = Date.now(),
  isError = false,
  meta = {
    kind: "dsh-context-kit/handoff",
    status: "ok",
    mode: "handoff",
    autoSwitch: true,
    newSessionId: "sess-new-1",
    title: "新窗口"
  },
  entryType = "durable"
} = {}) {
  return {
    type: entryType,
    event: {
      type: "tool/result",
      seq,
      time,
      data: {
        message: {
          role: "tool",
          toolCallId: callId,
          source: { kind: "tool", callId },
          isError
        },
        ...(meta !== undefined ? { meta } : {})
      }
    }
  };
}

async function flushMicrotasks() {
  await Promise.resolve();
  await Promise.resolve();
}

test("client module registers via __ModuleLoader__ without ESM syntax and cleans up on dispose", () => {
  const env = loadClientPlugin({ initialSelection: { sessionId: "sess-1" } });
  const es = createEventSource();
  env.bindingsMap.set("sess-1", { sessionId: "sess-1", eventSource: es });
  env.sessionsListStore.setSnapshot({ phase: "ready", ids: ["sess-1"], byId: {} });

  assert.equal(env.registeredModule.id, "dsh-context-kit");
  assert.deepEqual([...env.pluginDef.inject], ["slots", "sessions", "uiWorkspace", "locale"]);
  assert.equal(/^\s*(?:import|export)\b/m.test(env.source), false);
  assert.equal(env.fakeDoc.headChildren.length, 1);
  assert.equal(env.fakeDoc.headChildren[0].dataset.pluginCss, "dsh-context-kit/header-back-button.css");
  assert.ok(env.localeDicts.has("dshContextKit"));
  const headerRegs = env.slotsMap.get("conversation.session.header.actions");
  assert.equal(headerRegs.length, 2);
  assert.equal(env.slotsById.get("handoff-back-parent")?.meta.order, 5);
  assert.equal(env.slotsById.get("handoff-go-next")?.meta.order, 6);
  assert.equal(env.selectionStore.listenerCount(), 1);
  assert.equal(env.sessionsListStore.listenerCount(), 1);
  assert.equal(es.listenerCount(), 1);

  env.dispose();
  assert.equal(env.fakeDoc.headChildren.length, 0);
  assert.equal(env.localeDicts.size, 0);
  assert.equal(env.slotsMap.size, 0);
  assert.equal(env.slotsById.size, 0);
  assert.equal(env.selectionStore.listenerCount(), 0);
  assert.equal(env.sessionsListStore.listenerCount(), 0);
  assert.equal(es.listenerCount(), 0);
});

test("auto-jump opens newSessionId once on fresh live append and ignores history/dispatch/stale/duplicate", async () => {
  const es = createEventSource();
  const env = loadClientPlugin({
    initialSelection: { sessionId: "sess-cur" }
  });
  env.bindingsMap.set("sess-cur", { sessionId: "sess-cur", eventSource: es });
  env.sessionsListStore.setSnapshot({ phase: "ready", ids: ["sess-cur"], byId: {} });

  // 1. History replay ("replace") & older page ("prepend") must NOT trigger jump
  es.pushChange("replace", [makeHandoffToolResult({ callId: "call_hist_1", newSessionId: "sess-hist-1" })]);
  es.pushChange("prepend", [makeHandoffToolResult({ callId: "call_hist_2", newSessionId: "sess-hist-2" })]);
  await flushMicrotasks();
  assert.deepEqual(env.openSessionCalls, []);

  // 2. Transient entry must NOT trigger jump
  es.pushChange("append", [
    makeHandoffToolResult({ entryType: "transient", callId: "call_trans", newSessionId: "sess-trans" })
  ]);
  await flushMicrotasks();
  assert.deepEqual(env.openSessionCalls, []);

  // 3. Stale (>60s) and future-skewed (<-5s) timestamps must NOT trigger jump
  es.pushChange("append", [
    makeHandoffToolResult({ callId: "call_old", time: Date.now() - 61_000, newSessionId: "sess-old" }),
    makeHandoffToolResult({ callId: "call_future", time: Date.now() + 6_000, newSessionId: "sess-future" })
  ]);
  await flushMicrotasks();
  assert.deepEqual(env.openSessionCalls, []);

  // 4. Default dispatch (autoSwitch:false), handoff with autoSwitch:false, error, self-target must NOT trigger jump
  es.pushChange("append", [
    makeHandoffToolResult({
      callId: "call_disp",
      meta: { kind: "dsh-context-kit/handoff", status: "ok", mode: "dispatch", autoSwitch: false, newSessionId: "sess-disp" }
    }),
    makeHandoffToolResult({
      callId: "call_noauto",
      meta: { kind: "dsh-context-kit/handoff", status: "ok", mode: "handoff", autoSwitch: false, newSessionId: "sess-noauto" }
    }),
    makeHandoffToolResult({
      callId: "call_err",
      isError: true,
      meta: { kind: "dsh-context-kit/handoff", status: "ok", mode: "handoff", autoSwitch: true, newSessionId: "sess-err" }
    }),
    makeHandoffToolResult({
      callId: "call_self",
      meta: { kind: "dsh-context-kit/handoff", status: "ok", mode: "handoff", autoSwitch: true, newSessionId: "sess-cur" }
    })
  ]);
  await flushMicrotasks();
  assert.deepEqual(env.openSessionCalls, []);

  // 4b. Explicit autoSwitch:true on dispatch mode DOES trigger jump once
  es.pushChange("append", [
    makeHandoffToolResult({
      callId: "call_disp_auto",
      meta: { kind: "dsh-context-kit/handoff", status: "ok", mode: "dispatch", autoSwitch: true, newSessionId: "sess-disp-auto" }
    })
  ]);
  await flushMicrotasks();
  assert.deepEqual(env.openSessionCalls, ["sess-disp-auto"]);

  // 5. Valid live handoff triggers jump once; repeating same callId or targetId does NOT re-jump
  es.pushChange("append", [
    makeHandoffToolResult({
      callId: "call_live_1",
      meta: {
        kind: "dsh-context-kit/handoff",
        status: "ok",
        mode: "handoff",
        autoSwitch: true,
        newSessionId: "sess-target-1"
      }
    })
  ]);
  await flushMicrotasks();
  assert.deepEqual(env.openSessionCalls, ["sess-disp-auto", "sess-target-1"]);

  es.pushChange("append", [
    makeHandoffToolResult({
      callId: "call_live_1",
      meta: {
        kind: "dsh-context-kit/handoff",
        status: "ok",
        mode: "handoff",
        autoSwitch: true,
        newSessionId: "sess-target-other"
      }
    }),
    makeHandoffToolResult({
      callId: "call_live_2",
      meta: {
        kind: "dsh-context-kit/handoff",
        status: "ok",
        mode: "handoff",
        autoSwitch: true,
        newSessionId: "sess-target-1"
      }
    })
  ]);
  await flushMicrotasks();
  assert.deepEqual(env.openSessionCalls, ["sess-disp-auto", "sess-target-1"]);

  env.dispose();
});

test("auto-jump attaches after cold-start binding readiness and cancels if user switches before microtask", async () => {
  const env = loadClientPlugin({
    initialSelection: { sessionId: "sess-cold" }
  });
  assert.deepEqual(env.openSessionCalls, []);

  // Binding becomes available later -> sessions.list notification attaches listener
  const es = createEventSource();
  env.bindingsMap.set("sess-cold", { sessionId: "sess-cold", eventSource: es });
  env.sessionsListStore.setSnapshot({ phase: "ready", ids: ["sess-cold"], byId: {} });
  assert.equal(es.listenerCount(), 1);

  // Enqueue jump, then immediately switch selection before microtask runs -> must abort jump
  es.pushChange("append", [
    makeHandoffToolResult({
      callId: "call_race",
      meta: {
        kind: "dsh-context-kit/handoff",
        status: "ok",
        mode: "handoff",
        autoSwitch: true,
        newSessionId: "sess-race-target"
      }
    })
  ]);
  env.selectionStore.setSnapshot({ sessionId: "sess-other" });
  await flushMicrotasks();
  assert.deepEqual(env.openSessionCalls, []);

  // Switching back to a bound session receives fresh handoff normally
  const esOther = createEventSource();
  env.bindingsMap.set("sess-other", { sessionId: "sess-other", eventSource: esOther });
  env.sessionsListStore.setSnapshot({ phase: "ready", ids: ["sess-cold", "sess-other"], byId: {} });
  esOther.pushChange("append", [
    makeHandoffToolResult({
      callId: "call_other",
      meta: {
        kind: "dsh-context-kit/handoff",
        status: "ok",
        mode: "handoff",
        autoSwitch: true,
        newSessionId: "sess-other-next"
      }
    })
  ]);
  await flushMicrotasks();
  assert.deepEqual(env.openSessionCalls, ["sess-other-next"]);

  env.dispose();
});

test("header back button renders only for handoff sessions, uses live/fallback parent info, and handles archived/missing states", () => {
  const env = loadClientPlugin({
    initialSessionsSnapshot: {
      phase: "ready",
      ids: ["sess-parent", "sess-child", "sess-ordinary", "sess-archived-child", "sess-deleted-child"],
      byId: {
        "sess-parent": { sessionId: "sess-parent", displayTitle: "父窗口实时标题" },
        "sess-archived-parent": { sessionId: "sess-archived-parent", displayTitle: "已归档父窗口" },
        "sess-child": {
          sessionId: "sess-child",
          projectionValues: {
            handoffParent: { parentSessionId: "sess-parent", parentTitle: "旧快照标题" }
          }
        },
        "sess-ordinary": { sessionId: "sess-ordinary", projectionValues: {} }
      }
    },
    initialWorkspacesSnapshot: {
      phase: "ready",
      items: [],
      archivedSessionIds: ["sess-archived-parent"]
    }
  });

  const reg = env.slotsById.get("handoff-back-parent");
  assert.equal(reg.meta.id, "handoff-back-parent");
  assert.equal(reg.meta.order, 5);
  assert.equal(reg.meta.locale, "dshContextKit");

  const t = (k) => env.localeDicts.get("dshContextKit").zh[k];
  const makeProps = (sessionId, projectedValue) => ({
    sessionId,
    useProjection: (key) => (key === "handoffParent" ? projectedValue : undefined),
    useSessions: (selector) => selector(env.sessionsListStore.getSnapshot()),
    t,
    ...reg.meta.inject(sessionId)
  });

  // 1. Ordinary session -> returns null
  const ordinaryTree = env.harness.render(reg.Component, makeProps("sess-ordinary", null));
  assert.equal(ordinaryTree, null);

  // 2. Projection present -> renders button with live parent title & click opens parent
  const childTree = env.harness.render(
    reg.Component,
    makeProps("sess-child", { parentSessionId: "sess-parent", parentTitle: "旧快照标题" })
  );
  assert.equal(childTree.type, "button");
  assert.equal(childTree.props.disabled, false);
  assert.equal(childTree.props.title, "返回上一窗口：父窗口实时标题");
  assert.equal(childTree.children[1].children[0], "上一窗口");
  childTree.props.onClick();
  assert.deepEqual(env.openSessionCalls, ["sess-parent"]);

  // 3. Projection missing -> falls back to eventSource user/message source
  const fallbackEs = createEventSource([
    {
      type: "durable",
      event: {
        type: "user/message",
        seq: 2,
        data: {
          source: {
            kind: "session-handoff",
            form: "notice",
            parentSessionId: "sess-parent",
            parentTitle: "预热标题"
          }
        }
      }
    }
  ]);
  env.bindingsMap.set("sess-fallback", { sessionId: "sess-fallback", eventSource: fallbackEs });
  const fallbackTree = env.harness.render(reg.Component, makeProps("sess-fallback", null));
  assert.equal(fallbackTree.type, "button");
  assert.equal(fallbackTree.props.disabled, false);

  // Switching immediately to an ordinary session must NOT leak previous session's fallback state
  const afterSwitchTree = env.harness.render(reg.Component, makeProps("sess-ordinary", null));
  assert.equal(afterSwitchTree, null);

  // 3b. Late-arriving binding on fallback eventSource attaches via sessionsList subscription (reuse exact same lateProps)
  const lateProps = makeProps("sess-late-bind", null);
  const beforeBindTree = env.harness.render(reg.Component, lateProps);
  assert.equal(beforeBindTree, null);

  const lateEs = createEventSource([
    {
      type: "durable",
      event: {
        type: "user/message",
        seq: 1,
        data: {
          source: {
            kind: "session-handoff",
            form: "notice",
            parentSessionId: "sess-parent",
            parentTitle: "延迟绑定标题"
          }
        }
      }
    }
  ]);
  env.bindingsMap.set("sess-late-bind", { sessionId: "sess-late-bind", eventSource: lateEs });
  env.sessionsListStore.setSnapshot({
    ...env.sessionsListStore.getSnapshot(),
    ids: [...env.sessionsListStore.getSnapshot().ids, "sess-late-bind"]
  });
  const afterBindTree = env.harness.render(reg.Component, lateProps);
  assert.equal(afterBindTree.type, "button");
  assert.equal(afterBindTree.props.disabled, false);
  assert.equal(lateEs.listenerCount(), 1);

  // Replacing eventSource on same session unsubscribes old source cleanly
  const lateEs2 = createEventSource([]);
  env.bindingsMap.set("sess-late-bind", { sessionId: "sess-late-bind", eventSource: lateEs2 });
  env.sessionsListStore.setSnapshot({ ...env.sessionsListStore.getSnapshot() });
  assert.equal(lateEs.listenerCount(), 0);
  assert.equal(lateEs2.listenerCount(), 1);
  const afterReplaceTree = env.harness.render(reg.Component, lateProps);
  assert.equal(afterReplaceTree, null);

  // 4. Archived parent -> disabled with archived tooltip & click is no-op
  const archivedTree = env.harness.render(
    reg.Component,
    makeProps("sess-archived-child", { parentSessionId: "sess-archived-parent", parentTitle: "已归档父窗口" })
  );
  assert.equal(archivedTree.type, "button");
  assert.equal(archivedTree.props.disabled, true);
  assert.equal(archivedTree.props.title, "上一窗口已归档，请先在归档列表恢复");
  archivedTree.props.onClick();
  assert.deepEqual(env.openSessionCalls, ["sess-parent"]);

  // 5. Missing/deleted parent when sessions list is ready -> disabled with unavailable tooltip
  const missingTree = env.harness.render(
    reg.Component,
    makeProps("sess-deleted-child", { parentSessionId: "sess-deleted-999", parentTitle: "已删除窗口" })
  );
  assert.equal(missingTree.type, "button");
  assert.equal(missingTree.props.disabled, true);
  assert.equal(missingTree.props.title, "上一窗口已不存在或已被删除");

  env.harness.unmount();
  env.dispose();
});

test("auto-jump seq fallback dedup is scoped per session so identical seq across sessions still jumps", async () => {
  const esA = createEventSource();
  const esB = createEventSource();
  const env = loadClientPlugin({ initialSelection: { sessionId: "sess-A" } });
  env.bindingsMap.set("sess-A", { sessionId: "sess-A", eventSource: esA });
  env.bindingsMap.set("sess-B", { sessionId: "sess-B", eventSource: esB });
  env.sessionsListStore.setSnapshot({ phase: "ready", ids: ["sess-A", "sess-B"], byId: {} });

  const makeSeqOnlyEvent = (seq, newSessionId) => ({
    type: "durable",
    event: {
      type: "tool/result",
      seq,
      time: Date.now(),
      data: {
        message: { role: "tool", isError: false },
        meta: {
          kind: "dsh-context-kit/handoff",
          status: "ok",
          mode: "handoff",
          autoSwitch: true,
          newSessionId
        }
      }
    }
  });

  esA.pushChange("append", [makeSeqOnlyEvent(10, "sess-A-next")]);
  await flushMicrotasks();
  assert.deepEqual(env.openSessionCalls, ["sess-A-next"]);

  env.selectionStore.setSnapshot({ sessionId: "sess-B" });
  esB.pushChange("append", [makeSeqOnlyEvent(10, "sess-B-next")]);
  await flushMicrotasks();
  assert.deepEqual(env.openSessionCalls, ["sess-A-next", "sess-B-next"]);

  env.dispose();
});

test("header next button adapts across 0 / 1 / multiple children, uses Portal dropdown, sorts newest-first, handles dismiss & archived/deleted states", () => {
  const env = loadClientPlugin({
    initialSessionsSnapshot: {
      phase: "ready",
      ids: [
        "sess-empty",
        "sess-single",
        "sess-single-archived",
        "sess-single-deleted",
        "sess-multi",
        "sess-c1",
        "sess-c2",
        "sess-c3-archived",
        "sess-c4-reverse"
      ],
      byId: {
        "sess-empty": { sessionId: "sess-empty", projectionValues: {} },
        "sess-single": {
          sessionId: "sess-single",
          projectionValues: {
            handoffChildren: [{ sessionId: "sess-c1", title: "旧标题1", mode: "handoff", time: 1000 }]
          }
        },
        "sess-single-archived": {
          sessionId: "sess-single-archived",
          projectionValues: {
            handoffChildren: [{ sessionId: "sess-c3-archived", title: "归档子窗", mode: "dispatch", time: 1500 }]
          }
        },
        "sess-single-deleted": {
          sessionId: "sess-single-deleted",
          projectionValues: {
            handoffChildren: [{ sessionId: "sess-missing-999", title: "被删子窗", mode: "handoff", time: 1600 }]
          }
        },
        "sess-multi": {
          sessionId: "sess-multi",
          projectionValues: {
            handoffChildren: [
              { sessionId: "sess-c1", title: "旧快照1", mode: "handoff", time: 1000 },
              { sessionId: "sess-c2", title: "旧快照2", mode: "dispatch", time: 3000 }
            ]
          }
        },
        "sess-c1": { sessionId: "sess-c1", displayTitle: "热切实时标题1", updatedAt: 99999 },
        "sess-c2": { sessionId: "sess-c2", displayTitle: "派单实时标题2", updatedAt: 2000 },
        "sess-c3-archived": { sessionId: "sess-c3-archived", displayTitle: "已归档工单", updatedAt: 2500 },
        "sess-c4-reverse": {
          sessionId: "sess-c4-reverse",
          displayTitle: "反向索引子窗",
          createdAt: 4000,
          updatedAt: 4000,
          projectionValues: {
            handoffParent: { parentSessionId: "sess-multi", mode: "dispatch" }
          }
        }
      }
    },
    initialWorkspacesSnapshot: {
      phase: "ready",
      items: [],
      archivedSessionIds: ["sess-c3-archived"]
    }
  });

  const reg = env.slotsById.get("handoff-go-next");
  assert.equal(reg.meta.id, "handoff-go-next");
  assert.equal(reg.meta.order, 6);
  assert.equal(reg.meta.locale, "dshContextKit");

  const t = (k) => env.localeDicts.get("dshContextKit").zh[k];
  const makeProps = (sessionId, projectedValue) => ({
    sessionId,
    useProjection: (key) => (key === "handoffChildren" ? projectedValue : undefined),
    useSessions: (selector) => selector(env.sessionsListStore.getSnapshot()),
    t,
    ...reg.meta.inject(sessionId)
  });

  // 1. 0 children -> null
  assert.equal(env.harness.render(reg.Component, makeProps("sess-empty", null)), null);

  // 2. 1 child -> single button with [热切] tooltip and direct click jump
  const singleTree = env.harness.render(reg.Component, makeProps("sess-single", null));
  assert.equal(singleTree.type, "button");
  assert.equal(singleTree.props["data-dsh-ck-action"], "go-next-single");
  assert.equal(singleTree.props.disabled, false);
  assert.equal(singleTree.props.title, "前往下一窗口：[热切] 热切实时标题1");
  assert.equal(singleTree.children[0].children[0], "下一窗口");
  singleTree.props.onClick();
  assert.deepEqual(env.openSessionCalls, ["sess-c1"]);

  // 2b. 1 archived child -> disabled & no-op
  const archivedSingle = env.harness.render(reg.Component, makeProps("sess-single-archived", null));
  assert.equal(archivedSingle.props.disabled, true);
  assert.equal(archivedSingle.props.title, "该窗口已归档，请先在归档列表恢复");
  archivedSingle.props.onClick();
  assert.deepEqual(env.openSessionCalls, ["sess-c1"]);

  // 2c. 1 missing child -> disabled & no-op
  const deletedSingle = env.harness.render(reg.Component, makeProps("sess-single-deleted", null));
  assert.equal(deletedSingle.props.disabled, true);
  assert.equal(deletedSingle.props.title, "该窗口已不存在或已被删除");

  // 3. >=2 children (combining active projection + list projection + eventSource + reverse index + dedup + exclude self)
  const multiEs = createEventSource([
    makeHandoffToolResult({
      callId: "c_self",
      time: 5000,
      meta: { kind: "dsh-context-kit/handoff", status: "ok", mode: "handoff", newSessionId: "sess-multi", title: "自引用" }
    }),
    makeHandoffToolResult({
      callId: "c_archived",
      time: 2000,
      meta: { kind: "dsh-context-kit/handoff", status: "ok", mode: "dispatch", newSessionId: "sess-c3-archived", title: "旧归档" }
    }),
    makeHandoffToolResult({
      callId: "c_deleted",
      time: 500,
      meta: { kind: "dsh-context-kit/handoff", status: "ok", mode: "handoff", newSessionId: "sess-deleted-999", title: "已被删" }
    })
  ]);
  env.bindingsMap.set("sess-multi", { sessionId: "sess-multi", eventSource: multiEs });

  const multiProps = makeProps("sess-multi", [
    { sessionId: "sess-c1", title: "热切1", mode: "handoff", time: 1000 }
  ]);
  let multiTree = env.harness.render(reg.Component, multiProps);
  assert.equal(multiTree.type, "div");
  const triggerBtn = multiTree.children[0];
  assert.equal(triggerBtn.props["data-dsh-ck-action"], "go-next-menu-trigger");
  assert.equal(triggerBtn.props["aria-expanded"], false);
  // Count = 5: sess-c4-reverse(4000), sess-c2(3000), sess-c3-archived(2000), sess-c1(1000, ev.time beats updatedAt 99999), sess-deleted-999(500)
  assert.equal(triggerBtn.children[0].children[0], "下一窗口 (5)");
  assert.equal(multiTree.children[1], null);

  // Attach fake trigger DOM ref near right edge to verify clamped Portal positioning
  let triggerFocused = false;
  const insideWrapEl = { id: "wrap-child" };
  const insideMenuEl = { id: "menu-child" };
  const outsideEl = { id: "outside" };
  triggerBtn.props.ref.current = {
    getBoundingClientRect: () => ({ left: 1200, bottom: 34 }),
    focus: () => {
      triggerFocused = true;
    }
  };
  multiTree.props.ref.current = {
    contains: (target) => target === insideWrapEl
  };

  // Click trigger -> opens Portal dropdown on document.body
  triggerBtn.props.onClick();
  multiTree = env.harness.render(reg.Component, multiProps);
  assert.equal(multiTree.children[0].props["aria-expanded"], true);
  const portal = multiTree.children[1];
  assert.equal(portal.type, "__PORTAL__");
  assert.equal(portal.props.container, env.fakeDoc.body);

  const menuNode = portal.children[0];
  assert.equal(menuNode.props["data-dsh-ck-role"], "next-window-menu");
  // Clamped left: 1280 - 260 - 12 = 1008px
  assert.equal(menuNode.props.style.left, "1008px");
  assert.equal(menuNode.props.style.top, "40px");
  menuNode.props.ref.current = {
    contains: (target) => target === insideMenuEl,
    getBoundingClientRect: () => ({ width: 260, height: 180 })
  };

  // Menu items ordered newest-first (children[0] is header, children[1] is items array)
  const items = menuNode.children[1];
  assert.deepEqual(
    items.map((it) => it.props["data-dsh-ck-session-id"]),
    ["sess-c4-reverse", "sess-c2", "sess-c3-archived", "sess-c1", "sess-deleted-999"]
  );
  // Badges: 派单 / 热切 + 已归档 / 已删除
  assert.equal(items[0].children[0].children[0], "反向索引子窗");
  assert.equal(items[0].children[1].children[0].children[0], "派单");
  assert.equal(items[2].props.disabled, true);
  assert.equal(items[2].children[1].children[1].children[0], "已归档");
  assert.equal(items[3].children[0].children[0], "热切实时标题1");
  assert.equal(items[3].children[1].children[0].children[0], "热切");
  assert.equal(items[4].props.disabled, true);
  assert.equal(items[4].children[1].children[1].children[0], "已删除");

  // Listeners registered while open
  assert.equal(env.fakeDoc.listenerCount("pointerdown"), 1);
  assert.equal(env.fakeDoc.listenerCount("keydown"), 1);
  assert.equal(env.sandboxWindow.listenerCount("resize"), 1);
  assert.equal(env.sandboxWindow.listenerCount("scroll"), 1);

  // Disabled item click is a no-op and keeps menu open
  items[2].props.onClick();
  assert.deepEqual(env.openSessionCalls, ["sess-c1"]);

  // Inside pointerdown on wrapper or menu does NOT close
  env.fakeDoc.dispatchEvent("pointerdown", { target: insideWrapEl });
  env.fakeDoc.dispatchEvent("pointerdown", { target: insideMenuEl });
  multiTree = env.harness.render(reg.Component, multiProps);
  assert.equal(multiTree.children[0].props["aria-expanded"], true);

  // Outside pointerdown closes menu & cleans listeners
  env.fakeDoc.dispatchEvent("pointerdown", { target: outsideEl });
  multiTree = env.harness.render(reg.Component, multiProps);
  assert.equal(multiTree.children[0].props["aria-expanded"], false);
  assert.equal(env.fakeDoc.listenerCount(), 0);
  assert.equal(env.sandboxWindow.listenerCount(), 0);

  // Re-open and press Escape -> closes, calls preventDefault, restores focus
  multiTree.children[0].props.onClick();
  multiTree = env.harness.render(reg.Component, multiProps);
  assert.equal(multiTree.children[0].props["aria-expanded"], true);
  let escPrevented = false;
  env.fakeDoc.dispatchEvent("keydown", {
    key: "Escape",
    preventDefault() {
      escPrevented = true;
    }
  });
  assert.equal(escPrevented, true);
  assert.equal(triggerFocused, true);
  multiTree = env.harness.render(reg.Component, multiProps);
  assert.equal(multiTree.children[0].props["aria-expanded"], false);
  assert.equal(env.fakeDoc.listenerCount(), 0);

  // Re-open and click active menu item -> opens session and closes menu
  multiTree.children[0].props.onClick();
  multiTree = env.harness.render(reg.Component, multiProps);
  multiTree.children[1].children[0].children[1][1].props.onClick();
  assert.deepEqual(env.openSessionCalls, ["sess-c1", "sess-c2"]);
  multiTree = env.harness.render(reg.Component, multiProps);
  assert.equal(multiTree.children[0].props["aria-expanded"], false);

  // Re-open then switch session -> closes synchronously & cleans listeners
  multiTree.children[0].props.onClick();
  multiTree = env.harness.render(reg.Component, multiProps);
  assert.equal(multiTree.children[0].props["aria-expanded"], true);
  const switchedTree = env.harness.render(reg.Component, makeProps("sess-single", null));
  assert.equal(switchedTree.type, "button");
  assert.equal(env.fakeDoc.listenerCount(), 0);
  assert.equal(env.sandboxWindow.listenerCount(), 0);

  // 4. Late-arriving eventSource binding and replacement unsubscribes old source cleanly
  const lateProps = makeProps("sess-late-next", null);
  assert.equal(env.harness.render(reg.Component, lateProps), null);
  const lateEs1 = createEventSource([
    makeHandoffToolResult({
      callId: "c_late_1",
      time: 100,
      meta: { kind: "dsh-context-kit/handoff", status: "ok", mode: "handoff", newSessionId: "sess-c1", title: "延迟1" }
    })
  ]);
  env.bindingsMap.set("sess-late-next", { sessionId: "sess-late-next", eventSource: lateEs1 });
  env.sessionsListStore.setSnapshot({
    ...env.sessionsListStore.getSnapshot(),
    ids: [...env.sessionsListStore.getSnapshot().ids, "sess-late-next"]
  });
  const afterLateBind = env.harness.render(reg.Component, lateProps);
  assert.equal(afterLateBind.type, "button");
  assert.equal(lateEs1.listenerCount(), 1);

  const lateEs2 = createEventSource([]);
  env.bindingsMap.set("sess-late-next", { sessionId: "sess-late-next", eventSource: lateEs2 });
  env.sessionsListStore.setSnapshot({ ...env.sessionsListStore.getSnapshot() });
  assert.equal(lateEs1.listenerCount(), 0);
  assert.equal(lateEs2.listenerCount(), 1);
  assert.equal(env.harness.render(reg.Component, lateProps), null);

  env.harness.unmount();
  env.dispose();
});

test("header next button falls back to inline menu when react-dom is unavailable", () => {
  const env = loadClientPlugin({
    withReactDom: false,
    initialSessionsSnapshot: {
      phase: "ready",
      ids: ["sess-p", "sess-a", "sess-b"],
      byId: {
        "sess-p": {
          sessionId: "sess-p",
          projectionValues: {
            handoffChildren: [
              { sessionId: "sess-a", title: "子窗A", mode: "handoff", time: 100 },
              { sessionId: "sess-b", title: "子窗B", mode: "dispatch", time: 200 }
            ]
          }
        },
        "sess-a": { sessionId: "sess-a", displayTitle: "子窗A" },
        "sess-b": { sessionId: "sess-b", displayTitle: "子窗B" }
      }
    }
  });

  const reg = env.slotsById.get("handoff-go-next");
  const props = {
    sessionId: "sess-p",
    useProjection: () => undefined,
    useSessions: (selector) => selector(env.sessionsListStore.getSnapshot()),
    t: (k) => env.localeDicts.get("dshContextKit").zh[k],
    ...reg.meta.inject("sess-p")
  };

  let tree = env.harness.render(reg.Component, props);
  tree.children[0].props.onClick();
  tree = env.harness.render(reg.Component, props);
  assert.equal(tree.children[1].type, "div");
  assert.equal(tree.children[1].props["data-dsh-ck-role"], "next-window-menu");

  env.harness.unmount();
  env.dispose();
});

test("header next button maintains transitive order across timed/untimed items, merges empty byId with projectionsBySession, and avoids subscription leaks on throwing getSnapshot", () => {
  const env = loadClientPlugin({
    initialSessionsSnapshot: {
      phase: "ready",
      ids: ["sess-mix", "sess-t300", "sess-notime-1", "sess-t100", "sess-notime-2"],
      byId: {
        "sess-mix": {
          sessionId: "sess-mix",
          projectionValues: {
            handoffChildren: []
          }
        },
        "sess-t300": { sessionId: "sess-t300", displayTitle: "时间300" },
        "sess-notime-1": { sessionId: "sess-notime-1", displayTitle: "无时间1" },
        "sess-t100": { sessionId: "sess-t100", displayTitle: "时间100" },
        "sess-notime-2": { sessionId: "sess-notime-2", displayTitle: "无时间2" }
      },
      projectionsBySession: {
        "sess-mix": {
          values: {
            handoffChildren: [
              { sessionId: "sess-t300", title: "时间300", mode: "handoff", time: 300 },
              { sessionId: "sess-notime-1", title: "无时间1", mode: "handoff" },
              { sessionId: "sess-t100", title: "时间100", mode: "dispatch", time: 100 },
              { sessionId: "sess-notime-2", title: "无时间2", mode: "dispatch" }
            ]
          }
        }
      }
    }
  });

  // 1. Throwing eventSource.getSnapshot() on both back & next buttons must not crash or leak listeners
  let backThrowingUnsubscribed = 0;
  let nextThrowingUnsubscribed = 0;
  const throwingBackEs = {
    getSnapshot() {
      throw new Error("boom back snapshot");
    },
    subscribe() {
      return () => {
        backThrowingUnsubscribed += 1;
      };
    }
  };
  const throwingNextEs = {
    getSnapshot() {
      throw new Error("boom next snapshot");
    },
    subscribe() {
      return () => {
        nextThrowingUnsubscribed += 1;
      };
    }
  };
  env.bindingsMap.set("sess-throw-back", { sessionId: "sess-throw-back", eventSource: throwingBackEs });
  env.bindingsMap.set("sess-mix", { sessionId: "sess-mix", eventSource: throwingNextEs });

  const backReg = env.slotsById.get("handoff-back-parent");
  const backTree = env.harness.render(backReg.Component, {
    sessionId: "sess-throw-back",
    useProjection: () => null,
    useSessions: (selector) => selector(env.sessionsListStore.getSnapshot()),
    t: (k) => env.localeDicts.get("dshContextKit").zh[k],
    ...backReg.meta.inject("sess-throw-back")
  });
  assert.equal(backTree, null);
  env.harness.unmount();
  assert.equal(backThrowingUnsubscribed, 1);

  // 2. Empty byId[] does NOT mask projectionsBySession, and timed entries strictly rank before untimed
  const nextReg = env.slotsById.get("handoff-go-next");
  const nextProps = {
    sessionId: "sess-mix",
    useProjection: () => null,
    useSessions: (selector) => selector(env.sessionsListStore.getSnapshot()),
    t: (k) => env.localeDicts.get("dshContextKit").zh[k],
    ...nextReg.meta.inject("sess-mix")
  };
  let tree = env.harness.render(nextReg.Component, nextProps);
  assert.equal(tree.children[0].children[0].children[0], "下一窗口 (4)");
  tree.children[0].props.onClick();
  tree = env.harness.render(nextReg.Component, nextProps);
  const items = tree.children[1].children[0].children[1];
  assert.deepEqual(
    items.map((it) => it.props["data-dsh-ck-session-id"]),
    ["sess-t300", "sess-t100", "sess-notime-2", "sess-notime-1"]
  );

  env.harness.unmount();
  assert.equal(nextThrowingUnsubscribed, 1);
  env.dispose();
});

test("setupAutoJump rolls back partial subscriptions on subscribe error and retries eventSource after transient subscribe failure", async () => {
  // 1. sessions.list.subscribe throwing rolls back selection subscription cleanly
  {
    const source = readFileSync(CLIENT_FILE, "utf8");
    const harness = createHookHarness();
    const fakeDoc = createFakeDocument();
    const selectionStore = createObservableStore({ sessionId: "sess-1" });
    let registeredModule = null;
    const effectCleanups = [];

    vm.runInNewContext(
      source,
      {
        window: {
          __ModuleLoader__: {
            load(mod) {
              registeredModule = mod;
            }
          }
        },
        document: fakeDoc,
        queueMicrotask,
        Date,
        Set,
        Map,
        JSON,
        Number,
        String,
        Boolean,
        Array,
        Object,
        Math,
        Error
      },
      { filename: CLIENT_FILE }
    );

    const pluginDef = registeredModule.factory((id) => {
      if (id === "react") return harness.React;
      throw new Error(`Unexpected client require(${id})`);
    });

    pluginDef.apply({
      slots: {
        inject() {
          return () => {};
        },
        register(meta, Component) {
          return { meta, Component };
        }
      },
      sessions: {
        list: {
          getSnapshot: () => ({ phase: "ready", ids: [], byId: {} }),
          subscribe() {
            throw new Error("simulated list subscribe error");
          }
        },
        binding: () => null
      },
      uiWorkspace: {
        selection: selectionStore,
        openSession: async () => true
      },
      locale: {
        register() {
          return () => {};
        }
      },
      effect(fn) {
        const c = fn();
        if (typeof c === "function") effectCleanups.push(c);
        return c;
      }
    });

    assert.equal(selectionStore.listenerCount(), 0);
    while (effectCleanups.length > 0) effectCleanups.pop()();
  }

  // 2. Transient eventSource.subscribe throw does not lock out future retries for same source
  {
    const env = loadClientPlugin({ initialSelection: { sessionId: "sess-retry" } });
    const baseEs = createEventSource();
    let failNextSubscribe = true;
    const flakyEs = {
      getSnapshot: baseEs.getSnapshot,
      listenerCount: baseEs.listenerCount,
      pushChange: baseEs.pushChange,
      subscribe(listener) {
        if (failNextSubscribe) {
          failNextSubscribe = false;
          throw new Error("transient eventSource subscribe error");
        }
        return baseEs.subscribe(listener);
      }
    };

    env.bindingsMap.set("sess-retry", { sessionId: "sess-retry", eventSource: flakyEs });
    env.sessionsListStore.setSnapshot({ phase: "ready", ids: ["sess-retry"], byId: {} });
    assert.equal(baseEs.listenerCount(), 0);

    // Subsequent sessionsList notification retries subscribing to the same eventSource instance
    env.sessionsListStore.setSnapshot({ phase: "ready", ids: ["sess-retry"], byId: {} });
    assert.equal(baseEs.listenerCount(), 1);

    baseEs.pushChange("append", [
      makeHandoffToolResult({
        callId: "call_retry_ok",
        meta: {
          kind: "dsh-context-kit/handoff",
          status: "ok",
          mode: "handoff",
          autoSwitch: true,
          newSessionId: "sess-retry-target"
        }
      })
    ]);
    await flushMicrotasks();
    assert.deepEqual(env.openSessionCalls, ["sess-retry-target"]);
    env.dispose();
  }
});
