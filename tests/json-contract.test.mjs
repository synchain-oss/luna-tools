// What a calling program relies on (docs/JSON.md): one JSON object whatever happens, one place
// for errors, a closed list of codes, the facts of a render, and --exit-with-stdin. No SDK needed.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { after, test } from 'node:test';
import { parseArgs } from '../src/args.mjs';
import { runCli } from '../src/cli.mjs';
import { runRender } from '../src/commands/render.mjs';
import { ERROR_CODES, EXIT, ToolError, exitCodeOf } from '../src/errors.mjs';
import { makeSessionName } from '../src/paths.mjs';
import { watchSignals } from '../src/signals.mjs';
import { listenOnUsablePort, writeFloatWav } from './fake-luna.mjs';
import { installStub, makeFolder, makeStubSdkDir, realTempDir, rowPathOf } from './stub-luna.mjs';
import { makeRenderStub } from './stub-render.mjs';

const TMP = realTempDir('luna-tools-json-');
const SDK_DIR = makeStubSdkDir();
after(() => {
  rmSync(TMP, { recursive: true, force: true });
  rmSync(SDK_DIR, { recursive: true, force: true });
});
const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const VERSION = JSON.parse(read('package.json')).version;
const WAV = join(TMP, 'in.wav');
writeFloatWav(WAV, 48000, new Float32Array(4800).fill(0.5));
const A = 'com.example.vst3.a';
const B = 'com.example.vst3.b';

/** What holds for every single run with --json. Returns the object. */
function checkContract(stdout, exitCode) {
  assert.match(stdout, /^\{.*\}\n$/, 'one object on one line, nothing else');
  const json = JSON.parse(stdout);
  assert.equal(json.outputVersion, 1);
  assert.equal(json.versions.lunaTools, VERSION);
  assert.equal(json.ok, exitCode === 0, stdout);
  if (json.ok) {
    assert.equal(json.error, null);
  } else {
    assert.ok(ERROR_CODES[json.error.code]?.includes(exitCode), `${json.error.code} with exit code ${exitCode}`);
    assert.equal(typeof json.error.message, 'string');
  }
  return json;
}

/** Run with --json against a stand-in for LUNA; `connect` replaces its connect(). */
async function run(argv, stub = makeRenderStub(), { connect, ...ctx } = {}) {
  installStub(stub.luna, { connect });
  const res = await runCli([...argv, '--sdk', SDK_DIR, '--json'], { notice: () => undefined, ...ctx });
  return { exitCode: res.exitCode, json: checkContract(res.stdout, res.exitCode), stub };
}

/** Run `render` with limits the command line does not have. */
async function runWith(limits, argv, stub) {
  installStub(stub.luna);
  return (await runRender({ ...parseArgs([...argv, '--sdk', SDK_DIR]), notice: () => undefined, ...limits })).data;
}

/** The error the SDK rejects a request with that LUNA did not answer in time. */
const noAnswer = () => Object.assign(new Error('did not answer'), { code: 'timeout' });
const sigint = () => new ToolError('interrupted', 'Interrupted by SIGINT.', EXIT.SIGINT);

let counter = 0;
function renderArgs(...extra) {
  counter += 1;
  const scratch = join(TMP, `scratch-${counter}`);
  const out = join(TMP, `out-${counter}.wav`);
  return { scratch, out, argv: ['render', '--wav', WAV, '--out', out, '--settle', '0', '--scratch-dir', scratch, ...extra] };
}

// ---- The error codes ----

test('every error code in the source is in ERROR_CODES and in the table of docs/JSON.md, with the same exit codes, and the other way round', () => {
  const table = {};
  for (const [, code, exits] of read('docs/JSON.md').matchAll(/^\| `([a-z_]+)` \| ([\d, ]+) \|/gm)) {
    assert.equal(table[code], undefined, `${code} is in the table twice`);
    table[code] = exits.split(',').map(Number);
  }
  assert.deepEqual(table, ERROR_CODES);

  const used = new Set();
  const root = new URL('../src/', import.meta.url);
  for (const file of readdirSync(root, { recursive: true }).filter((f) => f.endsWith('.mjs'))) {
    const source = readFileSync(new URL(file.replaceAll('\\', '/'), root), 'utf8');
    const calls = source.split(/new ToolError\(|(?<!function )stepError\(/).slice(1);
    for (const call of calls) {
      const code = /^\s*'([a-z_]+)',/.exec(call)?.[1];
      if (file === 'errors.mjs' && !code) continue; // stepError() itself passes its own argument on
      assert.ok(ERROR_CODES[code], `${file}: "${code ?? call.slice(0, 40)}" is not a code of ERROR_CODES`);
      used.add(code);
      const exit = /EXIT\.(\w+)/.exec(call.slice(0, call.indexOf(');')))?.[1];
      if (exit) assert.deepEqual([EXIT[exit]], ERROR_CODES[code], `${file}: exit code of ${code}`);
    }
    for (const [, code] of source.matchAll(/\{ code: '(\w+)', message/g)) used.add(code); // errorInfo()
  }
  assert.deepEqual([...used].sort(), Object.keys(ERROR_CODES).sort());
});

test('a code of LUNA or Node goes to rawCode; error.code stays in the list', async () => {
  const failing = (err) => {
    const stub = makeRenderStub();
    stub.luna.plugins = { reload: async () => Promise.reject(err) };
    return stub;
  };
  const luna = await run(['plugins', 'x'], failing(Object.assign(new Error('no'), { code: 'uasrv.default_error' })));
  assert.deepEqual(luna.json.error, { code: 'luna_error', message: 'no', rawCode: 'uasrv.default_error' });
  assert.equal(luna.json.code, 'luna_error', 'the place 0.1.0 had it');
  const system = await run(['plugins', 'x'], failing(Object.assign(new Error('no'), { code: 'EACCES', syscall: 'open' })));
  assert.deepEqual(system.json.error, { code: 'internal', message: 'no', rawCode: 'EACCES' });
  const bug = await run(['plugins', 'x'], failing(new TypeError('oops')));
  assert.deepEqual(bug.json.error, { code: 'internal', message: 'oops' });

  // Also when luna-tools has a code of its own for what went wrong.
  const broken = join(TMP, 'broken-sdk');
  mkdirSync(broken);
  writeFileSync(join(broken, 'index.cjs'), "require('./missing.cjs');");
  const { stdout, exitCode } = await runCli(['status', '--sdk', broken, '--json']);
  const { error } = checkContract(stdout, exitCode);
  assert.deepEqual([error.code, error.rawCode], ['sdk_load_failed', 'MODULE_NOT_FOUND']);
  const unreadable = await run(['render', '--wav', TMP, '--out', join(TMP, 'never.wav')]);
  assert.deepEqual([unreadable.json.error.code, unreadable.json.error.rawCode], ['bad_args', 'EISDIR']);
});

// ---- One object, whatever happens ----

test('one JSON object for success, help, a usage error, and results that are no success', async () => {
  const status = await run(['status']);
  assert.equal(status.exitCode, 0);
  assert.equal(status.json.command, 'status');
  assert.deepEqual(status.json.versions, { lunaTools: VERSION, luna: '3.1.3.4723', sdk: '9.9.9' });
  assert.equal(status.json.sampleRate, 48000);

  assert.match((await run(['--help'])).json.help, /--exit-with-stdin/);
  assert.equal((await run(['render', '--wav'])).json.error.code, 'bad_args');

  const stub = makeRenderStub();
  stub.luna.plugins = { reload: async () => undefined, items: [] };
  const plugins = await run(['plugins', 'nothing', '--cache', join(TMP, 'none.json')], stub);
  assert.equal(plugins.json.error.code, 'plugin_not_listed');
  assert.equal(plugins.json.verdict, 'not-found');

  // Nothing was found, but nobody looked either: say so instead of naming a cache that was not read.
  assert.match(plugins.json.error.message, /VST3 cache was not read \(missing\)/);
  writeFileSync(join(TMP, 'broken.json'), '{');
  const broken = await run(['plugins', 'nothing', '--cache', join(TMP, 'broken.json')], stub);
  assert.match(broken.json.hint, /VST3 cache was not read \(unreadable\)/);
  writeFileSync(join(TMP, 'empty.json'), '{"modules":[]}');
  const read = await run(['plugins', 'nothing', '--cache', join(TMP, 'empty.json')], stub);
  assert.match(read.json.hint, /in \/plugins or in the VST3 cache/);

  const foreign = () => makeRenderStub({ sessions: [{ name: 'Private Song', packageUid: 'f', packagePath: '/x/Private Song.luna' }] });
  for (const argv of [renderArgs().argv, ['clean', '--scratch-dir', join(TMP, 'c')]]) {
    const { exitCode, json } = await run(argv, foreign());
    assert.equal(exitCode, 1);
    assert.equal(json.error.code, 'session_open', argv[0]);
    assert.doesNotMatch(JSON.stringify(json), /Private Song/);
  }
});

test('render: the hint to run clean says that another run may still need its session', async () => {
  const { json } = await run(renderArgs().argv, makeRenderStub({ sessions: [{ name: makeSessionName(), packageUid: 'f' }] }));
  assert.equal(json.error.code, 'session_open');
  assert.match(json.error.message, /still running.*If no other run is active, "luna-tools clean"/);
});

test('exit code 3: the codes tell a missing LUNA, a failed connection and a lost one apart', async (t) => {
  const refuse = (code) => async () => Promise.reject(Object.assign(new Error('refused'), { code }));
  const server = createServer((socket) => socket.on('error', () => undefined));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const url = `ws://127.0.0.1:${server.address().port}`;
  // The SDK says "not_running" in both cases; something that answers at the address makes the difference.
  const hung = await run(['status', '--url', url], undefined, { connect: refuse('not_running') });
  assert.equal(hung.json.error.code, 'connect_failed');
  await new Promise((resolve) => server.close(resolve));
  const none = await run(['status', '--url', url], undefined, { connect: refuse('not_running') });
  assert.equal(none.json.error.code, 'not_running');
  assert.equal(none.json.versions.sdk, '9.9.9', 'known before the connection is');
  assert.equal(none.json.versions.luna, null);

  const other = await run(['status', '--url', url], undefined, { connect: refuse('no_websocket') });
  assert.equal(other.json.error.code, 'connect_failed');
  assert.equal(other.json.error.rawCode, 'no_websocket');

  const stub = makeRenderStub();
  stub.luna.sessions.ready = async () => stub.drop();
  assert.equal((await run(['status', '--url', url], stub)).json.error.code, 'disconnected');
});

test('the fake LUNA does not listen on a port its clients refuse, nor on the one of a real LUNA', async () => {
  const offered = [6666, 4718, 40000];
  let closed = 0;
  const server = {
    listen: (_port, _host, ready) => ready(),
    address: () => ({ port: offered[closed] }),
    close: (done) => done((closed += 1)),
  };
  assert.equal(await listenOnUsablePort(server), 40000);
});

// ---- The facts of a render ----

test('render reports the plugins, the engine before and after the export, and that nothing is left', async () => {
  const online = { bufferSize: 128, devices: [{ rate: 48000 }, { rate: 44100, online: false }, { rate: undefined }] };
  const mixed = { bufferSize: 1024, devices: [{ rate: 48000 }, { rate: 96000 }] };
  const partly = { bufferSize: 128, devices: [{ rate: 48000 }, { rate: 96000, fails: true }] };
  const { argv, scratch, out } = renderArgs('--insert', A);
  const { exitCode, json } = await run(argv, makeRenderStub({ engine: [online, mixed] }));
  assert.equal(exitCode, 0, JSON.stringify(json));
  assert.deepEqual(json.inserts, [{ slot: 'effect_0', pluginId: A, loaded: true, error: null }]);
  assert.deepEqual(json.engine.before, { bufferSize: 128, sampleRate: 48000 });
  assert.deepEqual(json.engine.after, { bufferSize: 1024, sampleRate: null }, 'two rates: not known which one counts');
  assert.equal(json.render.out, out);
  assert.equal(json.cleanup.removed, true);
  assert.equal(json.cleanup.leftBehind, false);
  assert.deepEqual(readdirSync(scratch), []);

  const { json: status } = await run(['status'], makeRenderStub({ engine: [partly, partly] }));
  assert.equal(status.sampleRate, null, 'one device cannot be read: it may have another rate');
});

test('devices: a list LUNA did not give is null, not empty', async () => {
  const stub = makeRenderStub();
  const unanswered = async () => Promise.reject(noAnswer());
  stub.luna.drivers = { load: async () => undefined, connected: { value: [] } };
  stub.luna.devices.load = unanswered;
  const { json } = await run(['devices'], stub);
  assert.deepEqual([json.drivers, json.devices], [[], null]);
  stub.luna.drivers.connected.value = undefined;
  assert.equal((await run(['devices'], stub)).json.drivers, null, 'an answer without the list');
  stub.luna.drivers.load = unanswered;
  assert.equal((await run(['devices'], stub)).json.drivers, null);
  const text = await runCli(['devices', '--sdk', SDK_DIR]);
  assert.equal(text.stdout.match(/\(unavailable\)/g).length, 2, text.stdout);
});

test('devices: what LUNA did not say about one device is null, and the device stays in the list', async () => {
  const stub = makeRenderStub();
  const answered = async () => undefined;
  const unanswered = async () => Promise.reject(noAnswer());
  const output = (ioType) => ({ id: 'out', name: {}, stemFormat: {}, inUse: {}, ioType: { value: ioType }, property: () => ({ value: ioType }) });
  const device = (id, name, load, loadOutputs, items = []) => ({ id, name: { value: name }, load, outputs: { load: loadOutputs, items } });
  stub.luna.drivers = { load: answered, connected: { value: [] } };
  Object.defineProperty(stub.luna, 'devices', {
    value: {
      load: answered,
      items: [
        device('a', 'A', answered, answered, [output(undefined), output([]), output('CtrlRoom')]),
        device('b', 'B', answered, unanswered),
        device('c', undefined, unanswered, unanswered),
        device('d', undefined, unanswered, answered),
        device('e', 'E', answered, answered),
        device('f', undefined, answered, answered), // LUNA says: no name, no outputs
      ],
    },
  });
  const { json } = await run(['devices'], stub);
  assert.deepEqual(json.devices.map((d) => [d.id, d.name, d.outputs?.map((o) => o.ioType) ?? null]), [
    ['a', 'A', [null, [], ['CtrlRoom']]],
    ['b', 'B', null],
    ['c', null, null],
    ['d', null, []],
    ['e', 'E', []],
  ]);
  const { stdout } = await runCli(['devices', '--sdk', SDK_DIR]);
  assert.match(stdout, /1 device with outputs/);
  assert.match(stdout, /B:\n {4}\(unavailable\)/);
});

test('status: the active drivers are null, not an empty list, when LUNA does not say', async () => {
  for (const [load, value, drivers, shown] of [
    [async () => Promise.reject(noAnswer()), undefined, null, '(unavailable)'],
    [async () => undefined, undefined, null, '(unavailable)'],
    [async () => undefined, [], [], '(none)'],
  ]) {
    const stub = makeRenderStub();
    stub.luna.activeAudioEngine = { load, enabled: {}, engineType: {}, devices: { value } };
    assert.deepEqual((await run(['status'], stub)).json.audioEngine, { enabled: null, type: null, drivers });
    const { stdout } = await runCli(['status', '--sdk', SDK_DIR]);
    assert.ok(stdout.includes(`Active driver: ${shown}`), stdout);
  }
});

test('render: the last look at the plugins comes right before the export, and elapsedSec is the export alone', async () => {
  const same = { bufferSize: 256, devices: [{ rate: 48000 }] };
  const { json, stub } = await run(renderArgs('--insert', A).argv, makeRenderStub({ engine: [same, { ...same, slowMs: 700 }] }));
  const { steps } = stub.state;
  assert.equal(steps[steps.indexOf('export') - 1], 'slot', steps.join(' '));
  assert.ok(json.render.elapsedSec < 0.6, `${json.render.elapsedSec} s`);
});

test('render: samples that are no numbers are counted, and are not silence', async () => {
  const { json } = await run(renderArgs().argv, makeRenderStub({ exportMode: 'broken' }));
  assert.equal(json.render.nonFiniteSamples, 4, 'NaN and Infinity, in two channels');
  assert.equal(json.render.peakLinear, 0.5);
  const fine = await run(renderArgs().argv);
  assert.equal(fine.json.render.nonFiniteSamples, 0);
});

test('render: a path is only in the fields docs/JSON.md names', async () => {
  const { argv, scratch } = renderArgs();
  const { json } = await run(argv, makeRenderStub({ onExport: (state) => state.rows.splice(0) }));
  assert.equal(json.error.code, 'not_listed');
  delete json.warnings;
  delete json.session.scratchDir;
  delete json.render.out;
  delete json.cleanup.folder;
  assert.ok(!JSON.stringify(json).includes(JSON.stringify(scratch).slice(1, -1)), JSON.stringify(json));
});

// ---- What somebody else does in LUNA, or on the disk, meanwhile ----

for (const named of [true, false]) {
  test(`render: a session somebody opens while LUNA creates the scratch session is not closed (${named ? 'LUNA names' : 'does not name yet'} the package of the new one)`, async () => {
    const stub = makeRenderStub();
    const { post } = stub.luna.raw;
    const { loadSession } = stub.luna.sessions;
    const hidden = new Map();
    stub.luna.raw.post = async (...args) => {
      const reply = await post(...args);
      if (!named) {
        // It is not loaded yet, so LUNA may not say much about it.
        const ours = stub.state.sessions.at(-1);
        hidden.set(ours, ours.sessionPackageUid.value);
        ours.sessionPackageUid.value = undefined;
      }
      if (openOne) stub.addSession({ name: 'Private Song', packageUid: 'f', packagePath: '/x/Private Song.luna' });
      return reply;
    };
    stub.luna.sessions.loadSession = async (uid) => {
      const session = await loadSession(uid);
      if (hidden.has(session)) session.sessionPackageUid.value = hidden.get(session);
      return session;
    };
    let openOne = true;
    const { json } = await run(renderArgs().argv, stub);
    assert.ok(stub.state.sessions.some((s) => s.name.value === 'Private Song'), 'still open');
    assert.equal(json.error?.code, 'session_open', JSON.stringify(json));
    assert.equal(json.cleanup.leftBehind, true);
    assert.deepEqual(stub.state.ops, []);

    // The new session itself is no reason to stop.
    openOne = false;
    stub.state.sessions = [];
    const alone = await run(renderArgs().argv, stub);
    assert.equal(alone.exitCode, 0, JSON.stringify(alone.json));
  });
}

for (const unanswered of ['/sessions/focused_session', '/sessions/user_session']) {
  test(`render: a look at the open sessions in which LUNA does not answer ${unanswered} does not count as "nobody is there"`, async () => {
    const stub = makeRenderStub();
    const { post, get } = stub.luna.raw;
    const { loadSession } = stub.luna.sessions;
    let theirs = false; // open and focused, but not in LUNA's list
    let asked = 0;
    let loaded = false;
    stub.luna.raw.post = async (...args) => {
      const reply = await post(...args);
      theirs = true;
      return reply;
    };
    stub.luna.raw.get = async (path) => {
      if (theirs && path === unanswered && (asked += 1) === 1) throw noAnswer();
      if (theirs && path === '/sessions/focused_session') return 'user_session';
      if (theirs && path === '/sessions/user_session') return { properties: { name: 'Private Song' } };
      return get(path);
    };
    stub.luna.sessions.loadSession = async (uid) => {
      loaded = true;
      return loadSession(uid);
    };
    const { json } = await run(renderArgs().argv, stub);
    assert.equal(loaded, false, 'loading ours would have closed theirs');
    assert.equal(json.error?.code, 'session_open', JSON.stringify(json));
    assert.deepEqual(stub.state.ops, []);
  });
}

test('a background session of LUNA that it does not describe in time is not called an open session', async () => {
  const withMixer = (unanswered) => {
    const stub = makeRenderStub({ sessions: [{ name: 'mixer', type: 'device_mixer' }] });
    const [mixer] = stub.state.sessions;
    let known = false;
    mixer.property = () => ({ value: known ? 'device_mixer' : undefined });
    mixer.load = async () => {
      if ((unanswered -= 1) >= 0) throw noAnswer();
      known = true;
    };
    return stub;
  };
  const { json } = await run(renderArgs().argv, withMixer(1));
  assert.equal(json.error, null, JSON.stringify(json.error));
  for (const argv of [['status'], ['clean', '--scratch-dir', join(TMP, 'c')]]) {
    const { json: lost } = await run(argv, withMixer(1));
    assert.deepEqual([lost.error?.code, lost.error?.rawCode], ['luna_error', 'timeout'], argv[0]);
    assert.equal((await run(argv, withMixer(0))).json.error, null);
  }
});

test('render gives LUNA a minute for each answer, because creating and loading a session cannot be asked for twice', async () => {
  const limits = async (argv) => {
    const stub = makeRenderStub();
    let options;
    await run(argv, stub, { connect: (o) => ((options = o), stub.luna) });
    return options.requestTimeoutMs;
  };
  assert.equal(await limits(renderArgs().argv), 60_000);
  assert.equal(await limits(['status']), 15_000);
});

test('render: an interrupt right before the scratch session is loaded means it is not loaded', async () => {
  // The interrupt falls into the few turns between the last answer and the request to load.
  for (let turns = 0; turns < 30; turns += 1) {
    const interrupt = new AbortController();
    const stub = makeRenderStub();
    const { get } = stub.luna.raw;
    const { loadSession } = stub.luna.sessions;
    let loadedAfter = false;
    stub.luna.raw.get = async (path) => {
      if (path === '/sessions/focused_session' && stub.state.sessions.length) {
        void (async () => {
          for (let i = 0; i < turns; i += 1) await undefined;
          interrupt.abort(sigint());
        })();
      }
      return get(path);
    };
    stub.luna.sessions.loadSession = async (uid) => {
      loadedAfter ||= interrupt.signal.aborted;
      return loadSession(uid);
    };
    const { json } = await run(renderArgs().argv, stub, { signal: interrupt.signal });
    assert.equal(json.error.code, 'interrupted');
    assert.equal(loadedAfter, false, `${turns} turns after the answer`);
    assert.equal(json.cleanup.leftBehind, false, JSON.stringify(json.cleanup));
  }
});

for (const [what, interrupted] of [['an interrupt while LUNA creates it', true], ['a failure to load it', false]]) {
  test(`render: after ${what}, the scratch session is ours in the cleanup too, although LUNA does not name its package yet`, async () => {
    const interrupt = new AbortController();
    const stub = makeRenderStub();
    const { post } = stub.luna.raw;
    stub.luna.raw.post = async (...args) => {
      const reply = await post(...args);
      stub.state.sessions.at(-1).sessionPackageUid.value = undefined;
      if (interrupted) interrupt.abort(sigint());
      return reply;
    };
    stub.luna.sessions.loadSession = async () => Promise.reject(noAnswer());
    const { argv, scratch } = renderArgs();
    const { json } = await run(argv, stub, { signal: interrupt.signal });
    assert.equal(json.error.code, interrupted ? 'interrupted' : 'luna_error', JSON.stringify(json.error));
    assert.equal(json.cleanup.leftBehind, false, JSON.stringify(json.cleanup));
    assert.equal(stub.state.sessions.length, 0, 'closed');
    assert.deepEqual(readdirSync(scratch), []);
  });
}

test('render: a session LUNA does not close is not taken for closed while LUNA does not name its package yet', async () => {
  const stub = makeRenderStub({ closeMode: 'stuck' });
  const { post } = stub.luna.raw;
  stub.luna.raw.post = async (...args) => {
    const reply = await post(...args);
    stub.state.sessions.at(-1).sessionPackageUid.value = undefined;
    return reply;
  };
  stub.luna.sessions.loadSession = async () => Promise.reject(noAnswer());
  const data = await runWith({ closeTimeoutMs: 100 }, renderArgs().argv, stub);
  assert.equal(data.cleanup.code, 'close_failed', JSON.stringify(data.cleanup));
  assert.deepEqual(stub.state.deleted, [], 'the package of an open session');
});

test('render: a session with the UID of ours, but of another package, is not saved or closed', async () => {
  const stub = makeRenderStub();
  const { post } = stub.luna.raw;
  stub.luna.raw.post = async (...args) => {
    const reply = await post(...args);
    stub.state.sessions.at(-1).sessionPackageUid.value = 'e'.repeat(32);
    return reply;
  };
  const { json } = await run(renderArgs().argv, stub);
  assert.equal(json.error.code, 'identity_mismatch');
  assert.equal(json.cleanup.code, 'identity_mismatch', JSON.stringify(json.cleanup));
  assert.equal(json.cleanup.leftBehind, true);
  assert.deepEqual(stub.state.ops, []);
});

test('render: a file that appears at --out during the run is not overwritten', async () => {
  const { argv, out, scratch } = renderArgs();
  const stub = makeRenderStub();
  const { post } = stub.luna.raw;
  stub.luna.raw.post = async (...args) => {
    writeFileSync(out, 'somebody else');
    return post(...args);
  };
  const { json } = await run(argv, stub);
  assert.equal(readFileSync(out, 'utf8'), 'somebody else');
  assert.equal(json.error?.code, 'bad_args', JSON.stringify(json));
  assert.deepEqual(stub.state.exports, []);
  assert.deepEqual(readdirSync(scratch), []);
});

for (const [what, options] of [
  ['before the export', { plugins: { [A]: ['loaded', 'closed'] } }],
  ['during the export', { exportMode: 'fails', onExport: (state) => (state.sessions = []) }],
]) {
  test(`render: session_gone when somebody closes the scratch session ${what}`, async () => {
    const { argv, scratch } = renderArgs('--insert', A);
    const t0 = Date.now();
    const { json } = await run(argv, makeRenderStub(options));
    assert.equal(json.error.code, 'session_gone', JSON.stringify(json.error));
    assert.ok(Date.now() - t0 < 5000, 'at once, not at the limit for the plugins');
    assert.equal(json.cleanup.leftBehind, false, 'its entry and folder can still be removed');
    assert.deepEqual(readdirSync(scratch), []);
  });
}

test('render: when somebody opened their own session in place of ours, that is what the error says', async () => {
  const stub = makeRenderStub({ plugins: { [A]: ['loaded', 'closed'] } });
  const { reloadList } = stub.luna.sessions;
  stub.luna.sessions.reloadList = async () => {
    if (stub.state.steps.includes('slot') && !stub.state.sessions.length) stub.addSession({ uid: 'theirs', name: 'Private Song', packageUid: 'f' });
    return reloadList();
  };
  const { json } = await run(renderArgs('--insert', A).argv, stub);
  assert.equal(json.error.code, 'session_open', JSON.stringify(json.error));
  assert.match(json.error.message, /^Another session is open/);
});

test('render aborts its export also when LUNA confirms its start only during the cleanup, with --keep too', async () => {
  const interrupt = new AbortController();
  const stub = makeRenderStub();
  const { post } = stub.luna.raw;
  const { reloadList } = stub.luna.sessions;
  let confirm;
  const confirmed = new Promise((resolve) => (confirm = resolve));
  stub.luna.raw.post = async (...args) => {
    const reply = await post(...args);
    const session = stub.state.sessions.at(-1);
    const { bounceMain } = session;
    session.bounceMain = async (options) => {
      const started = await bounceMain(options);
      started.render.done = () => new Promise(() => undefined);
      setTimeout(() => interrupt.abort(sigint()), 20);
      await confirmed;
      return started;
    };
    return reply;
  };
  stub.luna.sessions.reloadList = async () => {
    if (interrupt.signal.aborted) {
      confirm();
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return reloadList();
  };
  const { json } = await run(renderArgs('--keep').argv, stub, { signal: interrupt.signal });
  assert.equal(json.error.code, 'interrupted');
  assert.equal(stub.state.aborted.length, 1, 'aborted, and once');
});

test('render aborts an export whose start LUNA did not confirm in time, and only its own', async () => {
  const stub = makeRenderStub({ exportMode: 'no reply' });
  stub.addRender('somebody else');
  const { json } = await run(renderArgs().argv, stub);
  assert.equal(json.error.code, 'render_failed');
  assert.equal(json.error.rawCode, 'timeout');
  assert.equal(stub.state.aborted.length, 1, 'its own is aborted');
  assert.notEqual(stub.state.aborted[0], 'somebody else');
  assert.equal(json.cleanup.leftBehind, false);
});

for (const [what, when] of [
  ['when it starts', (state) => state.sessions.length === 0],
  ['with the new session', (state) => state.sessions.length === 1],
  ['after it loaded the session', (state) => state.loaded],
]) {
  test(`render: a LUNA that is too busy ${what} is asked again, but not for ever`, async () => {
    const busy = (times) => {
      const stub = makeRenderStub();
      const { reloadList, loadSession } = stub.luna.sessions;
      let asked = 0;
      stub.luna.sessions.loadSession = async (uid) => {
        const session = await loadSession(uid);
        stub.state.loaded = true;
        return session;
      };
      stub.luna.sessions.reloadList = async () => {
        if (when(stub.state) && (asked += 1) <= times) throw Object.assign(new Error('did not answer'), { code: 'timeout' });
        return reloadList();
      };
      return stub;
    };
    const { json } = await run(renderArgs('--insert', A).argv, busy(2));
    assert.equal(json.error, null, JSON.stringify(json.error));
    assert.equal(json.cleanup.leftBehind, false);

    const stub = busy(Infinity);
    const data = await runWith({ busyMs: 100 }, renderArgs('--insert', A).argv, stub);
    assert.equal(data.error.rawCode, 'timeout', JSON.stringify(data.error));
    assert.deepEqual(stub.state.exports, []);
  });
}

test('render: every look before the first change to the session is repeated when LUNA does not answer; a refusal is not', async () => {
  const stub = makeRenderStub();
  const { post } = stub.luna.raw;
  const unanswered = { query: 0, reloadList: 0 };
  let ready = false;
  for (const [obj, method] of [[stub.luna.workspace, 'query'], [stub.luna.sessions, 'reloadList']]) {
    const ask = obj[method];
    let again = false;
    // Every request is answered only the second time.
    obj[method] = async (...args) => {
      again = !again;
      if (ready || !again) return ask(...args);
      unanswered[method] += 1;
      throw noAnswer();
    };
  }
  stub.luna.raw.post = async (...args) => {
    const reply = await post(...args);
    stub.state.sessions.at(-1).tracks.load = async () => (ready = true);
    return reply;
  };
  const { json } = await run(renderArgs().argv, stub);
  assert.equal(json.error, null, JSON.stringify(json.error));
  assert.deepEqual(unanswered, { query: 2, reloadList: 4 });

  const refusing = makeRenderStub();
  let asked = 0;
  refusing.luna.sessions.reloadList = async () => {
    asked += 1;
    throw Object.assign(new Error('refused'), { code: 'uasrv.default_error' });
  };
  const data = await runWith({ busyMs: 3000 }, renderArgs().argv, refusing);
  assert.equal(data.error.rawCode, 'uasrv.default_error');
  assert.equal(asked, 1);
});

test('render: the cleanup waits while LUNA is too busy to answer, but not for ever', async () => {
  const busy = (answersAfter) => {
    const stub = makeRenderStub({ insertMode: 'lost' });
    const { reloadList } = stub.luna.sessions;
    let asked = 0;
    stub.luna.sessions.reloadList = async () => {
      // The insert keeps LUNA busy; everything before it was answered.
      if (stub.state.steps.includes('slot') && (asked += 1) <= answersAfter) {
        throw Object.assign(new Error('did not answer'), { code: 'timeout' });
      }
      return reloadList();
    };
    return stub;
  };
  const { json } = await run(renderArgs('--insert', A, '--plugin-timeout', '0.1').argv, busy(2));
  assert.equal(json.error.code, 'plugin_load_timeout');
  assert.equal(json.cleanup.leftBehind, false, JSON.stringify(json.cleanup));

  const data = await runWith({ busyMs: 100 }, renderArgs('--insert', A, '--plugin-timeout', '0.1').argv, busy(Infinity));
  assert.equal(data.cleanup.code, 'cleanup_failed');
  assert.equal(data.cleanup.leftBehind, true);
});

test('clean says so when a folder has to stay, although nothing failed', async () => {
  const scratchDir = join(TMP, 'clean-left');
  const name = makeSessionName();
  mkdirSync(scratchDir, { recursive: true });
  makeFolder(scratchDir, name);
  const argv = ['clean', '--scratch-dir', scratchDir];
  // The same name elsewhere: the folder may be its.
  const { json } = await run(argv, makeRenderStub({ rows: [{ uid: 'other', name, path: rowPathOf('/elsewhere', name) }] }));
  assert.equal(json.ok, true);
  assert.equal(json.leftBehind, true, JSON.stringify(json));
  assert.deepEqual(readdirSync(scratchDir), [name]);
  assert.equal((await run(argv)).json.leftBehind, false);
  assert.deepEqual(readdirSync(scratchDir), []);

  // After its entry is gone, the folder can have to stay as well.
  makeFolder(scratchDir, name);
  const stub = makeRenderStub({ deleteMode: 'db-error-removes', rows: [{ uid: 'a1', name, path: rowPathOf(scratchDir, name) }] });
  const remove = stub.luna.sessions.deletePackage;
  stub.luna.sessions.deletePackage = async (uid) => {
    stub.state.rows.push({ uid: 'other', name, path: rowPathOf('/elsewhere', name) });
    return remove(uid);
  };
  assert.equal((await run(argv, stub)).json.leftBehind, true);
  assert.equal((await run(argv, makeRenderStub({ sessions: [{ name: 'x', packageUid: 'f' }] }))).json.leftBehind, true, 'report only');
});

// ---- Codes for what LUNA should not do ----

for (const [code, options, change] of [
  ['invalid_response', { newSession: 'no uid' }],
  ['no_effect', { trackMode: 'none' }],
  ['already_exists', {}, (stub, uid) => stub.state.rows.push({ uid: uid(), name: 'LunaToolsScratch', path: '/x' })],
]) {
  test(`render: ${code}`, async () => {
    const stub = makeRenderStub(options);
    let packageUid;
    // The note comes before anything is sent to LUNA, and names the UID.
    const notice = (text) => {
      packageUid = /package UID ([0-9a-f]{32})/.exec(text)[1];
      change?.(stub, () => packageUid);
    };
    if (code === 'already_exists') stub.luna.workspace.query = async () => stub.state.rows;
    const { argv, scratch } = renderArgs();
    const { json } = await run(argv, stub, { notice });
    assert.equal(json.error.code, code, JSON.stringify(json.error));
    assert.equal(json.session.created, code !== 'already_exists');
    assert.equal(json.cleanup.leftBehind, false);
    assert.deepEqual(readdirSync(scratch), []);
    assert.deepEqual(stub.state.exports, []);
  });
}

test('render: render_file_missing when the export finishes without a file; close_failed when the session stays open', async () => {
  const missing = await runWith({ fileWaitMs: 100, fileMs: 20 }, renderArgs().argv, makeRenderStub({ exportMode: 'missing' }));
  assert.equal(missing.error.code, 'render_file_missing');
  assert.equal(missing.render, null);
  assert.equal(missing.cleanup.leftBehind, false);
  // A file that is there, but has no audio in it, is not missing.
  const { argv, out } = renderArgs();
  const onExport = () => writeFileSync(out, Buffer.alloc(44));
  const empty = await runWith({ fileWaitMs: 100, fileMs: 20 }, argv, makeRenderStub({ exportMode: 'missing', onExport }));
  assert.equal(empty.error.code, 'render_failed', JSON.stringify(empty.error));
  const open = await runWith({ closeTimeoutMs: 100 }, renderArgs().argv, makeRenderStub({ closeMode: 'stuck' }));
  assert.equal(open.error.code, 'close_failed');
  assert.ok(open.render);
  assert.equal(open.cleanup.leftBehind, true);
});

for (const [what, options, code, rawCode] of [
  ['refuses the input WAV', { importMode: 'refused' }, 'import_failed', 'uasrv.default_error'],
  ['refuses a plugin', { insertMode: 'refused' }, 'plugin_load_failed', 'uasrv.default_error'],
  ['writes a file that is no WAV', { exportMode: 'garbage' }, 'render_failed', undefined],
]) {
  test(`render names the step that failed when LUNA ${what}, and cleans up`, async () => {
    const { argv, scratch } = renderArgs('--insert', A);
    const { exitCode, json, stub } = await run(argv, makeRenderStub(options));
    assert.equal(exitCode, 1);
    assert.equal(json.error.code, code, JSON.stringify(json.error));
    assert.equal(json.error.rawCode, rawCode);
    assert.equal(stub.state.exports.length, code === 'render_failed' ? 1 : 0);
    assert.equal(json.render, null);
    assert.deepEqual(readdirSync(scratch), []);
  });
}

for (const exported of [true, false]) {
  test(`render: a session somebody opens ${exported ? 'during' : 'before'} the export is left alone, and the scratch session is reported as left behind`, async () => {
    const open = () => stub.addSession({ name: 'Private Song', packageUid: 'f', packagePath: '/x/Private Song.luna' });
    const stub = makeRenderStub(exported ? { onExport: open } : {});
    if (!exported) {
      const newSession = stub.luna.raw.post;
      stub.luna.raw.post = async (...args) => {
        const reply = await newSession(...args);
        open();
        return reply;
      };
    }
    const { argv, scratch } = renderArgs();
    const { exitCode, json } = await run(argv, stub);
    assert.equal(exitCode, 1);
    assert.equal(json.error.code, 'session_open', JSON.stringify(json));
    assert.equal(Boolean(json.render), exported);
    assert.equal(json.session.created, true);
    assert.equal(json.cleanup.leftBehind, true, 'unlike a session that was open before the run');
    assert.deepEqual(stub.state.ops, [], 'nothing was saved, closed or deleted');
    assert.deepEqual(readdirSync(scratch), [json.session.name]);
    assert.doesNotMatch(JSON.stringify(json), /Private Song/);
  });
}

test('render: a connection lost during the cleanup is that, not a failed cleanup', async () => {
  const stub = makeRenderStub();
  stub.luna.sessions.close = async () => stub.drop();
  const { exitCode, json } = await run(renderArgs().argv, stub);
  assert.equal(exitCode, 3);
  assert.equal(json.error.code, 'disconnected');
  assert.ok(json.render, 'the export itself is reported');
  assert.equal(json.cleanup.leftBehind, true);
});

for (const [what, options, extra, code, rawCode] of [
  ['LUNA refuses to close it', { closeMode: 'throws' }, [], 'cleanup_failed', 'uasrv.default_error'],
  ['its entry cannot be deleted', { deleteMode: 'throws' }, [], 'delete_failed', 'uasrv.default_error'],
  ['LUNA no longer lists its entry', { onExport: (state) => state.rows.splice(0) }, [], 'not_listed'],
  ['--keep was given', {}, ['--keep'], undefined],
]) {
  test(`render says that it left something behind when ${what}`, async () => {
    const { argv, scratch } = renderArgs(...extra);
    const { json } = await run(argv, makeRenderStub(options));
    assert.equal(json.error?.code, code, JSON.stringify(json));
    assert.equal(json.error?.rawCode, rawCode);
    assert.equal(json.cleanup.rawCode, rawCode);
    assert.equal(json.session.kept, !code);
    assert.ok(json.render, 'the export itself is reported');
    assert.equal(json.cleanup.leftBehind, true);
    assert.equal(json.cleanup.removed, false);
    assert.deepEqual(readdirSync(scratch), [json.session.name]);
  });
}

test('render: a folder that has to stay is left behind too; a run that created nothing leaves nothing', async () => {
  const stub = makeRenderStub({ deleteMode: 'db-error-removes' });
  const { argv } = renderArgs();
  // Another entry of the same name turns up after the delete: the folder may be its.
  const remove = stub.luna.sessions.deletePackage;
  stub.luna.sessions.deletePackage = async (uid) => {
    const { name, path } = stub.state.rows[0];
    stub.state.rows.push({ uid: 'other', name, path });
    return remove(uid);
  };
  const kept = await run(argv, stub);
  assert.equal(kept.json.cleanup.removed, true);
  assert.equal(kept.json.cleanup.leftBehind, true, JSON.stringify(kept.json.cleanup));

  for (const extra of [[], ['--keep']]) {
    const foreign = makeRenderStub({ sessions: [{ name: 'x', packageUid: 'f' }] });
    const none = await run(renderArgs(...extra).argv, foreign);
    assert.equal(none.json.cleanup.leftBehind, false);
    assert.equal(none.json.cleanup.reason, 'no_session_created');
    assert.deepEqual([none.json.session.created, none.json.session.kept], [false, false]);
    const text = await runCli([...renderArgs(...extra).argv, '--sdk', SDK_DIR], { notice: () => undefined });
    assert.doesNotMatch(text.stdout, /kept|luna-tools clean/);
  }
});

test('render: a delete whose answer is lost counts as done when LUNA no longer lists the entry, and as failed when it does', async () => {
  for (const carriedOut of [true, false]) {
    const stub = makeRenderStub();
    const remove = stub.luna.sessions.deletePackage;
    stub.luna.sessions.deletePackage = async (uid) => {
      if (carriedOut) await remove(uid);
      throw noAnswer();
    };
    const data = await runWith({ deleteTimeoutMs: 100, deletePollMs: 20 }, renderArgs().argv, stub);
    assert.equal(data.cleanup.removed, carriedOut, JSON.stringify(data.cleanup));
    assert.equal(data.cleanup.leftBehind, !carriedOut);
    assert.deepEqual([data.error?.code, data.error?.rawCode], carriedOut ? [undefined, undefined] : ['delete_failed', 'timeout']);
    if (carriedOut) {
      assert.equal(data.cleanup.databaseError, false);
      assert.match(data.warnings.join(), /did not answer delete_session in time, but the workspace entry was removed/);
    }
  }
});

test('render: once the entry is deleted, a name check without an answer is no failed delete; only a folder that is left stays', async () => {
  for (const folderStays of [true, false]) {
    const stub = makeRenderStub({ deleteMode: folderStays ? 'db-error-removes' : 'ok' });
    const { get } = stub.luna.raw;
    stub.luna.raw.get = async (path) => {
      if (stub.state.deleted.length) throw noAnswer();
      return get(path);
    };
    const { argv, scratch } = renderArgs();
    const { json } = await run(argv, stub);
    assert.equal(json.error, null, JSON.stringify(json.error));
    assert.equal(json.cleanup.removed, true);
    assert.equal(json.cleanup.leftBehind, folderStays, JSON.stringify(json.cleanup));
    assert.equal(json.warnings.some((w) => w.startsWith('Left folder on disk')), folderStays, JSON.stringify(json.warnings));
    assert.equal(readdirSync(scratch).length, folderStays ? 1 : 0);
  }
});

// ---- Waiting for the plugins ----

for (const [what, shows, extra] of [
  ['until every plugin has loaded', ['loading', 'loading', 'loaded'], []],
  ['again after the settle time, which is not part of the limit', ['loaded', 'loading', 'loaded'], ['--settle', '0.6', '--plugin-timeout', '0.5']],
  ['also while LUNA is too busy to answer', ['timeout', 'loaded'], []],
  ['for an answer that is on its way when the time is up', ['slow'], ['--plugin-timeout', '0.1']],
]) {
  test(`render waits ${what}, then exports`, async () => {
    const { argv } = renderArgs('--insert', A, '--insert', B, ...extra);
    const { exitCode, json, stub } = await run(argv, makeRenderStub({ plugins: { [B]: shows } }));
    assert.equal(exitCode, 0, JSON.stringify(json));
    assert.deepEqual(json.inserts.map((i) => i.loaded), [true, true]);
    assert.equal(stub.state.exports.length, 1);
  });
}

for (const [what, shows, code, rawCode, note] of [
  ['reports an error', ['loading', 'mixer.missing_plug-in'], 'plugin_load_failed', 'mixer.missing_plug-in'],
  ['reports an error only after it had loaded', ['loaded', 'mixer.crashed'], 'plugin_load_failed', 'mixer.crashed'],
  ['never loads', ['loading'], 'plugin_load_timeout', undefined],
  ['has no license', ['loading', 'unlicensed'], 'plugin_load_failed', 'mixer.plugin_not_licensed'],
  ['is switched off', ['off'], 'plugin_load_timeout', undefined, ', switched off'],
  ['is replaced by another one', ['replaced'], 'plugin_load_timeout', undefined],
  ['loses its slot after it had loaded', ['loaded', 'gone'], 'plugin_load_timeout', undefined, ', no such slot any more'],
  ['stops being loaded and does not come back', ['loaded', 'loading'], 'plugin_load_timeout', undefined, ''],
  ['keeps LUNA from answering', ['timeout'], 'plugin_load_timeout', undefined, ', no answer from LUNA'],
  ['keeps LUNA from answering at all', ['silent'], 'plugin_load_timeout', undefined, ', no answer from LUNA'],
]) {
  test(`render exports nothing when a plugin ${what}, and cleans up`, async () => {
    const { argv, scratch, out } = renderArgs('--insert', A, '--insert', B, '--plugin-timeout', '0.5');
    const t0 = Date.now();
    const { exitCode, json, stub } = await run(argv, makeRenderStub({ plugins: { [B]: shows } }));
    assert.equal(exitCode, 1);
    assert.equal(json.error.code, code, JSON.stringify(json.error));
    assert.equal(json.error.rawCode, rawCode);
    assert.match(json.error.message, /effect_1/);
    if (note !== undefined) assert.ok(json.error.message.includes(`(effect_1${note})`), json.error.message);
    assert.deepEqual(json.inserts[0], { slot: 'effect_0', pluginId: A, loaded: true, error: null });
    assert.deepEqual(json.inserts[1], { slot: 'effect_1', pluginId: B, loaded: false, error: rawCode ?? null });
    assert.deepEqual(stub.state.exports, []);
    assert.equal(existsSync(out), false);
    assert.deepEqual(readdirSync(scratch), []);
    assert.ok(Date.now() - t0 < 5000, '--plugin-timeout is the limit, not the default of 60 s');
  });
}

test('render: when LUNA stops answering about one plugin, that says nothing about the others', async () => {
  for (const [plugins, loaded] of [
    [{ [A]: ['loaded', 'silent'], [B]: ['silent'] }, [true, false]], // while B loads: no news about A
    [{ [A]: ['loaded', 'silent'] }, [false, true]], // on the last look, which is about both
  ]) {
    const { argv } = renderArgs('--insert', A, '--insert', B, '--plugin-timeout', '0.5');
    const { json, stub } = await run(argv, makeRenderStub({ plugins }));
    assert.equal(json.error.code, 'plugin_load_timeout');
    assert.deepEqual(json.inserts.map((i) => i.loaded), loaded);
    assert.deepEqual([A, B].map((id) => !json.error.message.includes(`"${id}"`)), loaded, json.error.message);
    assert.deepEqual(stub.state.exports, []);
  }
});

test('render: an insert request without an answer is no refusal; the slot tells whether LUNA took the plugin', async () => {
  for (const [insertMode, code] of [['timeout', undefined], ['silent', undefined], ['lost', 'plugin_load_timeout']]) {
    const { argv } = renderArgs('--insert', A, '--plugin-timeout', '0.5');
    const { json, stub } = await run(argv, makeRenderStub({ insertMode }));
    assert.equal(json.error?.code, code, `${insertMode}: ${JSON.stringify(json.error)}`);
    assert.equal(stub.state.exports.length, code ? 0 : 1);
  }
});

test('an interrupt ends the wait for a plugin at once', async () => {
  for (const shows of ['loading', 'silent']) {
    const interrupt = new AbortController();
    const { argv, scratch } = renderArgs('--insert', A, '--plugin-timeout', '8');
    let t0;
    setTimeout(() => {
      t0 = Date.now();
      interrupt.abort(new ToolError('interrupted', 'Interrupted by SIGINT.', EXIT.SIGINT));
    }, 300);
    const { exitCode, json, stub } = await run(argv, makeRenderStub({ plugins: { [A]: [shows] } }), { signal: interrupt.signal });
    assert.equal(exitCode, 130, JSON.stringify(json));
    assert.ok(Date.now() - t0 < 2000, `${shows}: took ${Date.now() - t0} ms after the interrupt`);
    assert.ok(stub.state.steps.includes('slot'), 'it was waiting for the plugin');
    assert.equal(json.cleanup.leftBehind, false);
    assert.deepEqual(readdirSync(scratch), []);
  }
});

test('--plugin-timeout defaults to 60 s and takes positive numbers only; a slot the track does not have is an error', async () => {
  const base = ['render', '--wav', 'a', '--out', 'b'];
  assert.equal(parseArgs(base).pluginTimeoutSec, 60);
  assert.equal(parseArgs([...base, '--plugin-timeout', '1.5']).pluginTimeoutSec, 1.5);
  for (const bad of ['0', '-1', 'soon']) assert.throws(() => parseArgs([...base, '--plugin-timeout', bad]), /positive number/);
  // A timer of more than 2^31 ms fires at once, so a caller's "no limit" would turn into none at all.
  for (const flag of ['--plugin-timeout', '--settle', '--seconds']) {
    assert.throws(() => parseArgs([...base, flag, '9999999']), { code: 'bad_args', message: /at most 86400/ });
    parseArgs([...base, flag, '86400']);
  }
  const { json, stub } = await run(renderArgs(...[A, A, A, A].flatMap((id) => ['--insert', id])).argv);
  assert.equal(json.error.code, 'plugin_load_failed');
  assert.deepEqual(stub.state.exports, []);
});

// ---- Requests to stop ----

test('an interrupt after the export, or after a failure, still gives JSON that agrees with the exit code', async () => {
  for (const [exportMode, message] of [
    ['ok', /^Interrupted by SIGINT\.$/],
    ['fails', /Before that: \[render_failed, failed\]/],
  ]) {
    const interrupt = new AbortController();
    const stub = makeRenderStub({ exportMode });
    const remove = stub.luna.sessions.deletePackage;
    stub.luna.sessions.deletePackage = async (uid) => {
      interrupt.abort(new ToolError('interrupted', 'Interrupted by SIGINT.', EXIT.SIGINT));
      return remove(uid);
    };
    const { exitCode, json } = await run(renderArgs().argv, stub, { signal: interrupt.signal });
    assert.equal(exitCode, 130);
    assert.equal(json.error.code, 'interrupted');
    assert.match(json.error.message, message);
    assert.equal(json.cleanup.leftBehind, false);
  }
});

test('watchInput: the end of the input stops the run with exit code 4, but never forces an exit', async () => {
  const start = () => {
    const proc = new EventEmitter();
    const exits = [];
    const w = watchSignals(proc, { write: () => undefined, exit: (code) => exits.push(code) });
    const input = new PassThrough();
    w.watchInput(input);
    const end = async () => {
      input.end();
      await new Promise((resolve) => input.once('close', resolve));
    };
    return { proc, exits, w, input, end };
  };

  const a = start();
  a.input.write('ignored');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(a.w.signal.aborted, false, 'input that does not end changes nothing');
  await a.end();
  assert.equal(a.w.signal.reason.code, 'interrupted');
  assert.equal(exitCodeOf(a.w.signal.reason), 4);
  a.proc.emit('SIGTERM');
  assert.deepEqual(a.exits, [], 'the first signal after it does not cut the cleanup short');
  assert.equal(a.w.exitCode, 4);
  a.proc.emit('SIGTERM');
  assert.deepEqual(a.exits, [143], 'the second one does');

  const b = start();
  b.proc.emit('SIGINT');
  await b.end();
  assert.equal(b.w.exitCode, 130, 'a signal came first');
  assert.deepEqual(b.exits, []);

  const c = start();
  c.input.destroy(new Error('read ECONNRESET'));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(c.w.exitCode, 4, 'a broken pipe counts as the end');
});

test('standard input is touched only with --exit-with-stdin', async () => {
  let watched = 0;
  const ctx = { watchStdin: () => (watched += 1) };
  await run(['status'], undefined, ctx);
  assert.equal(watched, 0);
  await run(['status', '--exit-with-stdin'], undefined, ctx);
  assert.equal(watched, 1);
});

/**
 * What it takes to run bin/luna-tools.mjs in a child process with a stand-in for LUNA inside.
 * `exportFile` appears when its export starts, `exitFile` (its exit code) when it ends.
 */
function childOf(tag, stubOptions, extraArgs, preload = []) {
  const files = { exportFile: join(TMP, `${tag}.export`), exitFile: join(TMP, `${tag}.exit`) };
  const { argv, scratch } = renderArgs('--sdk', SDK_DIR, '--json', ...extraArgs);
  const path = (name) => fileURLToPath(new URL(name, import.meta.url));
  const preloads = ['./stub-in-child.mjs', ...preload].flatMap((name) => ['--import', pathToFileURL(path(name)).href]);
  return {
    ...files,
    scratch,
    args: [...preloads, path('../bin/luna-tools.mjs'), ...argv],
    env: { ...process.env, LUNA_TOOLS_STUB: JSON.stringify({ ...stubOptions, ...files }) },
  };
}

async function appears(file, ms = 20_000) {
  for (const end = Date.now() + ms; !existsSync(file); ) {
    assert.ok(Date.now() < end, `${file} did not appear`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** Run it with a pipe as standard input; `act(child)` runs once the export has started. */
async function runChild(c, act) {
  const child = spawn(process.execPath, c.args, { env: c.env, stdio: ['pipe', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => (stdout += chunk));
  child.stderr.on('data', (chunk) => (stderr += chunk));
  const closed = new Promise((resolve) => child.on('close', resolve));
  try {
    if (act) await appears(c.exportFile);
    await (act ? act(child, () => stderr) : child.stdin.end());
    return { exitCode: await closed, json: checkContract(stdout, child.exitCode), stderr };
  } finally {
    child.kill();
  }
}

test('bin: with --exit-with-stdin, closing standard input cleans up, prints the JSON and exits with 4', { timeout: 40_000 }, async () => {
  const c = childOf('stdin-end', { exportMode: 'hangs' }, ['--exit-with-stdin']);
  const { exitCode, json } = await runChild(c, (child) => child.stdin.end());
  assert.equal(exitCode, 4);
  assert.equal(json.error.code, 'interrupted');
  assert.equal(json.cleanup.removed, true);
  assert.equal(json.cleanup.leftBehind, false);
  assert.deepEqual(readdirSync(c.scratch), []);
});

test('bin: a read that fails in the background does not end the run before its cleanup', { timeout: 40_000 }, async () => {
  const c = childOf('background', { importMode: 'background', exportMode: 'hangs' }, ['--exit-with-stdin']);
  const { exitCode, json, stderr } = await runChild(c, (child) => child.stdin.end());
  assert.equal(exitCode, 4);
  assert.equal(json.cleanup.leftBehind, false);
  assert.match(stderr, /did not answer/);
  assert.deepEqual(readdirSync(c.scratch), []);
});

test('bin: without the option, an empty standard input does not stop the run', { timeout: 40_000 }, async () => {
  const { exitCode, json, stderr } = await runChild(childOf('stdin-empty', {}, []));
  assert.equal(exitCode, 0, stderr);
  assert.ok(json.render);
});

test('bin: with --exit-with-stdin, a caller that is killed leaves no scratch session behind', { timeout: 40_000 }, async () => {
  const c = childOf('caller-killed', { exportMode: 'hangs' }, ['--exit-with-stdin']);
  // `detached`: Node on Windows takes its other children down with it, which is a hard kill.
  const script = `require('child_process').spawn(process.execPath, ${JSON.stringify(c.args)}, { stdio: 'pipe', detached: true }); setInterval(() => {}, 1000);`;
  const caller = spawn(process.execPath, ['-e', script], { env: c.env, stdio: 'ignore' });
  try {
    await appears(c.exportFile);
    assert.equal(readdirSync(c.scratch).length, 1, 'the scratch session is there');
  } finally {
    caller.kill('SIGKILL');
  }
  // Its output pipes are gone as well; writing to them must not end it before the cleanup.
  await appears(c.exitFile);
  assert.equal(readFileSync(c.exitFile, 'utf8'), '4');
  assert.deepEqual(readdirSync(c.scratch), []);
});

test('bin: a second signal ends the run at once, and still with one JSON object', { timeout: 40_000 }, async () => {
  const c = childOf('second-signal', { exportMode: 'hangs', closeMode: 'stuck' }, [], ['./emit-signal-on-stdin.mjs']);
  const { exitCode, json } = await runChild(c, async (child, stderr) => {
    child.stdin.write('I');
    while (!stderr().includes('Received SIGINT')) await new Promise((resolve) => setTimeout(resolve, 50));
    child.stdin.write('T');
  });
  assert.equal(exitCode, 143);
  assert.equal(json.error.code, 'interrupted');
  assert.match(json.error.message, /luna-tools clean/);
  assert.equal(readdirSync(c.scratch).length, 1, 'this is the case that leaves something');
});
