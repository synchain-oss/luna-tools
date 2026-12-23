import { EXIT } from '../errors.mjs';
import { engineFacts, lunaStatus, openSessions, withLuna } from '../luna.mjs';

export async function runStatus(opts) {
  const data = await withLuna(opts, async (luna) => {
    const status = await lunaStatus(luna);
    const engine = await engineFacts(luna);

    // Null, not an empty list, where LUNA does not say.
    let audioEngine = { enabled: null, type: null, drivers: null };
    try {
      await luna.activeAudioEngine.load();
      audioEngine = {
        enabled: luna.activeAudioEngine.enabled.value ?? null,
        type: luna.activeAudioEngine.engineType.value ?? null,
        drivers:
          luna.activeAudioEngine.devices.value?.map((d) => ({
            id: d.id ?? null,
            name: d.name ?? null,
            type: d.type ?? null,
          })) ?? null,
      };
    } catch {
      // Older engines may not expose active_audio_engine.
    }

    const sessions = await openSessions(luna, null);
    return {
      luna: status,
      ioBufferSize: engine.bufferSize,
      sampleRate: engine.sampleRate,
      audioEngine,
      openSessions: {
        count: sessions.liveCount,
        scratchCount: sessions.scratchOpen,
        otherCount: Math.max(0, sessions.foreign - sessions.scratchOpen),
      },
    };
  });

  return { exitCode: EXIT.OK, data };
}

export function formatStatus(data) {
  const drivers = data.audioEngine.drivers?.map((d) => d.name).filter(Boolean);
  const lines = [
    `LUNA:          ${data.luna.name ?? 'LUNA'} ${data.luna.version ?? '(unknown version)'}`,
    `Buffer size:   ${data.ioBufferSize ?? '(unavailable)'}`,
    `Sample rate:   ${data.sampleRate ?? '(unavailable)'}`,
    `Audio engine:  ${data.audioEngine.enabled === null ? '(unavailable)' : data.audioEngine.enabled ? 'enabled' : 'disabled'}${data.audioEngine.type ? ` (${data.audioEngine.type})` : ''}`,
    `Active driver: ${!drivers ? '(unavailable)' : drivers.length ? drivers.join(', ') : '(none)'}`,
    `Open sessions: ${data.openSessions.count} (scratch: ${data.openSessions.scratchCount}, other: ${data.openSessions.otherCount})`,
  ];
  return lines.join('\n');
}
