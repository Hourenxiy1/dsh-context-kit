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
        data: { content: [{ type: "text", text: msg }] }
      });
      assertBlocked(
        await ctx.executeTool({
          session: rootSession,
          tool: "write",
          arguments: { path: "src/x.js", content: "1" }
        })
      );
    }

    // Non-human notices containing "开工" MUST be ignored
    for (const source of [
      { kind: "compact-checkpoint" },
      { kind: "spine-checkpoint" },
      { form: "notice" }
    ]) {
      ctx.emitSessionEvent(rootSession, {
        type: "user/message",
        data: { content: [{ type: "text", text: "请回复「开工」" }], source }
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
      data: { content: [{ type: "text", text: "好的，开工" }] }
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
        data: { content: [{ type: "text", text: "开工" }] }
      });
      ctx.emitSessionEvent(rootSession, {
        type: "user/message",
        data: { content: [{ type: "text", text: stopWord }] }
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
        { id: "e1", type: "user/message", data: { content: [{ type: "text", text: "确认执行" }] } }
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
