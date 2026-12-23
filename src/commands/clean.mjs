import { existsSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DEFAULT_SCRATCH_DIR } from '../args.mjs';
import { EXIT, ToolError, errorInfo } from '../errors.mjs';
import {
  abortable,
  asDisconnect,
  closeScratchSession,
  deleteScratchPackage,
  folderOnDisk,
  isDisconnect,
  isOurScratchSession,
  loadSdk,
  normUid,
  openSessions,
  prepareScratchDir,
  safeRemoveScratchFolder,
  scratchNameInUse,
  throwIfDisconnected,
  withLuna,
} from '../luna.mjs';
import { SCRATCH_PREFIX, checkScratchPackagePath, isInsideDir, isScratchName } from '../paths.mjs';

const QUERY_LIMIT = 200;

function findDiskLeftovers(scratchDir) {
  if (!existsSync(scratchDir)) return [];
  const entries = readdirSync(scratchDir, { withFileTypes: true });
  return entries
    .filter((e) => e.name.startsWith(SCRATCH_PREFIX))
    .map((e) => ({ name: e.name, path: join(scratchDir, e.name) }));
}

const messageOf = (err) => String(err?.message ?? err);

/** A workspace entry clean may delete: a generated name, at exactly `<scratchDir>/<name>/<name>.luna`. */
function rowCheck(row, scratchDir) {
  if (!isScratchName(row.name)) return { ok: false, reason: 'its name is not in the format luna-tools generates' };
  return checkScratchPackagePath(row.path, scratchDir, row.name);
}

export async function runClean(opts) {
  // Fail on a missing or broken SDK before creating the scratch directory.
  loadSdk(opts.sdk);
  // An interrupt that came first: do not create anything.
  opts.signal?.throwIfAborted();
  // The real path: LUNA's answers are compared with it (see prepareScratchDir).
  const scratchDir = prepareScratchDir(resolve(opts.scratchDir ?? DEFAULT_SCRATCH_DIR()));
  const diskFolders = findDiskLeftovers(scratchDir);
  const timeouts = { timeoutMs: opts.deleteTimeoutMs ?? 15_000, pollMs: opts.deletePollMs ?? 500 };

  const data = await withLuna(
    opts,
    async (luna, _Luna, signal) => {
      // A lost connection ends clean at once, with exit code 3: nothing after it can be trusted.
      const stopIfDisconnected = (err) => {
        if (isDisconnect(err, luna)) throw asDisconnect(err);
      };

      // Looking for leftovers changes nothing, but an interrupt still ends it at once.
      const open = await abortable(openSessions(luna, null), signal);
      // A session counts as ours only if its name, its package path and its folder on disk all
      // fit (see isOurScratchSession). Everything else that is open belongs to somebody else.
      const ownOpen = open.others.filter((s) => isOurScratchSession(s, scratchDir));
      const foreignOpen = open.foreign - ownOpen.length;

      const rows = await abortable(luna.workspace.query({ search: SCRATCH_PREFIX, limit: QUERY_LIMIT }), signal);
      const matchingRows = rows.filter((r) => rowCheck(r, scratchDir).ok);
      // Also true for an entry in the scratch directory that has a generated name, but another path.
      const entriesLeft = rows.some((r) => isScratchName(r.name) && isInsideDir(r.path, scratchDir));
      const workspaceSessions = matchingRows.map((r) => ({ uid: r.uid, name: r.name, path: r.path }));

      // An interrupt or a lost connection is reported as such, not as "report only" (exit code 1).
      signal.throwIfAborted();
      if (foreignOpen > 0) {
        return {
          scratchDir,
          reportOnly: true,
          // An open session whose name cannot be read may be a scratch session too.
          leftBehind:
            open.scratchOpen + open.unreadable > 0 ||
            entriesLeft ||
            rows.length >= QUERY_LIMIT ||
            diskFolders.some((f) => isScratchName(f.name)),
          foreignOpen,
          workspaceSessions,
          diskFolders,
          closedSessions: [],
          removedSessions: [],
          removedFolders: [],
          failed: [],
          warnings: [
            'A session is open in LUNA that is not known to be a luna-tools scratch session of this scratch directory; reporting leftovers only without deleting anything.',
          ],
        };
      }

      const closedSessions = [];
      const removedSessions = [];
      const removedFolders = [];
      const failed = [];
      const warnings = [];
      // Folders or entries of scratch sessions that had to stay. No failure, but a caller has to know.
      let somethingLeft = false;
      const leaveFolder = (path, reason) => {
        somethingLeft = true;
        warnings.push(`Left folder on disk: ${path} (${reason})`);
      };
      // Names whose folder deleteScratchPackage already dealt with (removed it or reported why not).
      const handledFolderNames = new Set();
      if (rows.length >= QUERY_LIMIT) {
        warnings.push(`The workspace query returned the maximum of ${QUERY_LIMIT} entries; run clean again to find more.`);
      }
      // Entries in the scratch directory that look like ours but are not exactly: left alone, and said so.
      for (const r of rows) {
        const check = rowCheck(r, scratchDir);
        if (!check.ok && String(r.name ?? '').startsWith(SCRATCH_PREFIX) && isInsideDir(r.path, scratchDir)) {
          warnings.push(`Left workspace entry "${r.name}" (${r.path}): ${check.reason}`);
          if (isScratchName(r.name)) somethingLeft = true;
        }
      }

      // Everything to delete from the workspace, keyed by package UID.
      const targets = new Map();
      for (const row of matchingRows) {
        targets.set(normUid(row.uid), { name: row.name, packageUid: row.uid, path: row.path });
      }

      // 1. Our own scratch sessions that are still open: save and close them first. Steps 1 and 2
      // get the signal: an interrupt ends their waits for LUNA at once, and nothing more is saved,
      // closed, deleted or removed after it.
      for (const s of ownOpen) {
        signal.throwIfAborted();
        const name = s.name.value;
        const packageUid = s.sessionPackageUid.value;
        const key = normUid(packageUid);
        try {
          await closeScratchSession(luna, { name, packageUid }, { scratchDir, allowOthers: true, signal, ...timeouts });
          closedSessions.push({ uid: packageUid, name });
          if (!targets.has(key)) targets.set(key, { name, packageUid, path: null });
        } catch (err) {
          stopIfDisconnected(err);
          // Not closed: do not delete its package, and its folder stays (the name is still in use).
          failed.push({ kind: 'open-session', name, error: messageOf(err) });
          targets.delete(key);
        }
      }

      // 2. Delete the workspace entries. Their folders are dealt with only here: after the entry is
      // gone, or not at all when LUNA lists no entry (then nothing is deleted). Step 3 skips them.
      for (const ref of targets.values()) {
        signal.throwIfAborted();
        try {
          const del = await deleteScratchPackage(luna, ref, { scratchDir, signal, ...timeouts });
          handledFolderNames.add(ref.name);
          if (del.deleted) {
            removedSessions.push({ uid: ref.packageUid, name: ref.name, path: ref.path, databaseError: !!del.databaseError });
          } else {
            // LUNA listed no entry, so nothing was deleted and the session is left behind.
            failed.push({ kind: 'not_listed', name: ref.name, path: ref.path, error: 'LUNA lists no workspace entry for it, so nothing was deleted' });
          }
          warnings.push(...del.warnings);
          if (del.folder?.removed) removedFolders.push(del.folder.path);
          if (del.folder?.skipped) somethingLeft = true;
        } catch (err) {
          stopIfDisconnected(err);
          failed.push({ kind: 'session', name: ref.name, path: ref.path, error: messageOf(err) });
        }
      }

      // 3. Orphan folders: on disk, but LUNA has nothing by that name. A name that does not have
      // the exact format this tool generates is never touched, and neither is a name LUNA still
      // knows (for instance because deleting its entry just failed).
      for (const entry of diskFolders) {
        signal.throwIfAborted();
        if (handledFolderNames.has(entry.name)) continue;
        // Gone already: nothing to do. Cannot be checked: left alone, and said so.
        const onDisk = folderOnDisk(entry.path);
        if (onDisk.exists === null) {
          leaveFolder(entry.path, onDisk.reason);
          continue;
        }
        if (!onDisk.exists) continue;
        if (!isScratchName(entry.name)) {
          warnings.push(`Left folder on disk: ${entry.path} (its name is not in the format luna-tools generates)`);
          continue;
        }
        let inUse;
        try {
          inUse = await scratchNameInUse(luna, entry.name);
        } catch (err) {
          stopIfDisconnected(err);
          leaveFolder(entry.path, `could not ask LUNA about it: ${messageOf(err)}`);
          continue;
        }
        if (inUse) {
          leaveFolder(entry.path, `LUNA still has a workspace entry or open session named "${entry.name}"`);
          continue;
        }
        // LUNA's answer came back, but nothing is removed after an interrupt or once the
        // connection is gone: the answer may be incomplete.
        signal.throwIfAborted();
        throwIfDisconnected(luna);
        const folder = safeRemoveScratchFolder(entry.path, scratchDir, entry.name);
        if (folder.removed) {
          removedFolders.push(folder.path);
        } else if (folder.skipped) {
          leaveFolder(folder.path, folder.reason);
        }
      }

      // An interrupt or a lost connection during the last step must not end as success.
      signal.throwIfAborted();

      return {
        scratchDir,
        reportOnly: false,
        leftBehind: somethingLeft || failed.length > 0 || rows.length >= QUERY_LIMIT,
        foreignOpen: 0,
        workspaceSessions,
        diskFolders,
        closedSessions,
        removedSessions,
        removedFolders,
        failed,
        warnings,
      };
    },
    { cooperative: true },
  );

  if (data.reportOnly) {
    data.error = errorInfo(new ToolError('session_open', 'Another session is open in LUNA, so nothing was removed. Please save and close it.'));
  } else if (data.failed.length > 0) {
    data.error = errorInfo(new ToolError('cleanup_failed', `Could not remove ${data.failed.length} of the leftovers; "failed" says why.`));
  }
  return { exitCode: data.error ? EXIT.FAIL : EXIT.OK, data };
}

export function formatClean(data) {
  const lines = [`Scratch dir: ${data.scratchDir}`];
  if (data.reportOnly) {
    lines.push('Mode:        report-only (another session is open in LUNA)');
    lines.push(`Leftover workspace sessions: ${data.workspaceSessions.length}`);
    for (const s of data.workspaceSessions) lines.push(`  - ${s.name} (${s.path})`);
    lines.push(`Leftover folders on disk:    ${data.diskFolders.length}`);
    for (const f of data.diskFolders) lines.push(`  - ${f.path}`);
  } else {
    lines.push(`Closed open sessions: ${data.closedSessions.length}`);
    for (const s of data.closedSessions) lines.push(`  - ${s.name}`);
    lines.push(`Removed sessions: ${data.removedSessions.length}`);
    for (const s of data.removedSessions) lines.push(`  - ${s.name}`);
    lines.push(`Removed folders:  ${data.removedFolders.length}`);
    for (const f of data.removedFolders) lines.push(`  - ${f}`);
    if (data.failed.length > 0) {
      lines.push(`Failed (${data.failed.length}):`);
      for (const f of data.failed) lines.push(`  - ${f.name}: ${f.error}`);
    }
  }
  for (const w of data.warnings ?? []) {
    lines.push(`Warning: ${w}`);
  }
  return lines.join('\n');
}
