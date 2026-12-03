import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { ReviewOutput, RoleplaySetup, Segment, Tip, WorstInput } from "../shared/types.ts";
import { coachPrompt, coachSchema, fixPrompt, parseCoachOutput, parseFixOutput, parseWorstOutput, roleplaySystemPrompt, runFix, runWorst } from "./ai-coach.ts";

const tip = (name: string): Tip => ({ file: "t.md", name, score: 3.4, text: "- **How it works:** x\n- **Exact words:** y" });
const REVERSE = tip("Peer problems first: after the yes, say what similar firms find hard");
const MAIL = tip('"Just email me": get them talking');
const TIPS = [REVERSE, MAIL];

const said = (...lines: string[]): Segment[] => lines.map((text, index) => ({ start: index * 4, end: index * 4 + 3, text }));

const REVIEW: ReviewOutput = {
  who: "prospect", gatekeeper: null, direct_line: null, email: null, prospect_cares: [], objections: [], signals: [], me_well: [],
  me_fix: [], next_steps: [], decision: "email", reason: "r", callback_at: null, meeting_start: null, email_draft: "d", summary: "s",
};

const FOUNDER = "# The founder\nMuster Route: route-planning software for delivery vans.";

const WORST_INPUT: WorstInput = {
  founder: FOUNDER,
  tips: TIPS,
  calls: [
    { callId: 7, review: REVIEW, transcripts: { mic: said("Guten Tag, Berger hier."), note: said("Habe sofort aufgegeben."), other: said("Vogel Elektro.") } },
    { callId: 9, review: REVIEW, transcripts: { mic: said("Ja klar, schicke ich Ihnen gerne."), note: [], other: null } },
  ],
};

describe("fix", () => {
  const meFix = ["You pitched before asking a question.", "You let the gatekeeper end the call."];

  it("parseFixOutput accepts a good answer and keeps the tip's own spelling", () => {
    const out = parseFixOutput({ fix: " Ask first. ", tip_name: "PEER PROBLEMS FIRST: after the yes, say what similar firms find hard", why: "Notes 1 and 2." }, TIPS);
    assert.deepEqual(out, { fix: "Ask first.", tip_name: REVERSE.name, why: "Notes 1 and 2." });
  });

  it("parseFixOutput turns an unknown tip_name into null", () => {
    assert.equal(parseFixOutput({ fix: "Ask first.", tip_name: "Invented tip", why: "w" }, TIPS).tip_name, null);
  });

  it("parseFixOutput throws on an empty fix", () => {
    assert.throws(() => parseFixOutput({ fix: " ", tip_name: null, why: "w" }, TIPS), /fix output: fix must be/);
  });

  it("runFix with no me_fix lines throws and never asks", async () => {
    let calls = 0;
    await assert.rejects(runFix(async () => { calls += 1; return {}; }, "m", { founder: FOUNDER, meFix: [], tips: TIPS }), /fix: no me_fix notes/);
    assert.equal(calls, 0);
  });

  it("runFix asks once with the prompt and checks the answer", async () => {
    const asked: string[] = [];
    const out = await runFix(async (_model, prompt) => { asked.push(prompt); return { fix: "Ask first.", tip_name: null, why: "w" }; }, "m", { founder: FOUNDER, meFix, tips: TIPS });
    assert.equal(asked.length, 1);
    assert.equal(asked[0], fixPrompt({ founder: FOUNDER, meFix, tips: TIPS }));
    assert.equal(out.fix, "Ask first.");
  });

  it("fixPrompt holds founder.md, every me_fix line and every tip name", () => {
    const prompt = fixPrompt({ founder: FOUNDER, meFix, tips: TIPS });
    for (const needle of [`<me>\n${FOUNDER}\n</me>`, ...meFix, REVERSE.name, MAIL.name]) assert.ok(prompt.includes(needle), needle);
  });
});

describe("worst", () => {
  const good = { call_id: 7, moment: "Vogel Elektro.", persona: "An owner in a hurry.", tip_name: MAIL.name };

  it("parseWorstOutput accepts a good answer", () => {
    assert.deepEqual(parseWorstOutput(good, WORST_INPUT), good);
  });

  it("parseWorstOutput throws on a call_id that is not among the calls", () => {
    assert.throws(() => parseWorstOutput({ ...good, call_id: 8 }, WORST_INPUT), /call_id 8 is not one of today's calls/);
  });

  it("parseWorstOutput throws on a moment that only the my_note track holds", () => {
    assert.throws(() => parseWorstOutput({ ...good, moment: "Habe sofort aufgegeben." }, WORST_INPUT), /moment is not in call 7's transcript/);
  });

  it("parseWorstOutput throws on a moment from another call's transcript", () => {
    assert.throws(() => parseWorstOutput({ ...good, moment: "Ja klar, schicke ich Ihnen gerne." }, WORST_INPUT), /moment is not in call 7's transcript/);
  });

  it("parseWorstOutput passes a moment from the other track", () => {
    assert.equal(parseWorstOutput({ ...good, moment: "Vogel Elektro." }, WORST_INPUT).moment, "Vogel Elektro.");
  });

  it("parseWorstOutput passes a moment from the mic track of a call whose other side was not recorded", () => {
    assert.equal(parseWorstOutput({ ...good, call_id: 9, moment: "Ja klar, schicke ich Ihnen gerne." }, WORST_INPUT).call_id, 9);
  });

  it("parseWorstOutput passes a moment that differs only in case and spacing", () => {
    const out = parseWorstOutput({ ...good, moment: "  GUTEN  tag, „Berger“ hier. " }, WORST_INPUT);
    assert.equal(out.moment, "GUTEN  tag, „Berger“ hier.");
  });

  it("parseWorstOutput turns an unknown tip into null", () => {
    assert.equal(parseWorstOutput({ ...good, tip_name: "Invented" }, WORST_INPUT).tip_name, null);
  });

  it("runWorst with no calls throws and never asks", async () => {
    let calls = 0;
    await assert.rejects(runWorst(async () => { calls += 1; return {}; }, "m", { founder: FOUNDER, calls: [], tips: TIPS }), /worst: no reviewed conversations/);
    assert.equal(calls, 0);
  });
});

const practice: RoleplaySetup = { mode: "practice", persona: "", situations: [], moment: null, real: null };
const replay: RoleplaySetup = {
  mode: "replay", persona: "p", situations: [], moment: "Wir haben da schon jemanden.",
  real: { mic: [{ start: 0, end: 2, text: "Guten Tag, Berger hier." }], note: [], other: null },
};

describe("roleplaySystemPrompt", () => {

  it("shows founder.md as what the caller sells, unknown to the person played", () => {
    assert.match(roleplaySystemPrompt(practice, FOUNDER), /<me>\n# The founder\nMuster Route.*\n<\/me>\nThat is me and what I sell\. The person you play knows none of it/);
  });

  it("uses the generic persona from founder.md's firms for an empty persona", () => {
    assert.match(roleplaySystemPrompt(practice, FOUNDER), /Who you are: Someone at one of the firms I call \(<me>, "Who gets called"\): for each call pick the firm/);
  });

  it("uses the given persona instead of the generic one", () => {
    const prompt = roleplaySystemPrompt({ ...practice, persona: " Brandt, Bauunternehmer. " }, FOUNDER);
    assert.match(prompt, /Who you are: Brandt, Bauunternehmer\.\n/);
    assert.doesNotMatch(prompt, /Someone at one of the firms/);
  });

  it("holds the real call and the moment in a replay, without the practice's new calls", () => {
    const prompt = roleplaySystemPrompt(replay, FOUNDER);
    assert.match(prompt, /This is a replay of a real call: you are the other person in it\./);
    assert.match(prompt, /<real_call>\n<my_side>\n\[00:00\] Guten Tag, Berger hier\.\n<\/my_side>/);
    assert.match(prompt, /The conversation reached this moment: "Wir haben da schon jemanden\."/);
    assert.doesNotMatch(prompt, /only your firm's name and a greeting|starts? a new call/);
  });

  it("refuses a replay without the real call: our own wiring", () => {
    assert.throws(() => roleplaySystemPrompt({ ...replay, real: null }, FOUNDER), /a replay needs the real call's transcripts/);
  });

  it("opens a practice with a firm-name greeting", () => {
    const prompt = roleplaySystemPrompt(practice, FOUNDER);
    assert.match(prompt, /Your first reply is only your firm's name and a greeting/);
    assert.match(prompt, /When a call ends \(either of us says goodbye, or we agree on a meeting\), my next words start a new call to another firm: pick up the same way, as a new person/);
    assert.doesNotMatch(prompt, /replay of a real call|<real_call>/);
  });

  it("lists every situation and the three standard pushbacks", () => {
    const prompt = roleplaySystemPrompt({ ...practice, situations: ["Wir haben schon jemanden.", "Zu teuer."] }, FOUNDER);
    for (const line of ["Wir haben schon jemanden.", "Zu teuer.", "asks what the call is about", "says they are not interested", "asks for an email instead"]) {
      assert.ok(prompt.includes(`- ${line}`), line);
    }
  });
});

describe("coach", () => {
  it("parseCoachOutput keeps a known tip in its own spelling and turns an unknown one into no tip, keeping the line", () => {
    const out = parseCoachOutput({
      went_well: [{ line: "You asked a question.", tip_name: null }],
      fix: [{ line: "Say less.", tip_name: "peer problems first: after the yes, say what similar firms find hard" }, { line: "Slow down.", tip_name: "Invented" }],
    }, TIPS, "practice");
    assert.deepEqual(out, {
      went_well: [{ line: "You asked a question.", tip_name: null }],
      fix: [{ line: "Say less.", tip_name: REVERSE.name }, { line: "Slow down.", tip_name: null }],
      verdict: null,
    });
  });

  it("parseCoachOutput throws when went_well is not a list or a fix line is empty", () => {
    assert.throws(() => parseCoachOutput({ went_well: "fine", fix: [] }, TIPS, "practice"), /coach output: went_well must be a list/);
    assert.throws(() => parseCoachOutput({ went_well: [], fix: [{ line: " ", tip_name: null }] }, TIPS, "practice"), /coach output: fix\[0\]\.line must be a non-empty string/);
  });

  it("parseCoachOutput keeps a replay's verdict and refuses a replay answer without one", () => {
    const lines = { went_well: [], fix: [] };
    assert.deepEqual(parseCoachOutput({ ...lines, verdict: { better: true, line: " You asked first this time. " } }, TIPS, "replay"), {
      ...lines, verdict: { better: true, line: "You asked first this time." },
    });
    assert.throws(() => parseCoachOutput(lines, TIPS, "replay"), /coach output: verdict must be an object/);
    assert.throws(() => parseCoachOutput({ ...lines, verdict: { better: "yes", line: "x" } }, TIPS, "replay"), /verdict\.better must be true or false/);
    assert.throws(() => parseCoachOutput({ ...lines, verdict: { better: false, line: "" } }, TIPS, "replay"), /verdict\.line must be a non-empty string/);
  });

  it("coachSchema asks for the verdict only after a replay", () => {
    assert.deepEqual((coachSchema("practice") as { required: string[] }).required, ["went_well", "fix"]);
    assert.deepEqual((coachSchema("replay") as { required: string[] }).required, ["went_well", "fix", "verdict"]);
  });

  it("coachPrompt: a replay shows the real call and asks for the verdict; a practice says it can hold several calls", () => {
    const turns = [{ speaker: "me" as const, text: "Guten Tag." }];
    const replayed = coachPrompt(replay, turns, TIPS, FOUNDER);
    assert.match(replayed, /The moment: "Wir haben da schon jemanden\."\nThe real call, as speech-to-text with recognition errors:\n\n<real_call>/);
    assert.match(replayed, /- verdict: better = true when my second try handled the moment better than I did in the real call, judged by the tips/);
    const practised = coachPrompt(practice, turns, TIPS, FOUNDER);
    assert.match(practised, /my next words started a new call with a new person, so the practice can hold several calls/);
    assert.doesNotMatch(practised, /verdict|<real_call>/);
  });

  it("coachPrompt shows the turns as Me and Them", () => {
    const prompt = coachPrompt({ mode: "practice", persona: "", situations: [], moment: null, real: null }, [{ speaker: "me", text: "Guten Tag." }, { speaker: "them", text: "Worum geht's?" }], TIPS, FOUNDER);
    assert.match(prompt, /Me: Guten Tag\.\nThem: Worum geht's\?/);
    assert.ok(prompt.includes(`<me>\n${FOUNDER}\n</me>`));
  });
});
