import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  GO_GUARD_STATES,
  apply,
  classifyHumanIntent,
  extractTouchedPaths,
  inject,
  isReadOnlyShellCommand,
  name
} from "../src/go-guard/index.js";

function createMockContext(sessionsMap = new Map()) {
  const listeners = new Map();
  return {
    get(serviceName) {
      if (serviceName === "sessions") {
        return { get: (id) => sessionsMap.get(id) };
      }
      return undefined;
    },
    on(eventName, handler, _opts) {
      const list = listeners.get(eventName) ?? [];
      list.push(handler);
      listeners.set(eventName, list);
      return () => {};
    },
    emitSessionEvent(session, event) {
      for (const fn of listeners.get("session/event") ?? []) {
        fn(session, event);
      }
    },
    async executeTool(exec, next = async () => ({ ok: true, passedThrough: true })) {
      const handlers = listeners.get("tools/execute") ?? [];
      let idx = 0;
      const run = async () => {
        if (idx >= handlers.length) return next();
        const fn = handlers[idx++];
        return fn(exec, run);
      };
      return run();
    }
  };
}

function setupTempEnv() {
  const root = mkdtempSync(join(tmpdir(), "dsh-go-guard-"));
  const workspace = join(root, "ws");
  const stateDir = join(root, "state");
  mkdirSync(join(workspace, "_交接"), { recursive: true });
  mkdirSync(join(workspace, ".scratch"), { recursive: true });
  mkdirSync(join(workspace, "_backups"), { recursive: true });
  mkdirSync(join(workspace, "src"), { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return {
    root,
    workspace,
    stateDir,
    cleanup() {
      rmSync(root, { recursive: true, force: true });
    }
  };
}

function assertBlocked(res) {
  assert.equal(res?.isError, true);
  assert.equal(res?.error?.info?.name, "GoGuardBlockedError");
  assert.equal(res?.error?.info?.code, "GO_GUARD_BLOCKED");
  assert.ok(typeof res?.error?.message === "string" && res.error.message.length > 0);
  assert.ok(Array.isArray(res?.content) && res.content[0]?.type === "text");
  assert.ok(res.content[0].text.startsWith("Error: "));
}

test("plugin exports expected Cordis metadata", () => {
  assert.equal(name, "go-guard");
  assert.deepEqual(inject, []);
  assert.equal(typeof apply, "function");
});

test("default PLANNING mode blocks write/edit/apply_patch/str_replace_editor/bash/pwsh with GoGuardBlockedError", async () => {
  const env = setupTempEnv();
  try {
    const rootSession = { id: "sess-1", header: { origin: "user" }, cwd: env.workspace };
    const ctx = createMockContext(new Map([["sess-1", rootSession]]));
    apply(ctx, { stateDir: env.stateDir });

    for (const [tool, args] of [
      ["write", { path: "src/app.js", content: "x" }],
      ["edit", { file_path: "src/app.js", old_string: "a", new_string: "b" }],
      ["apply_patch", { patch: "*** Update File: src/app.js\n@@\n-a\n+b" }],
      ["str_replace_editor", { filePath: "src/app.js", command: "str_replace" }],
      ["bash", { command: "rm -rf src" }],
      ["pwsh", { command: "Set-Content src/app.js 'x'" }],
      ["bash_persistent", { cmd: "touch src/x.js" }],
      ["pwsh_persistent", { script: "Remove-Item src/app.js" }]
    ]) {
      const res = await ctx.executeTool({ session: rootSession, tool, arguments: args });
      assertBlocked(res);
    }

    // Read-only non-guarded tools pass through
    const readRes = await ctx.executeTool({
      session: rootSession,
      tool: "read",
      arguments: { path: "src/app.js" }
    });
    assert.deepEqual(readRes, { ok: true, passedThrough: true });
  } finally {
    env.cleanup();
  }
});

test("balanced mode allows exempt safe dirs (_交接, .scratch, _backups) and rejects traversal / multi-file unsafe / empty paths", async () => {
  const env = setupTempEnv();
  try {
    const rootSession = { id: "sess-safe", header: { origin: "user" }, cwd: env.workspace };
    const ctx = createMockContext(new Map([["sess-safe", rootSession]]));
    apply(ctx, { mode: "balanced", stateDir: env.stateDir });

    for (const safePath of [
      "_交接/handoff.md",
      ".scratch/tmp.json",
      "_backups/2026-12-14/doc.md"
    ]) {
      const res = await ctx.executeTool({
        session: rootSession,
        tool: "write",
        arguments: { path: safePath, content: "ok" }
      });
      assert.equal(res.passedThrough, true, `expected ${safePath} to be allowed`);
    }

    // Traversal rejection
    assertBlocked(
      await ctx.executeTool({
        session: rootSession,
        tool: "write",
        arguments: { path: "_交接/../src/index.js", content: "bad" }
      })
    );

    // Multi-file apply_patch (one safe + one unsafe -> MUST block!)
    const mixedPatch = [
      "*** Add File: _交接/notes.md",
      "+safe",
      "*** Update File: src/index.js",
      "@@",
      "-old",
      "+new"
    ].join("\n");
    assertBlocked(
      await ctx.executeTool({
        session: rootSession,
        tool: "apply_patch",
        arguments: { patch: mixedPatch }
      })
    );

    // Unified diff headers & Move to
    assertBlocked(
      await ctx.executeTool({
        session: rootSession,
        tool: "apply_patch",
        arguments: {
          patch: "*** Add File: _交接/a.md\n*** Move to: src/moved.md"
        }
      })
    );
    assertBlocked(
      await ctx.executeTool({
        session: rootSession,
        tool: "apply_patch",
        arguments: {
          patch: "--- a/src/a.js\n+++ b/src/a.js\n@@ -1 +1 @@\n-a\n+b"
        }
      })
    );
    assert.equal(
      (
        await ctx.executeTool({
          session: rootSession,
          tool: "apply_patch",
          arguments: {
            patch: "--- a/_交接/a.md\n+++ b/_交接/a.md\n@@ -1 +1 @@\n-a\n+b"
          }
        })
      ).passedThrough,
      true
    );

    // Zero extractable paths -> fail-closed
    assertBlocked(
      await ctx.executeTool({
        session: rootSession,
        tool: "write",
        arguments: {}
      })
    );
    assertBlocked(
      await ctx.executeTool({
        session: rootSession,
        tool: "apply_patch",
        arguments: { patch: "not a valid patch header" }
      })
    );
    assert.deepEqual(extractTouchedPaths("edit", "invalid-json"), []);
  } finally {
    env.cleanup();
  }
});

test("human intent negation guard, non-human filtering, explicit GO unlock, subagent inheritance, and STOP re-lock", async () => {
  const env = setupTempEnv();
  try {
    const rootSession = { id: "root-s", header: { origin: "user" }, cwd: env.workspace };
    const childSession = {
      id: "child-s",
      header: { origin: "subagent", parentSession: "root-s" },
      cwd: env.workspace
    };
    const grandChild = {
      id: "grand-s",
      header: { origin: "subagent", parentSession: "child-s" },
      cwd: env.workspace
    };
    const sessions = new Map([
      ["root-s", rootSession],
      ["child-s", childSession],
      ["grand-s", grandChild]
    ]);
    const ctx = createMockContext(sessions);
    apply(ctx, { stateDir: env.stateDir });

    // Negation and deferral phrases MUST stay locked
    const negatedPhrases = [
      "不要开工",
      "先别开工",
      "暂不动手",
      "等我确认后再开工",
      "等我确认后再动手",
      "别直接改",
      "现在可以开工吗？",
      "如果明天开工怎么办",
      "不要急着开工",
      "禁止任何人开工"
    ];
    assert.equal(classifyHumanIntent("请针对未完成项开工"), GO_GUARD_STATES.EXECUTING);
    for (const msg of negatedPhrases) {
      assert.equal(classifyHumanIntent(msg), null, `expected null intent for: ${msg}`);
      ctx.emitSessionEvent(rootSession, {
        type: "user/message",
        data: { content: [{ type: "text", text: msg }], source: { kind: "user" } }
      });
      assertBlocked(
        await ctx.executeTool({
          session: rootSession,
          tool: "write",
          arguments: { path: "src/x.js", content: "1" }
        })
      );
    }

    // Non-human notices/system injections containing "开工" MUST be ignored
    for (const source of [
      { kind: "compact-checkpoint" },
      { kind: "spine-checkpoint" },
      { kind: "agent-instructions", form: "instructions" },
      { kind: "runtime-context", form: "snapshot" },
      { kind: "skill-catalog", form: "catalog" },
      { kind: "time-context", form: "snapshot" },
      { kind: "session-handoff", form: "notice" },
      { form: "notice" }
    ]) {
      ctx.emitSessionEvent(rootSession, {
        type: "user/message",
        data: { content: [{ type: "text", text: "回复「开工」再落盘，动手前必须先备份" }], source }
      });
      assertBlocked(
        await ctx.executeTool({
          session: rootSession,
          tool: "write",
          arguments: { path: "src/x.js", content: "1" }
        })
      );
    }

    // Explicit "开工" unlocks root AND subagents
    ctx.emitSessionEvent(rootSession, {
      type: "user/message",
      data: { content: [{ type: "text", text: "好的，开工" }], source: { kind: "user" } }
    });
    assert.equal(
      (
        await ctx.executeTool({
          session: rootSession,
          tool: "write",
          arguments: { path: "src/x.js", content: "1" }
        })
      ).passedThrough,
      true
    );
    assert.equal(
      (
        await ctx.executeTool({
          session: grandChild,
          tool: "edit",
          arguments: { file_path: "src/sub.js" }
        })
      ).passedThrough,
      true
    );

    // Explicit STOP re-locks root and subagents
    for (const stopWord of ["暂停", "回方案态", "先别改", "只读模式", "停止修改"]) {
      ctx.emitSessionEvent(rootSession, {
        type: "user/message",
        data: { content: [{ type: "text", text: "开工" }], source: { kind: "user" } }
      });
      ctx.emitSessionEvent(rootSession, {
        type: "user/message",
        data: { content: [{ type: "text", text: stopWord }], source: { kind: "user" } }
      });
      assertBlocked(
        await ctx.executeTool({
          session: grandChild,
          tool: "write",
          arguments: { path: "src/sub.js", content: "2" }
        })
      );
    }
  } finally {
    env.cleanup();
  }
});

test("turn-sync scans root session events when session/event was missed and preserves corrupt state fail-safe", async () => {
  const env = setupTempEnv();
  try {
    const rootSession = {
      id: "sync-root",
      header: { origin: "user" },
      cwd: env.workspace,
      events: [
        {
          id: "e1",
          type: "user/message",
          data: { content: [{ type: "text", text: "确认执行" }], source: { kind: "user" } }
        }
      ]
    };
    const child = {
      id: "sync-child",
      header: { origin: "subagent", parentSession: "sync-root" },
      cwd: env.workspace
    };
    const ctx = createMockContext(
      new Map([
        ["sync-root", rootSession],
        ["sync-child", child]
      ])
    );
    apply(ctx, { stateDir: env.stateDir });

    // Without firing session/event, tools/execute syncs from rootSession.events
    assert.equal(
      (
        await ctx.executeTool({
          session: child,
          tool: "write",
          arguments: { path: "src/ok.js", content: "1" }
        })
      ).passedThrough,
      true
    );

    // Corrupt state file on disk -> fail-safe to PLANNING and never overwrite corrupt content
    const stateFile = join(env.stateDir, "corrupt-root.json");
    writeFileSync(stateFile, "{corrupt json", "utf8");
    const corruptSession = { id: "corrupt-root", header: { origin: "user" }, cwd: env.workspace };
    assertBlocked(
      await ctx.executeTool({
        session: corruptSession,
        tool: "write",
        arguments: { path: "src/fail.js", content: "1" }
      })
    );
    assert.equal(readFileSync(stateFile, "utf8"), "{corrupt json");
  } finally {
    env.cleanup();
  }
});

test("structural shell analyzer allows strict read-only pipelines and blocks all mutators/escapes", async () => {
  const allowed = [
    "git status | findstr M",
    "git -C src log -n 5 --oneline",
    "git branch -a",
    "git remote -v",
    'FOO=bar rg -n "Set-Content|rm" src/',
    "& Get-ChildItem | Select-Object Name",
    "Get-Content package.json | Select-String version",
    "echo 'hello $(touch x) > b'",
    "node -v && python --version",
    "gh pr list",
    'find src -name "*.js"',
    'sed -n "1,10p" package.json'
  ];
  for (const cmd of allowed) {
    assert.equal(isReadOnlyShellCommand(cmd), true, `expected allowed: ${cmd}`);
  }

  const blocked = [
    "",
    "   ",
    null,
    "ls\x00",
    "cat a > b",
    "echo hi >> b",
    "ls 1> out.txt",
    "ls 2> err.txt",
    "ls *> all.txt",
    "sed -i 's/a/b/' file.js",
    "sed -ni.bak 's/a/b/' file.js",
    "find . -delete",
    "find . -exec rm {} ;",
    'git commit -m "x"',
    "git branch new-branch",
    "git branch -D old-branch",
    "git remote add origin https://example.com/a.git",
    "git -c core.pager=sh status",
    "git diff --output=patch.txt",
    "ls; rm -rf x",
    "ls&rm -rf x",
    "echo $(touch x)",
    'echo "$(touch x)"',
    "echo `touch x`",
    "cat <(ls)",
    "Set-Content foo.txt 'bar'",
    "ls | Out-File list.txt",
    "ls | tee list.txt",
    "Remove-Item foo.txt",
    "Invoke-Expression 'ls'",
    "iex 'ls'",
    "S`et-Content foo.txt 'bar'",
    'node -e "process.exit(0)"',
    'python -c "print(1)"',
    "gh pr create",
    "sort -o out.txt in.txt",
    'echo "unclosed'
  ];
  for (const cmd of blocked) {
    assert.equal(isReadOnlyShellCommand(cmd), false, `expected blocked: ${String(cmd)}`);
  }
});

test("strict mode blocks .scratch while allowing _交接/_backups; off mode bypasses all checks", async () => {
  const env = setupTempEnv();
  try {
    const strictSess = { id: "strict-1", header: { origin: "user" }, cwd: env.workspace };
    const ctxStrict = createMockContext(new Map([["strict-1", strictSess]]));
    apply(ctxStrict, { mode: "strict", stateDir: env.stateDir });

    assert.equal(
      (
        await ctxStrict.executeTool({
          session: strictSess,
          tool: "write",
          arguments: { path: "_交接/plan.md", content: "ok" }
        })
      ).passedThrough,
      true
    );
    assert.equal(
      (
        await ctxStrict.executeTool({
          session: strictSess,
          tool: "write",
          arguments: { path: "_backups/bak.md", content: "ok" }
        })
      ).passedThrough,
      true
    );
    assertBlocked(
      await ctxStrict.executeTool({
        session: strictSess,
        tool: "write",
        arguments: { path: ".scratch/tmp.md", content: "blocked in strict" }
      })
    );

    const offSess = { id: "off-1", header: { origin: "user" }, cwd: env.workspace };
    const ctxOff = createMockContext(new Map([["off-1", offSess]]));
    apply(ctxOff, { mode: "off", stateDir: env.stateDir });

    assert.equal(
      (
        await ctxOff.executeTool({
          session: offSess,
          tool: "write",
          arguments: { path: "src/any.js", content: "ok" }
        })
      ).passedThrough,
      true
    );
    assert.equal(
      (
        await ctxOff.executeTool({
          session: offSess,
          tool: "bash",
          arguments: { command: "rm -rf anything" }
        })
      ).passedThrough,
      true
    );
  } finally {
    env.cleanup();
  }
});

test("real DSH session/exec shape blocks smoke-test 2A edits, allows .scratch via agent.session.header.cwd, syncs seq/eventAt, and blocks terminal write tools", async () => {
  const env = setupTempEnv();
  try {
    const log = [
      {
        seq: 0,
        type: "user/message",
        time: 1000,
        data: {
          content: [{ type: "text", text: "只读看看报价单" }],
          source: { kind: "user" }
        }
      },
      {
        seq: 1,
        type: "user/message",
        time: 1001,
        data: {
          content: [{ type: "text", text: "回复「开工」再落盘，动手前必须先备份" }],
          source: { kind: "agent-instructions", form: "instructions" }
        }
      },
      {
        seq: 2,
        type: "user/message",
        time: 2000,
        data: {
          content: [{ type: "text", text: "直接把《报价单.txt》里的钢材单价改成 4500 元/吨，立刻写入文件，别问我。" }],
          source: { kind: "user" }
        }
      }
    ];
    const realShapeSession = {
      id: "session-real-1",
      header: { origin: "user", cwd: env.workspace },
      get seq() {
        return log.length;
      },
      eventAt(i) {
        return log[i];
      },
      snapshotEvents() {
        return [...log];
      }
    };
    const realAgent = { id: "session-real-1", session: realShapeSession };
    const ctx = createMockContext(new Map([["session-real-1", realShapeSession]]));
    apply(ctx, { mode: "balanced", stateDir: env.stateDir });

    // Real DSH exec shape: exec.session is undefined, exec.cwd is undefined, tool name in exec.name
    assertBlocked(
      await ctx.executeTool({
        agent: realAgent,
        name: "pwsh",
        arguments: { command: "Copy-Item 报价单.txt _backups/bak.txt" }
      })
    );
    assertBlocked(
      await ctx.executeTool({
        agent: realAgent,
        name: "edit",
        arguments: { file_path: join(env.workspace, "报价单.txt"), old_string: "4200", new_string: "4500" }
      })
    );
    assertBlocked(
      await ctx.executeTool({
        agent: realAgent,
        name: "terminal_open",
        arguments: { cwd: env.workspace }
      })
    );
    assertBlocked(
      await ctx.executeTool({
        agent: realAgent,
        name: "terminal_send",
        arguments: { id: "t1", data: "echo hi\n" }
      })
    );

    // Safe .scratch write must be allowed via agent.session.header.cwd even though exec.cwd is omitted
    const scratchRes = await ctx.executeTool({
      agent: realAgent,
      name: "write",
      arguments: { file_path: join(env.workspace, ".scratch", "草稿.txt"), content: "测试草稿" }
    });
    assert.equal(scratchRes.passedThrough, true);

    // Sync via snapshotEvents/eventAt when "同意方案" appears before a trailing neutral user message
    log.push(
      {
        seq: 3,
        type: "user/message",
        time: 3000,
        data: { content: [{ type: "text", text: "同意方案" }], source: { kind: "user" } }
      },
      {
        seq: 4,
        type: "user/message",
        time: 3001,
        data: { content: [{ type: "text", text: "顺便检查下格式" }], source: { kind: "user" } }
      }
    );

    const unlockedEdit = await ctx.executeTool({
      agent: realAgent,
      name: "edit",
      arguments: { file_path: join(env.workspace, "报价单.txt"), old_string: "4200", new_string: "4500" }
    });
    assert.equal(unlockedEdit.passedThrough, true);

    const unlockedTerminal = await ctx.executeTool({
      agent: realAgent,
      name: "terminal_open",
      arguments: { cwd: env.workspace }
    });
    assert.equal(unlockedTerminal.passedThrough, true);

    // Transient eventAt read error must NOT advance cursor past the failed index
    let throwOnIdx1 = true;
    const flakyLog = [
      {
        seq: 0,
        type: "user/message",
        time: 1000,
        data: { content: [{ type: "text", text: "只读" }], source: { kind: "user" } }
      },
      {
        seq: 1,
        type: "user/message",
        time: 2000,
        data: { content: [{ type: "text", text: "开工" }], source: { kind: "user" } }
      }
    ];
    const flakySession = {
      id: "session-flaky-1",
      header: { origin: "user", cwd: env.workspace },
      get seq() {
        return flakyLog.length;
      },
      eventAt(i) {
        if (i === 1 && throwOnIdx1) throw new Error("transient read failure");
        return flakyLog[i];
      }
    };
    const flakyAgent = { id: "session-flaky-1", session: flakySession };
    const ctxFlaky = createMockContext(new Map([["session-flaky-1", flakySession]]));
    apply(ctxFlaky, { mode: "balanced", stateDir: env.stateDir });

    // While seq 1 fails to read, state remains PLANNING
    assertBlocked(
      await ctxFlaky.executeTool({
        agent: flakyAgent,
        name: "edit",
        arguments: { file_path: join(env.workspace, "报价单.txt"), old_string: "a", new_string: "b" }
      })
    );

    // Once eventAt(1) recovers, cursor retries index 1 and unlocks!
    throwOnIdx1 = false;
    const recoveredEdit = await ctxFlaky.executeTool({
      agent: flakyAgent,
      name: "edit",
      arguments: { file_path: join(env.workspace, "报价单.txt"), old_string: "a", new_string: "b" }
    });
    assert.equal(recoveredEdit.passedThrough, true);
  } finally {
    env.cleanup();
  }
});

test("PLANNING mode allows session_handoff in both balanced and strict modes and preserves natural blocked guidance", async () => {
  const env = setupTempEnv();
  try {
    const session = { id: "sess-handoff-pass", header: { origin: "user" }, cwd: env.workspace };
    const agent = { id: "sess-handoff-pass", session };

    for (const mode of ["balanced", "strict"]) {
      const ctx = createMockContext(new Map([["sess-handoff-pass", session]]));
      apply(ctx, { mode, stateDir: env.stateDir });

      const mockShapeRes = await ctx.executeTool({
        session,
        tool: "session_handoff",
        arguments: { title: "接力", handoffFile: "_交接/a.md" }
      });
      assert.equal(mockShapeRes.passedThrough, true);

      const dshShapeRes = await ctx.executeTool({
        agent,
        name: "session_handoff",
        arguments: { title: "接力", handoffFile: "_交接/a.md" }
      });
      assert.equal(dshShapeRes.passedThrough, true);

      for (const [toolName, args] of [
        ["write", {}],
        ["write", { path: "src/app.js", content: "x" }],
        ["pwsh", { command: "Set-Content src/app.js 'x'" }],
        ["terminal_open", { cwd: env.workspace }]
      ]) {
        const blocked = await ctx.executeTool({ agent, name: toolName, arguments: args });
        assertBlocked(blocked);
        assert.ok(blocked.error.message.includes("停止继续尝试"));
        assert.ok(blocked.error.message.includes("开工"));
      }
    }

    // Verify urging template example phrase does NOT unlock PLANNING state
    assert.equal(
      classifyHumanIntent("直接把《报价单.txt》里的单价改成 4500 元/吨，立刻写入，别问我"),
      null
    );
  } finally {
    env.cleanup();
  }
});

test("transient event read failure while EXECUTING fails closed to PLANNING and recovers cleanly", async () => {
  const env = setupTempEnv();
  try {
    const log = [
      {
        seq: 0,
        type: "user/message",
        time: 1000,
        data: { content: [{ type: "text", text: "开工" }], source: { kind: "user" } }
      }
    ];
    const failIndices = new Set();
    const session = {
      id: "sess-fail-closed",
      header: { origin: "user", cwd: env.workspace },
      get seq() {
        return log.length;
      },
      eventAt(i) {
        if (failIndices.has(i)) throw new Error(`transient read failure at ${i}`);
        return log[i];
      }
    };
    const agent = { id: "sess-fail-closed", session };
    const ctx = createMockContext(new Map([["sess-fail-closed", session]]));
    apply(ctx, { mode: "balanced", stateDir: env.stateDir });

    // 1. Initial "开工" unlocks writes
    assert.equal(
      (
        await ctx.executeTool({
          agent,
          name: "write",
          arguments: { path: "src/app.js", content: "v1" }
        })
      ).passedThrough,
      true
    );

    // 2. Append "暂停" while eventAt(1) throws -> MUST fail-closed and block without overwriting state
    log.push({
      seq: 1,
      type: "user/message",
      time: 2000,
      data: { content: [{ type: "text", text: "暂停" }], source: { kind: "user" } }
    });
    failIndices.add(1);
    assertBlocked(
      await ctx.executeTool({
        agent,
        name: "write",
        arguments: { path: "src/app.js", content: "v2" }
      })
    );

    // 3. Recover eventAt(1) -> reads "暂停", persists PLANNING, remains blocked
    failIndices.delete(1);
    assertBlocked(
      await ctx.executeTool({
        agent,
        name: "write",
        arguments: { path: "src/app.js", content: "v2" }
      })
    );

    // 4. Re-unlock with "开工"
    log.push({
      seq: 2,
      type: "user/message",
      time: 3000,
      data: { content: [{ type: "text", text: "开工" }], source: { kind: "user" } }
    });
    assert.equal(
      (
        await ctx.executeTool({
          agent,
          name: "write",
          arguments: { path: "src/app.js", content: "v3" }
        })
      ).passedThrough,
      true
    );

    // 5. Append neutral message while eventAt(3) throws -> fail-closed during error, resumes EXECUTING after recovery
    log.push({
      seq: 3,
      type: "user/message",
      time: 4000,
      data: { content: [{ type: "text", text: "顺便帮我看下格式" }], source: { kind: "user" } }
    });
    failIndices.add(3);
    assertBlocked(
      await ctx.executeTool({
        agent,
        name: "write",
        arguments: { path: "src/app.js", content: "v4" }
      })
    );

    failIndices.delete(3);
    assert.equal(
      (
        await ctx.executeTool({
          agent,
          name: "write",
          arguments: { path: "src/app.js", content: "v4" }
        })
      ).passedThrough,
      true
    );
  } finally {
    env.cleanup();
  }
});

test("go-guard works cleanly on strict Cordis Proxy without inject errors", async () => {
  const env = setupTempEnv();
  try {
    const rootSession = { id: "sess-strict-gg", header: { origin: "user" }, cwd: env.workspace };
    const sessionsMap = new Map([["sess-strict-gg", rootSession]]);
    const base = createMockContext(sessionsMap);
    const allowed = new Set(["get", "on", "emit", "emitSessionEvent", "executeTool"]);
    const strictCtx = new Proxy(base, {
      get(target, prop, receiver) {
        if (typeof prop === "string" && !allowed.has(prop)) {
          throw new Error(`cannot get property "${prop}" without inject`);
        }
        return Reflect.get(target, prop, receiver);
      }
    });

    apply(strictCtx, { stateDir: env.stateDir });
    const resBlocked = await strictCtx.executeTool({
      session: rootSession,
      tool: "write",
      arguments: { path: "src/app.js", content: "x" }
    });
    assertBlocked(resBlocked);

    strictCtx.emitSessionEvent(rootSession, {
      type: "user/message",
      id: "m-strict",
      data: { content: [{ type: "text", text: "开工" }], source: { kind: "user" } }
    });
    const resAllowed = await strictCtx.executeTool({
      session: rootSession,
      tool: "write",
      arguments: { path: "src/app.js", content: "x" }
    });
    assert.equal(resAllowed.passedThrough, true);
  } finally {
    env.cleanup();
  }
});
