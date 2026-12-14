import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Script } from "node:vm";

import { readJsonSafe, stripBom } from "../src/shared/atomic-fs.js";

export const REQUIRED_CORE_BUNDLES = [
  "dsh-context-kit",
  "dsh-live-compact"
];

export const REQUIRED_EXPERIMENTAL_BUNDLES = [
  "@deepseek-ai/dsh-experimental-session-search",
  "@deepseek-ai/dsh-experimental-session-titles-bundle",
  "@deepseek-ai/dsh-experimental-client-ui-stats"
];

export const LEGACY_CONFLICT_BUNDLES = [
  "dsh-compaction-notifier"
];

/**
 * Parse CLI arguments for verify-install.
 * @param {string[]} argv
 */
export function parseVerifyArgs(argv) {
  const opts = {
    dshHome: join(homedir(), ".dsh"),
    profile: "desktop",
    checkDump: false,
    json: false,
    dshBin: ""
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--dsh-home") {
      if (i + 1 >= argv.length) throw new Error("--dsh-home 缺少路径参数");
      opts.dshHome = argv[++i];
    } else if (arg === "--profile") {
      if (i + 1 >= argv.length) throw new Error("--profile 缺少配置名称");
      opts.profile = argv[++i];
    } else if (arg === "--dsh-bin") {
      if (i + 1 >= argv.length) throw new Error("--dsh-bin 缺少可执行文件路径");
      opts.dshBin = argv[++i];
    } else if (arg === "--check-dump" || arg === "--check-load") {
      opts.checkDump = true;
    } else if (arg === "--json") {
      opts.json = true;
    } else if (arg === "--help" || arg === "-h") {
      opts.help = true;
    } else {
      throw new Error(`未知参数: ${arg}`);
    }
  }
  return opts;
}

/**
 * Check whether a bundle list contains the target package name.
 * @param {unknown} bundles
 * @param {string} target
 * @returns {boolean}
 */
export function hasBundleEntry(bundles, target) {
  if (!Array.isArray(bundles)) return false;
  return bundles.some((item) => {
    if (typeof item === "string") return item === target;
    if (item && typeof item === "object") {
      return item.name === target || item.id === target || item.package === target;
    }
    return false;
  });
}

/**
 * Parse YAML frontmatter block from a Markdown file.
 * @param {string} content
 * @returns {{ valid: boolean, fields: Record<string, string>, error?: string }}
 */
export function parseYamlFrontmatter(content) {
  const normalized = stripBom(content).replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) {
    return { valid: false, fields: {}, error: "缺少开头的 --- frontmatter 分隔线" };
  }
  const endIdx = normalized.indexOf("\n---", 4);
  if (endIdx === -1) {
    return { valid: false, fields: {}, error: "缺少闭合的 --- frontmatter 分隔线" };
  }
  const afterEnd = normalized[endIdx + 4];
  if (afterEnd !== undefined && afterEnd !== "\n") {
    return { valid: false, fields: {}, error: "frontmatter 结束分隔线格式无效" };
  }

  const yamlBlock = normalized.slice(4, endIdx);
  /** @type {Record<string, string>} */
  const fields = {};
  for (const rawLine of yamlBlock.split("\n")) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const colonIdx = line.indexOf(":");
    if (colonIdx <= 0) continue;
    const key = line.slice(0, colonIdx).trim();
    let val = line.slice(colonIdx + 1).trim();
    if (
      (val.startsWith("\"") && val.endsWith("\"") && val.length >= 2) ||
      (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
    ) {
      val = val.slice(1, -1);
    }
    fields[key] = val;
  }
  return { valid: true, fields };
}

/**
 * Resolve cordis.patch.yml from node_modules or file:/link: dependency spec.
 * @param {string} profileDir
 * @param {Record<string, unknown> | undefined} deps
 * @returns {{ found: boolean, path: string }}
 */
function resolveCordisPatch(profileDir, deps) {
  const nmPath = join(profileDir, "node_modules", "dsh-context-kit", "cordis.patch.yml");
  if (existsSync(nmPath)) {
    return { found: true, path: nmPath };
  }
  const spec = deps && typeof deps["dsh-context-kit"] === "string" ? deps["dsh-context-kit"].trim() : "";
  for (const prefix of ["file:", "link:"]) {
    if (spec.startsWith(prefix)) {
      const rawTarget = spec.slice(prefix.length).trim();
      const targetDir = isAbsolute(rawTarget) ? rawTarget : resolve(profileDir, rawTarget);
      const linkedPatch = join(targetDir, "cordis.patch.yml");
      if (existsSync(linkedPatch)) {
        return { found: true, path: linkedPatch };
      }
    }
  }
  return { found: false, path: nmPath };
}

const EXPECTED_SUBPATH_PLUGINS = [
  "dsh-context-kit/context-monitor",
  "dsh-context-kit/handoff",
  "dsh-context-kit/go-guard"
];

const ROOT_PATCH_ENTRY_RE = /name:\s*["']?dsh-context-kit["']?(?:\s|$)/m;
const TOP_LEVEL_ESM_RE = /^\s*(?:import|export)\b/m;

/**
 * Validate `dsh-context-kit` client entry (`exports["./client"]`, `dsh.client`, classic-script syntax).
 * @param {string} kitDir
 * @returns {{ ok: boolean, detail: string }}
 */
export function verifyClientEntry(kitDir) {
  const kitPkg = readJsonSafe(join(kitDir, "package.json"), null);
  if (!kitPkg.ok || !kitPkg.existed || !kitPkg.data || typeof kitPkg.data !== "object") {
    return { ok: false, detail: `无法读取 dsh-context-kit/package.json (${kitDir})` };
  }

  const pkgData = /** @type {Record<string, any>} */ (kitPkg.data);
  const clientExport = pkgData.exports?.["./client"];
  const clientTarget =
    typeof clientExport === "string"
      ? clientExport
      : typeof clientExport?.default === "string"
        ? clientExport.default
        : "";
  if (!clientTarget) {
    return { ok: false, detail: `package.json exports 缺少 "./client" 导出` };
  }
  if (pkgData.dsh?.client?.platform !== "web") {
    return {
      ok: false,
      detail: `package.json dsh.client.platform 应为 "web"，当前为 ${JSON.stringify(pkgData.dsh?.client?.platform)}`
    };
  }

  const clientPath = resolve(kitDir, clientTarget);
  if (!existsSync(clientPath)) {
    return { ok: false, detail: `客户端入口文件不存在: ${clientPath}` };
  }

  let source;
  try {
    const rawBuf = readFileSync(clientPath);
    if (rawBuf.length >= 3 && rawBuf[0] === 0xef && rawBuf[1] === 0xbb && rawBuf[2] === 0xbf) {
      return { ok: false, detail: `客户端入口不得包含 UTF-8 BOM 头: ${clientPath}` };
    }
    source = rawBuf.toString("utf8");
  } catch (err) {
    return {
      ok: false,
      detail: `读取客户端入口失败: ${err instanceof Error ? err.message : String(err)}`
    };
  }

  if (!source.includes("window.__ModuleLoader__.load")) {
    return { ok: false, detail: `客户端入口缺少 window.__ModuleLoader__.load 注册调用` };
  }
  if (TOP_LEVEL_ESM_RE.test(source)) {
    return { ok: false, detail: `客户端入口不得包含顶层 import/export 语句（DSH 以 classic script 加载）` };
  }
  try {
    new Script(source, { filename: clientPath });
  } catch (err) {
    return {
      ok: false,
      detail: `客户端入口脚本语法解析失败: ${err instanceof Error ? err.message : String(err)}`
    };
  }

  return { ok: true, detail: `客户端插件入口语法与配置就绪 (${clientTarget})` };
}

/**
 * Verify cordis.patch.yml declares root + all 3 subpath plugins, client entry, and ESM load from profileDir.
 * @param {string} profileDir
 * @param {string} patchPath
 * @returns {{ ok: boolean, detail: string }}
 */
export function checkBundleSubpathLoad(profileDir, patchPath) {
  if (!patchPath || !existsSync(patchPath)) {
    return { ok: false, detail: `未找到 cordis.patch.yml，无法校验子插件挂载` };
  }

  let patchText;
  try {
    patchText = stripBom(readFileSync(patchPath, "utf8"));
  } catch (err) {
    return {
      ok: false,
      detail: `读取 cordis.patch.yml 失败: ${err instanceof Error ? err.message : String(err)}`
    };
  }

  if (!ROOT_PATCH_ENTRY_RE.test(patchText)) {
    return {
      ok: false,
      detail: `cordis.patch.yml 缺少根包名挂载声明 ("dsh-context-kit"，客户端插件发现必需)`
    };
  }

  const missingInPatch = EXPECTED_SUBPATH_PLUGINS.filter((spec) => !patchText.includes(spec));
  if (missingInPatch.length > 0) {
    return {
      ok: false,
      detail: `cordis.patch.yml 缺少子插件声明: ${missingInPatch.join(", ")}`
    };
  }

  const nmPkgDir = join(profileDir, "node_modules", "dsh-context-kit");
  if (!existsSync(join(nmPkgDir, "package.json"))) {
    // Fallback for unlinked file: mock setups: verify package.json exports targets + client entry exist
    const kitDir = resolve(patchPath, "..");
    const kitPkg = readJsonSafe(join(kitDir, "package.json"), null);
    if (!kitPkg.ok || !kitPkg.existed || !kitPkg.data?.exports) {
      return {
        ok: false,
        detail: `node_modules/dsh-context-kit 未安装且无法校验 package.json exports`
      };
    }
    const missingTargets = [];
    for (const sub of [".", "./context-monitor", "./handoff", "./go-guard"]) {
      const target = kitPkg.data.exports[sub];
      if (typeof target !== "string" || !existsSync(resolve(kitDir, target))) {
        missingTargets.push(sub);
      }
    }
    if (missingTargets.length > 0) {
      return { ok: false, detail: `子路径导出缺失或文件不存在: ${missingTargets.join(", ")}` };
    }
    const clientRes = verifyClientEntry(kitDir);
    if (!clientRes.ok) {
      return clientRes;
    }
    return {
      ok: true,
      detail: `已校验 cordis.patch.yml、根与 3 个子插件导出声明及客户端入口`
    };
  }

  const clientRes = verifyClientEntry(nmPkgDir);
  if (!clientRes.ok) {
    return clientRes;
  }

  const probeScript = [
    "const specs = " + JSON.stringify(["dsh-context-kit", ...EXPECTED_SUBPATH_PLUGINS]) + ";",
    "const loaded = [];",
    "for (const s of specs) {",
    "  const m = await import(s);",
    "  if (typeof m?.name !== 'string' || !m.name || typeof m?.apply !== 'function') {",
    "    throw new Error('Invalid plugin exports for ' + s);",
    "  }",
    "  loaded.push(m.name);",
    "}",
    "console.log(JSON.stringify(loaded));"
  ].join(" ");

  const probe = spawnSync(process.execPath, ["--input-type=module", "-e", probeScript], {
    cwd: profileDir,
    encoding: "utf8",
    timeout: 15000
  });

  if (probe.error) {
    return {
      ok: false,
      detail: `ESM 子插件加载探测失败: ${probe.error.message}`
    };
  }
  if (probe.status !== 0) {
    const errText = (probe.stderr || probe.stdout || "").trim().slice(0, 300);
    return {
      ok: false,
      detail: `ESM 子插件加载失败 (退出码 ${probe.status}): ${errText}`
    };
  }

  return {
    ok: true,
    detail: `已通过 ESM 实测加载根与 3 个子插件（${(probe.stdout || "").trim()}）；${clientRes.detail}`
  };
}

/**
 * Run profile composition check:
 * - For `desktop`, DSH CLI refuses `--profile desktop --dump-config` (Electron-only),
 *   so we verify real ESM subpath resolution & exports inside `profileDir`.
 * - For other profiles, run `dsh --profile <name> --dump-config` and subpath ESM load.
 * @param {string} dshHome
 * @param {string} profile
 * @param {string} dshBinOverride
 * @param {string} profileDir
 * @param {string} patchPath
 */
function checkDshDumpConfig(dshHome, profile, dshBinOverride = "", profileDir = "", patchPath = "") {
  const esmRes = checkBundleSubpathLoad(profileDir, patchPath);
  if (!esmRes.ok) {
    return esmRes;
  }

  if (String(profile).toLowerCase() === "desktop") {
    return {
      ok: true,
      detail: `desktop profile 由 Electron 管理（跳过 CLI --dump-config）；${esmRes.detail}`
    };
  }

  const defaultBinName = process.platform === "win32" ? "dsh.cmd" : "dsh";
  const localBin = join(dshHome, "bin", defaultBinName);
  const bin = dshBinOverride || (existsSync(localBin) ? localBin : defaultBinName);

  const args = ["--profile", profile, "--dump-config"];
  const res =
    process.platform === "win32"
      ? spawnSync(process.env.ComSpec || "cmd.exe", ["/d", "/c", bin, ...args], {
          encoding: "utf8",
          timeout: 20000
        })
      : spawnSync(bin, args, {
          encoding: "utf8",
          timeout: 20000
        });

  if (res.error) {
    return {
      ok: false,
      detail: `执行 ${bin} --profile ${profile} --dump-config 失败: ${res.error.message}`
    };
  }
  if (res.status !== 0) {
    const errText = (res.stderr || res.stdout || "").trim().slice(0, 300);
    return {
      ok: false,
      detail: `${bin} 退出码 ${res.status}${errText ? `: ${errText}` : ""}`
    };
  }
  const out = res.stdout || "";
  const hasMountedPlugin =
    out.includes("dsh-context-kit") ||
    out.includes("context-monitor") ||
    out.includes("session-handoff") ||
    out.includes("go-guard");
  if (!hasMountedPlugin) {
    return {
      ok: false,
      detail: `--dump-config 执行成功，但输出中未检测到 dsh-context-kit 相关插件`
    };
  }
  return {
    ok: true,
    detail: `已通过 ${bin} --profile ${profile} --dump-config 校验；${esmRes.detail}`
  };
}

/**
 * Verify a DSH installation directory.
 * @param {{ dshHome?: string, profile?: string, checkDump?: boolean, dshBin?: string }} [options]
 */
export function verifyInstall(options = {}) {
  const dshHome = resolve(options.dshHome || join(homedir(), ".dsh"));
  const profile = options.profile || "desktop";
  const checkDump = Boolean(options.checkDump);
  const profileDir = join(dshHome, "profiles", profile);
  const pkgPath = join(profileDir, "package.json");

  /** @type {Array<{ id: string, label: string, ok: boolean, detail: string }>} */
  const checks = [];

  const pkgRead = readJsonSafe(pkgPath, null);
  const pkgValid =
    pkgRead.ok &&
    pkgRead.existed &&
    pkgRead.data !== null &&
    typeof pkgRead.data === "object" &&
    !Array.isArray(pkgRead.data);

  checks.push({
    id: "profile-package-json",
    label: `profile package.json (${profile})`,
    ok: pkgValid,
    detail: pkgValid
      ? `已读取有效 JSON: ${pkgPath}`
      : pkgRead.existed
        ? `JSON 读取或解析失败: ${pkgPath} (${pkgRead.error?.message || pkgRead.code})`
        : `未找到文件: ${pkgPath}`
  });

  const pkg = pkgValid ? /** @type {Record<string, any>} */ (pkgRead.data) : {};
  const deps = pkg.dependencies && typeof pkg.dependencies === "object" ? pkg.dependencies : {};
  const bundles = pkg.dsh?.profile?.bundles;

  const hasKitDep = typeof deps["dsh-context-kit"] === "string" && deps["dsh-context-kit"].trim().length > 0;
  checks.push({
    id: "kit-in-dependencies",
    label: "dependencies 中的 dsh-context-kit",
    ok: hasKitDep,
    detail: hasKitDep ? `已配置: ${deps["dsh-context-kit"]}` : "dependencies 中缺少 dsh-context-kit"
  });

  for (const bundleName of [...REQUIRED_CORE_BUNDLES, ...REQUIRED_EXPERIMENTAL_BUNDLES]) {
    const present = hasBundleEntry(bundles, bundleName);
    checks.push({
      id: `bundle-${bundleName}`,
      label: `启用 bundle: ${bundleName}`,
      ok: present,
      detail: present ? "已在 dsh.profile.bundles 中启用" : `dsh.profile.bundles 中缺少 ${bundleName}`
    });
  }

  for (const legacyName of LEGACY_CONFLICT_BUNDLES) {
    const active = hasBundleEntry(bundles, legacyName);
    checks.push({
      id: `no-legacy-${legacyName}`,
      label: `停用旧插件: ${legacyName}`,
      ok: !active,
      detail: active ? `检测到旧版冲突插件 ${legacyName} 仍在 dsh.profile.bundles 中启用，请移除` : "未启用冲突旧插件"
    });
  }

  const agentsPath = join(dshHome, "AGENTS.md");
  let agentsOk = false;
  let agentsDetail = `未找到文件: ${agentsPath}`;
  if (existsSync(agentsPath)) {
    try {
      const content = stripBom(readFileSync(agentsPath, "utf8")).trim();
      agentsOk = content.length > 0;
      agentsDetail = agentsOk ? `已部署且非空 (${content.length} 字符): ${agentsPath}` : `文件为空: ${agentsPath}`;
    } catch (err) {
      agentsDetail = `读取失败: ${err instanceof Error ? err.message : String(err)}`;
    }
  }
  checks.push({
    id: "global-agents-md",
    label: "全局 AGENTS.md",
    ok: agentsOk,
    detail: agentsDetail
  });

  const skillPath = join(dshHome, "skills", "handoff", "SKILL.md");
  let skillOk = false;
  let skillDetail = `未找到文件: ${skillPath}`;
  if (existsSync(skillPath)) {
    try {
      const rawSkill = readFileSync(skillPath, "utf8");
      const fm = parseYamlFrontmatter(rawSkill);
      if (!fm.valid) {
        skillDetail = `frontmatter 格式错误: ${fm.error}`;
      } else if (fm.fields.name !== "handoff") {
        skillDetail = `frontmatter 中 name 应为 "handoff"，当前为 "${fm.fields.name || ""}"`;
      } else if (!fm.fields.description || fm.fields.description.trim().length === 0) {
        skillDetail = "frontmatter 中缺少非空 description";
      } else {
        skillOk = true;
        skillDetail = `已部署且 frontmatter 校验通过: ${skillPath}`;
      }
    } catch (err) {
      skillDetail = `读取失败: ${err instanceof Error ? err.message : String(err)}`;
    }
  }
  checks.push({
    id: "handoff-skill-md",
    label: "handoff 技能 SKILL.md",
    ok: skillOk,
    detail: skillDetail
  });

  const patchInfo = resolveCordisPatch(profileDir, deps);
  checks.push({
    id: "cordis-patch-yml",
    label: "dsh-context-kit/cordis.patch.yml",
    ok: patchInfo.found,
    detail: patchInfo.found ? `已就绪: ${patchInfo.path}` : `未找到插件声明文件: ${patchInfo.path}`
  });

  if (checkDump) {
    const dumpRes = checkDshDumpConfig(
      dshHome,
      profile,
      options.dshBin,
      profileDir,
      patchInfo.found ? patchInfo.path : ""
    );
    checks.push({
      id: "dsh-dump-config",
      label: profile.toLowerCase() === "desktop" ? "子插件 ESM 加载与挂载校验" : `dsh --profile ${profile} --dump-config`,
      ok: dumpRes.ok,
      detail: dumpRes.detail
    });
  }

  const ok = checks.length > 0 && checks.every((c) => c.ok);
  return {
    ok,
    dshHome,
    profile,
    checks
  };
}

function main() {
  let opts;
  try {
    opts = parseVerifyArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`[参数错误] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }

  if (opts.help) {
    console.log(
      "用法: node scripts/verify-install.mjs [--dsh-home <路径>] [--profile <名称>] [--check-dump] [--json]"
    );
    process.exit(0);
  }

  const result = verifyInstall(opts);
  if (opts.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`=== dsh-context-kit 安装体检 (${result.profile}) ===`);
    console.log(`DSH 目录: ${result.dshHome}`);
    for (const c of result.checks) {
      const tag = c.ok ? "[PASS]" : "[FAIL]";
      console.log(`${tag} ${c.label} — ${c.detail}`);
    }
    const passed = result.checks.filter((c) => c.ok).length;
    console.log(`总计: ${passed}/${result.checks.length} 项通过 -> ${result.ok ? "全部通过" : "存在未通过项"}`);
  }
  process.exit(result.ok ? 0 : 1);
}

const isEntry =
  process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isEntry) {
  main();
}
