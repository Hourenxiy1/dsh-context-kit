import { randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync
} from "node:fs";
import { dirname, join } from "node:path";

/**
 * Strip UTF-8 BOM if present.
 * @param {string} text
 * @returns {string}
 */
export function stripBom(text) {
  if (typeof text !== "string") return "";
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/**
 * Sleep synchronously for a bounded short backoff (Windows rename/lock retry).
 * @param {number} ms
 */
function sleepSync(ms) {
  if (ms <= 0) return;
  const buf = new SharedArrayBuffer(4);
  const view = new Int32Array(buf);
  Atomics.wait(view, 0, 0, ms);
}

/**
 * Safely read and parse a JSON file.
 * Distinguishes ENOENT (missing) from EACCES/EBUSY/SyntaxError (never treats corrupt files as empty).
 * @template T
 * @param {string} filePath
 * @param {T} fallback
 * @returns {{ ok: boolean, existed: boolean, data?: T, error?: Error, code?: string }}
 */
export function readJsonSafe(filePath, fallback) {
  try {
    const raw = stripBom(readFileSync(filePath, "utf8"));
    const parsed = JSON.parse(raw);
    return { ok: true, existed: true, data: parsed };
  } catch (err) {
    const code = err?.code;
    if (code === "ENOENT") {
      return { ok: true, existed: false, data: fallback };
    }
    return {
      ok: false,
      existed: code !== "ENOENT",
      error: err instanceof Error ? err : new Error(String(err)),
      code: typeof code === "string" ? code : "PARSE_OR_READ_ERROR"
    };
  }
}

/**
 * Atomically write JSON via same-directory random temp file + validate + rename.
 * Always deletes temp file in finally; retries boundedly on Windows EPERM/EBUSY.
 * @param {string} filePath
 * @param {unknown} data
 * @param {{ retries?: number, retryDelayMs?: number }} [opts]
 */
export function writeJsonAtomic(filePath, data, opts = {}) {
  const retries = Number.isInteger(opts.retries) && opts.retries >= 0 ? opts.retries : 5;
  const retryDelayMs = Number.isInteger(opts.retryDelayMs) && opts.retryDelayMs >= 0 ? opts.retryDelayMs : 25;

  const dir = dirname(filePath);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }

  const payload = JSON.stringify(data, null, 2) + "\n";
  const tmpPath = join(dir, `.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);

  try {
    writeFileSync(tmpPath, payload, { encoding: "utf8" });
    const writtenSize = statSync(tmpPath).size;
    if (writtenSize !== Buffer.byteLength(payload, "utf8")) {
      throw new Error(`atomic write size verification failed for ${filePath}`);
    }

    let lastErr = null;
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        renameSync(tmpPath, filePath);
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
        const code = err?.code;
        if ((code === "EPERM" || code === "EBUSY" || code === "EACCES") && attempt < retries) {
          sleepSync(retryDelayMs * (attempt + 1));
          continue;
        }
        throw err;
      }
    }
    if (lastErr) throw lastErr;
  } finally {
    try {
      if (existsSync(tmpPath)) {
        unlinkSync(tmpPath);
      }
    } catch {
      // Best-effort cleanup of temp file.
    }
  }
}

/**
 * Execute an operation under an exclusive lockfile with ownership token verification.
 * Never deletes another live holder's lock by age alone.
 * @template T
 * @param {string} lockPath
 * @param {() => T | Promise<T>} fn
 * @param {{ timeoutMs?: number, pollMs?: number }} [opts]
 * @returns {Promise<T>}
 */
export async function withFileLock(lockPath, fn, opts = {}) {
  const timeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : 3000;
  const pollMs = Number.isFinite(opts.pollMs) && opts.pollMs > 0 ? opts.pollMs : 20;

  const dir = dirname(lockPath);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }

  const token = randomBytes(12).toString("hex");
  const deadline = Date.now() + timeoutMs;
  let acquired = false;

  while (true) {
    let fd = null;
    let createdLockFile = false;
    try {
      fd = openSync(lockPath, "wx");
      createdLockFile = true;
      const meta = JSON.stringify({ token, pid: process.pid, ts: Date.now() });
      writeFileSync(fd, meta, "utf8");
      acquired = true;
      break;
    } catch (err) {
      if (fd !== null) {
        try {
          closeSync(fd);
        } catch {
          // Ignore close errors.
        }
        fd = null;
      }
      if (createdLockFile) {
        try {
          unlinkSync(lockPath);
        } catch {
          // Best-effort cleanup of partially initialized lockfile.
        }
        throw err;
      }
      if (err?.code !== "EEXIST") {
        throw err;
      }
      if (Date.now() >= deadline) {
        const lockErr = new Error(`timed out waiting for lock: ${lockPath}`);
        lockErr.code = "ELOCKTIMEOUT";
        throw lockErr;
      }
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    } finally {
      if (fd !== null) {
        try {
          closeSync(fd);
        } catch {
          // Ignore close errors.
        }
      }
    }
  }

  try {
    return await fn();
  } finally {
    if (acquired) {
      try {
        const current = JSON.parse(stripBom(readFileSync(lockPath, "utf8")));
        if (current?.token === token) {
          unlinkSync(lockPath);
        }
      } catch {
        // Never remove a lock whose ownership token cannot be confirmed.
      }
    }
  }
}
