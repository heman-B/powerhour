import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { SAMPLE_RATE, WAV_HEADER_BYTES, wavHeader, wavProblem } from "./wav.ts";

const toHex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");

// Printed by the Buffer-based audio.ts wavHeader before it moved here: one second of audio, and none.
const HEADER_ONE_SECOND = "52494646247d000057415645666d74201000000001000100803e0000007d00000200100064617461007d0000";
const HEADER_EMPTY = "524946462400000057415645666d74201000000001000100803e0000007d0000020010006461746100000000";

describe("wavHeader", () => {
  it("writes the same bytes the old audio.ts header wrote for one second of audio", () => {
    assert.equal(toHex(wavHeader(32_000)), HEADER_ONE_SECOND);
  });

  it("writes the same bytes the old audio.ts header wrote for no audio", () => {
    assert.equal(toHex(wavHeader(0)), HEADER_EMPTY);
  });

  it("is 44 bytes at 16 kHz", () => {
    assert.equal(wavHeader(10).length, WAV_HEADER_BYTES);
    assert.equal(WAV_HEADER_BYTES, 44);
    assert.equal(SAMPLE_RATE, 16_000);
  });
});

describe("wavProblem", () => {
  const good = (): Uint8Array => Uint8Array.from([...wavHeader(4), 1, 2, 3, 4]);

  it("accepts a WAV with whole samples after the header", () => {
    assert.equal(wavProblem(good()), null);
  });

  it("refuses an empty body", () => {
    assert.match(wavProblem(new Uint8Array(0)) ?? "", /empty/);
  });

  it("refuses a body shorter than the header", () => {
    assert.match(wavProblem(new Uint8Array(20)) ?? "", /not a WAV/);
  });

  it("refuses a body that does not start with RIFF", () => {
    const bytes = good();
    bytes[0] = 0x58;
    assert.match(wavProblem(bytes) ?? "", /not a WAV/);
  });

  it("refuses another sample rate", () => {
    const bytes = good();
    new DataView(bytes.buffer).setUint32(24, 44_100, true);
    assert.match(wavProblem(bytes) ?? "", /16000 Hz/);
  });

  it("refuses stereo", () => {
    const bytes = good();
    new DataView(bytes.buffer).setUint16(22, 2, true);
    assert.match(wavProblem(bytes) ?? "", /not a WAV/);
  });

  it("refuses a data size that is not what follows the header", () => {
    const bytes = good();
    new DataView(bytes.buffer).setUint32(40, 400, true);
    assert.match(wavProblem(bytes) ?? "", /not a WAV/);
  });

  it("refuses a header with no audio after it", () => {
    assert.match(wavProblem(wavHeader(0)) ?? "", /no audio/);
  });

  it("refuses half a sample", () => {
    assert.match(wavProblem(Uint8Array.from([...wavHeader(3), 1, 2, 3])) ?? "", /whole 16-bit samples/);
  });
});
