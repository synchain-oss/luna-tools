import { readFileSync } from 'node:fs';

const GUID_PCM = '0100000000001000800000aa00389b71';
const GUID_FLOAT = '0300000000001000800000aa00389b71';

/**
 * Parse a WAV buffer and return metadata plus peak amplitude in dBFS (null: digital silence).
 * Float samples that are NaN or infinite are no part of the peak; `nonFiniteSamples` counts them.
 * Supports 16/24/32-bit integer PCM, 32-bit IEEE float, and WAVE_FORMAT_EXTENSIBLE.
 */
export function parseWavBuffer(buf) {
  if (!Buffer.isBuffer(buf)) buf = Buffer.from(buf);
  if (buf.length < 12 || buf.toString('latin1', 0, 4) !== 'RIFF' || buf.toString('latin1', 8, 12) !== 'WAVE') {
    throw new Error('Not a valid RIFF/WAVE file');
  }

  let fmt = null;
  let dataOffset = -1;
  let dataSize = 0;

  let at = 12;
  while (at + 8 <= buf.length) {
    const id = buf.toString('latin1', at, at + 4);
    const size = buf.readUInt32LE(at + 4);
    const body = at + 8;
    if (body + size > buf.length) {
      throw new Error(`Truncated "${id}" chunk in WAV file`);
    }
    if (id === 'fmt ') {
      if (size < 16) throw new Error('Invalid fmt chunk in WAV file');
      const audioFormat = buf.readUInt16LE(body);
      const channels = buf.readUInt16LE(body + 2);
      const sampleRate = buf.readUInt32LE(body + 4);
      const blockAlign = buf.readUInt16LE(body + 12);
      const bitDepth = buf.readUInt16LE(body + 14);
      let kind = null;
      if (audioFormat === 1) {
        kind = 'pcm';
      } else if (audioFormat === 3) {
        kind = 'float';
      } else if (audioFormat === 0xfffe) {
        if (size < 40) throw new Error('Invalid WAVE_FORMAT_EXTENSIBLE fmt chunk');
        const subFormat = buf.subarray(body + 24, body + 40).toString('hex');
        if (subFormat === GUID_PCM) kind = 'pcm';
        else if (subFormat === GUID_FLOAT) kind = 'float';
        else throw new Error(`Unsupported WAVE_FORMAT_EXTENSIBLE subformat GUID: ${subFormat}`);
      } else {
        throw new Error(`Unsupported WAV audio format tag: ${audioFormat}`);
      }
      if (kind === 'pcm' && ![16, 24, 32].includes(bitDepth)) {
        throw new Error(`Unsupported PCM bit depth: ${bitDepth}`);
      }
      if (kind === 'float' && bitDepth !== 32) {
        throw new Error(`Unsupported IEEE float bit depth: ${bitDepth}`);
      }
      if (channels < 1 || sampleRate <= 0 || blockAlign <= 0) {
        throw new Error('Invalid channel count, sample rate, or block align in WAV file');
      }
      // Every frame must hold one sample per channel. Without this the scan below would read
      // `channels` samples per frame from frames that are `blockAlign` bytes apart: wrong peaks
      // for a small blockAlign, or a hang for a huge channel count.
      if (blockAlign < (channels * bitDepth) / 8) {
        throw new Error(
          `Invalid WAV format: block align ${blockAlign} is smaller than ${channels} channel(s) x ${bitDepth}-bit samples`,
        );
      }
      fmt = { kind, channels, sampleRate, blockAlign, bitDepth, extensible: audioFormat === 0xfffe };
    } else if (id === 'data') {
      dataOffset = body;
      dataSize = size;
    }
    // RIFF chunks start on even offsets: a chunk with an odd size is followed by one pad byte.
    at = body + size + (size % 2);
  }

  if (!fmt) throw new Error('Missing fmt chunk in WAV file');
  if (dataOffset < 0) throw new Error('Missing data chunk in WAV file');

  const bytesPerSample = fmt.bitDepth / 8;
  const frames = Math.floor(dataSize / fmt.blockAlign);
  let peakLinear = 0;
  let nonFiniteSamples = 0;

  for (let f = 0; f < frames; f += 1) {
    const frameStart = dataOffset + f * fmt.blockAlign;
    for (let ch = 0; ch < fmt.channels; ch += 1) {
      const pos = frameStart + ch * bytesPerSample;
      let abs = 0;
      if (fmt.kind === 'float') {
        abs = Math.abs(buf.readFloatLE(pos));
        if (!Number.isFinite(abs)) {
          nonFiniteSamples += 1;
          continue;
        }
      } else if (fmt.bitDepth === 16) {
        abs = Math.abs(buf.readInt16LE(pos)) / 0x8000;
      } else if (fmt.bitDepth === 24) {
        let v = buf.readUIntLE(pos, 3);
        if (v & 0x800000) v -= 0x1000000;
        abs = Math.abs(v) / 0x800000;
      } else {
        abs = Math.abs(buf.readInt32LE(pos)) / 0x80000000;
      }
      if (abs > peakLinear) peakLinear = abs;
    }
  }

  const peakDbfs = peakLinear > 0 ? 20 * Math.log10(peakLinear) : null;
  const durationSec = frames / fmt.sampleRate;

  return {
    bytes: buf.length,
    sampleRate: fmt.sampleRate,
    channels: fmt.channels,
    bitDepth: fmt.bitDepth,
    format: fmt.kind,
    extensible: fmt.extensible,
    frames,
    durationSec,
    peakLinear,
    peakDbfs,
    nonFiniteSamples,
  };
}

export function readWavInfo(filePath) {
  return parseWavBuffer(readFileSync(filePath));
}
