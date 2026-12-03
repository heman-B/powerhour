import { appendFile, mkdir, readFile, rm, statfs, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Check, Track } from "../shared/types.ts";
import { wavHeader } from "../shared/wav.ts";

// The format lives in shared/wav.ts (the browser writes WAVs too); the server files that read it keep importing it from here.
export { SAMPLE_RATE, WAV_HEADER_BYTES, wavHeader } from "../shared/wav.ts";

export const MIN_FREE_BYTES = 2 * 1024 ** 3; // below this the start check warns
export const MIC_STALL_MS = 3000; // chunks come about once a second
// The browser flushes a track's last chunk just after the screen changes, so a stopped track stays open this long.
export const TAIL_GRACE_MS = 3000;

export function diskCheck(freeBytes: number): Check {
  const freeGb = (freeBytes / 1024 ** 3).toFixed(1);
  return freeBytes < MIN_FREE_BYTES
    ? { name: "disk", status: "warn", text: `only ${freeGb} GB free: recordings may not fit` }
    : { name: "disk", status: "ok", text: `${freeGb} GB free` };
}

export async function freeDiskBytes(dir: string): Promise<number> {
  await mkdir(dir, { recursive: true });
  const stats = await statfs(dir);
  return stats.bavail * stats.bsize;
}

export class TrackClosedError extends Error {}

interface OpenTrack {
  seen: Set<number>;
  openedAtMs: number;
  lastChunkAtMs: number | null;
}

export interface AudioStore {
  open(callId: number, track: Track, nowMs: number): Promise<void>;
  append(callId: number, track: Track, seq: number, pcm: Buffer, nowMs: number): Promise<"written" | "duplicate">;
  close(callId: number, track: Track): Promise<string>; // path of the finished WAV
  silentMs(callId: number, track: Track, nowMs: number): number | null; // null = track not open
}

// data/audio/<callId>-<track>.pcm grows chunk by chunk; the WAV replaces it when the track closes.
export function createAudioStore(dir: string): AudioStore {
  const open = new Map<string, OpenTrack>();
  const keyOf = (callId: number, track: Track) => `${callId}-${track}`;
  const pcmPath = (callId: number, track: Track) => join(dir, `${keyOf(callId, track)}.pcm`);
  const wavPath = (callId: number, track: Track) => join(dir, `${keyOf(callId, track)}.wav`);
  const openTrackOf = (callId: number, track: Track): OpenTrack => {
    const found = open.get(keyOf(callId, track));
    if (found === undefined) throw new TrackClosedError(`audio track ${keyOf(callId, track)} is not open`);
    return found;
  };

  return {
    async open(callId, track, nowMs) {
      if (open.has(keyOf(callId, track))) throw new Error(`audio track ${keyOf(callId, track)} is already open`);
      await mkdir(dir, { recursive: true });
      await writeFile(pcmPath(callId, track), Buffer.alloc(0));
      open.set(keyOf(callId, track), { seen: new Set(), openedAtMs: nowMs, lastChunkAtMs: null });
    },

    async append(callId, track, seq, pcm, nowMs) {
      const state = openTrackOf(callId, track);
      if (state.seen.has(seq)) return "duplicate";
      state.seen.add(seq); // before the await: a concurrent repeat of this seq must not append twice
      try {
        await appendFile(pcmPath(callId, track), pcm);
      } catch (error) {
        state.seen.delete(seq);
        throw error;
      }
      state.lastChunkAtMs = nowMs;
      return "written";
    },

    async close(callId, track) {
      openTrackOf(callId, track);
      const pcm = await readFile(pcmPath(callId, track));
      await writeFile(wavPath(callId, track), Buffer.concat([wavHeader(pcm.length), pcm]));
      open.delete(keyOf(callId, track)); // only after the WAV exists: a failed write leaves the track open and the PCM intact
      await rm(pcmPath(callId, track));
      return wavPath(callId, track);
    },

    silentMs(callId, track, nowMs) {
      const state = open.get(keyOf(callId, track));
      return state === undefined ? null : nowMs - (state.lastChunkAtMs ?? state.openedAtMs);
    },
  };
}
