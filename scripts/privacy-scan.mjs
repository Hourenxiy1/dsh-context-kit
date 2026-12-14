import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const EXCLUDED_DIRS = new Set([".git", "node_modules", ".scratch", "dist"]);
const BINARY_EXTENSIONS = new Set([
  ".tgz",
  ".gz",
  ".zip",
  ".7z",
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".ico",
  ".pdf",
  ".docx",
  ".xlsx",
  ".pptx",
  ".exe",
  ".dll",
  ".bin"
]);

/**
 * Build forbidden patterns without embedding raw sensitive literals directly in source.
 */
function buildRules() {
  const u = (hexes) => hexes.map((h) => String.fromCharCode(h)).join("");
  const pFullName = u([0x674e, 0x542f, 0x5149]);
  const pGivenName = u([0x542f, 0x5149]);
  const pHandle4 = u([0x5019, 0x4eba, 0x516e, 0x7317]);
  const pHandle2 = u([0x4faf, 0x4eba]);
  const pUserLi = u([0x674e]);
  const pDocs = u([0x6587, 0x6863]);
  const pChemTeach = u([0x5316, 0x5b66, 0x6559, 0x5b66]);
  const pChem = u([0x5316, 0x5b66]);
  const pStudent = u([0x5b66, 0x751f]);
  const pCase = u([0x6848, 0x4ef6]);

  return [
    { id: "personal-name-full", regex: new RegExp(pFullName, "g"), label: "个人姓名" },
    { id: "personal-name-given", regex: new RegExp(pGivenName, "g"), label: "个人名字" },
    { id: "personal-handle-4", regex: new RegExp(pHandle4, "g"), label: "个人网名" },
    { id: "personal-handle-2", regex: new RegExp(pHandle2, "g"), label: "个人别名" },
    {
      id: "personal-path-users",
      regex: new RegExp(`[A-Za-z]:[\\\\/]Users[\\\\/]${pUserLi}`, "gi"),
      label: "个人用户目录路径"
    },
    {
      id: "personal-path-docs",
      regex: new RegExp(`[A-Za-z]:[\\\\/]${pDocs}[\\\\/]`, "gi"),
      label: "个人文档盘符路径"
    },
    { id: "unrelated-domain-chem-teach", regex: new RegExp(pChemTeach, "g"), label: "无关领域词" },
    { id: "unrelated-domain-chem", regex: new RegExp(pChem, "g"), label: "无关领域词" },
    { id: "unrelated-domain-student", regex: new RegExp(pStudent, "g"), label: "无关领域词" },
    { id: "unrelated-domain-case", regex: new RegExp(pCase, "g"), label: "无关领域词" },
    { id: "unrelated-domain-game", regex: new RegExp("\\b" + "ci" + "v7\\b", "gi"), label: "无关游戏词" },
    {
      id: "secret-sk",
      regex: new RegExp("(?<![A-Za-z0-9_-])" + "s" + "k-[A-Za-z0-9_-]{6,}", "g"),
      label: "疑似 API Key"
    },
    {
      id: "secret-gho",
      regex: new RegExp("(?<![A-Za-z0-9_])" + "gh" + "o_", "g"),
      label: "疑似 GitHub OAuth Token"
    },
    {
      id: "secret-ghp",
      regex: new RegExp("(?<![A-Za-z0-9_])" + "gh" + "p_", "g"),
      label: "疑似 GitHub PAT"
    },
    {
      id: "secret-aiza",
      regex: new RegExp("(?<![A-Za-z0-9_])" + "AI" + "za", "g"),
      label: "疑似 Google API Key"
    },
    {
      id: "secret-sessdata",
      regex: new RegExp("SESS" + "DATA=", "gi"),
      label: "疑似 Cookie 凭据"
    },
    {
      id: "secret-private-key",
      regex: new RegExp("PRIVATE" + "\\s+KEY", "g"),
      label: "疑似私钥内容"
    },
    {
      id: "internal-conversation-link",
      regex: new RegExp("conver" + "sation://", "gi"),
      label: "内部会话协议链接"
    }
  ];
}

/**
 * Recursively collect non-excluded files.
 * @param {string} rootDir
 * @param {string[]} [targets]
 * @returns {string[]}
 */
function collectFiles(rootDir, targets) {
  /** @type {string[]} */
  const files = [];

  function walk(absPath) {
    if (!existsSync(absPath)) return;
    const st = statSync(absPath);
    if (st.isDirectory()) {
      const entries = readdirSync(absPath, { withFileTypes: true });
      for (const entry of entries) {
        if (EXCLUDED_DIRS.has(entry.name)) continue;
        walk(join(absPath, entry.name));
      }
      return;
    }
    if (!st.isFile()) return;
    const ext = extname(absPath).toLowerCase();
    if (BINARY_EXTENSIONS.has(ext) || absPath.toLowerCase().endsWith(".tar.gz")) {
      return;
    }
    files.push(absPath);
  }

  if (Array.isArray(targets) && targets.length > 0) {
    for (const t of targets) {
      walk(resolve(rootDir, t));
    }
  } else {
    walk(rootDir);
  }
  return files.sort();
}

/**
 * Scan repository or target paths for BOM and sensitive/forbidden patterns.
 * @param {{ rootDir?: string, paths?: string[] }} [options]
 */
export function scanPrivacy(options = {}) {
  const defaultRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
  const rootDir = resolve(options.rootDir || defaultRoot);
  const files = collectFiles(rootDir, options.paths);
  const rules = buildRules();

  /** @type {Array<{ file: string, line: number, rule: string, detail: string }>} */
  const findings = [];

  if (files.length === 0) {
    findings.push({
      file: ".",
      line: 0,
      rule: "empty-scan",
      detail: "未扫描到任何文件，拒绝空集合误报通过"
    });
    return { ok: false, rootDir, filesScanned: 0, findings };
  }

  for (const absFile of files) {
    const rel = relative(rootDir, absFile).replace(/\\/g, "/");
    const buf = readFileSync(absFile);

    if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
      findings.push({
        file: rel,
        line: 1,
        rule: "utf8-bom",
        detail: "检测到 UTF-8 BOM 头，公开仓库文件须使用无 BOM 的 UTF-8"
      });
    }

    // Skip binary files containing null bytes.
    if (buf.includes(0)) continue;

    const text = buf.toString("utf8");
    const lines = text.split(/\r?\n/);

    for (let idx = 0; idx < lines.length; idx++) {
      const lineText = lines[idx];
      for (const rule of rules) {
        rule.regex.lastIndex = 0;
        const match = rule.regex.exec(lineText);
        if (match) {
          findings.push({
            file: rel,
            line: idx + 1,
            rule: rule.id,
            detail: `命中禁用规则 [${rule.label}]`
          });
        }
      }
    }
  }

  return {
    ok: files.length > 0 && findings.length === 0,
    rootDir,
    filesScanned: files.length,
    findings
  };
}

function main() {
  const args = process.argv.slice(2);
  let json = false;
  let rootDir;
  /** @type {string[]} */
  const paths = [];

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--json") json = true;
    else if (a === "--root" && i + 1 < args.length) rootDir = args[++i];
    else if (a === "--path" && i + 1 < args.length) paths.push(args[++i]);
    else if (!a.startsWith("-")) paths.push(a);
  }

  const res = scanPrivacy({ rootDir, paths: paths.length > 0 ? paths : undefined });
  if (json) {
    console.log(JSON.stringify(res, null, 2));
  } else {
    console.log(`=== 隐私与编码合规扫描 ===`);
    console.log(`扫描目录: ${res.rootDir}`);
    console.log(`已扫描文件数: ${res.filesScanned}`);
    if (res.ok) {
      console.log("[PASS] 未发现 UTF-8 BOM 或敏感/越界内容");
    } else {
      for (const f of res.findings) {
        console.log(`[FAIL] ${f.file}:${f.line} (${f.rule}) — ${f.detail}`);
      }
    }
  }
  process.exit(res.ok ? 0 : 1);
}

const isEntry =
  process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isEntry) {
  main();
}
