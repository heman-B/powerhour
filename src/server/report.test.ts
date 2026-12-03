import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import type { ReportWriteBody, Tip, TippedLine } from "../shared/types.ts";
import { addDays } from "./days.ts";
import { openDb } from "./db.ts";
import { saveCurrentOpener } from "./prep.ts";
import {
  LINE_NAMES, MAX_GAP_LINES, OPENER_MARK_MS, RANK_MIN_DIALS, SPAM_BASELINE_DAYS, SPAM_FRACTION, TONE_DAYS, WEAK_WEEKS, WHERE_MIN_DAYS, icpLine, openerLine, rankGroups, reportAnswer, sizeBand, spamDays, wilsonLow,
  writeReportResult,
} from "./report.ts";
import type { MicTone } from "./report.ts";

const NOW = "2026-12-04T09:00:00.000Z"; // Friday 10:00 Berlin: the window is 2026-11-28 .. 2026-12-04
const NO_AUDIO: MicTone = async () => null;
const tip = (file: string, name: string): Tip => ({ file, name, score: 3.4, text: "- **How it works:** Ask first." });
const TIPS = [tip("openers.md", "Opener A"), tip("openers.md", "Opener B"), tip("objections.md", "Zu teuer")];

function insert(db: DatabaseSync, table: string, values: Record<string, SQLInputValue>): number {
  const columns = Object.keys(values);
  return Number(db.prepare(`INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`).run(...Object.values(values)).lastInsertRowid);
}

const plusMs = (iso: string, ms: number): string => new Date(Date.parse(iso) + ms).toISOString();

interface Dial {
  startedAt: string;
  result: string | null;
  talkMs?: number; // answered 5 s after the start, ended talkMs later
  session?: number | null;
  icp?: string;
  daypart?: string;
  opener?: string | null;
  person?: number | null;
  company?: number | null;
  direction?: "out" | "in";
  mic?: string | null;
  review?: { who: string | null; decision: string; objections?: { said: string; my_answer: string }[]; meFix?: TippedLine[] };
}

function dial(db: DatabaseSync, over: Dial): number {
  const answeredAt = over.talkMs === undefined ? null : plusMs(over.startedAt, 5000);
  const callId = insert(db, "call", {
    session_id: over.session ?? null,
    e164: "+493023125678",
    icp: over.icp ?? "Handwerk",
    direction: over.direction ?? "out",
    started_at: over.startedAt,
    answered_at: answeredAt,
    ended_at: answeredAt === null ? null : plusMs(answeredAt, over.talkMs as number),
    result: over.result,
    daypart: over.daypart ?? "early",
    opener: over.opener ?? null,
    person_id: over.person ?? null,
    company_id: over.company ?? null,
    transcript_mic: over.mic ?? null,
  });
  if (over.review !== undefined) {
    insert(db, "review", { call_id: callId, ai: JSON.stringify({ objections: over.review.objections ?? [], me_fix: over.review.meFix ?? [] }), decision: over.review.decision, reason: "r", who: over.review.who });
  }
  return callId;
}

const segments = (...ends: number[]): string => JSON.stringify(ends.map((end) => ({ start: end - 1, end, text: "x" })));

// A week of 6 closed dials (and three that must not count) over two ICPs, three dayparts, three roles and three openers, plus two earlier days that only feed the spam baseline.
function seededWeek(): { db: DatabaseSync; sessions: number[]; calls: Record<string, number> } {
  const db = openDb(":memory:");
  const handwerk = insert(db, "company", { import_order: 1 });
  const tax = insert(db, "company", { import_order: 2 });
  const owner = insert(db, "person", { company_id: handwerk, name: "Anna", role: "Geschäftsführer" });
  const office = insert(db, "person", { company_id: handwerk, name: "Berta", role: "Büroleitung" });
  const noRole = insert(db, "person", { company_id: tax, name: "Carl" });
  const session = (startedAt: string): number => insert(db, "session", { started_at: startedAt, ended_at: plusMs(startedAt, 3_600_000), icps: "[]", both_sides: 0, state: "{}" });
  const sessions = [session("2026-12-01T07:00:00.000Z"), session("2026-12-02T10:00:00.000Z"), session("2026-12-03T14:00:00.000Z")];

  for (const date of ["2026-11-24", "2026-11-27"]) {
    for (const result of ["talked", "talked", "no_answer", "no_answer"]) dial(db, { startedAt: `${date}T09:00:00.000Z`, result, talkMs: result === "talked" ? 60_000 : undefined });
  }

  const calls = {
    meeting: dial(db, {
      startedAt: "2026-12-01T07:05:00.000Z", result: "talked", talkMs: 31_000, session: sessions[0] as number, daypart: "early", opener: "Opener A", person: owner, mic: segments(2, 5),
      review: { who: "prospect", decision: "meeting", objections: [{ said: "Kein Interesse", my_answer: "Darf ich eine Frage stellen?" }] },
    }),
    exactly30: dial(db, {
      startedAt: "2026-12-01T07:20:00.000Z", result: "talked", talkMs: 30_000, session: sessions[0] as number, daypart: "early", opener: "Opener A", person: office, mic: segments(3),
      review: { who: "gatekeeper", decision: "email" },
    }),
    past30_1: dial(db, {
      startedAt: "2026-12-02T10:30:00.000Z", result: "talked", talkMs: 30_100, session: sessions[1] as number, daypart: "midday", opener: "Opener B", person: owner, mic: segments(4),
      review: { who: "both", decision: "do_not_call", objections: [{ said: "Schicken Sie mir eine Mail", my_answer: "Gern, nach einer Frage" }] },
    }),
    noAnswer: dial(db, { startedAt: "2026-12-02T10:40:00.000Z", result: "no_answer", session: sessions[1] as number, daypart: "midday", opener: "Opener B", person: owner }),
    voicemail: dial(db, { startedAt: "2026-12-03T14:05:00.000Z", result: "voicemail", talkMs: 40_000, session: sessions[2] as number, icp: "Steuerberater", daypart: "late" }),
    short: dial(db, {
      startedAt: "2026-12-03T14:20:00.000Z", result: "talked", talkMs: 5000, session: sessions[2] as number, icp: "Steuerberater", daypart: "late", opener: "Opener A", person: noRole, mic: segments(1),
      review: { who: "prospect", decision: "not_interested" },
    }),
    inbound: dial(db, { startedAt: "2026-12-02T11:00:00.000Z", result: "talked", talkMs: 60_000, direction: "in", review: { who: "prospect", decision: "meeting" } }),
    open: dial(db, { startedAt: "2026-12-03T14:30:00.000Z", result: null, session: sessions[2] as number, daypart: "late" }),
  };
  return { db, sessions, calls };
}

const counts = (dials: number, answered: number, pastMark: number, conversations: number, meetings: number, doNotCall: number) => ({ dials, answered, pastMark, conversations, meetings, doNotCall });

interface Heard {
  decision: string;
  objections: { said: string; my_answer: string }[];
  startedAt?: string;
}

// One answered outbound call per entry, in this order, inside the window (unless startedAt says otherwise).
async function objectionsHeard(...calls: Heard[]) {
  const db = openDb(":memory:");
  calls.forEach((heard, index) => {
    dial(db, { startedAt: heard.startedAt ?? plusMs("2026-12-03T10:00:00.000Z", index * 60_000), result: "talked", talkMs: 60_000, review: { who: "prospect", decision: heard.decision, objections: heard.objections } });
  });
  return (await reportAnswer(db, NOW, "week", NO_AUDIO, TIPS)).objections;
}

const KEIN = { said: "Kein Interesse", my_answer: "Darf ich eine Frage stellen?" };

describe("report objections grouped", () => {
  it("shows one row with times 6 for the same objection and answer heard in six calls", async () => {
    const heard: Heard = { decision: "email", objections: [KEIN] };
    assert.deepEqual(await objectionsHeard(heard, heard, heard, heard, heard, heard), [{ said: KEIN.said, myAnswer: KEIN.my_answer, times: 6, meetings: 0 }]);
  });

  it("folds case, extra spaces, a closing . ! ? … and quote marks into one row, shown in the first wording heard", async () => {
    const variants = ["kein interesse", "  Kein   Interesse ", "Kein Interesse.", "„Kein Interesse.“", "\"Kein Interesse\"", "Kein Interesse!?…", "Kein Interesse ."];
    const rows = await objectionsHeard(
      { decision: "email", objections: [KEIN] },
      ...variants.map((said): Heard => ({ decision: "email", objections: [{ said, my_answer: KEIN.my_answer.toUpperCase().replace("?", " ?") }] })),
    );
    assert.equal(rows.length, 1);
    assert.deepEqual(rows[0], { said: KEIN.said, myAnswer: KEIN.my_answer, times: variants.length + 1, meetings: 0 });
  });

  it("does not fold away words or punctuation inside the sentence", async () => {
    const rows = await objectionsHeard({ decision: "email", objections: [KEIN, { said: "Kein. Interesse", my_answer: KEIN.my_answer }, { said: "Kein Interesse mehr", my_answer: KEIN.my_answer }] });
    assert.equal(rows.length, 3);
  });

  it("shows the same objection with two different answers as two rows", async () => {
    const rows = await objectionsHeard({ decision: "email", objections: [KEIN, { said: KEIN.said, my_answer: "Verstehe, danke." }] }, { decision: "email", objections: [KEIN] });
    assert.deepEqual(rows.map((row) => [row.said, row.myAnswer, row.times]), [[KEIN.said, KEIN.my_answer, 2], [KEIN.said, "Verstehe, danke.", 1]]);
  });

  it("counts meetings per call by the call's decision", async () => {
    const rows = await objectionsHeard(
      { decision: "meeting", objections: [KEIN] },
      { decision: "callback", objections: [KEIN] },
      { decision: "meeting", objections: [KEIN] },
    );
    assert.deepEqual(rows, [{ said: KEIN.said, myAnswer: KEIN.my_answer, times: 3, meetings: 2 }]);
  });

  it("counts a pair said twice in one call once", async () => {
    const rows = await objectionsHeard({ decision: "meeting", objections: [KEIN, { ...KEIN, said: "kein interesse." }] });
    assert.deepEqual(rows, [{ said: KEIN.said, myAnswer: KEIN.my_answer, times: 1, meetings: 1 }]);
  });

  it("lists the rows in the order first heard", async () => {
    const other = { said: "Zu teuer", my_answer: "Was kostet Sie das Suchen?" };
    const rows = await objectionsHeard({ decision: "email", objections: [other] }, { decision: "email", objections: [KEIN] }, { decision: "email", objections: [other] });
    assert.deepEqual(rows.map((row) => row.said), ["Zu teuer", KEIN.said]);
  });

  it("leaves out an objection heard before the window", async () => {
    assert.deepEqual(await objectionsHeard({ decision: "meeting", objections: [KEIN], startedAt: "2026-11-20T10:00:00.000Z" }), []);
  });

  it("is an empty list when the reviews heard no objection", async () => {
    assert.deepEqual(await objectionsHeard({ decision: "meeting", objections: [] }, { decision: "email", objections: [] }), []);
  });
});

describe("report numbers on a seeded week", () => {
  it("counts dials, answered, past the mark, conversations, meetings and do-not-calls in total, leaving out inbound and open calls", async () => {
    const answer = await reportAnswer(seededWeek().db, NOW, "week", NO_AUDIO, TIPS);
    assert.deepEqual([answer.from, answer.to], ["2026-11-28", "2026-12-04"]);
    assert.deepEqual(answer.total, counts(6, 4, 2, 3, 1, 1));
  });

  it("splits them per ICP, daypart (early, midday, late), person role and opener, the group without a name last", async () => {
    const answer = await reportAnswer(seededWeek().db, NOW, "week", NO_AUDIO, TIPS);
    assert.deepEqual(answer.perIcp, [{ name: "Handwerk", ...counts(4, 3, 2, 2, 1, 1) }, { name: "Steuerberater", ...counts(2, 1, 0, 1, 0, 0) }]);
    assert.deepEqual(answer.perDaypart, [
      { name: "early", ...counts(2, 2, 1, 1, 1, 0) },
      { name: "midday", ...counts(2, 1, 1, 1, 0, 1) },
      { name: "late", ...counts(2, 1, 0, 1, 0, 0) },
    ]);
    assert.deepEqual(answer.perRole, [
      { name: "Büroleitung", ...counts(1, 1, 0, 0, 0, 0) },
      { name: "Geschäftsführer", ...counts(3, 2, 2, 2, 1, 1) },
      { name: null, ...counts(2, 1, 0, 1, 0, 0) },
    ]);
    assert.deepEqual(answer.perOpener, [
      { name: "Opener A", ...counts(3, 3, 1, 2, 1, 0) },
      { name: "Opener B", ...counts(2, 1, 1, 1, 0, 1) },
      { name: null, ...counts(1, 0, 0, 0, 0, 0) },
    ]);
  });

  it("counts 30.0 s as not past the opener mark and 30.1 s as past it", async () => {
    assert.equal(OPENER_MARK_MS, 30_000);
    const { db, calls } = seededWeek();
    const answer = await reportAnswer(db, NOW, "week", NO_AUDIO, TIPS);
    const openerA = answer.perOpener.find((group) => group.name === "Opener A");
    assert.equal(openerA?.pastMark, 1); // 31 s yes, 30.0 s no, 5 s no
    db.prepare("UPDATE call SET opener = 'Opener C' WHERE id IN (?, ?)").run(calls.exactly30 as number, calls.past30_1 as number);
    const split = await reportAnswer(db, NOW, "week", NO_AUDIO, TIPS);
    assert.equal(split.perOpener.find((group) => group.name === "Opener C")?.pastMark, 1); // 30.0 s no + 30.1 s yes
  });

  it("does not count a long voicemail as past the mark", async () => {
    const { db, calls } = seededWeek();
    db.prepare("UPDATE call SET opener = 'Mailbox opener' WHERE id = ?").run(calls.voicemail as number);
    const group = (await reportAnswer(db, NOW, "week", NO_AUDIO, TIPS)).perOpener.find((entry) => entry.name === "Mailbox opener");
    assert.deepEqual(group, { name: "Mailbox opener", ...counts(1, 0, 0, 0, 0, 0) });
  });

  it("lists each objection heard in the order first heard, counting how often it was heard and how many of those calls became a meeting", async () => {
    const answer = await reportAnswer(seededWeek().db, NOW, "week", NO_AUDIO, TIPS);
    assert.deepEqual(answer.objections, [
      { said: "Kein Interesse", myAnswer: "Darf ich eine Frage stellen?", times: 1, meetings: 1 },
      { said: "Schicken Sie mir eine Mail", myAnswer: "Gern, nach einer Frage", times: 1, meetings: 0 },
    ]);
  });

  it("uses the current decision, so a change on the review screen moves the meeting", async () => {
    const { db, calls } = seededWeek();
    db.prepare("UPDATE review SET decision = 'callback' WHERE call_id = ?").run(calls.meeting as number);
    const answer = await reportAnswer(db, NOW, "week", NO_AUDIO, TIPS);
    assert.equal(answer.total.meetings, 0);
    assert.equal(answer.objections[0]?.meetings, 0);
  });

  it("is empty and zero with no calls", async () => {
    const answer = await reportAnswer(openDb(":memory:"), NOW, "week", NO_AUDIO, TIPS);
    assert.deepEqual(answer.total, counts(0, 0, 0, 0, 0, 0));
    assert.deepEqual([answer.perIcp, answer.perDaypart, answer.perRole, answer.perOpener, answer.objections, answer.spam, answer.tone], [[], [], [], [], [], [], []]);
  });

  it("offers the eligible openers.md tips in file order as the opener choices, and shows no test while none is picked", async () => {
    const answer = await reportAnswer(openDb(":memory:"), NOW, "week", NO_AUDIO, TIPS);
    assert.deepEqual(answer.opener, { current: null, choices: ["Opener A", "Opener B"] });
    assert.deepEqual((await reportAnswer(openDb(":memory:"), NOW, "week", NO_AUDIO, [])).opener, { current: null, choices: [] });
  });

  it("shows the opener under test from the setting", async () => {
    const db = openDb(":memory:");
    saveCurrentOpener(db, "Opener B");
    assert.deepEqual((await reportAnswer(db, NOW, "week", NO_AUDIO, TIPS)).opener, { current: "Opener B", choices: ["Opener A", "Opener B"] });
  });

  it("shows no test when the setting names a tip that is no longer eligible, an objections.md tip included", async () => {
    const db = openDb(":memory:");
    saveCurrentOpener(db, "Removed opener");
    assert.equal((await reportAnswer(db, NOW, "week", NO_AUDIO, TIPS)).opener.current, null);
    saveCurrentOpener(db, "Zu teuer");
    assert.equal((await reportAnswer(db, NOW, "week", NO_AUDIO, TIPS)).opener.current, null);
  });

  it("a week is the last 7 Berlin days: the first moment of the 28th is in, the last of the 27th is out, and today is the Berlin date", async () => {
    const db = openDb(":memory:");
    dial(db, { startedAt: "2026-11-27T22:30:00.000Z", result: "no_answer" }); // 23:30 on the 27th in Berlin
    dial(db, { startedAt: "2026-11-27T23:30:00.000Z", result: "no_answer" }); // 00:30 on the 28th
    assert.equal((await reportAnswer(db, NOW, "week", NO_AUDIO, TIPS)).total.dials, 1);
    const late = await reportAnswer(db, "2026-12-04T23:30:00.000Z", "week", NO_AUDIO, TIPS); // 00:30 on 5 Dec in Berlin: the window moved a day
    assert.deepEqual([late.from, late.to, late.total.dials], ["2026-11-29", "2026-12-05", 0]);
  });

  it("a month is the last 30 days and a year the last 365; where it works covers the period once it is longer than WHERE_MIN_DAYS", async () => {
    const db = openDb(":memory:");
    for (const back of [6, 7, 29, 30, 364, 365]) dial(db, { startedAt: `${addDays("2026-12-04", -back)}T09:00:00.000Z`, result: "no_answer" });
    const week = await reportAnswer(db, NOW, "week", NO_AUDIO, TIPS);
    const month = await reportAnswer(db, NOW, "month", NO_AUDIO, TIPS);
    const year = await reportAnswer(db, NOW, "year", NO_AUDIO, TIPS);
    assert.deepEqual([week.from, week.total.dials, week.where.from], ["2026-11-28", 1, addDays("2026-12-04", 1 - WHERE_MIN_DAYS)]);
    assert.deepEqual([month.from, month.total.dials, month.where.from], ["2026-11-05", 3, "2026-11-05"]);
    assert.deepEqual([year.from, year.total.dials, year.where.from], ["2025-12-05", 5, "2025-12-05"]);
  });

  it("keeps tone on the last TONE_DAYS days in a longer period: it reads every call's recording", async () => {
    const db = openDb(":memory:");
    const old = insert(db, "session", { started_at: "2026-11-20T07:00:00.000Z", icps: "[]", both_sides: 0, state: "{}" });
    const recent = insert(db, "session", { started_at: "2026-12-01T07:00:00.000Z", icps: "[]", both_sides: 0, state: "{}" });
    dial(db, { startedAt: "2026-11-20T07:05:00.000Z", result: "talked", talkMs: 31_000, session: old, mic: segments(2) });
    const recentCall = dial(db, { startedAt: "2026-12-01T07:05:00.000Z", result: "talked", talkMs: 31_000, session: recent, mic: segments(3) });
    const asked: number[] = [];
    const answer = await reportAnswer(db, NOW, "month", async (callId) => (asked.push(callId), { down: 1, total: 1 }), TIPS);
    assert.equal(TONE_DAYS, 7);
    assert.deepEqual([asked, answer.tone.map((tone) => tone.sessionId), answer.total.dials], [[recentCall], [recent], 2]);
  });
});

describe("report spam watch in the seeded week", () => {
  it("lists the days with dials, each against the pooled pick-up rate of the 7 days before it", async () => {
    const answer = await reportAnswer(seededWeek().db, NOW, "week", NO_AUDIO, TIPS);
    assert.deepEqual(answer.spam, [
      { date: "2026-12-01", dials: 2, pickedUp: 2, rate: 1, baseline: 4 / 8, flagged: false },
      { date: "2026-12-02", dials: 2, pickedUp: 1, rate: 0.5, baseline: 4 / 6, flagged: false },
      { date: "2026-12-03", dials: 2, pickedUp: 1, rate: 0.5, baseline: 5 / 8, flagged: false },
    ]);
  });
});

describe("spamDays", () => {
  const D = "2026-12-04";
  const history = (...entries: [string, number, number][]): { date: string; pickedUp: boolean }[] =>
    entries.flatMap(([date, dials, pickedUp]) => Array.from({ length: dials }, (_, index) => ({ date, pickedUp: index < pickedUp })));

  it("judges a day against the 7 days before it, below half flagged", () => {
    assert.equal(SPAM_BASELINE_DAYS, 7);
    assert.equal(SPAM_FRACTION, 0.5);
    const days = spamDays(history(["2026-11-30", 10, 8], [D, 10, 3]), D, D, "2026-11-20");
    assert.deepEqual(days, [{ date: D, dials: 10, pickedUp: 3, rate: 0.3, baseline: 0.8, flagged: true }]);
  });

  it("does not flag exactly half of the baseline, and flags a hair under it", () => {
    assert.equal(spamDays(history(["2026-11-30", 10, 8], [D, 10, 4]), D, D, "2026-11-20")[0]?.flagged, false); // 0.4 = half of 0.8
    assert.equal(spamDays(history(["2026-11-30", 100, 80], [D, 100, 39]), D, D, "2026-11-20")[0]?.flagged, true);
  });

  it("flags nothing before the line has 7 days of history, and does from the 7th", () => {
    const dials = history(["2026-11-30", 10, 8], [D, 10, 0]);
    assert.deepEqual(spamDays(dials, D, D, "2026-11-28").map((day) => [day.baseline, day.flagged]), [[null, false]]); // first dial 6 days back
    assert.deepEqual(spamDays(dials, D, D, "2026-11-27").map((day) => [day.baseline, day.flagged]), [[0.8, true]]); // 7 days back
    assert.deepEqual(spamDays(dials, D, D, null).map((day) => day.flagged), [false]);
  });

  it("has no baseline when the 7 days before had no dial, and counts only those 7 days", () => {
    assert.equal(spamDays(history([D, 10, 0]), D, D, "2026-11-01")[0]?.baseline, null);
    const eightBack = spamDays(history(["2026-11-26", 10, 10], [D, 10, 0]), D, D, "2026-11-01"); // 8 days back: outside the baseline
    assert.equal(eightBack[0]?.baseline, null);
  });

  it("lists only the days of the window that have dials", () => {
    const days = spamDays(history(["2026-12-01", 2, 1], ["2026-12-03", 2, 2], ["2026-11-20", 5, 5]), "2026-11-28", D, "2026-11-20");
    assert.deepEqual(days.map((day) => day.date), ["2026-12-01", "2026-12-03"]);
  });
});

describe("tone per session", () => {
  it("hands each conversation's mic sentence ends to the audio reader and sums them per session, counting a call without audio", async () => {
    const { db, sessions, calls } = seededWeek();
    const asked: { callId: number; ends: number[] }[] = [];
    const fake: MicTone = async (callId, ends) => {
      asked.push({ callId, ends });
      if (callId === calls.meeting) return { down: 1, total: 2 };
      if (callId === calls.past30_1) return { down: 0, total: 1 };
      if (callId === calls.short) return { down: 1, total: 1 };
      return null; // exactly30 has no WAV
    };
    const answer = await reportAnswer(db, NOW, "week", fake, TIPS);
    assert.deepEqual(asked, [
      { callId: calls.meeting, ends: [2, 5] },
      { callId: calls.exactly30, ends: [3] },
      { callId: calls.past30_1, ends: [4] },
      { callId: calls.short, ends: [1] },
    ]); // a no-answer, a voicemail, an open call and an inbound call have no mic sentences to measure
    assert.deepEqual(answer.tone, [
      { sessionId: sessions[0], startedAt: "2026-12-01T07:00:00.000Z", down: 1, total: 2, callsMissingAudio: 1 },
      { sessionId: sessions[1], startedAt: "2026-12-02T10:00:00.000Z", down: 0, total: 1, callsMissingAudio: 0 },
      { sessionId: sessions[2], startedAt: "2026-12-03T14:00:00.000Z", down: 1, total: 1, callsMissingAudio: 0 },
    ]);
  });

  it("skips a conversation that is not transcribed or has no sentences, and lists no session without one", async () => {
    const db = openDb(":memory:");
    const session = insert(db, "session", { started_at: "2026-12-01T07:00:00.000Z", icps: "[]", both_sides: 0, state: "{}" });
    dial(db, { startedAt: "2026-12-01T07:05:00.000Z", result: "talked", talkMs: 31_000, session, mic: null });
    dial(db, { startedAt: "2026-12-01T07:10:00.000Z", result: "talked", talkMs: 31_000, session, mic: "[]" });
    let asked = 0;
    const answer = await reportAnswer(db, NOW, "week", async () => ((asked += 1), null), TIPS);
    assert.deepEqual([answer.tone, asked], [[], 0]);
  });
});

describe("weak spots per week", () => {
  // With NOW the windows are 11-07..11-13, 11-14..11-20, 11-21..11-27, 11-28..12-04 (oldest first); one noon UTC moment inside each.
  const NOON = ["2026-11-10T12:00:00.000Z", "2026-11-17T12:00:00.000Z", "2026-11-24T12:00:00.000Z", "2026-12-01T12:00:00.000Z"];
  const fixes = (...tips: (string | null)[]): TippedLine[] => tips.map((tip) => ({ line: "x", tip_name: tip }));
  const weakOf = async (db: DatabaseSync) => (await reportAnswer(db, NOW, "week", NO_AUDIO, TIPS)).weak;

  // A closed outbound call with a review whose me_fix names `tips`.
  const reviewed = (db: DatabaseSync, startedAt: string, ...tips: (string | null)[]): number =>
    dial(db, { startedAt, result: "talked", talkMs: 60_000, review: { who: "prospect", decision: "email", meFix: fixes(...tips) } });

  // A role-play whose coaching fix lines name `tips`; null = not coached yet.
  function roleplay(db: DatabaseSync, startedAt: string, tips: (string | null)[] | null): number {
    const session = insert(db, "session", { started_at: startedAt, icps: "[]", both_sides: 0, state: "{}" });
    const coaching = tips === null ? null : JSON.stringify({ went_well: [], fix: fixes(...tips) });
    return insert(db, "roleplay", { session_id: session, mode: "practice", started_at: startedAt, setup: "{}", turns: "[]", coaching });
  }

  it("is 4 windows", () => {
    assert.equal(WEAK_WEEKS, 4);
  });

  it("counts a review me_fix line and a role-play fix line naming the same tip in the newest window as one spot", async () => {
    const db = openDb(":memory:");
    reviewed(db, NOON[3] as string, "Ask first");
    roleplay(db, NOON[3] as string, ["Ask first"]);
    const weak = await weakOf(db);
    assert.deepEqual(weak.spots, [{ tip: "Ask first", perWeek: [0, 0, 0, 2], total: 2 }]);
    assert.deepEqual(weak.weeks[3], { from: "2026-11-28", to: "2026-12-04", calls: 1, roleplays: 1 });
  });

  it("puts lines of window 0 and window 3 in their own counts, and leaves out a line from the day before window 0", async () => {
    const db = openDb(":memory:");
    reviewed(db, NOON[0] as string, "Ask first");
    roleplay(db, NOON[3] as string, ["Ask first"]);
    reviewed(db, "2026-11-06T12:00:00.000Z", "Ask first"); // the 6th: one day before window 0, inside the SQL bound
    roleplay(db, "2026-11-06T22:30:00.000Z", ["Ask first"]); // 23:30 on the 6th in Berlin
    const weak = await weakOf(db);
    assert.deepEqual(weak.spots, [{ tip: "Ask first", perWeek: [1, 0, 0, 1], total: 2 }]);
    assert.deepEqual(weak.weeks.map((week) => [week.calls, week.roleplays]), [[1, 0], [0, 0], [0, 0], [0, 1]]);
  });

  it("lists the 4 windows oldest first, the newest equal to the report's own window", async () => {
    const answer = await reportAnswer(openDb(":memory:"), NOW, "week", NO_AUDIO, TIPS);
    assert.deepEqual(answer.weak.weeks.map((week) => [week.from, week.to]), [
      ["2026-11-07", "2026-11-13"],
      ["2026-11-14", "2026-11-20"],
      ["2026-11-21", "2026-11-27"],
      ["2026-11-28", "2026-12-04"],
    ]);
    assert.deepEqual([answer.weak.weeks[3]?.from, answer.weak.weeks[3]?.to], [answer.from, answer.to]);
  });

  it("puts a call at 00:30 Berlin on a window's first day and one at 23:30 Berlin on its last day in that window", async () => {
    const db = openDb(":memory:");
    for (const [index, week] of (await weakOf(openDb(":memory:"))).weeks.entries()) {
      reviewed(db, `${addDays(week.from, -1)}T23:30:00.000Z`, `W${index}`); // 00:30 Berlin on `from`
      reviewed(db, `${week.to}T22:30:00.000Z`, `W${index}`); // 23:30 Berlin on `to`
    }
    const weak = await weakOf(db);
    assert.deepEqual(weak.weeks.map((week) => week.calls), [2, 2, 2, 2]);
    assert.deepEqual(
      weak.spots.map((spot) => [spot.tip, spot.perWeek]),
      [["W3", [0, 0, 0, 2]], ["W0", [2, 0, 0, 0]], ["W1", [0, 2, 0, 0]], ["W2", [0, 0, 2, 0]]], // all total 2: the newest window first, then by name
    );
  });

  it("counts a null tip_name as its own spot with tip null, and keeps a tip exactly as stored", async () => {
    const db = openDb(":memory:");
    reviewed(db, NOON[3] as string, null, null, "Named", "named", " Named");
    const weak = await weakOf(db);
    assert.deepEqual(weak.spots[0], { tip: null, perWeek: [0, 0, 0, 2], total: 2 });
    assert.deepEqual(new Set(weak.spots.slice(1).map((spot) => spot.tip)), new Set([" Named", "named", "Named"])); // no trimming, no case folding
    assert.equal(weak.spots.length, 4);
  });

  it("lists the tipless lines themselves, newest first, each once, at most MAX_GAP_LINES, and none outside the windows", async () => {
    const db = openDb(":memory:");
    const review = (startedAt: string, meFix: TippedLine[]) => dial(db, { startedAt, result: "talked", talkMs: 60_000, review: { who: "prospect", decision: "email", meFix } });
    review("2026-11-06T12:00:00.000Z", [{ line: "before the windows", tip_name: null }]);
    review(NOON[0] as string, [{ line: "old gap", tip_name: null }, { line: "has a tip", tip_name: "Ask first" }]);
    const session = insert(db, "session", { started_at: NOON[3] as string, icps: "[]", both_sides: 0, state: "{}" });
    const coaching = JSON.stringify({ went_well: [], fix: [{ line: "new gap", tip_name: null }, { line: "old gap", tip_name: null }] });
    insert(db, "roleplay", { session_id: session, mode: "practice", started_at: NOON[3] as string, setup: "{}", turns: "[]", coaching });
    assert.deepEqual((await weakOf(db)).gaps, ["new gap", "old gap"]);

    review(NOON[2] as string, Array.from({ length: MAX_GAP_LINES + 2 }, (_, index) => ({ line: `gap ${index}`, tip_name: null })));
    assert.equal((await weakOf(db)).gaps.length, MAX_GAP_LINES);
  });

  it("orders by total, then by the newest window, then by name in German order, the null tip last on a full tie", async () => {
    const db = openDb(":memory:");
    reviewed(db, NOON[0] as string, "Three", "Old two");
    reviewed(db, NOON[1] as string, "Three", "Old two");
    reviewed(db, NOON[3] as string, "Three", "New two", "New two", "Zebra", "Ärger", null);
    const weak = await weakOf(db);
    assert.deepEqual(
      weak.spots.map((spot) => [spot.tip, spot.total, spot.perWeek[3]]),
      [["Three", 3, 1], ["New two", 2, 2], ["Old two", 2, 0], ["Ärger", 1, 1], ["Zebra", 1, 1], [null, 1, 1]],
    );
  });

  it("puts the null tip before a named tip with fewer lines", async () => {
    const db = openDb(":memory:");
    reviewed(db, NOON[3] as string, null, null, "Named");
    assert.deepEqual((await weakOf(db)).spots.map((spot) => spot.tip), [null, "Named"]);
  });

  it("counts a reviewed call with no me_fix line, and leaves out an unreviewed, an inbound and an open call", async () => {
    const db = openDb(":memory:");
    reviewed(db, NOON[3] as string);
    dial(db, { startedAt: NOON[3] as string, result: "talked", talkMs: 60_000 }); // no review
    dial(db, { startedAt: NOON[3] as string, result: "talked", talkMs: 60_000, direction: "in", review: { who: "prospect", decision: "email", meFix: fixes("Inbound tip") } });
    dial(db, { startedAt: NOON[3] as string, result: null, review: { who: "prospect", decision: "email", meFix: fixes("Open tip") } });
    const weak = await weakOf(db);
    assert.deepEqual(weak.weeks.map((week) => week.calls), [0, 0, 0, 1]);
    assert.deepEqual(weak.spots, []);
  });

  it("counts a coached role-play with no fix line, and leaves out one without coaching", async () => {
    const db = openDb(":memory:");
    roleplay(db, NOON[2] as string, []);
    roleplay(db, NOON[2] as string, null);
    const weak = await weakOf(db);
    assert.deepEqual(weak.weeks.map((week) => week.roleplays), [0, 0, 1, 0]);
    assert.deepEqual(weak.spots, []);
  });

  it("has 4 windows of zeros and no spot when there is nothing", async () => {
    const weak = await weakOf(openDb(":memory:"));
    assert.equal(weak.weeks.length, 4);
    assert.ok(weak.weeks.every((week) => week.calls === 0 && week.roleplays === 0));
    assert.deepEqual(weak.spots, []);
  });

  it("fails loudly on a broken JSON column, in a review and in a coaching", async () => {
    const reviewDb = openDb(":memory:");
    const callId = reviewed(reviewDb, NOON[3] as string, "Ask first");
    reviewDb.prepare("UPDATE review SET ai = '{broken' WHERE call_id = ?").run(callId);
    await assert.rejects(weakOf(reviewDb), SyntaxError);
    const coachDb = openDb(":memory:");
    roleplay(coachDb, NOON[3] as string, ["Ask first"]);
    coachDb.prepare("UPDATE roleplay SET coaching = '{broken'").run();
    await assert.rejects(weakOf(coachDb), SyntaxError);
  });
});

describe("the write buttons", () => {
  const OPENERS = [
    "# Openers", "", "### Opener A — 3.5/5", "- **Source:** x", "- **Tags:** phone · any", "- **Field:** untested", "",
    "### Opener B — 3.1/5", "- **Tags:** phone", "- **Field:** untested", "",
  ].join("\n");
  const ICPS = [
    "# ICP Library", "", "### ICP Handwerk: DE · Handwerk · 5-20", "", "| Field | Value |", "|---|---|", "| Results | Dials, conversations, meetings |", "",
    "### ICP Steuerberater: DE · Steuer", "", "| Field | Value |", "|---|---|", "| Results | Dials, conversations, meetings |", "",
  ].join("\n");

  async function inFolder(run: (files: { openersFile: string; icpLibraryFile: string }) => Promise<void>): Promise<void> {
    const folder = await mkdtemp(join(tmpdir(), "powerhour-report-"));
    try {
      await writeFile(join(folder, "openers.md"), OPENERS);
      await writeFile(join(folder, "icp-library.md"), ICPS);
      await run({ openersFile: join(folder, "openers.md"), icpLibraryFile: join(folder, "icp-library.md") });
    } finally {
      await rm(folder, { recursive: true });
    }
  }

  it("writes an opener's answered, past-the-mark share and window into its Field line, and nothing else", async () => {
    await inFolder(async (files) => {
      const { db } = seededWeek();
      assert.deepEqual(writeReportResult(db, files, { target: "opener", name: "Opener A", period: "week" }, NOW), { written: true });
      // Opener A: 3 answered (31 s, 30.0 s, 5 s), 1 past 30 s
      assert.equal(await readFile(files.openersFile, "utf8"), OPENERS.replace("- **Field:** untested", "- **Field:** 3 answered, 1 past 30 s (33%), 2026-11-28 to 12-04 (powerhour)"));
      assert.equal(await readFile(files.icpLibraryFile, "utf8"), ICPS);
    });
  });

  it("writes an ICP's numbers into its Results row, and not into the next ICP's", async () => {
    await inFolder(async (files) => {
      const { db } = seededWeek();
      assert.deepEqual(writeReportResult(db, files, { target: "icp", name: "Handwerk", period: "week" }, NOW), { written: true });
      assert.equal(
        await readFile(files.icpLibraryFile, "utf8"),
        ICPS.replace("| Results | Dials, conversations, meetings |", "| Results | dials 4, answered 3, conversations 2, meetings 1, do not call 1, 2026-11-28 to 12-04 (powerhour) |"),
      );
      assert.equal(await readFile(files.openersFile, "utf8"), OPENERS);
    });
  });

  const nothingToWrite: [string, ReportWriteBody][] = [
    ["an opener with no call in the window", { target: "opener", name: "Opener Z", period: "week" }],
    ["an ICP with no call in the window", { target: "icp", name: "Unbekannt", period: "week" }],
    ["an opener that has calls but no heading in the file", { target: "opener", name: "Opener C", period: "week" }],
    ["an ICP that has calls but no heading in the file", { target: "icp", name: "Maler", period: "week" }],
  ];
  for (const [name, body] of nothingToWrite) {
    it(`answers notFound for ${name}, and both files stay byte for byte`, async () => {
      await inFolder(async (files) => {
        const { db } = seededWeek();
        const company = insert(db, "company", { import_order: 9 });
        dial(db, { startedAt: "2026-12-02T08:00:00.000Z", result: "talked", talkMs: 40_000, icp: "Maler", opener: "Opener C", person: insert(db, "person", { company_id: company, name: "Dora" }) });
        const before = [await readFile(files.openersFile), await readFile(files.icpLibraryFile)];
        assert.deepEqual(writeReportResult(db, files, body, NOW), { notFound: true });
        assert.deepEqual([await readFile(files.openersFile), await readFile(files.icpLibraryFile)], before);
      });
    });
  }

  it("writes the period's numbers and range: a month counts a call the week leaves out", async () => {
    await inFolder(async (files) => {
      const { db } = seededWeek();
      dial(db, { startedAt: "2026-11-10T09:00:00.000Z", result: "talked", talkMs: 60_000, icp: "Handwerk", review: { who: "prospect", decision: "meeting" } });
      assert.deepEqual(writeReportResult(db, files, { target: "icp", name: "Handwerk", period: "month" }, NOW), { written: true });
      assert.equal(
        await readFile(files.icpLibraryFile, "utf8"),
        ICPS.replace("| Results | Dials, conversations, meetings |", "| Results | dials 13, answered 8, conversations 3, meetings 2, do not call 1, 2026-11-05 to 12-04 (powerhour) |"), // + seededWeek's 8 spam-baseline dials and this call

      );
    });
  });

  it("answers notFound when the file is missing", () => {
    const { db } = seededWeek();
    const files = { openersFile: join(tmpdir(), "powerhour-no-such-folder", "openers.md"), icpLibraryFile: join(tmpdir(), "powerhour-no-such-folder", "icp-library.md") };
    assert.deepEqual(writeReportResult(db, files, { target: "opener", name: "Opener A", period: "week" }, NOW), { notFound: true });
    assert.deepEqual(writeReportResult(db, files, { target: "icp", name: "Handwerk", period: "week" }, NOW), { notFound: true });
  });

});

describe("result lines", () => {
  it("says the percent of answered calls past 30 s, rounded, and says the year once", () => {
    assert.equal(openerLine(counts(20, 12, 7, 0, 0, 0), "2026-12-01", "2026-12-07"), "12 answered, 7 past 30 s (58%), 2026-12-01 to 12-07 (powerhour)");
    assert.equal(openerLine(counts(20, 3, 2, 0, 0, 0), "2026-12-29", "2027-01-04"), "3 answered, 2 past 30 s (67%), 2026-12-29 to 2027-01-04 (powerhour)");
  });

  it("gives no percent for no answered call", () => {
    assert.equal(openerLine(counts(5, 0, 0, 0, 0, 0), "2026-12-01", "2026-12-07"), "0 answered, 0 past 30 s, 2026-12-01 to 12-07 (powerhour)");
  });

  it("gives an ICP's dials, answered, conversations, meetings and do-not-calls", () => {
    assert.equal(icpLine(counts(40, 9, 5, 4, 1, 2), "2026-12-01", "2026-12-07"), "dials 40, answered 9, conversations 4, meetings 1, do not call 2, 2026-12-01 to 12-07 (powerhour)");
  });
});

describe("where it works", () => {
  const group = (name: string | null, dials: number, conversations: number, meetings: number) => ({ name, ...counts(dials, dials, 0, conversations, meetings, 0) });

  it("wilsonLow is 0 with no tries, ~5.5% for 5 of 40, and ranks the same rate on fewer tries lower", () => {
    assert.equal(wilsonLow(0, 0), 0);
    assert.ok(Math.abs(wilsonLow(5, 40) - 0.0546) < 0.001);
    assert.ok(wilsonLow(3, 30) < wilsonLow(6, 60));
  });

  it("sizeBand takes the midpoint of min–max, one side when only one is known, null when none is", () => {
    assert.equal(sizeBand(null, null), null);
    assert.equal(sizeBand(50, null), "50–99");
    assert.equal(sizeBand(null, 30), "1–49");
    assert.equal(sizeBand(40, 60), "50–99");
    assert.equal(sizeBand(49, 50), "50–99");
    assert.equal(sizeBand(200, 300), "250–499");
    assert.equal(sizeBand(1000, null), "500+");
  });

  it("ranks groups of at least RANK_MIN_DIALS dials by meetings, then conversations; then the small groups by dials; the unnamed group last", () => {
    const rows = rankGroups([
      group(null, 100, 50, 10),
      group("Kanzlei", 10, 5, 5),
      group("Handel", 60, 12, 2),
      group("IT", RANK_MIN_DIALS, 9, 0),
      group("Bau", 40, 4, 2),
      group("Logistik", RANK_MIN_DIALS - 1, 20, 3),
    ]);
    assert.deepEqual(rows.map((row) => [row.name, row.rank]), [["Bau", 1], ["Handel", 2], ["IT", 3], ["Logistik", null], ["Kanzlei", null], [null, null]]);
  });

  it("lets conversations decide while no group has a meeting", () => {
    const rows = rankGroups([group("Wenig", 40, 4, 0), group("Viel", 40, 8, 0)]);
    assert.deepEqual(rows.map((row) => [row.name, row.rank]), [["Viel", 1], ["Wenig", 2]]);
  });

  it("groups the last WHERE_MIN_DAYS days' dials by the called firm's industry, area (metro, else town) and size band; the week's numbers stay a week", async () => {
    const db = openDb(":memory:");
    const dresden = insert(db, "company", { import_order: 1, industry: "Spedition", metro: "Dresden", city: "Beispielort", employees_min: 40, employees_max: 60 });
    const goerlitz = insert(db, "company", { import_order: 2, industry: "  ", city: "Görlitz" });
    const firstDay = addDays("2026-12-04", 1 - WHERE_MIN_DAYS);
    dial(db, { startedAt: `${firstDay}T09:00:00.000Z`, result: "talked", talkMs: 60_000, company: dresden, review: { who: "prospect", decision: "meeting" } });
    dial(db, { startedAt: `${addDays(firstDay, -1)}T09:00:00.000Z`, result: "talked", talkMs: 60_000, company: dresden, review: { who: "prospect", decision: "meeting" } });
    dial(db, { startedAt: "2026-12-03T09:00:00.000Z", result: "no_answer", company: dresden });
    dial(db, { startedAt: "2026-12-02T09:00:00.000Z", result: "talked", talkMs: 60_000, company: goerlitz, review: { who: "gatekeeper", decision: "callback" } });
    const answer = await reportAnswer(db, NOW, "week", NO_AUDIO, TIPS);
    const ddCounts = counts(2, 1, 1, 1, 1, 0);
    const grCounts = counts(1, 1, 1, 0, 0, 0);
    assert.deepEqual([answer.where.from, answer.where.to, answer.where.minDials], [firstDay, "2026-12-04", RANK_MIN_DIALS]);
    assert.deepEqual(answer.where.perIndustry, [{ name: "Spedition", ...ddCounts, rank: null }, { name: null, ...grCounts, rank: null }]);
    assert.deepEqual(answer.where.perArea, [{ name: "Dresden", ...ddCounts, rank: null }, { name: "Görlitz", ...grCounts, rank: null }]);
    assert.deepEqual(answer.where.perSize, [{ name: "50–99", ...ddCounts, rank: null }, { name: null, ...grCounts, rank: null }]);
    assert.deepEqual(answer.where.perLine, [{ name: null, ...counts(3, 2, 2, 1, 1, 0), rank: null }]); // no number_id stored on these dials
    assert.deepEqual(answer.total, counts(2, 1, 1, 0, 0, 0));
  });

  it("groups by the kind of line dialed, named by LINE_NAMES; a dial with no number stored lands in the null row", async () => {
    const db = openDb(":memory:");
    const company = insert(db, "company", { import_order: 1 });
    const lineOf = (kind: string, e164: string): number => insert(db, "number", { company_id: company, e164, kind });
    const direct = lineOf("direct", "+494066969201");
    const switchboard = lineOf("switchboard", "+494066969202");
    const onLine = (number: number, over: Omit<Dial, "company">): void => {
      const callId = dial(db, { ...over, company });
      db.prepare("UPDATE call SET number_id = ? WHERE id = ?").run(number, callId);
    };
    onLine(direct, { startedAt: "2026-12-01T09:00:00.000Z", result: "talked", talkMs: 60_000, review: { who: "prospect", decision: "meeting" } });
    onLine(switchboard, { startedAt: "2026-12-01T10:00:00.000Z", result: "talked", talkMs: 20_000, review: { who: "gatekeeper", decision: "callback" } });
    onLine(switchboard, { startedAt: "2026-12-02T10:00:00.000Z", result: "no_answer" });
    dial(db, { startedAt: "2026-12-02T11:00:00.000Z", result: "no_answer", company });
    const answer = await reportAnswer(db, NOW, "week", NO_AUDIO, TIPS);
    assert.deepEqual(answer.where.perLine, [
      { name: LINE_NAMES.switchboard, ...counts(2, 1, 0, 0, 0, 0), rank: null },
      { name: LINE_NAMES.direct, ...counts(1, 1, 1, 1, 1, 0), rank: null },
      { name: null, ...counts(1, 0, 0, 0, 0, 0), rank: null },
    ]);
  });
});
