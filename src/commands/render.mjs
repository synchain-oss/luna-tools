import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { DEFAULT_SCRATCH_DIR } from '../args.mjs';
import { EXIT, ToolError, errorInfo, errorTag, exitCodeOf, stepError } from '../errors.mjs';
import {
  abortExportsOf,
  abortable,
  closeScratchSession,
  deleteScratchPackage,
  engineFacts,
  fileReady,
  normUid,
  loadSdk,
  onceFree,
  openSessions,
  ourSession,
  packageRow,
  prepareScratchDir,
  refuseForeign,
  settleWithin,
  sleep,
  stopPlayback,
  until,
  withLuna,
} from '../luna.mjs';
import { makeSessionName } from '../paths.mjs';
import { readWavInfo } from '../wav.mjs';

/** Empty every effect slot of a channel. Each wait for LUNA stops at an interrupt; no slot is cleared after one. */
async function clearChannel(channel, signal) {
  const wait = (promise) => abortable(promise, signal);
  await wait(channel.effects.load());
  let cleared = 0;
  for (const e of channel.effects.items) {
    if (!e.isEmpty) {
      signal.throwIfAborted();
      await wait(e.clear());
      cleared += 1;
    }
  }
  return cleared;
}

/**
 * Create the scratch session. `onRequest` is called right before `new_session` is first sent:
 * from then on LUNA may have created something, even if the call fails or its reply is lost.
 */
async function createScratchSession(luna, ref, { loadMs = 60_000, rowMs = 10_000, busyMs, onRequest, signal }) {
  const wait = (promise) => abortable(promise, signal);
  // LUNA can be busy for a while with the first session after its start: every look is repeated then.
  const look = (fn) => wait(onceFree(fn, busyMs, signal));
  if (await look(() => packageRow(luna, ref))) {
    throw new ToolError('already_exists', `Scratch session "${ref.name}" already exists.`, EXIT.FAIL);
  }
  const body = {
    name: ref.name,
    directory_path: ref.directory,
    session_package_uid: ref.packageUid,
  };
  const post = async (extra) => {
    const o = await look(() => refuseForeign(luna, ref.packageUid));
    if (o.ours) throw new ToolError('already_exists', 'Scratch session is already open.', EXIT.FAIL);
    signal.throwIfAborted();
    onRequest();
    const sent = luna.raw.post('/sessions/new_session', { ...body, ...extra });
    // Kept even if an interrupt ends the wait for the reply: the cleanup finds our session by it too.
    sent.then((answer) => (ref.sessionUid = answer?.session_uid)).catch(() => undefined);
    return wait(sent);
  };
  let reply;
  try {
    reply = await post({ add_default_extensions: false });
  } catch (err) {
    if (!['uasrv.invalid_property', 'uasrv.invalid_value', 'uasrv.invalid_type'].includes(err?.code)) {
      throw err;
    }
    reply = await post({});
  }
  if (!reply?.session_uid) {
    throw new ToolError('invalid_response', 'new_session did not return a session_uid.', EXIT.FAIL);
  }
  // Loading a session closes the one that is open. LUNA may have taken a while to create ours, so
  // look again: somebody may have opened a session of their own meanwhile.
  await look(() => refuseForeign(luna, ref.packageUid, reply.session_uid));
  signal.throwIfAborted();
  const session = await wait(luna.sessions.loadSession(reply.session_uid, loadMs));
  const uid = session.sessionPackageUid.value ?? reply.session_package_uid;
  if (normUid(uid) !== normUid(ref.packageUid)) {
    throw new ToolError('identity_mismatch', 'Created session package UID does not match requested UID.', EXIT.FAIL);
  }
  // Wait until the workspace lists the package, so that cleanup can find and check its entry.
  await until(() => look(() => packageRow(luna, ref)), rowMs, 500, signal);
  return session;
}

/**
 * True once LUNA has answered `request`; false if it has not by `loadBy`, or within the SDK's own
 * limit for one request. That is no refusal: LUNA may be busy loading the plugin. A request gets at
 * least a second, so that a last look right at the limit is not lost.
 */
async function answered(request, loadBy) {
  let timer;
  const limit = new Promise((resolveLimit) => {
    timer = setTimeout(resolveLimit, Math.max(loadBy - Date.now(), 1000), false);
  });
  try {
    return await Promise.race([request.then(() => true), limit]);
  } catch (err) {
    if (err?.code === 'timeout') return false;
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * What LUNA says about a slot right now; null if it does not answer in time. Not slot.reload():
 * when the slot is gone, LUNA's answer is empty, and the SDK then keeps the values it had.
 */
async function readSlot(luna, slot, loadBy, signal) {
  let reply;
  const read = luna.raw.get(slot.path, { children: false, commands: false, flatvalue: true }).then((node) => {
    reply = node;
  });
  return (await answered(abortable(read, signal), loadBy)) ? (reply?.properties ?? {}) : null;
}

/** LUNA answered, but knows no such slot. */
const isGone = (state) => state !== null && Object.keys(state).length === 0;

/**
 * Wait until every slot shows its requested plugin loaded, at the latest until `loadBy` (each slot
 * is read at least once), and note in `inserts` what LUNA said last. An error LUNA reports for a
 * slot is final; no answer counts as not loaded yet. Loaded means what the SDK means by it, that
 * LUNA gave the plugin an instance, and that the plugin is not switched off.
 */
async function waitForInserts(luna, ref, inserts, slots, loadBy, signal) {
  let notes = [];
  const allLoaded = async () => {
    // All at once: a slot without an answer must not keep the others from being asked.
    const states = await Promise.all(slots.map((slot) => readSlot(luna, slot, loadBy, signal)));
    notes = states.map((state) => {
      if (state === null) return ', no answer from LUNA';
      if (state.plugin_power === false) return ', switched off';
      return isGone(state) ? ', no such slot any more' : '';
    });
    for (const [i, state] of states.entries()) {
      const insert = inserts[i];
      insert.error = state?.plugin_error || state?.plugin_license_error || null;
      insert.loaded =
        !insert.error &&
        (state?.external_sdk_instance_id ?? null) !== null &&
        state.plugin_power !== false &&
        state.plugin_id === insert.pluginId;
    }
    const failed = inserts.find((insert) => insert.error);
    if (failed) {
      const message = `LUNA reports an error for plugin "${failed.pluginId}" (${failed.slot}): ${failed.error}`;
      throw new ToolError('plugin_load_failed', message, EXIT.FAIL, { rawCode: failed.error });
    }
    // No slot, maybe because there is no session any more: then do not wait for it.
    if (states.some(isGone)) await answered(ourSession(luna, ref), loadBy);
    return inserts.every((insert) => insert.loaded);
  };
  if (await until(allLoaded, loadBy - Date.now(), 200, signal)) return;
  const late = inserts.flatMap((insert, i) => (insert.loaded ? [] : [`"${insert.pluginId}" (${insert.slot}${notes[i]})`]));
  throw new ToolError(
    'plugin_load_timeout',
    `Not loaded in time: ${late.join(', ')}. --plugin-timeout sets the limit.`,
    EXIT.FAIL,
  );
}

export async function runRender(opts) {
  const notice = opts.notice ?? ((text) => process.stderr.write(text));
  const wavPath = resolve(opts.wav);
  const outPath = resolve(opts.out);
  const requestedScratchDir = resolve(opts.scratchDir ?? DEFAULT_SCRATCH_DIR());

  if (!existsSync(wavPath)) {
    throw new ToolError('bad_args', `Input WAV file does not exist: ${wavPath}`, EXIT.USAGE);
  }
  const refuseExistingOutput = () => {
    if (existsSync(outPath)) throw new ToolError('bad_args', `Output file already exists: ${outPath}`, EXIT.USAGE);
  };
  refuseExistingOutput();

  try {
    readWavInfo(wavPath);
  } catch (err) {
    const { rawCode } = errorInfo(err);
    throw new ToolError('bad_args', `Cannot read input WAV "${wavPath}": ${err.message}`, EXIT.USAGE, { rawCode });
  }

  // Fail on a missing or broken SDK before creating anything or printing the cleanup note.
  loadSdk(opts.sdk);
  // An interrupt that came first: do not create anything or print the note.
  opts.signal?.throwIfAborted();

  // The real path: it is what LUNA gets, and what its answers are checked against.
  const scratchDir = prepareScratchDir(requestedScratchDir);

  const ref = {
    name: makeSessionName(),
    packageUid: randomBytes(16).toString('hex'),
    directory: scratchDir,
  };

  // Say up front what a leftover would be called, so an interrupted or killed run can be cleaned up.
  notice(
    `luna-tools: scratch session ${ref.name} (package UID ${ref.packageUid}) in "${scratchDir}". ` +
      `If this run is interrupted or killed, remove leftovers with: luna-tools clean --scratch-dir "${scratchDir}"\n`,
  );

  let renderResult = null;
  let renderError = null;
  let cleanupResult = null;
  let cleanupError = null;
  // True once new_session may have been sent, so a session may exist even if the call failed.
  let created = false;
  const warnings = [];
  // Facts for a caller that judges the audio; filled in as far as the run gets.
  const inserts = opts.inserts.map((pluginId, i) => ({ slot: `effect_${i}`, pluginId, loaded: false, error: null }));
  const engine = { before: null, after: null };
  // How long to go on asking a LUNA that is too busy to answer.
  const busyMs = opts.busyMs ?? 60_000;

  await withLuna(
    // Right after its start LUNA can take longer than the usual 15 s to create or load a session. Those requests
    // change something, so they are never sent again: their one answer has to be waited for.
    { ...opts, requestTimeoutMs: opts.requestTimeoutMs ?? 60_000 },
    async (luna, _Luna, signal) => {
      // The handle bounceMain returned: the export this run may abort (see also abortExportsOf()).
      let ourRender = null;
      let session = null;
      let pendingBounce = null;
      let renderFinished = false;
      const wait = (promise) => abortable(promise, signal);

      // Every wait for LUNA below goes through wait(), so an interrupt or a lost connection stops
      // it at once; every step that changes something checks the signal first.
      try {
        signal.throwIfAborted();
        await wait(onceFree(() => refuseForeign(luna, ref.packageUid), busyMs, signal));
        // From the first new_session request on, cleanup must run even if creation fails half-way
        // (load timeout, UID mismatch). Cleanup only ever touches the entry with our random UID and name.
        await createScratchSession(luna, ref, {
          loadMs: opts.loadMs ?? 60_000,
          rowMs: opts.rowMs ?? 10_000,
          busyMs,
          onRequest: () => {
            created = true;
          },
          signal,
        });

        session = await wait(onceFree(() => ourSession(luna, ref), busyMs, signal));
        const s = session;
        signal.throwIfAborted();
        await wait(stopPlayback(s));
        await wait(s.tracks.load());
        await wait(s.buses.load());

        signal.throwIfAborted();
        const [track] = await wait(
          s.newTrack({
            name: 'LunaTools Track',
            trackType: 'audio',
            stemFormat: 'stereo',
          }),
        );
        if (!track) throw new ToolError('no_effect', 'Failed to create audio track.', EXIT.FAIL);

        await clearChannel(track, signal);
        if (s.master) await clearChannel(s.master, signal);

        let source;
        let importedBy = 'path';
        try {
          signal.throwIfAborted();
          source = await wait(s.importPath(wavPath));
        } catch (err) {
          if (err?.code === 'disconnected' || signal.aborted) throw err;
          importedBy = 'upload';
          signal.throwIfAborted();
          source = await wait(
            s.uploadFile({
              bytes: readFileSync(wavPath),
              name: basename(wavPath),
            }),
          ).catch((uploadErr) => {
            throw stepError('import_failed', 'LUNA did not import the input WAV', uploadErr);
          });
        }

        const ns = await until(
          async () => {
            if (!source.length.value) {
              await source.reload({ children: false, commands: false, flatvalue: true });
            }
            return source.length.value;
          },
          10_000,
          200,
          signal,
        );
        if (!ns) throw new ToolError('import_failed', 'Imported audio has no duration.', EXIT.FAIL);

        const timeline = s.musical.timeline;
        signal.throwIfAborted();
        await wait(
          s.insertClip({
            trackUid: track.id,
            sourceUid: source.id,
            startTick: timeline.tickAtSeconds(0),
            stopTick: timeline.tickAtSeconds(ns / 1e9),
            sourceStartNs: 0,
            sourceStopNs: ns,
            lengthFollows: 'time',
          }),
        );

        const slots = [];
        let loadBy = Date.now() + opts.pluginTimeoutSec * 1000;
        for (const insert of inserts) {
          const { slot: slotId, pluginId } = insert;
          const slot = track.effects.items.find((e) => e.id === slotId);
          if (!slot) {
            throw new ToolError('plugin_load_failed', `The track has no slot ${slotId} for plugin "${pluginId}".`, EXIT.FAIL);
          }
          slots.push(slot);
          signal.throwIfAborted();
          // `wait: false`: waitForInserts() does the waiting, with one limit for all plugins. LUNA may
          // have taken a request it did not answer, so then too the slot decides.
          await answered(wait(track.insert(pluginId, { slot: slotId, wait: false })), loadBy).catch((err) => {
            throw stepError('plugin_load_failed', `LUNA did not accept plugin "${pluginId}" in slot ${slotId}`, err);
          });
          // This slot only: if LUNA goes quiet now, that is no news about the plugins before it.
          await waitForInserts(luna, ref, [insert], [slot], loadBy, signal);
        }

        const loadedAt = Date.now();
        signal.throwIfAborted();
        await wait(stopPlayback(s));
        if (opts.settleSec > 0) await sleep(opts.settleSec * 1000, signal);
        engine.before = await wait(engineFacts(luna));
        // None of this was loading time. Look again, as the last thing before the export: a plugin
        // can fail, or start over, after it had loaded.
        loadBy += Date.now() - loadedAt;
        await waitForInserts(luna, ref, inserts, slots, loadBy, signal);

        const endSec = opts.seconds ?? ns / 1e9;
        const range = { startTick: 0, stopTick: timeline.tickAtSeconds(endSec) };
        const limitMs = opts.renderMs ?? (endSec * 2 + 60) * 1000;
        signal.throwIfAborted();
        // Somebody may have saved a file there since the start.
        refuseExistingOutput();
        const t0 = Date.now();
        const bounced = s.bounceMain({
          outputPath: outPath,
          range,
          realTime: opts.realtime,
          name: 'LunaTools Render',
        });
        // Remember the handle even if we stop waiting for the reply, so cleanup can abort it.
        pendingBounce = bounced.then(
          ({ render }) => {
            ourRender = render;
          },
          () => undefined,
        );
        await wait(bounced.then(({ render }) => render.done(limitMs))).catch((err) => {
          throw stepError('render_failed', 'LUNA did not finish the export', err);
        });
        renderFinished = true;
        const elapsedSec = (Date.now() - t0) / 1000;
        engine.after = await wait(engineFacts(luna));

        const bytes = await fileReady(outPath, opts.fileWaitMs ?? 15_000, opts.fileMs ?? 300, signal);
        if (!bytes && existsSync(outPath)) {
          throw new ToolError('render_failed', `The exported file is empty, or was not seen to be complete in time: ${outPath}`, EXIT.FAIL);
        }
        if (!bytes) {
          throw new ToolError('render_file_missing', `Render completed but output file was not written: ${outPath}`, EXIT.FAIL);
        }

        let outInfo;
        try {
          outInfo = readWavInfo(outPath);
        } catch (err) {
          throw stepError('render_failed', 'The exported file cannot be read', err);
        }
        renderResult = {
          out: outPath,
          bytes: outInfo.bytes,
          durationSec: outInfo.durationSec,
          sampleRate: outInfo.sampleRate,
          channels: outInfo.channels,
          bitDepth: outInfo.bitDepth,
          format: outInfo.format,
          peakLinear: outInfo.peakLinear,
          peakDbfs: outInfo.peakDbfs,
          nonFiniteSamples: outInfo.nonFiniteSamples,
          elapsedSec,
          realtime: opts.realtime,
          importedBy,
          inserts,
        };
      } catch (err) {
        renderError = err;
      } finally {
        // An export that did not finish (failed, timed out, interrupted) is aborted: the handle
        // bounceMain gave us or, if LUNA did not confirm the start in time, what /renders lists for
        // our own session; never anything else in there. This also applies to --keep.
        if (pendingBounce) await settleWithin(pendingBounce, 3000);
        // Remembered, because the handle can still arrive during the look below.
        const handle = ourRender;
        if (handle && !renderFinished && !handle.isTerminal) await handle.abort().catch(() => undefined);

        // Cleanup is deliberately not tied to `signal` (it is not passed on below): after an
        // interrupt, render must still close and delete its own scratch session. A plugin can keep
        // LUNA busy beyond its time limit, so wait a while for the first answer.
        const open =
          created && (renderError || !opts.keep)
            ? await onceFree(() => openSessions(luna, ref.packageUid, ref.sessionUid), opts.keep ? 0 : busyMs).catch(() => null)
            : null;
        if (pendingBounce && !handle) await abortExportsOf(luna, session.uid).catch(() => undefined);
        // A step that failed because its session was gone fails with whatever LUNA or the SDK say then.
        if (renderError && session && open && !open.ours && !signal.aborted && !['session_gone', 'session_open'].includes(renderError.code)) {
          const { code, message, rawCode } = errorInfo(renderError);
          const why = `The scratch session is no longer open in LUNA. Before that was seen: [${code}] ${message}`;
          renderError = new ToolError('session_gone', why, EXIT.FAIL, { rawCode });
        }
        if (created && !opts.keep) {
          try {
            await closeScratchSession(luna, ref, { scratchDir, timeoutMs: opts.closeTimeoutMs ?? 15_000, pollMs: 500 });
            cleanupResult = await deleteScratchPackage(luna, ref, {
              scratchDir,
              timeoutMs: opts.deleteTimeoutMs ?? 15_000,
              pollMs: opts.deletePollMs ?? 500,
            });
            warnings.push(...cleanupResult.warnings);
          } catch (err) {
            cleanupError = err;
          }
        }
      }
    },
    { cooperative: true },
  );

  const removed = cleanupResult?.deleted === true;
  // Also true when it is not known: something was asked for, and it was not seen to be gone.
  const leftBehind = created && !(removed && !cleanupResult.folder.skipped);
  // Its warnings are in the common list already.
  const { warnings: _warnings, ...cleanupFacts } = cleanupResult ?? {};
  const cleanupInfo = cleanupError && errorInfo(stepError('cleanup_failed', 'LUNA did not let the cleanup finish', cleanupError));
  const data = {
    session: {
      name: ref.name,
      packageUid: ref.packageUid,
      created,
      kept: Boolean(opts.keep) && created,
      scratchDir,
    },
    render: renderResult,
    inserts,
    engine,
    cleanup: {
      ...(!created
        ? { skipped: true, reason: 'no_session_created' }
        : opts.keep
          ? { skipped: true, reason: 'keep_requested' }
          : cleanupInfo
            ? { ok: false, error: cleanupInfo.message, code: cleanupInfo.code, ...(cleanupInfo.rawCode ? { rawCode: cleanupInfo.rawCode } : {}) }
            : { ok: true, ...cleanupFacts }),
      removed,
      leftBehind,
    },
    warnings,
  };

  if (renderError) {
    if (cleanupError) {
      warnings.push(`Cleanup also failed: ${cleanupError.message}`);
    }
    data.error = errorInfo(renderError);
    return { exitCode: exitCodeOf(renderError), data };
  }
  if (cleanupError) {
    data.error = cleanupInfo;
    return { exitCode: exitCodeOf(cleanupError), data };
  }
  if (!opts.keep && created && !removed) {
    // Nothing was deleted (LUNA listed no entry): the scratch session is left behind, so this is not a success.
    data.error = errorInfo(new ToolError('not_listed', 'LUNA lists no workspace entry for the scratch session, so it was closed but not deleted.'));
    return { exitCode: EXIT.FAIL, data };
  }
  return { exitCode: EXIT.OK, data };
}

export function formatRender(data) {
  const lines = [];
  const cleanHint = `Run "luna-tools clean --scratch-dir ${data.session.scratchDir}" to remove leftovers.`;
  if (data.render) {
    const r = data.render;
    const peak = r.peakDbfs === null ? '-inf dBFS' : `${r.peakDbfs.toFixed(2)} dBFS`;
    lines.push(`Output:   ${r.out}`);
    lines.push(`Size:     ${r.bytes} bytes`);
    lines.push(`Duration: ${r.durationSec.toFixed(3)} s (${r.sampleRate} Hz, ${r.channels} ch, ${r.bitDepth}-bit ${r.format})`);
    lines.push(`Peak:     ${peak}${r.nonFiniteSamples ? ` (without ${r.nonFiniteSamples} samples that are NaN or infinite)` : ''}`);
    lines.push(`Mode:     ${r.realtime ? 'realtime' : 'offline'} (rendered in ${r.elapsedSec.toFixed(2)} s, imported by ${r.importedBy})`);
  }
  // With a result, the error is about the cleanup, which has its own lines below.
  if (data.error && !data.render) {
    lines.push(`Render failed ${errorTag(data.error)}: ${data.error.message}`);
  }
  if (data.session.kept) {
    lines.push(`Scratch session kept: ${data.session.name}`);
    lines.push(cleanHint);
  } else if (data.cleanup.skipped) {
    // No scratch session was created, nothing to clean up.
  } else if (data.cleanup.ok && data.cleanup.deleted === false) {
    // LUNA's workspace had no entry for the session, so nothing was deleted: say so.
    lines.push(`Cleanup:  no workspace entry found for scratch session ${data.session.name}, so nothing was deleted`);
    lines.push(cleanHint);
  } else if (data.cleanup.ok) {
    lines.push(`Cleanup:  deleted scratch session ${data.session.name}`);
  } else {
    lines.push(`Cleanup failed ${errorTag(data.cleanup)}: ${data.cleanup.error}`);
    lines.push(cleanHint);
  }
  for (const w of data.warnings ?? []) {
    lines.push(`Warning:  ${w}`);
  }
  return lines.join('\n');
}
