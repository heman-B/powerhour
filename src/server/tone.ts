import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { WAV_HEADER_BYTES } from "./audio.ts";
import type { MicTone } from "./report.ts";

// Down-tone: at each sentence end of the mic track, the pitch slope over the last 400 ms; falling = down. No AI.
// Pitch per 40 ms frame by autocorrelation (the shortest strong peak, so a voice is not heard an octave low), then a straight line through the frames' semitones.
// The numbers below are first values: the founder's check of 10 marked endings is what tunes them.

export const TONE_WINDOW_MS = 400;
export const DOWN_SLOPE_SEMITONES_PER_SECOND = -3; // about 1.2 semitones over the window; flat or rising speech is above it
const FRAME_MS = 40;
const MIN_PITCH_HZ = 60;
const MAX_PITCH_HZ = 400;
const MIN_VOICED_FRAMES = 4; // under this the ending is not measurable (breath, silence, a trailing-off whisper) and counts in neither number
const MIN_CORRELATION = 0.5; // normalised autocorrelation below this = not voiced
const SHORTEST_PEAK_SHARE = 0.9; // the shortest local peak within this share of the best one wins
const SILENCE_RMS = 0.005; // full scale = 1

type Samples = Int16Array | Float32Array;

// Hz of one frame, null = silent or not voiced.
function pitchOf(frame: Float64Array, sampleRate: number): number | null {
  const size = frame.length;
  const energyUpTo = new Float64Array(size + 1); // energyUpTo[n] = sum of the first n squares
  for (let index = 0; index < size; index += 1) energyUpTo[index + 1] = (energyUpTo[index] as number) + (frame[index] as number) ** 2;
  const total = energyUpTo[size] as number;
  if (Math.sqrt(total / size) < SILENCE_RMS) return null;
  const minLag = Math.floor(sampleRate / MAX_PITCH_HZ);
  const maxLag = Math.ceil(sampleRate / MIN_PITCH_HZ);
  const correlation = new Float64Array(maxLag + 2);
  let best = 0;
  for (let lag = minLag - 1; lag <= maxLag + 1; lag += 1) {
    let product = 0;
    for (let index = 0; index + lag < size; index += 1) product += (frame[index] as number) * (frame[index + lag] as number);
    const energy = (energyUpTo[size - lag] as number) * (total - (energyUpTo[lag] as number)); // the two overlapping stretches' energies
    correlation[lag] = energy > 0 ? product / Math.sqrt(energy) : 0;
    if (lag >= minLag && lag <= maxLag) best = Math.max(best, correlation[lag] as number);
  }
  if (best < MIN_CORRELATION) return null;
  for (let lag = minLag; lag <= maxLag; lag += 1) {
    const here = correlation[lag] as number;
    if (here >= SHORTEST_PEAK_SHARE * best && here >= (correlation[lag - 1] as number) && here >= (correlation[lag + 1] as number)) return sampleRate / lag;
  }
  return null;
}

// Semitones per second of the pitch over the last 400 ms before `endSeconds`; null = fewer than 4 voiced frames. An end past the data is the end of the data.
export function endSlope(samples: Samples, sampleRate: number, endSeconds: number): number | null {
  const fullScale = samples instanceof Int16Array ? 32768 : 1;
  const frameSize = Math.round((sampleRate * FRAME_MS) / 1000);
  const end = Math.min(samples.length, Math.round(endSeconds * sampleRate));
  const start = Math.max(0, end - Math.round((sampleRate * TONE_WINDOW_MS) / 1000));
  const points: { seconds: number; semitones: number }[] = [];
  for (let at = start; at + frameSize <= end; at += frameSize) {
    const hz = pitchOf(Float64Array.from(samples.subarray(at, at + frameSize), (value) => value / fullScale), sampleRate);
    if (hz !== null) points.push({ seconds: (at - start + frameSize / 2) / sampleRate, semitones: 12 * Math.log2(hz) });
  }
  if (points.length < MIN_VOICED_FRAMES) return null;
  const meanSeconds = points.reduce((sum, point) => sum + point.seconds, 0) / points.length;
  const meanSemitones = points.reduce((sum, point) => sum + point.semitones, 0) / points.length;
  const covariance = points.reduce((sum, point) => sum + (point.seconds - meanSeconds) * (point.semitones - meanSemitones), 0);
  const variance = points.reduce((sum, point) => sum + (point.seconds - meanSeconds) ** 2, 0);
  return covariance / variance;
}

// down of the measurable sentence ends (`segmentEnds` in seconds on this track's recording); total counts the measurable ones only.
export function downTone(samples: Samples, sampleRate: number, segmentEnds: number[]): { down: number; total: number } {
  let down = 0;
  let total = 0;
  for (const end of segmentEnds) {
    const slope = endSlope(samples, sampleRate, end);
    if (slope === null) continue;
    total += 1;
    if (slope < DOWN_SLOPE_SEMITONES_PER_SECOND) down += 1;
  }
  return { down, total };
}

// --- the recording on disk ---

// audio.ts's WAV: a 44-byte header then 16-bit mono PCM. A half sample at the end (a crash) is dropped.
export function wavSamples(wav: Buffer): { samples: Int16Array; sampleRate: number } {
  if (wav.length < WAV_HEADER_BYTES || wav.toString("ascii", 0, 4) !== "RIFF" || wav.toString("ascii", 36, 40) !== "data") throw new Error("not a WAV file written by audio.ts");
  const samples = new Int16Array(Math.floor((wav.length - WAV_HEADER_BYTES) / 2));
  for (let index = 0; index < samples.length; index += 1) samples[index] = wav.readInt16LE(WAV_HEADER_BYTES + 2 * index);
  return { samples, sampleRate: wav.readUInt32LE(24) };
}

// The track's files in recording order: `<id>-mic-part1.wav` … `-partN.wav` (a restart cut the recording), then `<id>-mic.wav`; the segment times run over all of them as one.
// Same rule as whisper.ts, whose times these are.
async function micFiles(audioDir: string, callId: number): Promise<string[]> {
  let names: string[];
  try {
    names = await readdir(audioDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const pattern = new RegExp(`^${callId}-mic(?:-part(\\d+))?\\.wav$`);
  const found: { name: string; part: number }[] = [];
  for (const name of names) {
    const match = pattern.exec(name);
    if (match !== null) found.push({ name, part: match[1] === undefined ? Infinity : Number(match[1]) });
  }
  return found.sort((first, second) => first.part - second.part).map((entry) => join(audioDir, entry.name));
}

export function readMicTone(audioDir: string): MicTone {
  return async (callId, segmentEnds) => {
    const files = await micFiles(audioDir, callId);
    if (files.length === 0) return null;
    const recordings = await Promise.all(files.map(async (file) => wavSamples(await readFile(file))));
    const sampleRate = (recordings[0] as { sampleRate: number }).sampleRate;
    if (recordings.some((recording) => recording.sampleRate !== sampleRate)) throw new Error(`call ${callId}: the mic recordings differ in sample rate`);
    const whole = new Int16Array(recordings.reduce((sum, recording) => sum + recording.samples.length, 0));
    let offset = 0;
    for (const recording of recordings) {
      whole.set(recording.samples, offset);
      offset += recording.samples.length;
    }
    return downTone(whole, sampleRate, segmentEnds);
  };
}
