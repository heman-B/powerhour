import assert from "node:assert/strict";
import { test } from "node:test";
import { PRACTICE_MS } from "../server/session.ts";
import { formatClock } from "./clock.ts";
import { NO_RECOGNIZER, pickListener, pickVoice, recognitionProblem } from "./speech.ts";

test("the practice screen starts at 05:00, the server's practice length", () => {
  assert.equal(PRACTICE_MS, 300_000);
  assert.equal(formatClock(PRACTICE_MS), "05:00");
});

test("pickVoice takes a Natural voice of the exact locale first", () => {
  const voices = [
    { name: "Microsoft Hedda - German (Germany)", lang: "de-DE" },
    { name: "Microsoft Ingrid Online (Natural) - German (Austria)", lang: "de-AT" },
    { name: "Microsoft Katja Online (Natural) - German (Germany)", lang: "de-DE" },
    { name: "Microsoft Jenny Online (Natural) - English (United States)", lang: "en-US" },
  ];
  assert.equal(pickVoice(voices, "de-DE")?.name, "Microsoft Katja Online (Natural) - German (Germany)");
});

test("pickVoice falls back to the same language in another locale, and to nothing for a missing language", () => {
  const voices = [
    { name: "Microsoft Ingrid Online (Natural)", lang: "de-AT" },
    { name: "Microsoft Jenny Online (Natural)", lang: "en-US" },
    { name: "Microsoft Sonia Online (Natural)", lang: "en-GB" },
  ];
  assert.equal(pickVoice(voices, "de-DE")?.lang, "de-AT");
  assert.equal(pickVoice(voices, "en-GB")?.lang, "en-GB");
  assert.equal(pickVoice(voices, "fr-FR"), null);
  assert.equal(pickVoice([], "de-DE"), null);
});

test("recognitionProblem ends a round silently for no-speech and aborted, and names every other failure", () => {
  assert.equal(recognitionProblem("no-speech"), null);
  assert.equal(recognitionProblem("aborted"), null);
  assert.match(recognitionProblem("network") ?? "", /network error/);
  assert.match(recognitionProblem("not-allowed") ?? "", /microphone/);
  assert.match(recognitionProblem("something-new") ?? "", /something-new/);
});

test("pickListener starts with whisper when speechIn is whisper, whatever Edge would have said", () => {
  assert.equal(pickListener("whisper", null), "whisper");
  assert.equal(pickListener("whisper", "not-allowed"), "whisper");
});

test("pickListener starts with Edge when speechIn is edge and nothing failed", () => {
  assert.equal(pickListener("edge", null), "edge");
});

for (const code of ["network", "service-not-allowed", "language-not-supported", "something-new", NO_RECOGNIZER, "start-failed"]) {
  test(`pickListener switches to whisper when Edge fails with ${code}`, () => {
    assert.equal(pickListener("edge", code), "whisper");
  });
}

for (const code of ["not-allowed", "audio-capture"]) {
  test(`pickListener stops, and does not switch, when Edge fails with the microphone's ${code}`, () => {
    assert.equal(pickListener("edge", code), "stop");
  });
}
