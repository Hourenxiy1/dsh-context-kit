import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

import {
  parseVerifyArgs,
  parseYamlFrontmatter,
  REQUIRED_EXPERIMENTAL_BUNDLES,
  verifyInstall
} from "../scripts/verify-install.mjs";
import { scanPrivacy } from "../scripts/privacy-scan.mjs";
import { listTgzEntries, REQUIRED_TAR_ENTRIES } from "../scripts/pack-release.mjs";

const REPO_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));

function createMockDshHome(baseDir, overrides = {}) {
  const profile = overrides.profile || "desktop";
  const profileDir = join(baseDir, "profiles", profile);
  const kitDir = join(profileDir, "node_modules", "dsh-context-kit");
  const skillDir = join(baseDir, "skills", "handoff");

  mkdirSync(kitDir, { recursive: true });
  mkdirSync(skillDir, { recursive: true });

  const pkg = overrides.pkg || {
    name: `dsh-profile-${profile}`,
    private: true,
    dependencies: {
      "dsh-context-kit": "^1.0.0",
      "dsh-live-compact": "^1.0.0",
      "@deepseek-ai/dsh-experimental-session-search": "^0.2.0",
      "@deepseek-ai/dsh-experimental-session-titles-bundle": "^0.2.0",
      "@deepseek-ai/dsh-experimental-client-ui-stats": "^0.2.0"
    },
    dsh: {
      profile: {
        bundles: [
          "dsh-context-kit",
          "dsh-live-compact",
          "@deepseek-ai/dsh-experimental-session-search",
          "@deepseek-ai/dsh-experimental-session-titles-bundle",
          "@deepseek-ai/dsh-experimental-client-ui-stats"
        ]
      }
    }
  };

  if (overrides.rawPkg !== undefined) {
    writeFileSync(join(profileDir, "package.json"), overrides.rawPkg, "utf8");
  } else {
    writeFileSync(join(profileDir, "package.json"), JSON.stringify(pkg, null, 2) + "\n", "utf8");
  }

  if (!overrides.skipAgents) {
    writeFileSync(
      join(baseDir, "AGENTS.md"),
      overrides.agentsText ?? "# 全局规则\n\n先备份再修改。\n",
      "utf8"
    );
  }

  if (!overrides.skipSkill) {
    writeFileSync(
      join(skillDir, "SKILL.md"),
      overrides.skillText ??
        "---\nname: handoff\ndescription: 安全热切并生成交接单。\n---\n\n# handoff\n",
      "utf8"
    );
  }

  if (!overrides.skipCordisPatch) {
    writeFileSync(join(kitDir, "cordis.patch.yml"), "- insert:\n    - id: context-monitor\n", "utf8");
  }

  return { profileDir, kitDir, skillDir };
}

test("templates exist without BOM and SKILL.md frontmatter is valid", () => {
  const requiredTemplates = [
    "templates/AGENTS.global.md",
    "templates/skills/handoff/SKILL.md",
    "templates/workspace-hub/README.md",
    "templates/workspace-hub/HANDOFF_TEMPLATE.md",
    "docs/ANTI_OVERFLOW_DESIGN.md"
  ];

  for (const rel of requiredTemplates) {
    const abs = join(REPO_ROOT, rel);
    const buf = readFileSync(abs);
    assert.ok(buf.length > 0, `${rel} should be non-empty`);
    const hasBom = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
    assert.equal(hasBom, false, `${rel} must not contain UTF-8 BOM`);
  }

  const agentsText = readFileSync(join(REPO_ROOT, "templates/AGENTS.global.md"), "utf8");
  const agentsLines = agentsText.split(/\r?\n/).length;
  assert.ok(agentsLines >= 75 && agentsLines <= 135, `AGENTS.global.md line count (${agentsLines}) should be within 75-135 lines`);
  assert.ok(agentsText.includes("开工窗口评估"));
  assert.ok(agentsText.includes("[上下文监控]"));
  assert.ok(agentsText.includes("热切新窗开工"));
  assert.ok(agentsText.includes("热切开工"));
  assert.ok(agentsText.includes("先热切"));
  assert.ok(agentsText.includes("严禁擅自留在当前窗口直接修改正式文件"));
  assert.ok(agentsText.includes("阶段分窗与热切里程碑"));
  assert.ok(agentsText.includes("执行期防爆刹车"));
  assert.ok(agentsText.includes("多路分身（子代理）防爆与残血换兵"));
  assert.ok(agentsText.includes("热缓存"));

  const skillText = readFileSync(join(REPO_ROOT, "templates/skills/handoff/SKILL.md"), "utf8");
  const fm = parseYamlFrontmatter(skillText);
  assert.equal(fm.valid, true, fm.error);
  assert.equal(fm.fields.name, "handoff");
  assert.ok(fm.fields.description && fm.fields.description.length > 10);
  assert.ok(skillText.includes("_交接/"));
  assert.ok(skillText.includes("session_handoff"));
  assert.ok(skillText.includes("autoExecute"));
  assert.ok(skillText.includes("autoExecuteDowngraded"));
  assert.equal(skillText.includes("conver" + "sation://"), false);
});

test("scanPrivacy passes on owned templates/scripts/docs and catches BOM, leaks, and empty scans", () => {
  const ownedScan = scanPrivacy({
    rootDir: REPO_ROOT,
    paths: [
      "templates",
      "docs",
      "scripts",
      "README.md",
      "DSH上下文管理一键安装指南.md",
      "tests/templates-verify.test.mjs",
      "package.json",
      "cordis.patch.yml"
    ]
  });
  assert.equal(ownedScan.ok, true, JSON.stringify(ownedScan.findings, null, 2));
  assert.ok(ownedScan.filesScanned >= 10);

  const tmp = mkdtempSync(join(tmpdir(), "dsh-kit-privacy-"));
  try {
    // Empty directory must fail, never false PASS
    const emptyScan = scanPrivacy({ rootDir: tmp });
    assert.equal(emptyScan.ok, false);
    assert.equal(emptyScan.findings[0]?.rule, "empty-scan");

    // Detect BOM + forbidden strings constructed dynamically so this test file stays clean
    const bomFile = join(tmp, "bom.md");
    writeFileSync(bomFile, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("clean text\n", "utf8")]));

    const leakFile = join(tmp, "leak.md");
    const badName = String.fromCharCode(0x674e, 0x542f, 0x5149);
    const badSecret = "s" + "k-test1234567890";
    const badProto = "conver" + "sation://abc";
    writeFileSync(leakFile, `${badName}\n${badSecret}\n${badProto}\ntask-normal\n`, "utf8");

    const dirtyScan = scanPrivacy({ rootDir: tmp });
    assert.equal(dirtyScan.ok, false);
    const rules = new Set(dirtyScan.findings.map((f) => f.rule));
    assert.equal(rules.has("utf8-bom"), true);
    assert.equal(rules.has("personal-name-full"), true);
    assert.equal(rules.has("secret-sk"), true);
    assert.equal(rules.has("internal-conversation-link"), true);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("verifyInstall passes on valid mock DSH_HOME and supports file: local link", () => {
  const tmp = mkdtempSync(join(tmpdir(), "dsh-kit-verify-ok-"));
  try {
    createMockDshHome(tmp);
    const res = verifyInstall({ dshHome: tmp, profile: "desktop" });
    assert.equal(res.ok, true, JSON.stringify(res.checks, null, 2));
    assert.ok(res.checks.length >= 9);
    assert.equal(res.checks.every((c) => c.ok), true);

    // Also test desktop --check-dump ESM subpath + client verification using real installed package copy/exports
    const tmpEsm = mkdtempSync(join(tmpdir(), "dsh-kit-verify-esm-"));
    try {
      createMockDshHome(tmpEsm);
      const nmKit = join(tmpEsm, "profiles", "desktop", "node_modules", "dsh-context-kit");
      mkdirSync(join(nmKit, "src", "client"), { recursive: true });
      mkdirSync(join(nmKit, "src", "context-monitor"), { recursive: true });
      mkdirSync(join(nmKit, "src", "handoff"), { recursive: true });
      mkdirSync(join(nmKit, "src", "go-guard"), { recursive: true });
      const validPkg = {
        name: "dsh-context-kit",
        version: "1.1.0",
        type: "module",
        exports: {
          ".": "./src/index.js",
          "./client": "./src/client/index.js",
          "./context-monitor": "./src/context-monitor/index.js",
          "./handoff": "./src/handoff/index.js",
          "./go-guard": "./src/go-guard/index.js",
          "./cordis.patch.yml": "./cordis.patch.yml"
        },
        dsh: {
          client: {
            platform: "web",
            immediately: true
          }
        }
      };
      const validPatch =
        "- insert:\n    - id: dsh-context-kit-ui\n      name: \"dsh-context-kit\"\n    - id: cm\n      name: \"dsh-context-kit/context-monitor\"\n    - id: ho\n      name: \"dsh-context-kit/handoff\"\n    - id: gg\n      name: \"dsh-context-kit/go-guard\"\n";
      const validClient = "window.__ModuleLoader__.load({ id: 'dsh-context-kit', factory() { return { apply() {} }; } });\n";

      writeFileSync(join(nmKit, "package.json"), JSON.stringify(validPkg), "utf8");
      writeFileSync(join(nmKit, "cordis.patch.yml"), validPatch, "utf8");
      writeFileSync(join(nmKit, "src", "index.js"), "export const name='dsh-context-kit'; export function apply(){}\n", "utf8");
      writeFileSync(join(nmKit, "src", "client", "index.js"), validClient, "utf8");
      writeFileSync(join(nmKit, "src", "context-monitor", "index.js"), "export const name='context-monitor'; export function apply(){}\n", "utf8");
      writeFileSync(join(nmKit, "src", "handoff", "index.js"), "export const name='session-handoff'; export function apply(){}\n", "utf8");
      writeFileSync(join(nmKit, "src", "go-guard", "index.js"), "export const name='go-guard'; export function apply(){}\n", "utf8");

      const esmRes = verifyInstall({ dshHome: tmpEsm, profile: "desktop", checkDump: true });
      assert.equal(esmRes.ok, true, JSON.stringify(esmRes.checks, null, 2));
      assert.equal(esmRes.checks.find((c) => c.id === "dsh-dump-config")?.ok, true);

      // Negative 1: cordis.patch.yml missing root "dsh-context-kit" entry must fail
      writeFileSync(
        join(nmKit, "cordis.patch.yml"),
        "- insert:\n    - id: cm\n      name: \"dsh-context-kit/context-monitor\"\n    - id: ho\n      name: \"dsh-context-kit/handoff\"\n    - id: gg\n      name: \"dsh-context-kit/go-guard\"\n",
        "utf8"
      );
      const missingRootPatch = verifyInstall({ dshHome: tmpEsm, profile: "desktop", checkDump: true });
      assert.equal(missingRootPatch.ok, false);
      assert.equal(missingRootPatch.checks.find((c) => c.id === "dsh-dump-config")?.ok, false);
      writeFileSync(join(nmKit, "cordis.patch.yml"), validPatch, "utf8");

      // Negative 2: package.json missing ./client export or dsh.client.platform !== "web" must fail
      const pkgNoClient = structuredClone(validPkg);
      delete pkgNoClient.exports["./client"];
      writeFileSync(join(nmKit, "package.json"), JSON.stringify(pkgNoClient), "utf8");
      const missingClientExport = verifyInstall({ dshHome: tmpEsm, profile: "desktop", checkDump: true });
      assert.equal(missingClientExport.ok, false);
      assert.equal(missingClientExport.checks.find((c) => c.id === "dsh-dump-config")?.ok, false);

      const pkgBadPlatform = structuredClone(validPkg);
      pkgBadPlatform.dsh.client.platform = "node";
      writeFileSync(join(nmKit, "package.json"), JSON.stringify(pkgBadPlatform), "utf8");
      const badPlatform = verifyInstall({ dshHome: tmpEsm, profile: "desktop", checkDump: true });
      assert.equal(badPlatform.ok, false);
      assert.equal(badPlatform.checks.find((c) => c.id === "dsh-dump-config")?.ok, false);
      writeFileSync(join(nmKit, "package.json"), JSON.stringify(validPkg), "utf8");

      // Negative 3: client entry containing top-level ESM export must fail
      writeFileSync(
        join(nmKit, "src", "client", "index.js"),
        "export const x = 1;\nwindow.__ModuleLoader__.load({ id: 'dsh-context-kit', factory() { return {}; } });\n",
        "utf8"
      );
      const badClientEsm = verifyInstall({ dshHome: tmpEsm, profile: "desktop", checkDump: true });
      assert.equal(badClientEsm.ok, false);
      assert.equal(badClientEsm.checks.find((c) => c.id === "dsh-dump-config")?.ok, false);

      // Negative 4: client entry containing UTF-8 BOM must fail
      writeFileSync(
        join(nmKit, "src", "client", "index.js"),
        Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(validClient, "utf8")])
      );
      const bomClient = verifyInstall({ dshHome: tmpEsm, profile: "desktop", checkDump: true });
      assert.equal(bomClient.ok, false);
      assert.equal(bomClient.checks.find((c) => c.id === "dsh-dump-config")?.ok, false);
    } finally {
      rmSync(tmpEsm, { recursive: true, force: true });
    }

    // Also test resolving cordis.patch.yml via file: dependency without node_modules copy
    const tmpLinked = mkdtempSync(join(tmpdir(), "dsh-kit-verify-link-"));
    try {
      const localKit = join(tmpLinked, "local-kit");
      mkdirSync(localKit, { recursive: true });
      writeFileSync(join(localKit, "cordis.patch.yml"), "- insert: []\n", "utf8");

      createMockDshHome(tmpLinked, {
        skipCordisPatch: true,
        pkg: {
          name: "dsh-profile-desktop",
          dependencies: {
            "dsh-context-kit": "file:../../local-kit",
            "dsh-live-compact": "^1.0.0"
          },
          dsh: {
            profile: {
              bundles: [
                "dsh-context-kit",
                "dsh-live-compact",
                ...REQUIRED_EXPERIMENTAL_BUNDLES
              ]
            }
          }
        }
      });
      const linkedRes = verifyInstall({ dshHome: tmpLinked, profile: "desktop" });
      assert.equal(linkedRes.ok, true, JSON.stringify(linkedRes.checks, null, 2));
    } finally {
      rmSync(tmpLinked, { recursive: true, force: true });
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("verifyInstall fails on missing files, invalid frontmatter, corrupt JSON, and legacy conflict", () => {
  // 1. Missing AGENTS.md
  {
    const tmp = mkdtempSync(join(tmpdir(), "dsh-kit-v-agents-"));
    try {
      createMockDshHome(tmp, { skipAgents: true });
      const res = verifyInstall({ dshHome: tmp, profile: "desktop" });
      assert.equal(res.ok, false);
      assert.equal(res.checks.find((c) => c.id === "global-agents-md")?.ok, false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  // 2. Invalid SKILL.md frontmatter name
  {
    const tmp = mkdtempSync(join(tmpdir(), "dsh-kit-v-skill-"));
    try {
      createMockDshHome(tmp, {
        skillText: "---\nname: wrong-name\ndescription: test\n---\n"
      });
      const res = verifyInstall({ dshHome: tmp, profile: "desktop" });
      assert.equal(res.ok, false);
      assert.equal(res.checks.find((c) => c.id === "handoff-skill-md")?.ok, false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  // 3. Missing cordis.patch.yml
  {
    const tmp = mkdtempSync(join(tmpdir(), "dsh-kit-v-patch-"));
    try {
      createMockDshHome(tmp, { skipCordisPatch: true });
      const res = verifyInstall({ dshHome: tmp, profile: "desktop" });
      assert.equal(res.ok, false);
      assert.equal(res.checks.find((c) => c.id === "cordis-patch-yml")?.ok, false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  // 4. Legacy dsh-compaction-notifier still active in bundles
  {
    const tmp = mkdtempSync(join(tmpdir(), "dsh-kit-v-legacy-"));
    try {
      createMockDshHome(tmp, {
        pkg: {
          name: "dsh-profile-desktop",
          dependencies: { "dsh-context-kit": "^1.0.0" },
          dsh: {
            profile: {
              bundles: [
                "dsh-context-kit",
                "dsh-live-compact",
                "dsh-compaction-notifier",
                ...REQUIRED_EXPERIMENTAL_BUNDLES
              ]
            }
          }
        }
      });
      const res = verifyInstall({ dshHome: tmp, profile: "desktop" });
      assert.equal(res.ok, false);
      assert.equal(res.checks.find((c) => c.id === "no-legacy-dsh-compaction-notifier")?.ok, false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  // 5. Missing experimental bundle & corrupt JSON
  {
    const tmp = mkdtempSync(join(tmpdir(), "dsh-kit-v-exp-"));
    try {
      createMockDshHome(tmp, {
        pkg: {
          name: "dsh-profile-desktop",
          dependencies: { "dsh-context-kit": "^1.0.0" },
          dsh: {
            profile: {
              bundles: [
                "dsh-context-kit",
                "dsh-live-compact",
                "@deepseek-ai/dsh-experimental-session-titles-bundle",
                "@deepseek-ai/dsh-experimental-client-ui-stats"
              ]
            }
          }
        }
      });
      const res = verifyInstall({ dshHome: tmp, profile: "desktop" });
      assert.equal(res.ok, false);
      assert.equal(
        res.checks.find((c) => c.id === "bundle-@deepseek-ai/dsh-experimental-session-search")?.ok,
        false
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  {
    const tmp = mkdtempSync(join(tmpdir(), "dsh-kit-v-json-"));
    try {
      createMockDshHome(tmp, { rawPkg: "{broken json" });
      const res = verifyInstall({ dshHome: tmp, profile: "desktop" });
      assert.equal(res.ok, false);
      assert.equal(res.checks.find((c) => c.id === "profile-package-json")?.ok, false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }
});

test("parseVerifyArgs and listTgzEntries parse flags and tar entries accurately", () => {
  const parsed = parseVerifyArgs(["--dsh-home", "/mock/dsh", "--profile", "work", "--check-dump", "--json"]);
  assert.equal(parsed.dshHome, "/mock/dsh");
  assert.equal(parsed.profile, "work");
  assert.equal(parsed.checkDump, true);
  assert.equal(parsed.json, true);
  assert.throws(() => parseVerifyArgs(["--unknown-flag"]));
  assert.throws(() => parseVerifyArgs(["--profile"]));

  // Build synthetic minimal ustar tar entry in memory and verify listTgzEntries
  const fileContent = Buffer.from("- insert: []\n", "utf8");
  const header = Buffer.alloc(512, 0);
  Buffer.from("package/cordis.patch.yml", "utf8").copy(header, 0);
  Buffer.from("0000644\0", "ascii").copy(header, 100);
  Buffer.from("0000000\0", "ascii").copy(header, 108);
  Buffer.from("0000000\0", "ascii").copy(header, 116);
  Buffer.from(fileContent.length.toString(8).padStart(11, "0") + "\0", "ascii").copy(header, 124);
  Buffer.from("00000000000\0", "ascii").copy(header, 136);
  Buffer.from("        ", "ascii").copy(header, 148);
  header[156] = "0".charCodeAt(0);
  Buffer.from("ustar\0", "ascii").copy(header, 257);
  Buffer.from("00", "ascii").copy(header, 263);

  let sum = 0;
  for (let i = 0; i < 512; i++) sum += header[i];
  Buffer.from(sum.toString(8).padStart(6, "0") + "\0 ", "ascii").copy(header, 148);

  const dataBlock = Buffer.alloc(512, 0);
  fileContent.copy(dataBlock, 0);
  const eofBlocks = Buffer.alloc(1024, 0);
  const tgz = gzipSync(Buffer.concat([header, dataBlock, eofBlocks]));

  const entries = listTgzEntries(tgz);
  assert.deepEqual(entries, ["package/cordis.patch.yml"]);
  assert.equal(REQUIRED_TAR_ENTRIES.includes("package/cordis.patch.yml"), true);
  assert.equal(REQUIRED_TAR_ENTRIES.includes("package/src/index.js"), true);
  assert.equal(REQUIRED_TAR_ENTRIES.includes("package/src/client/index.js"), true);
  assert.equal(REQUIRED_TAR_ENTRIES.includes("package/src/shared/go-intent.js"), true);
});

test("package.json declares v1.3.0 and DSH v0.2/v0.3/v0.4 compatible ranges excluding v0.5.0+", () => {
  const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8"));
  assert.equal(pkg.version, "1.3.0");

  const expectedRange = ">=0.2.0-rc.2 <0.5.0-0 || ^0.2.2-rc.1 || ^0.3.0-alpha.1 || ^0.4.0-alpha.1";
  assert.equal(pkg.engines?.dsh, expectedRange);
  assert.equal(pkg.peerDependencies?.["@deepseek-ai/dsh-agent"], expectedRange);
  assert.equal(pkg.peerDependencies?.["@deepseek-ai/dsh-llm"], expectedRange);
  assert.equal(pkg.peerDependencies?.["@deepseek-ai/dsh-tools"], expectedRange);
  assert.equal(pkg.peerDependencies?.["@deepseek-ai/schemastery"], ">=3.18.0 <4");

  // Lightweight semver check matching DSH compatibility-preflight (includePrerelease) semantics
  const parseSemver = (v) => {
    const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(v);
    assert.ok(m, `invalid semver: ${v}`);
    return {
      maj: Number(m[1]),
      min: Number(m[2]),
      pat: Number(m[3]),
      pre: m[4] ? m[4].split(".") : []
    };
  };
  const cmp = (a, b) => {
    for (const k of ["maj", "min", "pat"]) {
      if (a[k] !== b[k]) return a[k] - b[k];
    }
    if (a.pre.length === 0 && b.pre.length === 0) return 0;
    if (a.pre.length === 0) return 1;
    if (b.pre.length === 0) return -1;
    const len = Math.max(a.pre.length, b.pre.length);
    for (let i = 0; i < len; i++) {
      if (a.pre[i] === undefined) return -1;
      if (b.pre[i] === undefined) return 1;
      const ai = /^\d+$/.test(a.pre[i]) ? Number(a.pre[i]) : a.pre[i];
      const bi = /^\d+$/.test(b.pre[i]) ? Number(b.pre[i]) : b.pre[i];
      if (ai === bi) continue;
      if (typeof ai === "number" && typeof bi === "number") return ai - bi;
      if (typeof ai === "number") return -1;
      if (typeof bi === "number") return 1;
      return ai < bi ? -1 : 1;
    }
    return 0;
  };
  const satisfies = (verStr, rangeStr) => {
    const v = parseSemver(verStr);
    return rangeStr.split("||").some((orPart) =>
      orPart
        .trim()
        .split(/\s+/)
        .every((tok) => {
          if (tok.startsWith(">=")) return cmp(v, parseSemver(tok.slice(2))) >= 0;
          if (tok.startsWith("<")) return cmp(v, parseSemver(tok.slice(1))) < 0;
          if (tok.startsWith("^")) {
            const base = parseSemver(tok.slice(1));
            const upper =
              base.maj > 0
                ? { maj: base.maj + 1, min: 0, pat: 0, pre: ["0"] }
                : { maj: 0, min: base.min + 1, pat: 0, pre: ["0"] };
            return cmp(v, base) >= 0 && cmp(v, upper) < 0;
          }
          return cmp(v, parseSemver(tok)) === 0;
        })
    );
  };

  for (const okVer of ["0.2.0-rc.2", "0.2.2-rc.1", "0.3.0-alpha.1", "0.3.0-rc.2", "0.4.0-alpha.1", "0.4.0-rc.1", "0.4.0", "0.4.9"]) {
    assert.equal(satisfies(okVer, expectedRange), true, `expected ${okVer} to satisfy ${expectedRange}`);
  }
  for (const badVer of ["0.1.9", "0.2.0-rc.1", "0.5.0-alpha.1", "0.5.0", "1.0.0"]) {
    assert.equal(satisfies(badVer, expectedRange), false, `expected ${badVer} NOT to satisfy ${expectedRange}`);
  }
});
