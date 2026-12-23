// What `render` needs of the SDK's `Luna` object, on top of stub-luna.mjs: enough to run it
// without the SDK. Like the SDK, load() answers from memory and only reload() asks LUNA again; if
// what it asks about is gone, the answer is empty and the old values stay. Loading a session closes
// the others, as the SDK says LUNA does.
import { writeFileSync } from 'node:fs';
import { writeFloatWav } from './fake-luna.mjs';
import { makeFolder, makeStubLuna, rowPathOf } from './stub-luna.mjs';

/** The error the SDK rejects a request with that LUNA did not answer in time. */
const noAnswer = () => Object.assign(new Error('did not answer'), { code: 'timeout' });
const refused = () => Object.assign(new Error('refused'), { code: 'uasrv.default_error' });

/**
 * @param plugins   plugin ID -> what its slot shows on each read, the last one from then on:
 *                  'loading' | 'loaded' | 'replaced' (by another plugin, which is loaded) | an
 *                  error code of LUNA's | 'unlicensed' | 'off' (both have an instance) | 'gone' (the
 *                  slot is) | 'closed' (the session is) | 'slow' (loaded, but the answer takes 300 ms)
 *                  | 'timeout' (the SDK gives up on the read) | 'silent' (no answer at all).
 *                  Default: ['loaded'].
 * @param insertMode 'ok' | 'refused' | 'timeout' | 'silent' (both: LUNA takes the plugin, but its
 *                  answer does not come) | 'lost' (as 'timeout', and LUNA does not take it either)
 * @param newSession 'ok' | 'no uid' (the session is there, but the reply does not name it)
 * @param trackMode 'ok' | 'none' (LUNA accepts the request but makes no track)
 * @param importMode 'ok' | 'refused' (the path and the upload) | 'background' (works, but a read the
 *                  SDK started on the side fails, and nobody handles that)
 * @param engine    [before, after] the export: { bufferSize, devices: [{ rate, online?, fails? }], slowMs? }
 * @param exportMode 'ok' | 'hangs' | 'fails' | 'garbage' (writes a file that is no WAV) | 'broken'
 *                  (a WAV with samples that are no numbers) | 'missing' (finishes without a file) |
 *                  'no reply' (hangs, and the answer to its start does not come in time)
 * @param onExport  called with `state` when an export starts
 *
 * `state.exports` holds the output path of every export that was started, `state.renders` what
 * LUNA lists as exports, `state.aborted` the sessions whose export was aborted, and `state.steps`
 * the order of 'engine', 'slot' and 'export'.
 */
export function makeRenderStub({
  plugins = {},
  insertMode = 'ok',
  newSession = 'ok',
  trackMode = 'ok',
  importMode = 'ok',
  engine,
  exportMode = 'ok',
  onExport,
  ...lunaOptions
} = {}) {
  const stub = makeStubLuna(lunaOptions);
  const { luna, state, request } = stub;
  const same = { bufferSize: 256, devices: [{ rate: 48000 }] };
  const [before, after] = engine ?? [same, same];
  Object.assign(state, { exports: [], renders: [], aborted: [], steps: [] });
  const slotReads = new Map();
  const engineNow = () => (state.exports.length ? after : before);

  luna.raw.get = async (path) => {
    request();
    if (path === '/status') return { properties: { name: 'LUNA', version: '3.1.3.4723' } };
    if (path === '/preferences/io_buffer_size') return engineNow().bufferSize;
    return slotReads.get(path)?.();
  };
  const addRender = (sessionUid) => {
    const render = { sessionUid, isTerminal: false };
    render.property = (key) => ({ value: key === 'session_uid' ? sessionUid : undefined });
    render.abort = async () => {
      request();
      state.aborted.push(sessionUid);
    };
    state.renders.push(render);
    return render;
  };
  luna.renders = {
    reload: async () => request(),
    get items() {
      return state.renders;
    },
  };
  let devices = [];
  luna.devices = {
    load: async () => request(),
    reload: async () => {
      request();
      state.steps.push('engine');
      await new Promise((resolve) => setTimeout(resolve, engineNow().slowMs ?? 0));
      devices = engineNow().devices.map(({ rate, online = true, fails }) => ({
        online: { value: online },
        sampleRate: { value: rate },
        reload: async () => {
          request();
          if (fails) throw refused();
        },
      }));
    },
    get items() {
      return devices;
    },
  };

  const HAS_INSTANCE = ['loaded', 'slow', 'replaced', 'unlicensed', 'off'];
  const makeSlot = (id) => {
    let reads = 0;
    const slot = { id, path: `/slots/${id}`, pluginId: { value: null }, pluginError: { value: null }, loaded: { value: false }, isEmpty: true };
    const ask = async () => {
      request();
      state.steps.push('slot');
      const shows = plugins[slot.pluginId.value] ?? ['loaded'];
      const now = shows[Math.min(reads, shows.length - 1)];
      reads += 1;
      if (now === 'timeout') throw noAnswer();
      if (now === 'silent') await new Promise(() => undefined);
      if (now === 'slow') await new Promise((resolve) => setTimeout(resolve, 300));
      if (now === 'closed') state.sessions = [];
      if (now === 'closed' || now === 'gone') return {};
      if (now === 'replaced') slot.pluginId.value = 'com.example.vst3.other';
      const loaded = HAS_INSTANCE.includes(now);
      const properties = {
        plugin_id: slot.pluginId.value,
        external_sdk_instance_id: loaded ? 7 : null,
        plugin_error: loaded || now === 'loading' ? null : now,
        plugin_license_error: now === 'unlicensed' ? 'mixer.plugin_not_licensed' : null,
        plugin_power: now !== 'off',
      };
      return { properties };
    };
    slotReads.set(slot.path, ask);
    slot.load = async () => request();
    slot.reload = async () => {
      const { properties } = await ask();
      if (!properties) return;
      slot.loaded.value = properties.external_sdk_instance_id !== null;
      slot.pluginError.value = properties.plugin_error;
    };
    return slot;
  };

  const openForRender = ({ name, directory_path: directory, session_package_uid: packageUid }) => {
    makeFolder(directory, name);
    const packagePath = rowPathOf(directory, name);
    state.rows.push({ uid: packageUid, name, path: packagePath });
    const session = stub.addSession({ name, packageUid, packagePath });
    const effects = { load: async () => request(), items: [0, 1, 2].map((i) => makeSlot(`effect_${i}`)) };
    const track = {
      id: 'track_1',
      effects,
      insert: async (pluginId, { slot: id }) => {
        request();
        if (insertMode === 'refused') throw refused();
        const slot = effects.items.find((s) => s.id === id);
        if (slot && insertMode !== 'lost') slot.pluginId.value = pluginId;
        if (insertMode === 'silent') await new Promise(() => undefined);
        if (insertMode !== 'ok') throw noAnswer();
        return slot;
      },
    };
    const source = { id: 'source_1', length: { value: 1e8 }, reload: async () => request() };
    const importAudio = async () => {
      request();
      if (importMode === 'refused') throw refused();
      if (importMode === 'background') void Promise.reject(noAnswer());
      return source;
    };
    const done = () => {
      if (exportMode === 'fails') return Promise.reject(Object.assign(new Error('the export failed'), { code: 'failed' }));
      return new Promise((resolve) => {
        setTimeout(resolve, exportMode === 'hangs' ? 60_000 : 0);
      });
    };
    return Object.assign(session, {
      tracks: { load: async () => request() },
      buses: { load: async () => request() },
      master: null,
      newTrack: async () => (trackMode === 'none' ? [] : [track]),
      importPath: importAudio,
      uploadFile: importAudio,
      insertClip: async () => request(),
      musical: { ready: async () => request(), timeline: { tickAtSeconds: (sec) => sec * 1000 } },
      bounceMain: async ({ outputPath }) => {
        request();
        state.steps.push('export');
        state.exports.push(outputPath);
        const render = Object.assign(addRender(session.uid), { done });
        if (exportMode === 'ok') writeFloatWav(outputPath, 48000, new Float32Array(4800).fill(0.5));
        if (exportMode === 'garbage') writeFileSync(outputPath, 'no WAV '.repeat(20));
        if (exportMode === 'broken') writeFloatWav(outputPath, 48000, Float32Array.of(0.25, NaN, Infinity, -0.5));
        onExport?.(state);
        if (exportMode === 'no reply') throw noAnswer();
        return { render };
      },
    });
  };
  luna.raw.post = async (path, body) => {
    request();
    const { uid } = openForRender(body);
    return newSession === 'no uid' ? {} : { session_uid: uid };
  };
  luna.sessions.loadSession = async (uid) => {
    request();
    state.sessions = state.sessions.filter((s) => s.uid === uid);
    return state.sessions[0];
  };
  stub.addRender = addRender;
  return stub;
}
