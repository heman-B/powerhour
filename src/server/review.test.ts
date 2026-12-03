import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import type { BriefOutput, CallbackRow, CompanyRow, Decision, NumberRow, PersonRow, Review, ReviewBody, ReviewChange, ReviewOutput, ReviewRow } from "../shared/types.ts";
import { openDb } from "./db.ts";
import { selectAll, selectOne } from "./picks.ts";
import { applyReview, buildReviewInput, reviewAnswer, storeReview } from "./review.ts";

// Saturday 5 Dec 2026, 11:00 Berlin: outside business days, so an agreed callback has to move.
const NOW = "2026-12-05T10:00:00.000Z";
const SATURDAY_TEN = "2026-12-05T10:00:00+01:00";
const MONDAY_OPENING = "2026-12-07T07:00:00.000Z"; // 08:00 Berlin
const THURSDAY_TEN = "2026-12-03T10:00:00+01:00";
const THURSDAY_TEN_UTC = "2026-12-03T09:00:00.000Z";

function insert(db: DatabaseSync, table: string, values: Record<string, SQLInputValue>): number {
  const columns = Object.keys(values);
  return Number(db.prepare(`INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`).run(...Object.values(values)).lastInsertRowid);
}

const output = (over: Partial<ReviewOutput> = {}): ReviewOutput => ({
  who: "prospect", gatekeeper: null, direct_line: null, email: null, prospect_cares: [], objections: [], signals: [], me_well: [], me_fix: [], next_steps: [],
  decision: "not_interested", reason: "kein Bedarf", callback_at: null, meeting_start: null, email_draft: null, summary: "Kein Bedarf", ...over,
});

interface World {
  db: DatabaseSync;
  company: number;
  person: number;
  number: number;
  call: number;
}

// One firm with Anna Weber on her direct line, and one finished, transcribed conversation with her.
function world(): World {
  const db = openDb(":memory:");
  const company = insert(db, "company", { name: "Firma Eins", import_order: 1 });
  const person = insert(db, "person", { company_id: company, name: "Anna Weber" });
  const number = insert(db, "number", { company_id: company, person_id: person, e164: "+493023125678", kind: "direct" });
  const call = callOf(db, { company_id: company, person_id: person, number_id: number });
  return { db, company, person, number, call };
}

const callOf = (db: DatabaseSync, over: Record<string, SQLInputValue> = {}): number =>
  insert(db, "call", {
    e164: "+493023125678", direction: "out", started_at: "2026-12-04T09:00:00.000Z", answered_at: "2026-12-04T09:00:10.000Z", ended_at: "2026-12-04T09:03:40.000Z",
    result: "talked", transcript_mic: "[]", transcript_note: "[]", ...over,
  });

const one = <T>(db: DatabaseSync, sql: string, ...params: SQLInputValue[]): T => {
  const row = selectOne<T>(db, sql, ...params);
  assert.ok(row !== undefined, sql);
  return { ...row };
};
const companyRow = (w: World): CompanyRow => one<CompanyRow>(w.db, "SELECT * FROM company WHERE id = ?", w.company);
const reviewRow = (w: World, callId = w.call): ReviewRow => one<ReviewRow>(w.db, "SELECT * FROM review WHERE call_id = ?", callId);
const callbacks = (w: World): CallbackRow[] => selectAll<CallbackRow>(w.db, "SELECT * FROM callback ORDER BY id").map((row) => ({ ...row }));
const numbers = (w: World): NumberRow[] => selectAll<NumberRow>(w.db, "SELECT * FROM number ORDER BY id").map((row) => ({ ...row }));
const store = (w: World, over: Partial<ReviewOutput>, callId = w.call): void => storeReview(w.db, callId, output(over), NOW);

describe("storeReview", () => {
  it("stores the model's JSON as given, with the decision, reason and who as columns, status pending", () => {
    const w = world();
    const given = output({ decision: "email", reason: "will Unterlagen", who: "gatekeeper", email_draft: "Guten Tag …", summary: "Mail erwünscht" });
    store(w, given);
    const row = reviewRow(w);
    assert.deepEqual(JSON.parse(row.ai), given);
    assert.deepEqual([row.decision, row.reason, row.who, row.status, row.callback_at, row.change], ["email", "will Unterlagen", "gatekeeper", "pending", null, null]);
  });

  it("blocks the company at once for do_not_call, with the reason and this call, while the review is still pending", () => {
    const w = world();
    store(w, { decision: "do_not_call", reason: "rufen Sie nie wieder an" });
    const company = companyRow(w);
    assert.deepEqual([company.blocked_at, company.blocked_reason, company.blocked_call_id], [NOW, "rufen Sie nie wieder an", w.call]);
    assert.equal(reviewRow(w).status, "pending");
  });

  it("leaves an earlier block (and the call that set it) alone", () => {
    const w = world();
    const earlier = callOf(w.db, { company_id: w.company, started_at: "2026-11-01T09:00:00.000Z" });
    w.db.prepare("UPDATE company SET blocked_at = '2026-11-01T10:00:00.000Z', blocked_reason = 'alt', blocked_call_id = ? WHERE id = ?").run(earlier, w.company);
    store(w, { decision: "do_not_call", reason: "neu" });
    assert.deepEqual([companyRow(w).blocked_reason, companyRow(w).blocked_call_id], ["alt", earlier]);
  });

  it("makes a callback inside calling hours live at once, unchanged, for the call's number and person", () => {
    const w = world();
    store(w, { decision: "callback", callback_at: THURSDAY_TEN, reason: "Donnerstag um zehn" });
    assert.equal(reviewRow(w).callback_at, THURSDAY_TEN_UTC);
    assert.deepEqual(callbacks(w), [
      { id: 1, company_id: w.company, person_id: w.person, number_id: w.number, due_at: THURSDAY_TEN_UTC, kind: "agreed", done_call_id: null },
    ]);
  });

  it("moves a callback agreed for a Saturday to Monday 08:00, in the review and in the callback row", () => {
    const w = world();
    store(w, { decision: "callback", callback_at: SATURDAY_TEN });
    assert.equal(reviewRow(w).callback_at, MONDAY_OPENING);
    assert.deepEqual(callbacks(w).map((row) => row.due_at), [MONDAY_OPENING]);
  });

  it("stores nothing when the review decides on a callback without a time", () => {
    const w = world();
    assert.throws(() => store(w, { decision: "callback", callback_at: null }), /no callback_at/);
    assert.equal(selectAll(w.db, "SELECT * FROM review").length, 0);
    assert.equal(callbacks(w).length, 0);
  });

  it("stores nothing when the callback time is not a date", () => {
    const w = world();
    assert.throws(() => store(w, { decision: "callback", callback_at: "Donnerstag um neun" }), /not a date/);
    assert.equal(selectAll(w.db, "SELECT * FROM review").length, 0);
  });

  it("rolls the whole review back when an effect fails", () => {
    const w = world();
    w.db.exec("CREATE TRIGGER refuse_callbacks BEFORE INSERT ON callback BEGIN SELECT RAISE(ABORT, 'no callbacks today'); END");
    assert.throws(() => store(w, { decision: "callback", callback_at: THURSDAY_TEN }), /no callbacks today/);
    assert.equal(selectAll(w.db, "SELECT * FROM review").length, 0);
  });

  it("learns a direct line as a learned number of the company and the person, normalised to E.164", () => {
    const w = world();
    store(w, { direct_line: "030 23 12 56 54", decision: "email" });
    assert.deepEqual(
      numbers(w).slice(1).map((row) => [row.e164, row.kind, row.company_id, row.person_id]),
      [["+493023125654", "learned", w.company, w.person]],
    );
  });

  it("drops a direct line that is no number, is premium, or is already known", () => {
    const w = world();
    store(w, { direct_line: "die Durchwahl weiß ich nicht", decision: "email" });
    assert.equal(numbers(w).length, 1);
    const premium = callOf(w.db, { company_id: w.company });
    store(w, { direct_line: "0900 1234567", decision: "email" }, premium);
    assert.equal(numbers(w).length, 1);
    const known = callOf(w.db, { company_id: w.company });
    store(w, { direct_line: "+49 30 23125678", decision: "email" }, known);
    assert.deepEqual(numbers(w).map((row) => row.kind), ["direct"]);
  });

  it("sets the person's email when theirs is empty, never over an existing one, and ignores a malformed one", () => {
    const w = world();
    store(w, { email: "anna@example.com", decision: "email" });
    assert.equal(one<PersonRow>(w.db, "SELECT * FROM person").email, "anna@example.com");
    store(w, { email: "anderer@example.com", decision: "email" }, callOf(w.db, { company_id: w.company, person_id: w.person }));
    assert.equal(one<PersonRow>(w.db, "SELECT * FROM person").email, "anna@example.com");

    const other = world();
    store(other, { email: "anna at firma-eins punkt de", decision: "email" });
    assert.equal(one<PersonRow>(other.db, "SELECT * FROM person").email, null);
    other.db.prepare("UPDATE person SET email = '  '").run();
    store(other, { email: " anna@example.com ", decision: "email" }, callOf(other.db, { company_id: other.company, person_id: other.person }));
    assert.equal(one<PersonRow>(other.db, "SELECT * FROM person").email, "anna@example.com");
  });

  it("does nothing to the company for not_interested, email and meeting at review time", () => {
    for (const decision of ["not_interested", "email", "meeting"] as const) {
      const w = world();
      store(w, { decision, meeting_start: decision === "meeting" ? THURSDAY_TEN : null });
      const company = companyRow(w);
      assert.deepEqual([company.blocked_at, company.not_interested_at], [null, null], decision);
      assert.equal(callbacks(w).length, 0, decision);
    }
  });

  it("copes with a call that has no company, person or number: the row is stored, no effect is possible", () => {
    const w = world();
    const unknown = callOf(w.db, { e164: "+496990009403" });
    store(w, { decision: "callback", callback_at: THURSDAY_TEN, direct_line: "030 23125111", email: "x@example.org" }, unknown);
    store(w, { decision: "do_not_call" }, callOf(w.db, { e164: "+496990009404" }));
    assert.equal(selectAll(w.db, "SELECT * FROM review").length, 2);
    assert.equal(callbacks(w).length, 0);
    assert.equal(numbers(w).length, 1);
    assert.equal(companyRow(w).blocked_at, null);
  });

  it("stores a call's review once: a second one for the same call changes nothing", () => {
    const w = world();
    store(w, { decision: "do_not_call", reason: "erste" });
    store(w, { decision: "callback", callback_at: THURSDAY_TEN, reason: "zweite" });
    assert.deepEqual([reviewRow(w).decision, reviewRow(w).reason], ["do_not_call", "erste"]);
    assert.equal(callbacks(w).length, 0);
  });
});

describe("buildReviewInput", () => {
  it("refuses a call that was never answered", () => {
    const w = world();
    const unanswered = callOf(w.db, { answered_at: null });
    assert.throws(() => buildReviewInput(w.db, unanswered, NOW, NO_SOURCES), /never answered/);
  });

  it("refuses a call that is not transcribed", () => {
    const w = world();
    assert.throws(() => buildReviewInput(w.db, callOf(w.db, { transcript_mic: null }), NOW, NO_SOURCES), /not transcribed yet/);
  });
});

const NO_SOURCES = { founder: "", tips: [], emailTips: [] };

describe("approve", () => {
  it("sets the status approved and answers the updated review", () => {
    const w = world();
    store(w, { decision: "email" });
    const answer = applyReview(w.db, w.call, { action: "approve" }, NOW);
    assert.deepEqual([answer?.status, answer?.decision, answer?.callId], ["approved", "email", w.call]);
    assert.equal(reviewRow(w).status, "approved");
    assert.equal(companyRow(w).not_interested_at, null);
  });

  it("marks the company not interested on approving not_interested, and keeps an earlier mark", () => {
    const w = world();
    store(w, { decision: "not_interested" });
    assert.equal(companyRow(w).not_interested_at, null); // nothing before the approval
    applyReview(w.db, w.call, { action: "approve" }, NOW);
    assert.equal(companyRow(w).not_interested_at, NOW);
    applyReview(w.db, w.call, { action: "approve" }, "2026-12-06T10:00:00.000Z");
    assert.equal(companyRow(w).not_interested_at, NOW);
  });

  it("answers null for an unknown call and for a call whose review does not exist yet", () => {
    const w = world();
    assert.equal(applyReview(w.db, 99, { action: "approve" }, NOW), null);
    assert.equal(applyReview(w.db, w.call, { action: "approve" }, NOW), null);
  });
});

describe("change", () => {
  const change = (decision: Decision, reason: string, callbackAt?: string): ReviewBody =>
    callbackAt === undefined ? { action: "change", decision, reason } : { action: "change", decision, reason, callbackAt };

  it("stores the new decision, reason and time, status changed, and the change as JSON; answers the updated review", () => {
    const w = world();
    store(w, { decision: "email", reason: "wollte Mail" });
    const answer = applyReview(w.db, w.call, change("callback", "doch Rückruf", SATURDAY_TEN), "2026-12-05T10:30:00.000Z");
    const row = reviewRow(w);
    assert.deepEqual([row.decision, row.reason, row.callback_at, row.status], ["callback", "doch Rückruf", MONDAY_OPENING, "changed"]);
    const record: ReviewChange = { decision: "callback", callbackAt: MONDAY_OPENING, reason: "doch Rückruf", at: "2026-12-05T10:30:00.000Z" };
    assert.deepEqual(JSON.parse(row.change ?? ""), record);
    assert.deepEqual([answer?.decision, answer?.reason, answer?.callbackAt, answer?.status], ["callback", "doch Rückruf", MONDAY_OPENING, "changed"]);
    assert.equal(JSON.parse(row.ai).decision, "email"); // the model's own answer stays as it was
  });

  it("changes do_not_call to a callback: the block is lifted and the callback row is added", () => {
    const w = world();
    store(w, { decision: "do_not_call", reason: "nie wieder" });
    const answer = applyReview(w.db, w.call, change("callback", "meinte nur heute nicht", THURSDAY_TEN), NOW);
    const company = companyRow(w);
    assert.deepEqual([company.blocked_at, company.blocked_reason, company.blocked_call_id], [null, null, null]);
    assert.deepEqual(callbacks(w).map((row) => [row.due_at, row.kind, row.number_id, row.person_id]), [[THURSDAY_TEN_UTC, "agreed", w.number, w.person]]);
    assert.equal(answer?.blocked, false);
  });

  it("changes a callback to an email: the open callback row this review made is deleted", () => {
    const w = world();
    store(w, { decision: "callback", callback_at: THURSDAY_TEN });
    assert.equal(callbacks(w).length, 1);
    applyReview(w.db, w.call, change("email", "will nur eine Mail"), NOW);
    assert.equal(callbacks(w).length, 0);
    assert.equal(reviewRow(w).callback_at, null);
  });

  it("changes a callback to another time: one callback row, at the new time", () => {
    const w = world();
    store(w, { decision: "callback", callback_at: THURSDAY_TEN });
    applyReview(w.db, w.call, change("callback", "doch später", SATURDAY_TEN), NOW);
    assert.deepEqual(callbacks(w).map((row) => row.due_at), [MONDAY_OPENING]);
  });

  it("leaves a callback row alone that a later call already worked off, and other callbacks of the company", () => {
    const w = world();
    store(w, { decision: "callback", callback_at: THURSDAY_TEN });
    const later = callOf(w.db, { company_id: w.company });
    w.db.prepare("UPDATE callback SET done_call_id = ?").run(later);
    insert(w.db, "callback", { company_id: w.company, number_id: w.number, due_at: "2026-12-10T09:00:00.000Z", kind: "agreed" });
    applyReview(w.db, w.call, change("email", "Mail"), NOW);
    assert.equal(callbacks(w).length, 2);
  });

  it("keeps a block that came from another call when this call's decision changes away from do_not_call", () => {
    const w = world();
    const earlier = callOf(w.db, { company_id: w.company, started_at: "2026-11-01T09:00:00.000Z" });
    w.db.prepare("UPDATE company SET blocked_at = '2026-11-01T10:00:00.000Z', blocked_reason = 'alt', blocked_call_id = ? WHERE id = ?").run(earlier, w.company);
    store(w, { decision: "do_not_call", reason: "wieder" });
    const answer = applyReview(w.db, w.call, change("email", "doch nicht"), NOW);
    assert.deepEqual([companyRow(w).blocked_call_id, companyRow(w).blocked_reason], [earlier, "alt"]);
    assert.equal(answer?.blocked, false); // this call no longer blocks
  });

  it("changes a decision to do_not_call: the company is blocked at once with the new reason", () => {
    const w = world();
    store(w, { decision: "email" });
    const answer = applyReview(w.db, w.call, change("do_not_call", "ruft nie wieder an"), NOW);
    assert.deepEqual([companyRow(w).blocked_at, companyRow(w).blocked_reason, companyRow(w).blocked_call_id], [NOW, "ruft nie wieder an", w.call]);
    assert.equal(answer?.blocked, true);
  });

  it("changes do_not_call to do_not_call with a new reason: still blocked by this call, with the new reason", () => {
    const w = world();
    store(w, { decision: "do_not_call", reason: "alt" });
    applyReview(w.db, w.call, change("do_not_call", "neu"), "2026-12-06T10:00:00.000Z");
    assert.deepEqual([companyRow(w).blocked_reason, companyRow(w).blocked_call_id, companyRow(w).blocked_at], ["neu", w.call, "2026-12-06T10:00:00.000Z"]);
  });

  it("changes a decision to not_interested: the company is marked at once; changing away after an approval clears it", () => {
    const w = world();
    store(w, { decision: "email" });
    applyReview(w.db, w.call, change("not_interested", "kein Interesse"), NOW);
    assert.equal(companyRow(w).not_interested_at, NOW);
    applyReview(w.db, w.call, change("email", "doch Mail"), NOW);
    assert.equal(companyRow(w).not_interested_at, null);

    const approved = world();
    store(approved, { decision: "not_interested" });
    applyReview(approved.db, approved.call, { action: "approve" }, NOW);
    applyReview(approved.db, approved.call, change("callback", "doch Rückruf", THURSDAY_TEN), NOW);
    assert.equal(companyRow(approved).not_interested_at, null);
  });

  it("does not clear a not_interested mark that a pending review never set", () => {
    const w = world();
    w.db.prepare("UPDATE company SET not_interested_at = '2026-11-01T10:00:00.000Z'").run();
    store(w, { decision: "not_interested" });
    applyReview(w.db, w.call, change("email", "Mail"), NOW);
    assert.equal(companyRow(w).not_interested_at, "2026-11-01T10:00:00.000Z");
  });

  it("answers null for an unknown call or one without a review, changing nothing", () => {
    const w = world();
    assert.equal(applyReview(w.db, 99, change("email", "x"), NOW), null);
    assert.equal(applyReview(w.db, w.call, change("do_not_call", "x"), NOW), null);
    assert.equal(companyRow(w).blocked_at, null);
  });

  it("rolls everything back when the new callback time is not a date", () => {
    const w = world();
    store(w, { decision: "do_not_call", reason: "nie" });
    assert.throws(() => applyReview(w.db, w.call, change("callback", "x", "morgen"), NOW), /not a date/);
    assert.equal(companyRow(w).blocked_call_id, w.call);
    assert.equal(reviewRow(w).status, "pending");
  });
});

describe("reviewAnswer", () => {
  it("answers null for an unknown session", () => {
    assert.equal(reviewAnswer(openDb(":memory:"), 7), null);
  });

  it("hands out the worst moment once its job wrote it, null before", () => {
    const w = world();
    const session = insert(w.db, "session", { started_at: "2026-12-04T08:00:00.000Z", icps: '["Handwerk"]', both_sides: 0, state: "{}" });
    assert.equal(reviewAnswer(w.db, session)?.worst, null);
    const worst = { call_id: w.call, moment: "Wir machen das anders.", persona: "a busy owner", tip_name: null };
    w.db.prepare("UPDATE session SET worst = ? WHERE id = ?").run(JSON.stringify(worst), session);
    assert.deepEqual(reviewAnswer(w.db, session)?.worst, worst);
  });

  it("lists the session's conversations in call order and counts every other closed call as a no-answer", () => {
    const w = world();
    const session = insert(w.db, "session", { started_at: "2026-12-04T08:00:00.000Z", icps: '["Handwerk","Steuerberater"]', both_sides: 0, state: "{}", goal_conversations: 6 });
    const elsewhere = insert(w.db, "session", { started_at: "2026-11-04T08:00:00.000Z", icps: '["Handwerk"]', both_sides: 0, state: "{}" });
    const taxCompany = insert(w.db, "company", { name: "Steuer GmbH", import_order: 2 });
    const inSession = (over: Record<string, SQLInputValue>): number =>
      callOf(w.db, { session_id: session, company_id: w.company, person_id: w.person, number_id: w.number, icp: "Handwerk", ...over });
    const first = inSession({ started_at: "2026-12-04T09:00:00.000Z" });
    inSession({ result: "no_answer", transcript_mic: null, transcript_note: null });
    inSession({ result: "voicemail", transcript_mic: null, transcript_note: null });
    inSession({ result: null, transcript_mic: null, transcript_note: null }); // still open: not a closed call
    const second = inSession({ icp: "Steuerberater", company_id: taxCompany, person_id: null, number_id: null, transcript_mic: null, transcript_note: null });
    callOf(w.db, { session_id: elsewhere });
    callOf(w.db, { session_id: session, direction: "in", icp: null });
    store(w, { decision: "do_not_call", reason: "nie wieder", who: "gatekeeper" }, first);
    insert(w.db, "pause", { session_id: session, at: "2026-12-04T09:30:00.000Z", reason: "Kaffee" });
    insert(w.db, "pause", { session_id: elsewhere, at: "2026-11-04T09:30:00.000Z", reason: "andere Session" });
    insert(w.db, "job", { kind: "transcribe", call_id: second, status: "failed", attempts: 4, error: "whisper exploded" });
    insert(w.db, "job", { kind: "review", call_id: first, status: "done" });

    const answer = reviewAnswer(w.db, session);

    assert.equal(answer?.noAnswers, 2);
    assert.deepEqual(answer?.conversations.map((entry) => [entry.callId, entry.status, entry.direction]), [[first, "pending", "out"], [second, null, "out"], [second + 2, null, "in"]]);
    assert.deepEqual(answer?.stats, {
      goal: 6,
      conversations: 3,
      dials: 5, // outbound only: the inbound call is no dial
      pickUpRate: 2 / 5,
      pauses: [{ at: "2026-12-04T09:30:00.000Z", reason: "Kaffee" }],
      blocks: [{ callId: first, company: "Firma Eins" }],
      perIcp: [{ icp: "Handwerk", dials: 4, conversations: 1 }, { icp: "Steuerberater", dials: 1, conversations: 1 }],
    });
  });

  it("fills each conversation's review fields: card who, transcripts, the model's answer, the block, and the newest unfinished job", () => {
    const w = world();
    const session = insert(w.db, "session", { started_at: "2026-12-04T08:00:00.000Z", icps: '["Handwerk"]', both_sides: 0, state: "{}" });
    w.db.prepare("UPDATE call SET session_id = ?, icp = 'Handwerk', note_missing = 1, audio_partial = 1, transcript_mic = ?, transcript_note = '[]', transcript_other = ? WHERE id = ?")
      .run(session, '[{"start":0,"end":1,"text":"Hallo"}]', '[{"start":1,"end":2,"text":"Guten Tag"}]', w.call);
    store(w, { decision: "do_not_call", reason: "nie wieder", gatekeeper: { name: "Frau Meier", said: "Nicht anrufen" } });
    insert(w.db, "job", { kind: "transcribe", call_id: w.call, status: "done" });
    insert(w.db, "job", { kind: "review", call_id: w.call, status: "failed", attempts: 4, error: "offline" });
    const [entry] = reviewAnswer(w.db, session)?.conversations ?? [];
    assert.deepEqual(
      { ...entry, ai: undefined },
      {
        callId: w.call, startedAt: "2026-12-04T09:00:00.000Z", who: "Anna Weber, Firma Eins", e164: "+493023125678", direction: "out", talkSeconds: 210,
        noteMissing: true, audioPartial: true,
        transcripts: { mic: [{ start: 0, end: 1, text: "Hallo" }], note: [], other: [{ start: 1, end: 2, text: "Guten Tag" }] },
        ai: undefined, decision: "do_not_call", reason: "nie wieder", callbackAt: null, status: "pending", blocked: true,
        job: { id: 2, kind: "review", status: "failed", error: "offline" },
        meeting: null,
        brief: null,
      },
    );
    assert.equal(entry?.ai?.gatekeeper?.name, "Frau Meier");
  });

  describe("the card's meeting", () => {
    const meetingOf = (w: World, columns: string): Review["meeting"] | undefined => {
      const session = insert(w.db, "session", { started_at: "2026-12-04T08:00:00.000Z", icps: "[]", both_sides: 0, state: "{}" });
      w.db.prepare("UPDATE call SET session_id = ? WHERE id = ?").run(session, w.call);
      store(w, { decision: "meeting", reason: "Termin", meeting_start: "2026-12-05T09:00:00+01:00" });
      if (columns !== "") w.db.prepare(`UPDATE review SET ${columns} WHERE call_id = ?`).run(w.call);
      return reviewAnswer(w.db, session)?.conversations[0]?.meeting;
    };

    it("is null while no slot is held and no invite is sent", () => {
      assert.equal(meetingOf(world(), ""), null);
    });

    it("shows the held slot with no invite sent", () => {
      assert.deepEqual(meetingOf(world(), "reservation_uid = 'res-1', meeting_start = '2026-12-05T08:00:00.000Z'"), {
        start: "2026-12-05T08:00:00.000Z", inviteSentAt: null, held: true,
      });
    });

    it("shows when the invite went out, also for a slot that was never held", () => {
      assert.deepEqual(meetingOf(world(), "reservation_uid = 'res-1', meeting_start = '2026-12-05T08:00:00.000Z', invite_sent_at = '2026-12-04T10:00:00.000Z'"), {
        start: "2026-12-05T08:00:00.000Z", inviteSentAt: "2026-12-04T10:00:00.000Z", held: true,
      });
      assert.deepEqual(meetingOf(world(), "meeting_start = '2026-12-06T08:00:00.000Z', invite_sent_at = '2026-12-04T10:00:00.000Z'"), {
        start: "2026-12-06T08:00:00.000Z", inviteSentAt: "2026-12-04T10:00:00.000Z", held: false,
      });
    });
  });

  describe("the card's brief", () => {
    const BRIEF: BriefOutput = {
      goal: "They agree to a next step, and its date is set in the meeting.",
      opening: { words: "Guten Tag, schön, dass wir uns sehen.", tip_name: "Meeting opener: restate" },
      questions: [{ words: "Was kostet Sie das heute?", tip_name: "Look behind the first answer" }],
      facts_used: [{ field: "prospect_cares", quote: "Anrufe auf der Baustelle" }],
    };
    const briefOf = (w: World, stored: string | null): Review["brief"] | undefined => {
      const session = insert(w.db, "session", { started_at: "2026-12-04T08:00:00.000Z", icps: "[]", both_sides: 0, state: "{}" });
      w.db.prepare("UPDATE call SET session_id = ? WHERE id = ?").run(session, w.call);
      store(w, { decision: "meeting", reason: "Termin", meeting_start: "2026-12-05T09:00:00+01:00" });
      w.db.prepare("UPDATE review SET brief = ? WHERE call_id = ?").run(stored, w.call);
      return reviewAnswer(w.db, session)?.conversations[0]?.brief;
    };

    it("is null while the brief job has stored nothing", () => {
      assert.equal(briefOf(world(), null), null);
    });

    it("shows the stored brief, parsed", () => {
      assert.deepEqual(briefOf(world(), JSON.stringify(BRIEF)), BRIEF);
    });
  });

  it("shows no job once every job of the call is done, and null transcripts until transcribed", () => {
    const w = world();
    const session = insert(w.db, "session", { started_at: "2026-12-04T08:00:00.000Z", icps: "[]", both_sides: 0, state: "{}" });
    w.db.prepare("UPDATE call SET session_id = ?, transcript_mic = NULL, transcript_note = NULL WHERE id = ?").run(session, w.call);
    insert(w.db, "job", { kind: "transcribe", call_id: w.call, status: "done" });
    const [entry] = reviewAnswer(w.db, session)?.conversations ?? [];
    assert.deepEqual([entry?.job, entry?.transcripts, entry?.ai, entry?.decision, entry?.status], [null, null, null, null, null]);
  });

  it("answers a pick-up rate of null with no dials", () => {
    const w = world();
    const session = insert(w.db, "session", { started_at: "2026-12-04T08:00:00.000Z", icps: "[]", both_sides: 0, state: "{}" });
    assert.deepEqual([reviewAnswer(w.db, session)?.stats.pickUpRate, reviewAnswer(w.db, session)?.stats.goal], [null, null]);
  });
});
