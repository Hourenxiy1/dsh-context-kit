import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";

import { readJsonSafe } from "../src/shared/atomic-fs.js";

export const REQUIRED_TAR_ENTRIES = [
  "package/cordis.patch.yml",
  "package/src/index.js",
  "package/src/client/index.js",
  "package/src/context-monitor/index.js",
  "package/src/handoff/index.js",
  "package/src/go-guard/index.js",
  "package/src/shared/go-intent.js",
  "package/templates/AGENTS.global.md",
  "package/templates/skills/handoff/SKILL.md",
  "package/scripts/verify-install.mjs"
];

/**
 * List file entry paths from a .tgz buffer using Node built-in zlib.
 * Supports ustar prefix, GNU longname ('L'), and PAX extended path ('x').
 * @param {Buffer} tgzBuffer
 * @returns {string[]}
 */
export function listTgzEntries(tgzBuffer) {
  const tarBuf = gunzipSync(tgzBuffer);
  /** @type {string[]} */
  const entries = [];
  let offset = 0;
  let nextPaxPath = null;
  let nextGnuLongName = null;

  while (offset + 512 <= tarBuf.length) {
    const header = tarBuf.subarray(offset, offset + 512);
    if (header.every((b) => b === 0)) {
      break;
    }

    const nameRaw = header.subarray(0, 100).toString("utf8").replace(/\0.*$/, "");
    const sizeOctal = header.subarray(124, 136).toString("ascii").replace(/\0.*$/, "").trim();
    const size = sizeOctal ? parseInt(sizeOctal, 8) : 0;
    const typeFlag = String.fromCharCode(header[156] || 48);
    const prefix = header.subarray(345, 500).toString("utf8").replace(/\0.*$/, "");
    const fullHeaderName = prefix ? `${prefix}/${nameRaw}` : nameRaw;

    offset += 512;
    const dataBlocksSize = Math.ceil(size / 512) * 512;
    const dataBuf = tarBuf.subarray(offset, offset + size);
    offset += dataBlocksSize;

    if (typeFlag === "L") {
      nextGnuLongName = dataBuf.toString("utf8").replace(/\0.*$/, "");
      continue;
    }
    if (typeFlag === "x") {
      const paxText = dataBuf.toString("utf8");
      for (const line of paxText.split("\n")) {
        const eqIdx = line.indexOf(" path=");
        if (eqIdx !== -1) {
          nextPaxPath = line.slice(eqIdx + 6);
        }
      }
      continue;
    }

    const resolvedName = (nextPaxPath || nextGnuLongName || fullHeaderName).replace(/^\.\//, "");
    nextPaxPath = null;
    nextGnuLongName = null;

    if (resolvedName && typeFlag !== "5" && typeFlag !== "g") {
      entries.push(resolvedName);
    }
  }

  return entries;
}

/**
 * Compute SHA-256 hex digest of a file.
 * @param {string} filePath
 * @returns {string}
 */
export function sha256File(filePath) {
  const hash = createHash("sha256");
  hash.update(readFileSync(filePath));
  return hash.digest("hex");
}

/**
 * Pack release tarball via npm.cmd (Windows) / npm (POSIX) and verify contents + SHA-256.
 * @param {{ rootDir?: string, outDir?: string }} [options]
 */
export function packRelease(options = {}) {
  const defaultRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
  const rootDir = resolve(options.rootDir || defaultRoot);
  const outDir = resolve(options.outDir || rootDir);

  if (!existsSync(outDir)) {
    mkdirSync(outDir, { recursive: true });
  }

  const pkgRead = readJsonSafe(join(rootDir, "package.json"), null);
  if (!pkgRead.ok || !pkgRead.existed || !pkgRead.data) {
    throw new Error(`无法读取 package.json: ${join(rootDir, "package.json")}`);
  }
  const pkg = /** @type {{ name: string, version: string }} */ (pkgRead.data);

  const npmBin = process.platform === "win32" ? "npm.cmd" : "npm";
  const packArgs = ["pack", "--pack-destination", outDir];
  const res =
    process.platform === "win32"
      ? spawnSync(process.env.ComSpec || "cmd.exe", ["/d", "/c", npmBin, ...packArgs], {
          cwd: rootDir,
          encoding: "utf8"
        })
      : spawnSync(npmBin, packArgs, {
          cwd: rootDir,
          encoding: "utf8"
        });

  if (res.error) {
    throw new Error(`执行 ${npmBin} pack 失败: ${res.error.message}`);
  }
  if (res.status !== 0) {
    throw new Error(`${npmBin} pack 退出码 ${res.status}: ${(res.stderr || res.stdout || "").trim()}`);
  }

  const lines = (res.stdout || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const fallbackName = `${pkg.name.replace(/^@/, "").replace(/\//g, "-")}-${pkg.version}.tgz`;
  const lastLine = lines.length > 0 ? lines[lines.length - 1] : "";
  const filename = lastLine.endsWith(".tgz") ? lastLine : fallbackName;
  const tgzPath = join(outDir, filename);

  if (!existsSync(tgzPath)) {
    throw new Error(`未找到打包产物: ${tgzPath}`);
  }

  const sha256 = sha256File(tgzPath);
  const entries = listTgzEntries(readFileSync(tgzPath));
  const entrySet = new Set(entries);
  const missing = REQUIRED_TAR_ENTRIES.filter((req) => !entrySet.has(req));
  const ok = entries.length > 0 && missing.length === 0;

  return {
    ok,
    filename,
    tgzPath,
    sha256,
    entryCount: entries.length,
    missing
  };
}

function main() {
  const args = process.argv.slice(2);
  let outDir;
  let json = false;

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--out-dir" && i + 1 < args.length) {
      outDir = args[++i];
    } else if (a === "--json") {
      json = true;
    } else if (a === "--help" || a === "-h") {
      console.log("用法: node scripts/pack-release.mjs [--out-dir <输出目录>] [--json]");
      process.exit(0);
    }
  }

  try {
    const result = packRelease({ outDir });
    if (json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(`打包文件: ${result.filename}`);
      console.log(`完整路径: ${result.tgzPath}`);
      console.log(`SHA-256 : ${result.sha256}`);
      console.log(`条目数量: ${result.entryCount}`);
      if (!result.ok) {
        console.error(`[FAIL] 压缩包缺少必要文件:\n  - ${result.missing.join("\n  - ")}`);
      } else {
        console.log("[PASS] 全部关键发布文件均已包含并通过校验");
      }
    }
    process.exit(result.ok ? 0 : 1);
  } catch (err) {
    console.error(`[FAIL] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}

const isEntry =
  process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isEntry) {
  main();
}
