// Exit codes 2 and 3, signal handling, and the abort helpers. None of this needs the LUNA Builder SDK.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, test } from 'node:test';
import { runCli } from '../src/cli.mjs';
import { EXIT, ToolError } from '../src/errors.mjs';
import { abortable, settleWithin, sleep, until } from '../src/luna.mjs';
import { watchSignals } from '../src/signals.mjs';

const TMP = mkdtempSync(join(tmpdir(), 'luna-tools-cli-'));
after(() => rmSync(TMP, { recursive: true, force: true }));

function wavFile(name, bytes) {
  const file = join(TMP, name);
  writeFileSync(file, bytes);
  return file;
}

/** A minimal valid 16-bit mono WAV: 100 frames of silence. */
function validWav() {
  const data = Buffer.alloc(200);
  const buf = Buffer.alloc(44 + data.length);
  buf.write('RIFF', 0, 'latin1');
  buf.writeUInt32LE(36 + data.length, 4);
  buf.write('WAVEfmt ', 8, 'latin1');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(48000, 24);
  buf.writeUInt32LE(96000, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'latin1');
  buf.writeUInt32LE(data.length, 40);
  data.copy(buf, 44);
  return buf;
}

async function run(argv, ctx = {}) {
  const notices = [];
  const res = await runCli([...argv, '--json'], { notice: (text) => notices.push(text), ...ctx });
  return { exitCode: res.exitCode, json: JSON.parse(res.stdout), notices };
}

// ---- Exit code 2: usage errors ----

test('exit code 2: bad command lines', async () => {
  for (const argv of [[], ['bogus'], ['render'], ['render', '--wav', 'a.wav'], ['clean', '--scratch-dir', ''], ['status', '--url', '--keep']]) {
    const res = await runCli(argv);
    assert.equal(res.exitCode, EXIT.USAGE, JSON.stringify(argv));
    assert.match(res.stderr, /Error \[bad_args\]/);
  }
  const swallowed = await runCli(['status', '--url', '--json']);
  assert.equal(swallowed.exitCode, EXIT.USAGE);
  assert.equal(JSON.parse(swallowed.stdout).code, 'bad_args');
  const { exitCode, json } = await run(['clean', '--scratch-dir', '--keep']);
  assert.equal(exitCode, 2);
  assert.equal(json.ok, false);
  assert.equal(json.code, 'bad_args');
});

test('exit code 2: render with an input WAV that does not exist', async () => {
  const scratch = join(TMP, 'scratch-no-wav');
  const { exitCode, json, notices } = await run([
    'render', '--wav', join(TMP, 'missing.wav'), '--out', join(TMP, 'out-a.wav'), '--scratch-dir', scratch,
  ]);
  assert.equal(exitCode, 2);
  assert.equal(json.code, 'bad_args');
  assert.match(json.message, /does not exist/);
  assert.equal(existsSync(scratch), false, 'nothing is created for a rejected command line');
  assert.deepEqual(notices, []);
});

test('exit code 2: render with an output file that already exists, or an input that is not a usable WAV', async () => {
  const good = wavFile('good.wav', validWav());
  const out = wavFile('exists.wav', 'x');
  const a = await run(['render', '--wav', good, '--out', out, '--scratch-dir', join(TMP, 's1')]);
  assert.equal(a.exitCode, 2);
  assert.match(a.json.message, /already exists/);

  const garbage = wavFile('garbage.wav', 'this is not a wav file');
  const b = await run(['render', '--wav', garbage, '--out', join(TMP, 'o2.wav'), '--scratch-dir', join(TMP, 's2')]);
  assert.equal(b.exitCode, 2);
  assert.match(b.json.message, /Cannot read input WAV/);
});

test('exit code 2: a malformed WAV header is refused at once, before anything else happens', { timeout: 10_000 }, async () => {
  // PCM16 with 65535 channels, block align 2, 1 MB of data.
  const fmt = Buffer.alloc(16);
  fmt.writeUInt16LE(1, 0);
  fmt.writeUInt16LE(65535, 2);
  fmt.writeUInt32LE(48000, 4);
  fmt.writeUInt32LE(96000, 8);
  fmt.writeUInt16LE(2, 12);
  fmt.writeUInt16LE(16, 14);
  const data = Buffer.alloc(1024 * 1024);
  const head = (id, size) => {
    const b = Buffer.alloc(8);
    b.write(id, 0, 'latin1');
    b.writeUInt32LE(size, 4);
    return b;
  };
  const body = Buffer.concat([Buffer.from('WAVE'), head('fmt ', 16), fmt, head('data', data.length), data]);
  const file = wavFile('bad-channels.wav', Buffer.concat([head('RIFF', body.length), body]));

  const t0 = Date.now();
  const { exitCode, json, notices } = await run([
    'render', '--wav', file, '--out', join(TMP, 'o3.wav'), '--scratch-dir', join(TMP, 's3'),
  ]);
  assert.equal(exitCode, 2);
  assert.match(json.message, /block align/i);
  assert.ok(Date.now() - t0 < 2000);
  assert.deepEqual(notices, []);
});

// ---- Exit code 3: LUNA or the SDK is unavailable ----

test('exit code 3: --sdk points to a directory that does not exist', async () => {
  const { exitCode, json } = await run(['status', '--sdk', join(TMP, 'no-such-sdk')]);
  assert.equal(exitCode, 3);
  assert.equal(json.code, 'sdk_missing');
});

test('exit code 3: no SDK configured at all', async () => {
  const saved = process.env.LUNA_SDK;
  delete process.env.LUNA_SDK;
  try {
    const { exitCode, json } = await run(['status']);
    assert.equal(exitCode, 3);
    assert.equal(json.code, 'sdk_missing');
  } finally {
    if (saved !== undefined) process.env.LUNA_SDK = saved;
  }
});

test('exit code 3: the SDK file exists but cannot be loaded', async () => {
  const throwing = join(TMP, 'sdk-throws');
  mkdirSync(throwing);
  writeFileSync(join(throwing, 'index.cjs'), 'throw new Error("boom while loading");\n');
  const syntax = join(TMP, 'sdk-syntax');
  mkdirSync(syntax);
  writeFileSync(join(syntax, 'index.cjs'), 'this is ( not javascript\n');
  const noConnect = join(TMP, 'sdk-no-connect');
  mkdirSync(noConnect);
  writeFileSync(join(noConnect, 'index.cjs'), 'module.exports = { hello: 1 };\n');

  for (const dir of [throwing, syntax, noConnect]) {
    const { exitCode, json } = await run(['status', '--sdk', dir]);
    assert.equal(exitCode, 3, dir);
    assert.equal(json.code, 'sdk_load_failed', dir);
  }
  const { json } = await run(['status', '--sdk', throwing]);
  assert.match(json.message, /boom while loading/);
});

test('exit code 3 for a broken SDK also covers render and clean, before anything is created', async () => {
  const sdk = join(TMP, 'sdk-broken');
  mkdirSync(sdk);
  writeFileSync(join(sdk, 'index.cjs'), 'throw new Error("nope");\n');
  const scratch = join(TMP, 'scratch-broken-sdk');

  const r = await run([
    'render', '--wav', wavFile('ok.wav', validWav()), '--out', join(TMP, 'o4.wav'), '--scratch-dir', scratch, '--sdk', sdk,
  ]);
  assert.equal(r.exitCode, 3);
  assert.equal(r.json.code, 'sdk_load_failed');
  assert.equal(existsSync(scratch), false, 'no scratch dir for a run that could not start');
  assert.deepEqual(r.notices, [], 'no "run clean if interrupted" note for a run that never began');

  const c = await run(['clean', '--scratch-dir', scratch, '--sdk', sdk]);
  assert.equal(c.exitCode, 3);
});

// ---- The real entry point ----

const BIN = fileURLToPath(new URL('../bin/luna-tools.mjs', import.meta.url));

test('bin: exit codes and output reach the caller (help 0, usage error 2, missing SDK 3)', () => {
  const help = spawnSync(process.execPath, [BIN, '--help'], { encoding: 'utf8' });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /Usage: luna-tools/);
  assert.match(help.stdout, /130/);

  const usage = spawnSync(process.execPath, [BIN, 'bogus'], { encoding: 'utf8' });
  assert.equal(usage.status, 2);
  assert.match(usage.stderr, /Error \[bad_args\]: Unknown command/);

  const noSdk = spawnSync(process.execPath, [BIN, 'status', '--json', '--sdk', join(TMP, 'no-such-sdk')], { encoding: 'utf8' });
  assert.equal(noSdk.status, 3);
  assert.equal(JSON.parse(noSdk.stdout).code, 'sdk_missing');
});

// ---- Signals ----

test('watchSignals: the first SIGINT only asks to stop, the second one exits at once', () => {
  const proc = new EventEmitter();
  const written = [];
  const exits = [];
  const w = watchSignals(proc, { write: (t) => written.push(t), exit: (c) => exits.push(c) });

  assert.equal(w.signal.aborted, false);
  assert.equal(w.received, null);

  proc.emit('SIGINT');
  assert.deepEqual(exits, [], 'the first signal must not exit');
  assert.equal(w.signal.aborted, true);
  assert.ok(w.signal.reason instanceof ToolError);
  assert.equal(w.signal.reason.code, 'interrupted');
  assert.equal(w.signal.reason.exitCode, 130);
  assert.equal(w.received, 'SIGINT');
  assert.equal(w.exitCode, 130);
  assert.equal(written.length, 1);
  assert.match(written[0], /SIGINT/);

  proc.emit('SIGINT');
  assert.deepEqual(exits, [130], 'the second signal exits immediately');
  assert.equal(written.length, 2);
  assert.match(written[1], /luna-tools clean/);
});

test('watchSignals: SIGTERM maps to 143, and a SIGINT after it still counts as the second signal', () => {
  const proc = new EventEmitter();
  const exits = [];
  const w = watchSignals(proc, { write: () => undefined, exit: (c) => exits.push(c) });

  proc.emit('SIGTERM');
  assert.deepEqual(exits, []);
  assert.equal(w.exitCode, 143);
  assert.equal(w.signal.reason.exitCode, 143);
  assert.equal(w.signal.reason.code, 'interrupted');

  proc.emit('SIGINT');
  assert.deepEqual(exits, [130]);
  assert.equal(w.exitCode, 143, 'the exit code stays the first signal\'s');
});

test('watchSignals: dispose removes the handlers', () => {
  const proc = new EventEmitter();
  const w = watchSignals(proc, { write: () => undefined, exit: () => undefined });
  assert.equal(proc.listenerCount('SIGINT'), 1);
  assert.equal(proc.listenerCount('SIGTERM'), 1);
  w.dispose();
  assert.equal(proc.listenerCount('SIGINT'), 0);
  assert.equal(proc.listenerCount('SIGTERM'), 0);
});

test('an aborted signal stops sleep, until, and abortable at once, with the signal\'s reason', async () => {
  const reason = new ToolError('interrupted', 'Interrupted by SIGINT.', 130);

  const c1 = new AbortController();
  const t0 = Date.now();
  const sleeping = sleep(30_000, c1.signal);
  setTimeout(() => c1.abort(reason), 20);
  await assert.rejects(sleeping, (err) => err === reason);

  const c2 = new AbortController();
  const polling = until(() => false, 30_000, 50, c2.signal);
  setTimeout(() => c2.abort(reason), 20);
  await assert.rejects(polling, (err) => err === reason);

  const c3 = new AbortController();
  const never = abortable(new Promise(() => undefined), c3.signal);
  setTimeout(() => c3.abort(reason), 20);
  await assert.rejects(never, (err) => err === reason);

  const c4 = new AbortController();
  c4.abort(reason);
  await assert.rejects(sleep(1000, c4.signal), (err) => err === reason);
  await assert.rejects(abortable(Promise.resolve(1), c4.signal), (err) => err === reason);
  await assert.rejects(until(() => true, 1000, 10, c4.signal), (err) => err === reason);

  assert.ok(Date.now() - t0 < 5000, 'none of them waited out their long timeouts');
});

test('sleep, until, abortable and settleWithin behave normally when not aborted', async () => {
  const c = new AbortController();
  await sleep(10, c.signal);
  assert.equal(await until(async () => 'v', 1000, 10, c.signal), 'v');
  assert.equal(await until(() => false, 30, 10), undefined);
  assert.equal(await abortable(Promise.resolve(7), c.signal), 7);
  await assert.rejects(abortable(Promise.reject(new Error('inner')), c.signal), /inner/);
  assert.equal(await settleWithin(Promise.resolve(3), 1000), 3);
  assert.equal(await settleWithin(new Promise(() => undefined), 20), undefined);
  assert.equal(await settleWithin(Promise.reject(new Error('x')), 1000), undefined);
});
