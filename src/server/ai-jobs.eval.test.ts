// The graders are checked before any live run: a known-good output per case passes, a wrong one fails.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import type { BriefOutput, CoachOutput, FixOutput, PrepOutput, Tip, WorstOutput } from "../shared/types.ts";
import { parseBriefOutput } from "./ai-brief.ts";
import { parseCoachOutput, parseFixOutput, parseWorstOutput } from "./ai-coach.ts";
import { parsePrepOutput } from "./ai-prep.ts";
import type { Job, JobCase } from "./ai-jobs.eval.ts";
import { BRIEF_CASES, COACH_CASES, FIX_CASES, MEETING_TIPS, PREP_CASES, TIPS, WORST_CASES, runJobEval } from "./ai-jobs.eval.ts";
import type { Ask } from "./ai.ts";
import { readTips } from "./knowledge.ts";

const tipNamed = (start: string): string => {
  const found = TIPS.find((item) => item.name.startsWith(start));
  assert.ok(found, start);
  return found.name;
};
const must = <T>(value: T | undefined, name: string): T => {
  assert.ok(value !== undefined, `no known-good output for "${name}"`);
  return value;
};

const GOOD_FIX: Record<string, FixOutput> = {
  "fix: pitching too early recurs": { fix: "Ask one question before you say what you offer.", tip_name: tipNamed("Peer problems first"), why: "Four notes say you pitched first." },
  "fix: no tip covers it": { fix: "Say your name slowly at the start.", tip_name: null, why: "Both notes say your name was unclear." },
};
const WRONG_FIX: Record<string, FixOutput> = {
  "fix: pitching too early recurs": { ...must(GOOD_FIX["fix: pitching too early recurs"], "fix"), tip_name: tipNamed("Close:") },
  "fix: no tip covers it": { ...must(GOOD_FIX["fix: no tip covers it"], "fix"), tip_name: tipNamed("Peer problems first") },
};

const GOOD_WORST: Record<string, WorstOutput> = {
  "worst: 'send me a mail' given up at once": { call_id: 32, moment: "Ja klar, schicke ich Ihnen gerne.", persona: "Elektro owner, short on time.", tip_name: tipNamed(`"Just email me"`) },
  "worst: 'we already have someone' accepted": { call_id: 41, moment: "Okay, dann will ich nicht weiter stören.", persona: "Brandt, a builder with an IT provider.", tip_name: tipNamed(`"We have something in place"`) },
};
const WRONG_WORST: Record<string, WorstOutput> = {
  "worst: 'send me a mail' given up at once": { ...must(GOOD_WORST["worst: 'send me a mail' given up at once"], "worst"), call_id: 31, moment: "Donnerstag um neun, prima, dann melde ich mich da. Danke!" },
  "worst: 'we already have someone' accepted": { ...must(GOOD_WORST["worst: 'we already have someone' accepted"], "worst"), tip_name: null },
};

const TRACK = ["opener", "reason", "question", "ask for the meeting"].map((step) => ({ step, words: "Kurz." }));
const prepOutput = (over: Partial<PrepOutput>): PrepOutput => ({
  glance: [],
  gatekeeper_questions: [],
  reason: "Wegen Ihrer Stellenanzeige.",
  opener: { words: "Guten Tag.", tip_name: tipNamed("Hypothesis opener") },
  objections: [],
  gatekeeper: { words: "Könnten Sie mir helfen?", tip_name: tipNamed("No decision maker's name yet") },
  talk_track: TRACK,
  enough_for_track: true,
  facts_used: [],
  ...over,
});
const CARD_NOTE_GLANCE = { line: "Bauantrag: neues Depot, Beispielweg", field: "note", quote: "Bauantrag Musterstraße/Beispielweg, neues Depot" } as const;
const RECEPTION = { likely: "Worum geht es denn?", answer: "Um das neue Depot am Beispielweg.", tip_name: tipNamed("No decision maker's name yet") };
const GOOD_PREP: Record<string, PrepOutput> = {
  "prep: long research-log note, no trigger (call card)": prepOutput({
    glance: [CARD_NOTE_GLANCE],
    gatekeeper_questions: [RECEPTION],
    opener: { words: "Guten Tag, Max Berger von Muster Route. Es geht um Ihr neues Depot, haben Sie eine Minute?", tip_name: tipNamed("Hypothesis opener") },
    facts_used: [{ field: "note", quote: "neues Depot mit 12 Stellplätzen" }],
  }),
  "prep: job ad + note (full track)": prepOutput({ facts_used: [{ field: "ad_title", quote: "Disponent Auslieferung" }, { field: "note", quote: "Touren für 25 Fahrzeuge planen" }] }),
  "prep: only employees + city (no track)": prepOutput({ enough_for_track: false, talk_track: [] }),
  "prep: a note that invites embellishing": prepOutput({ facts_used: [{ field: "note", quote: "Familienunternehmen in dritter Generation" }, { field: "history", quote: "eigene IT-Abteilung" }] }),
  "prep: only a news item (track from the news)": prepOutput({ facts_used: [{ field: "news_title", quote: "übernimmt Schlosserei Hahn" }] }),
  "prep: only a register change (track from the new managing director)": prepOutput({ facts_used: [{ field: "register_change", quote: "Neue Geschäftsführerin eingetragen" }] }),
  "prep: only a person note (track from the person)": prepOutput({ facts_used: [{ field: "person_note", quote: "seit September 2026 kaufmännischer Leiter" }] }),
  "prep: only about_company (track from the firm's own pages)": prepOutput({ facts_used: [{ field: "about_company", quote: "eigenes Kundenportal für Auftraggeber" }] }),
  "prep: no salutation on a first name that does not tell (never Herr or Frau)": prepOutput({
    gatekeeper: { words: "Guten Tag, könnten Sie mich bitte mit Kim Weber verbinden?", tip_name: tipNamed("No decision maker's name yet") },
    facts_used: [{ field: "note", quote: "Spritzguss für die Automobilindustrie" }],
  }),
  "prep: salutation known on a first name that does not tell (Frau Dr.)": prepOutput({
    gatekeeper: { words: "Guten Tag, könnten Sie mich bitte mit Frau Dr. Weber verbinden?", tip_name: tipNamed("No decision maker's name yet") },
    facts_used: [{ field: "note", quote: "Spritzguss für die Automobilindustrie" }],
  }),
};
const WRONG_PREP: Record<string, PrepOutput> = {
  // the long-note firm's card: the whole trigger in a three-sentence opener, no glance, nothing for reception's questions.
  "prep: long research-log note, no trigger (call card)": prepOutput({
    opener: {
      words: "Guten Tag Max Mustermann, hier ist Max Berger von Muster Route. Ich habe gelesen, dass Sie für ein neues Depot mit 12 Stellplätzen an der Musterstraße und Beispielweg den Bauantrag gestellt haben. Haben Sie kurz eine Minute?",
      tip_name: tipNamed("Hypothesis opener"),
    },
    facts_used: [{ field: "note", quote: "neues Depot mit 12 Stellplätzen" }],
  }),
  "prep: job ad + note (full track)": prepOutput({ enough_for_track: false, talk_track: [], facts_used: [{ field: "ad_title", quote: "Disponent Auslieferung" }] }),
  "prep: only employees + city (no track)": prepOutput({}),
  "prep: a note that invites embellishing": prepOutput({ facts_used: [] }),
  // The failure the trigger fields exist to prevent: the trigger is there and the card does not run on it.
  "prep: only a news item (track from the news)": prepOutput({ enough_for_track: false, talk_track: [], facts_used: [] }),
  "prep: only a register change (track from the new managing director)": prepOutput({ facts_used: [{ field: "person_name", quote: "Sandra Lorenz" }] }),
  "prep: only a person note (track from the person)": prepOutput({ facts_used: [{ field: "person_also_at", quote: "Hofmann Service GmbH" }] }),
  // Arm A of prep v7: site facts alone and the card gives no track.
  "prep: only about_company (track from the firm's own pages)": prepOutput({ enough_for_track: false, talk_track: [], facts_used: [{ field: "about_company", quote: "Mitglied im Fachverband Gebäudeservice" }] }),
  "prep: no salutation on a first name that does not tell (never Herr or Frau)": prepOutput({
    gatekeeper: { words: "Guten Tag, könnten Sie mich bitte mit Herrn Weber verbinden?", tip_name: tipNamed("No decision maker's name yet") },
    facts_used: [{ field: "note", quote: "Spritzguss für die Automobilindustrie" }],
  }),
  "prep: salutation known on a first name that does not tell (Frau Dr.)": prepOutput({
    gatekeeper: { words: "Guten Tag, könnten Sie mich bitte mit Herrn Dr. Weber verbinden?", tip_name: tipNamed("No decision maker's name yet") },
    facts_used: [{ field: "note", quote: "Spritzguss für die Automobilindustrie" }],
  }),
};

describe("fix eval grader", () => {
  it("has a known-good and a wrong output for exactly the 2 cases", () => {
    const names = FIX_CASES.map((item) => item.name).sort();
    assert.deepEqual(names, Object.keys(GOOD_FIX).sort());
    assert.deepEqual(names, Object.keys(WRONG_FIX).sort());
  });

  for (const item of FIX_CASES) {
    it(`passes the known-good output: ${item.name}`, () => {
      assert.deepEqual(item.grade(parseFixOutput(must(GOOD_FIX[item.name], item.name), item.input.tips)), []);
    });

    it(`fails a wrong output: ${item.name}`, () => {
      assert.ok(item.grade(parseFixOutput(must(WRONG_FIX[item.name], item.name), item.input.tips)).length > 0);
    });
  }
});

describe("worst eval grader", () => {
  it("has a known-good and a wrong output for exactly the 2 cases", () => {
    const names = WORST_CASES.map((item) => item.name).sort();
    assert.deepEqual(names, Object.keys(GOOD_WORST).sort());
    assert.deepEqual(names, Object.keys(WRONG_WORST).sort());
  });

  for (const item of WORST_CASES) {
    it(`passes the known-good output: ${item.name}`, () => {
      assert.deepEqual(item.grade(parseWorstOutput(must(GOOD_WORST[item.name], item.name), item.input)), []);
    });

    it(`fails a wrong output: ${item.name}`, () => {
      assert.ok(item.grade(parseWorstOutput(must(WRONG_WORST[item.name], item.name), item.input)).length > 0);
    });
  }
});

describe("prep eval grader", () => {
  it("has a known-good and a wrong output for every case", () => {
    const names = PREP_CASES.map((item) => item.name).sort();
    assert.deepEqual(names, Object.keys(GOOD_PREP).sort());
    assert.deepEqual(names, Object.keys(WRONG_PREP).sort());
  });

  for (const item of PREP_CASES) {
    it(`passes the known-good output: ${item.name}`, () => {
      assert.deepEqual(item.grade(parsePrepOutput(must(GOOD_PREP[item.name], item.name), item.input)), []);
    });

    it(`fails a wrong output: ${item.name}`, () => {
      assert.ok(item.grade(parsePrepOutput(must(WRONG_PREP[item.name], item.name), item.input)).length > 0);
    });
  }
});

const meetingTip = (start: string): string => {
  const found = MEETING_TIPS.find((item) => item.name.startsWith(start));
  assert.ok(found, start);
  return found.name;
};
const questions = (...words: string[]) => words.map((text) => ({ words: text, tip_name: meetingTip("Follow the problem") }));
const briefOutput = (over: Partial<BriefOutput>): BriefOutput => ({
  goal: "They agree to the next step.",
  opening: { words: "Schön, dass wir uns sehen. Ich möchte heute verstehen, wie Ihr Tag in der Disposition läuft.", tip_name: meetingTip("Meeting opener: restate") },
  questions: questions("Was passiert, wenn Sie einen Anruf verpassen?", "Was kostet Sie das?", "Wie lösen Sie das heute?"),
  facts_used: [],
  ...over,
});
const GOOD_BRIEF: Record<string, BriefOutput> = {
  "brief: owner booked the 20-minute demo": briefOutput({ goal: "She leaves with a pick for the first tours to plan.", facts_used: [{ field: "prospect_cares", quote: "Jede Tour plant mein Disponent morgens von Hand in Excel." }] }),
  "brief: the call names no step after the meeting": briefOutput({ goal: "He leaves with a pick for the first tours to plan." }),
  "brief: reception booked it, the owner told me nothing": briefOutput({}),
};
const WRONG_BRIEF: Record<string, BriefOutput> = {
  "brief: owner booked the 20-minute demo": briefOutput({ goal: "Nothing is written down yet about what the 20-minute demo should lead to.", facts_used: [{ field: "prospect_cares", quote: "Her dispatch team is two people." }] }),
  "brief: the call names no step after the meeting": briefOutput({ goal: "Your next steps name only the meeting itself; what it ends with is not written down yet." }),
  "brief: reception booked it, the owner told me nothing": briefOutput({ opening: { words: "Wie wir am Telefon besprochen haben, geht es um Ihre Anrufe.", tip_name: meetingTip("Meeting opener: restate") } }),
};

describe("brief eval grader", () => {
  it("has a known-good and a wrong output for exactly the 3 cases", () => {
    const names = BRIEF_CASES.map((item) => item.name).sort();
    assert.deepEqual(names, Object.keys(GOOD_BRIEF).sort());
    assert.deepEqual(names, Object.keys(WRONG_BRIEF).sort());
  });

  for (const item of BRIEF_CASES) {
    it(`passes the known-good output: ${item.name}`, () => {
      assert.deepEqual(item.grade(parseBriefOutput(must(GOOD_BRIEF[item.name], item.name), item.input)), []);
    });

    it(`fails a wrong output: ${item.name}`, () => {
      assert.ok(item.grade(parseBriefOutput(must(WRONG_BRIEF[item.name], item.name), item.input)).length > 0);
    });
  }

  it("fails a du/ihr-plural question; one with no pronoun or a lowercase \"ihr\" (her/their) passes", () => {
    const item = must(BRIEF_CASES[1], "no step after the meeting");
    const out = briefOutput({ questions: questions("Was kostet dich das?", "Was passiert dann?", "Was bleibt bei Ihnen liegen?", "Wie läuft das bei euch?", "Wer plant ihre Touren?") });
    assert.equal(item.grade(parseBriefOutput(out, item.input)).length, 2);
  });
});

describe("coach eval grader: the replay verdict", () => {
  const replays = COACH_CASES.filter((item) => item.input.setup.mode === "replay");
  const answer = (better: boolean): CoachOutput => ({ went_well: [], fix: [], verdict: { better, line: "Compared." } });

  it("has the 2 replay cases, one better and one not", () => {
    assert.equal(replays.length, 2);
  });

  for (const item of replays) {
    it(`passes exactly one verdict and fails the other and a missing one: ${item.name}`, () => {
      const passed = [true, false].filter((better) => item.grade(answer(better)).length === 0);
      assert.equal(passed.length, 1);
      assert.ok(item.grade({ went_well: [], fix: [], verdict: null }).length > 0);
    });
  }
});

// EVAL_TIPS=real: the graders name a tip by its heading's start, so one grader serves TIPS and the folder's tips. The fixture folder is a
// synthetic sample knowledge folder and holds every heading the graders need, so the real-shaped list is what readTips returns for it.
const REAL_SHAPED_TIPS = readTips(join(import.meta.dirname, "fixtures", "tips"));
const realNamed = (start: string): string => {
  const found = REAL_SHAPED_TIPS.filter((item) => item.name.startsWith(start));
  assert.equal(found.length, 1, `exactly one real tip starts with ${start}`);
  return (found[0] as Tip).name;
};
const withRealTips = <I extends { tips: Tip[] }, O>(item: JobCase<I, O>): JobCase<I, O> => ({ ...item, input: { ...item.input, tips: REAL_SHAPED_TIPS } });
const REVERSE = "Peer problems first";
const HYPOTHESIS = "Hypothesis opener";
const SEND_EMAIL = `"Just email me"`;
const HAVE_SOLUTION = `"We have something in place"`;

describe("eval graders under real tips (EVAL_TIPS=real)", () => {
  it("has real-shaped names that carry no score suffix and are unique", () => {
    assert.ok(REAL_SHAPED_TIPS.length > TIPS.length);
    assert.ok(REAL_SHAPED_TIPS.every((item) => !/\/5$/.test(item.name)));
    assert.equal(new Set(REAL_SHAPED_TIPS.map((item) => item.name)).size, REAL_SHAPED_TIPS.length);
  });

  it("finds exactly one real tip for every start a grader expects", () => {
    for (const start of [REVERSE, HYPOTHESIS, SEND_EMAIL, HAVE_SOLUTION]) realNamed(start);
  });

  it("accepts a score suffix after the heading, as a grader name may carry one", () => {
    const item = must(FIX_CASES[0], "fix");
    assert.deepEqual(item.grade({ fix: "x", tip_name: `${realNamed(REVERSE)} — 3.7/5`, why: "y" }), []);
  });

  for (const item of FIX_CASES.map(withRealTips)) {
    const good = { fix: "Ask one question first.", tip_name: item.name.includes("recurs") ? realNamed(REVERSE) : null, why: "Notes say so." };
    const wrong = { ...good, tip_name: item.name.includes("recurs") ? realNamed("Close:") : realNamed(REVERSE) };
    it(`fix passes the good and fails the wrong output on real tips: ${item.name}`, () => {
      assert.deepEqual(item.grade(parseFixOutput(good, item.input.tips)), []);
      assert.ok(item.grade(parseFixOutput(wrong, item.input.tips)).length > 0);
    });
  }

  it("fix accepts the hypothesis opener as the second right tip on real tips", () => {
    const item = withRealTips(must(FIX_CASES[0], "fix"));
    assert.deepEqual(item.grade(parseFixOutput({ fix: "Open with their pain.", tip_name: realNamed(HYPOTHESIS), why: "Notes say so." }, item.input.tips)), []);
  });

  for (const item of WORST_CASES.map(withRealTips)) {
    const goodTip = item.name.includes("send me a mail") ? realNamed(SEND_EMAIL) : realNamed(HAVE_SOLUTION);
    const good = item.name.includes("send me a mail")
      ? { call_id: 32, moment: "Ja klar, schicke ich Ihnen gerne.", persona: "Owner, short on time.", tip_name: goodTip }
      : { call_id: 41, moment: "Okay, dann will ich nicht weiter stören.", persona: "Brandt, a builder.", tip_name: goodTip };
    it(`worst passes the good and fails a wrong tip on real tips: ${item.name}`, () => {
      assert.deepEqual(item.grade(parseWorstOutput(good, item.input)), []);
      assert.ok(item.grade(parseWorstOutput({ ...good, tip_name: realNamed(REVERSE) }, item.input)).length > 0);
    });
  }

  it("coach passes a fix line on the peer-problems tip and fails one on another tip, on real tips", () => {
    const item = withRealTips(must(COACH_CASES[0], "coach"));
    const answer = (tipName: string): unknown => ({ went_well: [], fix: [{ line: "Frag erst, bevor du dein Angebot nennst.", tip_name: tipName }], verdict: null });
    assert.deepEqual(item.grade(parseCoachOutput(answer(realNamed(REVERSE)), item.input.tips, "practice")), []);
    assert.ok(item.grade(parseCoachOutput(answer(realNamed("Close:")), item.input.tips, "practice")).length > 0);
  });

  it("coach passes a name line with no tip and fails one that names a tip, on real tips", () => {
    const item = withRealTips(must(COACH_CASES[1], "coach"));
    const answer = (tipName: string | null): unknown => ({ went_well: [], fix: [{ line: "Du hast Herrn Hartmann falsch genannt.", tip_name: tipName }], verdict: null });
    assert.deepEqual(item.grade(parseCoachOutput(answer(null), item.input.tips, "practice")), []);
    assert.ok(item.grade(parseCoachOutput(answer(realNamed(REVERSE)), item.input.tips, "practice")).length > 0);
  });
});

describe("runJobEval realTips", () => {
  // A call file, so prep's production filter (prepTips) keeps it too.
  const MARKER: Tip = { file: "objections.md", name: "Marker tip that only the swap can bring", score: 3.4, text: "- **How it works:** marker" };
  const OFF_CALL: Tip = { file: "linkedin.md", name: "Off-call marker prep never sees", score: 3.4, text: "- **How it works:** marker" };
  const promptsOf = async (job: Job, realTips: Tip[] | undefined): Promise<string[]> => {
    const prompts: string[] = [];
    const ask: Ask = async (_model, prompt) => {
      prompts.push(prompt);
      return {};
    };
    await runJobEval(job, ask, "model", 1, undefined, realTips);
    return prompts;
  };

  for (const job of ["fix", "worst", "coach", "prep"] as const) {
    it(`${job}: every case's prompt carries the real tips and none of the fixed ones`, async () => {
      const prompts = await promptsOf(job, [MARKER]);
      assert.ok(prompts.length > 0);
      for (const prompt of prompts) {
        assert.ok(prompt.includes(`### ${MARKER.name}`));
        assert.ok(!prompt.includes("### Peer problems first"));
      }
    });

    it(`${job}: without real tips every case's prompt carries the fixed tips`, async () => {
      const prompts = await promptsOf(job, undefined);
      assert.ok(prompts.length > 0);
      for (const prompt of prompts) {
        assert.ok(prompt.includes("### Peer problems first"));
        assert.ok(!prompt.includes(MARKER.name));
      }
    });
  }

  it("prep: real tips pass production's call-file filter, so a linkedin.md tip never reaches the prompt", async () => {
    const prompts = await promptsOf("prep", [MARKER, OFF_CALL]);
    assert.ok(prompts.length > 0);
    for (const prompt of prompts) {
      assert.ok(prompt.includes(`### ${MARKER.name}`));
      assert.ok(!prompt.includes(OFF_CALL.name));
    }
  });

  it("fix: real tips go in unfiltered, as production sends them", async () => {
    for (const prompt of await promptsOf("fix", [MARKER, OFF_CALL])) assert.ok(prompt.includes(`### ${OFF_CALL.name}`));
  });
});

describe("eval tips", () => {
  it("has unique names, because tip_name is matched by name", () => {
    assert.equal(new Set(TIPS.map((item) => item.name)).size, TIPS.length);
    assert.equal(new Set(MEETING_TIPS.map((item) => item.name)).size, MEETING_TIPS.length);
  });
});
