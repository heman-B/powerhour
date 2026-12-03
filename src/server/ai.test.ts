import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { ReviewInput, Tip } from "../shared/types.ts";
import { dayTable, parseReviewOutput as parseReview, reviewPrompt, reviewSchema, runReview } from "./ai.ts";

const CLOSE_TIP: Tip = { file: "cold-calls.md", name: "Close: recap, one story, then propose a date", score: 3.4, text: "- **How it works:** recap, then ask" };

const GOOD = {
  who: "gatekeeper",
  gatekeeper: { name: "Frau Klein", said: "Er ist Donnerstag um neun da." },
  direct_line: null,
  email: null,
  prospect_cares: [],
  objections: [],
  signals: [],
  me_well: [{ line: "Asked for the owner by name", tip_name: null }],
  me_fix: [],
  next_steps: ["Call Thursday 09:00"],
  decision: "callback",
  reason: "The assistant said he is in on Thursday at nine.",
  callback_at: "2026-12-03T09:00:00+01:00",
  meeting_start: null,
  email_draft: null,
  summary: "Reached Frau Klein at reception; owner in Thursday 09:00.",
};

const INPUT: ReviewInput = {
  now: "2026-12-02T09:15:00.000Z", // Wednesday 10:15 in Berlin
  card: { who: "Anna Weber, Geschäftsführerin, Firma Eins", fact: null, reason: null },
  founder: "# The founder\nRoute-planning software for delivery vans.",
  tips: [CLOSE_TIP],
  emailTips: [],
  history: [],
  direction: "out",
  talkSeconds: 64,
  opener: null,
  transcripts: { mic: [{ start: 1, end: 3, text: "Guten Tag, Weber hier." }], note: [], other: null },
};

const parseReviewOutput = (raw: unknown) => parseReview(raw, INPUT.tips);

describe("parseReviewOutput", () => {
  it("keeps a known tip on a me_well/me_fix line in its own spelling, and makes an unknown one null", () => {
    const out = parseReviewOutput({ ...GOOD, me_well: [{ line: "Asked for the meeting", tip_name: "close: recap, one story, then propose a date" }], me_fix: [{ line: "Too fast", tip_name: "Invented" }] });
    assert.deepEqual(out.me_well, [{ line: "Asked for the meeting", tip_name: CLOSE_TIP.name }]);
    assert.deepEqual(out.me_fix, [{ line: "Too fast", tip_name: null }]);
  });

  it("refuses a me_fix line that is a bare string", () => {
    assert.throws(() => parseReviewOutput({ ...GOOD, me_fix: ["Too fast"] }), /me_fix\[0\] must be an object/);
  });

  it("accepts a good answer and stores the time in UTC", () => {
    const out = parseReviewOutput(GOOD);
    assert.equal(out.callback_at, "2026-12-03T08:00:00.000Z");
    assert.equal(out.gatekeeper?.name, "Frau Klein");
  });

  for (const [name, change, why] of [
    ["an unknown decision", { decision: "maybe" }, /decision must be one of/],
    ["callback without a time", { callback_at: null }, /callback needs callback_at/],
    ["a time without an offset", { callback_at: "2026-12-03T09:00:00" }, /with an offset/],
    ["meeting without a start", { decision: "meeting", callback_at: null }, /meeting needs meeting_start/],
    ["email without a draft", { decision: "email", callback_at: null }, /email needs email_draft/],
    ["a meeting with nobody reached", { who: null, decision: "meeting", meeting_start: "2026-12-03T09:00:00+01:00" }, /nobody was reached/],
    ["an empty reason", { reason: " " }, /reason must be/],
    ["a list that is not a list", { signals: "none" }, /signals must be a list/],
    ["a bad who", { who: "receptionist" }, /who must be/],
  ] as const) {
    it(`refuses ${name}`, () => {
      assert.throws(() => parseReviewOutput({ ...GOOD, ...change }), why);
    });
  }

  it("refuses something that is not an object", () => {
    assert.throws(() => parseReviewOutput("ok"), /not an object/);
  });

  it("drops a time or draft that belongs to another decision", () => {
    const out = parseReviewOutput({ ...GOOD, decision: "not_interested", email_draft: "Sehr geehrte …", meeting_start: "2026-12-04T10:00:00+01:00" });
    assert.deepEqual([out.callback_at, out.meeting_start, out.email_draft], [null, null, null]);
  });

  it("reads an empty string as null", () => {
    assert.equal(parseReviewOutput({ ...GOOD, email: "" }).email, null);
  });
});

describe("the prompt", () => {
  it("gives 14 days with German weekday names and the right offset, today first", () => {
    const lines = dayTable(INPUT.now).split("\n");
    assert.equal(lines.length, 14);
    assert.equal(lines[0], "Mittwoch 2026-12-02, UTC offset +01:00 (heute)");
    assert.equal(lines[1], "Donnerstag 2026-12-03, UTC offset +01:00 (morgen)");
  });

  it("switches the offset across the summer-time change", () => {
    const lines = dayTable("2027-03-26T10:00:00.000Z").split("\n");
    assert.equal(lines[0], "Freitag 2027-03-26, UTC offset +01:00 (heute)");
    assert.equal(lines[3], "Montag 2027-03-29, UTC offset +02:00");
  });

  it("says the other side was not recorded when it was not", () => {
    assert.match(reviewPrompt(INPUT), /<other_side>\nNot recorded\./);
    assert.match(reviewPrompt(INPUT), /\[00:01\] Guten Tag, Weber hier\./);
  });

  it("puts the Berlin time of now in the prompt", () => {
    assert.match(reviewPrompt(INPUT), /Now: Mittwoch 2026-12-02 10:15 in Germany/);
  });
});

describe("runReview", () => {
  it("asks with the prompt and schema and checks the answer", async () => {
    const asked: [string, string, object][] = [];
    const out = await runReview(async (model, prompt, schema) => {
      asked.push([model, prompt, schema]);
      return GOOD;
    }, "claude-sonnet-5-5", INPUT);
    assert.equal(out.decision, "callback");
    assert.equal(asked[0]?.[0], "claude-sonnet-5-5");
    assert.equal(asked[0]?.[2], reviewSchema);
  });

  it("throws when the answer fails the check", async () => {
    await assert.rejects(runReview(async () => ({ ...GOOD, decision: "x" }), "m", INPUT), /decision must be one of/);
  });
});
