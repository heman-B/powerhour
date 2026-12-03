// 16 kHz mono, ~1 s per chunk.
export const SAMPLE_RATE = 16000;
export const CHUNK_SAMPLES = 16000;

export function floatToInt16(samples: Float32Array): Int16Array<ArrayBuffer> {
  const out = new Int16Array(samples.length);
  for (let index = 0; index < samples.length; index++) {
    const clamped = Math.max(-1, Math.min(1, samples[index]));
    out[index] = clamped < 0 ? clamped * 32768 : clamped * 32767;
  }
  return out;
}

// Loudest sample of a frame, 0..1, for the level meter.
export function peakLevel(samples: Float32Array): number {
  let peak = 0;
  for (const sample of samples) peak = Math.max(peak, Math.abs(sample));
  return Math.min(peak, 1);
}

export interface Chunker {
  push(frame: Float32Array): void;
  flush(): void; // emits the partial tail, if any
}

// Collects frames into chunks of `samplesPerChunk`; seq counts from 0.
export function makeChunker(samplesPerChunk: number, emit: (pcm: Int16Array<ArrayBuffer>, seq: number) => void): Chunker {
  const buffer = new Int16Array(samplesPerChunk);
  let filled = 0;
  let seq = 0;

  function emitBuffer(length: number): void {
    emit(buffer.slice(0, length), seq);
    seq += 1;
    filled = 0;
  }

  return {
    push(frame) {
      const samples = floatToInt16(frame);
      let offset = 0;
      while (offset < samples.length) {
        const room = samplesPerChunk - filled;
        const part = samples.subarray(offset, offset + room);
        buffer.set(part, filled);
        filled += part.length;
        offset += part.length;
        if (filled === samplesPerChunk) emitBuffer(samplesPerChunk);
      }
    },
    flush() {
      if (filled > 0) emitBuffer(filled);
    },
  };
}
