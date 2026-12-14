import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import * as handoffPlugin from "../src/handoff/index.js";

const DISALLOWED_PROTOCOL = "conversation" + "://";

/**
 * Create an isolated mock Cordis context & DSH services for testing session-handoff.
 */
function createMockDshEnv({
  workspaces = [],
  initialAgents = [],
  initialSessions = [],
  withUiWorkspace = true,
  withUnpinSession = true,
  unpinThrows = false,
  unpinReturnsFalse = false,
  strictProxy = false,
  followupRejects = false,
  defaultSelection = { provider: "deepseek", model: "deepseek-chat", reasoningEffort: "medium" }
} = {}) {
  const registeredTools = [];
  const listeners = new Map();
  const createdCalls = [];
  const attachedCalls = [];
  const renameCalls = [];
  const pinnedIds = [];
  const unpinnedIds = [];
  const unpinAttemptIds = [];
  const archivedIds = new Set();
  const archiveCalls = [];
  const followupCalls = [];
  const uiOpenCalls = [];

  const agentsMap = new Map(initialAgents.map((a) => [a.id, a]));
  const sessionsMap = new Map(initialSessions.map((s) => [s.id, s]));
  const titlesMap = new Map();
  for (const s of initialSessions) {
    if (s.title) titlesMap.set(s, { title: s.title });
  }
  for (const a of initialAgents) {
    if (a.session) {
      sessionsMap.set(a.session.id, a.session);
      if (a.session.title) titlesMap.set(a.session, { title: a.session.title });
    }
  }

  let nextSeq = 1;

  const wsObjects = workspaces.map((ws) => {
    const sessionIds = new Set(ws.sessionIds ?? []);
    return {
      id: ws.id,
      path: ws.path,
      cwd: ws.path,
      sessionIds,
      async attachSession(sid) {
        sessionIds.add(sid);
        attachedCalls.push({ workspaceId: ws.id, sessionId: sid });
      }
    };
  });

  const toolsSvc = {
    register(tool) {
      registeredTools.push(tool);
      return () => {};
    }
  };

  const agentsSvc = {
    get(id) {
      return agentsMap.get(id);
    },
    async create({ sessionId, agentOptions, meta, setup }) {
      const id = `new-sess-${nextSeq++}`;
      const sessionObj = {
        id,
        isLiveSessionObject: true,
        header: { cwd: meta?.cwd, origin: "user" }
      };
      const agentObj = {
        id,
        status: "idle",
        session: sessionObj,
        agentOptionsSnapshot: {
          provider: agentOptions?.provider,
          model: agentOptions?.model,
          reasoningEffort: agentOptions?.reasoningEffort
        },
        followup(msg) {
          followupCalls.push({ sessionId: id, msg });
          if (followupRejects) {
            return Promise.reject(new Error("simulated prewarm failure"));
          }
          return Promise.resolve();
        }
      };
      agentsMap.set(id, agentObj);
      sessionsMap.set(id, sessionObj);
      createdCalls.push({ id, sessionId, agentOptions, meta, setup });
      return { agent: agentObj };
    }
  };

  const sessionsSvc = {
    get(id) {
      return sessionsMap.get(id);
    }
  };

  const wsRegSvc = {
    archivedSessionIds: archivedIds,
    get(id) {
      return wsObjects.find((w) => w.id === id) ?? null;
    },
    async resolveByPath(targetPath) {
      const norm = String(targetPath ?? "").replace(/[\\/]+$/, "").toLowerCase();
      return (
        wsObjects.find((w) => w.path.replace(/[\\/]+$/, "").toLowerCase() === norm) ?? null
      );
    },
    async pinSession(sid) {
      pinnedIds.push(sid);
    },
    ...(withUnpinSession
      ? {
          async unpinSession(sid) {
            unpinAttemptIds.push(sid);
            if (unpinThrows) {
              throw new Error("simulated unpin failure");
            }
            if (unpinReturnsFalse) {
              return false;
            }
            unpinnedIds.push(sid);
          }
        }
      : {}),
    async archiveSession(sid) {
      archivedIds.add(sid);
      archiveCalls.push(sid);
    }
  };

  const sessionTitleSvc = {
    get(session) {
      return titlesMap.get(session);
    },
    async rename(session, title) {
      renameCalls.push({ session, title });
      if (session && typeof session === "object") {
        titlesMap.set(session, { title });
      }
    }
  };

  const agentDefaultModelSvc = {
    currentSelection() {
      return defaultSelection;
    }
  };

  const uiWorkspaceSvc = withUiWorkspace
    ? {
        async openSession(sid) {
          uiOpenCalls.push(sid);
          return true;
        }
      }
    : undefined;

  const services = new Map([
    ["tools", toolsSvc],
    ["agents", agentsSvc],
    ["sessions", sessionsSvc],
    ["workspaceRegistry", wsRegSvc],
    ["sessionTitle", sessionTitleSvc],
    ["agentDefaultModel", agentDefaultModelSvc]
  ]);
  if (uiWorkspaceSvc) {
    services.set("uiWorkspace", uiWorkspaceSvc);
  }

  const baseCtx = {
    tools: toolsSvc,
    agents: agentsSvc,
    sessions: sessionsSvc,
    get(name) {
      return services.get(name);
    },
    on(eventName, handler) {
      if (!listeners.has(eventName)) listeners.set(eventName, new Set());
      listeners.get(eventName).add(handler);
      return () => {
        listeners.get(eventName)?.delete(handler);
      };
    },
    emit(eventName, ...args) {
      const set = listeners.get(eventName);
      if (!set) return;
      for (const fn of Array.from(set)) {
        fn(...args);
      }
    }
  };

  const allowedDirectProps = new Set(["get", "on", "emit", "tools", "agents"]);
  const ctx = strictProxy
    ? new Proxy(baseCtx, {
        get(target, prop, receiver) {
          if (typeof prop === "string" && !allowedDirectProps.has(prop)) {
            throw new Error(`cannot get property "${prop}" without inject`);
          }
          return Reflect.get(target, prop, receiver);
        }
      })
    : baseCtx;

  return {
    ctx,
    registeredTools,
    createdCalls,
    attachedCalls,
    renameCalls,
    pinnedIds,
    unpinnedIds,
    unpinAttemptIds,
    archivedIds,
    archiveCalls,
    followupCalls,
    uiOpenCalls,
    agentsMap,
    sessionsMap
  };
}

/**
 * Validate a tool output object against tool.output.schema (strict additionalProperties: false).
 */
function assertMatchesOutputSchema(schema, value) {
  assert.equal(schema.type, "object");
  assert.equal(schema.additionalProperties, false);
  for (const req of schema.required ?? []) {
    assert.ok(Object.hasOwn(value, req), `Missing required output field: ${req}`);
  }
  const allowed = new Set(Object.keys(schema.properties));
  for (const key of Object.keys(value)) {
    assert.ok(allowed.has(key), `Unexpected output field under additionalProperties:false: ${key}`);
    assert.notEqual(value[key], undefined, `Output field ${key} must not be undefined`);
    const propSchema = schema.properties[key];
    if (propSchema.enum) {
      assert.ok(propSchema.enum.includes(value[key]), `Output field ${key} invalid enum value: ${value[key]}`);
    }
    if (propSchema.type === "string") {
      assert.equal(typeof value[key], "string", `Output field ${key} must be string`);
    } else if (propSchema.type === "boolean") {
      assert.equal(typeof value[key], "boolean", `Output field ${key} must be boolean`);
    } else if (propSchema.type === "array") {
      assert.ok(Array.isArray(value[key]), `Output field ${key} must be array`);
      if (propSchema.items?.type === "string") {
        for (const item of value[key]) {
          assert.equal(typeof item, "string", `Output array ${key} items must be string`);
        }
      }
    }
  }
  if (Array.isArray(value.conflicts)) {
    const itemSchema = schema.properties.conflicts.items;
    assert.equal(itemSchema.type, "object");
    assert.equal(itemSchema.additionalProperties, false);
    const itemAllowed = new Set(Object.keys(itemSchema.properties));
    for (const item of value.conflicts) {
      for (const req of itemSchema.required ?? []) {
        assert.ok(Object.hasOwn(item, req), `Missing required conflict field: ${req}`);
      }
      for (const k of Object.keys(item)) {
        assert.ok(itemAllowed.has(k), `Unexpected conflict field under additionalProperties:false: ${k}`);
        assert.notEqual(item[k], undefined, `Conflict field ${k} must not be undefined`);
      }
    }
  }
}

test("plugin exports metadata and registers session_handoff tool with strict output schema", async () => {
  assert.equal(handoffPlugin.name, "session-handoff");
  assert.deepEqual(handoffPlugin.inject, ["tools", "agents"]);
  assert.equal(typeof handoffPlugin.apply, "function");

  const env = createMockDshEnv();
  await handoffPlugin.apply(env.ctx, { lineageFile: join(tmpdir(), "unused-lineage.json") });
  assert.equal(env.registeredTools.length, 1);

  const tool = env.registeredTools[0];
  assert.equal(tool.name, "session_handoff");
  assert.equal(tool.output.schema.additionalProperties, false);
  assert.equal(typeof tool.output.render, "function");
});

test("returns error cleanly when handoffFile is missing or invalid UTF-8", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-handoff-missing-"));
  try {
    const lineageFile = join(dir, "lineage.json");
    const env = createMockDshEnv({
      workspaces: [{ id: "ws-main", path: dir, sessionIds: ["cur-1"] }]
    });
    await handoffPlugin.apply(env.ctx, { lineageFile });
    const tool = env.registeredTools[0];

    const exec = {
      agent: {
        id: "cur-1",
        status: "running",
        session: { id: "cur-1", header: { cwd: dir } }
      }
    };

    const resMissing = await tool.execute(
      { title: "接力窗口", handoffFile: "_交接/not-exist.md" },
      exec
    );
    assert.equal(resMissing.status, "error");
    assertMatchesOutputSchema(tool.output.schema, resMissing);
    assert.equal(env.createdCalls.length, 0);
    assert.equal(resMissing.message.includes(DISALLOWED_PROTOCOL), false);

    // Invalid UTF-8 byte sequence
    const badFile = join(dir, "bad.md");
    writeFileSync(badFile, Buffer.from([0xff, 0xfe, 0xfd]));
    const resBadUtf8 = await tool.execute({ title: "坏编码", handoffFile: badFile }, exec);
    assert.equal(resBadUtf8.status, "error");
    assertMatchesOutputSchema(tool.output.schema, resBadUtf8);
    assert.equal(env.createdCalls.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("same-workspace handoff creates, attaches, renames with live Session, pins new, unpins old without archiving, records lineage, and prewarms read-only", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-handoff-same-"));
  try {
    const handoffDir = join(dir, "_交接");
    mkdirSync(handoffDir, { recursive: true });
    const handoffFile = join(handoffDir, "handoff.md");
    // Include UTF-8 BOM to verify BOM stripping works cleanly
    writeFileSync(handoffFile, "\uFEFF# 交接单\n已完成只读调研，待下一窗口开工。\n", "utf8");

    const lineageFile = join(dir, "state", "handoff-lineage.json");
    const currentSession = { id: "sess-a", title: "阶段一调研窗口", header: { cwd: dir } };
    const currentAgent = { id: "sess-a", status: "running", session: currentSession };

    const env = createMockDshEnv({
      workspaces: [{ id: "ws-a", path: dir, sessionIds: ["sess-a"] }],
      initialAgents: [currentAgent],
      initialSessions: [currentSession],
      withUiWorkspace: true
    });

    await handoffPlugin.apply(env.ctx, { lineageFile, archiveFallbackMs: 60000 });
    const tool = env.registeredTools[0];

    const res = await tool.execute(
      {
        title: "阶段二实施窗口",
        handoffFile: "_交接/handoff.md"
      },
      { agent: currentAgent }
    );

    assert.equal(res.status, "ok");
    assertMatchesOutputSchema(tool.output.schema, res);
    assert.equal(res.mode, "handoff");
    assert.equal(res.newSessionId, "new-sess-1");
    assert.equal(res.pinned, true);
    assert.equal(res.unpinnedCurrent, true);
    assert.equal(res.prewarmed, true);
    assert.equal(res.archiveScheduled, false);
    assert.equal(res.uiOpened, true);
    assert.deepEqual(res.ancestors, ["sess-a"]);
    assert.equal(res.handoffFile, handoffFile);

    // Verify agents.create received minted UUID sessionId, cwd & lazy agentOptions getters
    assert.equal(env.createdCalls.length, 1);
    assert.match(env.createdCalls[0].sessionId, /^session-[0-9a-f-]{36}$/i);
    assert.equal(env.createdCalls[0].meta.cwd, dir);
    assert.equal(env.createdCalls[0].agentOptions.model, "deepseek-chat");

    // Verify attach, pin new & auto-unpin previous
    assert.deepEqual(env.attachedCalls, [{ workspaceId: "ws-a", sessionId: "new-sess-1" }]);
    assert.deepEqual(env.pinnedIds, ["new-sess-1"]);
    assert.deepEqual(env.unpinnedIds, ["sess-a"]);

    // Verify sessionTitle.rename received the LIVE Session object, NOT string sessionId
    assert.equal(env.renameCalls.length, 1);
    assert.equal(typeof env.renameCalls[0].session, "object");
    assert.equal(env.renameCalls[0].session.isLiveSessionObject, true);
    assert.equal(env.renameCalls[0].session.id, "new-sess-1");
    assert.equal(env.renameCalls[0].title, "阶段二实施窗口");

    // Verify UI jump called
    assert.deepEqual(env.uiOpenCalls, ["new-sess-1"]);

    // Verify background read-only prewarm prompt carries previous title, non-human notice source & zero disallowed session links
    assert.equal(env.followupCalls.length, 1);
    assert.equal(env.followupCalls[0].msg.source?.kind, "session-handoff");
    assert.equal(env.followupCalls[0].msg.source?.form, "notice");
    const prewarmText = env.followupCalls[0].msg.content[0].text;
    assert.ok(prewarmText.includes(handoffFile));
    assert.ok(prewarmText.includes("阶段一调研窗口"));
    assert.ok(prewarmText.includes("只读"));
    assert.ok(prewarmText.includes("等待用户指令"));
    assert.equal(prewarmText.includes(DISALLOWED_PROTOCOL), false);
    assert.ok(res.message.includes("阶段一调研窗口"));
    assert.ok(res.message.includes("取消置顶"));
    assert.equal(res.message.includes(DISALLOWED_PROTOCOL), false);

    const rendered = tool.output.render({}, res);
    assert.equal(rendered[0].type, "text");
    assert.equal(rendered[0].text.includes(DISALLOWED_PROTOCOL), false);

    // Verify lineage file persisted with parentTitle
    const lineageData = JSON.parse(readFileSync(lineageFile, "utf8"));
    assert.deepEqual(lineageData.sessions["new-sess-1"].ancestors, ["sess-a"]);
    assert.equal(lineageData.sessions["new-sess-1"].parentSessionId, "sess-a");
    assert.equal(lineageData.sessions["new-sess-1"].parentTitle, "阶段一调研窗口");

    // Verify default handoff does NOT archive old window even after returning to idle
    currentAgent.status = "idle";
    env.ctx.emit("agent/status", currentAgent, "idle");
    assert.deepEqual(env.archiveCalls, []);
    assert.equal(env.archivedIds.has("sess-a"), false);

    env.ctx.emit("dispose");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("explicit archiveCurrent: true skips unpinSession and defers archive strictly until idle", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-handoff-archive-"));
  try {
    const handoffFile = join(dir, "handoff.md");
    writeFileSync(handoffFile, "# Explicit archive\n", "utf8");
    const lineageFile = join(dir, "lineage.json");
    const currentSession = { id: "sess-arc", header: { cwd: dir } };
    const currentAgent = { id: "sess-arc", status: "running", session: currentSession };

    const env = createMockDshEnv({
      workspaces: [{ id: "ws-arc", path: dir, sessionIds: ["sess-arc"] }],
      initialAgents: [currentAgent],
      initialSessions: [currentSession]
    });

    await handoffPlugin.apply(env.ctx, { lineageFile, archiveFallbackMs: 60000 });
    const tool = env.registeredTools[0];

    const res = await tool.execute(
      { title: "显式归档新窗口", handoffFile, archiveCurrent: true },
      { agent: currentAgent }
    );

    assert.equal(res.status, "ok");
    assert.equal(res.archiveScheduled, true);
    assert.equal(res.unpinnedCurrent, false);
    assert.deepEqual(env.unpinnedIds, []);

    // Not archived synchronously or by unrelated agent idle
    assert.deepEqual(env.archiveCalls, []);
    env.ctx.emit("agent/status", { id: "other-agent" }, "idle");
    assert.deepEqual(env.archiveCalls, []);

    // Transition currentAgent to "idle" -> MUST archive once
    currentAgent.status = "idle";
    env.ctx.emit("agent/status", currentAgent, "idle");
    assert.deepEqual(env.archiveCalls, ["sess-arc"]);
    env.ctx.emit("agent/status", currentAgent, "idle");
    assert.deepEqual(env.archiveCalls, ["sess-arc"]);

    env.ctx.emit("dispose");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("multi-hop lineage chain across 2 handoffs accumulates ancestors and caps at 50", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-handoff-lineage-"));
  try {
    const handoffFile = join(dir, "handoff.md");
    writeFileSync(handoffFile, "# Hop handoff\n", "utf8");
    const lineageFile = join(dir, "handoff-lineage.json");

    const sess1 = { id: "hop-root", header: { cwd: dir } };
    const agent1 = { id: "hop-root", status: "running", session: sess1 };

    const env = createMockDshEnv({
      workspaces: [{ id: "ws-hop", path: dir, sessionIds: ["hop-root"] }],
      initialAgents: [agent1],
      initialSessions: [sess1]
    });
    await handoffPlugin.apply(env.ctx, { lineageFile, archiveFallbackMs: 60000 });
    const tool = env.registeredTools[0];

    // Hop 1: hop-root -> new-sess-1
    const res1 = await tool.execute({ title: "Hop 1", handoffFile }, { agent: agent1 });
    assert.equal(res1.status, "ok");
    assert.deepEqual(res1.ancestors, ["hop-root"]);

    // Hop 2: new-sess-1 -> new-sess-2
    const agent2 = env.agentsMap.get("new-sess-1");
    agent2.status = "running";
    const res2 = await tool.execute({ title: "Hop 2", handoffFile }, { agent: agent2 });
    assert.equal(res2.status, "ok");
    assert.deepEqual(res2.ancestors, ["hop-root", "new-sess-1"]);

    // Seed 52 ancestors on hop-heavy and verify cap at 50
    const existing = JSON.parse(readFileSync(lineageFile, "utf8"));
    existing.sessions["hop-heavy"] = {
      sessionId: "hop-heavy",
      ancestors: Array.from({ length: 52 }, (_, i) => `anc-${i}`)
    };
    writeFileSync(lineageFile, JSON.stringify(existing, null, 2), "utf8");

    const sessHeavy = { id: "hop-heavy", header: { cwd: dir } };
    const agentHeavy = { id: "hop-heavy", status: "running", session: sessHeavy };
    env.agentsMap.set("hop-heavy", agentHeavy);
    env.sessionsMap.set("hop-heavy", sessHeavy);

    const res3 = await tool.execute({ title: "Hop Cap", handoffFile }, { agent: agentHeavy });
    assert.equal(res3.status, "ok");
    assert.equal(res3.ancestors.length, 50);
    assert.equal(res3.ancestors[0], "anc-3");
    assert.equal(res3.ancestors[49], "hop-heavy");

    env.ctx.emit("dispose");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("cross-workspace collision detection blocks duplicate creation and forceNew: true overrides it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-handoff-cross-"));
  try {
    const wsA = join(dir, "ws-a");
    const wsB = join(dir, "ws-b");
    mkdirSync(wsA, { recursive: true });
    mkdirSync(wsB, { recursive: true });

    const handoffFile = join(wsA, "ticket.md");
    writeFileSync(handoffFile, "# 跨区工单\n", "utf8");
    const lineageFile = join(dir, "lineage.json");

    const curSess = { id: "hub-1", header: { cwd: wsA } };
    const curAgent = { id: "hub-1", status: "running", session: curSess };

    const activeTargetSess = { id: "target-active", title: "已有活跃窗口", header: { cwd: wsB } };
    const activeTargetAgent = { id: "target-active", status: "running", session: activeTargetSess };

    const archivedTargetSess = { id: "target-archived", title: "已归档旧窗", header: { cwd: wsB } };
    const archivedTargetAgent = { id: "target-archived", status: "idle", session: archivedTargetSess };

    const env = createMockDshEnv({
      workspaces: [
        { id: "ws-a", path: wsA, sessionIds: ["hub-1"] },
        { id: "ws-b", path: wsB, sessionIds: ["target-active", "target-archived"] }
      ],
      initialAgents: [curAgent, activeTargetAgent, archivedTargetAgent],
      initialSessions: [curSess, activeTargetSess, archivedTargetSess]
    });
    env.archivedIds.add("target-archived");

    await handoffPlugin.apply(env.ctx, { lineageFile, archiveFallbackMs: 60000 });
    const tool = env.registeredTools[0];

    // 1. Cross-workspace without forceNew -> conflict, excludes archived session
    const conflictRes = await tool.execute(
      {
        title: "跨区新工单",
        handoffFile,
        targetWorkspacePath: wsB
      },
      { agent: curAgent }
    );
    assert.equal(conflictRes.status, "conflict");
    assertMatchesOutputSchema(tool.output.schema, conflictRes);
    assert.equal(conflictRes.targetWorkspacePath, wsB);
    assert.equal(conflictRes.conflicts.length, 1);
    assert.equal(conflictRes.conflicts[0].sessionId, "target-active");
    assert.equal(conflictRes.conflicts[0].title, "已有活跃窗口");
    assert.equal(conflictRes.conflicts[0].status, "running");
    assert.equal(conflictRes.message.includes(DISALLOWED_PROTOCOL), false);
    assert.equal(env.createdCalls.length, 0);

    const renderedConflict = tool.output.render({}, conflictRes);
    assert.ok(renderedConflict[0].text.includes("target-active"));
    assert.equal(renderedConflict[0].text.includes(DISALLOWED_PROTOCOL), false);

    // 2. With forceNew: true (and dispatch mode) -> creates session, archiveCurrent & unpinnedCurrent default to false
    const forcedRes = await tool.execute(
      {
        title: "跨区强制派单",
        handoffFile,
        mode: "dispatch",
        targetWorkspacePath: wsB,
        forceNew: true
      },
      { agent: curAgent }
    );
    assert.equal(forcedRes.status, "ok");
    assertMatchesOutputSchema(tool.output.schema, forcedRes);
    assert.equal(forcedRes.mode, "dispatch");
    assert.equal(forcedRes.archiveScheduled, false);
    assert.equal(forcedRes.unpinnedCurrent, false);
    assert.equal(env.createdCalls.length, 1);
    assert.equal(env.createdCalls[0].meta.cwd, wsB);
    assert.equal(env.archiveCalls.length, 0);
    assert.deepEqual(env.unpinnedIds, []);

    // 3. Cross-workspace mode: "handoff" also defaults unpinnedCurrent to false (keeps Hub pinned)
    const crossHandoffRes = await tool.execute(
      {
        title: "跨区接力",
        handoffFile,
        mode: "handoff",
        targetWorkspacePath: wsB,
        forceNew: true
      },
      { agent: curAgent }
    );
    assert.equal(crossHandoffRes.status, "ok");
    assert.equal(crossHandoffRes.unpinnedCurrent, false);
    assert.deepEqual(env.unpinnedIds, []);

    env.ctx.emit("dispose");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fallback without uiWorkspace sets uiOpened: false and instructs user via sidebar title & handoffFile", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-handoff-noui-"));
  try {
    const handoffFile = join(dir, "handoff.md");
    writeFileSync(handoffFile, "# Fallback test\n", "utf8");
    const lineageFile = join(dir, "lineage.json");

    const curSess = { id: "sess-no-ui", header: { cwd: dir } };
    const curAgent = { id: "sess-no-ui", status: "running", session: curSess };

    // Also test clean fallback when workspace is NOT registered in wsReg
    const env = createMockDshEnv({
      workspaces: [],
      initialAgents: [curAgent],
      initialSessions: [curSess],
      withUiWorkspace: false
    });

    await handoffPlugin.apply(env.ctx, { lineageFile, archiveFallbackMs: 60000 });
    const tool = env.registeredTools[0];

    const res = await tool.execute(
      {
        title: "无UI回退新窗口",
        handoffFile
      },
      { agent: curAgent }
    );

    assert.equal(res.status, "ok");
    assertMatchesOutputSchema(tool.output.schema, res);
    assert.equal(res.uiOpened, false);
    assert.equal(res.targetWorkspacePath, dir);
    assert.ok(res.message.includes("无UI回退新窗口"));
    assert.ok(res.message.includes("左侧边栏"));
    assert.ok(res.message.includes(handoffFile));
    assert.equal(res.message.includes(DISALLOWED_PROTOCOL), false);

    env.ctx.emit("dispose");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("deferred archive fallback timer archives only after agent.status becomes idle", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-handoff-timer-"));
  try {
    const handoffFile = join(dir, "handoff.md");
    writeFileSync(handoffFile, "# Timer test\n", "utf8");
    const lineageFile = join(dir, "lineage.json");

    const curSess = { id: "sess-timer", header: { cwd: dir } };
    const curAgent = { id: "sess-timer", status: "running", session: curSess };

    const env = createMockDshEnv({
      workspaces: [{ id: "ws-t", path: dir, sessionIds: ["sess-timer"] }],
      initialAgents: [curAgent],
      initialSessions: [curSess]
    });

    await handoffPlugin.apply(env.ctx, { lineageFile, archiveFallbackMs: 30 });
    const tool = env.registeredTools[0];

    const res = await tool.execute(
      { title: "Timer Handoff", handoffFile, archiveCurrent: true },
      { agent: curAgent }
    );
    assert.equal(res.status, "ok");
    assert.equal(res.archiveScheduled, true);

    // Wait past 1 poll while still running -> must NOT archive
    await new Promise((r) => setTimeout(r, 45));
    assert.deepEqual(env.archiveCalls, []);

    // Now mark idle without emitting event -> fallback timer archives it
    curAgent.status = "idle";
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(env.archiveCalls, ["sess-timer"]);

    env.ctx.emit("dispose");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("preserves structurally invalid lineage file, serializes concurrent dispatches, and keeps idle listener after poll limit", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-handoff-reg-"));
  try {
    const wsA = join(dir, "ws-a");
    const wsB = join(dir, "ws-b");
    mkdirSync(wsA, { recursive: true });
    mkdirSync(wsB, { recursive: true });

    const handoffFile = join(wsA, "ticket.md");
    writeFileSync(handoffFile, "# Regression\n", "utf8");

    // 1. Structurally invalid lineage (sessions: []) must be preserved untouched
    const badLineageFile = join(dir, "bad-lineage.json");
    const badRaw = JSON.stringify({ version: 1, sessions: [] });
    writeFileSync(badLineageFile, badRaw, "utf8");

    const curSess = { id: "hub-reg", header: { cwd: wsA } };
    const curAgent = { id: "hub-reg", status: "running", session: curSess };
    const env = createMockDshEnv({
      workspaces: [
        { id: "ws-a", path: wsA, sessionIds: ["hub-reg"] },
        { id: "ws-b", path: wsB, sessionIds: [] }
      ],
      initialAgents: [curAgent],
      initialSessions: [curSess]
    });

    await handoffPlugin.apply(env.ctx, { lineageFile: badLineageFile, archiveFallbackMs: 5 });
    const tool = env.registeredTools[0];

    // 2. Concurrent dispatches to same empty ws-b -> second must hit conflict instead of double-create!
    const [r1, r2] = await Promise.all([
      tool.execute({ title: "并发派单1", handoffFile, mode: "dispatch", targetWorkspacePath: wsB }, { agent: curAgent }),
      tool.execute({ title: "并发派单2", handoffFile, mode: "dispatch", targetWorkspacePath: wsB }, { agent: curAgent })
    ]);
    assert.equal(r1.status, "ok");
    assert.equal(r2.status, "conflict");
    assert.equal(env.createdCalls.length, 1);
    assert.equal(readFileSync(badLineageFile, "utf8"), badRaw);
    assert.ok(r1.message.includes("谱系记录告警"));

    // 3. Long turn exceeding MAX_FALLBACK_POLLS (10 * 5ms) still archives when agent/status idle fires later
    const hRes = await tool.execute(
      { title: "长回合交接", handoffFile, archiveCurrent: true },
      { agent: curAgent }
    );
    assert.equal(hRes.status, "ok");
    await new Promise((r) => setTimeout(r, 80));
    assert.deepEqual(env.archiveCalls, []);

    curAgent.status = "idle";
    env.ctx.emit("agent/status", curAgent, "idle");
    assert.deepEqual(env.archiveCalls, ["hub-reg"]);

    env.ctx.emit("dispose");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("rejects unknown targetWorkspaceId even when path supplied, and still returns session on lineage lock timeout", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-handoff-r2-"));
  try {
    const wsDir = join(dir, "ws");
    mkdirSync(wsDir, { recursive: true });
    const handoffFile = join(wsDir, "handoff.md");
    writeFileSync(handoffFile, "# Round 2 Regression\n", "utf8");

    const lineageFile = join(dir, "lineage.json");
    const lockFile = `${lineageFile}.lock`;
    writeFileSync(lockFile, JSON.stringify({ token: "held", pid: 99999, ts: Date.now() }), "utf8");

    const curSess = { id: "sess-r2", header: { cwd: wsDir } };
    const curAgent = { id: "sess-r2", status: "running", session: curSess };
    const env = createMockDshEnv({
      workspaces: [{ id: "ws-valid", path: wsDir, sessionIds: ["sess-r2"] }],
      initialAgents: [curAgent],
      initialSessions: [curSess]
    });

    await handoffPlugin.apply(env.ctx, {
      lineageFile,
      archiveFallbackMs: 60000,
      lineageLockTimeoutMs: 30
    });
    const tool = env.registeredTools[0];

    // 1. Unknown targetWorkspaceId + valid targetWorkspacePath -> error, zero created
    const badIdRes = await tool.execute(
      {
        title: "无效ID测试",
        handoffFile,
        targetWorkspaceId: "ws-nonexistent",
        targetWorkspacePath: wsDir
      },
      { agent: curAgent }
    );
    assert.equal(badIdRes.status, "error");
    assert.equal(env.createdCalls.length, 0);

    // 2. Lineage lock timeout after session creation -> still returns ok with newSessionId & warning
    const lockFailRes = await tool.execute(
      {
        title: "锁超时容错",
        handoffFile
      },
      { agent: curAgent }
    );
    assert.equal(lockFailRes.status, "ok");
    assertMatchesOutputSchema(tool.output.schema, lockFailRes);
    assert.equal(lockFailRes.newSessionId, "new-sess-1");
    assert.equal(lockFailRes.prewarmed, true);
    assert.equal(lockFailRes.unpinnedCurrent, true);
    assert.equal(lockFailRes.archiveScheduled, false);
    assert.ok(lockFailRes.message.includes("谱系记录告警"));

    env.ctx.emit("dispose");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolves and mounts agentPresets via setup callback when agentPresets service is available", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-handoff-preset-"));
  try {
    const handoffFile = join(dir, "handoff.md");
    writeFileSync(handoffFile, "# Preset test\n", "utf8");
    const lineageFile = join(dir, "lineage.json");

    const curSess = { id: "sess-preset", header: { cwd: dir } };
    const curAgent = { id: "sess-preset", status: "running", session: curSess };
    const env = createMockDshEnv({
      workspaces: [{ id: "ws-p", path: dir, sessionIds: ["sess-preset"] }],
      initialAgents: [curAgent],
      initialSessions: [curSess]
    });

    const mounted = [];
    const presetsSvc = {
      presetForSession(sess) {
        return sess?.id === "sess-preset" ? "office-default" : undefined;
      },
      async resolve(id) {
        return { id: id || "fallback-preset" };
      },
      async mount(agentCtx, id) {
        mounted.push({ agentCtx, id });
      }
    };
    env.ctx.agentPresets = presetsSvc;

    await handoffPlugin.apply(env.ctx, { lineageFile, archiveFallbackMs: 60000 });
    const tool = env.registeredTools[0];
    const res = await tool.execute({ title: "预设接力", handoffFile }, { agent: curAgent });

    assert.equal(res.status, "ok");
    assert.equal(env.createdCalls.length, 1);
    assert.equal(env.createdCalls[0].meta.agentPreset, "office-default");
    assert.equal(typeof env.createdCalls[0].setup, "function");

    const fakeAgentCtx = { isAgentCtx: true };
    await env.createdCalls[0].setup(fakeAgentCtx);
    assert.deepEqual(mounted, [{ agentCtx: fakeAgentCtx, id: "office-default" }]);

    env.ctx.emit("dispose");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("apply is synchronous and defines session_handoff using valid DSH Value Schema DSL", () => {
  assert.equal(handoffPlugin.apply.constructor.name, "Function");

  const env = createMockDshEnv();
  let capturedRawSpec = null;
  const applyReturn = handoffPlugin.apply(env.ctx, {
    lineageFile: join(tmpdir(), "unused-dsl-lineage.json"),
    defineTool(spec) {
      capturedRawSpec = spec;
      return handoffPlugin.fallbackDefineTool(spec);
    }
  });
  assert.equal(applyReturn instanceof Promise, false);
  assert.equal(env.registeredTools.length, 1);
  assert.ok(capturedRawSpec);

  // 1. Validate raw parameters DSL is a flat property map without object wrapper
  const rawParams = capturedRawSpec.parameters;
  assert.equal(Object.hasOwn(rawParams, "type"), false);
  assert.equal(Object.hasOwn(rawParams, "properties"), false);
  assert.equal(Object.hasOwn(rawParams, "required"), false);
  assert.equal(Object.hasOwn(rawParams, "additionalProperties"), false);
  assert.equal(rawParams.title.required, true);
  assert.equal(rawParams.handoffFile.required, true);
  assert.equal(rawParams.unpinCurrent.type, "boolean");
  assert.equal(rawParams.archiveCurrent.default, false);

  const allowedDslKeys = new Set([
    "type",
    "description",
    "title",
    "default",
    "examples",
    "enum",
    "const",
    "required",
    "items",
    "properties",
    "additionalProperties"
  ]);
  for (const [propName, propSpec] of Object.entries(rawParams)) {
    assert.equal(typeof propSpec, "object", `parameter ${propName} must be object`);
    assert.notEqual(propSpec.required, false, `parameter ${propName} must not set required: false`);
    for (const key of Object.keys(propSpec)) {
      assert.ok(allowedDslKeys.has(key), `disallowed DSL key ${key} on parameter ${propName}`);
    }
  }

  // 2. Validate raw output.schema uses per-property required:true instead of object-level required:[]
  const rawOut = capturedRawSpec.output.schema;
  assert.equal(rawOut.type, "object");
  assert.equal(rawOut.additionalProperties, false);
  assert.equal(Object.hasOwn(rawOut, "required"), false);
  assert.equal(rawOut.properties.status.required, true);
  assert.equal(rawOut.properties.message.required, true);
  assert.equal(rawOut.properties.unpinnedCurrent.type, "boolean");

  const rawConflictItem = rawOut.properties.conflicts.items;
  assert.equal(rawConflictItem.type, "object");
  assert.equal(rawConflictItem.additionalProperties, false);
  assert.equal(Object.hasOwn(rawConflictItem, "required"), false);
  assert.equal(rawConflictItem.properties.sessionId.required, true);
  assert.equal(rawConflictItem.properties.title.required, true);
  assert.equal(rawConflictItem.properties.status.required, true);

  // 3. Verify compiled JSON Schema produced by fallbackDefineTool
  const compiledTool = env.registeredTools[0];
  assert.equal(compiledTool.parameters.type, "object");
  assert.deepEqual(compiledTool.parameters.required, ["title", "handoffFile"]);
  assert.equal(Object.hasOwn(compiledTool.parameters.properties.title, "required"), false);
  assert.equal(Object.hasOwn(compiledTool.parameters.properties.handoffFile, "required"), false);

  assert.equal(compiledTool.output.schema.type, "object");
  assert.equal(compiledTool.output.schema.additionalProperties, false);
  assert.deepEqual(compiledTool.output.schema.required, ["status", "message"]);
  assert.equal(Object.hasOwn(compiledTool.output.schema.properties.status, "required"), false);
  assert.equal(Object.hasOwn(compiledTool.output.schema.properties.message, "required"), false);
  assert.deepEqual(compiledTool.output.schema.properties.conflicts.items.required, [
    "sessionId",
    "title",
    "status"
  ]);
  assert.equal(
    Object.hasOwn(compiledTool.output.schema.properties.conflicts.items.properties.sessionId, "required"),
    false
  );

  // 4. Negative compiler tests rejecting invalid DSL specs
  assert.throws(() =>
    handoffPlugin.compileParameterSchemaSpec({
      type: "object",
      required: ["title"],
      properties: { title: { type: "string" } }
    })
  );
  assert.throws(() =>
    handoffPlugin.compileValueSchemaSpec({
      type: "object",
      additionalProperties: false,
      required: ["status"],
      properties: { status: { type: "string" } }
    })
  );
  assert.throws(() =>
    handoffPlugin.compileParameterSchemaSpec({
      title: { type: "string", required: false }
    })
  );
  assert.throws(() =>
    handoffPlugin.compileValueSchemaSpec({
      type: "object",
      properties: {}
    })
  );
  assert.throws(() =>
    handoffPlugin.compileValueSchemaSpec({
      type: "string",
      enum: [{}]
    })
  );
  assert.throws(() =>
    handoffPlugin.compileValueSchemaSpec({
      type: "integer",
      const: 1.5
    })
  );
  assert.throws(() =>
    handoffPlugin.compileValueSchemaSpec({
      type: "string",
      enum: ["a"],
      const: "b"
    })
  );

  env.ctx.emit("dispose");
});

test("strict Cordis Proxy without uiWorkspace/logger does not throw on first call and avoids duplicate creation", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-handoff-strict-proxy-"));
  try {
    const handoffFile = join(dir, "handoff.md");
    writeFileSync(handoffFile, "# Strict Cordis Proxy\n", "utf8");
    const lineageFile = join(dir, "lineage.json");

    const curSess = { id: "sess-strict", title: "严格代理原窗口", header: { cwd: dir } };
    const curAgent = { id: "sess-strict", status: "running", session: curSess };

    const env = createMockDshEnv({
      workspaces: [{ id: "ws-strict", path: dir, sessionIds: ["sess-strict"] }],
      initialAgents: [curAgent],
      initialSessions: [curSess],
      withUiWorkspace: false,
      strictProxy: true,
      followupRejects: true
    });

    await handoffPlugin.apply(env.ctx, { lineageFile });
    const tool = env.registeredTools[0];

    const res = await tool.execute(
      { title: "严格代理新窗口", handoffFile },
      { agent: curAgent }
    );
    await new Promise((r) => setTimeout(r, 15));

    assert.equal(res.status, "ok");
    assertMatchesOutputSchema(tool.output.schema, res);
    assert.equal(res.uiOpened, false);
    assert.equal(res.pinned, true);
    assert.equal(res.unpinnedCurrent, true);
    assert.equal(res.archiveScheduled, false);
    assert.equal(env.createdCalls.length, 1);
    assert.deepEqual(env.unpinnedIds, ["sess-strict"]);

    env.ctx.emit("dispose");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("unpinCurrent: false skips unpinSession and unpinSession errors degrade gracefully", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-handoff-unpin-opt-"));
  try {
    const handoffFile = join(dir, "handoff.md");
    writeFileSync(handoffFile, "# Unpin options\n", "utf8");
    const lineageFile = join(dir, "lineage.json");

    const curSess = { id: "sess-opt", header: { cwd: dir } };
    const curAgent = { id: "sess-opt", status: "running", session: curSess };

    const envOptOut = createMockDshEnv({
      workspaces: [{ id: "ws-opt", path: dir, sessionIds: ["sess-opt"] }],
      initialAgents: [curAgent],
      initialSessions: [curSess]
    });
    await handoffPlugin.apply(envOptOut.ctx, { lineageFile });
    const resOptOut = await envOptOut.registeredTools[0].execute(
      { title: "保留旧置顶", handoffFile, unpinCurrent: false },
      { agent: curAgent }
    );
    assert.equal(resOptOut.status, "ok");
    assert.equal(resOptOut.unpinnedCurrent, false);
    assert.deepEqual(envOptOut.unpinnedIds, []);
    envOptOut.ctx.emit("dispose");

    const envThrows = createMockDshEnv({
      workspaces: [{ id: "ws-err", path: dir, sessionIds: ["sess-opt"] }],
      initialAgents: [curAgent],
      initialSessions: [curSess],
      unpinThrows: true
    });
    await handoffPlugin.apply(envThrows.ctx, { lineageFile });
    const resThrows = await envThrows.registeredTools[0].execute(
      { title: "取消置顶容错", handoffFile },
      { agent: curAgent }
    );
    assert.equal(resThrows.status, "ok");
    assert.equal(resThrows.unpinnedCurrent, false);
    assert.equal(resThrows.pinned, true);
    assert.deepEqual(envThrows.unpinAttemptIds, ["sess-opt"]);
    envThrows.ctx.emit("dispose");

    const envReturnsFalse = createMockDshEnv({
      workspaces: [{ id: "ws-ret-false", path: dir, sessionIds: ["sess-opt"] }],
      initialAgents: [curAgent],
      initialSessions: [curSess],
      unpinReturnsFalse: true
    });
    await handoffPlugin.apply(envReturnsFalse.ctx, { lineageFile });
    const resReturnsFalse = await envReturnsFalse.registeredTools[0].execute(
      { title: "取消置顶返回false", handoffFile },
      { agent: curAgent }
    );
    assert.equal(resReturnsFalse.status, "ok");
    assert.equal(resReturnsFalse.unpinnedCurrent, false);
    assert.deepEqual(envReturnsFalse.unpinAttemptIds, ["sess-opt"]);
    assert.deepEqual(envReturnsFalse.unpinnedIds, []);
    envReturnsFalse.ctx.emit("dispose");

    const envMissingMethod = createMockDshEnv({
      workspaces: [{ id: "ws-no-unpin", path: dir, sessionIds: ["sess-opt"] }],
      initialAgents: [curAgent],
      initialSessions: [curSess],
      withUnpinSession: false
    });
    await handoffPlugin.apply(envMissingMethod.ctx, { lineageFile });
    const resMissingMethod = await envMissingMethod.registeredTools[0].execute(
      { title: "无取消置顶接口", handoffFile },
      { agent: curAgent }
    );
    assert.equal(resMissingMethod.status, "ok");
    assert.equal(resMissingMethod.unpinnedCurrent, false);
    assert.equal(resMissingMethod.pinned, true);
    envMissingMethod.ctx.emit("dispose");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("post-creation failures (attachSession/rename/pinSession getter/sessions.get/createUserMessage) still return ok with newSessionId to prevent duplicate creation", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-handoff-post-fail-"));
  try {
    const handoffFile = join(dir, "handoff.md");
    writeFileSync(handoffFile, "# Post-create faults\n", "utf8");
    const lineageFile = join(dir, "lineage.json");

    const curSess = { id: "sess-post", header: { cwd: dir } };
    const curAgent = { id: "sess-post", status: "running", session: curSess };
    const env = createMockDshEnv({
      workspaces: [{ id: "ws-post", path: dir, sessionIds: ["sess-post"] }],
      initialAgents: [curAgent],
      initialSessions: [curSess],
      withUiWorkspace: false
    });

    const ws = env.ctx.get("workspaceRegistry").get("ws-post");
    ws.attachSession = async () => {
      throw new Error("attach fail");
    };
    const wsReg = env.ctx.get("workspaceRegistry");
    Object.defineProperty(wsReg, "pinSession", {
      get() {
        throw new Error("pin getter fail");
      },
      configurable: true
    });
    env.ctx.get("sessionTitle").rename = async () => {
      throw new Error("rename fail");
    };
    let sessionsGetCalls = 0;
    env.ctx.get("sessions").get = () => {
      sessionsGetCalls++;
      throw new Error("sessions.get fail");
    };

    await handoffPlugin.apply(env.ctx, {
      lineageFile,
      createUserMessage() {
        throw new Error("createUserMessage fail");
      }
    });

    const tool = env.registeredTools[0];
    // Pass { sessionId, cwd } without agent/session so sessions.get is genuinely invoked
    const res = await tool.execute(
      { title: "创建后容错窗口", handoffFile },
      { sessionId: "sess-post", cwd: dir }
    );

    assert.equal(res.status, "ok");
    assertMatchesOutputSchema(tool.output.schema, res);
    assert.equal(res.newSessionId, "new-sess-1");
    assert.equal(res.pinned, false);
    assert.equal(res.prewarmed, false);
    assert.equal(res.unpinnedCurrent, true);
    assert.equal(env.createdCalls.length, 1);
    assert.ok(sessionsGetCalls > 0, "sessions.get should be exercised when agent.session is absent");
    assert.ok(res.message.includes("附属操作告警"));
    assert.ok(res.message.includes("attach fail"));
    assert.ok(res.message.includes("rename fail"));
    assert.ok(res.message.includes("pin getter fail"));
    assert.ok(res.message.includes("左侧边栏可见性暂未确认"));
    assert.equal(res.message.includes("可在左侧边栏工作区列表找到"), false);

    // Verify assertMatchesOutputSchema rejects wrong field types/enums
    assert.throws(() =>
      assertMatchesOutputSchema(tool.output.schema, { status: "bogus", message: "bad" })
    );
    assert.throws(() =>
      assertMatchesOutputSchema(tool.output.schema, { status: "ok", pinned: "true", message: "bad" })
    );

    env.ctx.emit("dispose");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
