// Tests for the code that decides what may be deleted from disk. None of them needs the LUNA
// Builder SDK, so CI runs them.
import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { folderOnDisk, inspectScratchFolder, safeRemoveScratchFolder, verifyScratchTarget } from '../src/luna.mjs';
import {
  baseSegment,
  checkScratchFolder,
  checkScratchPackagePath,
  isInsideDir,
  stripTrailingSeparators,
} from '../src/paths.mjs';
import { realTempDir } from './stub-luna.mjs';

const NAME = 'LunaToolsScratch-20261220T120000123Z-abcd';

const TMP = realTempDir('luna-tools-fs-');
after(() => rmSync(TMP, { recursive: true, force: true }));

let counter = 0;
/** A fresh scratch dir and a sibling "outside" dir, both real, under the test's temp dir. */
function freshDirs() {
  counter += 1;
  const root = join(TMP, `case-${counter}`);
  const scratch = join(root, 'scratch');
  const outside = join(root, 'outside');
  mkdirSync(scratch, { recursive: true });
  mkdirSync(outside, { recursive: true });
  return { root, scratch, outside };
}

function populate(folder) {
  mkdirSync(join(folder, 'Audio'), { recursive: true });
  writeFileSync(join(folder, 'session.luna'), 'x');
  writeFileSync(join(folder, 'Audio', 'a.wav'), 'x');
}

/** Directory link: a junction on Windows (needs no privilege), a symlink elsewhere. Null if it cannot be made. */
function tryLinkDir(target, linkPath, type = process.platform === 'win32' ? 'junction' : 'dir') {
  try {
    symlinkSync(target, linkPath, type);
    return true;
  } catch {
    return false;
  }
}

/** The error code lstat gives for a path, or null when it succeeds. */
function lstatCode(path) {
  try {
    lstatSync(path);
    return null;
  } catch (err) {
    return err?.code ?? 'unknown';
  }
}

/** The kinds of directory link this platform has: symbolic links everywhere, junctions on Windows too. */
const LINK_KINDS = process.platform === 'win32' ? ['junction', 'dir'] : ['dir'];
const linkLabel = (type) => (type === 'junction' ? 'junction' : 'symbolic link');
/** Trailing separators to try: both slashes on Windows, `/` elsewhere. */
const TRAILING = process.platform === 'win32' ? ['\\', '/'] : ['/'];

// ---- Path logic, on both platforms' rules (pure string checks) ----

const PLATFORM_CASES = {
  win32: {
    scratch: 'C:\\Temp\\luna-tools-scratch',
    ok: [
      `C:\\Temp\\luna-tools-scratch\\${NAME}`,
      `c:/temp/LUNA-TOOLS-SCRATCH/${NAME}`, // drive letter and directories are case-insensitive
      `C:\\Temp\\luna-tools-scratch/${NAME}`, // mixed slashes, as LUNA reports them
      `C:\\Temp\\luna-tools-scratch\\${NAME}\\`, // trailing slash
    ],
    notOk: {
      'dot-dot out of the directory': `C:\\Temp\\luna-tools-scratch\\..\\other\\${NAME}`,
      'dot-dot straight to a sibling': `C:\\Temp\\luna-tools-scratch\\..\\${NAME}`,
      'dot-dot that comes back in': `C:\\Temp\\luna-tools-scratch\\..\\luna-tools-scratch\\${NAME}`,
      'dot-dot below the folder': `C:\\Temp\\luna-tools-scratch\\${NAME}\\..\\..\\x\\${NAME}`,
      'the drive root': 'C:\\',
      'the drive root, slash style': 'C:/',
      'a folder in the drive root': `C:\\${NAME}`,
      'another drive': `D:\\Temp\\luna-tools-scratch\\${NAME}`,
      'a sibling with the same prefix': `C:\\Temp\\luna-tools-scratch-evil\\${NAME}`,
      'the scratch directory itself': 'C:\\Temp\\luna-tools-scratch',
      'the scratch directory itself, other case and slashes': 'c:/TEMP/luna-tools-scratch/',
      'a UNC path': `\\\\server\\share\\luna-tools-scratch\\${NAME}`,
      'a name that differs in case': 'C:\\Temp\\luna-tools-scratch\\lunatoolsscratch-20261220T120000123Z-abcd',
      'a deeper folder named like the session': `C:\\Temp\\luna-tools-scratch\\x\\${NAME}`,
      'a deeper folder named like the session, other slashes': `C:/Temp/luna-tools-scratch/x/${NAME}`,
    },
  },
  linux: {
    scratch: '/tmp/luna-tools-scratch',
    ok: [`/tmp/luna-tools-scratch/${NAME}`, `/tmp/luna-tools-scratch/${NAME}/`, `/tmp/luna-tools-scratch//${NAME}`],
    notOk: {
      'dot-dot out of the directory': `/tmp/luna-tools-scratch/../other/${NAME}`,
      'dot-dot straight to a sibling': `/tmp/luna-tools-scratch/../${NAME}`,
      'dot-dot that comes back in': `/tmp/luna-tools-scratch/../luna-tools-scratch/${NAME}`,
      'the filesystem root': '/',
      'a folder in the root': `/${NAME}`,
      'a sibling with the same prefix': `/tmp/luna-tools-scratch-evil/${NAME}`,
      'the scratch directory itself': '/tmp/luna-tools-scratch',
      'the scratch directory itself, trailing slash': '/tmp/luna-tools-scratch/',
      'a different case': `/TMP/luna-tools-scratch/${NAME}`,
      'a backslash is not a separator': `/tmp/luna-tools-scratch\\${NAME}`,
      'a backslash inside the folder name': `/tmp/luna-tools-scratch/user\\${NAME}`,
      'a UNC-like path': `//server/share/${NAME}`,
      'a deeper folder named like the session': `/tmp/luna-tools-scratch/x/${NAME}`,
    },
  },
};

for (const [platform, c] of Object.entries(PLATFORM_CASES)) {
  test(`checkScratchFolder on ${platform}: accepts folders directly inside the scratch dir`, () => {
    for (const folder of c.ok) {
      assert.deepEqual(checkScratchFolder(folder, c.scratch, NAME, platform), { ok: true }, folder);
      assert.equal(isInsideDir(folder, c.scratch, platform), true, folder);
    }
  });

  test(`checkScratchFolder on ${platform}: refuses .., roots, the directory itself, and look-alikes`, () => {
    for (const [what, folder] of Object.entries(c.notOk)) {
      assert.equal(checkScratchFolder(folder, c.scratch, NAME, platform).ok, false, `${what}: ${folder}`);
    }
    // Paths that are not "inside" at all, whatever the session name is.
    assert.equal(isInsideDir(c.notOk['the scratch directory itself'], c.scratch, platform), false);
    assert.equal(isInsideDir(c.scratch, c.scratch, platform), false);
  });
}

test('checkScratchFolder: a scratch dir that is a root still only admits folders named like the session', () => {
  assert.equal(checkScratchFolder(`/${NAME}`, '/', NAME, 'linux').ok, true);
  assert.equal(checkScratchFolder('/home', '/', NAME, 'linux').ok, false);
  assert.equal(checkScratchFolder('/', '/', NAME, 'linux').ok, false);
  assert.equal(checkScratchFolder(`C:\\${NAME}`, 'C:\\', NAME, 'win32').ok, true);
  assert.equal(checkScratchFolder('C:\\Data', 'C:\\', NAME, 'win32').ok, false);
  assert.equal(checkScratchFolder('C:\\', 'C:\\', NAME, 'win32').ok, false);
});

test('checkScratchFolder: the folder equal to the scratch dir is refused even if it is named like the session', () => {
  const dir = `/tmp/${NAME}`;
  assert.equal(checkScratchFolder(dir, dir, NAME, 'linux').ok, false);
  const winDir = `C:\\Temp\\${NAME}`;
  assert.equal(checkScratchFolder(winDir, winDir, NAME, 'win32').ok, false);
  assert.equal(checkScratchFolder(winDir.toLowerCase(), winDir, NAME, 'win32').ok, false);
});

test('checkScratchFolder: the session name itself must carry the prefix, and must be the folder name', () => {
  assert.equal(checkScratchFolder('/tmp/s/MySong', '/tmp/s', 'MySong', 'linux').ok, false);
  assert.equal(checkScratchFolder(`/tmp/s/${NAME}`, '/tmp/s', '', 'linux').ok, false);
  assert.equal(checkScratchFolder(`/tmp/s/${NAME}`, '/tmp/s', undefined, 'linux').ok, false);
  assert.equal(checkScratchFolder('', '/tmp/s', NAME, 'linux').ok, false);
  assert.equal(checkScratchFolder(`/tmp/s/${NAME}`, '', NAME, 'linux').ok, false);
  assert.equal(checkScratchFolder(`/tmp/s/${NAME}x`, '/tmp/s', NAME, 'linux').ok, false);
});

test('checkScratchFolder: only the exact generated name format counts, not the prefix', () => {
  for (const name of ['LunaToolsScratch-mine', 'LunaToolsScratch-', `${NAME}-extra`, NAME.toUpperCase()]) {
    assert.equal(checkScratchFolder(`/tmp/s/${name}`, '/tmp/s', name, 'linux').ok, false, name);
    assert.equal(checkScratchFolder(`C:\\s\\${name}`, 'C:\\s', name, 'win32').ok, false, name);
  }
});

test('baseSegment splits by the platform\'s own separators: on POSIX a backslash belongs to the name', () => {
  assert.equal(baseSegment(`/tmp/s/user\\${NAME}`, 'linux'), `user\\${NAME}`);
  assert.equal(baseSegment(`/tmp/s/user\\${NAME}`, 'darwin'), `user\\${NAME}`);
  assert.equal(baseSegment(`C:\\s\\user\\${NAME}`, 'win32'), NAME);
  assert.equal(baseSegment(`C:/s\\${NAME}/`, 'win32'), NAME);
  assert.equal(baseSegment(`/tmp/s/${NAME}/`, 'linux'), NAME);
  assert.equal(baseSegment('', 'linux'), '');
});

test('stripTrailingSeparators keeps roots and only strips the platform\'s separators', () => {
  assert.equal(stripTrailingSeparators(`/tmp/${NAME}//`, 'linux'), `/tmp/${NAME}`);
  assert.equal(stripTrailingSeparators(`/tmp/${NAME}\\`, 'linux'), `/tmp/${NAME}\\`, 'a backslash is part of a POSIX name');
  assert.equal(stripTrailingSeparators('/', 'linux'), '/');
  assert.equal(stripTrailingSeparators(`C:\\t\\${NAME}\\/`, 'win32'), `C:\\t\\${NAME}`);
  assert.equal(stripTrailingSeparators('C:\\', 'win32'), 'C:\\');
  assert.equal(stripTrailingSeparators('C:/', 'win32'), 'C:/');
});

test('checkScratchPackagePath accepts exactly <scratch>/<name>/<name>.luna (Windows: any case, either slash)', () => {
  const win = 'C:\\Temp\\luna-tools-scratch';
  for (const p of [
    `${win}\\${NAME}\\${NAME}.luna`,
    `C:/Temp/luna-tools-scratch\\${NAME}\\${NAME}.luna`, // as LUNA reports it (FACTS entry 8)
    `c:\\temp\\LUNA-TOOLS-SCRATCH\\${NAME}\\${NAME}.LUNA`,
  ]) {
    assert.equal(checkScratchPackagePath(p, win, NAME, { platform: 'win32' }).ok, true, p);
  }
  for (const p of [
    `${win}\\x\\${NAME}\\${NAME}.luna`, // one level deeper
    `${win}\\${NAME}\\other.luna`,
    `${win}\\${NAME}\\${NAME}.luna\\x`,
    `${win}\\${NAME}`, // the folder, not the package file
    `${win}-evil\\${NAME}\\${NAME}.luna`,
    `${win}\\..\\luna-tools-scratch\\${NAME}\\${NAME}.luna`,
    `D:\\Temp\\luna-tools-scratch\\${NAME}\\${NAME}.luna`,
    '',
    null,
  ]) {
    assert.equal(checkScratchPackagePath(p, win, NAME, { platform: 'win32' }).ok, false, String(p));
  }
  // An open session may report its folder instead of its package file.
  assert.equal(checkScratchPackagePath(`${win}\\${NAME}\\`, win, NAME, { platform: 'win32', allowFolder: true }).ok, true);
  assert.equal(checkScratchPackagePath(`${win}\\x\\${NAME}`, win, NAME, { platform: 'win32', allowFolder: true }).ok, false);

  const posix = '/tmp/luna-tools-scratch';
  assert.equal(checkScratchPackagePath(`${posix}/${NAME}/${NAME}.luna`, posix, NAME, { platform: 'linux' }).ok, true);
  for (const p of [
    `${posix}/x/${NAME}/${NAME}.luna`,
    `${posix}\\${NAME}\\${NAME}.luna`, // a backslash is no separator here
    `/TMP/luna-tools-scratch/${NAME}/${NAME}.luna`,
    `${posix}/${NAME}/${NAME}.LUNA`,
  ]) {
    assert.equal(checkScratchPackagePath(p, posix, NAME, { platform: 'linux' }).ok, false, p);
  }
  // Only the generated name format.
  const mine = 'LunaToolsScratch-mine';
  assert.equal(checkScratchPackagePath(`${posix}/${mine}/${mine}.luna`, posix, mine, { platform: 'linux' }).ok, false);
});

// ---- Deleting, on this machine's real file system ----

test('safeRemoveScratchFolder removes a session folder with its contents', () => {
  const { scratch } = freshDirs();
  const folder = join(scratch, NAME);
  populate(folder);

  const r = safeRemoveScratchFolder(folder, scratch, NAME);
  assert.equal(r.removed, true, JSON.stringify(r));
  assert.equal(existsSync(folder), false);
  assert.equal(existsSync(scratch), true, 'the scratch dir itself stays');
});

test('safeRemoveScratchFolder refuses folders outside the scratch dir, with the wrong name, or equal to the dir', () => {
  const { scratch, outside } = freshDirs();
  const outsideFolder = join(outside, NAME);
  const wrongName = join(scratch, 'NotScratch');
  const lookalike = join(scratch, `${NAME}-extra`);
  populate(outsideFolder);
  populate(wrongName);
  populate(lookalike);

  for (const [folder, name] of [
    [outsideFolder, NAME],
    [wrongName, NAME],
    [wrongName, 'NotScratch'], // right folder name, but not a scratch session name
    [lookalike, NAME],
  ]) {
    const r = safeRemoveScratchFolder(folder, scratch, name);
    assert.equal(r.removed, false, folder);
    assert.equal(r.skipped, true, folder);
    assert.ok(existsSync(folder), `${folder} must still exist`);
  }

  // The target is the scratch directory itself, even though it carries the session's name.
  const selfNamed = join(freshDirs().root, NAME);
  populate(selfNamed);
  const r = safeRemoveScratchFolder(selfNamed, selfNamed, NAME);
  assert.equal(r.removed, false);
  assert.ok(existsSync(join(selfNamed, 'session.luna')));
});

test('safeRemoveScratchFolder refuses a path that uses .. to leave the scratch dir', () => {
  const { scratch, outside } = freshDirs();
  const outsideFolder = join(outside, NAME);
  populate(outsideFolder);
  // Textually this starts with the scratch dir; really it is the folder next to it.
  const sneaky = `${scratch}${process.platform === 'win32' ? '\\' : '/'}..${process.platform === 'win32' ? '\\' : '/'}outside${process.platform === 'win32' ? '\\' : '/'}${NAME}`;
  const r = safeRemoveScratchFolder(sneaky, scratch, NAME);
  assert.equal(r.removed, false, JSON.stringify(r));
  assert.ok(existsSync(join(outsideFolder, 'session.luna')));
});

// (The filesystem root is covered by the string checks above only: no test ever hands a real
// root directory to the deleting function.)
test('safeRemoveScratchFolder does nothing when the scratch dir does not exist', () => {
  const missing = join(TMP, 'no-such-scratch');
  const r = safeRemoveScratchFolder(join(missing, NAME), missing, NAME);
  assert.equal(r.removed, false);
  assert.equal(existsSync(missing), false);

  // The folder exists, but the scratch dir it is supposedly in does not.
  const { outside } = freshDirs();
  const folder = join(outside, NAME);
  populate(folder);
  const r2 = safeRemoveScratchFolder(folder, join(outside, 'no-such-scratch'), NAME);
  assert.equal(r2.removed, false);
  assert.ok(existsSync(folder));
});

test('folderOnDisk: only "no such file" means missing; any other error is reported', (t) => {
  const { root, scratch } = freshDirs();
  populate(join(scratch, NAME));
  assert.deepEqual(folderOnDisk(join(scratch, NAME)), { exists: true });
  assert.deepEqual(folderOnDisk(join(scratch, `${NAME}-gone`)), { exists: false });

  const bad = folderOnDisk(join(scratch, `${NAME}\0`));
  assert.equal(bad.exists, null);
  assert.match(bad.reason, /Cannot inspect/);

  // A link loop on the way (a junction on Windows): lstat fails with ELOOP, not ENOENT.
  const loop = join(root, 'loop');
  if (!tryLinkDir(loop, loop)) {
    t.skip('cannot create directory symlinks or junctions here');
    return;
  }
  // Some Windows versions report a path through a junction loop as missing (ENOENT), not as ELOOP.
  if (lstatCode(join(loop, 'scratch', NAME)) !== 'ELOOP') {
    t.skip('this system reports a path through a link loop as missing, not as ELOOP');
    return;
  }
  const looped = folderOnDisk(join(loop, 'scratch', NAME));
  assert.equal(looped.exists, null, JSON.stringify(looped));
  assert.match(looped.reason, /ELOOP/);
});

test('safeRemoveScratchFolder reports a folder it cannot inspect as left alone, not as missing', () => {
  const { root } = freshDirs();
  // A NUL byte makes lstat fail with an error other than ENOENT on every platform.
  const scratch = join(root, 'scratch\0');
  const r = safeRemoveScratchFolder(join(scratch, NAME), scratch, NAME);
  assert.equal(r.removed, false);
  assert.equal(r.skipped, true, JSON.stringify(r));
  assert.equal(r.code, 'unreadable');
  assert.match(r.reason, /Cannot inspect/);
});

test('safeRemoveScratchFolder does not follow a symlink that stands in for the session folder', (t) => {
  const { scratch, outside } = freshDirs();
  const precious = join(outside, 'precious');
  populate(precious);
  const link = join(scratch, NAME);
  if (!tryLinkDir(precious, link)) {
    t.skip('cannot create directory symlinks or junctions here');
    return;
  }
  assert.equal(lstatSync(link).isSymbolicLink(), true);

  const r = safeRemoveScratchFolder(link, scratch, NAME);
  assert.equal(r.removed, false, JSON.stringify(r));
  assert.equal(r.skipped, true);
  assert.equal(readFileSync(join(precious, 'session.luna'), 'utf8'), 'x', 'the link target is untouched');
  assert.equal(lstatSync(link).isSymbolicLink(), true, 'the link itself is left alone too');
});

test('safeRemoveScratchFolder does not follow a link to another session folder inside the scratch dir either', (t) => {
  const { scratch } = freshDirs();
  const realOne = join(scratch, 'holder', NAME);
  populate(realOne);
  const link = join(scratch, NAME);
  if (!tryLinkDir(realOne, link)) {
    t.skip('cannot create directory symlinks or junctions here');
    return;
  }

  const r = safeRemoveScratchFolder(link, scratch, NAME);
  assert.equal(r.removed, false, JSON.stringify(r));
  assert.equal(readFileSync(join(realOne, 'session.luna'), 'utf8'), 'x');
});

test('safeRemoveScratchFolder refuses a folder reached through a linked directory that leads out of the scratch dir', (t) => {
  const { scratch, outside } = freshDirs();
  const target = join(outside, NAME);
  populate(target);
  const viaLink = join(scratch, 'link-out');
  if (!tryLinkDir(outside, viaLink)) {
    t.skip('cannot create directory symlinks or junctions here');
    return;
  }

  // Textually `<scratch>/link-out/<name>` is inside the scratch dir; really it is `<outside>/<name>`.
  const r = safeRemoveScratchFolder(join(viaLink, NAME), scratch, NAME);
  assert.equal(r.removed, false, JSON.stringify(r));
  assert.equal(readFileSync(join(target, 'session.luna'), 'utf8'), 'x');
});

test('safeRemoveScratchFolder removes a link inside the folder without following it', (t) => {
  const { scratch, outside } = freshDirs();
  const precious = join(outside, 'precious');
  populate(precious);
  const folder = join(scratch, NAME);
  populate(folder);
  if (!tryLinkDir(precious, join(folder, 'link-out'))) {
    t.skip('cannot create directory symlinks or junctions here');
    return;
  }

  const r = safeRemoveScratchFolder(folder, scratch, NAME);
  assert.equal(r.removed, true, JSON.stringify(r));
  assert.equal(existsSync(folder), false);
  assert.equal(readFileSync(join(precious, 'session.luna'), 'utf8'), 'x', 'the content behind the link survives');
  assert.equal(readFileSync(join(precious, 'Audio', 'a.wav'), 'utf8'), 'x');
});

test('safeRemoveScratchFolder works when the scratch dir itself is reached through a link, and stays inside it', (t) => {
  const { root, scratch, outside } = freshDirs();
  const viaLink = join(root, 'scratch-link');
  if (!tryLinkDir(scratch, viaLink)) {
    t.skip('cannot create directory symlinks or junctions here');
    return;
  }
  const folder = join(scratch, NAME);
  populate(folder);
  const bystander = join(outside, NAME);
  populate(bystander);

  const r = safeRemoveScratchFolder(join(viaLink, NAME), viaLink, NAME);
  assert.equal(r.removed, true, JSON.stringify(r));
  assert.equal(existsSync(folder), false);
  assert.equal(existsSync(bystander), true);
});

// A trailing separator makes lstat() look through a link on POSIX. The link must still be seen as a link.
for (const type of LINK_KINDS) {
  for (const slash of TRAILING) {
    test(`safeRemoveScratchFolder refuses a ${linkLabel(type)} named like the session even with a trailing "${slash}"`, (t) => {
      const { scratch, outside } = freshDirs();
      // Inside the scratch dir: the target is itself a folder named like the session, one level down.
      const nested = join(scratch, 'holder', NAME);
      populate(nested);
      const precious = join(outside, 'precious');
      populate(precious);

      for (const [target, linkName] of [[nested, NAME], [precious, NAME]]) {
        const scratchHere = target === nested ? scratch : freshDirs().scratch;
        const link = join(scratchHere, linkName);
        if (!tryLinkDir(target, link, type)) {
          t.skip(`cannot create a ${linkLabel(type)} here`);
          return;
        }
        const withSlash = `${link}${slash}`;
        assert.equal(inspectScratchFolder(withSlash, scratchHere, NAME).code, 'link', withSlash);
        assert.equal(
          verifyScratchTarget({ name: NAME, scratchDir: scratchHere, packagePath: join(scratchHere, NAME, `${NAME}.luna`) }).code,
          'link',
        );

        const r = safeRemoveScratchFolder(withSlash, scratchHere, NAME);
        assert.equal(r.removed, false, JSON.stringify(r));
        assert.equal(r.skipped, true);
        assert.equal(r.code, 'link', JSON.stringify(r));
        assert.equal(readFileSync(join(target, 'session.luna'), 'utf8'), 'x', 'the link target is untouched');
        assert.equal(readFileSync(join(target, 'Audio', 'a.wav'), 'utf8'), 'x');
        assert.equal(lstatSync(link).isSymbolicLink(), true, 'the link itself is left alone too');
      }
    });
  }
}

test(
  'safeRemoveScratchFolder on POSIX does not take a folder "user\\<name>" for the session folder <name>',
  { skip: process.platform === 'win32' && 'a backslash is a path separator on Windows' },
  () => {
    const { scratch } = freshDirs();
    const odd = join(scratch, `user\\${NAME}`);
    populate(odd);

    const r = safeRemoveScratchFolder(odd, scratch, NAME);
    assert.equal(r.removed, false, JSON.stringify(r));
    assert.equal(r.skipped, true);
    assert.ok(existsSync(join(odd, 'session.luna')));
  },
);

// ---- The one check before closing, deleting an entry, or removing a folder ----

test('verifyScratchTarget accepts a missing folder or a plain one, and refuses links, files, and wrong paths', (t) => {
  const { scratch, outside } = freshDirs();
  const rowPath = join(scratch, NAME, `${NAME}.luna`);

  // Nothing on disk yet: fine (LUNA may not have written it), as long as LUNA's path fits.
  assert.deepEqual(
    verifyScratchTarget({ name: NAME, scratchDir: scratch, packagePath: rowPath }),
    { ok: true, folderPath: join(scratch, NAME), exists: false, realPath: null },
  );
  // A plain folder.
  populate(join(scratch, NAME));
  const ok = verifyScratchTarget({ name: NAME, scratchDir: scratch, packagePath: rowPath });
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.equal(ok.exists, true);

  // The path LUNA reports must be exactly <scratch>/<name>/<name>.luna.
  const deeper = join(scratch, 'x', NAME, `${NAME}.luna`);
  assert.equal(verifyScratchTarget({ name: NAME, scratchDir: scratch, packagePath: deeper }).code, 'path');
  assert.equal(verifyScratchTarget({ name: NAME, scratchDir: scratch, packagePath: null }).code, 'path', 'no path at all');
  assert.equal(verifyScratchTarget({ name: NAME, scratchDir: scratch, packagePath: join(scratch, NAME) }).code, 'path');
  assert.equal(verifyScratchTarget({ name: NAME, scratchDir: scratch, packagePath: join(scratch, NAME), allowFolder: true }).ok, true);
  // Only the generated name format.
  const mine = 'LunaToolsScratch-mine';
  populate(join(scratch, mine));
  assert.equal(
    verifyScratchTarget({ name: mine, scratchDir: scratch, packagePath: join(scratch, mine, `${mine}.luna`) }).code,
    'name',
  );

  // A file where the folder should be.
  const { scratch: s2 } = freshDirs();
  writeFileSync(join(s2, NAME), 'x');
  assert.equal(verifyScratchTarget({ name: NAME, scratchDir: s2, packagePath: join(s2, NAME, `${NAME}.luna`) }).code, 'not_dir');

  // A link where the folder should be.
  const { scratch: s3 } = freshDirs();
  populate(join(outside, NAME));
  if (!tryLinkDir(join(outside, NAME), join(s3, NAME))) {
    t.skip('cannot create directory symlinks or junctions here');
    return;
  }
  assert.equal(verifyScratchTarget({ name: NAME, scratchDir: s3, packagePath: join(s3, NAME, `${NAME}.luna`) }).code, 'link');
});
