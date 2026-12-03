import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { BriefInput, ReviewOutput, Tip } from "../shared/types.ts";
import { MAX_BRIEF_QUESTIONS, briefPrompt, parseBriefOutput } from "./ai-brief.ts";

const tip = (name: string): Tip => ({ file: "discovery.md", name, score: 3.9, text: "- **Tags:** meeting\n- **How it works:** x\n- **Exact words:** y" });
const RESTATE_TIP = tip("Meeting opener: restate why you are there");
const NEED_TIP = tip("Look behind the first answer");

const REVIEW: ReviewOutput = {
  who: "prospect", gatekeeper: null, direct_line: null, email: null,
  prospect_cares: ["Wenn ich auf der Baustelle bin, geht keiner ran.", 'Sagt "keine Zeit" am Telefon'],
  objections: [{ said: "Wir haben genug Aufträge.", my_answer: "Verstehe, wie lange dauert die Suche?" }],
  signals: ["Sucht seit 3 Monaten"], me_well: [], me_fix: [], next_steps: ["Termin Donnerstag"],
  decision: "meeting", reason: "Termin", callback_at: null, meeting_start: "2026-12-03T09:00:00+01:00", email_draft: null, summary: "Termin Donnerstag",
};

const INPUT: BriefInput = {
  founder: "# The founder\nMuster Route: route-planning software for delivery vans. 20-minute demo first.",
  icp:"### ICP Handwerk\nWhat I offer: a 20-minute look at one day of tours.",
  record: {
    company: "Schulze Haustechnik GmbH", city: "Chemnitz", employees: "12", about_company: null, ad_title: "Anlagenmechaniker SHK (m/w/d)", ad_since: null,
    note: "Stellenanzeige auf der eigenen Website", person_salutation: null, person_name: "Anna Schulze", person_role: null,
    news_title: null, news_since: null, register_change: null, register_change_since: null, person_note: null, person_also_at: null,
  },
  history: ["Reception said Frau Schulze is on sites until 3 pm"],
  review: REVIEW,
  tips: [RESTATE_TIP, NEED_TIP],
};

const QUESTION = { words: "Was kostet Sie das heute?", tip_name: NEED_TIP.name };
const GOOD = {
  goal: "They agree to a next step, and its date is set in the meeting.",
  opening: { words: "Guten Tag. Wir gehen Ihre Anrufe durch.", tip_name: RESTATE_TIP.name },
  questions: [QUESTION, QUESTION, QUESTION],
  facts_used: [{ field: "prospect_cares", quote: "geht keiner ran" }, { field: "city", quote: "Chemnitz" }],
};

describe("parseBriefOutput", () => {
  it("accepts a good answer and keeps the facts it used", () => {
    const out = parseBriefOutput(GOOD, INPUT);
    assert.deepEqual(out.facts_used, GOOD.facts_used);
    assert.equal(out.questions.length, 3);
    assert.equal(out.opening.tip_name, RESTATE_TIP.name);
  });

  it("refuses a quote that is not in its field", () => {
    assert.throws(() => parseBriefOutput({ ...GOOD, facts_used: [{ field: "city", quote: "Dresden" }] }, INPUT), /brief output: .*"Dresden" is not in city/);
  });

  it("refuses a quote that is in another field than the one it names", () => {
    assert.throws(() => parseBriefOutput({ ...GOOD, facts_used: [{ field: "signals", quote: "geht keiner ran" }] }, INPUT), /is not in signals/);
  });

  it("refuses a field that cannot be quoted", () => {
    assert.throws(() => parseBriefOutput({ ...GOOD, facts_used: [{ field: "email", quote: "x" }] }, INPUT), /field "email" is not a fact field/);
  });

  for (const [where, change] of [
    ["the opening", { opening: { words: "w", tip_name: "Invented" } }],
    ["a question", { questions: [QUESTION, QUESTION, { words: "w", tip_name: "Invented" }] }],
  ] as const) {
    it(`refuses an unknown tip in ${where}`, () => {
      assert.throws(() => parseBriefOutput({ ...GOOD, ...change }, INPUT), /brief output: .* "Invented" is not an eligible tip/);
    });
  }

  it("takes as many questions as the model gives up to the screen's 5, and refuses 6", () => {
    assert.equal(MAX_BRIEF_QUESTIONS, 5);
    assert.equal(parseBriefOutput({ ...GOOD, questions: [] }, INPUT).questions.length, 0);
    assert.equal(parseBriefOutput({ ...GOOD, questions: Array(5).fill(QUESTION) }, INPUT).questions.length, 5);
    assert.throws(() => parseBriefOutput({ ...GOOD, questions: Array(6).fill(QUESTION) }, INPUT), /6 questions, more than the screen's 5/);
  });

  it("refuses a number in the opening or a question that is in no fact", () => {
    assert.throws(() => parseBriefOutput({ ...GOOD, opening: { ...GOOD.opening, words: "Wir haben 77 Kunden." } }, INPUT), /the number "77" is in no fact given/);
    assert.throws(() => parseBriefOutput({ ...GOOD, questions: [QUESTION, QUESTION, { ...QUESTION, words: "Sind Sie 55 Leute?" }] }, INPUT), /the number "55"/);
  });

  it("refuses a number in the goal that is in no fact", () => {
    assert.throws(() => parseBriefOutput({ ...GOOD, goal: "You leave with 77 new leads." }, INPUT), /the number "77" is in no fact given/);
  });

  it("accepts a number from the firm, the history, the call or the ICP text", () => {
    for (const number of ["12", "3", "20"]) {
      assert.equal(parseBriefOutput({ ...GOOD, opening: { ...GOOD.opening, words: `Es geht um ${number} Dinge.` } }, INPUT).opening.words, `Es geht um ${number} Dinge.`);
    }
  });

  it("accepts a number that founder.md says", () => {
    assert.equal(parseBriefOutput({ ...GOOD, goal: "They leave the 20-minute demo with a pick." }, { ...INPUT, icp: null }).goal, "They leave the 20-minute demo with a pick.");
  });

  it("refuses the ICP's number when there is no ICP", () => {
    assert.throws(() => parseBriefOutput({ ...GOOD, goal: "A 45-minute look at one day of tours." }, { ...INPUT, icp: null }), /the number "45"/);
  });

  it("matches a quote under the fold: quote marks and case do not matter", () => {
    const folded = { ...GOOD, facts_used: [{ field: "prospect_cares", quote: "SAGT „Keine Zeit“ am Telefon" }] };
    assert.deepEqual(parseBriefOutput(folded, INPUT).facts_used, folded.facts_used);
  });

  it("refuses an answer that is not an object", () => {
    assert.throws(() => parseBriefOutput("nope", INPUT), /brief output: answer must be an object/);
  });
});

describe("briefPrompt", () => {
  it("shows founder.md as <me>, and the ICP text or that none is written", () => {
    assert.match(briefPrompt(INPUT), /<me>\n# The founder\nMuster Route/);
    assert.match(briefPrompt({ ...INPUT, icp: null }), /<icp>\n\(no section written for this kind of firm yet\)/);
    assert.match(briefPrompt(INPUT), /<icp>\n### ICP Handwerk/);
  });

  it("says reception only when I spoke to the gatekeeper, and the owner or nobody otherwise", () => {
    assert.match(briefPrompt({ ...INPUT, review: { ...REVIEW, who: "gatekeeper" } }), /^I spoke to: reception only$/m);
    assert.match(briefPrompt(INPUT), /^I spoke to: the person I asked for$/m);
    assert.match(briefPrompt({ ...INPUT, review: { ...REVIEW, who: null } }), /^I spoke to: nobody \(a mailbox\)$/m);
  });

  it("writes (none) for a call list with no lines, and the lines of a list with some", () => {
    const prompt = briefPrompt({ ...INPUT, review: { ...REVIEW, signals: [] } });
    assert.match(prompt, /^signals:\n\(none\)$/m);
    assert.match(prompt, /^next_steps:\n- Termin Donnerstag$/m);
  });

  it("writes the objections as one line each, and says there is no earlier call when the history is empty", () => {
    assert.match(briefPrompt(INPUT), /^- Wir haben genug Aufträge\. → my answer: Verstehe, wie lange dauert die Suche\?$/m);
    assert.match(briefPrompt({ ...INPUT, history: [] }), /<history>\n\(none before this call\)\n<\/history>/);
  });

  it("leaves out record fields that are null", () => {
    const prompt = briefPrompt(INPUT);
    assert.match(prompt, /^employees: 12$/m);
    for (const absent of ["ad_since", "person_role"]) assert.doesNotMatch(prompt, new RegExp(`^${absent}:`, "m"));
  });
});
