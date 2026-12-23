// Integration tests against a fake LUNA WebSocket server built on the SDK's MockEngine.
// They need the LUNA Builder SDK (LUNA_SDK) and are skipped without it. The tests that do not
// need the SDK live in the other test files.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { after, test } from 'node:test';
import { parseArgs } from '../src/args.mjs';
import { runCli } from '../src/cli.mjs';
import { runClean } from '../src/commands/clean.mjs';
import { runDevices } from '../src/commands/devices.mjs';
import { formatRender, runRender } from '../src/commands/render.mjs';
import { ToolError } from '../src/errors.mjs';
import { makeSessionName } from '../src/paths.mjs';
import { watchSignals } from '../src/signals.mjs';

const HAS_SDK = Boolean(process.env.LUNA_SDK);
const SKIP_REASON = HAS_SDK ? false : 'Set LUNA_SDK to the LUNA Builder SDK dist directory to run integration tests.';

// By its real path: render and clean resolve the scratch directory, and on macOS the temp dir is a link.
const TMP = realpathSync(mkdtempSync(join(tmpdir(), 'luna-tools-test-')));
after(() => rmSync(TMP, { recursive: true, force: true }));

const BIN = fileURLToPath(new URL('../bin/luna-tools.mjs', import.meta.url));
const SIGNAL_PRELOAD = pathToFileURL(fileURLToPath(new URL('./emit-signal-on-stdin.mjs', import.meta.url))).href;
const PLUGIN = 'com.example.vst3.00000000000000000000000000000001';

let counter = 0;
let startFakeLuna;
let writeFloatWav;
if (HAS_SDK) {
  ({ startFakeLuna, writeFloatWav } = await import('./fake-luna.mjs'));
}

function makeInputWav(name = 'in.wav') {
  const file = join(TMP, name);
  const samples = Float32Array.from({ length: 4800 }, (_, i) => 0.5 * Math.sin((2 * Math.PI * 440 * i) / 48000));
  writeFloatWav(file, 48000, samples);
  return file;
}

async function runJson(argv, ctx = {}) {
  const notices = [];
  const res = await runCli([...argv, '--json'], { notice: (text) => notices.push(text), ...ctx });
  return { exitCode: res.exitCode, json: JSON.parse(res.stdout), stderr: res.stderr, notices };
}

function renderArgv(f, tag, extra = []) {
  const scratch = join(TMP, `scratch-${tag}`);
  return {
    scratch,
    out: join(TMP, `out-${tag}.wav`),
    argv: [
      'render',
      '--wav', makeInputWav(`in-${tag}.wav`),
      '--out', join(TMP, `out-${tag}.wav`),
      '--settle', '0',
      '--scratch-dir', scratch,
      '--url', f.url,
      ...extra,
    ],
  };
}

/** Run render/clean with short internal timeouts, for scenarios where cleanup is expected to fail. */
const FAST = { deleteTimeoutMs: 400, deletePollMs: 50, renderMs: 800, rowMs: 300 };
async function runFast(argv, extra = {}) {
  const notices = [];
  const opts = { ...parseArgs(argv), ...FAST, notice: (text) => notices.push(text), ...extra };
  const run = opts.command === 'render' ? runRender : runClean;
  return { ...(await run(opts)), notices };
}

async function waitFor(fn, ms = 20_000, every = 25) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out waiting for the fake LUNA to reach the expected state');
    await new Promise((r) => setTimeout(r, every));
  }
}

const ourRenders = (f) => f.engine.children('/renders').filter((id) => id !== 'foreign_render');
const renderState = (f, id) => f.engine.value(`/renders/${id}`, 'state');
const deleteCalls = (f) => f.log.filter((x) => x.verb === 'post' && x.path?.endsWith('delete_session'));
const newSessionCalls = (f) => f.log.filter((x) => x.verb === 'post' && x.path?.endsWith('new_session'));

/** A run that can be interrupted through a fake `process`, using the same handlers bin/ installs. */
function interruptible(argv) {
  const proc = new EventEmitter();
  const w = watchSignals(proc, {
    write: () => undefined,
    exit: (code) => {
      throw new Error(`unexpected immediate exit with ${code}`);
    },
  });
  const notices = [];
  const done = runCli([...argv, '--json'], { signal: w.signal, notice: (text) => notices.push(text) }).then((res) => ({
    exitCode: res.exitCode,
    json: JSON.parse(res.stdout),
    notices,
  }));
  return { proc, w, done, notices };
}

// ---- read-only commands ----

test('status reports version, buffer, audio engine, driver, and counts without leaking foreign names', { skip: SKIP_REASON }, async (t) => {
  const f = await startFakeLuna({ background: true, foreign: true, driverName: 'Studio Interface' });
  t.after(() => f.close());

  const { exitCode, json } = await runJson(['status', '--url', f.url]);
  assert.equal(exitCode, 0);
  assert.equal(json.ok, true);
  assert.equal(json.luna.version, '3.1.3.4723');
  assert.equal(json.ioBufferSize, 256);
  assert.equal(json.sampleRate, 48000);
  assert.equal(json.versions.luna, '3.1.3.4723');
  assert.match(json.versions.sdk, /^\d+\.\d+/);
  assert.equal(json.audioEngine.enabled, true);
  assert.equal(json.audioEngine.drivers[0].name, 'Studio Interface');
  assert.equal(json.openSessions.count, 1);
  assert.equal(json.openSessions.otherCount, 1);
  assert.ok(!JSON.stringify(json).includes('Private Song'));
});

test('plugins reports listed, needs-scan, scanned-but-not-listed, and not-found', { skip: SKIP_REASON }, async (t) => {
  const f = await startFakeLuna();
  t.after(() => f.close());

  const cacheFile = join(TMP, 'vst3.json');
  writeFileSync(
    cacheFile,
    JSON.stringify({
      version: 1,
      minor_version: 0,
      modules: [
        { path: 'C:\\VST3\\Pending.vst3', name: 'Pending.vst3', version: '1.0.0', scan_state: 'new' },
        { path: 'C:\\VST3\\Rejected.vst3', name: 'Rejected.vst3', version: '1.0.0', scan_state: 'scanned', plugins: [{ name: 'Rejected', plugin_id: 'com.example.vst3.999' }] },
      ],
    }),
  );

  const listed = await runJson(['plugins', 'My Plugin', '--url', f.url, '--cache', cacheFile]);
  assert.equal(listed.exitCode, 0);
  assert.equal(listed.json.verdict, 'listed');
  assert.equal(listed.json.listed.length, 2);

  const needsScan = await runJson(['plugins', 'Pending', '--url', f.url, '--cache', cacheFile]);
  assert.equal(needsScan.exitCode, 1);
  assert.equal(needsScan.json.verdict, 'needs-scan');

  const rejected = await runJson(['plugins', 'Rejected', '--url', f.url, '--cache', cacheFile]);
  assert.equal(rejected.exitCode, 1);
  assert.equal(rejected.json.verdict, 'scanned-but-not-listed');

  const missing = await runJson(['plugins', 'NoSuchPlugin', '--url', f.url, '--cache', cacheFile]);
  assert.equal(missing.exitCode, 1);
  assert.equal(missing.json.verdict, 'not-found');
});

test('devices lists connected drivers and device outputs', { skip: SKIP_REASON }, async (t) => {
  const f = await startFakeLuna({ driverName: 'Test Driver' });
  t.after(() => f.close());

  const { exitCode, json } = await runJson(['devices', '--url', f.url]);
  assert.equal(exitCode, 0);
  assert.equal(json.drivers[0].name, 'Test Driver');
  assert.equal(json.drivers[0].numInputs, 2);
  assert.equal(json.devices[0].outputs[0].name, 'Monitor L/R');
  assert.equal(json.devices[0].outputs[0].stemFormat, 'stereo');
  assert.equal(json.devices[0].outputs[0].inUse, true);
  assert.deepEqual(json.devices[0].outputs[0].ioType, ['CtrlRoom']);
});

test('devices: outputs LUNA did not give in time are null, not an empty list', { skip: SKIP_REASON }, async (t) => {
  const f = await startFakeLuna({ hangOnce: (verb, path) => path === '/devices/mock_dev_1/outputs' });
  t.after(() => f.close());

  const { data } = await runDevices({ ...parseArgs(['devices', '--url', f.url]), requestTimeoutMs: 700 });
  assert.deepEqual(data.devices, [{ id: 'mock_dev_1', name: 'Mock Audio Device', outputs: null }]);
});

// ---- exit code 3 ----

test('exit code 3: nothing listens at --url', { skip: SKIP_REASON }, async () => {
  // Take a free port, then release it so that nobody is listening there.
  const port = await new Promise((resolve) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port: p } = s.address();
      s.close(() => resolve(p));
    });
  });
  const url = `ws://127.0.0.1:${port}`;

  const status = await runJson(['status', '--url', url]);
  assert.equal(status.exitCode, 3, JSON.stringify(status.json));
  assert.equal(status.json.ok, false);
  assert.equal(status.json.error.code, 'not_running');

  const scratch = join(TMP, 'scratch-refused');
  const render = await runJson([
    'render', '--wav', makeInputWav('in-refused.wav'), '--out', join(TMP, 'out-refused.wav'),
    '--settle', '0', '--scratch-dir', scratch, '--url', url,
  ]);
  assert.equal(render.exitCode, 3, JSON.stringify(render.json));
  assert.equal(render.notices.length, 1, 'the cleanup note was printed, since the run began');
  assert.ok(!existsSync(join(TMP, 'out-refused.wav')));
  assert.deepEqual(readdirSync(scratch), [], 'nothing was created in the scratch dir');

  const clean = await runJson(['clean', '--scratch-dir', scratch, '--url', url]);
  assert.equal(clean.exitCode, 3);
});

// ---- render ----

test('render bounces WAV offline, and deleting the session takes the folder LUNA created with it', { skip: SKIP_REASON }, async (t) => {
  const f = await startFakeLuna();
  t.after(() => f.close());

  const { argv, scratch, out } = renderArgv(f, 'ok', ['--insert', PLUGIN]);
  // See that the fake really creates the folder, and that the render could not have missed it.
  const folderSeenDuringRun = [];
  const origPost = f.engine.nodes.get('/sessions').commands.get('new_session');
  f.engine.nodes.get('/sessions').commands.set('new_session', (data, eng) => {
    const res = origPost(data, eng);
    folderSeenDuringRun.push(existsSync(join(data.directory_path, data.name, `${data.name}.luna`)));
    return res;
  });

  const { exitCode, json, notices } = await runJson(argv);
  assert.equal(exitCode, 0, JSON.stringify(json));
  assert.equal(json.ok, true);
  assert.ok(existsSync(out));
  assert.ok(json.render.peakDbfs !== null && Math.abs(json.render.peakDbfs - -6.02) < 0.1);
  assert.equal(json.cleanup.ok, true);
  assert.equal(json.cleanup.deleted, true);
  assert.deepEqual(folderSeenDuringRun, [true], 'LUNA created the session folder');
  assert.equal(existsSync(join(scratch, json.session.name)), false, 'and it is gone');
  assert.equal(json.cleanup.folder.removed, false, 'LUNA removed it with the session, not the tool');
  assert.equal(json.cleanup.folder.skipped, false, JSON.stringify(json.cleanup.folder));
  assert.deepEqual(json.inserts, [{ slot: 'effect_0', pluginId: PLUGIN, loaded: true, error: null }]);
  assert.deepEqual(json.engine.before, { bufferSize: 256, sampleRate: 48000 });
  assert.deepEqual(json.engine.after, json.engine.before);
  assert.equal(f.engine.children('/sessions').length, 0);
  assert.equal(f.engine.children('/workspace/sessions').length, 0);

  // The note printed before the session was created names everything needed to clean up by hand.
  assert.equal(notices.length, 1);
  assert.ok(notices[0].includes(json.session.name));
  assert.ok(notices[0].includes(json.session.packageUid));
  assert.ok(notices[0].includes(scratch));
  assert.match(notices[0], /luna-tools clean/);
});

test('render --keep leaves the session; clean then saves, closes and deletes it and its folder', { skip: SKIP_REASON }, async (t) => {
  const f = await startFakeLuna();
  t.after(() => f.close());

  const { argv, scratch } = renderArgv(f, 'keep', ['--keep']);
  const r = await runJson(argv);
  assert.equal(r.exitCode, 0, JSON.stringify(r.json));
  assert.equal(r.json.cleanup.skipped, true);
  const folder = join(scratch, r.json.session.name);
  assert.equal(existsSync(join(folder, `${r.json.session.name}.luna`)), true, 'the kept session has its folder');
  assert.equal(f.engine.children('/sessions').length, 1, 'and is still open');
  assert.equal(f.engine.children('/workspace/sessions').length, 1);

  const c = await runJson(['clean', '--scratch-dir', scratch, '--url', f.url]);
  assert.equal(c.exitCode, 0, JSON.stringify(c.json));
  assert.equal(c.json.reportOnly, false);
  assert.deepEqual(c.json.closedSessions.map((s) => s.name), [r.json.session.name]);
  assert.equal(c.json.removedSessions.length, 1);
  assert.deepEqual(c.json.removedFolders, [], 'LUNA removed the folder with the session');
  assert.deepEqual(c.json.warnings, []);
  assert.equal(existsSync(folder), false);
  assert.equal(f.engine.children('/sessions').length, 0);
  assert.equal(f.engine.children('/workspace/sessions').length, 0);
});

test('render asks for the sample rate again after the export', { skip: SKIP_REASON }, async (t) => {
  const f = await startFakeLuna();
  t.after(() => f.close());
  const renderCmds = f.engine.nodes.get('/renders').commands;
  const start = renderCmds.get('start');
  renderCmds.set('start', (data, eng) => {
    f.engine.nodes.get('/devices/mock_dev_1').properties.set('sample_rate', 96000); // and nobody is told
    return start(data, eng);
  });

  const { json } = await runJson(renderArgv(f, 'rate').argv);
  assert.equal(json.error, null, JSON.stringify(json.error));
  assert.deepEqual([json.engine.before.sampleRate, json.engine.after.sampleRate], [48000, 96000]);
});

test('render cleans up a session that was created even though new_session failed', { skip: SKIP_REASON }, async (t) => {
  const f = await startFakeLuna({ newSessionReplyLost: true });
  t.after(() => f.close());

  const { argv, scratch } = renderArgv(f, 'lost');
  const { exitCode, json } = await runJson(argv);
  assert.equal(exitCode, 1);
  assert.equal(json.error.code, 'luna_error');
  assert.equal(json.error.rawCode, 'uasrv.timeout');
  assert.equal(json.cleanup.ok, true, JSON.stringify(json.cleanup));
  assert.equal(json.cleanup.deleted, true);
  assert.equal(existsSync(join(scratch, json.session.name)), false, 'its folder is gone too');
  assert.equal(f.engine.children('/sessions').length, 0);
  assert.equal(f.engine.children('/workspace/sessions').length, 0);
});

test('render refuses when a foreign session is open, never leaks its name, and never tries to delete anything', { skip: SKIP_REASON }, async (t) => {
  const f = await startFakeLuna({ foreign: true });
  t.after(() => f.close());

  const { argv } = renderArgv(f, 'foreign');
  const { exitCode, json } = await runJson(argv);
  assert.equal(exitCode, 1);
  assert.equal(json.error.code, 'session_open');
  assert.equal(json.cleanup.skipped, true);
  assert.equal(json.session.created, false);
  assert.ok(!JSON.stringify(json).includes('Private Song'));
  assert.deepEqual(f.engine.children('/sessions'), ['foreign_1']);
  assert.equal(newSessionCalls(f).length, 0);
  assert.equal(deleteCalls(f).length, 0, 'no new_session was sent, so no delete is tried either');
});

test('render treats delete database_error as deleted when the row disappears, and removes the folder', { skip: SKIP_REASON }, async (t) => {
  const f = await startFakeLuna({ deleteQuirk: 'db-error-removes' });
  t.after(() => f.close());

  const { argv, scratch } = renderArgv(f, 'db-ok');
  mkdirSync(scratch, { recursive: true });
  const { exitCode, json } = await runJson(argv);
  assert.equal(exitCode, 0, JSON.stringify(json));
  assert.equal(json.cleanup.ok, true);
  assert.equal(json.cleanup.deleted, true);
  assert.equal(json.cleanup.databaseError, true);
  assert.ok(json.warnings.some((w) => w.includes('device.database_error')));
  assert.equal(f.engine.children('/workspace/sessions').length, 0);
  assert.equal(json.cleanup.folder.removed, true, 'LUNA left the folder behind, so the tool removed it');
  assert.equal(existsSync(join(scratch, json.session.name)), false);
});

test('render fails cleanup, and keeps the folder, when delete returns database_error and the row stays', { skip: SKIP_REASON }, async (t) => {
  const f = await startFakeLuna({ deleteQuirk: 'db-error-sticky' });
  t.after(() => f.close());

  const { argv, scratch } = renderArgv(f, 'db-sticky');
  const { exitCode, data } = await runFast(argv);
  assert.equal(exitCode, 1);
  assert.equal(data.cleanup.ok, false);
  assert.equal(data.cleanup.code, 'delete_failed');
  assert.equal(f.engine.children('/workspace/sessions').length, 1);
  assert.equal(existsSync(join(scratch, data.session.name)), true, 'the entry is still there, so is the folder');
  assert.match(formatRender(data), /luna-tools clean --scratch-dir/);
});

test('render still cleans up scratch session when bounce fails', { skip: SKIP_REASON }, async (t) => {
  const f = await startFakeLuna({ renderFail: true });
  t.after(() => f.close());

  const { argv, scratch } = renderArgv(f, 'fail');
  const { exitCode, json } = await runJson(argv);
  assert.equal(exitCode, 1);
  assert.ok(json.error);
  assert.equal(json.cleanup.ok, true);
  assert.equal(existsSync(join(scratch, json.session.name)), false);
  assert.equal(f.engine.children('/sessions').length, 0);
  assert.equal(f.engine.children('/workspace/sessions').length, 0);
});

test('render exports nothing when LUNA does not have a requested plugin', { skip: SKIP_REASON }, async (t) => {
  const f = await startFakeLuna();
  t.after(() => f.close());

  const { argv, out } = renderArgv(f, 'no-plugin', ['--insert', PLUGIN, '--insert', 'com.example.vst3.none']);
  const { exitCode, json } = await runJson(argv);
  assert.equal(exitCode, 1);
  assert.equal(json.error.code, 'plugin_load_failed');
  assert.equal(json.error.rawCode, 'mixer.missing_plug-in');
  assert.deepEqual(json.inserts.map((i) => i.loaded), [true, false]);
  assert.equal(existsSync(out), false);
  assert.equal(ourRenders(f).length, 0, 'no export was started');
  assert.equal(json.cleanup.leftBehind, false, JSON.stringify(json.cleanup));
});

for (const [request, hangOnce, code] of [
  ['a slot read', (verb, path) => verb === 'get' && path.endsWith('/effects/effect_0'), undefined],
  ['the insert request, nor take the plugin', (verb, path) => verb === 'post' && path.endsWith('/set_inserts'), 'plugin_load_timeout'],
]) {
  test(`render keeps asking until --plugin-timeout when LUNA does not answer ${request}`, { skip: SKIP_REASON }, async (t) => {
    const f = await startFakeLuna({ hangOnce });
    t.after(() => f.close());

    const { argv, out } = renderArgv(f, `unanswered-${code}`, ['--insert', PLUGIN, '--plugin-timeout', '2']);
    const { data } = await runRender({ ...parseArgs(argv), requestTimeoutMs: 700, notice: () => undefined });
    assert.ok(f.log.some((x) => x.hung), 'the request was left unanswered');
    assert.equal(data.error?.code, code, JSON.stringify(data.error));
    assert.deepEqual(data.inserts.map((i) => i.loaded), [!code]);
    assert.equal(existsSync(out), !code);
    assert.equal(data.cleanup.leftBehind, false, JSON.stringify(data.cleanup));
  });
}

// What the SDK remembers of a slot is not what LUNA says about it now, and an instance is not all there is to say.
for (const [what, change, code, rawCode] of [
  ['its track is deleted', (f, slot) => f.engine.removeNode(slot.replace(/\/effects\/.*/, '')), 'plugin_load_timeout', undefined],
  ['its session is closed', (f, slot) => f.engine.removeNode(slot.replace(/\/tracks\/.*/, '')), 'session_gone', undefined],
  ['it has no license', (f, slot) => f.engine.setValue(slot, 'plugin_license_error', 'mixer.plugin_not_licensed'), 'plugin_load_failed', 'mixer.plugin_not_licensed'],
  ['it is switched off', (f, slot) => f.engine.setValue(slot, 'plugin_power', false), 'plugin_load_timeout', undefined],
]) {
  test(`render exports nothing when a plugin had loaded, but then ${what}`, { skip: SKIP_REASON }, async (t) => {
    const f = await startFakeLuna();
    t.after(() => f.close());

    const { argv, out } = renderArgv(f, `later-${counter++}`, ['--insert', PLUGIN, '--settle', '1', '--plugin-timeout', '1.5']);
    const done = runJson(argv);
    const slot = await waitFor(() =>
      [...f.engine.nodes.keys()].find((path) => path.endsWith('/effects/effect_0') && f.engine.value(path, 'external_sdk_instance_id')),
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    change(f, slot);
    const { exitCode, json } = await done;
    assert.equal(exitCode, 1, JSON.stringify(json));
    assert.equal(json.error.code, code, JSON.stringify(json.error));
    assert.equal(json.error.rawCode, rawCode);
    assert.equal(json.inserts[0].loaded, false);
    assert.equal(json.inserts[0].error, rawCode ?? null);
    assert.equal(existsSync(out), false);
    assert.equal(json.cleanup.leftBehind, false, JSON.stringify(json.cleanup));
  });
}

test('render never closes a session somebody opened while LUNA was creating the scratch session', { skip: SKIP_REASON }, async (t) => {
  const f = await startFakeLuna();
  t.after(() => f.close());
  const sessionCmds = f.engine.nodes.get('/sessions').commands;
  const newSession = sessionCmds.get('new_session');
  sessionCmds.set('new_session', (data, eng) => {
    f.engine.addSession('somebodys', { name: 'Private Song', packageUid: 'e'.repeat(32) });
    return newSession(data, eng);
  });

  const { json } = await runJson(renderArgv(f, 'meanwhile').argv);
  assert.ok(f.engine.children('/sessions').includes('somebodys'), 'still open');
  assert.equal(json.error?.code, 'session_open', JSON.stringify(json));
  assert.equal(json.cleanup.leftBehind, true);
  assert.ok(!f.log.some((x) => /\/(load|close|delete)_session$|\/save/.test(x.path)), 'nothing was loaded, saved, closed or deleted');
});

test('render deletes nothing, and says so, when LUNA does not list the entry', { skip: SKIP_REASON }, async (t) => {
  const f = await startFakeLuna({ unlistedPackages: true });
  t.after(() => f.close());

  const { argv, scratch } = renderArgv(f, 'unlisted');
  const { exitCode, data } = await runFast(argv);
  assert.equal(exitCode, 1, 'leftovers are not a success: ' + JSON.stringify(data));
  assert.equal(data.cleanup.ok, true);
  assert.equal(data.cleanup.deleted, false);
  assert.equal(data.cleanup.reason, 'not_listed');
  assert.equal(deleteCalls(f).length, 0, 'no delete_session was sent');
  assert.ok(data.warnings.some((w) => /No workspace entry was found/.test(w) && /nothing was deleted/.test(w)));
  assert.equal(f.engine.children('/sessions').length, 0, 'the session was closed');
  assert.equal(f.engine.children('/workspace/sessions').length, 1, 'its package is still there');
  assert.equal(existsSync(join(scratch, data.session.name, `${data.session.name}.luna`)), true, 'and so is its folder');

  const text = formatRender(data);
  assert.match(text, /no workspace entry found/i);
  assert.match(text, /nothing was deleted/);
  assert.match(text, /luna-tools clean --scratch-dir/);
  assert.doesNotMatch(text, /deleted scratch session/);
});

// ---- other people's renders are never aborted ----

test('render leaves an export somebody else started alone, on success and on failure', { skip: SKIP_REASON }, async (t) => {
  const ok = await startFakeLuna({ foreignRender: true });
  t.after(() => ok.close());
  const a = await runJson(renderArgv(ok, 'foreign-render-ok').argv);
  assert.equal(a.exitCode, 0, JSON.stringify(a.json));
  assert.equal(renderState(ok, 'foreign_render'), 'running', 'their export was not aborted');

  const bad = await startFakeLuna({ foreignRender: true, renderFail: true });
  t.after(() => bad.close());
  const b = await runJson(renderArgv(bad, 'foreign-render-fail').argv);
  assert.equal(b.exitCode, 1);
  assert.equal(renderState(bad, 'foreign_render'), 'running');
});

test('render that runs out of time aborts only its own export', { skip: SKIP_REASON }, async (t) => {
  const f = await startFakeLuna({ foreignRender: true, renderHang: true });
  t.after(() => f.close());

  const { argv } = renderArgv(f, 'hang');
  const { exitCode, data } = await runFast(argv);
  assert.equal(exitCode, 1);
  assert.equal(data.error.code, 'render_failed', JSON.stringify(data.error));
  assert.equal(data.cleanup.ok, true, JSON.stringify(data.cleanup));
  const mine = ourRenders(f);
  assert.equal(mine.length, 1);
  assert.equal(renderState(f, mine[0]), 'aborted', 'its own export was aborted');
  assert.equal(renderState(f, 'foreign_render'), 'running', 'the other export was not');
});

test('render aborts its own export, and only that, when LUNA did not confirm its start in time', { skip: SKIP_REASON }, async (t) => {
  const f = await startFakeLuna({ foreignRender: true, renderHang: true, loseReply: (verb, path) => path === '/renders/start' });
  t.after(() => f.close());

  const { argv } = renderArgv(f, 'start-lost', ['--realtime']);
  const { data } = await runFast(argv, { requestTimeoutMs: 700 });
  assert.equal(data.error.code, 'render_failed', JSON.stringify(data.error));
  assert.equal(data.error.rawCode, 'timeout');
  assert.equal(renderState(f, ourRenders(f)[0]), 'aborted');
  assert.equal(renderState(f, 'foreign_render'), 'running');
  assert.equal(data.cleanup.leftBehind, false, JSON.stringify(data.cleanup));
});

test('render --keep also aborts its own unfinished export, and still only that one', { skip: SKIP_REASON }, async (t) => {
  const f = await startFakeLuna({ foreignRender: true, renderHang: true });
  t.after(() => f.close());

  const { argv } = renderArgv(f, 'hang-keep', ['--keep']);
  const { data } = await runFast(argv);
  assert.equal(data.cleanup.skipped, true);
  assert.equal(renderState(f, ourRenders(f)[0]), 'aborted');
  assert.equal(renderState(f, 'foreign_render'), 'running');
});

// ---- interrupts and lost connections ----

test('an interrupt while render waits makes it clean up first, then report exit code 130', { skip: SKIP_REASON }, async (t) => {
  const f = await startFakeLuna();
  t.after(() => f.close());

  const { argv, scratch } = renderArgv(f, 'int-settle', ['--settle', '60']);
  const t0 = Date.now();
  const run = interruptible(argv);
  // The clip is the last thing render does before it settles; the signal must land in the settle wait.
  await waitFor(() => f.log.some((x) => x.path?.endsWith('/insert_clip')));
  await new Promise((resolve) => setTimeout(resolve, 500));
  run.proc.emit('SIGINT');
  const { exitCode, json } = await run.done;

  assert.ok(Date.now() - t0 < 30_000, 'did not wait out the 60 s settle time');
  assert.equal(run.w.exitCode, 130);
  assert.equal(exitCode, 130);
  assert.equal(json.ok, false);
  assert.equal(json.error.code, 'interrupted');
  assert.equal(json.cleanup.ok, true, JSON.stringify(json.cleanup));
  assert.equal(json.cleanup.deleted, true);
  assert.equal(f.engine.children('/sessions').length, 0);
  assert.equal(f.engine.children('/workspace/sessions').length, 0);
  assert.equal(existsSync(join(scratch, json.session.name)), false);
});

test('an interrupt during the export aborts that export (only), cleans up, and reports it', { skip: SKIP_REASON }, async (t) => {
  const f = await startFakeLuna({ renderHang: true, foreignRender: true });
  t.after(() => f.close());

  const { argv, scratch } = renderArgv(f, 'int-render');
  const run = interruptible(argv);
  await waitFor(() => ourRenders(f).some((id) => renderState(f, id) === 'running'));
  await new Promise((resolve) => setTimeout(resolve, 300)); // let render reach its wait for the export
  run.proc.emit('SIGTERM');
  const { exitCode, json } = await run.done;

  assert.equal(run.w.exitCode, 143);
  assert.equal(exitCode, 143);
  assert.equal(json.error.code, 'interrupted');
  assert.equal(json.cleanup.ok, true, JSON.stringify(json.cleanup));
  assert.equal(renderState(f, ourRenders(f)[0]), 'aborted');
  assert.equal(renderState(f, 'foreign_render'), 'running');
  assert.equal(f.engine.children('/sessions').length, 0);
  assert.equal(f.engine.children('/workspace/sessions').length, 0);
  assert.equal(existsSync(join(scratch, json.session.name)), false);
});

test('an interrupt that arrives before the session exists leaves nothing behind and sends no delete', { skip: SKIP_REASON }, async (t) => {
  const f = await startFakeLuna();
  t.after(() => f.close());

  const { argv } = renderArgv(f, 'int-early');
  const proc = new EventEmitter();
  const w = watchSignals(proc, { write: () => undefined, exit: () => undefined });
  proc.emit('SIGINT'); // before the command even connects
  const res = await runCli([...argv, '--json'], { signal: w.signal, notice: () => undefined });
  assert.equal(res.exitCode, 130);
  assert.equal(JSON.parse(res.stdout).code, 'interrupted');
  assert.equal(newSessionCalls(f).length, 0);
  assert.equal(deleteCalls(f).length, 0);
});

// LUNA stops answering one request; the interrupt must not wait for that request to time out.
// The first two cases are before new_session, the others after it (then cleanup runs first).
for (const [step, hangOnce, created] of [
  ['refuseForeign', (verb, path) => verb === 'get' && path === '/sessions', false],
  ['packageRow', (verb, path) => verb === 'post' && path === '/workspace/query', false],
  ['newTrack', (verb, path) => verb === 'post' && path.endsWith('/new_track'), true],
  ['clearChannel', (verb, path) => verb === 'get' && /\/tracks\/[^/]+\/effects$/.test(path), true],
  ['insertClip', (verb, path) => verb === 'post' && path.endsWith('/insert_clip'), true],
]) {
  test(`an interrupt while LUNA does not answer render's ${step} ends the wait at once, cleans up, exit code 130`, { skip: SKIP_REASON }, async (t) => {
    const f = await startFakeLuna({ hangOnce });
    t.after(() => f.close());

    const { argv, scratch } = renderArgv(f, `hang-${step}`, ['--insert', PLUGIN]);
    const interrupt = new AbortController();
    // A request LUNA never answers ends after requestTimeoutMs; the interrupt must not wait for that.
    const done = runRender({ ...parseArgs(argv), requestTimeoutMs: 8000, signal: interrupt.signal, notice: () => undefined });
    await waitFor(() => f.log.some((x) => x.hung));
    await new Promise((resolve) => setTimeout(resolve, 200));
    const t0 = Date.now();
    interrupt.abort(new ToolError('interrupted', 'Interrupted by SIGINT.', 130));
    const { exitCode, data } = await done;

    assert.ok(Date.now() - t0 < 4000, `took ${Date.now() - t0} ms after the interrupt`);
    assert.equal(exitCode, 130, JSON.stringify(data));
    assert.equal(data.error.code, 'interrupted');
    assert.equal(data.session.created, created);
    if (created) {
      assert.equal(data.cleanup.ok, true, JSON.stringify(data.cleanup));
      assert.equal(existsSync(join(scratch, data.session.name)), false);
    } else {
      assert.equal(newSessionCalls(f).length, 0, 'nothing was created');
    }
    assert.equal(f.engine.children('/sessions').length, 0);
    assert.equal(f.engine.children('/workspace/sessions').length, 0);
  });
}

test('render hands LUNA the real path of a scratch dir reached through a link, and cleans up through it', { skip: SKIP_REASON }, async (t) => {
  const real = join(TMP, 'scratch-real');
  mkdirSync(real, { recursive: true });
  const link = join(TMP, 'scratch-via-link');
  try {
    symlinkSync(real, link, process.platform === 'win32' ? 'junction' : 'dir');
  } catch {
    t.skip('cannot create directory symlinks or junctions here');
    return;
  }
  const f = await startFakeLuna();
  t.after(() => f.close());
  const directories = [];
  const sessionCmds = f.engine.nodes.get('/sessions').commands;
  const origNewSession = sessionCmds.get('new_session');
  sessionCmds.set('new_session', (data, eng) => {
    directories.push(data.directory_path);
    return origNewSession(data, eng);
  });

  const { argv } = renderArgv(f, 'linked');
  argv[argv.indexOf('--scratch-dir') + 1] = link;
  const { exitCode, json, notices } = await runJson(argv);
  assert.equal(exitCode, 0, JSON.stringify(json));
  assert.deepEqual(directories, [realpathSync(real)]);
  assert.equal(json.session.scratchDir, realpathSync(real));
  assert.ok(notices[0].includes(realpathSync(real)));
  assert.equal(json.cleanup.deleted, true);
  assert.equal(json.cleanup.folder.skipped, false, JSON.stringify(json.cleanup));
  assert.equal(existsSync(join(real, json.session.name)), false);
});

test('clean stops at an interrupt, with exit code 130', { skip: SKIP_REASON }, async (t) => {
  const f = await startFakeLuna();
  t.after(() => f.close());

  const proc = new EventEmitter();
  const w = watchSignals(proc, { write: () => undefined, exit: () => undefined });
  proc.emit('SIGINT');
  const res = await runCli(['clean', '--scratch-dir', join(TMP, 'scratch-int-clean'), '--url', f.url, '--json'], { signal: w.signal });
  assert.equal(res.exitCode, 130);
  assert.equal(JSON.parse(res.stdout).code, 'interrupted');
});

test('losing the connection mid-render still reports which session was left, with exit code 3', { skip: SKIP_REASON }, async (t) => {
  const f = await startFakeLuna({ renderHang: true });
  t.after(() => f.close());

  // A short export limit: the SDK keeps a timer of that length for a wait nobody can cancel any more.
  const { argv, scratch } = renderArgv(f, 'drop');
  const notices = [];
  const done = runRender({ ...parseArgs(argv), renderMs: 4000, notice: (text) => notices.push(text) });
  await waitFor(() => ourRenders(f).some((id) => renderState(f, id) === 'running'));
  await f.close();
  const { exitCode, data } = await done;

  assert.equal(exitCode, 3, JSON.stringify(data));
  assert.ok(data.error, 'the failure is in the report');
  assert.match(data.session.name, /^LunaToolsScratch-/);
  assert.match(data.session.packageUid, /^[0-9a-f]{32}$/);
  assert.equal(data.session.scratchDir, scratch);
  assert.equal(data.cleanup.ok, false, 'cleanup could not run over a dead connection');
  assert.ok(notices[0].includes(data.session.name));
  assert.match(formatRender(data), /luna-tools clean --scratch-dir/);
});

// The real entry point, with the signal handlers bin/luna-tools.mjs installs. The signal is
// delivered with process.emit() by a preload, which works the same on every platform.
// `signalByte` is what to write to the child's stdin once its export is running ('I' = SIGINT,
// 'T' = SIGTERM), or null to do nothing and let `afterRunning(child)` act instead.
async function runBin(f, tag, signalByte, { afterRunning, timeoutMs = 40_000 } = {}) {
  const { argv, scratch } = renderArgv(f, tag);
  const child = spawn(process.execPath, ['--import', SIGNAL_PRELOAD, BIN, ...argv, '--json'], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, LUNA_SDK: process.env.LUNA_SDK },
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (c) => {
    stdout += c;
  });
  child.stderr.on('data', (c) => {
    stderr += c;
  });
  const closed = new Promise((resolve) => child.on('close', (code, signal) => resolve({ code, signal })));
  let timer;
  try {
    await waitFor(() => ourRenders(f).some((id) => renderState(f, id) === 'running'));
    await new Promise((resolve) => setTimeout(resolve, 300)); // let it reach its wait for the export
    const t0 = Date.now();
    if (signalByte) child.stdin.write(signalByte);
    if (afterRunning) await afterRunning(child);
    const result = await Promise.race([
      closed,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`child did not exit within ${timeoutMs} ms; stderr: ${stderr}`)), timeoutMs);
      }),
    ]);
    return { ...result, stdout, stderr, scratch, exitMs: Date.now() - t0 };
  } finally {
    clearTimeout(timer);
    child.kill();
  }
}

for (const [byte, name, code] of [['I', 'SIGINT', 130], ['T', 'SIGTERM', 143]]) {
  test(`bin: ${name} during an export cleans up first, then exits with ${code}`, { skip: SKIP_REASON }, async (t) => {
    const f = await startFakeLuna({ renderHang: true, foreignRender: true });
    t.after(() => f.close());

    const res = await runBin(f, `bin-${name}`, byte);
    assert.equal(res.code, code, `stderr: ${res.stderr}`);
    const json = JSON.parse(res.stdout);
    assert.equal(json.error.code, 'interrupted');
    assert.equal(json.cleanup.ok, true, JSON.stringify(json.cleanup));
    assert.match(res.stderr, new RegExp(`Received ${name}`));
    assert.ok(res.stderr.includes(json.session.name), 'the up-front note named the session');
    assert.ok(res.stderr.includes(json.session.packageUid));
    assert.equal(f.engine.children('/sessions').length, 0);
    assert.equal(f.engine.children('/workspace/sessions').length, 0);
    assert.equal(existsSync(join(res.scratch, json.session.name)), false);
    assert.equal(renderState(f, 'foreign_render'), 'running');
  });
}

test('bin: losing the connection mid-export ends the process promptly, with exit code 3 and a report', { skip: SKIP_REASON }, async (t) => {
  const f = await startFakeLuna({ renderHang: true });
  t.after(() => f.close());

  // The export limit is about a minute here; the process must not wait for the SDK to give up on it.
  const res = await runBin(f, 'bin-drop', null, { afterRunning: () => f.close(), timeoutMs: 20_000 });
  assert.equal(res.code, 3, `stderr: ${res.stderr}`);
  assert.ok(res.exitMs < 15_000, `took ${res.exitMs} ms to exit`);
  const json = JSON.parse(res.stdout);
  assert.equal(json.ok, false);
  assert.ok(res.stderr.includes(json.session.name));
  assert.equal(json.cleanup.ok, false);
});

// ---- clean ----

test('clean removes leftover scratch sessions and folders; report-only when a foreign session is open', { skip: SKIP_REASON }, async (t) => {
  const scratch = join(TMP, 'scratch-clean');
  mkdirSync(scratch, { recursive: true });
  const name = makeSessionName(new Date('2026-12-20T01:01:01.123Z'), '1234');
  const orphanName = makeSessionName(new Date('2026-12-20T02:02:02.456Z'), '5678');
  const pkgUid = '1'.repeat(32);

  // Report-only when a foreign session is open.
  const f1 = await startFakeLuna({ foreign: true });
  t.after(() => f1.close());
  const leftoverDir = f1.addScratchLeftover({ name, uid: pkgUid, directory: scratch });
  const orphanDir = f1.addScratchLeftover({ name: orphanName, directory: scratch, folderOnly: true });

  const r1 = await runJson(['clean', '--scratch-dir', scratch, '--url', f1.url]);
  assert.equal(r1.exitCode, 1);
  assert.equal(r1.json.reportOnly, true);
  assert.equal(r1.json.workspaceSessions.length, 1);
  assert.equal(r1.json.diskFolders.length, 2);
  assert.ok(existsSync(leftoverDir));
  assert.ok(existsSync(orphanDir));
  assert.deepEqual(f1.engine.children('/sessions'), ['foreign_1']);
  assert.equal(deleteCalls(f1).length, 0);

  // Cleans up when no session is open: LUNA takes the entry's folder with the entry, clean removes the orphan.
  const f2 = await startFakeLuna();
  t.after(() => f2.close());
  f2.addScratchLeftover({ name, uid: pkgUid, directory: scratch, folderOnly: false });

  const r2 = await runJson(['clean', '--scratch-dir', scratch, '--url', f2.url]);
  assert.equal(r2.exitCode, 0, JSON.stringify(r2.json));
  assert.equal(r2.json.removedSessions.length, 1);
  assert.deepEqual(r2.json.removedFolders, [orphanDir]);
  assert.equal(existsSync(leftoverDir), false);
  assert.equal(existsSync(orphanDir), false);
  assert.equal(f2.engine.children('/workspace/sessions').length, 0);
});

test('clean keeps the folder of an entry it could not delete, and still removes real orphans', { skip: SKIP_REASON }, async (t) => {
  const scratch = join(TMP, 'scratch-clean-sticky');
  mkdirSync(scratch, { recursive: true });
  const stuckName = makeSessionName(new Date('2026-12-20T03:03:03.001Z'), 'a1b2');
  const orphanName = makeSessionName(new Date('2026-12-20T03:03:04.002Z'), 'c3d4');
  const lookalike = 'LunaToolsScratch-do-not-touch';

  const f = await startFakeLuna({ deleteQuirk: 'db-error-sticky' });
  t.after(() => f.close());
  const stuckDir = f.addScratchLeftover({ name: stuckName, uid: '2'.repeat(32), directory: scratch });
  const orphanDir = f.addScratchLeftover({ name: orphanName, directory: scratch, folderOnly: true });
  const lookalikeDir = f.addScratchLeftover({ name: lookalike, directory: scratch, folderOnly: true });

  const { exitCode, data } = await runFast(['clean', '--scratch-dir', scratch, '--url', f.url]);
  assert.equal(exitCode, 1);
  assert.equal(data.failed.length, 1);
  assert.equal(data.failed[0].name, stuckName);
  assert.equal(f.engine.children('/workspace/sessions').length, 1, 'the entry is still in LUNA');
  assert.equal(existsSync(stuckDir), true, 'so its folder stays');
  assert.equal(existsSync(lookalikeDir), true, 'a name that is not in the generated format stays');
  assert.equal(existsSync(orphanDir), false, 'a real orphan goes');
  assert.deepEqual(data.removedFolders, [orphanDir]);
});

test('clean leaves an open session alone when its name or its package folder does not fit this tool', { skip: SKIP_REASON }, async (t) => {
  const scratch = join(TMP, 'scratch-clean-open');
  const elsewhere = join(TMP, 'elsewhere');
  mkdirSync(scratch, { recursive: true });
  mkdirSync(elsewhere, { recursive: true });
  const ours = makeSessionName(new Date('2026-12-20T04:04:04.004Z'), 'e5f6');

  // Right name format, but the package lives somewhere else.
  const f1 = await startFakeLuna();
  t.after(() => f1.close());
  const elsewhereDir = f1.addScratchLeftover({ name: ours, uid: '3'.repeat(32), directory: elsewhere, open: true });
  const r1 = await runJson(['clean', '--scratch-dir', scratch, '--url', f1.url]);
  assert.equal(r1.exitCode, 1);
  assert.equal(r1.json.reportOnly, true);
  assert.equal(r1.json.foreignOpen, 1);
  assert.equal(f1.engine.children('/sessions').length, 1, 'still open');
  assert.equal(f1.engine.children('/workspace/sessions').length, 1);
  assert.equal(existsSync(elsewhereDir), true);
  assert.equal(deleteCalls(f1).length, 0);
  assert.ok(!JSON.stringify(r1.json).includes(ours), 'their session\'s name is not reported');

  // In the scratch dir, but a name that is only prefixed alike.
  const f2 = await startFakeLuna();
  t.after(() => f2.close());
  const mineDir = f2.addScratchLeftover({ name: 'LunaToolsScratch-mine', uid: '4'.repeat(32), directory: scratch, open: true });
  const r2 = await runJson(['clean', '--scratch-dir', scratch, '--url', f2.url]);
  assert.equal(r2.exitCode, 1);
  assert.equal(r2.json.reportOnly, true);
  assert.equal(f2.engine.children('/sessions').length, 1);
  assert.equal(existsSync(mineDir), true);
  assert.equal(deleteCalls(f2).length, 0);
});

test('clean saves, closes and deletes a stuck-open luna-tools session of an earlier, killed run', { skip: SKIP_REASON }, async (t) => {
  const scratch = join(TMP, 'scratch-clean-killed');
  mkdirSync(scratch, { recursive: true });
  const name = makeSessionName(new Date('2026-12-20T05:05:05.005Z'), '0a0b');

  const f = await startFakeLuna();
  t.after(() => f.close());
  const dir = f.addScratchLeftover({ name, uid: '5'.repeat(32), directory: scratch, open: true });
  assert.equal(f.engine.children('/sessions').length, 1);

  // render would refuse now, and say what to do.
  const blocked = await runJson(renderArgv(f, 'blocked').argv);
  assert.equal(blocked.exitCode, 1);
  assert.equal(blocked.json.error.code, 'session_open');
  assert.match(blocked.json.error.message, /luna-tools clean/);

  const { exitCode, json } = await runJson(['clean', '--scratch-dir', scratch, '--url', f.url]);
  assert.equal(exitCode, 0, JSON.stringify(json));
  assert.deepEqual(json.closedSessions.map((s) => s.name), [name]);
  assert.equal(json.removedSessions.length, 1);
  assert.deepEqual(json.removedFolders, [], 'LUNA removed the folder with the session');
  assert.equal(f.engine.children('/sessions').length, 0);
  assert.equal(f.engine.children('/workspace/sessions').length, 0);
  assert.equal(existsSync(dir), false);
});
