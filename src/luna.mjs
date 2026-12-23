import { existsSync, lstatSync, mkdirSync, realpathSync, rmSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { connect as tcpConnect } from 'node:net';
import { basename, dirname, join, resolve } from 'node:path';
import { EXIT, ToolError, errorInfo, stepError } from './errors.mjs';
import {
  checkScratchFolder,
  checkScratchPackagePath,
  isScratchName,
  pathKey,
  sameSessionName,
  stripTrailingSeparators,
} from './paths.mjs';

// LUNA internal background sessions that are not user sessions.
const BACKGROUND_TYPES = new Set(['device_mixer', 'volt']);

export const normUid = (uid) => String(uid ?? '').replaceAll('-', '').toLowerCase();

/** Wait `ms`; rejects with the signal's reason as soon as `signal` aborts. */
export function sleep(ms, signal) {
  return new Promise((resolveSleep, rejectSleep) => {
    if (signal?.aborted) {
      rejectSleep(signal.reason);
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      rejectSleep(signal.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolveSleep();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Race `promise` against `signal`: rejects with the signal's reason as soon as it aborts.
 * The underlying work is not cancelled, only no longer waited for; its late outcome is ignored.
 */
export function abortable(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) {
    Promise.resolve(promise).catch(() => undefined);
    return Promise.reject(signal.reason);
  }
  return new Promise((resolveWait, rejectWait) => {
    const onAbort = () => rejectWait(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    Promise.resolve(promise).then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolveWait(value);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        rejectWait(err);
      },
    );
  });
}

/** Resolve with the promise's value, or `undefined` after `ms` or if it rejects. Never rejects. */
export function settleWithin(promise, ms) {
  let timer;
  const timeout = new Promise((r) => {
    timer = setTimeout(r, ms);
  });
  return Promise.race([Promise.resolve(promise).catch(() => undefined), timeout]).finally(() => clearTimeout(timer));
}

/** Poll `fn` until it returns something truthy or `timeoutMs` passes. Stops early when `signal` aborts. */
export async function until(fn, timeoutMs, everyMs = 200, signal) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    signal?.throwIfAborted();
    const v = await abortable(fn(), signal);
    if (v) return v;
    if (Date.now() >= end) return undefined;
    await sleep(everyMs, signal);
  }
}

export function loadSdk(sdkDir) {
  const dist = sdkDir || process.env.LUNA_SDK;
  if (!dist) {
    throw new ToolError(
      'sdk_missing',
      'LUNA Builder SDK not configured. Obtain the SDK from Universal Audio, then set LUNA_SDK or pass --sdk <dist-dir>.',
      EXIT.UNAVAILABLE,
    );
  }
  const file = join(resolve(dist), 'index.cjs');
  if (!existsSync(file)) {
    throw new ToolError(
      'sdk_missing',
      `LUNA Builder SDK not found at "${file}". Obtain the SDK from Universal Audio and point LUNA_SDK or --sdk to its dist directory.`,
      EXIT.UNAVAILABLE,
    );
  }
  let mod;
  try {
    mod = createRequire(import.meta.url)(file);
  } catch (err) {
    throw new ToolError(
      'sdk_load_failed',
      `LUNA Builder SDK at "${file}" could not be loaded: ${err?.message ?? err}`,
      EXIT.UNAVAILABLE,
      { rawCode: errorInfo(err).rawCode },
    );
  }
  const Luna = mod?.Luna ?? mod;
  if (typeof Luna?.connect !== 'function') {
    throw new ToolError(
      'sdk_load_failed',
      `LUNA Builder SDK at "${file}" does not export Luna.connect(); is --sdk / LUNA_SDK the SDK's dist directory?`,
      EXIT.UNAVAILABLE,
    );
  }
  return Luna;
}

/**
 * True when something accepts a TCP connection at `url`. The SDK reports every failed first
 * attempt as "not running"; this tells a LUNA that hangs, or another program, from none at all.
 */
function portAnswers(url, timeoutMs = 1000) {
  return new Promise((resolveAnswer) => {
    const done = (answer) => {
      socket.destroy();
      resolveAnswer(answer);
    };
    const { hostname, port } = new URL(url);
    const socket = tcpConnect({ host: hostname.replace(/^\[|\]$/g, ''), port: Number(port) || 80, timeout: timeoutMs });
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

/** What to tell the caller when no connection came up: `not_running` or `connect_failed`. */
async function connectError(err, url) {
  if (err?.code === 'not_running' && !(await portAnswers(url).catch(() => false))) {
    return new ToolError('not_running', `Cannot connect to LUNA at ${url}. Make sure LUNA is running and signed in.`, EXIT.UNAVAILABLE);
  }
  const why = err?.code === 'not_running' ? 'something answers there, but not the way LUNA does' : (err?.message ?? err);
  const { rawCode } = errorInfo(err);
  return new ToolError('connect_failed', `Failed to connect to LUNA at ${url}: ${why}`, EXIT.UNAVAILABLE, { rawCode });
}

/**
 * Connect, run `fn(luna, Luna, signal)`, and always close the connection.
 *
 * `signal` aborts on a user interrupt (`opts.signal`) or when the connection drops, with the
 * reason as the abort reason. By default the abort rejects this call at once, which is right for
 * read-only commands. A `cooperative` command instead receives the signal and must watch it
 * itself: its own `finally` runs, so it can clean up before the error propagates.
 *
 * `opts.versions`, if given, receives the SDK version and, once connected, LUNA's.
 */
export async function withLuna(opts, fn, { cooperative = false } = {}) {
  const Luna = loadSdk(opts.sdk);
  const versions = opts.versions ?? {};
  versions.sdk = Luna.VERSION ?? null;
  const log = (level, message) => {
    if (level === 'error') process.stderr.write(`[luna] ${message}\n`);
  };
  // An interrupt that came before the connection: do not connect at all.
  opts.signal?.throwIfAborted();
  let luna;
  const connecting = Promise.resolve().then(() =>
    Luna.connect({
      url: opts.url,
      requestTimeoutMs: opts.requestTimeoutMs ?? 15_000,
      log,
    }),
  );
  try {
    luna = await abortable(connecting, opts.signal);
  } catch (err) {
    if (opts.signal?.aborted) {
      // Stop waiting at once; a connection that still comes up later is closed again.
      connecting.then((late) => late?.close?.()).catch(() => undefined);
      throw opts.signal.reason;
    }
    throw await connectError(err, opts.url);
  }

  const dropped = new AbortController();
  const off = luna.status.onChange(() => {
    if (luna.status.value !== 'connected') {
      dropped.abort(new ToolError('disconnected', 'Disconnected from LUNA.', EXIT.UNAVAILABLE));
    }
  });
  const signal = opts.signal ? AbortSignal.any([opts.signal, dropped.signal]) : dropped.signal;

  try {
    signal.throwIfAborted();
    versions.luna = (await abortable(lunaStatus(luna), signal)).version;
    const work = fn(luna, Luna, signal);
    return await (cooperative ? work : abortable(work, signal));
  } finally {
    off?.();
    await settleWithin(luna.close(), 1000);
  }
}

/** LUNA's name and version; null where it does not say. */
export async function lunaStatus(luna) {
  const node = await luna.raw
    .get('/status', { propfilter: ['name', 'version'], children: false, commands: false, flatvalue: true })
    .catch(() => null);
  return { name: node?.properties?.name ?? null, version: node?.properties?.version ?? null };
}

/**
 * The buffer size and sample rate LUNA reports right now; null where it does not say. The rate is
 * that of its devices that are online: with two different ones it is unknown which one counts.
 */
export async function engineFacts(luna) {
  const buffer = await luna.raw.get('/preferences/io_buffer_size', { flatvalue: true }).catch(() => null);
  const rates = new Set();
  try {
    // reload(), not load(): the SDK's load() answers a second call from memory.
    await luna.devices.reload();
    for (const dev of luna.devices.items) {
      await dev.reload({ children: false, commands: false, flatvalue: true });
      if (dev.online.value !== false && dev.sampleRate.value > 0) rates.add(dev.sampleRate.value);
    }
  } catch {
    rates.clear();
  }
  return { bufferSize: typeof buffer === 'number' ? buffer : null, sampleRate: rates.size === 1 ? [...rates][0] : null };
}

/**
 * Inspect currently open sessions, separating background sessions, our own scratch session,
 * and foreign sessions. Never returns foreign session names.
 *
 * `unreadable` counts the open sessions whose name cannot be trusted: loading them failed (any
 * name they show may be stale or missing), they show no name at all, or LUNA reports them only
 * as the focused session, outside its session list.
 *
 * `sessionUid` names our own session too, for the time before it is loaded: it is not known
 * whether LUNA already says then which package it belongs to.
 *
 * A lost connection is passed on (exit code 3), never taken for a session that cannot be read. So
 * is a request LUNA did not answer in time: that is no news, neither "nobody is there" nor "somebody
 * else is".
 */
export async function openSessions(luna, packageUid, sessionUid) {
  const unlessLost = (otherwise) => (err) => {
    if (isDisconnect(err, luna)) throw asDisconnect(err);
    if (err?.code === 'timeout') throw err;
    return otherwise(err);
  };
  await luna.sessions.ready();
  await luna.sessions.reloadList();
  const list = [...luna.sessions.items];
  const loadFailed = new Set();
  await Promise.all(
    list.map((s) =>
      s.load({ children: false, commands: false, flatvalue: true }).catch(
        unlessLost(() => {
          loadFailed.add(s);
        }),
      ),
    ),
  );
  const live = list.filter((s) => !BACKGROUND_TYPES.has(s.property('session_type').value));
  let unreadable = live.filter((s) => loadFailed.has(s) || typeof s.name.value !== 'string').length;
  const isOurs = (uid) => Boolean(sessionUid) && normUid(uid) === normUid(sessionUid);
  const ours = live.filter(
    (s) => isOurs(s.uid) || (packageUid && normUid(s.sessionPackageUid.value) === normUid(packageUid)),
  );
  const others = live.filter((s) => !ours.includes(s));
  let foreign = others.length;
  const scratchOpen = others.filter((s) => isScratchName(s.name.value)).length;

  const focus = await luna.raw
    .get('/sessions/focused_session', { flatvalue: true })
    .catch(unlessLost(() => undefined));
  if (typeof focus === 'string' && /[^0-]/.test(focus) && !isOurs(focus) && !list.some((s) => s.uid === focus)) {
    const node = await luna.raw
      .get(`/sessions/${focus}`, { children: false, commands: false, flatvalue: true })
      .catch(unlessLost(() => undefined));
    if (node?.properties && Object.keys(node.properties).length) {
      // Open, but not in the session list: somebody else's, and its name is unknown here.
      foreign += 1;
      unreadable += 1;
    }
  }

  return {
    ours: ours[0] ?? null,
    liveCount: live.length,
    foreign,
    scratchOpen,
    others,
    unreadable,
  };
}

/**
 * The answer of `look`, asked again for up to `ms` while LUNA is too busy to give one (right after
 * its start, or while it loads a plugin). `look` must only read: a request that changes something
 * may have been carried out although its answer did not come.
 */
export async function onceFree(look, ms, signal) {
  for (const end = Date.now() + ms; ; ) {
    try {
      return await look();
    } catch (err) {
      if (err?.code !== 'timeout' || Date.now() >= end) throw err;
      await sleep(500, signal);
    }
  }
}

export async function refuseForeign(luna, packageUid, sessionUid) {
  const o = await openSessions(luna, packageUid, sessionUid);
  if (o.foreign > 0) {
    const hint =
      o.scratchOpen > 0
        ? ' A luna-tools scratch session looks open, from an earlier run or from one that is still running. ' +
          'If no other run is active, "luna-tools clean" can close and remove it.'
        : '';
    throw new ToolError(
      'session_open',
      `Another session is open in LUNA. Please save and close it so LUNA is on the Start page.${hint}`,
      EXIT.FAIL,
    );
  }
  return o;
}

/** True when `err` means the connection to LUNA is gone, or `luna` reports that it is. */
export function isDisconnect(err, luna) {
  return err?.code === 'disconnected' || (luna?.status?.value !== undefined && luna.status.value !== 'connected');
}

/** A lost connection as the error to throw: the original if it says so, else one that maps to exit code 3. */
export function asDisconnect(err) {
  if (err?.code === 'disconnected') return err;
  return new ToolError('disconnected', `Disconnected from LUNA: ${err?.message ?? err}`, EXIT.UNAVAILABLE);
}

/** Throw a lost connection (exit code 3) if LUNA's status says the connection is gone. */
export function throwIfDisconnected(luna) {
  if (isDisconnect(null, luna)) {
    throw new ToolError('disconnected', 'Disconnected from LUNA.', EXIT.UNAVAILABLE);
  }
}

/**
 * Whether anything is at `folderPath` (a final link is not followed). Only ENOENT means
 * "nothing there"; any other error (no permission, a link loop, ...) is returned as `reason`,
 * so a folder that cannot be checked is never taken for a missing one.
 * Returns `{ exists: true }`, `{ exists: false }` or `{ exists: null, reason }`.
 */
export function folderOnDisk(folderPath) {
  try {
    lstatSync(stripTrailingSeparators(folderPath));
    return { exists: true };
  } catch (err) {
    if (err?.code === 'ENOENT') return { exists: false };
    return { exists: null, reason: `Cannot inspect "${folderPath}": ${err?.message ?? err}` };
  }
}

/**
 * Create the scratch directory if needed and return its real path. Everything after this uses
 * the real path, both what is sent to LUNA and what LUNA's answers are compared with, so a
 * scratch directory reached through a link (macOS: `/var/...` is `/private/var/...`) still matches.
 */
export function prepareScratchDir(dir) {
  mkdirSync(dir, { recursive: true });
  return realpathSync(dir);
}

export function checkScratchName(name) {
  if (!isScratchName(name)) {
    throw new ToolError('not_scratch', `"${name}" is not a scratch session name luna-tools generates.`, EXIT.FAIL);
  }
}

/**
 * Look at `<scratchDir>/<name>` on disk. It may be missing; if it is there, it must be a real
 * directory (not a symbolic link or junction) whose real parent is the real scratch directory
 * and whose real name is still `name`. Returns `{ ok, exists, realPath }` or `{ ok: false, code, reason }`.
 */
export function inspectScratchFolder(folderPath, scratchDir, name) {
  // A trailing separator would make lstat() look through a link (POSIX).
  const target = stripTrailingSeparators(folderPath);
  let stat;
  try {
    stat = lstatSync(target);
  } catch (err) {
    if (err?.code === 'ENOENT') return { ok: true, exists: false, realPath: null };
    return { ok: false, exists: true, code: 'unreadable', reason: `Cannot inspect "${folderPath}": ${err?.message ?? err}` };
  }
  if (stat.isSymbolicLink()) {
    return { ok: false, exists: true, code: 'link', reason: `"${folderPath}" is a symbolic link or junction, not a session folder` };
  }
  if (!stat.isDirectory()) {
    return { ok: false, exists: true, code: 'not_dir', reason: `"${folderPath}" is not a directory` };
  }
  let realScratch;
  let realFolder;
  try {
    realScratch = realpathSync(scratchDir);
    realFolder = realpathSync(target);
  } catch (err) {
    return { ok: false, exists: true, code: 'unreadable', reason: `Cannot resolve "${folderPath}": ${err?.message ?? err}` };
  }
  if (pathKey(dirname(realFolder)) !== pathKey(realScratch) || basename(realFolder) !== name) {
    return {
      ok: false,
      exists: true,
      code: 'outside',
      reason: `"${folderPath}" really is "${realFolder}", not "${name}" directly inside "${realScratch}"`,
    };
  }
  return { ok: true, exists: true, realPath: realFolder };
}

/**
 * The one check that must pass before luna-tools closes a session, deletes its workspace entry,
 * or removes its folder (LUNA's delete_session can remove the folder itself, docs/FACTS.md
 * entry 7, so deleting the entry is as dangerous as deleting the folder):
 * 1. the name has exactly the format makeSessionName() generates;
 * 2. the package path LUNA reports is exactly `<scratchDir>/<name>/<name>.luna` (with
 *    `allowFolder`, also `<scratchDir>/<name>`). Without a package path this fails;
 * 3. `<scratchDir>/<name>` on disk passes inspectScratchFolder().
 * Returns `{ ok: true, folderPath, exists, realPath }` or `{ ok: false, code, reason, folderPath }`.
 */
export function verifyScratchTarget({ name, scratchDir, packagePath = null, allowFolder = false }) {
  const folderPath = scratchDir && typeof name === 'string' ? join(scratchDir, name) : null;
  const fail = (code, reason) => ({ ok: false, code, reason, folderPath });
  if (!isScratchName(name)) return fail('name', `"${name}" is not a scratch session name luna-tools generates`);
  if (!scratchDir) return fail('no_dir', 'No scratch directory given');
  const p = checkScratchPackagePath(packagePath, scratchDir, name, { allowFolder });
  if (!p.ok) return fail('path', p.reason);
  const disk = inspectScratchFolder(folderPath, scratchDir, name);
  if (!disk.ok) return fail(disk.code, disk.reason);
  return { ok: true, folderPath, exists: disk.exists, realPath: disk.realPath };
}

/**
 * Find the open session that is our scratch session, checking both its package UID and its name.
 * Returns null when it is not open. `allowOthers` skips the "no other session is open" check,
 * for callers that already decided what the other open sessions are.
 *
 * `ref.sessionUid`, if known, finds it too while LUNA does not say yet which package it belongs to.
 */
export async function findOurSession(luna, ref, { allowOthers = false } = {}) {
  checkScratchName(ref.name);
  if (!ref.packageUid) {
    throw new ToolError('internal', 'Missing scratch session packageUid.', EXIT.FAIL);
  }
  const { ours } = await (allowOthers ? openSessions : refuseForeign)(luna, ref.packageUid, ref.sessionUid);
  if (!ours) return null;
  await ours.ready();
  if (ours.name.value !== ref.name) {
    throw new ToolError('identity_mismatch', 'Open session name does not match the scratch session.', EXIT.FAIL);
  }
  const packageUid = ours.sessionPackageUid.value;
  if (packageUid && normUid(packageUid) !== normUid(ref.packageUid)) {
    throw new ToolError('identity_mismatch', 'Open session package UID does not match the scratch session.', EXIT.FAIL);
  }
  return ours;
}

export async function ourSession(luna, ref) {
  const ours = await findOurSession(luna, ref);
  if (!ours) {
    throw new ToolError('session_gone', 'Scratch session is no longer open in LUNA.', EXIT.FAIL);
  }
  await ours.musical.ready();
  return ours;
}

/**
 * True when an open session is one this tool made: it passes verifyScratchTarget() with the
 * package path it reports. Anything else, including a look-alike name elsewhere or a session
 * folder that is a link, is somebody else's session.
 */
export function isOurScratchSession(session, scratchDir) {
  return verifyScratchTarget({
    name: session.name.value,
    scratchDir,
    packagePath: session.sessionPackagePath.value,
    allowFolder: true,
  }).ok;
}

/**
 * Stop our session's transport. Deliberately touches nothing else: `/renders` is engine-wide
 * and holds other sessions' exports, which are not ours to abort.
 */
export async function stopPlayback(session) {
  await session.transport.stop().catch(() => undefined);
}

/** Abort the unfinished exports of our own session, given by its UID. No other export is touched. */
export async function abortExportsOf(luna, sessionUid) {
  await luna.renders.reload();
  for (const render of luna.renders.items) {
    if (render.property('session_uid').value === sessionUid && !render.isTerminal) await render.abort();
  }
}

/**
 * Save and close our scratch session and wait until it is gone. Before saving it is verified by
 * package UID and name, and with verifyScratchTarget(): the package path it reports (or, if it
 * reports none, its workspace entry's) and its folder on disk.
 *
 * With `signal`, an interrupt ends every wait for LUNA at once, and nothing is saved or closed
 * after it. render's cleanup passes no signal: it must still run after an interrupt.
 */
export async function closeScratchSession(
  luna,
  ref,
  { scratchDir, timeoutMs = 15_000, pollMs = 500, allowOthers = false, signal } = {},
) {
  const wait = (promise) => abortable(promise, signal);
  const ours = await wait(findOurSession(luna, ref, { allowOthers }));
  if (!ours) return { wasOpen: false };
  const packagePath = ours.sessionPackagePath?.value || (await wait(packageRow(luna, ref)))?.path || null;
  const check = verifyScratchTarget({ name: ref.name, scratchDir, packagePath, allowFolder: true });
  if (!check.ok) {
    throw new ToolError('not_scratch', `Refusing to close session ${ref.name}: ${check.reason}.`, EXIT.FAIL);
  }
  await wait(stopPlayback(ours));
  signal?.throwIfAborted();
  await wait(ours.save());
  signal?.throwIfAborted();
  await wait(luna.sessions.close(ours.uid));
  const closed = await until(
    async () => !(await openSessions(luna, ref.packageUid, ref.sessionUid)).ours,
    timeoutMs,
    pollMs,
    signal,
  );
  if (!closed) throw new ToolError('close_failed', 'Failed to close scratch session.', EXIT.FAIL);
  return { wasOpen: true };
}

export async function packageRow(luna, ref) {
  const rows = await luna.workspace.query({ search: ref.name, limit: 50 });
  return rows.find((r) => normUid(r.uid) === normUid(ref.packageUid)) ?? null;
}

/** How many workspace entries scratchNameInUse() asks for. A full page counts as "in use". */
export const NAME_QUERY_LIMIT = 50;

/**
 * True when LUNA still knows a session by this name (case-insensitively on Windows and macOS):
 * a workspace entry anywhere, or an open session. Entries and sessions of the package
 * `exceptUid` do not count. When the query returns as many entries as were asked for, more may
 * exist, so the name counts as in use; so does any name while an open session's name cannot be
 * read (see openSessions). A folder on disk with such a name is not an orphan.
 */
export async function scratchNameInUse(luna, name, { exceptUid = null, platform = process.platform } = {}) {
  const other = (uid) => !exceptUid || normUid(uid) !== normUid(exceptUid);
  const rows = await luna.workspace.query({ search: name, limit: NAME_QUERY_LIMIT });
  if (rows.length >= NAME_QUERY_LIMIT) return true;
  if (rows.some((r) => other(r.uid) && sameSessionName(r.name, name, platform))) return true;
  const open = await openSessions(luna, null);
  if (open.unreadable > 0) return true;
  return open.others.some((s) => other(s.sessionPackageUid.value) && sameSessionName(s.name.value, name, platform));
}

export async function fileReady(filePath, timeoutMs, everyMs = 300, signal) {
  let last = -1;
  const ok = await until(
    () => {
      const size = existsSync(filePath) ? statSync(filePath).size : -1;
      const stable = size > 44 && size === last;
      last = size;
      return stable;
    },
    timeoutMs,
    everyMs,
    signal,
  );
  return ok ? last : undefined;
}

/**
 * Safely remove a scratch session folder: only `<scratchDir>/<sessionName>` (string check), and
 * only if inspectScratchFolder() accepts what is on disk. What is removed is the verified real path.
 */
export function safeRemoveScratchFolder(folderPath, scratchDir, sessionName) {
  if (!folderPath) {
    return { removed: false, skipped: false, path: null, reason: 'No folder path recorded.' };
  }
  const onDisk = folderOnDisk(folderPath);
  if (onDisk.exists === null) {
    return { removed: false, skipped: true, path: folderPath, code: 'unreadable', reason: onDisk.reason };
  }
  if (!onDisk.exists) {
    return { removed: false, skipped: false, path: folderPath, reason: 'Folder does not exist on disk.' };
  }
  const logical = checkScratchFolder(folderPath, scratchDir, sessionName);
  if (!logical.ok) {
    return { removed: false, skipped: true, path: folderPath, code: 'path', reason: logical.reason };
  }
  const disk = inspectScratchFolder(folderPath, scratchDir, sessionName);
  if (!disk.ok) {
    return { removed: false, skipped: true, path: folderPath, code: disk.code, reason: disk.reason };
  }
  if (!disk.exists) {
    return { removed: false, skipped: false, path: folderPath, reason: 'Folder does not exist on disk.' };
  }
  try {
    rmSync(disk.realPath, { recursive: true, force: true });
    return { removed: true, skipped: false, path: folderPath, reason: null };
  } catch (err) {
    return { removed: false, skipped: true, path: folderPath, code: 'rm_failed', reason: String(err?.message ?? err) };
  }
}

/**
 * Delete a scratch session package from LUNA's workspace, then deal with its folder on disk.
 * Handles the known Windows LUNA 3.1.3 quirk where delete_session sometimes returns
 * `device.database_error` even though the workspace row is actually removed. A delete_session LUNA
 * did not answer in time may have been carried out too: then as well the workspace decides.
 *
 * A successful delete_session can remove the package folder itself (docs/FACTS.md, entry 7), so
 * it is sent only for a workspace entry LUNA lists with this package UID and name, that passes
 * verifyScratchTarget(), while no other workspace entry or open session carries the name. The
 * same name check runs again before a folder LUNA left behind is removed here.
 *
 * `deleted: true` means the entry was found, deleted, and seen to be gone.
 * `deleted: false, reason: 'not_listed'` means LUNA lists no such entry. Then nothing at all is
 * deleted: no delete_session is sent (there is no path to check the package against), and the
 * folder is left as it is.
 *
 * A lost connection is thrown as it is (exit code 3), never as `delete_failed`, and no folder is
 * removed once LUNA reports the connection gone. With `signal`, an interrupt ends every wait for
 * LUNA at once, and nothing is deleted or removed after it. render's cleanup passes no signal: it
 * must still run after an interrupt.
 */
export async function deleteScratchPackage(luna, ref, { scratchDir, timeoutMs = 15_000, pollMs = 500, signal } = {}) {
  const wait = (promise) => abortable(promise, signal);
  checkScratchName(ref.name);
  if (!ref.packageUid) {
    throw new ToolError(
      'internal',
      `Missing package UID for scratch session ${ref.name}; refusing to delete anything.`,
      EXIT.FAIL,
    );
  }
  const row = await wait(packageRow(luna, ref));
  if (!row) {
    const folderPath = scratchDir ? join(scratchDir, ref.name) : null;
    return {
      deleted: false,
      reason: 'not_listed',
      databaseError: false,
      warnings: [
        `No workspace entry was found for scratch session ${ref.name}, so nothing was deleted: ` +
          `no delete_session was sent, and its folder (if any) was left as it is${folderPath ? `: ${folderPath}` : ''}.`,
      ],
      folder: {
        removed: false,
        skipped: true,
        path: folderPath,
        code: 'not_listed',
        reason: 'No workspace entry was found, so nothing was deleted.',
      },
    };
  }
  const warnings = [];
  if (row.name !== ref.name) {
    throw new ToolError(
      'identity_mismatch',
      `Workspace entry "${row.name}" does not match the scratch session record; refusing to delete.`,
      EXIT.FAIL,
    );
  }
  const check = verifyScratchTarget({ name: ref.name, scratchDir, packagePath: row.path });
  if (!check.ok) {
    throw new ToolError('not_scratch', `Refusing to delete scratch session ${ref.name}: ${check.reason}.`, EXIT.FAIL);
  }
  if (await wait(scratchNameInUse(luna, ref.name, { exceptUid: ref.packageUid }))) {
    throw new ToolError(
      'name_in_use',
      `LUNA has another workspace entry or open session named "${ref.name}" (or too many entries to tell); refusing to delete scratch session ${ref.name}.`,
      EXIT.FAIL,
    );
  }

  signal?.throwIfAborted();
  let deleteError = null;
  try {
    // deletePackage is a @hidden API in the LUNA Builder SDK (not part of its documented, stable
    // surface), so a future SDK may rename or drop it; keep this the only place that calls it.
    await wait(luna.sessions.deletePackage(row.uid));
  } catch (err) {
    if (isDisconnect(err, luna)) throw asDisconnect(err);
    if (err?.code !== 'device.database_error' && err?.code !== 'timeout') {
      throw stepError('delete_failed', 'Failed to delete scratch session', err);
    }
    deleteError = err;
  }
  const quirk =
    deleteError?.code === 'timeout'
      ? 'LUNA did not answer delete_session in time'
      : 'LUNA returned device.database_error on delete_session';

  const gone = await until(async () => !(await packageRow(luna, ref)), timeoutMs, pollMs, signal);
  if (!gone) {
    const suffix = deleteError ? ` (${quirk})` : '';
    throw new ToolError(
      'delete_failed',
      `Scratch session is still present in the workspace after delete_session${suffix}.`,
      EXIT.FAIL,
      { rawCode: deleteError?.code },
    );
  }

  if (deleteError) warnings.push(`${quirk}, but the workspace entry was removed.`);

  // Our entry is gone. A successful delete_session usually took the folder with it; whatever is
  // left goes only if nothing else in LUNA carries its name. Without an answer to that the entry is
  // deleted all the same, so this is no failed delete: only the folder, if there is one, stays.
  let folder;
  const stays = await wait(scratchNameInUse(luna, ref.name, { exceptUid: ref.packageUid })).then(
    (inUse) =>
      inUse && { code: 'name_in_use', reason: `LUNA still has another workspace entry or open session named "${ref.name}"` },
    (err) => {
      if (isDisconnect(err, luna)) throw asDisconnect(err);
      signal?.throwIfAborted();
      return { code: 'name_unknown', reason: `could not ask LUNA whether something else has its name: ${err?.message ?? err}` };
    },
  );
  if (stays && folderOnDisk(check.folderPath).exists === false) {
    folder = { removed: false, skipped: false, path: check.folderPath, reason: 'Folder does not exist on disk.' };
  } else if (stays) {
    folder = { removed: false, skipped: true, path: check.folderPath, ...stays };
  } else {
    // LUNA's answer came back, but nothing is removed once the connection is gone (the answer
    // may be incomplete) or after an interrupt.
    throwIfDisconnected(luna);
    signal?.throwIfAborted();
    folder = safeRemoveScratchFolder(check.folderPath, scratchDir, ref.name);
  }
  if (folder.skipped) {
    warnings.push(`Left folder on disk: ${folder.path} (${folder.reason})`);
  }

  return {
    deleted: true,
    databaseError: deleteError?.code === 'device.database_error',
    warnings,
    folder,
  };
}
