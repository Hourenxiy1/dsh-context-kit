import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import * as handoffPlugin from "../src/handoff/index.js";
import * as goGuardPlugin from "../src/go-guard/index.js";
import { EVENT_READ_ERROR } from "../src/shared/go-intent.js";

const DISALLOWED_PROTOCOL = "conversation" + "://";

/**
 * Create an isolated mock Cordis context & DSH services for testing session-handoff.
 */
function createMockDshEnv({
  workspaces = [],
  environments = undefined,
  resolveBySession = undefined,
  resolveByPathThrows = false,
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
    const obj = {
      id: ws.id,
      ...(ws.path !== undefined ? { path: ws.path } : {}),
      ...(ws.cwd !== undefined ? { cwd: ws.cwd } : ws.path !== undefined ? { cwd: ws.path } : {}),
      ...(ws.defaultEnvironmentId !== undefined ? { defaultEnvironmentId: ws.defaultEnvironmentId } : {}),
      sessionIds,
      async attachSession(sid) {
        sessionIds.add(sid);
        attachedCalls.push({ workspaceId: ws.id, sessionId: sid });
      }
    };
    return obj;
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
    ...(environments !== undefined ? { environments } : {}),
    get(id) {
      return wsObjects.find((w) => w.id === id) ?? null;
    },
    ...(resolveBySession
      ? {
          async resolveBySession(sid) {
            if (typeof resolveBySession === "function") {
              return resolveBySession(sid, wsObjects);
            }
            return wsObjects.find((w) => w.sessionIds.has(sid)) ?? null;
          }
        }
      : {}),
    async resolveByPath(targetPath) {
      if (resolveByPathThrows) {
        throw new Error(`ENOENT: realpathNormalize failed for ${String(targetPath)}`);
      }
      const norm = String(targetPath ?? "").replace(/[\\/]+$/, "").toLowerCase();
      return (
        wsObjects.find(
          (w) => typeof w.path === "string" && w.path.replace(/[\\/]+$/, "").toLowerCase() === norm
        ) ?? null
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

test("HANDOFF_PARENT_PROJECTION folds user/message source cleanly, validates schemas, and mounts with or without ctx.inject", async () => {
  // 1. parseHandoffParentRecord positive & negative validation
  assert.equal(handoffPlugin.parseHandoffParentRecord(null), null);
  assert.deepEqual(
    handoffPlugin.parseHandoffParentRecord({
      parentSessionId: " sess-p1 ",
      parentTitle: " 父标题 ",
      handoffFile: " /tmp/h.md ",
      mode: "handoff"
    }),
    {
      parentSessionId: "sess-p1",
      parentTitle: "父标题",
      handoffFile: "/tmp/h.md",
      mode: "handoff"
    }
  );
  assert.throws(() => handoffPlugin.parseHandoffParentRecord("bad"));
  assert.throws(() => handoffPlugin.parseHandoffParentRecord([]));
  assert.throws(() => handoffPlugin.parseHandoffParentRecord({ parentSessionId: "" }));
  assert.throws(() => handoffPlugin.parseHandoffParentRecord({ parentSessionId: "p", mode: "other" }));

  // 2. Projection init/apply reference stability & wire schema
  const proj = handoffPlugin.HANDOFF_PARENT_PROJECTION;
  assert.equal(proj.key, "handoffParent");
  assert.equal(proj.stateVersion, 1);
  assert.equal(proj.wire.summary, true);

  let state = proj.init();
  assert.equal(state, null);
  state = proj.apply(state, { type: "assistant/message", data: {} });
  assert.equal(state, null);
  state = proj.apply(state, { type: "user/message", data: { source: { kind: "user" } } });
  assert.equal(state, null);

  const folded = proj.apply(state, {
    type: "user/message",
    data: {
      source: {
        kind: "session-handoff",
        form: "notice",
        parentSessionId: "sess-root-1",
        parentTitle: "阶段一窗口",
        handoffFile: "_交接/h.md",
        mode: "handoff"
      }
    }
  });
  assert.deepEqual(folded, {
    parentSessionId: "sess-root-1",
    parentTitle: "阶段一窗口",
    handoffFile: "_交接/h.md",
    mode: "handoff"
  });
  assert.equal(proj.stateSchema.parse(folded).parentSessionId, "sess-root-1");
  assert.equal(proj.wire.viewSchema.parse(proj.wire.view(folded)).parentTitle, "阶段一窗口");

  // Once settled, subsequent events preserve exact reference identity
  const sameRef = proj.apply(folded, {
    type: "user/message",
    data: { source: { kind: "session-handoff", parentSessionId: "sess-other" } }
  });
  assert.equal(sameRef, folded);

  // 3. Registration via ctx.inject(["sessionProjections"], ...) and disposal
  const registeredDefs = [];
  let projDisposed = 0;
  const envWithInject = createMockDshEnv();
  const projSvc = {
    register(def) {
      registeredDefs.push(def);
      const release = () => {
        projDisposed += 1;
      };
      return Object.assign(release, {
        then: (fn) => Promise.resolve({ dispose: release }).then(fn),
        catch: () => {},
        finally: () => {}
      });
    }
  };
  envWithInject.ctx.inject = (deps, cb) => {
    assert.deepEqual(deps, ["sessionProjections"]);
    return cb({
      get: (name) => (name === "sessionProjections" ? projSvc : undefined)
    });
  };
  handoffPlugin.apply(envWithInject.ctx, { lineageFile: join(tmpdir(), "unused-proj.json") });
  assert.deepEqual(
    registeredDefs.map((d) => d.key),
    ["handoffParent", "handoffChildren"]
  );
  envWithInject.ctx.emit("dispose");
  assert.equal(projDisposed, 2);

  // 4. Fallback registration without ctx.inject (using ctx.get("sessionProjections"))
  const fallbackDefs = [];
  let fallbackDisposed = 0;
  const envDirect = createMockDshEnv();
  const origGet = envDirect.ctx.get.bind(envDirect.ctx);
  envDirect.ctx.get = (name) =>
    name === "sessionProjections"
      ? {
          register(def) {
            fallbackDefs.push(def);
            return () => {
              fallbackDisposed += 1;
            };
          }
        }
      : origGet(name);
  handoffPlugin.apply(envDirect.ctx, { lineageFile: join(tmpdir(), "unused-proj2.json") });
  assert.deepEqual(
    fallbackDefs.map((d) => d.key),
    ["handoffParent", "handoffChildren"]
  );
  envDirect.ctx.emit("dispose");
  assert.equal(fallbackDisposed, 2);

  // 5. Async Promise<() => void> registration: both settled-before-dispose and disposed-before-settle
  {
    let asyncDisposed = 0;
    const envAsync = createMockDshEnv();
    const origGetAsync = envAsync.ctx.get.bind(envAsync.ctx);
    envAsync.ctx.get = (name) =>
      name === "sessionProjections"
        ? {
            register() {
              return Promise.resolve(() => {
                asyncDisposed += 1;
              });
            }
          }
        : origGetAsync(name);
    handoffPlugin.apply(envAsync.ctx, { lineageFile: join(tmpdir(), "unused-proj3.json") });
    await Promise.resolve();
    envAsync.ctx.emit("dispose");
    assert.equal(asyncDisposed, 2);
  }
  {
    let lateDisposed = 0;
    const resolvers = [];
    const envLate = createMockDshEnv();
    const origGetLate = envLate.ctx.get.bind(envLate.ctx);
    envLate.ctx.get = (name) =>
      name === "sessionProjections"
        ? {
            register() {
              return new Promise((r) => {
                resolvers.push(r);
              });
            }
          }
        : origGetLate(name);
    handoffPlugin.apply(envLate.ctx, { lineageFile: join(tmpdir(), "unused-proj4.json") });
    assert.equal(resolvers.length, 2);
    envLate.ctx.emit("dispose");
    assert.equal(lateDisposed, 0);
    for (const r of resolvers) {
      r(() => {
        lateDisposed += 1;
      });
    }
    await Promise.resolve();
    assert.equal(lateDisposed, 2);
  }

  // 6. Async Promise<{ dispose() }> registration: both settled-before-dispose and disposed-before-settle
  {
    let objDisposed = 0;
    const envObj = createMockDshEnv();
    const origGetObj = envObj.ctx.get.bind(envObj.ctx);
    envObj.ctx.get = (name) =>
      name === "sessionProjections"
        ? {
            register() {
              return Promise.resolve({
                dispose() {
                  objDisposed += 1;
                }
              });
            }
          }
        : origGetObj(name);
    handoffPlugin.apply(envObj.ctx, { lineageFile: join(tmpdir(), "unused-proj5.json") });
    await Promise.resolve();
    envObj.ctx.emit("dispose");
    assert.equal(objDisposed, 2);
  }
  {
    let lateObjDisposed = 0;
    const objResolvers = [];
    const envLateObj = createMockDshEnv();
    const origGetLateObj = envLateObj.ctx.get.bind(envLateObj.ctx);
    envLateObj.ctx.get = (name) =>
      name === "sessionProjections"
        ? {
            register() {
              return new Promise((r) => {
                objResolvers.push(r);
              });
            }
          }
        : origGetLateObj(name);
    handoffPlugin.apply(envLateObj.ctx, { lineageFile: join(tmpdir(), "unused-proj6.json") });
    assert.equal(objResolvers.length, 2);
    envLateObj.ctx.emit("dispose");
    assert.equal(lateObjDisposed, 0);
    for (const r of objResolvers) {
      r({
        dispose() {
          lateObjDisposed += 1;
        }
      });
    }
    await Promise.resolve();
    assert.equal(lateObjDisposed, 2);
  }
});

test("presentationMeta always returns lossless JSON and autoSwitch: false suppresses host uiWorkspace.openSession", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-handoff-v11-"));
  try {
    const wsA = join(dir, "ws-a");
    const wsB = join(dir, "ws-b");
    mkdirSync(wsA, { recursive: true });
    mkdirSync(wsB, { recursive: true });

    const handoffFile = join(wsA, "handoff.md");
    writeFileSync(handoffFile, "# v1.1 Meta Test\n", "utf8");
    const lineageFile = join(dir, "lineage.json");

    const curSess = { id: "sess-v11", title: "当前调试窗", header: { cwd: wsA } };
    const curAgent = { id: "sess-v11", status: "running", session: curSess };
    const env = createMockDshEnv({
      workspaces: [
        { id: "ws-a", path: wsA, sessionIds: ["sess-v11"] },
        { id: "ws-b", path: wsB, sessionIds: [] }
      ],
      initialAgents: [curAgent],
      initialSessions: [curSess],
      withUiWorkspace: true
    });

    await handoffPlugin.apply(env.ctx, { lineageFile });
    const tool = env.registeredTools[0];
    assert.equal(typeof tool.output.presentationMeta, "function");

    // 1. Same-workspace handoff with autoSwitch: false -> skips uiWorkspace.openSession
    const noAutoRes = await tool.execute(
      { title: "不自动跳转窗", handoffFile, autoSwitch: false },
      { agent: curAgent }
    );
    assert.equal(noAutoRes.status, "ok");
    assertMatchesOutputSchema(tool.output.schema, noAutoRes);
    assert.equal(noAutoRes.autoSwitch, false);
    assert.equal(noAutoRes.uiOpened, false);
    assert.equal(noAutoRes.parentSessionId, "sess-v11");
    assert.equal(noAutoRes.parentTitle, "当前调试窗");
    assert.deepEqual(env.uiOpenCalls, []);
    assert.ok(noAutoRes.message.includes("保持当前窗口不自动跳转"));

    const noAutoMeta = tool.output.presentationMeta({}, noAutoRes);
    assert.deepEqual(noAutoMeta, {
      kind: "dsh-context-kit/handoff",
      status: "ok",
      mode: "handoff",
      autoSwitch: false,
      newSessionId: "new-sess-1",
      title: "不自动跳转窗",
      parentSessionId: "sess-v11",
      parentTitle: "当前调试窗"
    });
    assert.equal(env.followupCalls[0].msg.source.parentSessionId, "sess-v11");
    assert.equal(env.followupCalls[0].msg.source.parentTitle, "当前调试窗");
    assert.equal(env.followupCalls[0].msg.source.handoffFile, handoffFile);
    assert.equal(env.followupCalls[0].msg.source.mode, "handoff");

    // 2. Cross-workspace dispatch defaults autoSwitch to false & does NOT openSession
    const dispatchRes = await tool.execute(
      { title: "跨区工单", handoffFile, mode: "dispatch", targetWorkspacePath: wsB },
      { agent: curAgent }
    );
    assert.equal(dispatchRes.status, "ok");
    assert.equal(dispatchRes.autoSwitch, false);
    assert.equal(dispatchRes.uiOpened, false);
    assert.deepEqual(env.uiOpenCalls, []);

    const dispatchMeta = tool.output.presentationMeta({}, dispatchRes);
    assert.equal(dispatchMeta.mode, "dispatch");
    assert.equal(dispatchMeta.autoSwitch, false);
    assert.equal(dispatchMeta.newSessionId, "new-sess-2");

    // 3. Same-workspace handoff when host uiWorkspace.openSession succeeds -> res.autoSwitch=true, presentationMeta.autoSwitch=false (prevents double jump)
    const hostJumpRes = await tool.execute(
      { title: "宿主直跳", handoffFile },
      { agent: curAgent }
    );
    assert.equal(hostJumpRes.status, "ok");
    assert.equal(hostJumpRes.autoSwitch, true);
    assert.equal(hostJumpRes.uiOpened, true);
    assert.deepEqual(env.uiOpenCalls, ["new-sess-3"]);
    const hostJumpMeta = tool.output.presentationMeta({}, hostJumpRes);
    assert.equal(hostJumpMeta.autoSwitch, false);

    // 4. Error & conflict presentationMeta never return undefined
    const errMeta = tool.output.presentationMeta({}, { status: "error", message: "boom" });
    assert.deepEqual(errMeta, {
      kind: "dsh-context-kit/handoff",
      status: "error",
      autoSwitch: false
    });
    const conflictMeta = tool.output.presentationMeta({}, { status: "conflict", conflicts: [], message: "busy" });
    assert.deepEqual(conflictMeta, {
      kind: "dsh-context-kit/handoff",
      status: "conflict",
      autoSwitch: false
    });

    env.ctx.emit("dispose");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("session_handoff DSL exposes autoExecute/autoExecuteDowngraded and defaults to read-only prewarm", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-handoff-auto-dsl-"));
  try {
    const handoffFile = join(dir, "handoff.md");
    writeFileSync(handoffFile, "# DSL check\n", "utf8");
    const lineageFile = join(dir, "lineage.json");

    let capturedRawSpec = null;
    const curSess = {
      id: "sess-dsl",
      header: { cwd: dir },
      events: [
        {
          seq: 0,
          type: "user/message",
          data: { content: [{ type: "text", text: "先热切" }], source: { kind: "user" } }
        }
      ]
    };
    const curAgent = { id: "sess-dsl", status: "running", session: curSess };
    const env = createMockDshEnv({
      workspaces: [{ id: "ws-dsl", path: dir, sessionIds: ["sess-dsl"] }],
      initialAgents: [curAgent],
      initialSessions: [curSess]
    });

    handoffPlugin.apply(env.ctx, {
      lineageFile,
      defineTool(spec) {
        capturedRawSpec = spec;
        return handoffPlugin.fallbackDefineTool(spec);
      }
    });
    assert.equal(capturedRawSpec.parameters.autoExecute.type, "boolean");
    assert.equal(capturedRawSpec.parameters.autoExecute.default, false);
    assert.equal(capturedRawSpec.output.schema.properties.autoExecute.type, "boolean");
    assert.equal(capturedRawSpec.output.schema.properties.autoExecuteDowngraded.type, "boolean");

    const tool = env.registeredTools[0];
    const res = await tool.execute({ title: "默认只读", handoffFile }, { agent: curAgent });
    assert.equal(res.status, "ok");
    assertMatchesOutputSchema(tool.output.schema, res);
    assert.equal(res.autoExecute, false);
    assert.equal(res.autoExecuteDowngraded, false);
    assert.equal(env.followupCalls[0].msg.source.autoExecute, undefined);
    assert.equal(env.followupCalls[0].msg.source.authorizedByParentSessionId, undefined);
    assert.ok(env.followupCalls[0].msg.content[0].text.includes("[只读预热 / READ-ONLY PREWARM]"));

    env.ctx.emit("dispose");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("session_handoff authorizes autoExecute under Rule A and Rule B with server dual-key source", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-handoff-auto-allow-"));
  try {
    const handoffFile = join(dir, "handoff.md");
    writeFileSync(handoffFile, "# Auto execute plan\n", "utf8");
    const lineageFile = join(dir, "lineage.json");

    const ruleAPhrases = ["热切新窗开工", "热切开工", "换窗直接执行", "热切过去按方案执行"];
    for (let i = 0; i < ruleAPhrases.length; i++) {
      const sid = `sess-rule-a-${i}`;
      const curSess = {
        id: sid,
        title: `Rule A 原窗 ${i}`,
        header: { cwd: dir },
        events: [
          {
            seq: 0,
            type: "user/message",
            data: { content: [{ type: "text", text: ruleAPhrases[i] }], source: { kind: "user" } }
          }
        ]
      };
      const curAgent = { id: sid, status: "running", session: curSess };
      const env = createMockDshEnv({
        workspaces: [{ id: `ws-a-${i}`, path: dir, sessionIds: [sid] }],
        initialAgents: [curAgent],
        initialSessions: [curSess]
      });
      handoffPlugin.apply(env.ctx, { lineageFile });
      const tool = env.registeredTools[0];
      const res = await tool.execute(
        { title: `直开窗-${i}`, handoffFile, autoExecute: true },
        { agent: curAgent }
      );
      assert.equal(res.status, "ok");
      assertMatchesOutputSchema(tool.output.schema, res);
      assert.equal(res.autoExecute, true, `expected Rule A pass for: ${ruleAPhrases[i]}`);
      assert.equal(res.autoExecuteDowngraded, false);
      const src = env.followupCalls[0].msg.source;
      assert.equal(src.kind, "session-handoff");
      assert.equal(src.form, "notice");
      assert.equal(src.autoExecute, true);
      assert.equal(src.parentSessionId, sid);
      assert.equal(src.authorizedByParentSessionId, sid);
      const prompt = env.followupCalls[0].msg.content[0].text;
      assert.ok(prompt.includes("[热切直接开工 / HANDOFF AUTO-EXECUTE]"));
      assert.ok(prompt.includes("追加时分后缀"));
      assert.ok(res.message.includes("直接开工"));
      env.ctx.emit("dispose");
    }

    const ruleBTexts = [
      "水位高了，换窗继续",
      "换个干净窗口接着",
      "直接干",
      "直接做吧"
    ];
    for (let i = 0; i < ruleBTexts.length; i++) {
      const sid = `sess-rule-b-${i}`;
      const curSess = {
        id: sid,
        header: { cwd: dir },
        events: [
          {
            seq: 0,
            type: "user/message",
            data: { content: [{ type: "text", text: "开工" }], source: { kind: "user" } }
          },
          {
            seq: 1,
            type: "user/message",
            data: { content: [{ type: "text", text: ruleBTexts[i] }], source: { kind: "user" } }
          }
        ]
      };
      const curAgent = { id: sid, status: "running", session: curSess };
      const env = createMockDshEnv({
        workspaces: [{ id: `ws-b-${i}`, path: dir, sessionIds: [sid] }],
        initialAgents: [curAgent],
        initialSessions: [curSess]
      });
      handoffPlugin.apply(env.ctx, { lineageFile });
      const res = await env.registeredTools[0].execute(
        { title: `续做窗-${i}`, handoffFile, autoExecute: true },
        { agent: curAgent }
      );
      assert.equal(res.status, "ok");
      assert.equal(res.autoExecute, true, `expected Rule B pass for: ${ruleBTexts[i]}`);
      assert.equal(res.autoExecuteDowngraded, false);
      env.ctx.emit("dispose");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("session_handoff strictly downgrades unauthorized autoExecute requests to read-only prewarm", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-handoff-auto-deny-"));
  try {
    const handoffFile = join(dir, "handoff.md");
    writeFileSync(handoffFile, "# Unauthorized test\n", "utf8");
    const lineageFile = join(dir, "lineage.json");

    const negativeScenarios = [
      {
        label: "only 先热切",
        events: [{ seq: 0, type: "user/message", data: { content: [{ type: "text", text: "先热切" }], source: { kind: "user" } } }]
      },
      {
        label: "question 能不能热切开工？",
        events: [{ seq: 0, type: "user/message", data: { content: [{ type: "text", text: "能不能热切开工？" }], source: { kind: "user" } } }]
      },
      {
        label: "negated 先别开工",
        events: [{ seq: 0, type: "user/message", data: { content: [{ type: "text", text: "先别开工" }], source: { kind: "user" } } }]
      },
      {
        label: "negated 不要直接执行",
        events: [{ seq: 0, type: "user/message", data: { content: [{ type: "text", text: "不要直接执行" }], source: { kind: "user" } } }]
      },
      {
        label: "system instructions mentioning 开工",
        events: [
          {
            seq: 0,
            type: "user/message",
            data: { content: [{ type: "text", text: "回复「开工」再落盘" }], source: { kind: "agent-instructions", form: "instructions" } }
          }
        ]
      },
      {
        label: "prior EXECUTING followed by 先热切",
        events: [
          { seq: 0, type: "user/message", data: { content: [{ type: "text", text: "开工" }], source: { kind: "user" } } },
          { seq: 1, type: "user/message", data: { content: [{ type: "text", text: "先热切" }], source: { kind: "user" } } }
        ]
      },
      {
        label: "EXECUTING then 暂停 then 换窗继续",
        events: [
          { seq: 0, type: "user/message", data: { content: [{ type: "text", text: "开工" }], source: { kind: "user" } } },
          { seq: 1, type: "user/message", data: { content: [{ type: "text", text: "暂停" }], source: { kind: "user" } } },
          { seq: 2, type: "user/message", data: { content: [{ type: "text", text: "换窗继续" }], source: { kind: "user" } } }
        ]
      },
      {
        label: "EXECUTING then continuation mixed with 只读待命",
        events: [
          { seq: 0, type: "user/message", data: { content: [{ type: "text", text: "开工" }], source: { kind: "user" } } },
          { seq: 1, type: "user/message", data: { content: [{ type: "text", text: "换窗继续，先只读待命" }], source: { kind: "user" } } }
        ]
      },
      {
        label: "EXECUTING then 换窗继续 then 继续",
        events: [
          { seq: 0, type: "user/message", data: { content: [{ type: "text", text: "开工" }], source: { kind: "user" } } },
          { seq: 1, type: "user/message", data: { content: [{ type: "text", text: "换窗继续" }], source: { kind: "user" } } },
          { seq: 2, type: "user/message", data: { content: [{ type: "text", text: "继续" }], source: { kind: "user" } } }
        ]
      },
      {
        label: "explicit stay in current window 不用热切，就在本窗开工",
        events: [
          { seq: 0, type: "user/message", data: { content: [{ type: "text", text: "不用热切，就在本窗开工" }], source: { kind: "user" } } }
        ]
      },
      {
        label: "explicit stay 留在当前窗口开工",
        events: [
          { seq: 0, type: "user/message", data: { content: [{ type: "text", text: "留在当前窗口开工" }], source: { kind: "user" } } }
        ]
      },
      {
        label: "热切开工，改成只读待命",
        events: [
          { seq: 0, type: "user/message", data: { content: [{ type: "text", text: "热切开工，改成只读待命" }], source: { kind: "user" } } }
        ]
      },
      {
        label: "EXECUTING then continuation question",
        events: [
          { seq: 0, type: "user/message", data: { content: [{ type: "text", text: "开工" }], source: { kind: "user" } } },
          { seq: 1, type: "user/message", data: { content: [{ type: "text", text: "换窗继续吗？" }], source: { kind: "user" } } }
        ]
      },
      {
        label: "auto-executed session without genuine human message",
        events: [
          {
            seq: 0,
            type: "user/message",
            data: {
              content: [{ type: "text", text: "auto execute" }],
              source: {
                kind: "session-handoff",
                form: "notice",
                parentSessionId: "grandparent",
                authorizedByParentSessionId: "grandparent",
                autoExecute: true
              }
            }
          }
        ]
      },
      {
        label: "unreadable events getter",
        customSession(sid) {
          return {
            id: sid,
            header: { cwd: dir },
            get events() {
              throw new Error("boom");
            }
          };
        }
      },
      {
        label: "eventAt read failure",
        customSession(sid) {
          return {
            id: sid,
            header: { cwd: dir },
            seq: 2,
            eventAt(idx) {
              if (idx === 1) throw new Error("transient read err");
              return { seq: 0, type: "user/message", data: { content: [{ type: "text", text: "开工" }], source: { kind: "user" } } };
            }
          };
        }
      }
    ];

    for (let i = 0; i < negativeScenarios.length; i++) {
      const sc = negativeScenarios[i];
      const sid = `sess-deny-${i}`;
      const curSess = sc.customSession
        ? sc.customSession(sid)
        : { id: sid, header: { cwd: dir }, events: sc.events };
      const curAgent = { id: sid, status: "running", session: curSess };
      const env = createMockDshEnv({
        workspaces: [{ id: `ws-d-${i}`, path: dir, sessionIds: [sid] }],
        initialAgents: [curAgent],
        initialSessions: [curSess]
      });
      handoffPlugin.apply(env.ctx, { lineageFile });
      const tool = env.registeredTools[0];
      const res = await tool.execute(
        { title: `降级窗-${i}`, handoffFile, autoExecute: true },
        { agent: curAgent }
      );
      assert.equal(res.status, "ok", sc.label);
      assertMatchesOutputSchema(tool.output.schema, res);
      assert.equal(res.autoExecute, false, `must downgrade: ${sc.label}`);
      assert.equal(res.autoExecuteDowngraded, true, `must flag downgrade: ${sc.label}`);
      assert.equal(env.followupCalls[0].msg.source.autoExecute, undefined, sc.label);
      assert.equal(env.followupCalls[0].msg.source.authorizedByParentSessionId, undefined, sc.label);
      assert.ok(env.followupCalls[0].msg.content[0].text.includes("[只读预热 / READ-ONLY PREWARM]"), sc.label);
      assert.ok(res.message.includes("降级"), sc.label);
      env.ctx.emit("dispose");
    }

    assert.equal(typeof EVENT_READ_ERROR, "symbol");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("end-to-end handoff + go-guard: authorized autoExecute unlocks new window writes and STOP re-locks; downgraded stays PLANNING", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-handoff-e2e-gg-"));
  try {
    const handoffFile = join(dir, "_交接", "plan.md");
    mkdirSync(join(dir, "_交接"), { recursive: true });
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(handoffFile, "# E2E Plan\n", "utf8");
    const lineageFile = join(dir, "lineage.json");
    const stateDir = join(dir, "go-guard-state");

    const parentAllow = {
      id: "parent-allow",
      header: { cwd: dir },
      events: [
        { seq: 0, type: "user/message", data: { content: [{ type: "text", text: "热切新窗开工" }], source: { kind: "user" } } }
      ]
    };
    const parentDeny = {
      id: "parent-deny",
      header: { cwd: dir },
      events: [
        { seq: 0, type: "user/message", data: { content: [{ type: "text", text: "先热切" }], source: { kind: "user" } } }
      ]
    };
    const agentAllow = { id: "parent-allow", status: "running", session: parentAllow };
    const agentDeny = { id: "parent-deny", status: "running", session: parentDeny };

    const env = createMockDshEnv({
      workspaces: [{ id: "ws-e2e", path: dir, sessionIds: ["parent-allow", "parent-deny"] }],
      initialAgents: [agentAllow, agentDeny],
      initialSessions: [parentAllow, parentDeny]
    });

    const toolExecuteHandlers = [];
    const origOn = env.ctx.on.bind(env.ctx);
    env.ctx.on = (ev, handler, opts) => {
      if (ev === "tools/execute") {
        toolExecuteHandlers.push(handler);
      }
      return origOn(ev, handler, opts);
    };
    const runToolsExecute = async (exec) => {
      let idx = 0;
      const run = async () => {
        if (idx >= toolExecuteHandlers.length) return { ok: true, passedThrough: true };
        return toolExecuteHandlers[idx++](exec, run);
      };
      return run();
    };

    handoffPlugin.apply(env.ctx, { lineageFile });
    goGuardPlugin.apply(env.ctx, { mode: "balanced", stateDir });
    const tool = env.registeredTools[0];

    // 0. Parent receiving "热切新窗开工" MUST still be blocked from writing formal files directly,
    //    while allowed to write _交接/ and call session_handoff
    env.ctx.emit("session/event", parentAllow, parentAllow.events[0]);
    const parentWriteBlocked = await runToolsExecute({
      session: parentAllow,
      tool: "write",
      arguments: { path: "src/app.js", content: "should-not-write-in-parent" }
    });
    assert.equal(parentWriteBlocked?.error?.info?.code, "GO_GUARD_BLOCKED");
    assert.ok(parentWriteBlocked.error.message.includes("session_handoff"));

    const parentSafeDoc = await runToolsExecute({
      session: parentAllow,
      tool: "write",
      arguments: { path: "_交接/plan.md", content: "# E2E Plan\n" }
    });
    assert.equal(parentSafeDoc.passedThrough, true);

    // 1. Authorized autoExecute unlocks new window immediately, then human STOP re-locks it
    const okRes = await tool.execute(
      { title: "授权直开新窗", handoffFile, autoExecute: true },
      { agent: agentAllow }
    );
    assert.equal(okRes.autoExecute, true);
    const newSess1 = env.sessionsMap.get(okRes.newSessionId);
    newSess1.events = [
      {
        seq: 0,
        type: "user/message",
        data: env.followupCalls[0].msg
      }
    ];
    env.ctx.emit("session/event", newSess1, newSess1.events[0]);

    const writeAllowed = await runToolsExecute({
      session: newSess1,
      tool: "write",
      arguments: { path: "src/app.js", content: "updated" }
    });
    assert.equal(writeAllowed.passedThrough, true);

    const stopEv = {
      seq: 1,
      type: "user/message",
      data: { content: [{ type: "text", text: "暂停" }], source: { kind: "user" } }
    };
    newSess1.events.push(stopEv);
    env.ctx.emit("session/event", newSess1, stopEv);
    const writeBlockedAfterStop = await runToolsExecute({
      session: newSess1,
      tool: "write",
      arguments: { path: "src/app.js", content: "stopped" }
    });
    assert.equal(writeBlockedAfterStop?.error?.info?.code, "GO_GUARD_BLOCKED");

    // 2. Downgraded handoff keeps new window in PLANNING
    const denyRes = await tool.execute(
      { title: "越权降级新窗", handoffFile, autoExecute: true },
      { agent: agentDeny }
    );
    assert.equal(denyRes.autoExecute, false);
    assert.equal(denyRes.autoExecuteDowngraded, true);
    const newSess2 = env.sessionsMap.get(denyRes.newSessionId);
    newSess2.events = [
      {
        seq: 0,
        type: "user/message",
        data: env.followupCalls[1].msg
      }
    ];
    env.ctx.emit("session/event", newSess2, newSess2.events[0]);

    const writeBlockedDowngraded = await runToolsExecute({
      session: newSess2,
      tool: "write",
      arguments: { path: "src/app.js", content: "blocked" }
    });
    assert.equal(writeBlockedDowngraded?.error?.info?.code, "GO_GUARD_BLOCKED");

    env.ctx.emit("dispose");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("deferred archive fallback timer survives transient agentsSvc.get error and archives once idle", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-handoff-timer-err-"));
  try {
    const handoffFile = join(dir, "handoff.md");
    writeFileSync(handoffFile, "# Timer fault tolerance\n", "utf8");
    const lineageFile = join(dir, "lineage.json");

    const curSess = { id: "sess-timer-err", header: { cwd: dir } };
    const curAgent = { id: "sess-timer-err", status: "running", session: curSess };
    const env = createMockDshEnv({
      workspaces: [{ id: "ws-te", path: dir, sessionIds: ["sess-timer-err"] }],
      initialAgents: [curAgent],
      initialSessions: [curSess]
    });

    let shouldThrow = true;
    const origGet = env.ctx.get("agents").get;
    env.ctx.get("agents").get = (id) => {
      if (id === "sess-timer-err" && shouldThrow) {
        throw new Error("transient agentsSvc error");
      }
      return origGet(id);
    };

    handoffPlugin.apply(env.ctx, { lineageFile, archiveFallbackMs: 20 });
    const res = await env.registeredTools[0].execute(
      { title: "定时器异常容错", handoffFile, archiveCurrent: true },
      { agent: curAgent }
    );
    assert.equal(res.status, "ok");
    assert.equal(res.archiveScheduled, true);

    await new Promise((r) => setTimeout(r, 35));
    assert.deepEqual(env.archiveCalls, []);

    shouldThrow = false;
    curAgent.status = "idle";
    await new Promise((r) => setTimeout(r, 45));
    assert.deepEqual(env.archiveCalls, ["sess-timer-err"]);

    env.ctx.emit("dispose");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("authorized autoExecute with missing or throwing followup reports prewarmed:false, autoExecute:false, autoExecuteDowngraded:false; non-string sessionId omits parentSessionId", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-handoff-r2-edge-"));
  try {
    const handoffFile = join(dir, "handoff.md");
    writeFileSync(handoffFile, "# R2 Edge\n", "utf8");
    const lineageFile = join(dir, "lineage.json");

    // 1. Authorized parent, but newAgent.followup is missing
    {
      const curSess = {
        id: "sess-no-followup",
        header: { cwd: dir },
        events: [
          { seq: 0, type: "user/message", data: { content: [{ type: "text", text: "热切新窗开工" }], source: { kind: "user" } } }
        ]
      };
      const curAgent = { id: "sess-no-followup", status: "running", session: curSess };
      const env = createMockDshEnv({
        workspaces: [{ id: "ws-nf", path: dir, sessionIds: ["sess-no-followup"] }],
        initialAgents: [curAgent],
        initialSessions: [curSess]
      });
      const origCreate = env.ctx.get("agents").create;
      env.ctx.get("agents").create = async (opts) => {
        const created = await origCreate(opts);
        delete created.agent.followup;
        return created;
      };
      handoffPlugin.apply(env.ctx, { lineageFile });
      const tool = env.registeredTools[0];
      const res = await tool.execute({ title: "无入队接口", handoffFile, autoExecute: true }, { agent: curAgent });
      assert.equal(res.status, "ok");
      assertMatchesOutputSchema(tool.output.schema, res);
      assert.equal(res.prewarmed, false);
      assert.equal(res.autoExecute, false);
      assert.equal(res.autoExecuteDowngraded, false);
      assert.ok(res.message.includes("未自动解锁"));
      env.ctx.emit("dispose");
    }

    // 2. Authorized parent, but newAgent.followup throws synchronously
    {
      const curSess = {
        id: "sess-throw-followup",
        header: { cwd: dir },
        events: [
          { seq: 0, type: "user/message", data: { content: [{ type: "text", text: "热切开工" }], source: { kind: "user" } } }
        ]
      };
      const curAgent = { id: "sess-throw-followup", status: "running", session: curSess };
      const env = createMockDshEnv({
        workspaces: [{ id: "ws-tf", path: dir, sessionIds: ["sess-throw-followup"] }],
        initialAgents: [curAgent],
        initialSessions: [curSess]
      });
      const origCreate = env.ctx.get("agents").create;
      env.ctx.get("agents").create = async (opts) => {
        const created = await origCreate(opts);
        created.agent.followup = () => {
          throw new Error("sync enqueue fail");
        };
        return created;
      };
      handoffPlugin.apply(env.ctx, { lineageFile });
      const tool = env.registeredTools[0];
      const res = await tool.execute({ title: "入队抛错", handoffFile, autoExecute: true }, { agent: curAgent });
      assert.equal(res.status, "ok");
      assertMatchesOutputSchema(tool.output.schema, res);
      assert.equal(res.prewarmed, false);
      assert.equal(res.autoExecute, false);
      assert.equal(res.autoExecuteDowngraded, false);
      assert.ok(res.message.includes("未自动解锁"));
      env.ctx.emit("dispose");
    }

    // 3. Non-string sessionId (e.g. number 123) omits parentSessionId and passes strict output schema
    {
      const env = createMockDshEnv({
        workspaces: [{ id: "ws-num", path: dir, sessionIds: [] }],
        withUiWorkspace: false
      });
      handoffPlugin.apply(env.ctx, { lineageFile });
      const tool = env.registeredTools[0];
      const res = await tool.execute({ title: "数字ID防呆", handoffFile }, { sessionId: 123, cwd: dir });
      assert.equal(res.status, "ok");
      assert.equal(Object.hasOwn(res, "parentSessionId"), false);
      assertMatchesOutputSchema(tool.output.schema, res);
      env.ctx.emit("dispose");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("HANDOFF_CHILDREN_PROJECTION validates schemas, folds handoff/dispatch events, deduplicates, caps at 30, and isolates register errors", () => {
  // 1. parseHandoffChildrenRecord positive & negative validation
  assert.deepEqual(handoffPlugin.parseHandoffChildrenRecord([]), []);
  assert.deepEqual(
    handoffPlugin.parseHandoffChildrenRecord([
      { sessionId: " sess-c1 ", title: " 第一子窗 ", mode: "handoff", time: 100 },
      { sessionId: " sess-c2 ", title: "   ", mode: "dispatch", time: 200 },
      { sessionId: "sess-c1", title: " 第一子窗(更新) ", mode: "handoff", time: 300 }
    ]),
    [
      { sessionId: "sess-c2", mode: "dispatch", time: 200 },
      { sessionId: "sess-c1", title: "第一子窗(更新)", mode: "handoff", time: 300 }
    ]
  );

  // Caps to latest 30 entries
  const overLimit = Array.from({ length: 35 }, (_, i) => ({
    sessionId: `sess-cap-${i + 1}`,
    mode: i % 2 === 0 ? "handoff" : "dispatch",
    time: i + 1
  }));
  const parsedCapped = handoffPlugin.parseHandoffChildrenRecord(overLimit);
  assert.equal(parsedCapped.length, 30);
  assert.equal(parsedCapped[0].sessionId, "sess-cap-6");
  assert.equal(parsedCapped[29].sessionId, "sess-cap-35");

  assert.throws(() => handoffPlugin.parseHandoffChildrenRecord(null));
  assert.throws(() => handoffPlugin.parseHandoffChildrenRecord("bad"));
  assert.throws(() => handoffPlugin.parseHandoffChildrenRecord([null]));
  assert.throws(() => handoffPlugin.parseHandoffChildrenRecord([{ sessionId: "" }]));
  assert.throws(() => handoffPlugin.parseHandoffChildrenRecord([{ sessionId: "c1", title: 123 }]));
  assert.throws(() => handoffPlugin.parseHandoffChildrenRecord([{ sessionId: "c1", mode: "other" }]));
  assert.throws(() => handoffPlugin.parseHandoffChildrenRecord([{ sessionId: "c1", time: -1 }]));
  assert.throws(() => handoffPlugin.parseHandoffChildrenRecord([{ sessionId: "c1", time: Number.NaN }]));

  // 2. HANDOFF_CHILDREN_PROJECTION init/apply & reference stability
  const proj = handoffPlugin.HANDOFF_CHILDREN_PROJECTION;
  assert.equal(proj.key, "handoffChildren");
  assert.equal(proj.stateVersion, 1);
  assert.equal(proj.wire.summary, true);

  let state = proj.init();
  assert.deepEqual(state, []);

  // Ignored events preserve exact reference identity
  assert.equal(proj.apply(state, { type: "user/message", data: {} }), state);
  assert.equal(
    proj.apply(state, {
      type: "tool/result",
      time: 10,
      data: {
        message: { isError: true },
        meta: { kind: "dsh-context-kit/handoff", status: "ok", newSessionId: "sess-err" }
      }
    }),
    state
  );
  assert.equal(
    proj.apply(state, {
      type: "tool/result",
      time: 11,
      data: {
        message: { isError: false },
        meta: { kind: "other-plugin", status: "ok", newSessionId: "sess-other" }
      }
    }),
    state
  );
  assert.equal(
    proj.apply(state, {
      type: "tool/result",
      time: 12,
      data: {
        message: { isError: false },
        meta: { kind: "dsh-context-kit/handoff", status: "error", newSessionId: "sess-fail" }
      }
    }),
    state
  );
  assert.equal(
    proj.apply(state, {
      type: "tool/result",
      time: 13,
      data: {
        message: { isError: false },
        meta: {
          kind: "dsh-context-kit/handoff",
          status: "ok",
          parentSessionId: "sess-self",
          newSessionId: "sess-self"
        }
      }
    }),
    state
  );

  // Fold mixed handoff + dispatch events
  state = proj.apply(state, {
    type: "tool/result",
    time: 1000,
    data: {
      message: { isError: false },
      meta: {
        kind: "dsh-context-kit/handoff",
        status: "ok",
        mode: "handoff",
        newSessionId: "sess-child-1",
        title: "阶段二窗口"
      }
    }
  });
  state = proj.apply(state, {
    type: "tool/result",
    time: 2000,
    data: {
      message: { isError: false },
      meta: {
        kind: "dsh-context-kit/handoff",
        status: "ok",
        mode: "dispatch",
        newSessionId: "sess-child-2",
        title: "子工单A"
      }
    }
  });
  assert.deepEqual(state, [
    { sessionId: "sess-child-1", title: "阶段二窗口", mode: "handoff", time: 1000 },
    { sessionId: "sess-child-2", title: "子工单A", mode: "dispatch", time: 2000 }
  ]);

  // Idempotent update on trailing item keeps exact reference
  const sameTrailing = proj.apply(state, {
    type: "tool/result",
    time: 2000,
    data: {
      message: { isError: false },
      meta: {
        kind: "dsh-context-kit/handoff",
        status: "ok",
        mode: "dispatch",
        newSessionId: "sess-child-2",
        title: "子工单A"
      }
    }
  });
  assert.equal(sameTrailing, state);

  // Updating earlier item moves it to end and merges missing title
  state = proj.apply(state, {
    type: "tool/result",
    time: 3000,
    data: {
      message: { isError: false },
      meta: {
        kind: "dsh-context-kit/handoff",
        status: "ok",
        mode: "handoff",
        newSessionId: "sess-child-1"
      }
    }
  });
  assert.deepEqual(state, [
    { sessionId: "sess-child-2", title: "子工单A", mode: "dispatch", time: 2000 },
    { sessionId: "sess-child-1", title: "阶段二窗口", mode: "handoff", time: 3000 }
  ]);
  assert.equal(proj.stateSchema.parse(state).length, 2);
  assert.equal(proj.wire.viewSchema.parse(proj.wire.view(state))[1].sessionId, "sess-child-1");

  // Exceeding 30 items retains newest 30
  let bigState = proj.init();
  for (let i = 1; i <= 35; i++) {
    bigState = proj.apply(bigState, {
      type: "tool/result",
      time: i * 100,
      data: {
        message: { isError: false },
        meta: {
          kind: "dsh-context-kit/handoff",
          status: "ok",
          mode: i % 2 === 0 ? "dispatch" : "handoff",
          newSessionId: `sess-many-${i}`,
          title: `任务${i}`
        }
      }
    });
  }
  assert.equal(bigState.length, 30);
  assert.equal(bigState[0].sessionId, "sess-many-6");
  assert.equal(bigState[29].sessionId, "sess-many-35");

  // 3. Partial projection registration failure does not block the other projection
  let survivingDisposed = 0;
  const survivingKeys = [];
  const envPartial = createMockDshEnv();
  const origGet = envPartial.ctx.get.bind(envPartial.ctx);
  envPartial.ctx.get = (name) =>
    name === "sessionProjections"
      ? {
          register(def) {
            if (def.key === "handoffParent") {
              throw new Error("simulated register error");
            }
            survivingKeys.push(def.key);
            return () => {
              survivingDisposed += 1;
            };
          }
        }
      : origGet(name);
  handoffPlugin.apply(envPartial.ctx, { lineageFile: join(tmpdir(), "unused-partial.json") });
  assert.deepEqual(survivingKeys, ["handoffChildren"]);
  envPartial.ctx.emit("dispose");
  assert.equal(survivingDisposed, 1);
});

test("session_handoff re-verifies parent autoExecute auth before followup and downgrades if paused mid-flight", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-handoff-recheck-"));
  try {
    const handoffFile = join(dir, "handoff.md");
    writeFileSync(handoffFile, "# Recheck plan\n", "utf8");
    const lineageFile = join(dir, "lineage.json");

    const curSess = {
      id: "sess-recheck",
      title: "异步暂停竞态原窗",
      header: { cwd: dir },
      events: [
        {
          seq: 0,
          type: "user/message",
          data: { content: [{ type: "text", text: "热切开工" }], source: { kind: "user" } }
        }
      ]
    };
    const curAgent = { id: "sess-recheck", status: "running", session: curSess };
    const env = createMockDshEnv({
      workspaces: [{ id: "ws-recheck", path: dir, sessionIds: ["sess-recheck"] }],
      initialAgents: [curAgent],
      initialSessions: [curSess]
    });

    const origCreate = env.ctx.get("agents").create;
    env.ctx.get("agents").create = async (opts) => {
      // Simulate user sending a pause instruction while async handoff creation is in flight
      curSess.events.push({
        seq: 1,
        type: "user/message",
        data: { content: [{ type: "text", text: "先暂停" }], source: { kind: "user" } }
      });
      return origCreate(opts);
    };

    handoffPlugin.apply(env.ctx, { lineageFile });
    const tool = env.registeredTools[0];
    const res = await tool.execute(
      { title: "竞态验证新窗", handoffFile, autoExecute: true },
      { agent: curAgent }
    );
    assert.equal(res.status, "ok");
    assertMatchesOutputSchema(tool.output.schema, res);
    assert.equal(res.autoExecute, false);
    assert.equal(res.autoExecuteDowngraded, true);
    assert.equal(env.followupCalls[0].msg.source.autoExecute, undefined);
    assert.equal(env.followupCalls[0].msg.source.authorizedByParentSessionId, undefined);
    assert.ok(env.followupCalls[0].msg.content[0].text.includes("[只读预热 / READ-ONLY PREWARM]"));

    env.ctx.emit("dispose");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveWorkspaceMainDirectory handles DSH v0.4.0 environments, resources fallback, legacy path/cwd, and throwing getters", () => {
  const { resolveWorkspaceMainDirectory } = handoffPlugin;
  assert.equal(resolveWorkspaceMainDirectory(null, null), undefined);

  // 1. environments.mainDirectory(id) takes priority over legacy path/cwd
  const wsWithEnv = { defaultEnvironmentId: "env-1", path: "/legacy/path", cwd: "/legacy/cwd" };
  const regMain = {
    environments: {
      mainDirectory: (id) => (id === "env-1" ? "  /v4/main  " : undefined),
      get: () => ({ resources: [{ kind: "dir", path: "/v4/resource" }] })
    }
  };
  assert.equal(resolveWorkspaceMainDirectory(regMain, wsWithEnv), "/v4/main");

  // 2. mainDirectory throwing or empty falls back to first kind === "dir" resource
  const regFallbackRes = {
    environments: {
      mainDirectory: () => {
        throw new Error("mainDirectory unavailable");
      },
      get: (id) =>
        id === "env-1"
          ? {
              resources: [
                { kind: "file", path: "/skip/file.md" },
                { kind: "dir", path: "   " },
                { kind: "dir", path: " /v4/first-dir " }
              ]
            }
          : null
    }
  };
  assert.equal(resolveWorkspaceMainDirectory(regFallbackRes, wsWithEnv), "/v4/first-dir");

  // 3. Legacy path / cwd fallback when environments missing or return nothing
  assert.equal(resolveWorkspaceMainDirectory({}, { path: " /legacy/p ", cwd: "/legacy/c" }), "/legacy/p");
  assert.equal(resolveWorkspaceMainDirectory({}, { path: "  ", cwd: " /legacy/c " }), "/legacy/c");

  // 4. Throwing getters on workspace do not escape
  const hostileWs = {
    get defaultEnvironmentId() {
      throw new Error("boom-env");
    },
    get path() {
      throw new Error("boom-path");
    },
    get cwd() {
      throw new Error("boom-cwd");
    }
  };
  assert.equal(resolveWorkspaceMainDirectory(regMain, hostileWs), undefined);
});

test("session_handoff supports DSH v0.4.0 v3 workspace without path, same-dir multi-workspace isolation, and resolveByPath rejection fallback", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-handoff-v040-"));
  try {
    const sharedDir = join(dir, "shared-root");
    mkdirSync(sharedDir, { recursive: true });
    const handoffFile = join(sharedDir, "handoff.md");
    writeFileSync(handoffFile, "# DSH v0.4.0 workspace v3\n", "utf8");
    const lineageFile = join(dir, "lineage.json");

    // 1. v3 workspaces sharing same main directory, with no path/cwd property on workspace objects
    const sessA = { id: "sess-a", title: "工作区A会话", header: { cwd: sharedDir, origin: "user" } };
    const sessB = { id: "sess-b", title: "工作区B会话", header: { cwd: sharedDir, origin: "user" } };
    const agentA = { id: "sess-a", status: "running", session: sessA };
    const agentB = { id: "sess-b", status: "running", session: sessB };

    const env = createMockDshEnv({
      workspaces: [
        { id: "ws-A", defaultEnvironmentId: "env-A", sessionIds: ["sess-a"] },
        { id: "ws-B", defaultEnvironmentId: "env-B", sessionIds: ["sess-b"] }
      ],
      environments: {
        mainDirectory: (envId) => (envId === "env-A" || envId === "env-B" ? sharedDir : undefined)
      },
      resolveBySession: true,
      initialAgents: [agentA, agentB],
      initialSessions: [sessA, sessB]
    });

    handoffPlugin.apply(env.ctx, { lineageFile });
    const tool = env.registeredTools[0];

    // Same-workspace default handoff from sess-b stays inside ws-B with autoSwitch: true
    const sameRes = await tool.execute({ title: "B区热切新窗", handoffFile }, { agent: agentB });
    assert.equal(sameRes.status, "ok");
    assertMatchesOutputSchema(tool.output.schema, sameRes);
    assert.equal(sameRes.targetWorkspaceId, "ws-B");
    assert.equal(sameRes.targetWorkspacePath, sharedDir);
    assert.equal(sameRes.autoSwitch, true);
    assert.equal(env.attachedCalls[0].workspaceId, "ws-B");
    assert.equal(env.createdCalls[0].meta.cwd, sharedDir);

    // Explicitly targeting ws-A from sess-b (same sharedDir!) is treated as cross-workspace & triggers conflict detection
    const conflictRes = await tool.execute(
      { title: "跨向A区撞车检测", handoffFile, targetWorkspaceId: "ws-A" },
      { agent: agentB }
    );
    assert.equal(conflictRes.status, "conflict");
    assertMatchesOutputSchema(tool.output.schema, conflictRes);
    assert.equal(conflictRes.targetWorkspaceId, "ws-A");
    assert.equal(conflictRes.conflicts.length, 1);
    assert.equal(conflictRes.conflicts[0].sessionId, "sess-a");

    // Explicit targetWorkspacePath matching current workspace main dir stays inside ws-B (autoSwitch: true)
    const samePathRes = await tool.execute(
      { title: "同目录显式路径热切", handoffFile, targetWorkspacePath: sharedDir },
      { agent: agentB }
    );
    assert.equal(samePathRes.status, "ok");
    assertMatchesOutputSchema(tool.output.schema, samePathRes);
    assert.equal(samePathRes.targetWorkspaceId, "ws-B");
    assert.equal(samePathRes.autoSwitch, true);
    assert.equal(env.attachedCalls[1].workspaceId, "ws-B");

    // forceNew cross-workspace to ws-A defaults autoSwitch: false
    const crossRes = await tool.execute(
      { title: "强派A区", handoffFile, targetWorkspaceId: "ws-A", forceNew: true },
      { agent: agentB }
    );
    assert.equal(crossRes.status, "ok");
    assertMatchesOutputSchema(tool.output.schema, crossRes);
    assert.equal(crossRes.targetWorkspaceId, "ws-A");
    assert.equal(crossRes.autoSwitch, false);
    assert.equal(env.attachedCalls[2].workspaceId, "ws-A");

    env.ctx.emit("dispose");

    // 2. Explicit targetWorkspaceId with unresolvable main directory returns error instead of falling back to currentCwd
    const envNoDir = createMockDshEnv({
      workspaces: [
        { id: "ws-cur", defaultEnvironmentId: "env-cur", sessionIds: ["sess-cur"] },
        { id: "ws-empty", defaultEnvironmentId: "env-empty", sessionIds: [] }
      ],
      environments: {
        mainDirectory: (envId) => (envId === "env-cur" ? sharedDir : undefined),
        get: () => ({ resources: [] })
      },
      resolveBySession: true,
      initialAgents: [{ id: "sess-cur", status: "running", session: { id: "sess-cur", header: { cwd: sharedDir, origin: "user" } } }],
      initialSessions: [{ id: "sess-cur", header: { cwd: sharedDir, origin: "user" } }]
    });
    handoffPlugin.apply(envNoDir.ctx, { lineageFile: join(dir, "lineage-nodir.json") });
    const noDirTool = envNoDir.registeredTools[0];
    const noDirRes = await noDirTool.execute(
      { title: "无主目录拦截", handoffFile, targetWorkspaceId: "ws-empty" },
      { agent: envNoDir.agentsMap.get("sess-cur") }
    );
    assert.equal(noDirRes.status, "error");
    assertMatchesOutputSchema(noDirTool.output.schema, noDirRes);
    assert.equal(envNoDir.createdCalls.length, 0);
    envNoDir.ctx.emit("dispose");

    // 3. Explicit targetWorkspaceId when workspaceRegistry service is unavailable returns error instead of falling back
    const envNoReg = createMockDshEnv({
      workspaces: [],
      initialAgents: [{ id: "sess-noreg", status: "running", session: { id: "sess-noreg", header: { cwd: sharedDir, origin: "user" } } }],
      initialSessions: [{ id: "sess-noreg", header: { cwd: sharedDir, origin: "user" } }]
    });
    const origGet = envNoReg.ctx.get.bind(envNoReg.ctx);
    envNoReg.ctx.get = (name) => (name === "workspaceRegistry" ? undefined : origGet(name));
    handoffPlugin.apply(envNoReg.ctx, { lineageFile: join(dir, "lineage-noreg.json") });
    const noRegTool = envNoReg.registeredTools[0];
    const noRegRes = await noRegTool.execute(
      { title: "无注册表拦截", handoffFile, targetWorkspaceId: "ws-missing" },
      { agent: envNoReg.agentsMap.get("sess-noreg") }
    );
    assert.equal(noRegRes.status, "error");
    assertMatchesOutputSchema(noRegTool.output.schema, noRegRes);
    assert.equal(envNoReg.createdCalls.length, 0);
    envNoReg.ctx.emit("dispose");

    // 4. Throwing method getters on environments / resolveBySession / resolveByPath do not escape
    const hostileWsReg = {
      environments: {
        get mainDirectory() {
          throw new Error("getter-mainDir");
        },
        get get() {
          throw new Error("getter-envGet");
        }
      },
      get resolveBySession() {
        throw new Error("getter-bySession");
      },
      get resolveByPath() {
        throw new Error("getter-byPath");
      }
    };
    assert.equal(
      handoffPlugin.resolveWorkspaceMainDirectory(hostileWsReg, { defaultEnvironmentId: "env-x" }),
      undefined
    );

    // 5. resolveByPath rejecting (DSH v0.4.0 realpathNormalize on missing directory) never throws unhandled error
    const missingDir = join(dir, "does-not-exist-yet");
    const envReject = createMockDshEnv({
      workspaces: [],
      resolveByPathThrows: true,
      initialAgents: [{ id: "sess-r", status: "running", session: { id: "sess-r", header: { cwd: sharedDir } } }],
      initialSessions: [{ id: "sess-r", header: { cwd: sharedDir } }]
    });
    handoffPlugin.apply(envReject.ctx, { lineageFile: join(dir, "lineage-reject.json") });
    const rejectTool = envReject.registeredTools[0];
    const rejectRes = await rejectTool.execute(
      { title: "无效目录兜底", handoffFile, targetWorkspacePath: missingDir },
      { agent: envReject.agentsMap.get("sess-r") }
    );
    assert.equal(rejectRes.status, "ok");
    assertMatchesOutputSchema(rejectTool.output.schema, rejectRes);
    assert.equal(rejectRes.targetWorkspacePath, missingDir);
    assert.equal(envReject.createdCalls[0].meta.cwd, missingDir);

    envReject.ctx.emit("dispose");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
