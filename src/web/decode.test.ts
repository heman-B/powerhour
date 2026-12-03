import assert from "node:assert/strict";
import { test } from "node:test";
import { decodeFile } from "./decode.ts";

const CSV = "Name;Straße\nMüller;Königsallee 1\n";

test("decodeFile returns UTF-8 text with umlauts unchanged and no note", () => {
  const decoded = decodeFile(new TextEncoder().encode(CSV));
  assert.equal(decoded.text, CSV);
  assert.equal(decoded.note, null);
});

test("decodeFile reads Windows-1252 bytes of Müller;Straße and says so", () => {
  // ü = 0xFC, ß = 0xDF in Windows-1252; neither is valid UTF-8 on its own.
  const bytes = Uint8Array.from([0x4d, 0xfc, 0x6c, 0x6c, 0x65, 0x72, 0x3b, 0x53, 0x74, 0x72, 0x61, 0xdf, 0x65]);
  const decoded = decodeFile(bytes);
  assert.equal(decoded.text, "Müller;Straße");
  assert.equal(decoded.note, "read as Windows-1252 (old Excel file)");
});

test("decodeFile leaves a UTF-8 BOM in the text for the CSV parser", () => {
  const bytes = Uint8Array.from([0xef, 0xbb, 0xbf, ...new TextEncoder().encode(CSV)]);
  const decoded = decodeFile(bytes);
  assert.equal(decoded.text, `﻿${CSV}`);
  assert.equal(decoded.note, null);
});

test("decodeFile maps the Windows-1252 euro sign 0x80 that Latin-1 would lose", () => {
  assert.equal(decodeFile(Uint8Array.from([0x80, 0x31])).text, "€1");
});

test("decodeFile decodes an empty file to empty text without a note", () => {
  assert.deepEqual(decodeFile(new Uint8Array()), { text: "", note: null });
});
