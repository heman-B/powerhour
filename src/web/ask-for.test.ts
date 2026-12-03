import assert from "node:assert/strict";
import { test } from "node:test";
import type { AskFor } from "../shared/types.ts";
import { addressOf, askForLines, surnameOf } from "./ask-for.ts";

const KRAUSE: AskFor = { salutation: "Herr Dr.", name: "Jens Krause", role: "Geschäftsführer" };
const LANG: AskFor = { salutation: "Frau", name: "Petra Lang", role: "Kaufmännische Leiterin" };
const WEBER: AskFor = { salutation: null, name: "Kim Weber", role: "Leitung Einkauf" };

test("surnameOf takes the last word of a plain two-word name", () => {
  assert.equal(surnameOf("Jens Krause"), "Krause");
});

test("surnameOf keeps a lowercase particle with the rest of the name", () => {
  assert.equal(surnameOf("Hans von Berg"), "von Berg");
});

test("surnameOf takes a hyphenated surname after two first names whole", () => {
  assert.equal(surnameOf("Anna Maria Schulz-Lang"), "Schulz-Lang");
});

test("surnameOf returns a single word as it is", () => {
  assert.equal(surnameOf("Krause"), "Krause");
});

test("surnameOf ignores surrounding and repeated whitespace", () => {
  assert.equal(surnameOf("  Jens   Krause "), "Krause");
});

test("addressOf joins the salutation and the surname", () => {
  assert.equal(addressOf(KRAUSE), "Herr Dr. Krause");
});

test("addressOf is null when the salutation is unknown, never guessed", () => {
  assert.equal(addressOf(WEBER), null);
});

test("askForLines is empty on a person's own number", () => {
  assert.deepEqual(askForLines({ askFor: [KRAUSE, LANG], sharedLine: false }), []);
});

test("askForLines lists every person in the given order on a shared line", () => {
  assert.deepEqual(askForLines({ askFor: [KRAUSE, LANG, WEBER], sharedLine: true }), [
    { person: "Herr Dr. Jens Krause", role: "Geschäftsführer" },
    { person: "Frau Petra Lang", role: "Kaufmännische Leiterin" },
    { person: "Kim Weber", role: "Leitung Einkauf" },
  ]);
});

test("askForLines keeps a missing role as null", () => {
  assert.deepEqual(askForLines({ askFor: [{ salutation: null, name: "Kim Weber", role: null }], sharedLine: true }), [
    { person: "Kim Weber", role: null },
  ]);
});

test("askForLines is empty on a shared line when the firm has no people", () => {
  assert.deepEqual(askForLines({ askFor: [], sharedLine: true }), []);
});
