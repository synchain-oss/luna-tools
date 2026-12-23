import { EXIT, ToolError, errorInfo } from '../errors.mjs';
import { withLuna } from '../luna.mjs';
import {
  defaultCachePath,
  evaluatePluginStatus,
  loadVst3Cache,
  matchCacheModules,
  pluginFormatFromId,
} from '../plugin-cache.mjs';

export async function runPlugins(opts) {
  const needle = opts.pattern.toLowerCase();

  const listed = await withLuna(opts, async (luna) => {
    await luna.plugins.reload();
    const out = [];
    for (const p of luna.plugins.items) {
      if (p.installed.value === false) continue;
      const id = String(p.id ?? '');
      const name = String(p.name.value ?? '');
      if (!id.toLowerCase().includes(needle) && !name.toLowerCase().includes(needle)) continue;
      out.push({
        id,
        name,
        version: p.version.value ?? null,
        format: pluginFormatFromId(id),
      });
    }
    out.sort((a, b) => `${a.name}|${a.format}|${a.id}`.localeCompare(`${b.name}|${b.format}|${b.id}`));
    return out;
  });

  const cacheChoice = opts.cache
    ? { path: opts.cache, guessed: false, note: null }
    : defaultCachePath();
  const cacheResult = loadVst3Cache(cacheChoice.path);
  const cacheMatches = cacheResult.data ? matchCacheModules(cacheResult.data, opts.pattern) : [];
  const { verdict, hint } = evaluatePluginStatus({
    listed,
    cacheMatches,
    cacheUnread: cacheResult.data ? null : cacheResult.found ? 'unreadable' : 'missing',
  });

  const data = {
    pattern: opts.pattern,
    verdict,
    hint,
    listed,
    cache: {
      path: cacheResult.path,
      guessed: cacheChoice.guessed,
      found: cacheResult.found,
      error: cacheResult.error,
      note: cacheChoice.note,
      matches: cacheMatches,
    },
  };

  if (verdict === 'listed') return { exitCode: EXIT.OK, data };
  data.error = errorInfo(new ToolError('plugin_not_listed', `LUNA does not list "${opts.pattern}" (${verdict}). ${hint}`));
  return { exitCode: EXIT.FAIL, data };
}

export function formatPlugins(data) {
  const lines = [`Pattern: ${data.pattern}`, `Verdict: ${data.verdict}`];
  if (data.hint) lines.push(`Hint:    ${data.hint}`);

  lines.push('');
  if (data.listed.length > 0) {
    lines.push(`Listed in /plugins (${data.listed.length}):`);
    for (const p of data.listed) {
      const ver = p.version ? ` v${p.version}` : '';
      lines.push(`  - ${p.name || '(unnamed)'}${ver} [${p.format}] (${p.id})`);
    }
  } else {
    lines.push('Listed in /plugins: none');
  }

  lines.push('');
  if (!data.cache.path) {
    lines.push(`VST3 cache: not found${data.cache.note ? ` (${data.cache.note})` : ''}`);
  } else {
    const guessTag = data.cache.guessed ? ' [guessed path - unverified]' : '';
    if (!data.cache.found) {
      lines.push(`VST3 cache: not found at ${data.cache.path}${guessTag}`);
      lines.push('  Use --cache <file> to specify the plugin cache path.');
    } else if (data.cache.error) {
      lines.push(`VST3 cache: failed to read ${data.cache.path}${guessTag}: ${data.cache.error}`);
    } else if (data.cache.matches.length === 0) {
      lines.push(`VST3 cache: no matches in ${data.cache.path}${guessTag}`);
    } else {
      lines.push(`VST3 cache matches in ${data.cache.path}${guessTag} (${data.cache.matches.length}):`);
      for (const m of data.cache.matches) {
        const ver = m.version ? ` v${m.version}` : '';
        lines.push(`  - ${m.name ?? '(unnamed)'}${ver} [scan_state: ${m.scanState ?? 'unknown'}]`);
        if (m.path) lines.push(`    path: ${m.path}`);
      }
    }
  }

  return lines.join('\n');
}
