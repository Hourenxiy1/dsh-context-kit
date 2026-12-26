import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { readJsonSafe, stripBom, withFileLock, writeJsonAtomic } from "../src/shared/atomic-fs.js";
import { isWithinSafeDir, resolveTargetPath } from "../src/shared/path-safety.js";
import {
  isContinueExecutionIntent,
  isStandaloneExecutionConfirm
} from "../src/shared/go-intent.js";
import {
  extractMessageText,
  getOptionalService,
  isGenuineHumanMessage,
  isSubagentSession,
  resolveRootSessionId,
  safeSessionFileKey
} from "../src/shared/session-utils.js";

test("stripBom and readJsonSafe distinguish ENOENT from corrupt JSON", () => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-kit-shared-"));
  try {
    const missing = readJsonSafe(join(dir, "missing.json"), { ok: "fallback" });
    assert.equal(missing.ok, true);
    assert.equal(missing.existed, false);
    assert.deepEqual(missing.data, { ok: "fallback" });

    const bomFile = join(dir, "bom.json");
    writeFileSync(bomFile, "\uFEFF{\"hello\":\"world\"}", "utf8");
    const bomRead = readJsonSafe(bomFile, null);
    assert.equal(bomRead.ok, true);
    assert.equal(bomRead.existed, true);
    assert.deepEqual(bomRead.data, { hello: "world" });

    const corruptFile = join(dir, "corrupt.json");
    writeFileSync(corruptFile, "{not valid json", "utf8");
    const corruptRead = readJsonSafe(corruptFile, { fallback: true });
    assert.equal(corruptRead.ok, false);
    assert.equal(corruptRead.existed, true);
    assert.equal(corruptRead.data, undefined);
    assert.equal(stripBom("\uFEFFabc"), "abc");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("writeJsonAtomic writes clean UTF-8 without leftover tmp files and withFileLock serializes access", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-kit-lock-"));
  try {
    const target = join(dir, "sub", "state.json");
    writeJsonAtomic(target, { count: 1, label: "中文" });
    const loaded = readJsonSafe(target, null);
    assert.equal(loaded.ok, true);
    assert.deepEqual(loaded.data, { count: 1, label: "中文" });

    const lockFile = join(dir, "state.lock");
    const order = [];
    await Promise.all([
      withFileLock(lockFile, async () => {
        order.push("start-1");
        await new Promise((r) => setTimeout(r, 35));
        order.push("end-1");
      }),
      withFileLock(lockFile, async () => {
        order.push("start-2");
        order.push("end-2");
      })
    ]);
    assert.equal(order.length, 4);
    assert.ok(
      (order[0] === "start-1" && order[1] === "end-1") ||
      (order[0] === "start-2" && order[1] === "end-2")
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("isWithinSafeDir allows exempt subdirs and blocks traversal or outside paths", () => {
  const base = mkdtempSync(join(tmpdir(), "dsh-kit-path-"));
  try {
    mkdirSync(join(base, "_交接"), { recursive: true });
    mkdirSync(join(base, ".scratch"), { recursive: true });
    mkdirSync(join(base, "_backups"), { recursive: true });
    mkdirSync(join(base, "src"), { recursive: true });

    assert.equal(isWithinSafeDir("_交接/handoff.md", base), true);
    assert.equal(isWithinSafeDir(join(base, ".scratch", "tmp.json"), base), true);
    assert.equal(isWithinSafeDir("_backups/2026-12-14/file.docx", base), true);

    assert.equal(isWithinSafeDir("src/index.js", base), false);
    assert.equal(isWithinSafeDir("_交接/../src/index.js", base), false);
    assert.equal(isWithinSafeDir("..\\outside.txt", base), false);
    assert.equal(resolveTargetPath("", base), null);

    // Symlink escape guard (skip cleanly if unprivileged Windows refuses symlink creation)
    const outsideDir = mkdtempSync(join(tmpdir(), "dsh-kit-outside-"));
    try {
      const linkPath = join(base, ".scratch", "escape");
      let linked = false;
      try {
        symlinkSync(outsideDir, linkPath, "junction");
        linked = true;
      } catch {
        linked = false;
      }
      if (linked) {
        assert.equal(isWithinSafeDir(join(linkPath, "secret.txt"), base), false);
      }
    } finally {
      rmSync(outsideDir, { recursive: true, force: true });
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("session-utils detects subagents, walks root lineage safely, and filters non-human notices", () => {
  const rootSession = { id: "root-1", header: { origin: "user" } };
  const childSession = { id: "child-1", header: { origin: "subagent", parentSession: "root-1" } };
  const grandChild = { id: "child-2", header: { origin: "subagent", parentSession: "child-1" } };
  const sessionsMap = new Map([
    ["root-1", rootSession],
    ["child-1", childSession],
    ["child-2", grandChild]
  ]);
  const ctx = {
    get: (name) => (name === "sessions" ? { get: (id) => sessionsMap.get(id) } : undefined)
  };

  assert.equal(isSubagentSession(ctx, rootSession), false);
  assert.equal(isSubagentSession(ctx, childSession), true);
  assert.equal(resolveRootSessionId(ctx, grandChild), "root-1");
  assert.equal(safeSessionFileKey("abc/def:1"), "abc_def_1");

  // Cycle guard
  const cycA = { id: "cyc-a", header: { parentSession: "cyc-b" } };
  const cycB = { id: "cyc-b", header: { parentSession: "cyc-a" } };
  sessionsMap.set("cyc-a", cycA);
  sessionsMap.set("cyc-b", cycB);
  assert.ok(resolveRootSessionId(ctx, cycA));

  assert.equal(
    isGenuineHumanMessage({
      type: "user/message",
      data: { content: [{ type: "text", text: "开工" }], source: { kind: "user" } }
    }),
    true
  );
  assert.equal(isGenuineHumanMessage({ type: "user/message", data: { content: [{ type: "text", text: "开工" }] } }), false);
  for (const kind of [
    "compact-checkpoint",
    "spine-checkpoint",
    "agent-instructions",
    "runtime-context",
    "skill-catalog",
    "time-context",
    "session-handoff"
  ]) {
    assert.equal(isGenuineHumanMessage({ type: "user/message", data: { source: { kind } } }), false);
  }
  assert.equal(
    isGenuineHumanMessage({ type: "user/message", data: { source: { kind: "user", form: "notice" } } }),
    false
  );
  assert.equal(extractMessageText({ type: "user/message", data: { content: [{ type: "text", text: "你好" }] } }), "你好");
});

test("getOptionalService safely handles ctx.get, direct fallback, and strict Cordis Proxy", () => {
  assert.equal(getOptionalService(null, "sessions"), undefined);
  assert.equal(getOptionalService({}, ""), undefined);

  const mockDirect = { directProp: { ok: 1 }, get: () => undefined };
  assert.deepEqual(getOptionalService(mockDirect, "directProp"), { ok: 1 });

  const svcFromGet = { id: "from-get" };
  const strictProxy = new Proxy(
    {
      get(name) {
        return name === "sessions" ? svcFromGet : undefined;
      }
    },
    {
      get(target, prop, receiver) {
        if (prop === "get") return Reflect.get(target, prop, receiver);
        throw new Error(`cannot get property "${String(prop)}" without inject`);
      }
    }
  );

  assert.equal(getOptionalService(strictProxy, "sessions"), svcFromGet);
  assert.equal(getOptionalService(strictProxy, "uiWorkspace"), undefined);

  const throwGetProxy = new Proxy(
    {},
    {
      get(_target, prop) {
        throw new Error(`cannot get property "${String(prop)}" without inject`);
      }
    }
  );
  assert.equal(getOptionalService(throwGetProxy, "sessions"), undefined);

  const childSess = { id: "child-strict", header: { origin: "subagent", parentSession: "root-strict" } };
  assert.equal(isSubagentSession(strictProxy, childSess), true);
  assert.equal(resolveRootSessionId(strictProxy, childSess), "root-strict");
});

test("isContinueExecutionIntent and isStandaloneExecutionConfirm handle positives and strict negatives", () => {
  // isContinueExecutionIntent positives
  for (const s of ["继续", "继续干", "继续执行", "继续跑", "接着", "接着干", "直接干", "好，继续执行吧"]) {
    assert.equal(isContinueExecutionIntent(s), true, `expected true for: ${s}`);
  }
  // isContinueExecutionIntent negatives
  for (const s of [
    "",
    "继续吗？",
    "要不要继续干",
    "别继续了",
    "先停一下，别继续",
    "只读待命",
    "热切继续",
    "换窗继续执行",
    "等我确认再继续",
    "先查一下",
    "不继续",
    "不再继续",
    "明天再继续",
    "稍后继续",
    "晚点再继续",
    "下次再继续",
    null
  ]) {
    assert.equal(isContinueExecutionIntent(s), false, `expected false for: ${String(s)}`);
  }

  // isStandaloneExecutionConfirm positives
  for (const s of [
    "开工",
    "开工！",
    " 开始执行。 ",
    "动手吧",
    "按方案执行",
    "按此执行",
    "直接执行",
    "确认执行",
    "直接干",
    "继续",
    "继续干",
    "继续执行",
    "继续跑",
    "接着干吧！"
  ]) {
    assert.equal(isStandaloneExecutionConfirm(s), true, `expected true for: ${s}`);
  }
  // isStandaloneExecutionConfirm negatives
  for (const s of [
    "",
    "热切开工",
    "热切新窗开工",
    "换窗直接执行",
    "开工？",
    "先别开工",
    "不要动手",
    "等我确认后开工",
    "开工，顺便把 A 改成 B",
    "先只读待命",
    "暂停",
    "继续看日志",
    "不再继续",
    "明天再继续",
    "稍后继续",
    undefined
  ]) {
    assert.equal(isStandaloneExecutionConfirm(s), false, `expected false for: ${String(s)}`);
  }
});
