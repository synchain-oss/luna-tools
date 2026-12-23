// A small in-memory stand-in for the parts of the SDK's `Luna` object that `clean` and the
// scratch-session helpers use. It needs no SDK, so the safety tests that use it run in CI.
//
// Like LUNA on Windows (docs/FACTS.md, entry 7): a delete that succeeds removes the session
// folder on disk too; a delete that returns device.database_error leaves the folder behind.
// Like the SDK: once the connection is lost, every request fails with code `disconnected`.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { normUid } from '../src/luna.mjs';

/**
 * A directory that looks like the SDK's dist dir to loadSdk(). Its `connect` calls the function
 * the test installed with installStub(..., { connect }), or returns the installed stub.
 */
export function makeStubSdkDir() {
  const dir = mkdtempSync(join(tmpdir(), 'luna-tools-stub-sdk-'));
  writeFileSync(
    join(dir, 'index.cjs'),
    'module.exports = { VERSION: \'9.9.9\', connect: async (options) => (globalThis.__lunaToolsStubConnect ? globalThis.__lunaToolsStubConnect(options) : globalThis.__lunaToolsStubLuna) };\n',
  );
  return dir;
}

export function installStub(luna, { connect } = {}) {
  globalThis.__lunaToolsStubLuna = luna;
  globalThis.__lunaToolsStubConnect = connect;
}

/** A temp directory by its real path (on macOS the temp dir itself is reached through a link). */
export function realTempDir(prefix) {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

/** `<scratch>\<name>\<name>.luna` with mixed slashes on Windows (FACTS entry 8), plain slashes elsewhere. */
export function rowPathOf(scratch, name) {
  return process.platform === 'win32' ? `${scratch}\\${name}\\${name}.luna` : `${scratch}/${name}/${name}.luna`;
}

/** Create a session folder with some content, like the one LUNA leaves behind. */
export function makeFolder(scratch, name) {
  const folder = join(scratch, name);
  mkdirSync(join(folder, 'Audio'), { recursive: true });
  writeFileSync(join(folder, `${name}.luna`), 'x');
  writeFileSync(join(folder, 'Audio', 'a.wav'), 'x');
  return folder;
}

/** The error the SDK rejects a request with when the connection is lost. */
export const connectionLost = () => Object.assign(new Error('connection lost'), { code: 'disconnected' });

/**
 * @param rows      workspace entries: { uid, name, path }
 * @param sessions  open sessions: { name, packageUid, packagePath, type?, loadFails? }
 *                  (`loadFails`: loading the session's properties fails)
 * @param deleteMode 'ok' (the entry and its folder on disk go) | 'db-error-removes' (the entry
 *                  goes, the folder stays, device.database_error) | 'db-error-sticky' (both stay,
 *                  device.database_error) | 'throws'
 * @param closeMode  'ok' | 'stuck' (close is accepted but the session stays open) | 'throws'
 * @param rowAppearsAfterDelete  a row that only shows up in queries once deletePackage was called
 *
 * `state.ops` records every save, close and delete in the order they happened:
 * `save <package uid>`, `close <session uid>`, `delete <package uid>`.
 * `drop()` loses the connection: the status turns `disconnected`, its listeners are told, and
 * every request after that fails with code `disconnected`. `reconnect()` brings it back, as the
 * SDK does on its own. `addSession` opens one more session and returns it.
 */
export function makeStubLuna({
  rows = [],
  sessions = [],
  deleteMode = 'ok',
  closeMode = 'ok',
  rowAppearsAfterDelete = null,
} = {}) {
  const state = {
    rows: [...rows],
    ops: [],
    deleted: [],
    saved: [],
    closed: [],
    queries: 0,
    connectionClosed: 0,
    sessions: sessions.map((s, i) => makeSession(s, i)),
  };
  const statusListeners = new Set();

  const status = {
    value: 'connected',
    onChange: (fn) => {
      statusListeners.add(fn);
      return () => statusListeners.delete(fn);
    },
  };
  /** Every request starts here: without a connection it fails the way the SDK's do. */
  const request = () => {
    if (status.value !== 'connected') throw connectionLost();
  };

  function makeSession(s, i) {
    return {
      uid: s.uid ?? `open_${i}`,
      load: async () => {
        request();
        if (s.loadFails) throw new Error('load failed');
      },
      ready: async () => request(),
      property: (key) => ({ value: key === 'session_type' ? (s.type ?? 'default') : undefined }),
      name: { value: s.name },
      sessionPackageUid: { value: s.packageUid },
      sessionPackagePath: { value: s.packagePath },
      transport: { stop: async () => request() },
      save: async () => {
        request();
        state.ops.push(`save ${s.packageUid}`);
        state.saved.push(s.packageUid);
      },
      musical: { ready: async () => request() },
    };
  }

  /** The folder of a package, from its entry's path (or its open session's): `<dir>/<name>`. */
  const folderOf = (uid) => {
    const row = state.rows.find((r) => normUid(r.uid) === normUid(uid));
    const session = state.sessions.find((s) => normUid(s.sessionPackageUid.value) === normUid(uid));
    const path = row?.path ?? session?.sessionPackagePath.value;
    if (!path) return null;
    return /\.luna$/i.test(path) ? dirname(path) : path;
  };

  const luna = {
    status,
    close: async () => {
      state.connectionClosed += 1;
    },
    raw: {
      get: async () => {
        request();
        return undefined;
      },
    },
    workspace: {
      query: async ({ search = '', limit } = {}) => {
        request();
        state.queries += 1;
        const matching = state.rows.filter((r) => r.name.toLowerCase().includes(String(search).toLowerCase()));
        return (limit === undefined ? matching : matching.slice(0, limit)).map((r) => ({ ...r }));
      },
    },
    sessions: {
      ready: async () => request(),
      reloadList: async () => request(),
      get items() {
        return state.sessions;
      },
      close: async (uid) => {
        request();
        state.ops.push(`close ${uid}`);
        state.closed.push(uid);
        if (closeMode === 'throws') throw Object.assign(new Error('close refused'), { code: 'uasrv.default_error' });
        if (closeMode === 'ok') state.sessions = state.sessions.filter((s) => s.uid !== uid);
      },
      deletePackage: async (uid) => {
        request();
        state.ops.push(`delete ${uid}`);
        state.deleted.push(uid);
        const folder = folderOf(uid);
        if (rowAppearsAfterDelete) state.rows.push(rowAppearsAfterDelete);
        if (deleteMode === 'throws') throw Object.assign(new Error('delete refused'), { code: 'uasrv.default_error' });
        if (deleteMode !== 'db-error-sticky') {
          state.rows = state.rows.filter((r) => normUid(r.uid) !== normUid(uid));
          state.sessions = state.sessions.filter((s) => normUid(s.sessionPackageUid.value) !== normUid(uid));
        }
        if (deleteMode === 'db-error-sticky' || deleteMode === 'db-error-removes') {
          throw Object.assign(new Error('database error'), { code: 'device.database_error' });
        }
        // A delete that succeeds takes the folder with it.
        if (folder) rmSync(folder, { recursive: true, force: true });
      },
    },
  };

  const setStatus = (value) => {
    status.value = value;
    for (const fn of [...statusListeners]) fn();
  };
  const drop = () => setStatus('disconnected');
  const reconnect = () => setStatus('connected');
  const addSession = (s) => {
    const session = makeSession(s, state.sessions.length);
    state.sessions.push(session);
    return session;
  };
  return { luna, state, drop, reconnect, addSession, request };
}
