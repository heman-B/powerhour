import { execFile } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { Segment, Track, Transcripts } from "../shared/types.ts";
import { SAMPLE_RATE } from "./audio.ts";

// Local whisper.cpp, German, after each call. Audio files are only ever read here, never deleted.

const WAV_HEADER_BYTES = 44;
const BYTES_PER_SAMPLE = 2;
const STDOUT_LIMIT_BYTES = 64 * 1024 * 1024;

export interface WhisperRunResult {
  code: number;
  stderr: string;
}

// whisper-cli with its binary already bound; a non-zero exit comes back as a result, a binary that cannot start rejects.
export type WhisperRun = (args: string[]) => Promise<WhisperRunResult>;

export function whisperExec(cli: string): WhisperRun {
  return (args) =>
    new Promise((resolve, reject) => {
      execFile(cli, args, { windowsHide: true, encoding: "utf8", maxBuffer: STDOUT_LIMIT_BYTES }, (error, _stdout, stderr) => {
        if (error === null) resolve({ code: 0, stderr });
        else if (typeof error.code === "number") resolve({ code: error.code, stderr });
        else reject(error);
      });
    });
}

// whisper.cpp `-oj`: {"transcription": [{"offsets": {"from": ms, "to": ms}, "text": " ..."}]} (examples/cli/cli.cpp, output_json).
function parseSegments(json: string, file: string): Segment[] {
  const bad = (why: string): Error => new Error(`whisper output for ${file}: ${why}`);
  const parsed: unknown = JSON.parse(json);
  const list = typeof parsed === "object" && parsed !== null ? (parsed as { transcription?: unknown }).transcription : undefined;
  if (!Array.isArray(list)) throw bad("no transcription list");
  const segments: Segment[] = [];
  for (const entry of list as unknown[]) {
    const { offsets, text } = (entry ?? {}) as { offsets?: { from?: unknown; to?: unknown }; text?: unknown };
    if (typeof offsets?.from !== "number" || typeof offsets.to !== "number" || typeof text !== "string") throw bad("a segment lacks offsets or text");
    if (text.trim() !== "") segments.push({ start: offsets.from / 1000, end: offsets.to / 1000, text: text.trim() });
  }
  return segments;
}

const wavSeconds = async (wav: string): Promise<number> => ((await stat(wav)).size - WAV_HEADER_BYTES) / (SAMPLE_RATE * BYTES_PER_SAMPLE);

async function transcribeFile(run: WhisperRun, model: string, wav: string): Promise<Segment[]> {
  if ((await stat(wav)).size <= WAV_HEADER_BYTES) return []; // a track that never got a sample
  const outputDir = await mkdtemp(join(tmpdir(), "powerhour-whisper-"));
  try {
    const outputBase = join(outputDir, "out");
    const { code, stderr } = await run(["-m", model, "-f", wav, "-l", "de", "-oj", "-of", outputBase, "-np"]);
    if (code !== 0) throw new Error(`whisper-cli exited with ${code} on ${basename(wav)}: ${stderr.trim().slice(-300)}`);
    return parseSegments(await readFile(`${outputBase}.json`, "utf8"), basename(wav));
  } finally {
    await rm(outputDir, { recursive: true, force: true });
  }
}

// part1 … partN (a restart cut the recording), then the plain file; null = the track has no file.
async function trackFiles(audioDir: string, callId: number, track: Track): Promise<string[] | null> {
  const name = new RegExp(`^${callId}-${track}(?:-part(\\d+))?\\.wav$`);
  const found: { file: string; part: number }[] = [];
  for (const file of await readdir(audioDir)) {
    const match = name.exec(file);
    if (match !== null) found.push({ file: join(audioDir, file), part: match[1] === undefined ? Infinity : Number(match[1]) });
  }
  return found.length === 0 ? null : found.sort((first, second) => first.part - second.part).map((entry) => entry.file);
}

// Later files' segments are shifted by the length of the earlier ones, so the track stays in call order.
async function transcribeTrack(run: WhisperRun, model: string, audioDir: string, callId: number, track: Track): Promise<Segment[] | null> {
  const files = await trackFiles(audioDir, callId, track);
  if (files === null) return null;
  const segments: Segment[] = [];
  let elapsedSeconds = 0;
  for (const file of files) {
    for (const segment of await transcribeFile(run, model, file)) {
      segments.push({ ...segment, start: segment.start + elapsedSeconds, end: segment.end + elapsedSeconds });
    }
    elapsedSeconds += await wavSeconds(file);
  }
  return segments;
}

export async function transcribeCall(run: WhisperRun, model: string, audioDir: string, callId: number): Promise<Transcripts> {
  const mic = await transcribeTrack(run, model, audioDir, callId, "mic");
  if (mic === null) throw new Error(`call ${callId}: there is no mic recording to transcribe`);
  return {
    mic,
    note: (await transcribeTrack(run, model, audioDir, callId, "note")) ?? [],
    other: await transcribeTrack(run, model, audioDir, callId, "other"),
  };
}
