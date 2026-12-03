import assert from "node:assert/strict";
import { test } from "node:test";
import type { AskFor, PrepOutput, Tip } from "../shared/types.ts";
import { tipLabel, tipWords } from "../shared/tip-labels.ts";
import { cardFacts, prepPanel } from "./prep.ts";

const OPENER_TIP: Tip = {
  file: "openers.md",
  name: "Hypothesis opener",
  score: 3.9,
  text: ['- **How it works:** Name the pain you know.', '- **Exact words:** "I understand you are short of drivers."'].join("\n"),
};
const BARE_TIP: Tip = { file: "openers.md", name: "Name, pause", score: 2.8, text: "- **Tags:** phone" };

const FULL: PrepOutput = {
  glance: [{ line: "Elektriker gesucht seit Oktober", field: "ad_title", quote: "Elektriker" }],
  gatekeeper_questions: [{ likely: "Worum geht's?", answer: "Um Ihre offene Elektriker-Stelle.", tip_name: "Name the topic" }],
  reason: "Sie suchen seit drei Wochen einen Elektriker.",
  opener: { words: "Guten Tag, ich rufe wegen Ihrer Anzeige an.", tip_name: "Hypothesis opener" },
  objections: [
    { likely: "Wir haben schon jemanden.", answer: "Dann nur eine Minute zum Vergleich?", tip_name: "Compare question" },
    { likely: "Schicken Sie eine Mail.", answer: "Gern, welche Adresse?", tip_name: "Email ask" },
  ],
  gatekeeper: { words: "Ich möchte kurz zur offenen Stelle sprechen.", tip_name: "Name the topic" },
  talk_track: [
    { step: "Anzeige", words: "Seit wann läuft die Anzeige?" },
    { step: "Termin", words: "Donnerstag um neun?" },
  ],
  enough_for_track: true,
  facts_used: [],
};
const NO_TRACK: PrepOutput = { ...FULL, talk_track: [], enough_for_track: false };
const AT = "2026-11-27T08:15:00.000Z";

test("prepPanel shows nothing when the firm has no prep and no standard opener exists", () => {
  assert.equal(prepPanel({ prep: null, openerTip: null, askFor: [], sharedLine: true }, false), null);
  assert.equal(prepPanel({ prep: null, openerTip: null, askFor: [], sharedLine: true }, true), null);
});

test("prepPanel without a prep shows the standard opener only, no no-prep mark and no date", () => {
  for (const talking of [false, true]) {
    assert.deepEqual(prepPanel({ prep: null, openerTip: OPENER_TIP, askFor: [], sharedLine: true }, talking), {
      noPrep: false,
      from: null,
      glance: [],
      reason: null,
      gatekeeper: null,
      reception: [],
      opener: { words: '"I understand you are short of drivers."', tip: "Hypothesis opener" },
      track: [],
      objections: [],
    });
  }
});

test("prepPanel without a prep shows a labelled tip's German line and label, never its English words", () => {
  const name = "Cold opener: ask for a moment, state the reason, then ask how they compare";
  const panel = prepPanel({ prep: null, openerTip: { ...OPENER_TIP, name }, askFor: [], sharedLine: true }, false);
  assert.deepEqual(panel?.opener, { words: tipWords(name), tip: tipLabel(name) });
  assert.match(panel?.opener?.words ?? "", /^Guten Tag/);
});

test("prepPanel uses the tip name as the line when the tip has no exact words", () => {
  const panel = prepPanel({ prep: null, openerTip: BARE_TIP, askFor: [], sharedLine: true }, false);
  assert.deepEqual(panel?.opener, { words: "Name, pause", tip: null });
});

test("prepPanel for a failed prep marks no prep, keeps the date and the standard opener", () => {
  const panel = prepPanel({ prep: { card: null, at: AT }, openerTip: OPENER_TIP, askFor: [], sharedLine: true }, false);
  assert.equal(panel?.noPrep, true);
  assert.equal(panel?.from, "2026-11-27");
  assert.equal(panel?.opener?.tip, "Hypothesis opener");
  assert.equal(panel?.reason, null);
  assert.deepEqual(panel?.objections, []);
});

test("prepPanel for a failed prep with no standard opener still says no prep", () => {
  const panel = prepPanel({ prep: { card: null, at: AT }, openerTip: null, askFor: [], sharedLine: true }, true);
  assert.equal(panel?.noPrep, true);
  assert.equal(panel?.opener, null);
});

test("prepPanel while ringing shows glance lines, reason, gatekeeper words, reception's questions and opener, and neither track nor objections", () => {
  const panel = prepPanel({ prep: { card: FULL, at: AT }, openerTip: OPENER_TIP, askFor: [], sharedLine: true }, false);
  assert.deepEqual(panel, {
    noPrep: false,
    from: "2026-11-27",
    glance: ["Elektriker gesucht seit Oktober"],
    reason: "Sie suchen seit drei Wochen einen Elektriker.",
    gatekeeper: { words: "Ich möchte kurz zur offenen Stelle sprechen.", tip: "Name the topic" },
    reception: [{ they: "Worum geht's?", you: "Um Ihre offene Elektriker-Stelle.", tip: "Name the topic" }],
    opener: { words: "Guten Tag, ich rufe wegen Ihrer Anzeige an.", tip: "Hypothesis opener" },
    track: [],
    objections: [],
  });
});

test("prepPanel on an own number hides the gatekeeper line and reception's questions: the person answers", () => {
  const panel = prepPanel({ prep: { card: FULL, at: AT }, openerTip: OPENER_TIP, askFor: [], sharedLine: false }, false);
  assert.equal(panel?.gatekeeper, null);
  assert.deepEqual(panel?.reception, []);
  assert.equal(panel?.reason, FULL.reason);
  assert.deepEqual(panel?.glance, ["Elektriker gesucht seit Oktober"]);
});

test("prepPanel while talking shows the opener, the track steps and the objections as they say / you say", () => {
  const panel = prepPanel({ prep: { card: FULL, at: AT }, openerTip: OPENER_TIP, askFor: [], sharedLine: true }, true);
  assert.equal(panel?.reason, null);
  assert.equal(panel?.gatekeeper, null);
  assert.deepEqual([panel?.glance, panel?.reception], [["Elektriker gesucht seit Oktober"], []]);
  assert.equal(panel?.opener?.words, "Guten Tag, ich rufe wegen Ihrer Anzeige an.");
  assert.deepEqual(panel?.track, FULL.talk_track);
  assert.deepEqual(panel?.objections, [
    { they: "Wir haben schon jemanden.", you: "Dann nur eine Minute zum Vergleich?", tip: "Compare question" },
    { they: "Schicken Sie eine Mail.", you: "Gern, welche Adresse?", tip: "Email ask" },
  ]);
});

test("prepPanel while talking with no talk track shows objections and no steps", () => {
  const panel = prepPanel({ prep: { card: NO_TRACK, at: AT }, openerTip: null, askFor: [], sharedLine: true }, true);
  assert.deepEqual(panel?.track, []);
  assert.equal(panel?.objections.length, 2);
});

test("cardFacts puts the record's basics first, then the glance lines instead of the trigger, else the trigger", () => {
  const card = { who: "Jens Krause", basics: "~60 Mitarbeiter · Köln", fact: "Elektriker (m/w/d) since 2026-10-20", reason: null };
  const prepped = prepPanel({ prep: { card: FULL, at: AT }, openerTip: null, askFor: [], sharedLine: true }, false);
  assert.deepEqual(cardFacts(card, prepped), ["~60 Mitarbeiter · Köln", "Elektriker gesucht seit Oktober"]);
  assert.deepEqual(cardFacts(card, null), ["~60 Mitarbeiter · Köln", "Elektriker (m/w/d) since 2026-10-20"]);
  assert.deepEqual(cardFacts({ ...card, basics: null, fact: null }, null), []);
});

const PLACEHOLDER_TIP_NAME = "Cold opener: ask for a moment, state the reason, then ask how they compare";
const PLACEHOLDER_TIP: Tip = { ...OPENER_TIP, name: PLACEHOLDER_TIP_NAME };
const FRAU_LANG: AskFor = { salutation: "Frau", name: "Petra Lang", role: "Kaufmännische Leiterin" };

test("prepPanel without a prep names the call's person in the standard opener", () => {
  const panel = prepPanel({ prep: null, openerTip: PLACEHOLDER_TIP, askFor: [FRAU_LANG], sharedLine: true }, false);
  assert.match(panel?.opener?.words ?? "", /^Guten Tag Frau Lang, hier ist/);
  assert.doesNotMatch(panel?.opener?.words ?? "", /\[Name\]/);
  assert.equal(panel?.opener?.tip, tipLabel(PLACEHOLDER_TIP_NAME));
});

test("prepPanel replaces every placeholder occurrence in the opener words", () => {
  const twice: Tip = { ...OPENER_TIP, text: '- **Exact words:** "Herr/Frau [Name]? Ja? Herr/Frau [Name], guten Tag."' };
  const panel = prepPanel({ prep: null, openerTip: twice, askFor: [FRAU_LANG], sharedLine: true }, false);
  assert.equal(panel?.opener?.words, '"Frau Lang? Ja? Frau Lang, guten Tag."');
});

test("prepPanel leaves the opener as written when the person's salutation is unknown", () => {
  const unknown: AskFor = { salutation: null, name: "Kim Weber", role: null };
  const panel = prepPanel({ prep: null, openerTip: PLACEHOLDER_TIP, askFor: [unknown], sharedLine: true }, false);
  assert.equal(panel?.opener?.words, tipWords(PLACEHOLDER_TIP_NAME));
});

test("prepPanel leaves the opener as written when the firm has no people", () => {
  const panel = prepPanel({ prep: null, openerTip: PLACEHOLDER_TIP, askFor: [], sharedLine: true }, false);
  assert.equal(panel?.opener?.words, tipWords(PLACEHOLDER_TIP_NAME));
});

test("prepPanel names the call's person in the standard opener of a failed prep too", () => {
  const panel = prepPanel({ prep: { card: null, at: AT }, openerTip: PLACEHOLDER_TIP, askFor: [FRAU_LANG], sharedLine: true }, false);
  assert.equal(panel?.noPrep, true);
  assert.match(panel?.opener?.words ?? "", /^Guten Tag Frau Lang, hier ist/);
});

test("prepPanel leaves a prep card's own opener as the card wrote it", () => {
  const card: PrepOutput = { ...FULL, opener: { words: "Guten Tag Herr/Frau [Name], ich rufe an.", tip_name: "Hypothesis opener" } };
  const panel = prepPanel({ prep: { card, at: AT }, openerTip: PLACEHOLDER_TIP, askFor: [FRAU_LANG], sharedLine: true }, false);
  assert.equal(panel?.opener?.words, "Guten Tag Herr/Frau [Name], ich rufe an.");
});

test("prepPanel prefers the prep's own opener over the standard opener tip", () => {
  const panel = prepPanel({ prep: { card: FULL, at: AT }, openerTip: BARE_TIP, askFor: [], sharedLine: true }, false);
  assert.equal(panel?.opener?.words, FULL.opener.words);
});
