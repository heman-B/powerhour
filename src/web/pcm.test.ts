import assert from "node:assert/strict";
import { test } from "node:test";
import { CHUNK_SAMPLES, SAMPLE_RATE, floatToInt16, makeChunker, peakLevel } from "./pcm.ts";

test("capture is 16 kHz and a chunk is one second", () => {
  assert.equal(SAMPLE_RATE, 16000);
  assert.equal(CHUNK_SAMPLES, 16000);
});

test("floatToInt16 maps -1, 0 and 1 to the 16-bit extremes", () => {
  assert.deepEqual([...floatToInt16(Float32Array.of(-1, 0, 1))], [-32768, 0, 32767]);
});

test("floatToInt16 clamps floats beyond the range", () => {
  assert.deepEqual([...floatToInt16(Float32Array.of(-3.5, 2))], [-32768, 32767]);
});

test("floatToInt16 keeps the sign and scale of in-range floats", () => {
  assert.deepEqual([...floatToInt16(Float32Array.of(-0.5, 0.5))], [-16384, 16383]);
});

test("peakLevel returns the loudest absolute sample, capped at 1", () => {
  assert.equal(peakLevel(Float32Array.of(0.1, -0.4, 0.3)), Float32Array.of(0.4)[0]);
  assert.equal(peakLevel(Float32Array.of(0, 0)), 0);
  assert.equal(peakLevel(Float32Array.of(7)), 1);
});

function collect(samplesPerChunk: number) {
  const chunks: { length: number; seq: number; first: number }[] = [];
  const chunker = makeChunker(samplesPerChunk, (pcm, seq) => {
    chunks.push({ length: pcm.length, seq, first: pcm[0] });
  });
  return { chunks, chunker };
}

test("makeChunker emits one chunk at 16 000 samples, seq 0", () => {
  const { chunks, chunker } = collect(CHUNK_SAMPLES);
  chunker.push(new Float32Array(CHUNK_SAMPLES));
  assert.deepEqual(chunks, [{ length: 16000, seq: 0, first: 0 }]);
});

test("makeChunker collects 128-sample frames and counts seq up", () => {
  const { chunks, chunker } = collect(CHUNK_SAMPLES);
  const frame = new Float32Array(128);
  for (let count = 0; count < 250; count++) chunker.push(frame); // 32 000 samples
  assert.deepEqual(
    chunks.map((chunk) => [chunk.seq, chunk.length]),
    [
      [0, 16000],
      [1, 16000],
    ],
  );
});

test("makeChunker emits nothing before a chunk is full", () => {
  const { chunks, chunker } = collect(CHUNK_SAMPLES);
  chunker.push(new Float32Array(15999));
  assert.equal(chunks.length, 0);
});

test("makeChunker splits a frame that crosses the chunk boundary", () => {
  const { chunks, chunker } = collect(4);
  chunker.push(Float32Array.of(1, 1, 1));
  chunker.push(Float32Array.of(-1, -1, -1));
  chunker.flush();
  assert.deepEqual(chunks, [
    { length: 4, seq: 0, first: 32767 },
    { length: 2, seq: 1, first: -32768 },
  ]);
});

test("makeChunker flush emits the partial tail once and nothing when empty", () => {
  const { chunks, chunker } = collect(CHUNK_SAMPLES);
  chunker.flush();
  assert.equal(chunks.length, 0);
  chunker.push(new Float32Array(300));
  chunker.flush();
  chunker.flush();
  assert.deepEqual(chunks, [{ length: 300, seq: 0, first: 0 }]);
});

test("makeChunker emits a copy, so later frames do not overwrite an emitted chunk", () => {
  const emitted: Int16Array[] = [];
  const chunker = makeChunker(2, (pcm) => emitted.push(pcm));
  chunker.push(Float32Array.of(1, 1));
  chunker.push(Float32Array.of(-1, -1));
  assert.deepEqual([...(emitted[0] ?? [])], [32767, 32767]);
});
