import assert from "node:assert/strict";
import { test } from "node:test";
import { splitFinished, streamSentences, textDeltas } from "./sentences.ts";
import type { ReplyStep } from "./sentences.ts";

async function* pieces(...deltas: string[]): AsyncGenerator<string> {
  for (const delta of deltas) yield delta;
}

async function collect(steps: AsyncIterable<ReplyStep>): Promise<ReplyStep[]> {
  const all: ReplyStep[] = [];
  for await (const step of steps) all.push(step);
  return all;
}

test("splitFinished ends a sentence at a dot, a question mark and an exclamation mark", () => {
  assert.deepEqual(splitFinished("Guten Tag. Wer spricht? Sehr gut! Moment"), {
    sentences: ["Guten Tag.", "Wer spricht?", "Sehr gut!"],
    rest: "Moment",
  });
});

test("splitFinished keeps the unfinished end as the rest", () => {
  assert.deepEqual(splitFinished("Ja, gerne. Worum geht es"), { sentences: ["Ja, gerne."], rest: "Worum geht es" });
  assert.deepEqual(splitFinished("Noch kein Ende"), { sentences: [], rest: "Noch kein Ende" });
  assert.deepEqual(splitFinished(""), { sentences: [], rest: "" });
});

test("splitFinished waits for whitespace after the mark, since 'z.' may still become 'z. B.'", () => {
  assert.deepEqual(splitFinished("Hallo."), { sentences: [], rest: "Hallo." });
  assert.deepEqual(splitFinished("Hallo. "), { sentences: ["Hallo."], rest: "" });
});

test("splitFinished does not split inside z. B.", () => {
  assert.deepEqual(splitFinished("Wir machen z. B. Webseiten. Haben Sie Bedarf? Moment"), {
    sentences: ["Wir machen z. B. Webseiten.", "Haben Sie Bedarf?"],
    rest: "Moment",
  });
});

test("splitFinished does not split after Dr. or other listed abbreviations", () => {
  assert.deepEqual(splitFinished("Hier spricht Dr. Meier. Was kann ich tun? Moment"), {
    sentences: ["Hier spricht Dr. Meier.", "Was kann ich tun?"],
    rest: "Moment",
  });
  assert.deepEqual(splitFinished("Das kostet ca. fünf Euro. Gut? x").sentences, ["Das kostet ca. fünf Euro.", "Gut?"]);
  assert.deepEqual(splitFinished("Wir liefern bzw. montieren. Fertig? x").sentences, ["Wir liefern bzw. montieren.", "Fertig?"]);
});

test("splitFinished does not split inside dotted abbreviations or after an ordinal number", () => {
  assert.deepEqual(splitFinished("Das ist u.a. wichtig. Am 3. Dezember geht es. Ja? x").sentences, [
    "Das ist u.a. wichtig.",
    "Am 3. Dezember geht es.",
    "Ja?",
  ]);
});

test("splitFinished still splits after a short ordinary word", () => {
  assert.deepEqual(splitFinished("Ja. Nein. Gut. x"), { sentences: ["Ja.", "Nein.", "Gut."], rest: "x" });
});

test("splitFinished ends the sentence after a closing quote and at an ellipsis", () => {
  assert.deepEqual(splitFinished("Er sagte „Nein.“ Dann ging er… Schade. x").sentences, ["Er sagte „Nein.“", "Dann ging er…", "Schade."]);
});

test("splitFinished splits at a line break too", () => {
  assert.deepEqual(splitFinished("Ja.\nNein.\nVielleicht"), { sentences: ["Ja.", "Nein."], rest: "Vielleicht" });
});

test("streamSentences hands over the first sentence in the piece that finishes it, not at the end", async () => {
  const steps = await collect(streamSentences(pieces("Guten Ta", "g. Wie geht", "s? Ich bin")));
  assert.deepEqual(
    steps.map((step) => step.sentences),
    [[], ["Guten Tag."], ["Wie gehts?"], ["Ich bin"]],
  );
  assert.deepEqual(steps[1], { received: "Guten Tag. Wie geht", sentences: ["Guten Tag."] });
});

test("streamSentences joins an abbreviation cut between two pieces", async () => {
  const steps = await collect(streamSentences(pieces("Das ist z.", " B. gut. Ja")));
  assert.deepEqual(steps.flatMap((step) => step.sentences), ["Das ist z. B. gut.", "Ja"]);
});

test("streamSentences ends with the unfinished tail and the whole text received", async () => {
  const steps = await collect(streamSentences(pieces("Nur ein Satz")));
  assert.deepEqual(steps, [
    { received: "Nur ein Satz", sentences: [] },
    { received: "Nur ein Satz", sentences: ["Nur ein Satz"] },
  ]);
});

test("streamSentences shows what arrived before a stream breaks, then throws", async () => {
  async function* breaking(): AsyncGenerator<string> {
    yield "Hallo. Wie";
    throw new Error("connection cut");
  }
  const steps: ReplyStep[] = [];
  await assert.rejects(async () => {
    for await (const step of streamSentences(breaking())) steps.push(step);
  }, /connection cut/);
  assert.deepEqual(steps, [{ received: "Hallo. Wie", sentences: ["Hallo."] }]);
});

test("textDeltas keeps an umlaut whole when its two bytes arrive in different chunks", async () => {
  const bytes = new TextEncoder().encode("für Sie");
  const cutInsideUmlaut = bytes.indexOf(0xc3) + 1;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes.slice(0, cutInsideUmlaut));
      controller.enqueue(bytes.slice(cutInsideUmlaut));
      controller.close();
    },
  });
  let text = "";
  for await (const delta of textDeltas(body)) text += delta;
  assert.equal(text, "für Sie");
});
