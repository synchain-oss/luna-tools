import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseArgs } from '../src/args.mjs';
import { EXIT, ToolError } from '../src/errors.mjs';
import {
  SCRATCH_PREFIX,
  checkScratchFolder,
  checkScratchPackagePath,
  isInsideDir,
  isScratchName,
  makeSessionName,
  pathKey,
  sameSessionName,
} from '../src/paths.mjs';
import { formatRender } from '../src/commands/render.mjs';
import {
  defaultCachePath,
  evaluatePluginStatus,
  matchCacheModules,
  parseVst3Cache,
  pluginFormatFromId,
} from '../src/plugin-cache.mjs';
import { parseWavBuffer } from '../src/wav.mjs';

function makeWav({ format = 'pcm', bitDepth = 16, channels = 2, sampleRate = 48000, extensible = false, samples = [] }) {
  const bytesPerSample = bitDepth / 8;
  const blockAlign = channels * bytesPerSample;
  const dataSize = samples.length * bytesPerSample;
  const fmtSize = extensible ? 40 : 16;
  const buf = Buffer.alloc(12 + 8 + fmtSize + 8 + dataSize);

  buf.write('RIFF', 0, 'latin1');
  buf.writeUInt32LE(buf.length - 8, 4);
  buf.write('WAVE', 8, 'latin1');

  buf.write('fmt ', 12, 'latin1');
  buf.writeUInt32LE(fmtSize, 16);
  const tag = extensible ? 0xfffe : format === 'float' ? 3 : 1;
  buf.writeUInt16LE(tag, 20);
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * blockAlign, 28);
  buf.writeUInt16LE(blockAlign, 32);
  buf.writeUInt16LE(bitDepth, 34);
  if (extensible) {
    buf.writeUInt16LE(22, 36);
    buf.writeUInt16LE(bitDepth, 38);
    buf.writeUInt32LE(channels === 2 ? 3 : 4, 40);
    const guid = format === 'float'
      ? '0300000000001000800000aa00389b71'
      : '0100000000001000800000aa00389b71';
    Buffer.from(guid, 'hex').copy(buf, 44);
  }

  const dataHeader = 12 + 8 + fmtSize;
  buf.write('data', dataHeader, 'latin1');
  buf.writeUInt32LE(dataSize, dataHeader + 4);
  const dataStart = dataHeader + 8;

  for (let i = 0; i < samples.length; i += 1) {
    const pos = dataStart + i * bytesPerSample;
    const v = samples[i];
    if (format === 'float') {
      buf.writeFloatLE(v, pos);
    } else if (bitDepth === 16) {
      buf.writeInt16LE(Math.round(v * 0x7fff), pos);
    } else if (bitDepth === 24) {
      const iv = Math.round(v * 0x7fffff);
      buf.writeUIntLE(iv < 0 ? iv + 0x1000000 : iv, pos, 3);
    } else {
      buf.writeInt32LE(Math.round(v * 0x7fffffff), pos);
    }
  }
  return buf;
}

test('parseArgs handles all commands and global flags', () => {
  assert.equal(parseArgs(['--help']).help, true);
  assert.equal(parseArgs(['status', '--json', '--url', 'ws://127.0.0.1:9999']).url, 'ws://127.0.0.1:9999');
  assert.equal(parseArgs(['plugins', 'My Plugin', '--cache', 'cache.json']).pattern, 'My Plugin');
  const r = parseArgs([
    'render',
    '--wav', 'in.wav',
    '--out', 'out.wav',
    '--insert', 'com.example.vst3.a',
    '--insert', 'com.example.vst3.b',
    '--realtime',
    '--seconds', '4.5',
    '--settle', '0',
    '--keep',
    '--scratch-dir', '/tmp/scratch',
    '--sdk', '/tmp/sdk/dist',
    '--json',
  ]);
  assert.deepEqual(r.inserts, ['com.example.vst3.a', 'com.example.vst3.b']);
  assert.equal(r.realtime, true);
  assert.equal(r.seconds, 4.5);
  assert.equal(r.settleSec, 0);
  assert.equal(r.keep, true);
  assert.equal(r.sdk, '/tmp/sdk/dist');
  assert.equal(parseArgs(['clean', '--scratch-dir', 'scratch']).command, 'clean');
});

test('parseArgs rejects invalid invocations with usage exit code', () => {
  const cases = [
    [],
    ['unknown'],
    ['status', 'extra'],
    ['plugins'],
    ['plugins', 'a', 'b'],
    ['render', '--wav', 'in.wav'],
    ['render', '--out', 'out.wav'],
    ['render', '--wav', 'in.wav', '--out', 'out.wav', '--seconds', '-1'],
    ['render', '--wav', 'in.wav', '--out', 'out.wav', '--settle', 'abc'],
    ['--url'],
    ['--bogus'],
  ];
  for (const argv of cases) {
    assert.throws(
      () => parseArgs(argv),
      (err) => err instanceof ToolError && err.exitCode === EXIT.USAGE,
      `expected usage error for ${JSON.stringify(argv)}`,
    );
  }
});

test('parseArgs rejects an empty value or a following option as the value of an option that takes one', () => {
  const base = ['render', '--wav', 'in.wav', '--out', 'out.wav'];
  const cases = [
    [...base, '--scratch-dir', ''],
    [...base, '--scratch-dir', '   '],
    [...base, '--scratch-dir', '--keep'],
    [...base, '--insert', ''],
    [...base, '--insert', '--realtime'],
    ['render', '--wav', '--out', 'out.wav'],
    ['render', '--wav', 'in.wav', '--out', '--keep'],
    ['clean', '--scratch-dir', ''],
    ['clean', '--scratch-dir', '--json'],
    ['status', '--url', ''],
    ['status', '--url', '--json'],
    ['status', '--sdk', ''],
    ['plugins', 'x', '--cache', ''],
    ['plugins', 'x', '--cache', '--json'],
  ];
  for (const argv of cases) {
    assert.throws(
      () => parseArgs(argv),
      (err) => err instanceof ToolError && err.exitCode === EXIT.USAGE && err.code === 'bad_args',
      `expected usage error for ${JSON.stringify(argv)}`,
    );
  }
  // A value that merely starts with a single dash is still a value.
  assert.equal(parseArgs(['clean', '--scratch-dir', '-scratch']).scratchDir, '-scratch');
  // --keep after a real value still works, and is not swallowed.
  assert.equal(parseArgs([...base, '--scratch-dir', 'dir', '--keep']).keep, true);
});

test('makeSessionName output is accepted by isScratchName, and look-alikes are not', () => {
  for (let i = 0; i < 200; i += 1) {
    const name = makeSessionName();
    assert.equal(isScratchName(name), true, name);
    assert.ok(name.startsWith(SCRATCH_PREFIX));
  }
  assert.equal(isScratchName(makeSessionName(new Date('2026-12-20T01:02:03.456Z'), 'ab12')), true);
  assert.equal(makeSessionName(new Date('2026-12-20T01:02:03.456Z'), 'ab12'), 'LunaToolsScratch-20261220T010203456Z-ab12');

  const good = 'LunaToolsScratch-20261220T010203456Z-ab12';
  for (const bad of [
    SCRATCH_PREFIX,
    `${SCRATCH_PREFIX}evil`,
    `${SCRATCH_PREFIX}mine`,
    'LunaToolsScratch-20261220T010203Z-ab12', // no milliseconds
    'LunaToolsScratch-20261220T010203456Z-AB12', // upper-case hex
    'LunaToolsScratch-20261220T010203456Z-ab1', // short suffix
    'LunaToolsScratch-20261220T010203456Z-ab123', // long suffix
    `${good}\n`,
    `${good}/..`,
    `${good}x`,
    ` ${good}`,
    `x${good}`,
    '',
    null,
    undefined,
    42,
  ]) {
    assert.equal(isScratchName(bad), false, JSON.stringify(bad));
  }
  assert.equal(isScratchName(good), true);
});

test('formatRender says "no workspace entry found", not "deleted", when LUNA had no entry', () => {
  const session = { name: 'LunaToolsScratch-x', packageUid: 'u', created: true, kept: false, scratchDir: '/tmp/s' };
  const deleted = formatRender({ session, render: null, cleanup: { ok: true, deleted: true }, warnings: [] });
  assert.match(deleted, /deleted scratch session LunaToolsScratch-x/);

  const unlisted = formatRender({
    session,
    render: null,
    cleanup: { ok: true, deleted: false, reason: 'not_listed' },
    warnings: [],
  });
  assert.match(unlisted, /no workspace entry found/i);
  assert.doesNotMatch(unlisted, /deleted scratch session/);

  const failed = formatRender({ session, render: null, cleanup: { ok: false, code: 'x', error: 'boom' }, warnings: [] });
  assert.match(failed, /Cleanup failed \[x\]: boom/);
  assert.match(failed, /luna-tools clean --scratch-dir \/tmp\/s/);
});

test('pathKey, isInsideDir, and checkScratchPackagePath normalize slashes/case on win32 only', () => {
  const name = 'LunaToolsScratch-20261220T010203456Z-ab12';
  const dir = 'C:/Temp/luna-tools-scratch';
  const row = `c:\\temp\\luna-tools-scratch\\${name}\\${name}.luna`;
  assert.equal(checkScratchPackagePath(row, dir, name, { platform: 'win32' }).ok, true);
  assert.equal(isInsideDir('c:\\temp\\luna-tools-scratch-other\\x', dir, 'win32'), false);
  assert.equal(isInsideDir('d:\\elsewhere\\LunaToolsScratch-1', dir, 'win32'), false);
  assert.equal(pathKey('C:\\Temp\\\\x\\', 'win32'), 'c:/temp/x');

  for (const os of ['darwin', 'linux']) {
    assert.equal(checkScratchPackagePath(row, dir, name, { platform: os }).ok, false);
    assert.equal(isInsideDir('/tmp/scratch/LunaToolsScratch-1', '/tmp/scratch', os), true);
    assert.equal(isInsideDir('/TMP/scratch/LunaToolsScratch-1', '/tmp/scratch', os), false);
    assert.equal(isInsideDir('/tmp/scratch-2/LunaToolsScratch-1', '/tmp/scratch', os), false);
    assert.equal(pathKey('A\\b', os), 'A\\b');
    assert.equal(pathKey('/tmp//x/', os), '/tmp/x');
  }
});

test('checkScratchFolder enforces the name format, exact folder name, and a direct child of the scratch dir', () => {
  const name = `${SCRATCH_PREFIX}20261220T000000123Z-abcd`;
  const scratch = '/tmp/luna-tools-scratch';
  assert.deepEqual(checkScratchFolder(`${scratch}/${name}`, scratch, name, 'linux'), { ok: true });
  assert.equal(checkScratchFolder(`${scratch}/${name}`, scratch, 'MySong', 'linux').ok, false);
  assert.equal(checkScratchFolder(`${scratch}/other-name`, scratch, name, 'linux').ok, false);
  assert.equal(checkScratchFolder(`/tmp/other/${name}`, scratch, name, 'linux').ok, false);
  assert.equal(checkScratchFolder(`${scratch}-evil/${name}`, scratch, name, 'linux').ok, false);
  assert.equal(checkScratchFolder(`${scratch}/archive/${name}`, scratch, name, 'linux').ok, false, 'nested one level');
  const prefixOnly = `${SCRATCH_PREFIX}20261220T000000Z-abcd`; // no milliseconds
  assert.equal(checkScratchFolder(`${scratch}/${prefixOnly}`, scratch, prefixOnly, 'linux').ok, false);
});

test('sameSessionName ignores case on Windows and macOS only', () => {
  const name = 'LunaToolsScratch-20261220T010203456Z-ab12';
  for (const os of ['win32', 'darwin']) {
    assert.equal(sameSessionName(name, name.toUpperCase(), os), true, os);
    assert.equal(sameSessionName(name, name.toLowerCase(), os), true, os);
  }
  assert.equal(sameSessionName(name, name.toUpperCase(), 'linux'), false);
  assert.equal(sameSessionName(name, name, 'linux'), true);
  assert.equal(sameSessionName(name, `${name}x`, 'win32'), false);
  assert.equal(sameSessionName(name, undefined, 'win32'), false);
});

test('pluginFormatFromId extracts format segment from plugin IDs', () => {
  assert.equal(pluginFormatFromId('com.example.vst3.0123456789abcdef0123456789abcdef'), 'vst3');
  assert.equal(pluginFormatFromId('com.example.au.my_plugin'), 'au');
  assert.equal(pluginFormatFromId('com.example.vst.my_plugin'), 'vst');
  assert.equal(pluginFormatFromId('com.example.aax.my_plugin'), 'aax');
  assert.equal(pluginFormatFromId('cloud:eq'), 'cloud');
  assert.equal(pluginFormatFromId('localml:denoise'), 'localml');
  assert.equal(pluginFormatFromId('UAD Vintage EQ'), 'uad2');
  assert.equal(pluginFormatFromId('custom_id'), 'unknown');
});

test('defaultCachePath marks macOS as guessed and uses LOCALAPPDATA on Windows', () => {
  const win = defaultCachePath({ platform: 'win32', env: { LOCALAPPDATA: 'C:\\AppData\\Local' }, homedir: 'C:\\User' });
  assert.equal(win.guessed, false);
  assert.equal(win.path, 'C:\\AppData\\Local\\Universal Audio\\workspace\\plugin_cache\\vst3.json');

  const mac = defaultCachePath({ platform: 'darwin', env: {}, homedir: '/Users/dev' });
  assert.equal(mac.guessed, true);
  assert.equal(mac.path, '/Users/dev/Library/Application Support/Universal Audio/workspace/plugin_cache/vst3.json');

  const linux = defaultCachePath({ platform: 'linux', env: {}, homedir: '/home/dev' });
  assert.equal(linux.path, null);
});

test('VST3 cache parsing, matching, and four verdicts', () => {
  const cache = parseVst3Cache({
    version: 1,
    minor_version: 2,
    modules: [
      {
        path: 'C:\\Program Files\\Common Files\\VST3\\My Plugin.vst3',
        name: 'My Plugin.vst3',
        version: '1.2.3',
        scanned_mod_date: '2026-12-20T00:00:00Z',
        scan_state: 'new',
      },
      {
        path: 'C:\\Program Files\\Common Files\\VST3\\Rejected FX.vst3',
        name: 'Rejected FX.vst3',
        version: '0.9.0',
        scanned_mod_date: '2026-12-20T00:00:00Z',
        scan_state: 'scanned',
        plugins: [
          {
            plugin_id: 'com.example.vst3.11111111111111111111111111111111',
            name: 'Rejected FX',
            uid: '11111111111111111111111111111111',
            vendor: 'Example',
            version: '0.9.0',
          },
        ],
      },
    ],
  });

  assert.equal(
    evaluatePluginStatus({ listed: [{ id: 'com.example.vst3.aaa' }], cacheMatches: [] }).verdict,
    'listed',
  );
  const needsScan = matchCacheModules(cache, 'my plugin');
  assert.equal(needsScan.length, 1);
  assert.equal(evaluatePluginStatus({ listed: [], cacheMatches: needsScan }).verdict, 'needs-scan');

  const rejected = matchCacheModules(cache, '111111111111');
  assert.equal(rejected.length, 1);
  assert.equal(evaluatePluginStatus({ listed: [], cacheMatches: rejected }).verdict, 'scanned-but-not-listed');

  const missing = matchCacheModules(cache, 'does-not-exist');
  assert.equal(missing.length, 0);
  assert.equal(evaluatePluginStatus({ listed: [], cacheMatches: missing }).verdict, 'not-found');
});

test('parseWavBuffer reads 16/24/32-bit PCM, 32-bit float, and WAVE_FORMAT_EXTENSIBLE', () => {
  const cases = [
    { name: 'pcm16', format: 'pcm', bitDepth: 16, extensible: false, peak: 0.5 },
    { name: 'pcm24', format: 'pcm', bitDepth: 24, extensible: false, peak: 0.25 },
    { name: 'pcm32', format: 'pcm', bitDepth: 32, extensible: false, peak: 0.5 },
    { name: 'float32', format: 'float', bitDepth: 32, extensible: false, peak: 0.5 },
    { name: 'ext-pcm24', format: 'pcm', bitDepth: 24, extensible: true, peak: 0.5 },
    { name: 'ext-float32', format: 'float', bitDepth: 32, extensible: true, peak: 0.25 },
  ];
  for (const c of cases) {
    const buf = makeWav({
      format: c.format,
      bitDepth: c.bitDepth,
      channels: 2,
      sampleRate: 48000,
      extensible: c.extensible,
      samples: [0, 0, c.peak, -c.peak, 0.1, -0.1],
    });
    const info = parseWavBuffer(buf);
    assert.equal(info.sampleRate, 48000, c.name);
    assert.equal(info.channels, 2, c.name);
    assert.equal(info.bitDepth, c.bitDepth, c.name);
    assert.equal(info.format, c.format, c.name);
    assert.equal(info.extensible, c.extensible, c.name);
    assert.equal(info.frames, 3, c.name);
    assert.ok(Math.abs(info.durationSec - 3 / 48000) < 1e-9, c.name);
    assert.ok(Math.abs(info.peakLinear - c.peak) < 1e-3, `${c.name}: ${info.peakLinear} vs ${c.peak}`);
    const expectedDb = 20 * Math.log10(c.peak);
    assert.ok(Math.abs(info.peakDbfs - expectedDb) < 0.05, `${c.name}: ${info.peakDbfs} vs ${expectedDb}`);
  }

  const silence = parseWavBuffer(makeWav({ format: 'float', bitDepth: 32, channels: 1, samples: [0, 0, 0] }));
  assert.equal(silence.peakLinear, 0);
  assert.equal(silence.peakDbfs, null);
});

// ---- Hand-built WAV files, for headers makeWav() above refuses to write ----

function chunk(id, body) {
  const pad = body.length % 2;
  const buf = Buffer.alloc(8 + body.length + pad);
  buf.write(id, 0, 'latin1');
  buf.writeUInt32LE(body.length, 4);
  body.copy(buf, 8);
  return buf;
}

function fmtBody({ tag = 1, channels, sampleRate = 48000, blockAlign, bitDepth }) {
  const b = Buffer.alloc(16);
  b.writeUInt16LE(tag, 0);
  b.writeUInt16LE(channels, 2);
  b.writeUInt32LE(sampleRate, 4);
  b.writeUInt32LE((sampleRate * blockAlign) >>> 0, 8);
  b.writeUInt16LE(blockAlign, 12);
  b.writeUInt16LE(bitDepth, 14);
  return b;
}

function riff(chunks) {
  const body = Buffer.concat([Buffer.from('WAVE', 'latin1'), ...chunks]);
  const head = Buffer.alloc(8);
  head.write('RIFF', 0, 'latin1');
  head.writeUInt32LE(body.length, 4);
  return Buffer.concat([head, body]);
}

test('parseWavBuffer rejects a block align smaller than channels x bytes per sample, quickly', { timeout: 10_000 }, () => {
  // 65535 channels with a tiny block align and 1 MB of data: without the check the peak scan
  // would make ~10^10 reads before it hit the end of the buffer.
  const malformed = riff([
    chunk('fmt ', fmtBody({ channels: 65535, blockAlign: 2, bitDepth: 16 })),
    chunk('data', Buffer.alloc(1024 * 1024)),
  ]);
  const t0 = Date.now();
  assert.throws(() => parseWavBuffer(malformed), /block align/i);
  assert.ok(Date.now() - t0 < 1000, 'must fail fast, not scan the data');

  const tooSmall = [
    { channels: 2, blockAlign: 2, bitDepth: 16 },
    { channels: 2, blockAlign: 4, bitDepth: 24 },
    { channels: 1, blockAlign: 2, bitDepth: 32 },
    { channels: 65535, blockAlign: 1, bitDepth: 16 },
  ];
  for (const c of tooSmall) {
    const buf = riff([chunk('fmt ', fmtBody(c)), chunk('data', Buffer.alloc(4096))]);
    assert.throws(() => parseWavBuffer(buf), /block align/i, JSON.stringify(c));
  }
});

test('parseWavBuffer rejects zero channels and unsupported bit depths', () => {
  const data = chunk('data', Buffer.alloc(64));
  assert.throws(
    () => parseWavBuffer(riff([chunk('fmt ', fmtBody({ channels: 0, blockAlign: 4, bitDepth: 16 })), data])),
    /channel/i,
  );
  for (const bitDepth of [0, 8, 12, 20, 64]) {
    assert.throws(
      () => parseWavBuffer(riff([chunk('fmt ', fmtBody({ channels: 1, blockAlign: 8, bitDepth })), data])),
      /bit depth/i,
      `PCM ${bitDepth}-bit`,
    );
  }
  assert.throws(
    () => parseWavBuffer(riff([chunk('fmt ', fmtBody({ tag: 3, channels: 1, blockAlign: 8, bitDepth: 64 })), data])),
    /bit depth/i,
    'float 64-bit',
  );
});

test('parseWavBuffer accepts a block align larger than one sample per channel (padded frames)', () => {
  const samples = Buffer.alloc(16 * 4); // 8 frames of 8 bytes: stereo 16-bit plus 4 padding bytes
  samples.writeInt16LE(0x4000, 8 * 3); // frame 3, left = 0.5
  const info = parseWavBuffer(
    riff([chunk('fmt ', fmtBody({ channels: 2, blockAlign: 8, bitDepth: 16 })), chunk('data', samples)]),
  );
  assert.equal(info.frames, 8);
  assert.ok(Math.abs(info.peakLinear - 0.5) < 1e-3);
});

test('parseWavBuffer pads odd-sized chunks to an even offset, as RIFF requires', () => {
  const samples = Buffer.alloc(8);
  samples.writeInt16LE(0x4000, 2); // 0.5
  const fmt = chunk('fmt ', fmtBody({ channels: 1, blockAlign: 2, bitDepth: 16 }));

  // An odd-sized chunk before `data`: the pad byte must be skipped to find `data`.
  const info = parseWavBuffer(riff([fmt, chunk('LIST', Buffer.from('abc')), chunk('data', samples)]));
  assert.equal(info.frames, 4);
  assert.ok(Math.abs(info.peakLinear - 0.5) < 1e-3);

  // An odd-sized `data` chunk followed by another chunk: the frame count ignores the stray byte.
  const oddData = Buffer.concat([samples, Buffer.from([0x7f])]);
  const info2 = parseWavBuffer(riff([fmt, chunk('data', oddData), chunk('LIST', Buffer.from('xy'))]));
  assert.equal(info2.frames, 4);

  // An odd-sized `fmt ` chunk (17 bytes: one extra byte) is padded too.
  const fmtOdd = chunk('fmt ', Buffer.concat([fmtBody({ channels: 1, blockAlign: 2, bitDepth: 16 }), Buffer.from([0])]));
  const info3 = parseWavBuffer(riff([fmtOdd, chunk('data', samples)]));
  assert.equal(info3.frames, 4);
});
