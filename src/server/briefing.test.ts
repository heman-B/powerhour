import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import type { FixOutput, Tip } from "../shared/types.ts";
import { BRIEFING_LEFT_OUT, CALL_FILES, DEFAULT_GOAL, GOAL_SESSIONS, briefingAnswer, briefingTips, goalConversations, medianGoal, readReminders } from "./briefing.ts";
import { openDb } from "./db.ts";
import { readTips } from "./knowledge.ts";

const TIPS_FOLDER = join(import.meta.dirname, "fixtures", "tips"); // a synthetic sample knowledge folder
const BRIEFING_FILE = join(import.meta.dirname, "..", "..", "briefing.md");
const NOW = "2026-12-02T09:00:00.000Z"; // Wednesday 10:00 Berlin

const tip = (name: string, file = "openers.md", score = 3): Tip => ({ file, name, score, text: "" });
const names = (tips: Tip[]): string[] => tips.map((entry) => entry.name);

// Objections listed before cold-calls on purpose: the "after" stage takes cold-calls first whatever the order of the list.
const STAGE_TIPS: Tip[] = [
  tip("Objection A", "objections.md"),
  tip("Objection B", "objections.md"),
  tip("Cold A", "cold-calls.md"),
  tip("Cold B", "cold-calls.md"),
  tip("Opener A", "openers.md"),
  tip("Opener B", "openers.md"),
  tip("Opener C", "openers.md"),
  tip("Reception A", "gatekeeper.md"),
  tip("Reception B", "gatekeeper.md"),
  tip("Reception C", "gatekeeper.md"),
  tip("Method A", "methods.md"),
];
const stageTip = (name: string): Tip => STAGE_TIPS.find((entry) => entry.name === name) as Tip;

describe("briefing tips", () => {
  const folderTips = readTips(TIPS_FOLDER);

  it("shows other tips for the next session and the same tips for the same session count", () => {
    const first = names(briefingTips(folderTips, null, 0, []));
    assert.deepEqual(names(briefingTips(folderTips, null, 0, [])), first);
    assert.notDeepEqual(names(briefingTips(folderTips, null, 1, [])), first);
    assert.equal(new Set(first).size, 3);
  });

  it("shows one tip per stage in call order: reception, opener, then cold-calls or objections", () => {
    assert.deepEqual([...CALL_FILES], ["cold-calls.md", "openers.md", "gatekeeper.md", "objections.md"]);
    for (let sessions = 0; sessions < 40; sessions += 1) {
      const shown = briefingTips(folderTips, null, sessions, []);
      assert.equal(shown.length, 3, `session ${sessions}`);
      assert.equal(shown[0]?.file, "gatekeeper.md");
      assert.equal(shown[1]?.file, "openers.md");
      assert.ok(["cold-calls.md", "objections.md"].includes(shown[2]?.file as string), `${shown[2]?.file} on session ${sessions}`);
    }
  });

  it("a stage with nothing cited rotates through its whole pool, cold-calls before objections", () => {
    const reception = [0, 1, 2, 3].map((sessions) => briefingTips(STAGE_TIPS, null, sessions, [])[0]?.name);
    assert.deepEqual(reception, ["Reception A", "Reception B", "Reception C", "Reception A"]);
    const after = [0, 1, 2, 3, 4].map((sessions) => briefingTips(STAGE_TIPS, null, sessions, [])[2]?.name);
    assert.deepEqual(after, ["Cold A", "Cold B", "Objection A", "Objection B", "Cold A"]);
  });

  it("a fix tip from an after-stage file comes first, takes that stage's place, and shows no second one", () => {
    const shown = briefingTips(STAGE_TIPS, stageTip("Objection B"), 0, []);
    assert.deepEqual(names(shown), ["Objection B", "Reception A", "Opener A"]);
    assert.equal(new Set(names(shown)).size, 3);
  });

  it("a gatekeeper fix replaces the reception tip: fix, then opener, then after", () => {
    assert.deepEqual(names(briefingTips(STAGE_TIPS, stageTip("Reception B"), 0, [])), ["Reception B", "Opener A", "Cold A"]);
  });

  it("an opener fix replaces the opener tip, and the fix is never repeated in its own stage", () => {
    for (let sessions = 0; sessions < 6; sessions += 1) {
      const shown = names(briefingTips(STAGE_TIPS, stageTip("Opener B"), sessions, []));
      assert.equal(shown[0], "Opener B");
      assert.equal(shown.length, 3);
      assert.equal(new Set(shown).size, 3, `session ${sessions}`);
    }
  });

  it("a fix tip from another file (methods.md) takes the after slot: fix, reception, opener", () => {
    assert.deepEqual(names(briefingTips(STAGE_TIPS, stageTip("Method A"), 0, [])), ["Method A", "Reception A", "Opener A"]);
  });

  it("never shows the three left-out tips as filler, over 41 sessions", () => {
    assert.equal(BRIEFING_LEFT_OUT.length, 3);
    for (const name of BRIEFING_LEFT_OUT) assert.ok(folderTips.some((entry) => entry.name === name), `not a heading of the folder: ${name}`);
    for (let sessions = 0; sessions <= 40; sessions += 1) {
      for (const entry of briefingTips(folderTips, null, sessions, [])) assert.ok(!BRIEFING_LEFT_OUT.includes(entry.name), `${entry.name} on session ${sessions}`);
    }
  });

  it("a left-out tip that is the fix is shown first", () => {
    const leftOut = folderTips.find((entry) => entry.name === BRIEFING_LEFT_OUT[1]) as Tip;
    const shown = briefingTips(folderTips, leftOut, 0, []);
    assert.equal(shown[0], leftOut);
    assert.equal(shown.length, 3);
  });

  it("a cited stage rotates through its cited tips only, most cited first", () => {
    const cited = ["Cold B", "Objection A", "Objection A"];
    const after = [0, 1, 2].map((sessions) => briefingTips(STAGE_TIPS, null, sessions, cited)[2]?.name);
    assert.deepEqual(after, ["Objection A", "Cold B", "Objection A"]);
    const reception = [0, 1, 2, 3].map((sessions) => briefingTips(STAGE_TIPS, null, sessions, cited)[0]?.name);
    assert.deepEqual(reception, ["Reception A", "Reception B", "Reception C", "Reception A"]); // nothing cited there: the whole pool
  });

  it("cited tips with the same count go in folder order, and a citation steers only its own stage", () => {
    const cited = ["Objection B", "Cold B", "Reception C"];
    assert.deepEqual([0, 1].map((sessions) => briefingTips(STAGE_TIPS, null, sessions, cited)[2]?.name), ["Cold B", "Objection B"]);
    assert.deepEqual([0, 1].map((sessions) => briefingTips(STAGE_TIPS, null, sessions, cited)[0]?.name), ["Reception C", "Reception C"]);
    assert.deepEqual([0, 1].map((sessions) => briefingTips(STAGE_TIPS, null, sessions, cited)[1]?.name), ["Opener A", "Opener B"]);
  });

  it("a cited name that is not a tip is ignored, as if nothing were cited", () => {
    for (let sessions = 0; sessions < 5; sessions += 1) {
      assert.deepEqual(briefingTips(STAGE_TIPS, null, sessions, ["Gone", "Gone", "Opener Z"]), briefingTips(STAGE_TIPS, null, sessions, []));
    }
  });

  it("a stage with no tips loaded is skipped without a crash", () => {
    const noReception = STAGE_TIPS.filter((entry) => entry.file !== "gatekeeper.md");
    assert.deepEqual(names(briefingTips(noReception, null, 0, [])), ["Opener A", "Cold A"]);
    assert.deepEqual(briefingTips([], null, 0, []), []);
    const lone = tip("Lone", "discovery.md");
    assert.deepEqual(briefingTips([lone, tip("Email", "email-writing.md")], lone, 0, []), [lone]);
  });

  it("leaves out tips of other files from the filler, even with the best score", () => {
    const tips = [tip("Best", "discovery.md", 4.9), ...STAGE_TIPS];
    for (let sessions = 0; sessions < 4; sessions += 1) assert.ok(!names(briefingTips(tips, null, sessions, [])).includes("Best"));
  });
});

describe("own reminders", () => {
  it("briefing.md opens with its three sample reminders", () => {
    assert.deepEqual(readReminders(BRIEFING_FILE).slice(0, 3), [
      "Tonality matters more than words.",
      "End your sentences with a down tone. Up tone sounds like a question and like asking for permission.",
      "Find out what they want to hear before you pitch.",
    ]);
  });

  it("takes the lines that start with a dash and skips the rest", async () => {
    const folder = await mkdtemp(join(tmpdir(), "powerhour-reminders-"));
    try {
      const file = join(folder, "briefing.md");
      await writeFile(file, "- One\r\n- \r\nNot a reminder\n-no space\n  - indented\n- Two  \n");
      assert.deepEqual(readReminders(file), ["One", "Two"]);
    } finally {
      await rm(folder, { recursive: true });
    }
  });
});

function insert(db: DatabaseSync, table: string, values: Record<string, SQLInputValue>): number {
  const columns = Object.keys(values);
  return Number(db.prepare(`INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`).run(...Object.values(values)).lastInsertRowid);
}

// A finished session with `conversations` conversations out of one more dial than that.
function finishedSession(db: DatabaseSync, conversations: number, over: Record<string, SQLInputValue> = {}): number {
  const id = insert(db, "session", { started_at: NOW, ended_at: NOW, icps: "[]", both_sides: 0, state: "{}", ...over });
  for (let index = 0; index < conversations; index += 1) {
    insert(db, "call", { session_id: id, e164: "+493023125678", direction: "out", started_at: NOW, result: "talked" });
  }
  insert(db, "call", { session_id: id, e164: "+493023125678", direction: "out", started_at: NOW, result: "no_answer" });
  return id;
}

describe("session goal", () => {
  it("is the median of a few conversation counts, an even count rounded up, and 3 with no history", () => {
    assert.equal(DEFAULT_GOAL, 3);
    assert.equal(medianGoal([]), 3);
    assert.equal(medianGoal([4]), 4);
    assert.equal(medianGoal([1, 6, 2]), 2);
    assert.equal(medianGoal([1, 2]), 2);
    assert.equal(medianGoal([1, 4]), 3);
    assert.equal(medianGoal([0, 0, 0, 5, 9]), 0);
  });

  it("is 3 with no sessions at all", () => {
    assert.equal(goalConversations(openDb(":memory:")), 3);
  });

  it("is the median of 3 sessions of history", () => {
    const db = openDb(":memory:");
    for (const conversations of [2, 9, 4]) finishedSession(db, conversations);
    assert.equal(goalConversations(db), 4);
  });

  it("uses the last 5 of 7 sessions", () => {
    assert.equal(GOAL_SESSIONS, 5);
    const db = openDb(":memory:");
    for (const conversations of [30, 30, 1, 2, 3, 4, 5]) finishedSession(db, conversations);
    assert.equal(goalConversations(db), 3); // median of 1..5; the two old 30s are out
  });

  it("leaves out the running session, a start that failed its checks and inbound conversations", () => {
    const db = openDb(":memory:");
    finishedSession(db, 6);
    finishedSession(db, 8, { ended_at: null }); // still open
    insert(db, "session", { started_at: NOW, ended_at: NOW, icps: "[]", both_sides: 0, state: "{}" }); // failed start: no dial
    const withInbound = finishedSession(db, 2);
    insert(db, "call", { session_id: withInbound, e164: "+493023125678", direction: "in", started_at: NOW, result: "talked" });
    assert.equal(goalConversations(db), 4); // median of 6 and 2
  });
});

describe("briefing answer", () => {
  const TIPS: Tip[] = [tip("Low", "openers.md", 2.6), tip("Best", "cold-calls.md", 4.1), tip("Mid", "gatekeeper.md", 3.3), tip("Fixed", "discovery.md", 3.0)];
  const FIX: FixOutput = { fix: "Ask the permission question before you pitch.", tip_name: "Fixed", why: "Three notes say you pitched at once." };

  it("shows today's fix first with its tip, and the skill is the fix sentence", () => {
    const db = openDb(":memory:");
    insert(db, "session", { started_at: NOW, icps: "[]", both_sides: 0, state: "{}", fix: JSON.stringify(FIX), skill: FIX.fix });
    const answer = briefingAnswer(db, TIPS, ["Reminder"], NOW);
    assert.equal(answer.skill, FIX.fix);
    assert.deepEqual(answer.personalFix, { why: FIX.why, tip: TIPS[3] });
    assert.equal(answer.tips[0]?.name, "Fixed");
    assert.equal(answer.tips.length, 3);
    assert.deepEqual(answer.ownReminders, ["Reminder"]);
    assert.equal(answer.goal, 3);
  });

  it("rotates the tips by the number of session rows: 2 sessions reach briefingTips as sessionCount 2", () => {
    const db = openDb(":memory:");
    const none = briefingAnswer(db, STAGE_TIPS, [], NOW).tips;
    assert.deepEqual(none, briefingTips(STAGE_TIPS, null, 0, []));
    insert(db, "session", { started_at: NOW, icps: "[]", both_sides: 0, state: "{}" });
    insert(db, "session", { started_at: NOW, icps: "[]", both_sides: 0, state: "{}" });
    const two = briefingAnswer(db, STAGE_TIPS, [], NOW).tips;
    assert.deepEqual(two, briefingTips(STAGE_TIPS, null, 2, []));
    assert.deepEqual(names(two), ["Reception C", "Opener C", "Objection A"]);
    assert.notDeepEqual(two, none);
    assert.deepEqual(briefingAnswer(db, STAGE_TIPS, [], "2026-12-03T09:00:00.000Z").tips, two); // the next day alone changes nothing
  });

  // A reviewed call whose me_fix lines name `tipNames` (null = a line with no tip).
  function reviewCiting(db: DatabaseSync, tipNames: (string | null)[]): void {
    const callId = insert(db, "call", { e164: "+493023125678", direction: "out", started_at: NOW, result: "talked" });
    const meFix = tipNames.map((tipName) => ({ line: "Too fast", tip_name: tipName }));
    insert(db, "review", { call_id: callId, ai: JSON.stringify({ me_fix: meFix }), decision: "email", reason: "r" });
  }

  it("steers a stage to the tips of the newest 20 reviews' me_fix lines; the 21st-oldest is not counted", () => {
    const db = openDb(":memory:");
    reviewCiting(db, ["Cold A", "Cold A"]); // the oldest review: out of the window
    for (let review = 0; review < 20; review += 1) reviewCiting(db, review === 0 ? ["Objection B", null] : []);
    // Counted, the oldest review's "Cold A" (twice) would be the most cited and show first at session count 0.
    assert.equal(briefingAnswer(db, STAGE_TIPS, [], NOW).tips[2]?.name, "Objection B");
  });

  it("counts a tip once per citation across the window", () => {
    const db = openDb(":memory:");
    reviewCiting(db, ["Cold A"]);
    reviewCiting(db, ["Cold B", "Cold B"]);
    assert.equal(briefingAnswer(db, STAGE_TIPS, [], NOW).tips[2]?.name, "Cold B"); // session count 0: the most cited first
  });

  it("says 'no matching tip' (tip null) when the fix names a tip that is not in the list or none", () => {
    const db = openDb(":memory:");
    insert(db, "session", { started_at: NOW, icps: "[]", both_sides: 0, state: "{}", fix: JSON.stringify({ ...FIX, tip_name: "Gone" }), skill: FIX.fix });
    const unknown = briefingAnswer(db, TIPS, [], NOW);
    assert.deepEqual(unknown.personalFix, { why: FIX.why, tip: null });
    assert.ok(!names(unknown.tips).includes("Gone"));
    db.prepare("UPDATE session SET fix = ?").run(JSON.stringify({ ...FIX, tip_name: null }));
    assert.deepEqual(briefingAnswer(db, TIPS, [], NOW).personalFix, { why: FIX.why, tip: null });
  });

  it("shows no fix when there is none, or the last one is from an earlier day", () => {
    const db = openDb(":memory:");
    const none = briefingAnswer(db, TIPS, [], NOW);
    assert.deepEqual([none.skill, none.personalFix], [null, null]);
    insert(db, "session", { started_at: "2026-12-01T09:00:00.000Z", icps: "[]", both_sides: 0, state: "{}", fix: JSON.stringify(FIX), skill: FIX.fix });
    const old = briefingAnswer(db, TIPS, [], NOW);
    assert.deepEqual([old.skill, old.personalFix], [null, null]);
  });

  it("a later session of the day shows the day's fix, and the Berlin day decides, not UTC", () => {
    const db = openDb(":memory:");
    insert(db, "session", { started_at: "2026-12-01T23:30:00.000Z", icps: "[]", both_sides: 0, state: "{}", fix: JSON.stringify(FIX), skill: FIX.fix }); // 00:30 on 2 Dec in Berlin
    insert(db, "session", { started_at: NOW, icps: "[]", both_sides: 0, state: "{}" });
    assert.equal(briefingAnswer(db, TIPS, [], NOW).skill, FIX.fix);
  });
});
