import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import type { BriefInput, BriefOutput, JobRow, ReviewOutput, Tip } from "../shared/types.ts";
import { buildBriefInput } from "./brief.ts";
import type { Calcom } from "./calcom.ts";
import { openDb } from "./db.ts";
import { createJobHandlers, enqueueJob, runNextJob } from "./jobs.ts";
import type { JobHandlers } from "./jobs.ts";
import { readMeetingTips } from "./knowledge.ts";
import { selectOne } from "./picks.ts";

const T0 = "2026-12-02T09:00:00.000Z";
const TIPS_FOLDER = join(import.meta.dirname, "fixtures", "tips");
const LIBRARY = "# ICP library\n\n### ICP Handwerk: Betriebe mit 5 bis 30 Leuten\nWhat I offer: a 20-minute look at one day of tours.\n\n## Countries\n| DE |\n";

function insert(db: DatabaseSync, table: string, values: Record<string, SQLInputValue>): number {
  const columns = Object.keys(values);
  return Number(db.prepare(`INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`).run(...Object.values(values)).lastInsertRowid);
}

const reviewOutput = (over: Partial<ReviewOutput> = {}): ReviewOutput => ({
  who: "prospect", gatekeeper: null, direct_line: null, email: null, prospect_cares: ["Anrufe auf der Baustelle"], objections: [], signals: [], me_well: [], me_fix: [],
  next_steps: ["Termin Donnerstag"], decision: "meeting", reason: "Termin", callback_at: null, meeting_start: "2026-12-03T09:00:00+01:00", email_draft: null,
  summary: "Termin Donnerstag", ...over,
});

const MEETING_TIP: Tip = { file: "discovery.md", name: "Meeting opener: restate", score: 3.9, text: "- **Tags:** meeting\n- **How it works:** Say why you are there." };
const PHONE_TIP: Tip = { file: "openers.md", name: "Permission opener", score: 3.4, text: "- **Tags:** phone\n- **How it works:** Ask first." };

const BRIEF: BriefOutput = {
  goal: "They agree to a next step, and its date is set in the meeting.",
  opening: { words: "Guten Tag, schön, dass wir uns sehen.", tip_name: MEETING_TIP.name },
  questions: [
    { words: "Was kostet Sie das heute?", tip_name: MEETING_TIP.name },
    { words: "Wer entscheidet noch mit?", tip_name: MEETING_TIP.name },
    { words: "Was wäre ein gutes Ergebnis?", tip_name: MEETING_TIP.name },
  ],
  facts_used: [{ field: "prospect_cares", quote: "Anrufe auf der Baustelle" }],
};

interface World {
  db: DatabaseSync;
  company: number;
  callId: number; // the call that booked the meeting
}

const callAt = (db: DatabaseSync, company: number, startedAt: string, summary: string): number => {
  const callId = insert(db, "call", {
    e164: "+493023125678", direction: "out", started_at: startedAt, answered_at: startedAt, ended_at: startedAt, result: "talked", company_id: company, icp: "Handwerk",
    transcript_mic: "[]", transcript_note: "[]",
  });
  const ai = reviewOutput({ summary, decision: "email", meeting_start: null });
  insert(db, "review", { call_id: callId, ai: JSON.stringify(ai), decision: ai.decision, reason: ai.reason });
  return callId;
};

// A firm with two earlier reviewed calls (the newest of them 12-01) and the call on 12-02 that booked the meeting.
function world(): World {
  const db = openDb(":memory:");
  const company = insert(db, "company", { name: "Firma Eins", import_order: 1, ad_title: "Elektriker (m/w/d)", city: "Chemnitz" });
  insert(db, "person", { company_id: company, name: "Anna Weber", role: "Geschäftsführerin" });
  insert(db, "number", { company_id: company, e164: "+493023125678", kind: "switchboard" });
  callAt(db, company, "2026-11-28T09:00:00.000Z", "Erster Anruf: Empfang");
  callAt(db, company, "2026-12-01T09:00:00.000Z", "Zweiter Anruf: Rückruf vereinbart");
  const callId = callAt(db, company, "2026-12-02T09:00:00.000Z", "Dritter Anruf: Termin");
  db.prepare("UPDATE review SET ai = ?, decision = 'meeting' WHERE call_id = ?").run(JSON.stringify(reviewOutput({ summary: "Dritter Anruf: Termin" })), callId);
  return { db, company, callId };
}

const noCalcom: Calcom = { http: async () => Promise.reject(new Error("these tests never call cal.com")), apiKey: undefined, eventTypeId: () => null };

function handlersFor(db: DatabaseSync, brief: (input: BriefInput) => Promise<BriefOutput>, meetingTips: () => Tip[] = () => [MEETING_TIP]): JobHandlers {
  const unused = (name: string) => async (): Promise<never> => Promise.reject(new Error(`${name} is not run here`));
  return createJobHandlers({
    db, now: () => T0, audioDir: "unused", whisper: unused("whisper"), whisperModel: "unused", calcom: noCalcom,
    review: unused("review"), fix: unused("fix"), worst: unused("worst"), prep: unused("prep"),
    tips: () => [PHONE_TIP], icpLibrary: () => LIBRARY, founder: () => "", emailTips: () => [], brief, meetingTips,
  });
}

const briefOf = (db: DatabaseSync, callId: number): string | null => selectOne<{ brief: string | null }>(db, "SELECT brief FROM review WHERE call_id = ?", callId)?.brief ?? null;

describe("buildBriefInput", () => {
  const sources = { tips: [MEETING_TIP], library: LIBRARY, founder: "# The founder\nSells route-planning software." };

  it("reads the firm like prep does, the call's own review and the tips it was given", () => {
    const { db, callId } = world();
    const input = buildBriefInput(db, callId, sources);
    assert.equal(input.icp, "### ICP Handwerk: Betriebe mit 5 bis 30 Leuten\nWhat I offer: a 20-minute look at one day of tours.");
    assert.equal(input.record.company, "Firma Eins");
    assert.equal(input.record.ad_title, "Elektriker (m/w/d)");
    assert.equal(input.record.person_name, "Anna Weber");
    assert.deepEqual(input.review, reviewOutput({ summary: "Dritter Anruf: Termin" }));
    assert.deepEqual(input.tips, [MEETING_TIP]);
    assert.equal(input.founder, "# The founder\nSells route-planning software.");
  });

  it("reads the ICP section of the name the call was dialled under, and none for a call with no ICP", () => {
    const { db, callId } = world();
    const library = "### ICP Handwerk\nWir bieten A.\n\n### ICP Steuer\nWir bieten B.\n";
    db.prepare("UPDATE call SET icp = 'Steuer' WHERE id = ?").run(callId);
    assert.equal(buildBriefInput(db, callId, { ...sources, library }).icp, "### ICP Steuer\nWir bieten B.");
    db.prepare("UPDATE call SET icp = NULL WHERE id = ?").run(callId);
    assert.equal(buildBriefInput(db, callId, { ...sources, library }).icp, null);
  });

  it("leaves this call's own history line out and keeps the firm's earlier calls, newest first", () => {
    const { db, callId } = world();
    assert.deepEqual(buildBriefInput(db, callId, sources).history, ["Zweiter Anruf: Rückruf vereinbart", "Erster Anruf: Empfang"]);
  });

  it("keeps five earlier calls when six are reviewed: this call's own line takes no place", () => {
    const { db, company, callId } = world();
    for (const day of ["25", "26", "27"]) callAt(db, company, `2026-11-${day}T09:00:00.000Z`, `Früher ${day}`);
    assert.deepEqual(buildBriefInput(db, callId, sources).history, [
      "Zweiter Anruf: Rückruf vereinbart", "Erster Anruf: Empfang", "Früher 27", "Früher 26", "Früher 25",
    ]);
  });

  it("keeps all five earlier calls when this call is older than the five newest and so is not in the history at all", () => {
    const { db, company, callId } = world();
    for (const day of ["03", "04", "05", "06", "07"]) callAt(db, company, `2026-12-${day}T09:00:00.000Z`, `Später ${day}`);
    assert.deepEqual(buildBriefInput(db, callId, sources).history, ["Später 07", "Später 06", "Später 05", "Später 04", "Später 03"]);
  });

  it("drops only its own line when a later call exists", () => {
    const { db, company, callId } = world();
    callAt(db, company, "2026-12-04T09:00:00.000Z", "Später 04");
    assert.deepEqual(buildBriefInput(db, callId, sources).history, ["Später 04", "Zweiter Anruf: Rückruf vereinbart", "Erster Anruf: Empfang"]);
  });

  it("has an empty history for a firm whose only reviewed call is this one", () => {
    const db = openDb(":memory:");
    const company = insert(db, "company", { name: "Firma Zwei", import_order: 1 });
    assert.deepEqual(buildBriefInput(db, callAt(db, company, "2026-12-02T09:00:00.000Z", "Einziger"), sources).history, []);
  });

  it("fails loudly for a call with no company, a call that is not there, and a call with no review", () => {
    const { db } = world();
    const noCompany = insert(db, "call", { e164: "+493023125678", direction: "in", started_at: T0, result: "talked" });
    insert(db, "review", { call_id: noCompany, ai: JSON.stringify(reviewOutput()), decision: "meeting", reason: "Termin" });
    assert.throws(() => buildBriefInput(db, noCompany, sources), /has no company/);
    assert.throws(() => buildBriefInput(db, 999, sources), /call 999 not found/);
    const unreviewed = insert(db, "call", { e164: "+493023125678", direction: "out", started_at: T0, result: "talked", company_id: 1 });
    assert.throws(() => buildBriefInput(db, unreviewed, sources), /has no review/);
  });
});

describe("the brief job", () => {
  it("asks once with the built input and stores the parsed answer on the review", async () => {
    const { db, callId } = world();
    const inputs: BriefInput[] = [];
    await handlersFor(db, async (input) => (inputs.push(input), BRIEF)).brief(callId);
    assert.equal(inputs.length, 1);
    assert.deepEqual(inputs[0]?.history, ["Zweiter Anruf: Rückruf vereinbart", "Erster Anruf: Empfang"]);
    assert.deepEqual(JSON.parse(briefOf(db, callId) ?? "null"), BRIEF);
  });

  it("does not ask again when a brief is stored already: a rerun after a crash", async () => {
    const { db, callId } = world();
    let asked = 0;
    const handlers = handlersFor(db, async () => (asked += 1, BRIEF));
    await handlers.brief(callId);
    await handlers.brief(callId);
    assert.equal(asked, 1);
  });

  it("hands the model the meeting tips and not the phone tips", async () => {
    const { db, callId } = world();
    const inputs: BriefInput[] = [];
    await handlersFor(db, async (input) => (inputs.push(input), BRIEF), () => readMeetingTips(TIPS_FOLDER)).brief(callId);
    const tips = inputs[0]?.tips ?? [];
    assert.equal(tips.length, 6);
    assert.ok(tips.every((tip) => tip.file === "discovery.md"));
    assert.ok(!tips.some((tip) => tip.name === PHONE_TIP.name));
  });

  it("fails with the error of the ask and stores nothing; the queue retries it on its 1-minute step", async () => {
    const { db, callId } = world();
    enqueueJob(db, "brief", callId, T0);
    const handlers = handlersFor(db, async () => Promise.reject(new Error("brief output: 2 questions, not 3 to 5")));
    assert.equal(await runNextJob(db, handlers, () => T0), true);
    const row = selectOne<JobRow>(db, "SELECT * FROM job");
    assert.deepEqual([row?.kind, row?.status, row?.attempts, row?.next_at, row?.error], ["brief", "queued", 1, "2026-12-02T09:01:00.000Z", "brief output: 2 questions, not 3 to 5"]);
    assert.equal(briefOf(db, callId), null);
  });

  it("the queue runs a brief job through the handler with the call id", async () => {
    const { db, callId } = world();
    enqueueJob(db, "brief", callId, T0);
    await runNextJob(db, handlersFor(db, async () => BRIEF), () => T0);
    assert.equal(selectOne<JobRow>(db, "SELECT * FROM job")?.status, "done");
    assert.notEqual(briefOf(db, callId), null);
  });

  it("fails loudly when the call has no company", async () => {
    const { db } = world();
    const noCompany = insert(db, "call", { e164: "+493023125678", direction: "in", started_at: T0, result: "talked" });
    insert(db, "review", { call_id: noCompany, ai: JSON.stringify(reviewOutput()), decision: "meeting", reason: "Termin" });
    await assert.rejects(handlersFor(db, async () => BRIEF).brief(noCompany), /has no company/);
    assert.equal(briefOf(db, noCompany), null);
  });
});
