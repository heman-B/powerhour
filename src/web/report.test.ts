import assert from "node:assert/strict";
import { test } from "node:test";
import type { ReportAnswer, ReportCounts, ReportGroup, ReportObjection, ReportSpamDay, ReportTone } from "../shared/types.ts";
import {
  COUNT_LABELS,
  NOT_FOUND_TEXT,
  NO_OPENERS_TEXT,
  countCells,
  flaggedSpam,
  objectionNote,
  objectionOrder,
  openerPicker,
  setOpener,
  spamText,
  toneText,
  weakTipLabel,
  weekLabel,
  writeResult,
} from "./report.ts";

function counts(overrides: Partial<ReportCounts> = {}): ReportCounts {
  return { dials: 42, answered: 17, pastMark: 9, conversations: 6, meetings: 2, doNotCall: 1, ...overrides };
}

const ZERO = counts({ dials: 0, answered: 0, pastMark: 0, conversations: 0, meetings: 0, doNotCall: 0 });

// The sample week as the server answers it: one ICP, the three dayparts (late without a dial), no stored role.
const SAMPLE: ReportAnswer = {
  from: "2026-11-23",
  to: "2026-11-29",
  total: counts(),
  perIcp: [{ name: "Handwerk", ...counts() }],
  perDaypart: [
    { name: "early", ...counts({ dials: 10, answered: 4, pastMark: 2, conversations: 1, meetings: 0, doNotCall: 0 }) },
    { name: "midday", ...counts({ dials: 32, answered: 13, pastMark: 7, conversations: 5, meetings: 2, doNotCall: 1 }) },
    { name: "late", ...ZERO },
  ],
  perRole: [{ name: null, ...counts() }],
  perOpener: [{ name: "Hypothesis opener", ...counts({ dials: 20, answered: 8, pastMark: 5, conversations: 3, meetings: 1, doNotCall: 0 }) }],
  objections: [],
  spam: [],
  tone: [],
  opener: { current: "Hypothesis opener", choices: ["Hypothesis opener", "Permission opener"] },
  weak: { weeks: [], spots: [], gaps: [] },
  where: { from: "2026-11-02", to: "2026-11-29", minDials: 30, perIndustry: [], perArea: [], perSize: [], perLine: [] },
};

// --- report rows ---

const cells = (row: ReportCounts): [number, string | null][] => countCells(row).map((cell) => [cell.value, cell.share]);

test("countCells: a sample row gives every count, each funnel step as a share of the one before, past 30 s as a share of answered", () => {
  assert.deepEqual(cells(SAMPLE.total), [[42, null], [17, "40%"], [9, "53%"], [6, "35%"], [2, "33%"], [1, null]]);
});

test("countCells: every table row of the sample answer, the zero-dial daypart and the unnamed role included", () => {
  const groups: ReportGroup[] = [...SAMPLE.perIcp, ...SAMPLE.perDaypart, ...SAMPLE.perRole, ...SAMPLE.perOpener];
  assert.deepEqual(groups.map(cells), [
    [[42, null], [17, "40%"], [9, "53%"], [6, "35%"], [2, "33%"], [1, null]],
    [[10, null], [4, "40%"], [2, "50%"], [1, "25%"], [0, "0%"], [0, null]],
    [[32, null], [13, "41%"], [7, "54%"], [5, "38%"], [2, "40%"], [1, null]],
    [[0, null], [0, null], [0, null], [0, null], [0, null], [0, null]],
    [[42, null], [17, "40%"], [9, "53%"], [6, "35%"], [2, "33%"], [1, null]],
    [[20, null], [8, "40%"], [5, "63%"], [3, "38%"], [1, "33%"], [0, null]],
  ]);
});

test("countCells: a zero-dial row has no share, so nothing divides by zero", () => {
  assert.ok(countCells(ZERO).every((cell) => cell.share === null));
});

test("countCells: dials without an answer show 0% answered and no share past 30 s", () => {
  const row = cells(counts({ dials: 5, answered: 0, pastMark: 0, conversations: 0, meetings: 0, doNotCall: 0 }));
  assert.deepEqual(row.slice(0, 3), [[5, null], [0, "0%"], [0, null]]);
});

test("COUNT_LABELS names one column per cell", () => {
  assert.equal(COUNT_LABELS.length, countCells(ZERO).length);
});

// --- objections, tone, spam ---

const objection = (said: string, times: number, meetings: number): ReportObjection => ({ said, myAnswer: "a", times, meetings });

test("objectionOrder: most meetings first, then most heard, then the order first heard", () => {
  const sorted = objectionOrder([
    objection("first heard, once", 1, 0),
    objection("heard 5, no meeting", 5, 0),
    objection("heard 2, one meeting", 2, 1),
    objection("heard 3, one meeting", 3, 1),
    objection("heard 5, one meeting, after", 5, 1),
    objection("heard 5, no meeting, later", 5, 0),
    objection("heard 2, two meetings", 2, 2),
  ]);
  assert.deepEqual(sorted.map((entry) => entry.said), [
    "heard 2, two meetings",
    "heard 5, one meeting, after",
    "heard 3, one meeting",
    "heard 2, one meeting",
    "heard 5, no meeting",
    "heard 5, no meeting, later",
    "first heard, once",
  ]);
});

test("objectionOrder: does not change the list it is given, and an empty list stays empty", () => {
  const given = [objection("a", 1, 0), objection("b", 2, 0)];
  objectionOrder(given);
  assert.deepEqual(given.map((entry) => entry.said), ["a", "b"]);
  assert.deepEqual(objectionOrder([]), []);
});

test("objectionNote: x N only when heard more than once, the meetings only when there are some", () => {
  assert.equal(objectionNote(objection("s", 1, 0)), " — my answer: a");
  assert.equal(objectionNote(objection("s", 6, 0)), " ×6 — my answer: a");
  assert.equal(objectionNote(objection("s", 1, 1)), " — my answer: a · 1 led to a meeting");
  assert.equal(objectionNote(objection("s", 6, 2)), " ×6 — my answer: a · 2 led to a meeting");
});

test("toneText: the share of falling sentence ends, the Berlin date, and calls without audio", () => {
  const tone: ReportTone = { sessionId: 3, startedAt: "2026-11-24T09:00:00.000Z", down: 12, total: 32, callsMissingAudio: 0 };
  assert.equal(toneText(tone), "2026-11-24: 38% down (12 of 32 sentence ends)");
  assert.equal(toneText({ ...tone, callsMissingAudio: 2 }), "2026-11-24: 38% down (12 of 32 sentence ends) · 2 calls without audio");
});

test("toneText: no measurable sentence end shows no percentage", () => {
  const tone: ReportTone = { sessionId: 3, startedAt: "2026-11-24T23:30:00.000Z", down: 0, total: 0, callsMissingAudio: 1 };
  assert.equal(toneText(tone), "2026-11-25: no measurable sentence ends · 1 call without audio"); // 23:30 UTC is 00:30 in Berlin
});

test("flaggedSpam and spamText: only a flagged day is shown, with its rate and its baseline", () => {
  const day = (date: string, flagged: boolean): ReportSpamDay => ({ date, dials: 20, pickedUp: 3, rate: 0.15, baseline: 0.42, flagged });
  assert.deepEqual(flaggedSpam([day("2026-11-24", false), day("2026-11-25", true)]).map((entry) => entry.date), ["2026-11-25"]);
  assert.equal(spamText(day("2026-11-25", true)), "2026-11-25: 3 of 20 dials picked up (15%, usually 42%). Look the number up on tellows.");
});

// --- weak spots ---

test("weakTipLabel: a tip name passes through and no tip reads (no tip)", () => {
  assert.equal(weakTipLabel(null), "(no tip)");
  assert.equal(weakTipLabel("Ask first"), "Ask first");
});

test("weekLabel: the month and day of the window's first day", () => {
  assert.equal(weekLabel({ from: "2026-11-24", to: "2026-11-30", calls: 0, roleplays: 0 }), "11-24");
});

// --- the opener picker ---

test("openerPicker: every choice is listed and only the current one is marked", () => {
  const picker = openerPicker({ current: "Permission opener", choices: ["Hypothesis opener", "Permission opener"] });
  assert.deepEqual(picker.choices, [
    { name: "Hypothesis opener", current: false },
    { name: "Permission opener", current: true },
  ]);
  assert.equal(picker.emptyText, null);
  assert.equal(picker.canStop, true);
});

test("openerPicker: no test running marks nothing and offers no stop", () => {
  const picker = openerPicker({ current: null, choices: ["Hypothesis opener"] });
  assert.deepEqual(picker.choices, [{ name: "Hypothesis opener", current: false }]);
  assert.equal(picker.canStop, false);
});

test("openerPicker: no choices says there are no openers in openers.md", () => {
  const picker = openerPicker({ current: null, choices: [] });
  assert.equal(picker.emptyText, NO_OPENERS_TEXT);
  assert.equal(NO_OPENERS_TEXT, "no openers in openers.md");
  assert.deepEqual(picker.choices, []);
});

interface Sent {
  path: string;
  body: unknown;
}

// A fake post that records what went out and answers with the given response.
function fakePost(respond: () => Response): { post: (path: string, body: unknown) => Promise<Response>; sent: Sent[] } {
  const sent: Sent[] = [];
  return {
    sent,
    post: async (path, body) => {
      sent.push({ path, body });
      return respond();
    },
  };
}

test("setOpener: picking sends the name to the setting route and answers null on 204", async () => {
  const world = fakePost(() => new Response(null, { status: 204 }));
  assert.equal(await setOpener(world.post, "Hypothesis opener"), null);
  assert.deepEqual(world.sent, [{ path: "/api/setting/current-opener", body: { name: "Hypothesis opener" } }]);
});

test("setOpener: stopping the test sends name null", async () => {
  const world = fakePost(() => new Response(null, { status: 204 }));
  assert.equal(await setOpener(world.post, null), null);
  assert.deepEqual(world.sent, [{ path: "/api/setting/current-opener", body: { name: null } }]);
});

test("setOpener: a 400 answers the server's reason", async () => {
  const world = fakePost(() => new Response(JSON.stringify({ reason: "no such opener: X" }), { status: 400 }));
  assert.equal(await setOpener(world.post, "X"), "no such opener: X");
});

test("setOpener: a server that cannot be reached answers why", async () => {
  const post = (): Promise<Response> => Promise.reject(new Error("fetch failed"));
  assert.equal(await setOpener(post, "X"), "Could not reach the server: fetch failed");
});

// --- the write buttons ---

test("writeResult: written answers written and sends the target, the name and the period", async () => {
  const world = fakePost(() => new Response(JSON.stringify({ written: true }), { status: 200 }));
  assert.equal(await writeResult(world.post, { target: "opener", name: "Hypothesis opener", period: "month" }), "written");
  assert.deepEqual(world.sent, [{ path: "/api/report/write", body: { target: "opener", name: "Hypothesis opener", period: "month" } }]);
});

test("writeResult: notFound is shown as not found, nothing written", async () => {
  const world = fakePost(() => new Response(JSON.stringify({ notFound: true }), { status: 200 }));
  assert.equal(await writeResult(world.post, { target: "icp", name: "Handwerk", period: "week" }), "not found, nothing written");
  assert.equal(NOT_FOUND_TEXT, "not found, nothing written");
});

test("writeResult: a 400 answers the server's reason", async () => {
  const world = fakePost(() => new Response(JSON.stringify({ reason: "name must not be empty" }), { status: 400 }));
  assert.equal(await writeResult(world.post, { target: "icp", name: "", period: "week" }), "name must not be empty");
});

test("writeResult: a server that cannot be reached answers why", async () => {
  const post = (): Promise<Response> => Promise.reject(new Error("fetch failed"));
  assert.equal(await writeResult(post, { target: "icp", name: "Handwerk", period: "week" }), "Could not reach the server: fetch failed");
});
