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
  defaultSelection = { provider: "deepseek", model: "deepseek-chat", reasoningEffort: "medium" }
} = {}) {
  const registeredTools = [];
  const listeners = new Map();
  const createdCalls = [];
  const attachedCalls = [];
  const renameCalls = [];
  const pinnedIds = [];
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
    async create({ agentOptions, meta }) {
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
          return Promise.resolve();
        }
      };
      agentsMap.set(id, agentObj);
      sessionsMap.set(id, sessionObj);
      createdCalls.push({ id, agentOptions, meta });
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

  const ctx = {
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

  return {
    ctx,
    registeredTools,
    createdCalls,
    attachedCalls,
    renameCalls,
    pinnedIds,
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

test("same-workspace handoff creates, attaches, renames with live Session, pins, records lineage, prewarms read-only, and defers archive until idle", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-handoff-same-"));
  try {
    const handoffDir = join(dir, "_交接");
    mkdirSync(handoffDir, { recursive: true });
    const handoffFile = join(handoffDir, "handoff.md");
    // Include UTF-8 BOM to verify BOM stripping works cleanly
    writeFileSync(handoffFile, "\uFEFF# 交接单\n已完成只读调研，待下一窗口开工。\n", "utf8");

    const lineageFile = join(dir, "state", "handoff-lineage.json");
    const currentSession = { id: "sess-a", header: { cwd: dir } };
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
    assert.equal(res.prewarmed, true);
    assert.equal(res.archiveScheduled, true);
    assert.equal(res.uiOpened, true);
    assert.deepEqual(res.ancestors, ["sess-a"]);
    assert.equal(res.handoffFile, handoffFile);

    // Verify agents.create received cwd & lazy agentOptions getters
    assert.equal(env.createdCalls.length, 1);
    assert.equal(env.createdCalls[0].meta.cwd, dir);
    assert.equal(env.createdCalls[0].agentOptions.model, "deepseek-chat");

    // Verify attach & pin
    assert.deepEqual(env.attachedCalls, [{ workspaceId: "ws-a", sessionId: "new-sess-1" }]);
    assert.deepEqual(env.pinnedIds, ["new-sess-1"]);

    // Verify sessionTitle.rename received the LIVE Session object, NOT string sessionId
    assert.equal(env.renameCalls.length, 1);
    assert.equal(typeof env.renameCalls[0].session, "object");
    assert.equal(env.renameCalls[0].session.isLiveSessionObject, true);
    assert.equal(env.renameCalls[0].session.id, "new-sess-1");
    assert.equal(env.renameCalls[0].title, "阶段二实施窗口");

    // Verify UI jump called
    assert.deepEqual(env.uiOpenCalls, ["new-sess-1"]);

    // Verify background read-only prewarm prompt & zero disallowed session links
    assert.equal(env.followupCalls.length, 1);
    const prewarmText = env.followupCalls[0].msg.content[0].text;
    assert.ok(prewarmText.includes(handoffFile));
    assert.ok(prewarmText.includes("只读"));
    assert.ok(prewarmText.includes("等待用户指令"));
    assert.equal(prewarmText.includes(DISALLOWED_PROTOCOL), false);
    assert.equal(res.message.includes(DISALLOWED_PROTOCOL), false);

    const rendered = tool.output.render({}, res);
    assert.equal(rendered[0].type, "text");
    assert.equal(rendered[0].text.includes(DISALLOWED_PROTOCOL), false);

    // Verify lineage file persisted
    const lineageData = JSON.parse(readFileSync(lineageFile, "utf8"));
    assert.deepEqual(lineageData.sessions["new-sess-1"].ancestors, ["sess-a"]);
    assert.equal(lineageData.sessions["new-sess-1"].parentSessionId, "sess-a");

    // Verify deferred archive: NOT called synchronously during execute!
    assert.deepEqual(env.archiveCalls, []);
    assert.equal(env.archivedIds.has("sess-a"), false);

    // Transition another unrelated agent to idle -> should NOT archive sess-a
    env.ctx.emit("agent/status", { id: "other-agent" }, "idle");
    assert.deepEqual(env.archiveCalls, []);

    // Transition currentAgent to "running" -> still NOT archived
    env.ctx.emit("agent/status", currentAgent, "running");
    assert.deepEqual(env.archiveCalls, []);

    // Transition currentAgent to "idle" -> MUST archive sess-a once!
    currentAgent.status = "idle";
    env.ctx.emit("agent/status", currentAgent, "idle");
    assert.deepEqual(env.archiveCalls, ["sess-a"]);

    // Subsequent idle events must not double-archive
    env.ctx.emit("agent/status", currentAgent, "idle");
    assert.deepEqual(env.archiveCalls, ["sess-a"]);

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

    // 2. With forceNew: true (and dispatch mode) -> creates session, archiveCurrent defaults to false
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
    assert.equal(env.createdCalls.length, 1);
    assert.equal(env.createdCalls[0].meta.cwd, wsB);
    assert.equal(env.archiveCalls.length, 0);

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

    const res = await tool.execute({ title: "Timer Handoff", handoffFile }, { agent: curAgent });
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
    const hRes = await tool.execute({ title: "长回合交接", handoffFile }, { agent: curAgent });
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
    assert.equal(lockFailRes.archiveScheduled, true);
    assert.ok(lockFailRes.message.includes("谱系记录告警"));

    env.ctx.emit("dispose");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
