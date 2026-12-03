import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { Segment } from "../shared/types.ts";
import { SAMPLE_RATE, wavHeader } from "./audio.ts";
import { transcribeCall } from "./whisper.ts";
import type { WhisperRun } from "./whisper.ts";

const MODEL = "C:/models/ggml-large-v3-turbo.bin";
const BYTES_PER_SECOND = SAMPLE_RATE * 2;

// whisper.cpp -oj output, trimmed to what the parser reads; offsets are milliseconds, text starts with a space.
const SAMPLE_OUTPUT = JSON.stringify({
  systeminfo: "AVX = 1",
  transcription: [
    { timestamps: { from: "00:00:00,000", to: "00:00:02,640" }, offsets: { from: 0, to: 2640 }, text: " Guten Tag, hier ist Hans." },
    { timestamps: { from: "00:00:02,640", to: "00:00:03,000" }, offsets: { from: 2640, to: 3000 }, text: "  " },
    { timestamps: { from: "00:00:03,000", to: "00:00:05,500" }, offsets: { from: 3000, to: 5500 }, text: " Rufen Sie Donnerstag um neun an." },
  ],
});

describe("transcribeCall", () => {
  let dir: string;
  let counter = 0;

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), "powerhour-whisper-test-"));
  });

  after(async () => {
    await rm(dir, { recursive: true });
  });

  // Each test gets its own call id, so the files of one never meet the files of another.
  const nextCallId = (): number => 100 + ++counter;
  const wav = (name: string, seconds: number): Promise<void> =>
    writeFile(join(dir, name), Buffer.concat([wavHeader(seconds * BYTES_PER_SECOND), Buffer.alloc(seconds * BYTES_PER_SECOND)]));

  // Plays whisper-cli: remembers the arguments and writes `<-of value>.json` with what `answer` gives for the input file.
  function fakeWhisper(answer: (wavName: string) => string | number): { run: WhisperRun; calls: string[][] } {
    const calls: string[][] = [];
    const run: WhisperRun = async (args) => {
      calls.push(args);
      const result = answer(basename(args[args.indexOf("-f") + 1] as string));
      if (typeof result === "number") return { code: result, stderr: "whisper_init: failed to load model" };
      await writeFile(`${args[args.indexOf("-of") + 1] as string}.json`, result);
      return { code: 0, stderr: "" };
    };
    return { run, calls };
  }

  it("turns whisper's JSON into segments in seconds, trimmed, with blank ones dropped", async () => {
    const id = nextCallId();
    await wav(`${id}-mic.wav`, 6);
    const whisper = fakeWhisper(() => SAMPLE_OUTPUT);
    const transcripts = await transcribeCall(whisper.run, MODEL, dir, id);
    assert.deepEqual(transcripts.mic, [
      { start: 0, end: 2.64, text: "Guten Tag, hier ist Hans." },
      { start: 3, end: 5.5, text: "Rufen Sie Donnerstag um neun an." },
    ]);
  });

  it("runs whisper-cli on the German model with JSON output and no console noise", async () => {
    const id = nextCallId();
    await wav(`${id}-mic.wav`, 1);
    const whisper = fakeWhisper(() => SAMPLE_OUTPUT);
    await transcribeCall(whisper.run, MODEL, dir, id);
    assert.equal(whisper.calls.length, 1);
    const args = whisper.calls[0] as string[];
    assert.deepEqual(args.slice(0, 6), ["-m", MODEL, "-f", join(dir, `${id}-mic.wav`), "-l", "de"]);
    assert.ok(args.includes("-oj") && args.includes("-np"));
  });

  it("gives a missing note file as [] and a missing other file as null", async () => {
    const id = nextCallId();
    await wav(`${id}-mic.wav`, 1);
    const whisper = fakeWhisper(() => SAMPLE_OUTPUT);
    const transcripts = await transcribeCall(whisper.run, MODEL, dir, id);
    assert.deepEqual([transcripts.note, transcripts.other], [[], null]);
    assert.equal(whisper.calls.length, 1);
  });

  it("transcribes the note and the other side when their files exist", async () => {
    const id = nextCallId();
    for (const track of ["mic", "note", "other"]) await wav(`${id}-${track}.wav`, 1);
    const answers: Record<string, string> = {
      [`${id}-mic.wav`]: JSON.stringify({ transcription: [{ offsets: { from: 0, to: 1000 }, text: " mic" }] }),
      [`${id}-note.wav`]: JSON.stringify({ transcription: [{ offsets: { from: 0, to: 1000 }, text: " Notiz" }] }),
      [`${id}-other.wav`]: JSON.stringify({ transcription: [{ offsets: { from: 0, to: 1000 }, text: " Gegenüber" }] }),
    };
    const transcripts = await transcribeCall(fakeWhisper((name) => answers[name] as string).run, MODEL, dir, id);
    assert.deepEqual(transcripts, {
      mic: [{ start: 0, end: 1, text: "mic" }],
      note: [{ start: 0, end: 1, text: "Notiz" }],
      other: [{ start: 0, end: 1, text: "Gegenüber" }],
    });
  });

  it("reads every part of a track in order, part1 … part10 then the plain file, each shifted by the length before it", async () => {
    const id = nextCallId();
    await wav(`${id}-mic-part1.wav`, 10);
    await wav(`${id}-mic-part2.wav`, 5);
    await wav(`${id}-mic-part10.wav`, 2);
    await wav(`${id}-mic.wav`, 3);
    await wav(`${id}0-mic.wav`, 1); // another call whose id starts with this one's
    const oneSecondIn = (word: string): string => JSON.stringify({ transcription: [{ offsets: { from: 1000, to: 2000 }, text: ` ${word}` }] });
    const whisper = fakeWhisper((name) => oneSecondIn(name.replace(`${id}-mic`, "").replace(".wav", "") || "plain"));
    const transcripts = await transcribeCall(whisper.run, MODEL, dir, id);
    assert.deepEqual(transcripts.mic, [
      { start: 1, end: 2, text: "-part1" },
      { start: 11, end: 12, text: "-part2" },
      { start: 16, end: 17, text: "-part10" },
      { start: 18, end: 19, text: "plain" },
    ]);
    assert.deepEqual(whisper.calls.map((args) => basename(args[args.indexOf("-f") + 1] as string)), [
      `${id}-mic-part1.wav`, `${id}-mic-part2.wav`, `${id}-mic-part10.wav`, `${id}-mic.wav`,
    ]);
  });

  it("does not run whisper on a track that never got a sample", async () => {
    const id = nextCallId();
    await wav(`${id}-mic.wav`, 1);
    await wav(`${id}-note.wav`, 0);
    const whisper = fakeWhisper(() => SAMPLE_OUTPUT);
    const transcripts = await transcribeCall(whisper.run, MODEL, dir, id);
    assert.deepEqual(transcripts.note, []);
    assert.equal(whisper.calls.length, 1);
  });

  it("throws when whisper exits non-zero, naming the file and the exit code, and leaves the WAV", async () => {
    const id = nextCallId();
    await wav(`${id}-mic.wav`, 1);
    await assert.rejects(transcribeCall(fakeWhisper(() => 3).run, MODEL, dir, id), (error: Error) => {
      assert.match(error.message, new RegExp(`exited with 3 on ${id}-mic\\.wav`));
      assert.match(error.message, /failed to load model/);
      return true;
    });
    assert.ok(existsSync(join(dir, `${id}-mic.wav`)));
  });

  it("throws when whisper's output is not a transcription list", async () => {
    const id = nextCallId();
    await wav(`${id}-mic.wav`, 1);
    await assert.rejects(transcribeCall(fakeWhisper(() => "{}").run, MODEL, dir, id), /no transcription list/);
    await assert.rejects(transcribeCall(fakeWhisper(() => '{"transcription":[{"text":"x"}]}').run, MODEL, dir, id), /lacks offsets or text/);
  });

  it("throws when the call has no mic recording at all", async () => {
    const id = nextCallId();
    await wav(`${id}-note.wav`, 1);
    await assert.rejects(transcribeCall(fakeWhisper(() => SAMPLE_OUTPUT).run, MODEL, dir, id), /no mic recording/);
  });

  it("keeps a segment's fields exactly as the Segment type says", async () => {
    const id = nextCallId();
    await wav(`${id}-mic.wav`, 1);
    const [segment] = (await transcribeCall(fakeWhisper(() => SAMPLE_OUTPUT).run, MODEL, dir, id)).mic as [Segment];
    assert.deepEqual(Object.keys(segment).sort(), ["end", "start", "text"]);
  });
});
