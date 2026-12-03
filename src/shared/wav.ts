// The one audio format of the program: 16-bit mono PCM at 16 kHz. DataView and Uint8Array only, so the browser can use it too.

export const SAMPLE_RATE = 16_000;
export const WAV_HEADER_BYTES = 44;
const BYTES_PER_SAMPLE = 2;

export function wavHeader(dataBytes: number): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(WAV_HEADER_BYTES);
  const view = new DataView(bytes.buffer);
  const tag = (offset: number, text: string): void => {
    for (let index = 0; index < text.length; index += 1) view.setUint8(offset + index, text.charCodeAt(index));
  };
  tag(0, "RIFF");
  view.setUint32(4, WAV_HEADER_BYTES - 8 + dataBytes, true);
  tag(8, "WAVEfmt ");
  view.setUint32(16, 16, true); // fmt chunk size
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, SAMPLE_RATE, true);
  view.setUint32(28, SAMPLE_RATE * BYTES_PER_SAMPLE, true);
  view.setUint16(32, BYTES_PER_SAMPLE, true); // block align
  view.setUint16(34, BYTES_PER_SAMPLE * 8, true);
  tag(36, "data");
  view.setUint32(40, dataBytes, true);
  return bytes;
}

// Why a body is not a WAV this program wrote (its exact 44-byte header, then whole samples); null = it is one with audio in it.
export function wavProblem(bytes: Uint8Array): string | null {
  if (bytes.length === 0) return "the body is empty";
  const expected = wavHeader(Math.max(0, bytes.length - WAV_HEADER_BYTES));
  const headerMatches = bytes.length >= WAV_HEADER_BYTES && expected.every((byte, index) => bytes[index] === byte);
  if (!headerMatches) return `the body is not a WAV of 16-bit mono PCM at ${SAMPLE_RATE} Hz`;
  if (bytes.length === WAV_HEADER_BYTES) return "the WAV holds no audio";
  if ((bytes.length - WAV_HEADER_BYTES) % BYTES_PER_SAMPLE !== 0) return "the WAV must hold whole 16-bit samples";
  return null;
}
