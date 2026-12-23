// Safety tests for `clean` and the scratch-session helpers, against an in-memory stand-in for LUNA.
// They need no SDK, so CI runs them. Every folder assertion is about a real folder on disk.
import assert from 'node:assert/strict';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { parseArgs } from '../src/args.mjs';
import { runCli } from '../src/cli.mjs';
import { runClean } from '../src/commands/clean.mjs';
import { ToolError, exitCodeOf } from '../src/errors.mjs';
import {
  NAME_QUERY_LIMIT,
  closeScratchSession,
  deleteScratchPackage,
  isDisconnect,
  openSessions,
  scratchNameInUse,
} from '../src/luna.mjs';
import { makeSessionName } from '../src/paths.mjs';
import {
  connectionLost,
  installStub,
  makeFolder,
  makeStubLuna,
  makeStubSdkDir,
  realTempDir,
  rowPathOf,
} from './stub-luna.mjs';
import { writeFloatWav } from './fake-luna.mjs';

const TMP = realTempDir('luna-tools-clean-stub-');
const SDK_DIR = makeStubSdkDir();
after(() => {
  rmSync(TMP, { recursive: true, force: true });
  rmSync(SDK_DIR, { recursive: true, force: true });
});

/** Directory link: a junction on Windows (needs no privilege), a symlink elsewhere. False if it cannot be made. */
function tryLinkDir(target, linkPath) {
  try {
    symlinkSync(target, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
    return true;
  } catch {
    return false;
  }
}

/** Run the CLI against the stub, as a user would; JSON output. */
async function cliClean(scratch, stub, ctx = {}) {
  installStub(stub.luna);
  const res = await runCli(['clean', '--scratch-dir', scratch, '--sdk', SDK_DIR, '--json'], ctx);
  return { exitCode: res.exitCode, json: JSON.parse(res.stdout) };
}

let counter = 0;
function freshScratch() {
  counter += 1;
  const scratch = join(TMP, `scratch-${counter}`);
  mkdirSync(scratch, { recursive: true });
  return scratch;
}

let nameCounter = 0;
/** A name in exactly the format luna-tools generates. */
function ourName() {
  nameCounter += 1;
  return makeSessionName(new Date(Date.UTC(2026, 11, 20, 1, 2, nameCounter % 60, nameCounter)), (0xa000 + nameCounter).toString(16));
}

const uidOf = (n) => String(n).padStart(32, '0');

async function clean(scratch, stub) {
  installStub(stub.luna);
  const opts = {
    ...parseArgs(['clean', '--scratch-dir', scratch, '--sdk', SDK_DIR]),
    deleteTimeoutMs: 300,
    deletePollMs: 20,
  };
  return runClean(opts);
}

function leftover(scratch, { uid, name = ourName(), folder = true } = {}) {
  const dir = folder ? makeFolder(scratch, name) : join(scratch, name);
  return { uid, name, dir, row: { uid, name, path: rowPathOf(scratch, name) } };
}

// ---- Deleting entries, and the folders that belong to them ----

test('clean deletes an entry with the mixed-slash path LUNA reports; LUNA takes the folder with it', async () => {
  const scratch = freshScratch();
  const a = leftover(scratch, { uid: uidOf(1) });
  const stub = makeStubLuna({ rows: [a.row] });

  const { exitCode, data } = await clean(scratch, stub);
  assert.equal(exitCode, 0, JSON.stringify(data));
  assert.deepEqual(stub.state.deleted, [a.row.uid]);
  assert.equal(data.removedSessions.length, 1);
  assert.equal(existsSync(a.dir), false, 'the folder is gone');
  assert.deepEqual(data.removedFolders, [], 'LUNA removed it, not clean');
  assert.deepEqual(data.failed, []);
  assert.deepEqual(data.warnings, []);
});

test(
  'clean copes with the mixed-slash entry paths LUNA reports on Windows (forward-slash directory, backslash children)',
  { skip: process.platform !== 'win32' && 'mixed slashes are only observed on Windows (docs/FACTS.md, entry 8)' },
  async () => {
    const scratch = freshScratch();
    const name = ourName();
    const dir = makeFolder(scratch, name);
    const forward = scratch.replaceAll('\\', '/');
    const stub = makeStubLuna({
      rows: [{ uid: uidOf(30), name, path: `${forward}\\${name}\\${name}.luna` }],
      sessions: [{ name, packageUid: uidOf(30), packagePath: `${forward}\\${name}\\${name}.luna` }],
    });

    const { exitCode, data } = await clean(scratch, stub);
    assert.equal(exitCode, 0, JSON.stringify(data));
    assert.equal(data.closedSessions.length, 1);
    assert.equal(data.removedSessions.length, 1);
    assert.equal(existsSync(dir), false, 'LUNA took the folder with the entry');
    assert.deepEqual(data.removedFolders, []);
  },
);

test('clean treats the Windows database_error quirk as success when the entry is gone, and removes the folder LUNA left', async () => {
  const scratch = freshScratch();
  const a = leftover(scratch, { uid: uidOf(2) });
  const stub = makeStubLuna({ rows: [a.row], deleteMode: 'db-error-removes' });

  const { exitCode, data } = await clean(scratch, stub);
  assert.equal(exitCode, 0, JSON.stringify(data));
  assert.equal(data.removedSessions.length, 1);
  assert.equal(data.removedSessions[0].databaseError, true);
  // The folder removed is always <scratch dir>/<name>, however LUNA spelled the path.
  assert.deepEqual(data.removedFolders, [a.dir], 'this time clean removed it');
  assert.equal(existsSync(a.dir), false);
  assert.ok(data.warnings.some((w) => w.includes('device.database_error')));
});

for (const deleteMode of ['db-error-sticky', 'throws']) {
  test(`clean keeps the folder, and reports a failure, when deleting its entry fails (${deleteMode})`, async () => {
    const scratch = freshScratch();
    const a = leftover(scratch, { uid: uidOf(3) });
    const stub = makeStubLuna({ rows: [a.row], deleteMode });

    const { exitCode, data } = await clean(scratch, stub);
    assert.equal(exitCode, 1);
    assert.equal(data.failed.length, 1);
    assert.equal(data.failed[0].name, a.name);
    assert.equal(data.error.code, 'cleanup_failed');
    assert.equal(data.leftBehind, true);
    assert.deepEqual(stub.state.deleted, [a.row.uid], 'delete was tried exactly once');
    assert.equal(stub.state.rows.length, 1, 'the entry is still in the workspace');
    assert.deepEqual(data.removedSessions, []);
    assert.deepEqual(data.removedFolders, []);
    assert.equal(existsSync(a.dir), true, 'the folder of a failed entry must stay');
    assert.equal(existsSync(join(a.dir, 'Audio', 'a.wav')), true, 'with its content');
    assert.ok(data.warnings.some((w) => w.includes(a.name)), 'and the folder is reported');
  });
}

test('clean removes only the folders whose entries it could delete when some deletions fail', async () => {
  const scratch = freshScratch();
  const ok = leftover(scratch, { uid: uidOf(4) });
  const bad = leftover(scratch, { uid: uidOf(5) });
  const stub = makeStubLuna({ rows: [ok.row, bad.row] });
  const origDelete = stub.luna.sessions.deletePackage;
  stub.luna.sessions.deletePackage = async (uid) => {
    if (uid === bad.uid) {
      stub.state.deleted.push(uid);
      throw new Error('refused');
    }
    return origDelete(uid);
  };

  const { exitCode, data } = await clean(scratch, stub);
  assert.equal(exitCode, 1);
  assert.equal(existsSync(ok.dir), false);
  assert.equal(existsSync(bad.dir), true);
  assert.deepEqual(data.failed.map((f) => f.name), [bad.name]);
});

// ---- Orphan folders: on disk, but LUNA has no entry by that name ----

test('clean removes an orphan folder whose name has the exact format luna-tools generates', async () => {
  const scratch = freshScratch();
  const orphan = leftover(scratch, { uid: uidOf(6), folder: true });
  const stub = makeStubLuna({ rows: [] });

  const { exitCode, data } = await clean(scratch, stub);
  assert.equal(exitCode, 0, JSON.stringify(data));
  assert.deepEqual(data.removedFolders, [orphan.dir]);
  assert.equal(existsSync(orphan.dir), false);
  assert.deepEqual(stub.state.deleted, [], 'no entry, so nothing to delete from LUNA');
});

test('clean leaves orphan folders whose names only start with the prefix', async () => {
  const scratch = freshScratch();
  const good = ourName();
  const bad = [
    'LunaToolsScratch-evil',
    'LunaToolsScratch-',
    `${good}-extra`,
    good.replace(/-[0-9a-f]{4}$/, '-ABCD'), // upper-case suffix
    good.replace(/T\d{9}Z/, 'T123456Z'), // timestamp without milliseconds
    'LunaToolsScratch-my-precious-folder',
  ];
  const dirs = bad.map((n) => makeFolder(scratch, n));
  const goodDir = makeFolder(scratch, good);
  const stub = makeStubLuna({ rows: [] });

  const { exitCode, data } = await clean(scratch, stub);
  assert.equal(exitCode, 0, JSON.stringify(data));
  assert.deepEqual(data.removedFolders, [goodDir]);
  assert.equal(data.leftBehind, false, 'they are not ours');
  for (const d of dirs) assert.equal(existsSync(d), true, `${d} must stay`);
  assert.equal(existsSync(goodDir), false);
  for (const n of bad) assert.ok(data.warnings.some((w) => w.includes(n)), `${n} should be reported`);
});

test('clean leaves a folder when LUNA still has an entry of that name, wherever the entry points', async () => {
  const scratch = freshScratch();
  const name = ourName();
  const dir = makeFolder(scratch, name);
  // The entry's path is outside the scratch dir, so clean would never delete this entry itself.
  const elsewhere = join(TMP, 'elsewhere', name, `${name}.luna`);
  const stub = makeStubLuna({ rows: [{ uid: uidOf(7), name, path: elsewhere }] });

  const { exitCode, data } = await clean(scratch, stub);
  assert.equal(exitCode, 0, JSON.stringify(data));
  assert.deepEqual(stub.state.deleted, []);
  assert.deepEqual(data.removedFolders, []);
  assert.equal(existsSync(dir), true);
  assert.ok(data.warnings.some((w) => w.includes(name)));
});

test('clean skips an orphan folder when it cannot ask LUNA about it', async () => {
  const scratch = freshScratch();
  const dir = makeFolder(scratch, ourName());
  const stub = makeStubLuna({ rows: [] });
  const origQuery = stub.luna.workspace.query;
  // The scan for leftover entries works; the per-folder check does not.
  stub.luna.workspace.query = async (q) => {
    if (q.search === 'LunaToolsScratch-') return origQuery(q);
    throw new Error('query failed');
  };

  const { data } = await clean(scratch, stub);
  assert.equal(existsSync(dir), true);
  assert.deepEqual(data.removedFolders, []);
  assert.equal(data.leftBehind, true);
  assert.ok(data.warnings.some((w) => w.includes('could not ask LUNA')));
});

// ---- Sessions that are still open ----

test('clean saves, closes and deletes a luna-tools scratch session that is still open (and LUNA its folder)', async () => {
  const scratch = freshScratch();
  const a = leftover(scratch, { uid: uidOf(8) });
  const stub = makeStubLuna({
    rows: [a.row],
    sessions: [{ name: a.name, packageUid: a.uid, packagePath: rowPathOf(scratch, a.name) }],
  });

  const { exitCode, data } = await clean(scratch, stub);
  assert.equal(exitCode, 0, JSON.stringify(data));
  assert.equal(data.reportOnly, false);
  assert.deepEqual(stub.state.ops, [`save ${a.uid}`, 'close open_0', `delete ${a.uid}`], 'saved, then closed, then deleted');
  assert.deepEqual(data.closedSessions, [{ uid: a.uid, name: a.name }]);
  assert.equal(data.removedSessions.length, 1);
  assert.equal(existsSync(a.dir), false);
  assert.deepEqual(data.removedFolders, []);
  assert.equal(stub.state.sessions.length, 0);
});

test('clean also accepts the package path as the session folder itself (no .luna file name)', async () => {
  const scratch = freshScratch();
  const a = leftover(scratch, { uid: uidOf(9) });
  const stub = makeStubLuna({
    rows: [a.row],
    sessions: [{ name: a.name, packageUid: a.uid, packagePath: a.dir }],
  });

  const { exitCode, data } = await clean(scratch, stub);
  assert.equal(exitCode, 0, JSON.stringify(data));
  assert.equal(data.closedSessions.length, 1);
  assert.equal(existsSync(a.dir), false);
});

test('clean only reports when an open session has this tool\'s name format but its package is outside the scratch dir', async () => {
  const scratch = freshScratch();
  const a = leftover(scratch, { uid: uidOf(10) });
  const name = ourName();
  const stub = makeStubLuna({
    rows: [a.row],
    sessions: [{ name, packageUid: uidOf(11), packagePath: join(TMP, 'somebody', name, `${name}.luna`) }],
  });

  const { exitCode, data } = await clean(scratch, stub);
  assert.equal(exitCode, 1);
  assert.equal(data.reportOnly, true);
  assert.equal(data.foreignOpen, 1);
  assert.deepEqual(stub.state.saved, []);
  assert.deepEqual(stub.state.closed, []);
  assert.deepEqual(stub.state.deleted, []);
  assert.equal(stub.state.sessions.length, 1, 'their session is still open');
  assert.equal(existsSync(a.dir), true, 'and nothing was deleted');
  assert.ok(!JSON.stringify(data).includes(name), 'their session name is not printed');
});

test('clean, report only: leftBehind says whether something of luna-tools is there, or may be', async () => {
  const entry = (name, path) => ({ uid: uidOf(900), name, path });
  const elsewhere = (name) => join(TMP, 'somebody', name, `${name}.luna`);
  for (const [what, left, make] of [
    ['nothing', false, () => ({})],
    ['a folder whose name only starts alike', false, (scratch) => void makeFolder(scratch, 'LunaToolsScratch-mine')],
    ['a folder', true, (scratch) => void makeFolder(scratch, ourName())],
    ['an entry', true, (scratch, name) => ({ rows: [entry(name, rowPathOf(scratch, name))] })],
    ['an entry with another path in the scratch dir', true, (scratch, name) => ({ rows: [entry(name, join(scratch, name, 'other.luna'))] })],
    ['an open session of this scratch dir', true, (scratch, name) => ({ sessions: [{ name, packageUid: 'a', packagePath: rowPathOf(scratch, name) }] })],
    ['an open session of another scratch dir', true, (scratch, name) => ({ sessions: [{ name, packageUid: 'a', packagePath: elsewhere(name) }] })],
    ['an open session whose name cannot be read', true, () => ({ sessions: [{ name: undefined, packageUid: 'a', packagePath: null }] })],
    ['more entries than were asked for', true, () => ({ rows: Array.from({ length: 200 }, () => entry(ourName(), elsewhere('x'))) })],
  ]) {
    const scratch = freshScratch();
    const { rows = [], sessions = [] } = make(scratch, ourName()) ?? {};
    const theirs = { name: 'Private Song', packageUid: uidOf(901), packagePath: elsewhere('Private Song') };
    const stub = makeStubLuna({ rows, sessions: [theirs, ...sessions] });
    const { data } = await clean(scratch, stub);
    assert.equal(data.reportOnly, true);
    assert.equal(data.error.code, 'session_open');
    assert.equal(data.leftBehind, left, what);
    assert.deepEqual(stub.state.ops, []);
  }
});

test('clean: leftBehind when an entry or a folder of a scratch session has to stay, or the list of entries was full', async () => {
  const scratch = freshScratch();
  const name = ourName();
  // A generated name in the scratch dir, but not the path render gives it.
  const odd = makeStubLuna({ rows: [{ uid: uidOf(902), name, path: join(scratch, name, 'other.luna') }] });
  const left = await clean(scratch, odd);
  assert.equal(left.exitCode, 0, JSON.stringify(left.data));
  assert.equal(left.data.leftBehind, true);
  assert.deepEqual(odd.state.ops, []);

  // An entry that cannot be deleted and has no folder; a folder's name that is taken by something else.
  const gone = leftover(scratch, { uid: uidOf(904), folder: false });
  const refused = await clean(scratch, makeStubLuna({ rows: [gone.row], deleteMode: 'throws' }));
  assert.deepEqual([refused.data.error.code, refused.data.leftBehind], ['cleanup_failed', true]);
  const file = join(scratch, ourName());
  writeFileSync(file, 'x');
  const kept = await clean(scratch, makeStubLuna());
  assert.deepEqual([kept.exitCode, kept.data.leftBehind, existsSync(file)], [0, true, true], JSON.stringify(kept.data));
  rmSync(file);

  const full = (length) => makeStubLuna({ rows: Array.from({ length }, () => ({ uid: uidOf(903), name: ourName(), path: '/elsewhere/x.luna' })) });
  assert.equal((await clean(scratch, full(200))).data.leftBehind, true, 'there may be more');
  assert.equal((await clean(scratch, full(199))).data.leftBehind, false, 'all of them are elsewhere');
});

test('clean only reports when an open session sits in the scratch dir but its name is not in this tool\'s format', async () => {
  const scratch = freshScratch();
  const a = leftover(scratch, { uid: uidOf(12) });
  const name = 'LunaToolsScratch-mine';
  const dir = makeFolder(scratch, name);
  const stub = makeStubLuna({
    rows: [a.row],
    sessions: [{ name, packageUid: uidOf(13), packagePath: rowPathOf(scratch, name) }],
  });

  const { exitCode, data } = await clean(scratch, stub);
  assert.equal(exitCode, 1);
  assert.equal(data.reportOnly, true);
  assert.deepEqual(stub.state.saved, []);
  assert.deepEqual(stub.state.closed, []);
  assert.deepEqual(stub.state.deleted, []);
  assert.equal(existsSync(dir), true);
  assert.equal(existsSync(a.dir), true);
});

test('clean only reports when a foreign session is open next to a luna-tools one, and touches neither', async () => {
  const scratch = freshScratch();
  const a = leftover(scratch, { uid: uidOf(14) });
  const stub = makeStubLuna({
    rows: [a.row],
    sessions: [
      { name: a.name, packageUid: a.uid, packagePath: rowPathOf(scratch, a.name) },
      { name: 'Private Song', packageUid: uidOf(15), packagePath: join(TMP, 'songs', 'Private Song', 'Private Song.luna') },
    ],
  });

  const { exitCode, data } = await clean(scratch, stub);
  assert.equal(exitCode, 1);
  assert.equal(data.reportOnly, true);
  assert.equal(data.foreignOpen, 1);
  assert.deepEqual(stub.state.saved, []);
  assert.deepEqual(stub.state.closed, []);
  assert.deepEqual(stub.state.deleted, []);
  assert.equal(existsSync(a.dir), true);
  assert.ok(!JSON.stringify(data).includes('Private Song'));
});

test('clean leaves a session it could not close alone: no delete, and the folder stays', async () => {
  const scratch = freshScratch();
  const a = leftover(scratch, { uid: uidOf(16) });
  const stub = makeStubLuna({
    rows: [a.row],
    sessions: [{ name: a.name, packageUid: a.uid, packagePath: rowPathOf(scratch, a.name) }],
    closeMode: 'stuck',
  });

  const { exitCode, data } = await clean(scratch, stub);
  assert.equal(exitCode, 1);
  assert.equal(data.failed.length, 1);
  assert.equal(data.failed[0].kind, 'open-session');
  assert.equal(data.error.code, 'cleanup_failed');
  assert.equal(data.leftBehind, true);
  assert.deepEqual(stub.state.deleted, [], 'never delete the package of a session that is still open');
  assert.equal(existsSync(a.dir), true);
});

test('clean does not treat a folder as an orphan while a session of that name is open (and listed nowhere)', async () => {
  const scratch = freshScratch();
  const a = leftover(scratch, { uid: uidOf(17) });
  const stub = makeStubLuna({
    rows: [], // the workspace query does not list it
    sessions: [{ name: a.name, packageUid: a.uid, packagePath: rowPathOf(scratch, a.name) }],
    closeMode: 'stuck',
  });

  const { exitCode, data } = await clean(scratch, stub);
  assert.equal(exitCode, 1);
  assert.deepEqual(data.removedFolders, []);
  assert.equal(existsSync(a.dir), true, 'the session is still open, so its folder is in use');
});

// ---- An entry LUNA does not list ----

test('clean closes an open session whose package LUNA does not list, but deletes nothing: no delete, and the folder stays', async () => {
  const scratch = freshScratch();
  const a = leftover(scratch, { uid: uidOf(18) });
  const stub = makeStubLuna({
    rows: [],
    sessions: [{ name: a.name, packageUid: a.uid, packagePath: rowPathOf(scratch, a.name) }],
  });

  const { exitCode, data } = await clean(scratch, stub);
  assert.equal(exitCode, 1, 'leftovers are not a success: ' + JSON.stringify(data));
  assert.deepEqual(data.failed.map((x) => [x.kind, x.name]), [['not_listed', a.name]]);
  assert.equal(data.leftBehind, true);
  assert.deepEqual(stub.state.ops, [`save ${a.uid}`, 'close open_0'], 'saved and closed, and no delete was sent');
  assert.equal(data.closedSessions.length, 1);
  assert.deepEqual(data.removedSessions, []);
  assert.deepEqual(data.removedFolders, [], 'not even as an orphan in the same run');
  assert.equal(existsSync(join(a.dir, 'Audio', 'a.wav')), true, 'the folder stays with its content');
  assert.ok(data.warnings.some((w) => /No workspace entry was found/.test(w) && /nothing was deleted/.test(w)), JSON.stringify(data.warnings));
});

test('deleteScratchPackage without a listed entry deletes nothing, and says so', async () => {
  const scratch = freshScratch();
  const name = ourName();
  const dir = makeFolder(scratch, name);
  const packageUid = uidOf(19);
  // LUNA lists no entry for this package UID; one with the same name is somewhere else.
  const stub = makeStubLuna({ rows: [{ uid: uidOf(20), name, path: rowPathOf(join(TMP, 'somewhere'), name) }] });
  const ref = { name, packageUid };

  const res = await deleteScratchPackage(stub.luna, ref, { scratchDir: scratch, timeoutMs: 300, pollMs: 20 });
  assert.equal(res.deleted, false);
  assert.equal(res.reason, 'not_listed');
  assert.deepEqual(stub.state.ops, [], 'no delete was sent, neither by this UID nor by any other');
  assert.equal(res.folder.removed, false);
  assert.equal(res.folder.code, 'not_listed');
  assert.equal(existsSync(join(dir, `${name}.luna`)), true);
  assert.ok(res.warnings.some((w) => /nothing was deleted/.test(w) && w.includes(dir)), JSON.stringify(res.warnings));
});

test('deleteScratchPackage refuses a scratch session without a package UID before asking LUNA anything', async () => {
  const scratch = freshScratch();
  const name = ourName();
  const dir = makeFolder(scratch, name);
  // An entry whose UID is empty too: without the check, an empty UID would match it.
  const stub = makeStubLuna({ rows: [{ uid: '', name, path: rowPathOf(scratch, name) }] });
  for (const packageUid of ['', undefined, null]) {
    await assert.rejects(
      deleteScratchPackage(stub.luna, { name, packageUid }, { scratchDir: scratch, timeoutMs: 200, pollMs: 20 }),
      (err) => err.code === 'internal',
    );
  }
  assert.equal(stub.state.queries, 0);
  assert.deepEqual(stub.state.ops, []);
  assert.equal(existsSync(dir), true);
});

test('deleteScratchPackage: after a delete that succeeds the folder is already gone, so it removes nothing itself', async () => {
  const scratch = freshScratch();
  const a = leftover(scratch, { uid: uidOf(21) });
  const stub = makeStubLuna({ rows: [a.row] });
  const ref = { name: a.name, packageUid: a.uid };

  const res = await deleteScratchPackage(stub.luna, ref, { scratchDir: scratch, timeoutMs: 300, pollMs: 20 });
  assert.equal(res.deleted, true);
  assert.equal(res.reason, undefined);
  assert.equal(res.folder.removed, false, JSON.stringify(res.folder));
  assert.equal(res.folder.skipped, false);
  assert.equal(existsSync(a.dir), false, 'LUNA removed it');
});

test('deleteScratchPackage removes the folder itself when LUNA left it behind (device.database_error)', async () => {
  const scratch = freshScratch();
  const a = leftover(scratch, { uid: uidOf(26) });
  const stub = makeStubLuna({ rows: [a.row], deleteMode: 'db-error-removes' });

  const res = await deleteScratchPackage(stub.luna, { name: a.name, packageUid: a.uid }, { scratchDir: scratch, timeoutMs: 300, pollMs: 20 });
  assert.equal(res.deleted, true);
  assert.equal(res.databaseError, true);
  assert.equal(res.folder.removed, true, JSON.stringify(res.folder));
  assert.equal(existsSync(a.dir), false);
});

// ---- Closing a scratch session: UID and name are both checked ----

test('closeScratchSession saves and closes only a session whose package UID and name both match', async () => {
  const scratch = freshScratch();
  const name = ourName();
  const packageUid = uidOf(22);
  const mine = { name, packageUid, packagePath: rowPathOf(scratch, name) };

  const opts = { scratchDir: scratch, timeoutMs: 300, pollMs: 20 };

  const ok = makeStubLuna({ sessions: [mine] });
  const res = await closeScratchSession(ok.luna, { name, packageUid }, opts);
  assert.equal(res.wasOpen, true);
  assert.deepEqual(ok.state.ops, [`save ${packageUid}`, 'close open_0'], 'saved, then closed');

  // Same package UID, different name: refuse before saving or closing anything.
  const renamed = makeStubLuna({ sessions: [{ ...mine, name: ourName() }] });
  await assert.rejects(closeScratchSession(renamed.luna, { name, packageUid }, opts), (err) => err.code === 'identity_mismatch');
  assert.deepEqual(renamed.state.ops, []);

  // Not open at all: nothing to do.
  const none = makeStubLuna({ sessions: [] });
  assert.deepEqual(await closeScratchSession(none.luna, { name, packageUid }, opts), { wasOpen: false });

  // Another session is open: refuse (render must never close anything next to somebody's session).
  const crowded = makeStubLuna({
    sessions: [mine, { name: 'Private Song', packageUid: uidOf(23), packagePath: join(TMP, 'p', 'Private Song.luna') }],
  });
  await assert.rejects(closeScratchSession(crowded.luna, { name, packageUid }, opts), (err) => err.code === 'session_open');
  assert.deepEqual(crowded.state.ops, []);
});

test('closeScratchSession refuses, before saving, a session whose package is not <scratch>/<name>, or whose folder is a link', async (t) => {
  const scratch = freshScratch();
  const name = ourName();
  const packageUid = uidOf(24);
  const opts = { scratchDir: scratch, timeoutMs: 300, pollMs: 20 };

  // Package UID and name match, but the package sits one level deeper.
  const nested = makeStubLuna({
    sessions: [{ name, packageUid, packagePath: rowPathOf(join(scratch, 'archive'), name) }],
  });
  await assert.rejects(closeScratchSession(nested.luna, { name, packageUid }, opts), (err) => err.code === 'not_scratch');
  assert.deepEqual(nested.state.ops, []);

  // LUNA reports no package path for it, and no workspace entry either: nothing to check against.
  const unknown = makeStubLuna({ sessions: [{ name, packageUid, packagePath: null }] });
  await assert.rejects(closeScratchSession(unknown.luna, { name, packageUid }, opts), (err) => err.code === 'not_scratch');
  assert.deepEqual(unknown.state.ops, []);

  // The path fits, but <scratch>/<name> on disk is a link to somewhere else.
  const precious = join(TMP, `precious-${packageUid}`);
  makeFolder(precious, 'data');
  if (!tryLinkDir(precious, join(scratch, name))) {
    t.skip('cannot create directory symlinks or junctions here');
    return;
  }
  const linked = makeStubLuna({ sessions: [{ name, packageUid, packagePath: rowPathOf(scratch, name) }] });
  await assert.rejects(closeScratchSession(linked.luna, { name, packageUid }, opts), (err) => err.code === 'not_scratch');
  assert.deepEqual(linked.state.ops, []);
  assert.equal(readFileSync(join(precious, 'data', 'data.luna'), 'utf8'), 'x');
});

// ---- Only exactly what render makes: the name format, <scratch>/<name>, and a real folder ----

test('clean leaves a closed entry alone whose name only starts with the prefix, and its folder', async () => {
  const scratch = freshScratch();
  const name = 'LunaToolsScratch-mine';
  const dir = makeFolder(scratch, name);
  const stub = makeStubLuna({ rows: [{ uid: uidOf(40), name, path: rowPathOf(scratch, name) }] });

  const { exitCode, data } = await clean(scratch, stub);
  assert.equal(exitCode, 0, JSON.stringify(data));
  assert.deepEqual(data.workspaceSessions, []);
  assert.deepEqual(data.failed, []);
  assert.deepEqual(stub.state.ops, []);
  assert.equal(existsSync(join(dir, `${name}.luna`)), true);
  assert.ok(data.warnings.some((w) => w.includes(`Left workspace entry "${name}"`)), JSON.stringify(data.warnings));
});

test('clean neither closes nor deletes a session nested one level deeper in the scratch dir', async () => {
  const scratch = freshScratch();
  const archive = join(scratch, 'archive');
  const name = ourName();
  const dir = makeFolder(archive, name);

  // Closed: the entry is left alone.
  const closed = makeStubLuna({ rows: [{ uid: uidOf(41), name, path: rowPathOf(archive, name) }] });
  const r1 = await clean(scratch, closed);
  assert.equal(r1.exitCode, 0, JSON.stringify(r1.data));
  assert.deepEqual(r1.data.workspaceSessions, []);
  assert.deepEqual(r1.data.failed, []);
  assert.deepEqual(closed.state.ops, []);
  assert.ok(r1.data.warnings.some((w) => w.includes(name)));

  // Open: it is somebody else's session, so clean only reports.
  const open = makeStubLuna({
    rows: [{ uid: uidOf(41), name, path: rowPathOf(archive, name) }],
    sessions: [{ name, packageUid: uidOf(41), packagePath: rowPathOf(archive, name) }],
  });
  const r2 = await clean(scratch, open);
  assert.equal(r2.exitCode, 1);
  assert.equal(r2.data.reportOnly, true);
  assert.deepEqual(open.state.ops, []);
  assert.equal(existsSync(join(dir, `${name}.luna`)), true);
});

test('clean touches nothing whose folder in the scratch dir is a link: no save, no close, no delete', async (t) => {
  const scratch = freshScratch();
  const precious = join(TMP, 'precious-link-case');
  makeFolder(precious, 'data');

  const openName = ourName();
  const closedName = ourName();
  if (!tryLinkDir(precious, join(scratch, openName)) || !tryLinkDir(precious, join(scratch, closedName))) {
    t.skip('cannot create directory symlinks or junctions here');
    return;
  }

  // Open, with the right name and package path: not ours, because its folder is a link.
  const open = makeStubLuna({
    sessions: [{ name: openName, packageUid: uidOf(42), packagePath: rowPathOf(scratch, openName) }],
  });
  const r1 = await clean(scratch, open);
  assert.equal(r1.exitCode, 1);
  assert.equal(r1.data.reportOnly, true);
  assert.deepEqual(open.state.ops, []);

  // Closed entry: deleting it would let LUNA delete what the link leads to, so it is refused and reported.
  const closed = makeStubLuna({ rows: [{ uid: uidOf(43), name: closedName, path: rowPathOf(scratch, closedName) }] });
  const r2 = await clean(scratch, closed);
  assert.equal(r2.exitCode, 1, JSON.stringify(r2.data));
  assert.deepEqual(closed.state.ops, [], 'no delete_session was sent');
  assert.equal(r2.data.failed.length, 1);
  assert.match(r2.data.failed[0].error, /link/);

  assert.equal(lstatSync(join(scratch, closedName)).isSymbolicLink(), true, 'the links stay');
  assert.equal(readFileSync(join(precious, 'data', 'data.luna'), 'utf8'), 'x', 'and so does what they lead to');
});

test('deleteScratchPackage refuses names that only carry the prefix, and entries that are not <scratch>/<name>/<name>.luna', async () => {
  const scratch = freshScratch();
  const opts = { scratchDir: scratch, timeoutMs: 200, pollMs: 20 };

  const mine = 'LunaToolsScratch-mine';
  const mineDir = makeFolder(scratch, mine);
  const s1 = makeStubLuna({ rows: [{ uid: uidOf(44), name: mine, path: rowPathOf(scratch, mine) }] });
  await assert.rejects(
    deleteScratchPackage(s1.luna, { name: mine, packageUid: uidOf(44) }, opts),
    (err) => err.code === 'not_scratch',
  );
  assert.equal(s1.state.queries, 0, 'refused before LUNA was even asked');
  assert.deepEqual(s1.state.ops, []);
  assert.equal(existsSync(mineDir), true);

  const name = ourName();
  const nestedPath = rowPathOf(join(scratch, 'archive'), name);
  const s2 = makeStubLuna({ rows: [{ uid: uidOf(45), name, path: nestedPath }] });
  await assert.rejects(
    deleteScratchPackage(s2.luna, { name, packageUid: uidOf(45) }, opts),
    (err) => err.code === 'not_scratch',
  );
  assert.deepEqual(s2.state.ops, []);
});

test('clean uses the real path of a scratch dir reached through a link, so its own sessions still count as its own', async (t) => {
  const real = freshScratch();
  const link = join(TMP, `scratch-link-${counter}`);
  if (!tryLinkDir(real, link)) {
    t.skip('cannot create directory symlinks or junctions here');
    return;
  }
  // LUNA reports the real path (render hands it the real path; macOS may also resolve /var to /private/var).
  const a = leftover(real, { uid: uidOf(46) });
  const stub = makeStubLuna({
    rows: [a.row],
    sessions: [{ name: a.name, packageUid: a.uid, packagePath: rowPathOf(real, a.name) }],
  });

  const { exitCode, data } = await clean(link, stub);
  assert.equal(exitCode, 0, JSON.stringify(data));
  assert.equal(data.scratchDir, real);
  assert.deepEqual(data.closedSessions.map((s) => s.name), [a.name]);
  assert.equal(data.removedSessions.length, 1);
  assert.equal(existsSync(a.dir), false);
  assert.equal(existsSync(link), true, 'the link to the scratch dir stays');
});

// ---- Another entry with the same name keeps the folder ----

test('scratchNameInUse compares names without case on Windows and macOS, and ignores the given package', async () => {
  const name = ourName();
  const other = { uid: uidOf(47), name: name.toUpperCase(), path: join(TMP, 'x', `${name}.luna`) };
  const stub = makeStubLuna({ rows: [other] });
  assert.equal(await scratchNameInUse(stub.luna, name, { platform: 'win32' }), true);
  assert.equal(await scratchNameInUse(stub.luna, name, { platform: 'darwin' }), true);
  assert.equal(await scratchNameInUse(stub.luna, name, { platform: 'linux' }), false);

  const open = makeStubLuna({ sessions: [{ name: name.toLowerCase(), packageUid: uidOf(48), packagePath: null }] });
  assert.equal(await scratchNameInUse(open.luna, name, { platform: 'win32' }), true);
  assert.equal(await scratchNameInUse(open.luna, name, { platform: 'linux' }), false);

  const self = makeStubLuna({ rows: [{ uid: uidOf(49), name, path: 'x' }] });
  assert.equal(await scratchNameInUse(self.luna, name, { platform: 'linux' }), true);
  assert.equal(await scratchNameInUse(self.luna, name, { exceptUid: uidOf(49), platform: 'linux' }), false);
});

test('scratchNameInUse counts a full page of query results as "in use"', async () => {
  const name = ourName();
  const rows = Array.from({ length: NAME_QUERY_LIMIT + 5 }, (_, i) => ({
    uid: uidOf(1000 + i),
    name: `${name}-copy-${i}`,
    path: join(TMP, 'elsewhere', `${i}.luna`),
  }));
  const stub = makeStubLuna({ rows });
  assert.equal(await scratchNameInUse(stub.luna, name, { platform: 'linux' }), true);
  const fewer = makeStubLuna({ rows: rows.slice(0, NAME_QUERY_LIMIT - 1) });
  assert.equal(await scratchNameInUse(fewer.luna, name, { platform: 'linux' }), false);
});

test('clean keeps an orphan folder when the name query comes back full', async () => {
  const scratch = freshScratch();
  const name = ourName();
  const dir = makeFolder(scratch, name);
  const rows = Array.from({ length: NAME_QUERY_LIMIT + 5 }, (_, i) => ({
    uid: uidOf(2000 + i),
    name: `${name}-copy-${i}`,
    path: join(TMP, 'elsewhere', `${i}.luna`),
  }));
  const stub = makeStubLuna({ rows });

  const { exitCode, data } = await clean(scratch, stub);
  assert.equal(exitCode, 0, JSON.stringify(data));
  assert.deepEqual(data.removedFolders, []);
  assert.equal(existsSync(join(dir, `${name}.luna`)), true);
  assert.ok(data.warnings.some((w) => w.includes(dir)));
});

test(
  'clean keeps an orphan folder when LUNA has an entry whose name differs only in case',
  { skip: !['win32', 'darwin'].includes(process.platform) && 'names differ by case only on case-insensitive file systems' },
  async () => {
    const scratch = freshScratch();
    const name = ourName();
    const dir = makeFolder(scratch, name);
    const stub = makeStubLuna({ rows: [{ uid: uidOf(50), name: name.toLowerCase(), path: join(TMP, 'e', `${name}.luna`) }] });

    const { exitCode, data } = await clean(scratch, stub);
    assert.equal(exitCode, 0, JSON.stringify(data));
    assert.deepEqual(data.removedFolders, []);
    assert.equal(existsSync(join(dir, `${name}.luna`)), true);
  },
);

test('deleteScratchPackage sends no delete while another entry carries the same name', async () => {
  const scratch = freshScratch();
  const a = leftover(scratch, { uid: uidOf(51) });
  // Same name, another package: LUNA would remove the folder both entries point to.
  const twin = { uid: uidOf(52), name: a.name, path: rowPathOf(scratch, a.name) };
  const stub = makeStubLuna({ rows: [a.row, twin] });
  const ref = { name: a.name, packageUid: a.uid, path: a.row.path };

  await assert.rejects(
    deleteScratchPackage(stub.luna, ref, { scratchDir: scratch, timeoutMs: 200, pollMs: 20 }),
    (err) => err.code === 'name_in_use',
  );
  assert.deepEqual(stub.state.ops, []);
  assert.equal(existsSync(a.dir), true);
});

test(
  'deleteScratchPackage sends no delete while another entry carries the same name in another case',
  { skip: !['win32', 'darwin'].includes(process.platform) && 'names differ by case only on case-insensitive file systems' },
  async () => {
    const scratch = freshScratch();
    const a = leftover(scratch, { uid: uidOf(53) });
    const twin = { uid: uidOf(54), name: a.name.toLowerCase(), path: join(TMP, 'e2', `${a.name}.luna`) };
    const stub = makeStubLuna({ rows: [a.row, twin] });

    await assert.rejects(
      deleteScratchPackage(stub.luna, { name: a.name, packageUid: a.uid }, { scratchDir: scratch, timeoutMs: 200, pollMs: 20 }),
      (err) => err.code === 'name_in_use',
    );
    assert.deepEqual(stub.state.ops, []);
    assert.equal(existsSync(a.dir), true);
  },
);

test('deleteScratchPackage keeps the folder, and says so, when another entry of that name shows up after its own delete', async () => {
  const scratch = freshScratch();
  const a = leftover(scratch, { uid: uidOf(55) });
  const stub = makeStubLuna({
    rows: [a.row],
    deleteMode: 'db-error-removes', // LUNA left the folder on disk
    rowAppearsAfterDelete: { uid: uidOf(56), name: a.name, path: rowPathOf(scratch, a.name) },
  });

  const res = await deleteScratchPackage(stub.luna, { name: a.name, packageUid: a.uid }, { scratchDir: scratch, timeoutMs: 300, pollMs: 20 });
  assert.equal(res.deleted, true);
  assert.equal(res.folder.removed, false);
  assert.equal(res.folder.code, 'name_in_use');
  assert.ok(res.warnings.some((w) => w.includes('Left folder on disk')));
  assert.equal(existsSync(join(a.dir, `${a.name}.luna`)), true);
});

// ---- A lost connection: exit code 3, and nothing more is done ----

test('deleteScratchPackage passes a lost connection on as it is, not as delete_failed', async () => {
  const scratch = freshScratch();
  const a = leftover(scratch, { uid: uidOf(57) });
  const stub = makeStubLuna({ rows: [a.row] });
  stub.luna.sessions.deletePackage = async () => {
    throw connectionLost();
  };
  await assert.rejects(
    deleteScratchPackage(stub.luna, { name: a.name, packageUid: a.uid }, { scratchDir: scratch, timeoutMs: 200, pollMs: 20 }),
    (err) => err.code === 'disconnected' && exitCodeOf(err) === 3,
  );

  // Any error while LUNA reports the connection gone counts as a lost connection.
  const b = leftover(scratch, { uid: uidOf(58) });
  const stub2 = makeStubLuna({ rows: [b.row] });
  stub2.luna.sessions.deletePackage = async () => {
    stub2.drop();
    throw new Error('socket closed');
  };
  await assert.rejects(
    deleteScratchPackage(stub2.luna, { name: b.name, packageUid: b.uid }, { scratchDir: scratch, timeoutMs: 200, pollMs: 20 }),
    (err) => err instanceof ToolError && err.code === 'disconnected' && exitCodeOf(err) === 3,
  );
  assert.equal(existsSync(a.dir), true);
  assert.equal(existsSync(b.dir), true);
});

test('isDisconnect: the error code, or the connection status', () => {
  const up = { status: { value: 'connected' } };
  const down = { status: { value: 'disconnected' } };
  assert.equal(isDisconnect(connectionLost(), up), true);
  assert.equal(isDisconnect(new Error('x'), down), true);
  assert.equal(isDisconnect(new Error('x'), up), false);
  assert.equal(isDisconnect(Object.assign(new Error('x'), { code: 'device.database_error' }), up), false);
});

/**
 * A stub where the given step loses the connection. The error reaches clean before LUNA's
 * status changes, so only clean's own check can see it.
 */
function lossAt(step, scratch) {
  const a = leftover(scratch, { uid: uidOf(60) });
  const b = leftover(scratch, { uid: uidOf(61) });
  const orphans = [makeFolder(scratch, ourName()), makeFolder(scratch, ourName())];
  const stub = makeStubLuna({
    rows: [a.row, b.row],
    sessions: step === 'close' ? [{ name: a.name, packageUid: a.uid, packagePath: rowPathOf(scratch, a.name) }] : [],
  });
  stub.callsAfterLoss = 0;
  let lost = false;
  const count = () => {
    if (lost) stub.callsAfterLoss += 1;
  };
  const query = stub.luna.workspace.query;
  stub.luna.workspace.query = async (q) => {
    count();
    // The orphan step asks about each folder by its name.
    if (step === 'orphan' && q.search !== 'LunaToolsScratch-' && !q.search.startsWith(a.name) && !q.search.startsWith(b.name)) {
      lost = true;
      throw connectionLost();
    }
    return query(q);
  };
  const close = stub.luna.sessions.close;
  stub.luna.sessions.close = async (uid) => {
    count();
    if (step === 'close') {
      lost = true;
      throw connectionLost();
    }
    return close(uid);
  };
  const del = stub.luna.sessions.deletePackage;
  stub.luna.sessions.deletePackage = async (uid) => {
    count();
    if (step === 'delete') {
      lost = true;
      throw connectionLost();
    }
    return del(uid);
  };
  return { stub, a, b, orphans };
}

for (const step of ['close', 'delete', 'orphan']) {
  test(`clean stops at once with exit code 3 when the connection is lost (${step} step)`, async () => {
    const scratch = freshScratch();
    const { stub, a, b, orphans } = lossAt(step, scratch);

    const { exitCode, json } = await cliClean(scratch, stub);
    assert.equal(exitCode, 3, JSON.stringify(json));
    assert.equal(json.code, 'disconnected');
    assert.equal(stub.callsAfterLoss, 0, 'nothing more was asked of LUNA');
    if (step !== 'orphan') {
      assert.equal(existsSync(a.dir), true);
      assert.equal(existsSync(b.dir), true);
    }
    for (const o of orphans) assert.equal(existsSync(o), true, 'no orphan folder was removed after the loss');
  });
}

// ---- The last step (orphan folders): nothing is removed after an interrupt or a lost
// connection, and the run never ends as a success ----

const sigint = () => new ToolError('interrupted', 'Interrupted by SIGINT.', 130);

/** One orphan folder, and a stub where `onNameQuery()` runs once LUNA has answered the question about its name. */
function orphanCase(onNameQuery) {
  const scratch = freshScratch();
  const orphan = makeFolder(scratch, ourName());
  const stub = makeStubLuna({ rows: [] });
  const query = stub.luna.workspace.query;
  stub.luna.workspace.query = async (q) => {
    const rows = await query(q);
    if (q.search !== 'LunaToolsScratch-') onNameQuery(stub);
    return rows;
  };
  return { scratch, orphan, stub };
}

for (const [what, code] of [['a lost connection', 3], ['an interrupt', 130]]) {
  test(`clean removes nothing more after ${what} right after LUNA answered about an orphan folder (exit code ${code})`, async () => {
    const interrupt = new AbortController();
    const { scratch, orphan, stub } = orphanCase((s) => {
      if (code === 3) s.drop();
      else interrupt.abort(sigint());
    });

    const { exitCode, json } = await cliClean(scratch, stub, { signal: interrupt.signal });
    assert.equal(exitCode, code, JSON.stringify(json));
    assert.equal(json.ok, false);
    assert.equal(existsSync(join(orphan, 'Audio', 'a.wav')), true, 'the orphan folder was not removed');
  });
}

test('clean removes no orphan folder when the connection was lost during the focus lookup of its name check', async () => {
  // The last thing the name check asks is which session has the focus.
  let asked = false;
  const { scratch, orphan, stub } = orphanCase(() => {
    asked = true;
  });
  const get = stub.luna.raw.get;
  stub.luna.raw.get = async (...args) => {
    if (asked) stub.drop();
    return get(...args);
  };

  const { exitCode, json } = await cliClean(scratch, stub);
  assert.equal(exitCode, 3, JSON.stringify(json));
  assert.equal(existsSync(join(orphan, 'Audio', 'a.wav')), true);
});

test('clean removes no orphan folder when the focus lookup fails with a lost connection before LUNA\'s status changes', async () => {
  let asked = false;
  const { scratch, orphan, stub } = orphanCase(() => {
    asked = true;
  });
  const get = stub.luna.raw.get;
  stub.luna.raw.get = async (...args) => {
    if (asked) throw connectionLost(); // the status still says "connected"
    return get(...args);
  };

  const { exitCode, json } = await cliClean(scratch, stub);
  assert.equal(exitCode, 3, JSON.stringify(json));
  assert.equal(json.code, 'disconnected');
  assert.equal(existsSync(join(orphan, 'Audio', 'a.wav')), true);
});

test('clean removes no orphan folder when LUNA\'s status says the connection is gone, even if no change was announced', async () => {
  let asked = false;
  const { scratch, orphan, stub } = orphanCase(() => {
    asked = true;
  });
  const get = stub.luna.raw.get;
  stub.luna.raw.get = async (...args) => {
    const answer = await get(...args);
    if (asked) stub.luna.status.value = 'disconnected'; // no listener is told, so clean's signal stays quiet
    return answer;
  };

  const { exitCode, json } = await cliClean(scratch, stub);
  assert.equal(exitCode, 3, JSON.stringify(json));
  assert.equal(json.code, 'disconnected');
  assert.equal(existsSync(join(orphan, 'Audio', 'a.wav')), true);
});

// The question about the last orphan fails for another reason after the interrupt or the lost
// connection, so the loop only warns and ends: the check after the loop must still catch it.
test('clean reports an interrupt that came while it asked about its last orphan folder (exit code 130), not success', async () => {
  const scratch = freshScratch();
  const orphan = makeFolder(scratch, ourName());
  const stub = makeStubLuna({ rows: [] });
  const interrupt = new AbortController();
  const query = stub.luna.workspace.query;
  stub.luna.workspace.query = async (q) => {
    if (q.search === 'LunaToolsScratch-') return query(q);
    interrupt.abort(sigint());
    throw new Error('query failed');
  };

  const { exitCode, json } = await cliClean(scratch, stub, { signal: interrupt.signal });
  assert.equal(exitCode, 130, JSON.stringify(json));
  assert.equal(json.code, 'interrupted');
  assert.equal(existsSync(join(orphan, 'Audio', 'a.wav')), true);
});

test('clean reports a connection that was lost and came back while it asked about its last orphan folder (exit code 3), not success', async () => {
  const { scratch, orphan, stub } = orphanCase((s) => {
    // Lost, and back again (the SDK reconnects on its own), but LUNA is not ready yet.
    s.drop();
    s.reconnect();
    s.luna.sessions.ready = async () => {
      throw Object.assign(new Error('LUNA is not ready'), { code: 'uasrv.timeout' });
    };
  });

  const { exitCode, json } = await cliClean(scratch, stub);
  assert.equal(exitCode, 3, JSON.stringify(json));
  assert.equal(json.code, 'disconnected');
  assert.equal(existsSync(join(orphan, 'Audio', 'a.wav')), true);
});

test('the stand-in for LUNA fails every request after drop(), as the SDK does, until it reconnects', async () => {
  const name = ourName();
  const path = join(TMP, 'nowhere', name, `${name}.luna`);
  const stub = makeStubLuna({
    rows: [{ uid: uidOf(70), name, path }],
    sessions: [{ name, packageUid: uidOf(70), packagePath: path }],
  });
  const session = stub.state.sessions[0];
  const requests = {
    query: () => stub.luna.workspace.query({ search: name }),
    ready: () => stub.luna.sessions.ready(),
    reloadList: () => stub.luna.sessions.reloadList(),
    get: () => stub.luna.raw.get('/sessions/focused_session'),
    load: () => session.load(),
    sessionReady: () => session.ready(),
    save: () => session.save(),
    stop: () => session.transport.stop(),
    musicalReady: () => session.musical.ready(),
    close: () => stub.luna.sessions.close(session.uid),
    deletePackage: () => stub.luna.sessions.deletePackage(uidOf(70)),
  };
  stub.drop();
  for (const [what, request] of Object.entries(requests)) {
    await assert.rejects(request(), (err) => err.code === 'disconnected', what);
  }
  assert.deepEqual(stub.state.ops, [], 'nothing happened');
  stub.reconnect();
  assert.equal((await stub.luna.workspace.query({ search: name })).length, 1);
});

// ---- An open session whose name cannot be read keeps every folder ----

test('scratchNameInUse counts a name as in use while an open session\'s name cannot be read', async () => {
  const name = ourName();
  const path = join(TMP, 'x', `${name}.luna`);
  const inUse = async (session) => scratchNameInUse(makeStubLuna({ sessions: [session] }).luna, name, { platform: 'linux' });
  // Loading the session failed: the name it still shows may be stale.
  assert.equal(await inUse({ name: 'Private Song', packageUid: uidOf(71), packagePath: path, loadFails: true }), true);
  // It shows no name at all.
  assert.equal(await inUse({ name: undefined, packageUid: uidOf(72), packagePath: path }), true);
  // A name that can be read and differs does not count, and neither does one of LUNA's background sessions.
  assert.equal(await inUse({ name: 'Private Song', packageUid: uidOf(73), packagePath: path }), false);
  assert.equal(await inUse({ name: undefined, packageUid: uidOf(74), packagePath: null, type: 'device_mixer' }), false);
});

test('clean keeps the folder of a session it could not close once that session can no longer be read', async () => {
  const scratch = freshScratch();
  const a = leftover(scratch, { uid: uidOf(75) });
  const stub = makeStubLuna({
    rows: [], // LUNA does not list it
    sessions: [{ name: a.name, packageUid: a.uid, packagePath: rowPathOf(scratch, a.name) }],
    closeMode: 'stuck',
  });
  // Once clean has asked LUNA to close it, loading the session fails, and its name is gone.
  const close = stub.luna.sessions.close;
  stub.luna.sessions.close = async (uid) => {
    await close(uid);
    const s = stub.state.sessions[0];
    s.name.value = undefined;
    s.load = async () => {
      throw new Error('load failed');
    };
  };

  const { exitCode, data } = await clean(scratch, stub);
  assert.equal(exitCode, 1, JSON.stringify(data));
  assert.equal(data.failed[0]?.kind, 'open-session');
  assert.deepEqual(data.removedFolders, []);
  assert.equal(existsSync(join(a.dir, `${a.name}.luna`)), true, 'the session may still be open, so its folder stays');
});

test(
  'clean leaves a folder it cannot inspect, and says so',
  { skip: (process.platform === 'win32' || process.getuid?.() === 0) && 'needs POSIX permissions, as a user other than root' },
  async (t) => {
    const scratch = freshScratch();
    const dir = makeFolder(scratch, ourName());
    const stub = makeStubLuna({ rows: [] });
    // The names in the scratch dir can be listed, but nothing in it can be looked at.
    chmodSync(scratch, 0o444);
    t.after(() => chmodSync(scratch, 0o755));
    const { exitCode, data } = await clean(scratch, stub);
    chmodSync(scratch, 0o755);

    assert.equal(exitCode, 0, JSON.stringify(data));
    assert.deepEqual(data.removedFolders, []);
    assert.equal(data.leftBehind, true);
    assert.ok(data.warnings.some((w) => w.includes(dir) && /EACCES|permission/i.test(w)), JSON.stringify(data.warnings));
    assert.equal(existsSync(join(dir, 'Audio', 'a.wav')), true);
  },
);

// ---- A lost connection is never taken for a session that cannot be read ----

test('openSessions passes a lost connection on; other failures to read a session still count as unreadable', async () => {
  const name = ourName();
  const session = { name, packageUid: uidOf(90), packagePath: join(TMP, 'x', `${name}.luna`) };
  const plain = () => new Error('not now');
  const focusUid = 'f'.repeat(32);
  /** A stub whose session load, focus lookup or focused-session lookup fails with `error`. */
  const failing = (where, error) => {
    const stub = makeStubLuna({ sessions: [session] });
    if (where === 'load') {
      stub.state.sessions[0].load = async () => {
        throw error();
      };
    } else {
      stub.luna.raw.get = async (path) => {
        if (path === '/sessions/focused_session') {
          if (where === 'focus') throw error();
          return focusUid;
        }
        throw error(); // the focused session itself
      };
    }
    return stub.luna;
  };
  for (const where of ['load', 'focus', 'focused session']) {
    await assert.rejects(openSessions(failing(where, connectionLost), null), (err) => err.code === 'disconnected', where);
    const open = await openSessions(failing(where, plain), null);
    assert.equal(open.unreadable, where === 'load' ? 1 : 0, where);
  }
});

test('deleteScratchPackage removes no folder when the connection is lost during its last name check (review case A)', async () => {
  const scratch = freshScratch();
  const a = leftover(scratch, { uid: uidOf(91) });
  const stub = makeStubLuna({ rows: [a.row], deleteMode: 'db-error-removes' }); // LUNA leaves the folder
  let deleted = false;
  const del = stub.luna.sessions.deletePackage;
  stub.luna.sessions.deletePackage = async (uid) => {
    deleted = true;
    return del(uid);
  };
  const get = stub.luna.raw.get;
  stub.luna.raw.get = async (...args) => {
    if (deleted) stub.drop();
    return get(...args);
  };

  await assert.rejects(
    deleteScratchPackage(stub.luna, { name: a.name, packageUid: a.uid }, { scratchDir: scratch, timeoutMs: 300, pollMs: 20 }),
    (err) => err.code === 'disconnected' && exitCodeOf(err) === 3,
  );
  assert.equal(existsSync(join(a.dir, 'Audio', 'a.wav')), true);
});

test('deleteScratchPackage removes no folder once LUNA\'s status says the connection is gone, even if its name check came back', async () => {
  const scratch = freshScratch();
  const a = leftover(scratch, { uid: uidOf(92) });
  const stub = makeStubLuna({ rows: [a.row], deleteMode: 'db-error-removes' });
  let deleted = false;
  const del = stub.luna.sessions.deletePackage;
  stub.luna.sessions.deletePackage = async (uid) => {
    deleted = true;
    return del(uid);
  };
  const get = stub.luna.raw.get;
  stub.luna.raw.get = async (...args) => {
    const answer = await get(...args);
    if (deleted) stub.luna.status.value = 'disconnected'; // nobody is told
    return answer;
  };

  await assert.rejects(
    deleteScratchPackage(stub.luna, { name: a.name, packageUid: a.uid }, { scratchDir: scratch, timeoutMs: 300, pollMs: 20 }),
    (err) => err.code === 'disconnected' && exitCodeOf(err) === 3,
  );
  assert.equal(existsSync(join(a.dir, 'Audio', 'a.wav')), true);
});

// ---- An open session LUNA reports only as the focused one ----

test('scratchNameInUse counts a name as in use while LUNA reports an open session only as the focused one', async () => {
  const name = ourName();
  const focusUid = 'f'.repeat(32);
  const withFocus = (node, sessions = []) => {
    const stub = makeStubLuna({ sessions });
    stub.luna.raw.get = async (path) => (path === '/sessions/focused_session' ? focusUid : node);
    return stub.luna;
  };
  // Open, not in the session list: its name is unknown.
  assert.equal(await scratchNameInUse(withFocus({ properties: { name } }), name, { platform: 'linux' }), true);
  assert.equal(await scratchNameInUse(withFocus({ properties: { name: 'Private Song' } }), name, { platform: 'linux' }), true);
  // Nothing there, or the focused session is one from the list (whose name can be read).
  assert.equal(await scratchNameInUse(withFocus({ properties: {} }), name, { platform: 'linux' }), false);
  const listed = withFocus({ properties: { name } }, [{ uid: focusUid, name: 'Private Song', packageUid: uidOf(93), packagePath: null }]);
  assert.equal(await scratchNameInUse(listed, name, { platform: 'linux' }), false);
});

test('deleteScratchPackage sends no delete while LUNA reports an open session only as the focused one', async () => {
  const scratch = freshScratch();
  const a = leftover(scratch, { uid: uidOf(94) });
  const stub = makeStubLuna({ rows: [a.row] });
  stub.luna.raw.get = async (path) => (path === '/sessions/focused_session' ? 'f'.repeat(32) : { properties: { name: a.name } });

  await assert.rejects(
    deleteScratchPackage(stub.luna, { name: a.name, packageUid: a.uid }, { scratchDir: scratch, timeoutMs: 200, pollMs: 20 }),
    (err) => err.code === 'name_in_use',
  );
  assert.deepEqual(stub.state.ops, []);
  assert.equal(existsSync(a.dir), true);
});

test('openSessions: the focused session is not somebody else\'s when it has the UID of our own', async () => {
  const stub = makeStubLuna();
  stub.luna.raw.get = async (path) => (path === '/sessions/focused_session' ? 'f'.repeat(32) : { properties: { name: 'x' } });
  assert.equal((await openSessions(stub.luna, uidOf(95), 'f'.repeat(32))).foreign, 0);
  assert.equal((await openSessions(stub.luna, uidOf(95), 'e'.repeat(32))).foreign, 1);
});

// ---- Interrupts while clean closes and deletes (steps 1 and 2) ----

const sleepMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Make the `n`th call of `obj[method]` slow: LUNA answers it only after 3 s, and the user
 * interrupts 50 ms into the wait.
 */
function slowAt(obj, method, n, interrupt) {
  const orig = obj[method];
  let calls = 0;
  obj[method] = async (...args) => {
    calls += 1;
    if (calls === n) {
      setTimeout(() => interrupt.abort(sigint()), 50);
      await sleepMs(3000);
    }
    return orig(...args);
  };
}

/** Run clean through the CLI (LUNA's default time limits) and time it. */
async function timedClean(scratch, stub, interrupt) {
  const t0 = Date.now();
  const res = await cliClean(scratch, stub, { signal: interrupt.signal });
  return { ...res, ms: Date.now() - t0 };
}

/** An open scratch session of this tool, listed in the workspace. */
function openLeftover(scratch, uid, extra = {}) {
  const a = leftover(scratch, { uid });
  const stub = makeStubLuna({
    rows: [a.row],
    sessions: [{ name: a.name, packageUid: a.uid, packagePath: rowPathOf(scratch, a.name) }],
    ...extra,
  });
  return { a, stub };
}

test('step 1: an interrupt while clean waits for LUNA to find the session to close ends it at once; nothing is saved', { timeout: 20_000 }, async () => {
  const scratch = freshScratch();
  const { a, stub } = openLeftover(scratch, uidOf(100));
  const interrupt = new AbortController();
  slowAt(stub.luna.sessions, 'reloadList', 2, interrupt); // 1: the scan, 2: finding the session to close

  const { exitCode, json, ms } = await timedClean(scratch, stub, interrupt);
  assert.equal(exitCode, 130, JSON.stringify(json));
  assert.ok(ms < 1500, `took ${ms} ms`);
  assert.deepEqual(stub.state.ops, []);
  assert.equal(existsSync(a.dir), true);
});

test('closeScratchSession: an interrupt while it waits for the workspace entry ends it at once; nothing is saved', { timeout: 20_000 }, async () => {
  const scratch = freshScratch();
  const a = leftover(scratch, { uid: uidOf(101) });
  // The session reports no package path, so the path comes from its workspace entry.
  const stub = makeStubLuna({ rows: [a.row], sessions: [{ name: a.name, packageUid: a.uid, packagePath: null }] });
  const interrupt = new AbortController();
  slowAt(stub.luna.workspace, 'query', 1, interrupt);

  const t0 = Date.now();
  await assert.rejects(
    closeScratchSession(stub.luna, { name: a.name, packageUid: a.uid }, { scratchDir: scratch, allowOthers: true, signal: interrupt.signal }),
    (err) => err.code === 'interrupted',
  );
  assert.ok(Date.now() - t0 < 1500, `took ${Date.now() - t0} ms`);
  assert.deepEqual(stub.state.ops, []);
});

test('step 1: an interrupt while the session\'s playback is stopped means it is not saved or closed', async () => {
  const scratch = freshScratch();
  const { a, stub } = openLeftover(scratch, uidOf(102));
  const interrupt = new AbortController();
  stub.state.sessions[0].transport.stop = async () => {
    interrupt.abort(sigint());
  };

  const { exitCode, json } = await timedClean(scratch, stub, interrupt);
  assert.equal(exitCode, 130, JSON.stringify(json));
  assert.deepEqual(stub.state.ops, []);
  assert.equal(existsSync(a.dir), true);
});

test('step 1: an interrupt while the session is saved means it is not closed', async () => {
  const scratch = freshScratch();
  const { a, stub } = openLeftover(scratch, uidOf(103));
  const interrupt = new AbortController();
  const save = stub.state.sessions[0].save;
  stub.state.sessions[0].save = async () => {
    await save();
    interrupt.abort(sigint());
  };

  const { exitCode, json } = await timedClean(scratch, stub, interrupt);
  assert.equal(exitCode, 130, JSON.stringify(json));
  assert.deepEqual(stub.state.ops, [`save ${a.uid}`]);
  assert.equal(existsSync(a.dir), true);
});

for (const [what, obj, method, ops] of [
  ['stops the playback', (stub) => stub.state.sessions[0].transport, 'stop', () => []],
  ['saves the session', (stub) => stub.state.sessions[0], 'save', () => []],
  ['closes the session', (stub) => stub.luna.sessions, 'close', (a) => [`save ${a.uid}`]],
  ['deletes the entry', (stub) => stub.luna.sessions, 'deletePackage', (a) => [`save ${a.uid}`, 'close open_0']],
]) {
  test(`an interrupt while LUNA ${what} ends clean at once, and nothing more is sent`, { timeout: 20_000 }, async () => {
    const scratch = freshScratch();
    const { a, stub } = openLeftover(scratch, uidOf(108));
    const interrupt = new AbortController();
    slowAt(obj(stub), method, 1, interrupt);

    const { exitCode, json, ms } = await timedClean(scratch, stub, interrupt);
    assert.equal(exitCode, 130, JSON.stringify(json));
    assert.ok(ms < 1500, `took ${ms} ms`);
    assert.deepEqual(stub.state.ops, ops(a), 'what LUNA is doing itself comes on top, later');
  });
}

test('step 1: an interrupt while clean waits for the session to close ends it at once; nothing is deleted', { timeout: 30_000 }, async () => {
  const scratch = freshScratch();
  const { a, stub } = openLeftover(scratch, uidOf(104), { closeMode: 'stuck' });
  const interrupt = new AbortController();
  const close = stub.luna.sessions.close;
  stub.luna.sessions.close = async (uid) => {
    await close(uid);
    setTimeout(() => interrupt.abort(sigint()), 50);
  };

  const { exitCode, json, ms } = await timedClean(scratch, stub, interrupt);
  assert.equal(exitCode, 130, JSON.stringify(json));
  assert.ok(ms < 1500, `took ${ms} ms (the close wait is 15 s)`);
  assert.deepEqual(stub.state.ops, [`save ${a.uid}`, 'close open_0']);
  assert.equal(existsSync(a.dir), true);
});

for (const [what, method, n, obj] of [
  ['the workspace entry', 'query', 2, (stub) => stub.luna.workspace], // 1: the scan, 2: the entry
  ['the name check', 'reloadList', 2, (stub) => stub.luna.sessions], // 1: the scan, 2: the name check
]) {
  test(`step 2: an interrupt while clean waits for ${what} ends it at once; nothing is deleted`, { timeout: 20_000 }, async () => {
    const scratch = freshScratch();
    const a = leftover(scratch, { uid: uidOf(105) });
    const stub = makeStubLuna({ rows: [a.row] });
    const interrupt = new AbortController();
    slowAt(obj(stub), method, n, interrupt);

    const { exitCode, json, ms } = await timedClean(scratch, stub, interrupt);
    assert.equal(exitCode, 130, JSON.stringify(json));
    assert.ok(ms < 1500, `took ${ms} ms`);
    assert.deepEqual(stub.state.ops, []);
    assert.equal(existsSync(a.dir), true);
  });
}

test('step 2: an interrupt while clean waits for a deleted entry to go ends it at once; its folder stays', { timeout: 30_000 }, async () => {
  const scratch = freshScratch();
  const a = leftover(scratch, { uid: uidOf(106) });
  const stub = makeStubLuna({ rows: [a.row], deleteMode: 'db-error-sticky' }); // the entry never goes
  const interrupt = new AbortController();
  const del = stub.luna.sessions.deletePackage;
  stub.luna.sessions.deletePackage = async (uid) => {
    setTimeout(() => interrupt.abort(sigint()), 50);
    return del(uid);
  };

  const { exitCode, json, ms } = await timedClean(scratch, stub, interrupt);
  assert.equal(exitCode, 130, JSON.stringify(json));
  assert.ok(ms < 1500, `took ${ms} ms (the delete wait is 15 s)`);
  assert.equal(existsSync(join(a.dir, 'Audio', 'a.wav')), true);
});

test('step 2: an interrupt while clean asks about the name before removing a folder LUNA left ends it at once; the folder stays', { timeout: 20_000 }, async () => {
  const scratch = freshScratch();
  const a = leftover(scratch, { uid: uidOf(107) });
  const stub = makeStubLuna({ rows: [a.row], deleteMode: 'db-error-removes' }); // LUNA leaves the folder
  const interrupt = new AbortController();
  slowAt(stub.luna.sessions, 'reloadList', 3, interrupt); // 1: the scan, 2: before the delete, 3: after it

  const { exitCode, json, ms } = await timedClean(scratch, stub, interrupt);
  assert.equal(exitCode, 130, JSON.stringify(json));
  assert.ok(ms < 1500, `took ${ms} ms`);
  assert.deepEqual(stub.state.ops, [`delete ${a.uid}`]);
  assert.equal(existsSync(join(a.dir, 'Audio', 'a.wav')), true);
});

/**
 * An interrupt that lands after LUNA's last answer and before the next step. From `fire()` on,
 * the signal says it is aborted, but only to an explicit check: it sends no 'abort' event, which
 * would end a wait that is still running. This is the moment the checks before each step are for.
 */
function lateInterrupt() {
  const signal = {
    aborted: false,
    reason: undefined,
    addEventListener() {},
    removeEventListener() {},
    throwIfAborted() {
      if (this.aborted) throw this.reason;
    },
  };
  return {
    signal,
    fire: () => {
      signal.aborted = true;
      signal.reason = sigint();
    },
  };
}

test('deleteScratchPackage sends no delete after an interrupt that came once its name check had answered', async () => {
  const scratch = freshScratch();
  const a = leftover(scratch, { uid: uidOf(108) });
  const stub = makeStubLuna({ rows: [a.row] });
  const late = lateInterrupt();
  const get = stub.luna.raw.get;
  stub.luna.raw.get = async (...args) => {
    const answer = await get(...args);
    late.fire(); // the focus lookup is the name check's last question
    return answer;
  };

  await assert.rejects(
    deleteScratchPackage(stub.luna, { name: a.name, packageUid: a.uid }, { scratchDir: scratch, timeoutMs: 200, pollMs: 20, signal: late.signal }),
    (err) => err.code === 'interrupted',
  );
  assert.deepEqual(stub.state.ops, []);
  assert.equal(existsSync(a.dir), true);
});

test('deleteScratchPackage removes no folder after an interrupt that came once its last name check had answered', async () => {
  const scratch = freshScratch();
  const a = leftover(scratch, { uid: uidOf(109) });
  const stub = makeStubLuna({ rows: [a.row], deleteMode: 'db-error-removes' }); // LUNA leaves the folder
  const late = lateInterrupt();
  let deleted = false;
  const del = stub.luna.sessions.deletePackage;
  stub.luna.sessions.deletePackage = async (uid) => {
    deleted = true;
    return del(uid);
  };
  const get = stub.luna.raw.get;
  stub.luna.raw.get = async (...args) => {
    const answer = await get(...args);
    if (deleted) late.fire();
    return answer;
  };

  await assert.rejects(
    deleteScratchPackage(stub.luna, { name: a.name, packageUid: a.uid }, { scratchDir: scratch, timeoutMs: 300, pollMs: 20, signal: late.signal }),
    (err) => err.code === 'interrupted',
  );
  assert.deepEqual(stub.state.ops, [`delete ${a.uid}`]);
  assert.equal(existsSync(join(a.dir, 'Audio', 'a.wav')), true);
});

// ---- Interrupts while clean looks for leftovers ----

for (const step of ['the open sessions', 'the workspace entries']) {
  test(`an interrupt while clean waits for LUNA to list ${step} ends it at once, with exit code 130`, { timeout: 10_000 }, async () => {
    const scratch = freshScratch();
    const orphan = makeFolder(scratch, ourName());
    const stub = makeStubLuna({ rows: [] });
    // LUNA answers, but only after 3 s.
    const late = (fn) => async (...args) => {
      await new Promise((resolve) => setTimeout(resolve, 3000));
      return fn(...args);
    };
    if (step === 'the open sessions') stub.luna.sessions.reloadList = late(stub.luna.sessions.reloadList);
    else stub.luna.workspace.query = late(stub.luna.workspace.query);
    const interrupt = new AbortController();
    setTimeout(() => interrupt.abort(sigint()), 50);

    const t0 = Date.now();
    const { exitCode, json } = await cliClean(scratch, stub, { signal: interrupt.signal });
    assert.equal(exitCode, 130, JSON.stringify(json));
    assert.ok(Date.now() - t0 < 1500, `took ${Date.now() - t0} ms`);
    assert.equal(existsSync(orphan), true);
  });
}

test('an interrupt pending when clean decides to only report ends it with exit code 130, not 1', async () => {
  const scratch = freshScratch();
  const stub = makeStubLuna({
    sessions: [{ name: 'Private Song', packageUid: uidOf(80), packagePath: join(TMP, 'songs', 'Private Song.luna') }],
  });
  const interrupt = new AbortController();
  // The last answer has arrived; the interrupt comes while clean goes through it.
  stub.luna.workspace.query = async () => [
    {
      uid: uidOf(81),
      get name() {
        interrupt.abort(sigint());
        return 'LunaToolsScratch-x';
      },
      path: join(TMP, 'x.luna'),
    },
  ];

  const { exitCode, json } = await cliClean(scratch, stub, { signal: interrupt.signal });
  assert.equal(exitCode, 130, JSON.stringify(json));
  assert.equal(json.code, 'interrupted');
});

// ---- Interrupts while connecting ----

test('an interrupt before connecting means no connection is made at all', async () => {
  const stub = makeStubLuna();
  let connects = 0;
  installStub(stub.luna, {
    connect: async () => {
      connects += 1;
      return stub.luna;
    },
  });
  const interrupt = new AbortController();
  interrupt.abort(new ToolError('interrupted', 'Interrupted by SIGINT.', 130));

  const res = await runCli(['status', '--sdk', SDK_DIR, '--json'], { signal: interrupt.signal });
  assert.equal(res.exitCode, 130);
  assert.equal(JSON.parse(res.stdout).code, 'interrupted');
  assert.equal(connects, 0);
});

test('an interrupt before render or clean starts creates nothing: no scratch dir, no note, no connection', async () => {
  const stub = makeStubLuna();
  let connects = 0;
  installStub(stub.luna, {
    connect: async () => {
      connects += 1;
      return stub.luna;
    },
  });
  const interrupt = new AbortController();
  interrupt.abort(sigint());
  const wav = join(TMP, 'early.wav');
  writeFloatWav(wav, 48000, new Float32Array(480));

  for (const command of ['render', 'clean']) {
    const scratch = join(TMP, `never-${command}`);
    const argv =
      command === 'render'
        ? ['render', '--wav', wav, '--out', join(TMP, 'never.wav'), '--scratch-dir', scratch, '--sdk', SDK_DIR, '--json']
        : ['clean', '--scratch-dir', scratch, '--sdk', SDK_DIR, '--json'];
    const notices = [];
    const res = await runCli(argv, { signal: interrupt.signal, notice: (text) => notices.push(text) });
    assert.equal(res.exitCode, 130, `${command}: ${res.stdout}`);
    assert.equal(JSON.parse(res.stdout).code, 'interrupted');
    assert.equal(existsSync(scratch), false, `${command} created no scratch dir`);
    assert.deepEqual(notices, [], `${command} printed no note`);
  }
  assert.equal(connects, 0);
});

test('an interrupt while connecting stops the wait at once, and a connection that comes up later is closed', { timeout: 10_000 }, async () => {
  const stub = makeStubLuna();
  let connected;
  const connection = new Promise((resolveConnection) => {
    connected = resolveConnection;
  });
  installStub(stub.luna, { connect: () => connection });
  const interrupt = new AbortController();
  setTimeout(() => interrupt.abort(new ToolError('interrupted', 'Interrupted by SIGINT.', 130)), 30);

  const t0 = Date.now();
  const res = await runCli(['status', '--sdk', SDK_DIR, '--json'], { signal: interrupt.signal });
  assert.equal(res.exitCode, 130);
  assert.equal(JSON.parse(res.stdout).code, 'interrupted');
  assert.ok(Date.now() - t0 < 2000, 'did not wait for the connection');

  connected(stub.luna);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(stub.state.connectionClosed, 1, 'the late connection was closed');
});
