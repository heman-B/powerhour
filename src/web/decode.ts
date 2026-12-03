export interface DecodedFile {
  text: string;
  note: string | null; // shown next to the file name when the bytes were not UTF-8
}

// Excel's plain "CSV" save is Windows-1252: without this fallback umlauts turn into U+FFFD.
// ignoreBOM keeps a UTF-8 BOM in the text; the server's CSV parser strips it.
export function decodeFile(bytes: Uint8Array): DecodedFile {
  try {
    return { text: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes), note: null };
  } catch {
    return {
      text: new TextDecoder("windows-1252").decode(bytes),
      note: "read as Windows-1252 (old Excel file)",
    };
  }
}
