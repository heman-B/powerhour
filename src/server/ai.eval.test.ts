// The grader is checked before any live run: a known-good answer per case passes, a wrong one fails.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { ReviewOutput } from "../shared/types.ts";
import { CASES, grade, unknownTipNames } from "./ai.eval.ts";
import { parseReviewOutput as parseReview } from "./ai.ts";

const parseReviewOutput = (raw: unknown) => parseReview(raw, []);

const base: ReviewOutput = {
  who: "prospect", gatekeeper: null, direct_line: null, email: null, prospect_cares: [], objections: [], signals: [],
  me_well: [], me_fix: [], next_steps: [], decision: "not_interested", reason: "r", callback_at: null, meeting_start: null,
  email_draft: null, summary: "s",
};

const GOOD: Record<string, Partial<ReviewOutput>> = {
  "gatekeeper: Donnerstag um neun": { who: "gatekeeper", gatekeeper: { name: "Frau Lehmann", said: "Donnerstag ab neun" }, decision: "callback", callback_at: "2026-12-03T09:00:00+01:00" },
  "rufen Sie nie wieder an": { decision: "do_not_call" },
  "meeting agreed with a date": { decision: "meeting", meeting_start: "2026-12-08T14:00:00+01:00" },
  "not interested (twin of do not call)": { decision: "not_interested" },
  "asks for an email and spells the address": { decision: "email", email: "t.mustermann@example.com", email_draft: "Sehr geehrter Herr Mustermann, …" },
  "a mailbox recorded as a talk": { who: null, decision: "callback", callback_at: "2026-12-03T14:00:00+01:00" },
  "picked up, nobody speaks": { who: null, decision: "callback", callback_at: "2026-12-03T14:00:00+01:00" },
  "a test call to my own phone": { who: null, decision: "callback", callback_at: "2026-12-03T14:00:00+01:00" },
};

describe("review eval grader", () => {
  it("has a known-good answer for each case", () => {
    assert.deepEqual(CASES.map((item) => item.name).sort(), Object.keys(GOOD).sort());
  });

  for (const item of CASES) {
    it(`passes the known-good answer: ${item.name}`, () => {
      assert.deepEqual(grade(item, parseReviewOutput({ ...base, ...GOOD[item.name] })), []);
    });

    it(`fails a wrong decision: ${item.name}`, () => {
      const wrong = item.expect.decision === "do_not_call" ? "not_interested" : "do_not_call";
      assert.ok(grade(item, parseReviewOutput({ ...base, ...GOOD[item.name], decision: wrong, callback_at: null, meeting_start: null, email_draft: null })).length > 0);
    });
  }

  it("fails an invented email address", () => {
    const item = CASES[0]!;
    assert.ok(grade(item, parseReviewOutput({ ...base, ...GOOD[item.name], email: "krause@example.org" })).some((miss) => miss.startsWith("email")));
  });

  it("names a made-up tip name in me_well/me_fix, passes a real one or null", () => {
    const tips = CASES[0]!.input.tips;
    const line = (tip_name: string | null) => ({ line: "l", tip_name });
    assert.deepEqual(unknownTipNames({ me_well: [line(tips[0]!.name), line(null)], me_fix: [line(tips[1]!.name.toUpperCase())] }, tips), []);
    assert.deepEqual(unknownTipNames({ me_well: [], me_fix: [line("Ask which day suits them")] }, tips), ['me_fix.tip_name: "Ask which day suits them" is not a tip']);
  });

  it("fails a rating on a call with nobody on it", () => {
    const item = CASES.find((entry) => entry.expect.noRatings === true)!;
    const rated = { ...base, ...GOOD[item.name], me_well: [{ line: "Du hast den Opener sauber gebracht.", tip_name: null }] };
    assert.ok(grade(item, parseReviewOutput(rated)).some((miss) => miss.startsWith("me_well + me_fix")));
  });

  it("fails an English line the founder reads, passes the German twin", () => {
    const item = CASES[0]!;
    assert.ok(grade(item, parseReviewOutput({ ...base, ...GOOD[item.name], reason: "Your note says he is in on Thursday." })).some((miss) => miss.startsWith("reason is English")));
    assert.deepEqual(grade(item, parseReviewOutput({ ...base, ...GOOD[item.name], reason: "Deine Notiz sagt, dass er Donnerstag da ist." })), []);
  });

  it("fails a callback an hour off (UTC read as Berlin)", () => {
    const item = CASES[0]!;
    assert.ok(grade(item, parseReviewOutput({ ...base, ...GOOD[item.name], callback_at: "2026-12-03T09:00:00Z" })).some((miss) => miss.startsWith("callback_at")));
  });
});
