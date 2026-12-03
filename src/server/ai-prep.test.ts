import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { PrepInput, Tip } from "../shared/types.ts";
import { MAX_GATEKEEPER_QUESTIONS, MAX_GLANCE, MAX_PREP_OBJECTIONS, PREP_FIELDS, parsePrepOutput, prepPrompt } from "./ai-prep.ts";

const tip = (name: string): Tip => ({ file: "t.md", name, score: 3.4, text: "- **How it works:** x\n- **Exact words:** y" });
const OPENER_TIP = tip('Hypothesis opener: "the reason I\'m calling"');
const GATE_TIP = tip("No decision maker's name yet");
const OBJECTION_TIP = tip('"Not interested" / "We\'re all set"');
const TIPS = [OPENER_TIP, GATE_TIP, OBJECTION_TIP];
const ABOUT = "Gegründet 1987; Wartung von Heizungsanlagen";

const INPUT: PrepInput = {
  founder: "# The founder\nRoute-planning software for delivery vans. A cold call aims for the 20-minute demo.",
  icp: "### ICP Handwerk\nWhat I offer: a 20-minute look at one day of tours.",
  record: {
    company: "Schulze Haustechnik GmbH", city: "Chemnitz", employees: "12", about_company: null, ad_title: "Anlagenmechaniker SHK (m/w/d)", ad_since: null,
    note: "Stellenanzeige auf der eigenen Website", person_salutation: null, person_name: null, person_role: null,
    news_title: null, news_since: null, register_change: null, register_change_since: null, person_note: null, person_also_at: null,
  },
  sourceUrl: null,
  history: ["Reception said Frau Schulze is on sites until 3 pm; objection heard: \"Wir haben genug Aufträge.\""],
  tips: TIPS,
};

const TRACK = [
  { step: "opener", words: "Guten Tag." },
  { step: "reason", words: "Wegen Ihrer Stellenanzeige." },
  { step: "question", words: "Wie läuft die Suche?" },
  { step: "ask for the meeting", words: "Welcher Tag passt Ihnen?" },
];

const GLANCE = [{ line: "Sucht Anlagenmechaniker", field: "ad_title", quote: "Anlagenmechaniker SHK" }];
const RECEPTION = [{ likely: "Worum geht es?", answer: "Um Ihre offene Stelle.", tip_name: GATE_TIP.name }];

const GOOD = {
  glance: GLANCE,
  reason: "Sie suchen einen Anlagenmechaniker.",
  opener: { words: "Ich habe Ihre Stellenanzeige gesehen.", tip_name: OPENER_TIP.name },
  objections: [{ likely: "Wir haben genug Aufträge.", answer: "Verstehe, wie lange dauert die Suche?", tip_name: OBJECTION_TIP.name }],
  gatekeeper: { words: "Könnten Sie mir kurz helfen?", tip_name: GATE_TIP.name },
  gatekeeper_questions: RECEPTION,
  talk_track: TRACK,
  enough_for_track: true,
  facts_used: [{ field: "ad_title", quote: "Anlagenmechaniker SHK" }, { field: "history", quote: "on sites until 3 pm" }],
};

describe("parsePrepOutput", () => {
  it("accepts a good answer: facts_used, tips and track", () => {
    const out = parsePrepOutput(GOOD, INPUT);
    assert.deepEqual(out.facts_used, GOOD.facts_used);
    assert.deepEqual([out.opener.tip_name, out.gatekeeper.tip_name, out.objections[0]?.tip_name], [OPENER_TIP.name, GATE_TIP.name, OBJECTION_TIP.name]);
    assert.deepEqual(out.talk_track, TRACK);
    assert.equal(out.enough_for_track, true);
  });

  it("keeps the glance lines and reception's questions", () => {
    const out = parsePrepOutput(GOOD, INPUT);
    assert.deepEqual([out.glance, out.gatekeeper_questions], [GLANCE, RECEPTION]);
  });

  it("refuses a glance line whose quote is not in its field, and one with a number in no fact", () => {
    assert.throws(() => parsePrepOutput({ ...GOOD, glance: [{ line: "x", field: "note", quote: "Neubau" }] }, INPUT), /glance\[0\]: "Neubau" is not in note/);
    assert.throws(() => parsePrepOutput({ ...GOOD, glance: [{ ...GLANCE[0], line: "Sucht 7 Mechaniker" }] }, INPUT), /the number "7"/);
  });

  it(`refuses more than ${MAX_GLANCE} glance lines and more than ${MAX_GATEKEEPER_QUESTIONS} reception questions`, () => {
    assert.throws(() => parsePrepOutput({ ...GOOD, glance: Array(MAX_GLANCE + 1).fill(GLANCE[0]) }, INPUT), /more than 3 glance lines/);
    assert.throws(() => parsePrepOutput({ ...GOOD, gatekeeper_questions: Array(MAX_GATEKEEPER_QUESTIONS + 1).fill(RECEPTION[0]) }, INPUT), /more than 3 gatekeeper_questions/);
  });

  it("refuses an unknown tip on a reception question", () => {
    assert.throws(() => parsePrepOutput({ ...GOOD, gatekeeper_questions: [{ ...RECEPTION[0], tip_name: "Invented" }] }, INPUT), /gatekeeper_questions\[0\].tip_name "Invented" is not an eligible tip/);
  });

  it("refuses a quote that is not in its field", () => {
    assert.throws(() => parsePrepOutput({ ...GOOD, facts_used: [{ field: "company", quote: "Dresden" }] }, INPUT), /"Dresden" is not in company/);
  });

  it("accepts an about_company quote that is in the record's about_company", () => {
    const input = { ...INPUT, record: { ...INPUT.record, about_company: ABOUT } };
    const facts_used = [{ field: "about_company", quote: "Wartung von Heizungsanlagen" }];
    assert.deepEqual(parsePrepOutput({ ...GOOD, facts_used }, input).facts_used, facts_used);
  });

  it("refuses an about_company quote that is not in the record's about_company", () => {
    const input = { ...INPUT, record: { ...INPUT.record, about_company: ABOUT } };
    assert.throws(() => parsePrepOutput({ ...GOOD, facts_used: [{ field: "about_company", quote: "Bau von Brücken" }] }, input), /"Bau von Brücken" is not in about_company/);
  });

  it("refuses a quote against a field that is null", () => {
    assert.throws(() => parsePrepOutput({ ...GOOD, facts_used: [{ field: "person_name", quote: "Thomas" }] }, INPUT), /"Thomas" is not in person_name/);
  });

  it("refuses a field that is not a record field", () => {
    assert.throws(() => parsePrepOutput({ ...GOOD, facts_used: [{ field: "email", quote: "x" }] }, INPUT), /field "email" is not a record field/);
  });

  it("accepts a quote from the history", () => {
    assert.equal(parsePrepOutput({ ...GOOD, facts_used: [{ field: "history", quote: "Wir haben genug Aufträge" }] }, INPUT).facts_used[0]?.field, "history");
  });

  it("refuses a quote that is in the history but named as a record field", () => {
    assert.throws(() => parsePrepOutput({ ...GOOD, facts_used: [{ field: "note", quote: "on sites until 3 pm" }] }, INPUT), /is not in note/);
  });

  for (const [where, change] of [
    ["the opener", { opener: { words: "w", tip_name: "Invented" } }],
    ["the gatekeeper", { gatekeeper: { words: "w", tip_name: "Invented" } }],
    ["an objection", { objections: [{ likely: "l", answer: "a", tip_name: "Invented" }] }],
  ] as const) {
    it(`refuses an unknown tip in ${where}`, () => {
      assert.throws(() => parsePrepOutput({ ...GOOD, ...change }, INPUT), /prep output: .* "Invented" is not an eligible tip/);
    });
  }

  it("refuses more objections than MAX_PREP_OBJECTIONS, and MAX_PREP_OBJECTIONS is 3", () => {
    assert.equal(MAX_PREP_OBJECTIONS, 3);
    const objection = GOOD.objections[0];
    assert.equal(parsePrepOutput({ ...GOOD, objections: [objection, objection, objection] }, INPUT).objections.length, 3);
    assert.throws(() => parsePrepOutput({ ...GOOD, objections: [objection, objection, objection, objection] }, INPUT), /more than 3 objections/);
  });

  it("refuses a number in the opener that is in no fact", () => {
    assert.throws(() => parsePrepOutput({ ...GOOD, opener: { ...GOOD.opener, words: "Wir haben 77 Kunden." } }, INPUT), /the number "77" is in no fact given/);
  });

  it("accepts a number that is in the record", () => {
    assert.equal(parsePrepOutput({ ...GOOD, opener: { ...GOOD.opener, words: "Sie haben 12 Mitarbeiter." } }, INPUT).opener.words, "Sie haben 12 Mitarbeiter.");
  });

  it("accepts a number that is only in the ICP text", () => {
    assert.equal(parsePrepOutput({ ...GOOD, reason: "Ein Blick von 20 Minuten." }, INPUT).reason, "Ein Blick von 20 Minuten.");
  });

  it("accepts a number that is only in the founder text", () => {
    assert.equal(parsePrepOutput({ ...GOOD, reason: "Eine Vorführung von 20 Minuten." }, INPUT).reason, "Eine Vorführung von 20 Minuten.");
  });

  it("refuses the ICP number when there is no ICP", () => {
    assert.throws(() => parsePrepOutput({ ...GOOD, reason: "Ein Blick von 45 Minuten." }, { ...INPUT, icp: null }), /the number "45"/);
  });

  it("returns an empty track when enough_for_track is false, and does not check numbers inside the dropped track", () => {
    const dropped = [{ step: "opener", words: "Wir haben 77 Kunden." }];
    const out = parsePrepOutput({ ...GOOD, enough_for_track: false, talk_track: dropped }, INPUT);
    assert.deepEqual(out.talk_track, []);
    assert.equal(out.enough_for_track, false);
  });

  it("checks the numbers in the track when enough_for_track is true", () => {
    const shown = [{ step: "opener", words: "Wir haben 77 Kunden." }];
    assert.throws(() => parsePrepOutput({ ...GOOD, talk_track: shown }, INPUT), /the number "77"/);
  });

  it("refuses enough_for_track true with an empty track", () => {
    assert.throws(() => parsePrepOutput({ ...GOOD, talk_track: [] }, INPUT), /enough_for_track is true but talk_track is empty/);
  });

  it("refuses an enough_for_track that is not a boolean", () => {
    assert.throws(() => parsePrepOutput({ ...GOOD, enough_for_track: "yes" }, INPUT), /enough_for_track must be true or false/);
  });
});

describe("prepPrompt", () => {
  it("leaves out record fields that are null", () => {
    const prompt = prepPrompt(INPUT);
    assert.match(prompt, /^company: Schulze Haustechnik GmbH$/m);
    assert.match(prompt, /^employees: 12$/m);
    for (const absent of ["ad_since", "person_name", "person_role"]) assert.doesNotMatch(prompt, new RegExp(`^${absent}:`, "m"));
  });

  it("lists about_company inside <firm> when set and omits the line when null", () => {
    const withAbout = prepPrompt({ ...INPUT, record: { ...INPUT.record, about_company: ABOUT } });
    assert.match(withAbout, new RegExp(`<firm>\\n[^]*^about_company: ${ABOUT}$[^]*</firm>`, "m"));
    assert.doesNotMatch(prepPrompt(INPUT), /^about_company:/m);
  });

  it("says only the phone number is known when the record is empty", () => {
    const empty = Object.fromEntries(PREP_FIELDS.map((field) => [field, null])) as PrepInput["record"];
    assert.match(prepPrompt({ ...INPUT, record: empty }), /<firm>\n\(only the phone number is known\)\n<\/firm>/);
  });

  it("gives the founder text in <me>, and an <icp> block only when there is an ICP", () => {
    assert.match(prepPrompt(INPUT), /<me>\n# The founder\n/);
    assert.match(prepPrompt(INPUT), /<icp>\n### ICP Handwerk/);
    assert.doesNotMatch(prepPrompt({ ...INPUT, icp: null }), /^<icp>$/m);
  });

  it("shows each tip's how-it-works line, never its English exact words", () => {
    const prompt = prepPrompt(INPUT);
    assert.match(prompt, /^- \*\*How it works:\*\* x$/m);
    assert.doesNotMatch(prompt, /Exact words/);
  });

  it("puts me, the tips and the ICP before the firm", () => {
    const prompt = prepPrompt(INPUT);
    assert.ok(prompt.indexOf("<me>") < prompt.indexOf("<tips>"));
    assert.ok(prompt.indexOf("<tips>") < prompt.indexOf("<icp>"));
    assert.ok(prompt.indexOf("<icp>") < prompt.indexOf("<firm>"));
  });

  it("shows the source URL line only when it is set", () => {
    assert.doesNotMatch(prepPrompt(INPUT), /Where the facts come from:/);
    assert.match(prepPrompt({ ...INPUT, sourceUrl: "https://schulze.example/karriere" }), /^Where the facts come from: https:\/\/schulze\.example\/karriere$/m);
  });
});
