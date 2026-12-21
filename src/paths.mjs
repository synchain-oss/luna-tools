import { randomBytes } from 'node:crypto';

export const SCRATCH_PREFIX = 'LunaToolsScratch-';

// `LunaToolsScratch-<YYYYMMDD>T<HHMMSSmmm>Z-<4 hex>`: exactly what makeSessionName() produces.
const SCRATCH_NAME_RE = /^LunaToolsScratch-\d{8}T\d{9}Z-[0-9a-f]{4}$/;

/** Generate a scratch session name in the one format this tool uses. */
export function makeSessionName(now = new Date(), rand = randomBytes(2).toString('hex')) {
  const stamp = now.toISOString().replace(/[-:.]/g, '');
  return `${SCRATCH_PREFIX}${stamp}-${rand}`;
}

/** True only for names in the exact format makeSessionName() generates (not just the prefix). */
export function isScratchName(name) {
  return typeof name === 'string' && SCRATCH_NAME_RE.test(name);
}

/**
 * Session names LUNA would treat as the same package folder: on Windows and macOS file names are
 * case-insensitive by default, so names that differ only in case are the same name there.
 */
export function sameSessionName(a, b, platform = process.platform) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  return platform === 'win32' || platform === 'darwin' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/** The path separators of a platform: both slashes on Windows, only `/` elsewhere (`\` is a file name character there). */
const separatorRe = (platform) => (platform === 'win32' ? /[\\/]/ : /\//);

/** True when any path segment (either slash style) is `..`. Deliberately strict: `\` counts on every platform. */
function hasDotDotSegment(value) {
  return String(value ?? '').split(/[\\/]/).includes('..');
}

/**
 * Remove trailing separators, keeping a root (`/`, `C:\`) intact. A trailing separator makes
 * lstat() follow a symbolic link on POSIX, so strip it before asking whether a path is a link.
 */
export function stripTrailingSeparators(value, platform = process.platform) {
  let s = String(value ?? '');
  const trailing = platform === 'win32' ? /[\\/]$/ : /\/$/;
  const minLength = platform === 'win32' && /^[A-Za-z]:[\\/]/.test(s) ? 3 : 1;
  while (s.length > minLength && trailing.test(s)) s = s.slice(0, -1);
  return s;
}

/**
 * Normalize a path string for comparison.
 * On Windows, LUNA mixes forward and backward slashes and may lowercase drive letters.
 * On other platforms, compare verbatim, except for repeated and trailing slashes.
 */
export function pathKey(value, platform = process.platform) {
  let s = String(value ?? '');
  if (platform === 'win32') s = s.replaceAll('\\', '/').toLowerCase();
  // Repeated separators inside a path name the same directory; a leading `//` (UNC) is kept.
  const lead = /^\/+/.exec(s)?.[0] ?? '';
  s = lead + s.slice(lead.length).replace(/\/{2,}/g, '/');
  return stripTrailingSeparators(s, platform);
}

/**
 * Return true when targetPath is strictly inside baseDir (at a path separator boundary).
 * A path with a `..` segment is never reported as inside: the comparison is textual, so
 * `<base>/../elsewhere` would otherwise pass.
 */
export function isInsideDir(targetPath, baseDir, platform = process.platform) {
  if (hasDotDotSegment(targetPath) || hasDotDotSegment(baseDir)) return false;
  const target = pathKey(targetPath, platform);
  const base = pathKey(baseDir, platform);
  if (!target || !base) return false;
  const prefix = base.endsWith('/') ? base : `${base}/`;
  return target.startsWith(prefix) && target.length > prefix.length;
}

/** The final segment of a path, split by the platform's own separators. */
export function baseSegment(filePath, platform = process.platform) {
  const parts = String(filePath ?? '').split(separatorRe(platform)).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : '';
}

/** `<dir>/<child>` as a comparison key (see pathKey). */
function childKey(dir, child, platform) {
  const base = pathKey(dir, platform);
  return pathKey(`${base.endsWith('/') ? base : `${base}/`}${child}`, platform);
}

/**
 * Verify, as strings only, that folderPath is the folder a scratch session lives in:
 * 1. sessionName has exactly the format makeSessionName() generates
 * 2. folderPath's final segment exactly equals sessionName
 * 3. folderPath is directly inside scratchDir: `<scratchDir>/<sessionName>`, nothing deeper
 */
export function checkScratchFolder(folderPath, scratchDir, sessionName, platform = process.platform) {
  if (!isScratchName(sessionName)) {
    return { ok: false, reason: `Session name "${sessionName}" is not in the format luna-tools generates` };
  }
  if (!folderPath || !scratchDir) {
    return { ok: false, reason: 'Missing folder path or scratch directory' };
  }
  if (hasDotDotSegment(folderPath) || hasDotDotSegment(scratchDir)) {
    return { ok: false, reason: `Folder "${folderPath}" contains a ".." segment` };
  }
  const name = baseSegment(folderPath, platform);
  if (name !== sessionName) {
    return { ok: false, reason: `Folder name "${name}" does not match session name "${sessionName}"` };
  }
  if (pathKey(folderPath, platform) !== childKey(scratchDir, sessionName, platform)) {
    return { ok: false, reason: `Folder "${folderPath}" is not directly inside scratch directory "${scratchDir}"` };
  }
  return { ok: true };
}

/**
 * Verify, as strings only, a package path LUNA reports for a scratch session: it must be exactly
 * `<scratchDir>/<name>/<name>.luna` (Windows: either slash, any case). With `allowFolder`, the
 * folder `<scratchDir>/<name>` itself is accepted too (an open session may report that).
 */
export function checkScratchPackagePath(packagePath, scratchDir, sessionName, { platform = process.platform, allowFolder = false } = {}) {
  if (!isScratchName(sessionName)) {
    return { ok: false, reason: `Session name "${sessionName}" is not in the format luna-tools generates` };
  }
  if (!packagePath || !scratchDir) {
    return { ok: false, reason: 'LUNA reports no package path for it, or there is no scratch directory' };
  }
  if (hasDotDotSegment(packagePath) || hasDotDotSegment(scratchDir)) {
    return { ok: false, reason: `Package path "${packagePath}" contains a ".." segment` };
  }
  const folder = childKey(scratchDir, sessionName, platform);
  const key = pathKey(packagePath, platform);
  if (key === childKey(folder, `${sessionName}.luna`, platform) || (allowFolder && key === folder)) {
    return { ok: true };
  }
  return {
    ok: false,
    reason: `Package path "${packagePath}" is not "<scratch directory>/${sessionName}/${sessionName}.luna" in "${scratchDir}"`,
  };
}
