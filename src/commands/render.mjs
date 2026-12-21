import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { DEFAULT_SCRATCH_DIR } from '../args.mjs';
import { EXIT, ToolError, exitCodeOf } from '../errors.mjs';
import {
  abortable,
  closeScratchSession,
  deleteScratchPackage,
  fileReady,
  normUid,
  loadSdk,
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
async function createScratchSession(luna, ref, { loadMs = 60_000, rowMs = 10_000, onRequest, signal }) {
  const wait = (promise) => abortable(promise, signal);
  if (await wait(packageRow(luna, ref))) {
    throw new ToolError('already_exists', `Scratch session "${ref.name}" already exists.`, EXIT.FAIL);
  }
  const body = {
    name: ref.name,
    directory_path: ref.directory,
    session_package_uid: ref.packageUid,
  };
  const post = async (extra) => {
    const o = await wait(refuseForeign(luna, ref.packageUid));
    if (o.ours) throw new ToolError('already_exists', 'Scratch session is already open.', EXIT.FAIL);
    signal.throwIfAborted();
    onRequest();
    return wait(luna.raw.post('/sessions/new_session', { ...body, ...extra }));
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
  const session = await wait(luna.sessions.loadSession(reply.session_uid, loadMs));
  const uid = session.sessionPackageUid.value ?? reply.session_package_uid;
  if (normUid(uid) !== normUid(ref.packageUid)) {
    throw new ToolError('identity_mismatch', 'Created session package UID does not match requested UID.', EXIT.FAIL);
  }
  // Wait until the workspace lists the package, so that cleanup can find and check its entry.
  await until(() => packageRow(luna, ref), rowMs, 500, signal);
  return session;
}

export async function runRender(opts) {
  const notice = opts.notice ?? ((text) => process.stderr.write(text));
  const wavPath = resolve(opts.wav);
  const outPath = resolve(opts.out);
  const requestedScratchDir = resolve(opts.scratchDir ?? DEFAULT_SCRATCH_DIR());

  if (!existsSync(wavPath)) {
    throw new ToolError('bad_args', `Input WAV file does not exist: ${wavPath}`, EXIT.USAGE);
  }
  if (existsSync(outPath)) {
    throw new ToolError('bad_args', `Output file already exists: ${outPath}`, EXIT.USAGE);
  }

  try {
    readWavInfo(wavPath);
  } catch (err) {
    throw new ToolError('bad_args', `Cannot read input WAV "${wavPath}": ${err.message}`, EXIT.USAGE);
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

  await withLuna(
    opts,
    async (luna, _Luna, signal) => {
      // The render handle bounceMain returned is the only render this run may ever abort.
      let ourRender = null;
      let pendingBounce = null;
      let renderFinished = false;
      const wait = (promise) => abortable(promise, signal);

      // Every wait for LUNA below goes through wait(), so an interrupt or a lost connection stops
      // it at once; every step that changes something checks the signal first.
      try {
        signal.throwIfAborted();
        await wait(refuseForeign(luna, ref.packageUid));
        // From the first new_session request on, cleanup must run even if creation fails half-way
        // (load timeout, UID mismatch). Cleanup only ever touches the entry with our random UID and name.
        await createScratchSession(luna, ref, {
          loadMs: opts.loadMs ?? 60_000,
          rowMs: opts.rowMs ?? 10_000,
          onRequest: () => {
            created = true;
          },
          signal,
        });

        const s = await wait(ourSession(luna, ref));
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
          );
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

        const inserted = [];
        for (let i = 0; i < opts.inserts.length; i += 1) {
          signal.throwIfAborted();
          const pluginId = opts.inserts[i];
          const slot = await wait(
            track.insert(pluginId, {
              slot: `effect_${i}`,
              timeoutMs: opts.pluginMs ?? 45_000,
            }),
          );
          if (!slot) {
            throw new ToolError('no_effect', `Could not insert "${pluginId}" in slot effect_${i}.`, EXIT.FAIL);
          }
          inserted.push({ slot: slot.id, pluginId: slot.pluginId.value ?? pluginId });
        }

        signal.throwIfAborted();
        await wait(stopPlayback(s));
        if (opts.settleSec > 0) await sleep(opts.settleSec * 1000, signal);

        await wait(track.effects.load());
        for (const pluginId of opts.inserts) {
          const ok = track.effects.items.find(
            (e) => e.pluginId.value === pluginId && e.loaded.value === true && !e.pluginError.value,
          );
          if (!ok) {
            throw new ToolError('plugin_gone', `Plugin "${pluginId}" is missing or reported an error.`, EXIT.FAIL);
          }
        }

        const endSec = opts.seconds ?? ns / 1e9;
        const range = { startTick: 0, stopTick: timeline.tickAtSeconds(endSec) };
        const limitMs = opts.renderMs ?? (endSec * 2 + 60) * 1000;
        const t0 = Date.now();
        signal.throwIfAborted();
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
        const { render } = await wait(bounced);
        await wait(render.done(limitMs));
        renderFinished = true;

        const bytes = await fileReady(outPath, 15_000, opts.fileMs ?? 300, signal);
        if (!bytes) {
          throw new ToolError('render_file_missing', `Render completed but output file was not written: ${outPath}`, EXIT.FAIL);
        }

        const outInfo = readWavInfo(outPath);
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
          elapsedSec: (Date.now() - t0) / 1000,
          realtime: opts.realtime,
          importedBy,
          inserts: inserted,
        };
      } catch (err) {
        renderError = err;
      } finally {
        // An export that did not finish (failed, timed out, interrupted) is aborted: only the
        // handle bounceMain gave us, never anything else in /renders. This also applies to --keep.
        if (pendingBounce) await settleWithin(pendingBounce, 3000);
        if (ourRender && !renderFinished && !ourRender.isTerminal) await ourRender.abort().catch(() => undefined);

        // Cleanup is deliberately not tied to `signal` (it is not passed on below): after an
        // interrupt, render must still close and delete its own scratch session.
        if (created && !opts.keep) {
          try {
            await closeScratchSession(luna, ref, { scratchDir, timeoutMs: 15_000, pollMs: 500 });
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

  const data = {
    session: {
      name: ref.name,
      packageUid: ref.packageUid,
      created,
      kept: Boolean(opts.keep),
      scratchDir,
    },
    render: renderResult,
    cleanup: opts.keep
      ? { skipped: true, reason: 'keep_requested' }
      : !created
        ? { skipped: true, reason: 'no_session_created' }
        : cleanupError
          ? { ok: false, error: cleanupError.message, code: cleanupError.code ?? 'cleanup_failed' }
          : { ok: true, ...(cleanupResult ?? {}) },
    warnings,
    ...(renderError ? { error: { code: renderError.code ?? 'render_failed', message: renderError.message } } : {}),
  };

  if (renderError) {
    if (cleanupError) {
      warnings.push(`Cleanup also failed: ${cleanupError.message}`);
    }
    return { exitCode: exitCodeOf(renderError), data };
  }
  if (cleanupError) {
    return { exitCode: exitCodeOf(cleanupError), data };
  }
  if (!opts.keep && created && cleanupResult?.deleted === false) {
    // Nothing was deleted (LUNA listed no entry): the scratch session is left behind, so this is not a success.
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
    lines.push(`Peak:     ${peak}`);
    lines.push(`Mode:     ${r.realtime ? 'realtime' : 'offline'} (rendered in ${r.elapsedSec.toFixed(2)} s, imported by ${r.importedBy})`);
  }
  if (data.error) {
    lines.push(`Render failed [${data.error.code}]: ${data.error.message}`);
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
    lines.push(`Cleanup failed [${data.cleanup.code}]: ${data.cleanup.error}`);
    lines.push(cleanHint);
  }
  for (const w of data.warnings ?? []) {
    lines.push(`Warning:  ${w}`);
  }
  return lines.join('\n');
}
