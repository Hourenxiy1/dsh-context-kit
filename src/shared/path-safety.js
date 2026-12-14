import { lstatSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, normalize, relative, resolve, sep } from "node:path";

const DEFAULT_SAFE_DIRS = ["_交接", ".scratch", "_backups"];

/**
 * Normalize a path for case-insensitive comparison on Windows (case-preserving elsewhere).
 * @param {string} targetPath
 * @returns {string}
 */
export function normalizeForCompare(targetPath) {
  const resolved = resolve(targetPath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/**
 * Resolve a target path against baseDir without resolving final non-existent leaves.
 * @param {string} targetPath
 * @param {string} baseDir
 * @returns {string | null}
 */
export function resolveTargetPath(targetPath, baseDir) {
  if (typeof targetPath !== "string" || targetPath.trim().length === 0) return null;
  if (typeof baseDir !== "string" || baseDir.trim().length === 0) return null;
  if (targetPath.includes("\0")) return null;
  const trimmed = targetPath.trim();
  return isAbsolute(trimmed) ? normalize(trimmed) : resolve(baseDir, trimmed);
}

/**
 * Verify no symlink/reparse point exists along the ancestor chain from `boundaryDir` down to `candidatePath`,
 * and confirm the deepest existing ancestor resolves cleanly inside real `boundaryDir`.
 * @param {string} candidatePath
 * @param {string} boundaryDir
 * @returns {boolean}
 */
function hasSafeParentChain(candidatePath, boundaryDir) {
  let realBoundary;
  try {
    const st = lstatSync(boundaryDir);
    if (st.isSymbolicLink()) return false;
    realBoundary = realpathSync(boundaryDir);
  } catch {
    return false;
  }

  const rel = relative(boundaryDir, candidatePath);
  if (!rel || rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel)) {
    return false;
  }

  const segments = rel.split(/[\\/]+/).filter(Boolean);
  let cur = boundaryDir;
  let deepestExisting = boundaryDir;

  for (const seg of segments) {
    if (seg === "." || seg === "..") return false;
    cur = resolve(cur, seg);
    try {
      const st = lstatSync(cur);
      if (st.isSymbolicLink()) return false;
      deepestExisting = cur;
    } catch (err) {
      if (err?.code === "ENOENT") {
        // Non-existent leaf/subdirs are allowed, provided parent chain so far is clean.
        break;
      }
      return false;
    }
  }

  try {
    const realExisting = realpathSync(deepestExisting);
    const normBoundary = normalizeForCompare(realBoundary);
    const normExisting = normalizeForCompare(realExisting);
    return normExisting === normBoundary || normExisting.startsWith(normBoundary + sep.toLowerCase());
  } catch {
    return false;
  }
}

/**
 * Check whether `targetPath` safely resides inside one of the allowed `safeNames` subdirectories of `baseDir`.
 * Rejects `..` escapes, symlinks/junctions, and paths outside `safeNames`.
 * @param {string} targetPath
 * @param {string} baseDir
 * @param {string[]} [safeNames]
 * @returns {boolean}
 */
export function isWithinSafeDir(targetPath, baseDir, safeNames = DEFAULT_SAFE_DIRS) {
  const resolved = resolveTargetPath(targetPath, baseDir);
  if (!resolved) return false;

  const baseNorm = normalizeForCompare(baseDir);
  const resNorm = normalizeForCompare(resolved);

  // Must be inside baseDir (never baseDir itself or outside).
  const prefix = baseNorm.endsWith(sep.toLowerCase()) ? baseNorm : baseNorm + sep.toLowerCase();
  if (!resNorm.startsWith(prefix)) return false;

  // Also check raw targetPath doesn't contain parent-dir traversal segments before resolving.
  const rawSegments = targetPath.trim().split(/[\\/]+/);
  if (rawSegments.includes("..")) return false;

  if (!hasSafeParentChain(resolved, resolve(baseDir))) {
    return false;
  }

  const rel = relative(resolve(baseDir), resolved);
  const firstSegment = rel.split(/[\\/]+/).filter(Boolean)[0];
  if (!firstSegment) return false;

  const allowedSet = new Set(
    (Array.isArray(safeNames) ? safeNames : DEFAULT_SAFE_DIRS).map((name) =>
      process.platform === "win32" ? String(name).toLowerCase() : String(name)
    )
  );
  const cmpFirst = process.platform === "win32" ? firstSegment.toLowerCase() : firstSegment;
  if (!allowedSet.has(cmpFirst)) return false;

  // Verify the safe directory itself (if it exists) is not a symlink/junction.
  const safeRoot = resolve(baseDir, firstSegment);
  try {
    const st = lstatSync(safeRoot);
    if (st.isSymbolicLink()) return false;
  } catch (err) {
    if (err?.code !== "ENOENT") return false;
  }

  return true;
}

/**
 * Check whether `targetPath` is inside `baseDir` (any directory, with traversal & symlink guard).
 * @param {string} targetPath
 * @param {string} baseDir
 * @returns {boolean}
 */
export function isWithinWorkspace(targetPath, baseDir) {
  const resolved = resolveTargetPath(targetPath, baseDir);
  if (!resolved) return false;
  if (targetPath.trim().split(/[\\/]+/).includes("..")) return false;
  return hasSafeParentChain(resolved, resolve(baseDir));
}

/**
 * Ensure parent directory path string is well-formed (re-exported helper).
 * @param {string} filePath
 * @returns {string}
 */
export function parentDirOf(filePath) {
  return dirname(resolve(filePath));
}
