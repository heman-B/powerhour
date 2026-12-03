import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SAMPLE_RATE, wavHeader } from "./audio.ts";
import { DOWN_SLOPE_SEMITONES_PER_SECOND, TONE_WINDOW_MS, downTone, endSlope, readMicTone, wavSamples } from "./tone.ts";

// A voice as a sine whose pitch glides: each piece goes from `from` to `to` Hz over `ms`, the phase running on from one piece to the next.
interface Glide {
  from: number;
  to: number;
  ms: number;
}

function voice(pieces: Glide[], amplitude = 0.5): Float32Array {
  const lengths = pieces.map((piece) => Math.round((piece.ms * SAMPLE_RATE) / 1000));
  const samples = new Float32Array(lengths.reduce((sum, length) => sum + length, 0));
  let phase = 0;
  let at = 0;
  pieces.forEach((piece, pieceIndex) => {
    const length = lengths[pieceIndex] as number;
    for (let index = 0; index < length; index += 1) {
      samples[at] = amplitude * Math.sin(phase);
      phase += (2 * Math.PI * (piece.from + ((piece.to - piece.from) * index) / length)) / SAMPLE_RATE;
      at += 1;
    }
  });
  return samples;
}

const FALLING: Glide = { from: 150, to: 100, ms: 400 };
const RISING: Glide = { from: 100, to: 150, ms: 400 };
const SEMITONES = (from: number, to: number): number => 12 * Math.log2(to / from);
const toInt16 = (samples: Float32Array): Int16Array => Int16Array.from(samples, (value) => Math.round(value * 32767));

describe("down-tone at a sentence end", () => {
  it("looks at the last 400 ms and calls a slope under -3 semitones per second down", () => {
    assert.equal(TONE_WINDOW_MS, 400);
    assert.equal(DOWN_SLOPE_SEMITONES_PER_SECOND, -3);
  });

  it("counts a 150 to 100 Hz fall as down, with the slope in semitones per second", () => {
    const samples = voice([FALLING]);
    assert.deepEqual(downTone(samples, SAMPLE_RATE, [0.4]), { down: 1, total: 1 });
    const slope = endSlope(samples, SAMPLE_RATE, 0.4) as number;
    assert.ok(Math.abs(slope - SEMITONES(150, 100) / 0.4) < 2, `slope ${slope}`); // -17.5 st/s
  });

  it("counts a 100 to 150 Hz rise as not down", () => {
    const samples = voice([RISING]);
    assert.deepEqual(downTone(samples, SAMPLE_RATE, [0.4]), { down: 0, total: 1 });
    const slope = endSlope(samples, SAMPLE_RATE, 0.4) as number;
    assert.ok(Math.abs(slope - SEMITONES(100, 150) / 0.4) < 2, `slope ${slope}`);
  });

  it("counts a flat voice as not down", () => {
    const samples = voice([{ from: 120, to: 120, ms: 400 }]);
    assert.deepEqual(downTone(samples, SAMPLE_RATE, [0.4]), { down: 0, total: 1 });
    assert.ok(Math.abs(endSlope(samples, SAMPLE_RATE, 0.4) as number) < 1);
  });

  it("gives the same answer for 16-bit samples as for floats", () => {
    assert.deepEqual(downTone(toInt16(voice([FALLING])), SAMPLE_RATE, [0.4]), { down: 1, total: 1 });
    assert.deepEqual(downTone(toInt16(voice([RISING])), SAMPLE_RATE, [0.4]), { down: 0, total: 1 });
  });

  it("measures the last 400 ms only: an earlier rise does not hide a final fall, nor an earlier fall a final rise", () => {
    const risenThenFell = voice([{ from: 80, to: 250, ms: 1000 }, { from: 250, to: 200, ms: 400 }]);
    assert.deepEqual(downTone(risenThenFell, SAMPLE_RATE, [1.4]), { down: 1, total: 1 });
    const fellThenRose = voice([{ from: 250, to: 80, ms: 1000 }, { from: 80, to: 100, ms: 400 }]);
    assert.deepEqual(downTone(fellThenRose, SAMPLE_RATE, [1.4]), { down: 0, total: 1 });
  });

  it("measures the whole 400 ms: a fall in its first half counts, though the voice is flat after it", () => {
    const samples = voice([{ from: 200, to: 100, ms: 200 }, { from: 100, to: 100, ms: 200 }]);
    assert.deepEqual(downTone(samples, SAMPLE_RATE, [0.4]), { down: 1, total: 1 });
  });

  it("scores every end of one recording, each on its own last 400 ms", () => {
    const samples = voice([FALLING, RISING, FALLING]);
    assert.deepEqual(downTone(samples, SAMPLE_RATE, [0.4, 0.8, 1.2]), { down: 2, total: 3 });
    assert.deepEqual(downTone(samples, SAMPLE_RATE, []), { down: 0, total: 0 });
  });

  it("does not hear a low voice an octave down, nor a high one an octave up", () => {
    assert.ok(Math.abs(endSlope(voice([{ from: 70, to: 70, ms: 400 }]), SAMPLE_RATE, 0.4) as number) < 1);
    assert.ok(Math.abs(endSlope(voice([{ from: 350, to: 350, ms: 400 }]), SAMPLE_RATE, 0.4) as number) < 1);
  });

  it("leaves an ending out of both numbers when it is silent, too quiet, noise, or too short", () => {
    assert.deepEqual(downTone(new Float32Array(SAMPLE_RATE), SAMPLE_RATE, [0.5]), { down: 0, total: 0 });
    assert.deepEqual(downTone(voice([FALLING], 0.004), SAMPLE_RATE, [0.4]), { down: 0, total: 0 }); // rms 0.003, under the 0.005 gate
    assert.deepEqual(downTone(voice([FALLING], 0.02), SAMPLE_RATE, [0.4]), { down: 1, total: 1 }); // rms 0.014, over it
    let seed = 12345;
    const noise = Float32Array.from({ length: SAMPLE_RATE }, () => {
      seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
      return (seed / 2 ** 32 - 0.5) * 0.6;
    });
    assert.deepEqual(downTone(noise, SAMPLE_RATE, [0.5]), { down: 0, total: 0 });
    assert.deepEqual(downTone(voice([FALLING]), SAMPLE_RATE, [0.1]), { down: 0, total: 0 }); // 100 ms of data before the end: 2 frames
  });

  it("takes an end past the data as the end of the data", () => {
    assert.deepEqual(downTone(voice([FALLING]), SAMPLE_RATE, [30]), { down: 1, total: 1 });
  });
});

const wavOf = (samples: Int16Array): Buffer => {
  const pcm = Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength);
  return Buffer.concat([wavHeader(pcm.length), pcm]);
};

describe("the mic recording on disk", () => {
  it("reads the samples and the sample rate of a WAV audio.ts wrote, and drops a half sample at the end", () => {
    const wav = wavOf(Int16Array.from([1, -2, 300]));
    const read = wavSamples(Buffer.concat([wav, Buffer.from([7])]));
    assert.deepEqual([...read.samples], [1, -2, 300]);
    assert.equal(read.sampleRate, SAMPLE_RATE);
  });

  it("refuses a file that is not that WAV", () => {
    assert.throws(() => wavSamples(Buffer.from("RIFF")), /not a WAV/);
    assert.throws(() => wavSamples(Buffer.alloc(100)), /not a WAV/);
  });

  async function inFolder(run: (folder: string) => Promise<void>): Promise<void> {
    const folder = await mkdtemp(join(tmpdir(), "powerhour-tone-"));
    try {
      await run(folder);
    } finally {
      await rm(folder, { recursive: true });
    }
  }

  it("scores a call's mic WAV by the call's sentence ends", async () => {
    await inFolder(async (folder) => {
      await writeFile(join(folder, "5-mic.wav"), wavOf(toInt16(voice([FALLING, RISING]))));
      assert.deepEqual(await readMicTone(folder)(5, [0.4, 0.8]), { down: 1, total: 2 });
    });
  });

  it("reads the parts of a recording a restart cut, in order, then the plain file, as one timeline", async () => {
    await inFolder(async (folder) => {
      await writeFile(join(folder, "5-mic-part2.wav"), wavOf(toInt16(voice([FALLING]))));
      await writeFile(join(folder, "5-mic-part1.wav"), wavOf(toInt16(voice([RISING]))));
      await writeFile(join(folder, "5-mic.wav"), wavOf(toInt16(voice([FALLING]))));
      await writeFile(join(folder, "6-mic.wav"), wavOf(toInt16(voice([RISING])))); // another call's
      // 0.4 s ends the rising part 1, 0.8 s the falling part 2, 1.2 s the falling plain file
      assert.deepEqual(await readMicTone(folder)(5, [0.4, 0.8, 1.2]), { down: 2, total: 3 });
    });
  });

  it("answers null for a call with no mic WAV, also when the audio folder is not there", async () => {
    await inFolder(async (folder) => {
      await writeFile(join(folder, "5-note.wav"), wavOf(toInt16(voice([FALLING]))));
      await writeFile(join(folder, "15-mic.wav"), wavOf(toInt16(voice([FALLING]))));
      assert.equal(await readMicTone(folder)(5, [0.4]), null);
      assert.equal(await readMicTone(join(folder, "nope"))(5, [0.4]), null);
    });
  });
});
