import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parseCsv, readCsv } from "./csv.ts";

const TABLE = [
  ["a", "b", "c"],
  ["1", "2", "3"],
];

describe("parseCsv", () => {
  it("strips a BOM", () => {
    assert.deepEqual(parseCsv("﻿a;b;c\n1;2;3\n"), TABLE);
  });

  it("keeps a ; inside a quoted cell", () => {
    assert.deepEqual(parseCsv('a;b;c\n1;"x;y";3'), [["a", "b", "c"], ["1", "x;y", "3"]]);
  });

  it('reads "" inside quotes as one quote', () => {
    assert.deepEqual(parseCsv('a;b\n"say ""hi""";2'), [["a", "b"], ['say "hi"', "2"]]);
  });

  it("reads CRLF like LF", () => {
    assert.deepEqual(parseCsv("a;b;c\r\n1;2;3\r\n"), TABLE);
  });

  it("keeps a newline inside a quoted cell, CRLF or LF, as one LF", () => {
    assert.deepEqual(parseCsv('a;b\r\n"line one\r\nline two";2\r\n"x\ny";3'), [["a", "b"], ["line one\nline two", "2"], ["x\ny", "3"]]);
  });

  it("throws naming the line where an unclosed quote opened", () => {
    assert.throws(() => parseCsv('a;b\n1;2\n3;"never closed\n4;5\n'), /line 3: a quoted cell is never closed/);
  });

  it("reads a , file like the ; file", () => {
    assert.deepEqual(parseCsv("a,b,c\n1,2,3\n"), TABLE);
  });

  it("reads a tab file like the ; file", () => {
    assert.deepEqual(parseCsv("a\tb\tc\n1\t2\t3\n"), TABLE);
  });

  it("keeps a , inside a quoted cell of a ; file as text", () => {
    assert.deepEqual(parseCsv('a;b;c\n1;"x, y";3\n'), [["a", "b", "c"], ["1", "x, y", "3"]]);
  });

  it("counts delimiters outside quotes only when it picks one", () => {
    assert.deepEqual(parseCsv('"a,b,c,d";e\n1;2\n'), [["a,b,c,d", "e"], ["1", "2"]]);
  });

  it("keeps empty cells and a last cell without a trailing newline", () => {
    assert.deepEqual(parseCsv("a;b;c\n1;;3"), [["a", "b", "c"], ["1", "", "3"]]);
  });

  it("drops blank lines and returns nothing for an empty file", () => {
    assert.deepEqual(parseCsv("a;b\n\n1;2\n\n\n"), [["a", "b"], ["1", "2"]]);
    assert.deepEqual(parseCsv(""), []);
  });
});

describe("readCsv", () => {
  it("numbers records by the file line they start on, across blank lines and multi-line cells", () => {
    const lines = readCsv('a;b\n\n1;"two\nlines"\n3;4\n').map((record) => record.line);
    assert.deepEqual(lines, [1, 3, 5]);
  });
});
