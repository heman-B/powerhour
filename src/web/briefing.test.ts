import assert from "node:assert/strict";
import { test } from "node:test";
import { tipBrief, tipLabel } from "../shared/tip-labels.ts";
import type { BriefingAnswer, Tip } from "../shared/types.ts";
import { MAX_TURN_CHARS, briefingScript, clampTurn, tipLines } from "./briefing.ts";

const AI_GATEKEEPERS = "Call screening on a smartphone: say your name plus the problem topic, nothing else";

function tip(name: string, text: string): Tip {
  return { file: "openers.md", name, score: 4, text };
}

const OPENER = tip(
  "Front-load the reason",
  [
    "- **Source:** a book",
    "- **Tags:** phone · opener",
    "- **How it works:** Say why you call in the first sentence, before they can hang up.",
    '- **Exact words:** "I am calling because **your** ad says you need a driver."',
  ].join("\n"),
);

const BRIEFING: BriefingAnswer = {
  goal: 4,
  skill: "Ask for the meeting in the last sentence.",
  ownReminders: ["Tonality matters more than words.", "End your sentences with a down tone."],
  tips: [OPENER, tip("Name the gatekeeper", "- **Tags:** phone")],
  personalFix: { why: "Three of yesterday's calls ended without an ask.", tip: OPENER },
};

test("clampTurn trims a turn and cuts it to what the server accepts", () => {
  assert.equal(clampTurn("  Guten Tag  "), "Guten Tag");
  assert.equal(MAX_TURN_CHARS, 1000);
  assert.equal(clampTurn("a".repeat(1200)).length, 1000);
  assert.equal(clampTurn(`${"a".repeat(999)} b`), "a".repeat(999));
});

test("tipLines returns how it works and the exact words, without markdown bold", () => {
  assert.deepEqual(tipLines(OPENER), {
    how: "Say why you call in the first sentence, before they can hang up.",
    words: '"I am calling because your ad says you need a driver."',
  });
});

test("tipLines gives null for a line the tip does not have", () => {
  assert.deepEqual(tipLines(tip("Bare", "- **Tags:** phone")), { how: null, words: null });
});

test("tipLines cuts a long line to 300 characters at a word and marks the cut", () => {
  const long = tip("Long", `- **How it works:** ${"word ".repeat(100)}`);
  const how = tipLines(long).how ?? "";
  assert.ok(how.endsWith("…"));
  assert.ok(how.length <= 301, String(how.length));
  assert.ok(!how.slice(0, -1).endsWith(" "));
});

test("briefingScript reads goal, fix, why, the fix's tip, reminders and each tip's label", () => {
  assert.deepEqual(briefingScript(BRIEFING), [
    "Ziel heute: 4 Gespräche.",
    "Dein Fix: Ask for the meeting in the last sentence.",
    "Three of yesterday's calls ended without an ask.",
    "Tipp: Front-load the reason",
    "Deine Erinnerungen.",
    "Tonality matters more than words.",
    "End your sentences with a down tone.",
    "2 Tipps.",
    "Front-load the reason.",
    "Name the gatekeeper.",
  ]);
});

test("briefingScript reads a tip with a German brief as label, how, say, and not the English How line", () => {
  const withBrief = tip(AI_GATEKEEPERS, "- **How it works:** Say only your name and the problem topic.");
  const script = briefingScript({ ...BRIEFING, tips: [withBrief] });
  const brief = tipBrief(AI_GATEKEEPERS);
  assert.notEqual(brief, null);
  assert.deepEqual(script.slice(-4), ["1 Tipp.", `${tipLabel(AI_GATEKEEPERS)}.`, brief?.how, brief?.say]);
  assert.equal(brief?.say, "[Ihr Name]. [Problemthema], [konkreter Bezug zur Firma].");
  assert.ok(!script.some((piece) => piece.includes("Say only your name")));
});

test("briefingScript reads a tip without a brief as its label alone", () => {
  const script = briefingScript({ ...BRIEFING, tips: [tip("Let a poor fit go early", "- **How it works:** Say no early.")] });
  assert.deepEqual(script.slice(-2), ["1 Tipp.", "Aktiv aussortieren."]);
});

test("briefingScript adds no second mark after a tip name that already ends in one", () => {
  const script = briefingScript({ ...BRIEFING, tips: [tip("Skip \"How's it going?\"", "- **Tags:** phone")] });
  assert.ok(script.includes("Skip \"How's it going?\""), script.join(" | "));
  assert.ok(!script.some((piece) => piece.endsWith("?\".")));
});

test("briefingScript says there is no fix, and one conversation in the singular, when that is so", () => {
  const script = briefingScript({ ...BRIEFING, goal: 1, skill: null, personalFix: null, ownReminders: [], tips: [] });
  assert.deepEqual(script, ["Ziel heute: 1 Gespräch.", "Heute kein Fix."]);
});

test("briefingScript says when the fix has no matching tip", () => {
  const script = briefingScript({ ...BRIEFING, personalFix: { why: "Two notes say so.", tip: null } });
  assert.deepEqual(script.slice(2, 4), ["Two notes say so.", "Kein passender Tipp."]);
});
