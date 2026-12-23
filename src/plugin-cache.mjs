import { existsSync, readFileSync } from 'node:fs';
import { homedir as osHomedir } from 'node:os';
import { posix, win32 } from 'node:path';
import { baseSegment } from './paths.mjs';

/**
 * Extract a plugin format hint from its ID segment (e.g. `.vst3.`, `.au.`).
 */
export function pluginFormatFromId(pluginId) {
  const id = String(pluginId ?? '');
  const lower = id.toLowerCase();
  if (lower.includes('.vst3.')) return 'vst3';
  if (lower.includes('.au.')) return 'au';
  if (lower.includes('.vst.')) return 'vst';
  if (lower.includes('.aax.')) return 'aax';
  if (lower.startsWith('cloud:')) return 'cloud';
  if (lower.startsWith('localml:')) return 'localml';
  if (id.startsWith('UAD ')) return 'uad2';
  return 'unknown';
}

/**
 * Return the default VST3 plugin cache JSON path for the current platform.
 * The macOS path is unverified and marked with `guessed: true`.
 */
export function defaultCachePath({ platform = process.platform, env = process.env, homedir = osHomedir() } = {}) {
  if (platform === 'win32') {
    if (!env.LOCALAPPDATA) return { path: null, guessed: false, note: 'LOCALAPPDATA is not set; pass --cache <file>.' };
    return {
      path: win32.join(env.LOCALAPPDATA, 'Universal Audio', 'workspace', 'plugin_cache', 'vst3.json'),
      guessed: false,
      note: null,
    };
  }
  if (platform === 'darwin') {
    return {
      path: posix.join(homedir, 'Library', 'Application Support', 'Universal Audio', 'workspace', 'plugin_cache', 'vst3.json'),
      guessed: true,
      note: 'macOS cache path is unverified (best guess); pass --cache <file> if it differs.',
    };
  }
  return { path: null, guessed: true, note: 'No default plugin cache path for this platform; pass --cache <file>.' };
}

/**
 * Parse a VST3 plugin cache JSON object into a normalized structure.
 */
export function parseVst3Cache(raw) {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.modules)) {
    throw new Error('Invalid VST3 cache JSON: expected an object with a "modules" array');
  }
  return {
    version: raw.version ?? null,
    minorVersion: raw.minor_version ?? null,
    modules: raw.modules.map((m) => ({
      path: m.path ?? null,
      name: m.name ?? null,
      version: m.version ?? null,
      scannedModDate: m.scanned_mod_date ?? null,
      scanState: m.scan_state ?? null,
      plugins: Array.isArray(m.plugins)
        ? m.plugins.map((p) => ({
            pluginId: p.plugin_id ?? null,
            name: p.name ?? null,
            uid: p.uid ?? null,
            vendor: p.vendor ?? null,
            version: p.version ?? null,
          }))
        : [],
    })),
  };
}

export function loadVst3Cache(cachePath) {
  if (!cachePath) return { found: false, path: null, error: null, data: null };
  if (!existsSync(cachePath)) return { found: false, path: cachePath, error: null, data: null };
  try {
    const raw = JSON.parse(readFileSync(cachePath, 'utf8'));
    return { found: true, path: cachePath, error: null, data: parseVst3Cache(raw) };
  } catch (err) {
    return { found: true, path: cachePath, error: String(err.message ?? err), data: null };
  }
}

/**
 * Find cache modules matching a case-insensitive substring pattern.
 */
export function matchCacheModules(cacheData, pattern) {
  if (!cacheData || !pattern) return [];
  const needle = pattern.toLowerCase();
  return cacheData.modules.filter((m) => {
    const fields = [m.name, m.path ? baseSegment(m.path) : null];
    for (const p of m.plugins) {
      fields.push(p.name, p.pluginId, p.uid);
    }
    return fields.some((f) => f && String(f).toLowerCase().includes(needle));
  });
}

/**
 * Produce one of the four verdicts:
 *   listed | needs-scan | scanned-but-not-listed | not-found
 * `cacheUnread` says why the cache could not be looked at, if so.
 */
export function evaluatePluginStatus({ listed, cacheMatches, cacheUnread = null }) {
  if (listed.length > 0) {
    return {
      verdict: 'listed',
      hint: null,
    };
  }
  if (cacheMatches.some((m) => m.scanState === 'new')) {
    return {
      verdict: 'needs-scan',
      hint: 'Enable VST3 and run a scan in LUNA Settings -> Plug-Ins.',
    };
  }
  if (cacheMatches.some((m) => m.scanState === 'scanned')) {
    return {
      verdict: 'scanned-but-not-listed',
      hint: 'The bundle was scanned by LUNA but is not listed in /plugins. It may have been rejected; check LUNA logs.',
    };
  }
  if (cacheUnread) {
    return {
      verdict: 'not-found',
      hint: `No matching plugin was found in /plugins. The VST3 cache was not read (${cacheUnread}), so it is not known whether a scan is needed.`,
    };
  }
  return {
    verdict: 'not-found',
    hint: 'No matching plugin was found in /plugins or in the VST3 cache.',
  };
}
