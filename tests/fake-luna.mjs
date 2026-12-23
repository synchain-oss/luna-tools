// Minimal fake LUNA WebSocket server wrapping the SDK's MockEngine.
// Used only by integration tests when LUNA_SDK is set.
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { loadSdk } from '../src/luna.mjs';

export function writeFloatWav(filePath, sampleRate, left, right = left) {
  const dataBytes = left.length * 8;
  const buf = Buffer.alloc(68 + dataBytes);
  buf.write('RIFF', 0, 'latin1');
  buf.writeUInt32LE(60 + dataBytes, 4);
  buf.write('WAVEfmt ', 8, 'latin1');
  buf.writeUInt32LE(40, 16);
  buf.writeUInt16LE(0xfffe, 20);
  buf.writeUInt16LE(2, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 8, 28);
  buf.writeUInt16LE(8, 32);
  buf.writeUInt16LE(32, 34);
  buf.writeUInt16LE(22, 36);
  buf.writeUInt16LE(32, 38);
  buf.writeUInt32LE(3, 40);
  Buffer.from('0300000000001000800000aa00389b71', 'hex').copy(buf, 44);
  buf.write('data', 60, 'latin1');
  buf.writeUInt32LE(dataBytes, 64);
  for (let i = 0; i < left.length; i += 1) {
    buf.writeFloatLE(left[i], 68 + i * 8);
    buf.writeFloatLE(right[i], 72 + i * 8);
  }
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, buf);
}

/**
 * Ports a WebSocket client does not connect to (WHATWG Fetch, "bad port"), as far as a system hands
 * them out as free ones, and LUNA's own port.
 */
const UNUSABLE_PORTS = new Set([
  1719, 1720, 1723, 2049, 3659, 4045, 4190, 4718, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
]);

/** Let `server` listen on a free loopback port that a WebSocket client can use. */
export async function listenOnUsablePort(server) {
  for (;;) {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    if (!UNUSABLE_PORTS.has(port)) return port;
    await new Promise((resolve) => server.close(resolve));
  }
}

function readSimpleFloatWav(filePath) {
  const buf = readFileSync(filePath);
  let at = 12;
  let channels = 2;
  let rate = 48000;
  let data = new Float32Array(0);
  while (at + 8 <= buf.length) {
    const id = buf.toString('latin1', at, at + 4);
    const size = buf.readUInt32LE(at + 4);
    if (id === 'fmt ') {
      channels = buf.readUInt16LE(at + 10);
      rate = buf.readUInt32LE(at + 12);
    }
    if (id === 'data') {
      data = new Float32Array(buf.buffer.slice(buf.byteOffset + at + 8, buf.byteOffset + at + 8 + size));
    }
    at += 8 + size + (size % 2);
  }
  const frames = Math.floor(data.length / channels);
  const left = Float32Array.from({ length: frames }, (_, i) => data[i * channels]);
  return { rate, samples: left };
}

export async function startFakeLuna(options = {}) {
  const Luna = loadSdk(options.sdk);
  const engine = new Luna.MockEngine({ clock: false });
  const rate = options.rate ?? 48000;
  const log = [];

  engine.setValue('/status', 'name', 'LUNA');
  engine.setValue('/status', 'version', options.version ?? '3.1.3.4723');
  engine.setValue('/preferences', 'io_buffer_size', options.buffer ?? 256);

  // Set up mock driver, active audio engine, and device output.
  const driver = {
    id: 'mock_driver_1',
    name: options.driverName ?? 'Mock Audio Device',
    type: 'asio',
    num_inputs: 2,
    num_outputs: 2,
  };
  if (engine.has('/drivers')) {
    engine.setValue('/drivers', 'connected', [driver]);
  }
  engine.setValue('/', 'active_audio_engine', {
    enabled: options.audioEnabled ?? true,
    audio_engine_type: options.audioEngineType ?? 'other',
    devices: [driver],
  });
  if (engine.has('/devices')) {
    engine.addNode('/devices/mock_dev_1', {
      properties: { name: driver.name, device_type: 'other', online: true, sample_rate: rate },
    });
    engine.addNode('/devices/mock_dev_1/outputs', { properties: {} });
    engine.addNode('/devices/mock_dev_1/outputs/out_1', {
      properties: {
        uid: 'out_1',
        name: 'Monitor L/R',
        type: 'output',
        stem_format: 'stereo',
        IOType: ['CtrlRoom'],
        in_use: true,
        device_id: 'mock_dev_1',
        device_name: driver.name,
        device_channels: [0, 1],
        channel_index: [0, 1],
      },
    });
  }

  // Register generic plugins.
  const defaultPlugins = options.plugins ?? [
    { id: 'com.example.vst3.00000000000000000000000000000001', name: 'My Plugin', version: '1.0.0' },
    { id: 'com.example.au.my_plugin', name: 'My Plugin', version: '1.0.0' },
  ];
  for (const p of defaultPlugins) {
    engine.addPlugin(p.id, { name: p.name, manufacturer: p.vendor ?? 'Example', version: p.version ?? '1.0.0' });
  }

  // Track imported audio buffers.
  const audio = new Map();
  const baseAddSession = engine.addSession.bind(engine);
  engine.addSession = (uid, opts = {}) => {
    const pkg = baseAddSession(uid, opts);
    if (options.sessionDir && opts.name) {
      engine.setValue(`/sessions/${uid}`, 'session_package_path', join(options.sessionDir, opts.name));
    }
    return pkg;
  };

  // Like real LUNA on Windows (docs/FACTS.md, entry 8), paths it reports are the directory that was
  // passed to new_session, verbatim, plus backslash-joined segments: `<dir>\<name>\<name>.luna`.
  // Elsewhere there is no verified behavior, so use plain forward slashes.
  const sep = options.pathSep ?? (process.platform === 'win32' ? '\\' : '/');
  const packagePathOf = (directory, name) => `${directory}${sep}${name}${sep}${name}.luna`;

  // Patch /sessions/new_session to handle optional add_default_extensions, create the session
  // folder on disk like LUNA does, and record the workspace entry the way LUNA reports it.
  const sessionCmds = engine.nodes.get('/sessions').commands;
  const origNewSession = sessionCmds.get('new_session');
  sessionCmds.set('new_session', (data, eng) => {
    const res = origNewSession(data, eng);
    if (data.session_package_uid && data.directory_path) {
      const folder = join(data.directory_path, data.name);
      mkdirSync(join(folder, 'Audio'), { recursive: true });
      writeFileSync(join(folder, `${data.name}.luna`), 'fake session file');
      writeFileSync(join(folder, 'Audio', 'imported.wav'), 'fake audio');
      eng.setValue(`/workspace/sessions/${data.session_package_uid}`, 'directory_path', `${data.directory_path}${sep}${data.name}`);
      eng.setValue(`/sessions/${res.session_uid}`, 'session_package_path', packagePathOf(data.directory_path, data.name));
    }
    // The session exists, but the caller never sees the reply (a lost or late answer).
    if (options.newSessionReplyLost) throw new Luna.Error('uasrv.timeout', 'new_session reply lost');
    return res;
  });

  // Loading a session closes the one that is open: the SDK says so of LUNA, its mock does not do it.
  const origLoadSession = sessionCmds.get('load_session');
  sessionCmds.set('load_session', (data, eng) => {
    const res = origLoadSession(data, eng);
    for (const uid of eng.children('/sessions')) {
      const background = eng.value(`/sessions/${uid}`, 'session_type') === 'device_mixer';
      if (uid !== data.session_uid && !background) eng.removeNode(`/sessions/${uid}`);
    }
    return res;
  });

  // Patch /sessions/delete_session to behave like LUNA on Windows (docs/FACTS.md, entry 7): when
  // it succeeds, the session folder on disk goes too; with the database_error quirks it stays.
  const origDeleteSession = sessionCmds.get('delete_session');
  sessionCmds.set('delete_session', (data, eng) => {
    if (options.deleteQuirk === 'db-error-sticky') {
      throw new Luna.Error('device.database_error', 'database error (row kept)');
    }
    if (options.deleteQuirk === 'db-error-removes') {
      origDeleteSession(data, eng);
      throw new Luna.Error('device.database_error', 'database error (row removed)');
    }
    const pkg = String(data?.session_package_uid ?? '').replaceAll('-', '');
    const row = `/workspace/sessions/${pkg}`;
    const folder = pkg && eng.has(row) ? eng.value(row, 'directory_path') : null;
    const res = origDeleteSession(data, eng);
    if (folder) rmSync(folder, { recursive: true, force: true });
    return res;
  });

  // The mock joins a row's directory and file name with `/`; LUNA on Windows used a backslash there.
  const wsCmds = engine.nodes.get('/workspace').commands;
  const origQuery = wsCmds.get('query');
  wsCmds.set('query', (data, eng) => {
    // LUNA's workspace listing does not show the package (even though it exists).
    if (options.unlistedPackages) return { results: { num_rows: 0 } };
    const reply = origQuery(data, eng);
    const paths = reply?.results?.path;
    if (sep !== '/' && Array.isArray(paths)) {
      reply.results.path = paths.map((p) => p.replace(/\/([^/]*)$/, `${sep}$1`));
    }
    return reply;
  });

  // Patch /workspace/import_file to support local_copy fallback testing.
  const impCmds = engine.nodes.get('/workspace').commands;
  const origImportFile = impCmds.get('import_file');
  impCmds.set('import_file', (data, eng) => {
    if (data.phase !== 'local_copy') {
      return origImportFile(data, eng);
    }
    if (options.noLocalImport) throw new Luna.Error('device.database_error', 'cannot read local path');
    const { uid } = origImportFile({ ...data, phase: 'begin' }, eng);
    origImportFile({ ...data, phase: 'transfer', uid, file_data: readFileSync(data.path).toString('base64') }, eng);
    const done = origImportFile({ ...data, phase: 'end', uid }, eng).uid;
    audio.set(done, readSimpleFloatWav(data.path));
    return { uid: done };
  });

  // Patch /renders to write a real WAV file or fail on demand.
  const renCmds = engine.nodes.get('/renders').commands;
  const plans = new Map();
  const origNewRender = renCmds.get('new');
  const origStartRender = renCmds.get('start');
  renCmds.set('new', (data, eng) => {
    plans.set(data.uid, data);
    return origNewRender(data, eng);
  });
  renCmds.set('start', (data, eng) => {
    const res = origStartRender(data, eng);
    const plan = plans.get(data.uid);
    const base = `/sessions/${plan.session_uid}`;
    const sec = (t) => eng.secondsAt(base, t);
    const total = Math.max(1, Math.round(sec(eng.value(`${base}/contexts/main`, 'selection_stop')) * rate));
    // The render starts but never ends on its own, e.g. to interrupt it or to let a time limit hit.
    if (options.renderHang) return res;
    setTimeout(() => {
      if (options.renderFail) {
        eng.finishRender(data.uid, { state: 'aborted', remove: true });
        return;
      }
      const out = new Float32Array(total);
      for (const trackId of eng.children(`${base}/tracks`)) {
        const pl = eng.value(`${base}/tracks/${trackId}`, 'playlist_uid');
        if (!pl) continue;
        for (const clipId of eng.children(`${base}/playlists/${pl}/clips`)) {
          const props = eng.properties(`${base}/playlists/${pl}/clips/${clipId}`);
          const src = audio.get(props.source_uid);
          if (!src) continue;
          const at = Math.round(sec(props.start) * rate);
          for (let i = 0; i < src.samples.length && at + i < out.length; i += 1) {
            out[at + i] += src.samples[i] * (options.gain ?? 1);
          }
        }
      }
      log.push({ render: true, realTime: Boolean(plan.real_time), total });
      for (const file of Object.values(plan.output_paths ?? {})) {
        writeFloatWav(file, rate, out);
      }
      eng.finishRender(data.uid, { state: 'completed', remove: true });
    }, 20);
    return res;
  });

  if (options.background) {
    engine.addSession('mixer_bg', { name: 'mixer', focused: false });
    engine.setValue('/sessions/mixer_bg', 'session_type', 'device_mixer');
    engine.setValue('/sessions', 'focused_session', '0'.repeat(32));
  }
  if (options.foreign) {
    engine.addSession('foreign_1', { name: 'Private Song', packageUid: 'f'.repeat(32) });
  }
  if (options.foreignRender) {
    // An export somebody else started: /renders is engine-wide, so luna-tools must leave it alone.
    engine.addNode('/renders/foreign_render', {
      properties: {
        uid: 'foreign_render',
        name: 'Somebody Elses Export',
        type: 'bounce',
        session_uid: '',
        state: 'running',
        percent_complete: 10,
        error_message: null,
        render_is_offline: true,
        total_samples: 0,
      },
    });
  }

  /**
   * A scratch session as an interrupted run leaves it: its folder on disk, its workspace entry,
   * and (with `open: true`) the session still open in LUNA. `folderOnly` skips the entry.
   */
  const addScratchLeftover = ({ name, uid, directory, open = false, folderOnly = false, openPath }) => {
    const folder = join(directory, name);
    mkdirSync(join(folder, 'Audio'), { recursive: true });
    writeFileSync(join(folder, `${name}.luna`), 'fake session file');
    writeFileSync(join(folder, 'Audio', 'imported.wav'), 'fake audio');
    if (folderOnly) return folder;
    engine.addPackage(uid, { name, directoryPath: `${directory}${sep}${name}` });
    if (open) {
      engine.addSession(`open_${uid}`, { name, packageUid: uid });
      engine.setValue(`/sessions/open_${uid}`, 'session_package_path', openPath ?? packagePathOf(directory, name));
    }
    return folder;
  };

  // Minimal WebSocket server on a random loopback port.
  let hung = false;
  const sockets = new Set();
  const server = createServer();
  server.on('upgrade', (req, sock) => {
    sockets.add(sock);
    const accept = createHash('sha1')
      .update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64');
    sock.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    const port = engine.port();
    const subs = new Map();
    const send = (msg) => {
      const body = Buffer.from(JSON.stringify(msg));
      let header;
      if (body.length < 126) {
        header = Buffer.from([0x81, body.length]);
      } else if (body.length < 65536) {
        header = Buffer.from([0x81, 126, body.length >> 8, body.length & 0xff]);
      } else {
        header = Buffer.alloc(10);
        header[0] = 0x81;
        header[1] = 127;
        header.writeBigUInt64BE(BigInt(body.length), 2);
      }
      if (sock.writable) sock.write(Buffer.concat([header, body]));
    };

    const handleLine = async (line) => {
      const m = /^(\w+) (\S+)(?: ([\s\S]*))?$/.exec(line);
      if (!m) return;
      const [, verb, full, payload] = m;
      const [path, query = ''] = full.split('?');
      const params = Object.fromEntries(new URLSearchParams(query));
      const { ua_id, ...rest } = params;
      // `hangOnce(verb, path)`: the first request it matches is never answered (LUNA stuck on it).
      if (options.hangOnce && !hung && options.hangOnce(verb, path)) {
        hung = true;
        log.push({ verb, path, hung: true });
        return;
      }
      log.push({ verb, path });
      const q = new URLSearchParams(rest).toString();
      try {
        if (verb === 'subscribe') {
          subs.get(path)?.();
          subs.set(path, port.subscribe(path, (ev) => send(ev), { recursive: rest.recursive === '1' }));
          if (ua_id) send({ path, data: null, parameters: { ua_id } });
          return;
        }
        if (verb === 'unsubscribe') {
          subs.get(path)?.();
          subs.delete(path);
          if (ua_id) send({ path, data: null, parameters: { ua_id } });
          return;
        }
        let data = payload === undefined ? undefined : JSON.parse(payload);
        if (verb === 'set' && typeof data === 'number' && /\d[.eE]\d/.test(payload)) {
          data = Luna.float(data);
        }
        const reply = await engine.handle(port, verb, q ? `${path}?${q}` : path, data);
        // `loseReply(verb, path)`: LUNA did it, but its answer does not come in time.
        if (options.loseReply?.(verb, path)) return;
        send({ path, data: reply ?? null, parameters: { ua_id } });
      } catch (err) {
        send({ path, error: err?.code ?? 'uasrv.default_error', parameters: { ua_id } });
      }
    };

    let buf = Buffer.alloc(0);
    let parts = [];
    sock.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      for (;;) {
        if (buf.length < 2) return;
        let len = buf[1] & 127;
        let at = 2;
        if (len === 126) {
          if (buf.length < 4) return;
          len = buf.readUInt16BE(2);
          at = 4;
        } else if (len === 127) {
          if (buf.length < 10) return;
          len = Number(buf.readBigUInt64BE(2));
          at = 10;
        }
        if (buf.length < at + 4 + len) return;
        const mask = buf.subarray(at, at + 4);
        const body = Buffer.from(buf.subarray(at + 4, at + 4 + len));
        for (let i = 0; i < len; i += 1) body[i] ^= mask[i & 3];
        const fin = buf[0] & 0x80;
        const op = buf[0] & 0x0f;
        buf = buf.subarray(at + 4 + len);
        if (op === 8) return sock.end();
        if (op > 2) continue;
        parts.push(body);
        if (fin) {
          const text = Buffer.concat(parts).toString('utf8');
          parts = [];
          void handleLine(text);
        }
      }
    });
    sock.on('error', () => undefined);
    sock.on('close', () => {
      sockets.delete(sock);
      void port.close();
    });
  });

  const listeningPort = await listenOnUsablePort(server);
  return {
    engine,
    log,
    sep,
    addScratchLeftover,
    url: `ws://127.0.0.1:${listeningPort}`,
    close: () =>
      new Promise((r) => {
        for (const s of sockets) s.destroy();
        server.close(r);
      }),
  };
}
