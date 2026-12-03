import assert from "node:assert/strict";
import { test } from "node:test";
import type { BriefOutput, Review, ReviewAnswer, Transcripts } from "../shared/types.ts";
import type { KeyEventLike } from "./keys.ts";
import {
  PREVIEW_LINES,
  berlinLocalToIso,
  berlinStamp,
  briefView,
  changeBody,
  conversationsText,
  decisionLabel,
  icpLine,
  inviteSentText,
  meetingBody,
  moveIndex,
  needsPolling,
  noAnswersText,
  pickUpText,
  previewLines,
  replaceReview,
  reviewKeyAction,
  talkTimeText,
  tippedText,
  transcriptView,
} from "./review.ts";

function review(callId: number, overrides: Partial<Review> = {}): Review {
  return {
    callId,
    startedAt: "2026-12-03T08:00:00.000Z",
    who: "Anna Beispiel, Inhaberin, Muster GmbH",
    e164: "+493023125678",
    direction: "out",
    talkSeconds: 133,
    noteMissing: false,
    audioPartial: false,
    transcripts: null,
    ai: null,
    decision: null,
    reason: null,
    callbackAt: null,
    status: null,
    blocked: false,
    job: null,
    meeting: null,
    brief: null,
    ...overrides,
  };
}

function answer(conversations: Review[]): ReviewAnswer {
  return {
    stats: { goal: null, conversations: conversations.length, dials: 0, pickUpRate: null, pauses: [], blocks: [], perIcp: [] },
    conversations,
    noAnswers: 0,
    worst: null,
  };
}

function press(key: string, overrides: Partial<KeyEventLike> = {}): KeyEventLike {
  return { key, ctrlKey: false, metaKey: false, altKey: false, repeat: false, target: null, ...overrides };
}

const FIRST_OF_THREE = { formOpen: false, index: 0, count: 3 };
const LAST_OF_THREE = { formOpen: false, index: 2, count: 3 };

// --- the change form ---

test("changeBody refuses a change without a reason and sends nothing", () => {
  assert.equal(changeBody({ decision: "email", callbackLocal: "", reason: "" }), "A reason is required.");
  assert.equal(changeBody({ decision: "callback", callbackLocal: "2026-12-03T09:00", reason: "   " }), "A reason is required.");
});

test("changeBody refuses a callback without a time", () => {
  assert.equal(changeBody({ decision: "callback", callbackLocal: "", reason: "asked for Thursday" }), "A callback needs a time.");
});

test("changeBody drops the time of a decision that is not a callback", () => {
  assert.deepEqual(changeBody({ decision: "email", callbackLocal: "2026-12-03T09:00", reason: " wants it in writing " }), {
    action: "change",
    decision: "email",
    reason: "wants it in writing",
  });
});

test("changeBody sends a callback with its time as UTC and the trimmed reason", () => {
  assert.deepEqual(changeBody({ decision: "callback", callbackLocal: "2026-12-03T09:00", reason: " Thursday " }), {
    action: "change",
    decision: "callback",
    callbackAt: "2026-12-03T08:00:00.000Z",
    reason: "Thursday",
  });
});

test("changeBody refuses a callback time that is not a Berlin time", () => {
  assert.equal(changeBody({ decision: "callback", callbackLocal: "2026-03-29T02:30", reason: "x" }), "That is not a valid Berlin time.");
});

test("berlinLocalToIso reads a winter time as UTC+1", () => {
  assert.equal(berlinLocalToIso("2026-12-03T09:00"), "2026-12-03T08:00:00.000Z");
});

test("berlinLocalToIso reads a summer time as UTC+2", () => {
  assert.equal(berlinLocalToIso("2026-07-03T09:00"), "2026-07-03T07:00:00.000Z");
});

test("berlinLocalToIso reads the repeated autumn hour as the earlier one", () => {
  assert.equal(berlinLocalToIso("2026-10-25T02:30"), "2026-10-25T00:30:00.000Z");
});

test("berlinLocalToIso refuses the hour skipped in spring, a 30 February and a malformed value", () => {
  assert.equal(berlinLocalToIso("2026-03-29T02:30"), null);
  assert.equal(berlinLocalToIso("2026-02-30T09:00"), null);
  assert.equal(berlinLocalToIso("2026-12-03 09:00"), null);
  assert.equal(berlinLocalToIso("2026-12-03T09:00:30"), null);
  assert.equal(berlinLocalToIso(""), null);
});

// --- the meeting area ---

test("meetingBody sends an empty body when the field is empty and no slot was picked", () => {
  assert.deepEqual(meetingBody({ emailText: "", start: null }), {});
  assert.deepEqual(meetingBody({ emailText: "   ", start: null }), {});
});

test("meetingBody sends the trimmed address and the picked slot", () => {
  assert.deepEqual(meetingBody({ emailText: " anna@example.com ", start: null }), { email: "anna@example.com" });
  assert.deepEqual(meetingBody({ emailText: "anna@example.com", start: "2026-12-04T09:00:00.000+01:00" }), {
    email: "anna@example.com",
    start: "2026-12-04T09:00:00.000+01:00",
  });
  assert.deepEqual(meetingBody({ emailText: "", start: "2026-12-04T09:00:00.000+01:00" }), { start: "2026-12-04T09:00:00.000+01:00" });
});

test("meetingBody refuses text that is not an address and sends nothing", () => {
  for (const emailText of ["anna", "anna@firma", "anna@", "@firma.de", "an na@example.org", "anna at firma-eins.de"]) {
    assert.equal(meetingBody({ emailText, start: null }), "That is not an email address.", emailText);
  }
});

test("inviteSentText says when the invite went out and for which time, in Berlin time", () => {
  const text = inviteSentText({ start: "2026-12-03T08:00:00.000Z", inviteSentAt: "2026-12-02T09:00:00.000Z", held: true });
  assert.match(text ?? "", /^Invite sent .*Wed.*10:00 \(Berlin\) for .*Thu.*09:00 \(Berlin\)$/);
});

test("inviteSentText is null without a meeting or before the invite, so the button shows", () => {
  assert.equal(inviteSentText(null), null);
  assert.equal(inviteSentText({ start: "2026-12-03T08:00:00.000Z", inviteSentAt: null, held: true }), null);
});

// --- text ---

test("conversationsText shows 0 conversations when the goal is unknown", () => {
  assert.equal(conversationsText({ conversations: 0, goal: null }), "0 conversations");
});

test("conversationsText sets conversations against the goal", () => {
  assert.equal(conversationsText({ conversations: 3, goal: 4 }), "3 conversations · goal 4");
  assert.equal(conversationsText({ conversations: 1, goal: null }), "1 conversation");
});

test("pickUpText shows a dash for no dials and a whole percent otherwise", () => {
  assert.equal(pickUpText(null), "–");
  assert.equal(pickUpText(0), "0%");
  assert.equal(pickUpText(0.625), "63%");
  assert.equal(pickUpText(1), "100%");
});

test("noAnswersText hides at 0 and says retries are planned otherwise", () => {
  assert.equal(noAnswersText(0), null);
  assert.equal(noAnswersText(24), "24 other calls, retries planned");
  assert.equal(noAnswersText(1), "1 other call, retries planned");
});

test("icpLine names the dials and conversations of one ICP", () => {
  assert.equal(icpLine({ icp: "Handwerk", dials: 12, conversations: 1 }), "Handwerk: 12 dials · 1 conversation");
});

test("talkTimeText shows minutes and seconds", () => {
  assert.equal(talkTimeText(133), "02:13");
});

test("tippedText names the tip, or says there is none", () => {
  assert.equal(tippedText({ line: "Asked for the meeting", tip_name: "Close" }), "Asked for the meeting · tip: Close");
  assert.equal(tippedText({ line: "Spoke too fast", tip_name: null }), "Spoke too fast (no tip)");
});

const BRIEF: BriefOutput = {
  goal: "Leave the call with a date for a trial run on one job site.",
  opening: { words: "Guten Tag Herr Beispiel, schön, dass wir uns sprechen.", tip_name: "Agenda first" },
  questions: [
    { words: "Wie planen Sie Ihre Baustellen heute?", tip_name: "Open question" },
    { words: "Was kostet Sie ein ausgefallener Termin?", tip_name: "Cost of the problem" },
    { words: "Wer entscheidet außer Ihnen mit?", tip_name: "Decision process" },
  ],
  facts_used: [],
};

test("briefView: no brief shows nothing", () => {
  assert.equal(briefView(null), null);
});

test("briefView: the goal, the opening and the three numbered questions each carry their tip name", () => {
  assert.deepEqual(briefView(BRIEF), {
    goal: "Leave the call with a date for a trial run on one job site.",
    opening: { words: "Guten Tag Herr Beispiel, schön, dass wir uns sprechen.", tip: "Agenda first" },
    questions: [
      { number: 1, words: "Wie planen Sie Ihre Baustellen heute?", tip: "Open question" },
      { number: 2, words: "Was kostet Sie ein ausgefallener Termin?", tip: "Cost of the problem" },
      { number: 3, words: "Wer entscheidet außer Ihnen mit?", tip: "Decision process" },
    ],
  });
});

test("briefView: a brief with no questions shows an empty question list", () => {
  assert.deepEqual(briefView({ ...BRIEF, questions: [] })?.questions, []);
});

test("berlinStamp shows Berlin wall-clock time, not UTC", () => {
  const stamp = berlinStamp("2026-12-03T08:00:00.000Z");
  assert.match(stamp, /09:00/);
  assert.match(stamp, /\(Berlin\)$/);
});

test("decisionLabel names every decision and refuses an unknown one", () => {
  assert.equal(decisionLabel("callback"), "Call again");
  assert.equal(decisionLabel("do_not_call"), "Do not call");
  assert.throws(() => decisionLabel("spam" as never));
});

// --- transcripts ---

const MIC_AND_OTHER: Transcripts = {
  mic: [
    { start: 0, end: 3, text: "Guten Tag, hier ist Hans." },
    { start: 65, end: 70, text: "  Passt Donnerstag?  " },
    { start: 80, end: 81, text: "   " },
  ],
  note: [{ start: 2, end: 6, text: "Rückruf Donnerstag neun" }],
  other: [{ start: 4, end: 9, text: "Ja, gerne." }],
};

test("transcriptView gives mine only when the other side was not recorded", () => {
  const view = transcriptView({ ...MIC_AND_OTHER, other: null });
  assert.equal(view.other, null);
  assert.deepEqual(view.mine, ["00:00  Guten Tag, hier ist Hans.", "01:05  Passt Donnerstag?"]);
});

test("transcriptView keeps both sides and the note as separate blocks, each on its own clock", () => {
  const view = transcriptView(MIC_AND_OTHER);
  assert.deepEqual(view.other, ["00:04  Ja, gerne."]);
  assert.deepEqual(view.note, ["00:02  Rückruf Donnerstag neun"]);
});

test("transcriptView returns an empty note for a missing note", () => {
  assert.deepEqual(transcriptView({ ...MIC_AND_OTHER, note: [] }).note, []);
});

test("previewLines cuts a long transcript to the first 6 lines and counts the rest", () => {
  const lines = Array.from({ length: 100 }, (_, index) => `line ${index}`);
  const cut = previewLines(lines, false);
  assert.equal(PREVIEW_LINES, 6);
  assert.deepEqual(cut.shown, lines.slice(0, 6));
  assert.equal(cut.hidden, 94);
});

test("previewLines shows everything when expanded or when it already fits", () => {
  const lines = Array.from({ length: 10 }, (_, index) => `line ${index}`);
  assert.equal(previewLines(lines, true).shown.length, 10);
  assert.equal(previewLines(lines, true).hidden, 0);
  assert.deepEqual(previewLines(lines.slice(0, 6), false), { shown: lines.slice(0, 6), hidden: 0 });
});

// --- the answer ---

test("replaceReview swaps one card in place and keeps the call order", () => {
  const original = answer([review(7), review(3), review(9)]);
  const updated = review(3, { status: "approved" });
  const next = replaceReview(original, updated);
  assert.deepEqual(
    next.conversations.map((card) => card.callId),
    [7, 3, 9],
  );
  assert.equal(next.conversations[1]?.status, "approved");
  assert.equal(original.conversations[1]?.status, null);
});

test("needsPolling is true while any card's job is queued or running", () => {
  const job = (status: "queued" | "running" | "failed") => ({ id: 1, kind: "transcribe" as const, status, error: null });
  assert.equal(needsPolling(answer([review(1), review(2, { job: job("queued") })])), true);
  assert.equal(needsPolling(answer([review(1, { job: job("running") })])), true);
});

test("needsPolling stops when every job is done or failed", () => {
  const failed = { id: 1, kind: "review" as const, status: "failed" as const, error: "claude timed out" };
  assert.equal(needsPolling(answer([review(1), review(2, { job: failed })])), false);
  assert.equal(needsPolling(answer([])), false);
});

// --- keys ---

test("reviewKeyAction maps Enter to approve, C to change and the arrows to down and up", () => {
  assert.equal(reviewKeyAction(press("Enter"), FIRST_OF_THREE), "approve");
  assert.equal(reviewKeyAction(press("c"), FIRST_OF_THREE), "change");
  assert.equal(reviewKeyAction(press("C"), FIRST_OF_THREE), "change");
  assert.equal(reviewKeyAction(press("ArrowDown"), FIRST_OF_THREE), "down");
  assert.equal(reviewKeyAction(press("ArrowUp"), FIRST_OF_THREE), "up");
});

test("reviewKeyAction sends next with N only on the last card", () => {
  assert.equal(reviewKeyAction(press("n"), FIRST_OF_THREE), null);
  assert.equal(reviewKeyAction(press("n"), { formOpen: false, index: 1, count: 3 }), null);
  assert.equal(reviewKeyAction(press("n"), LAST_OF_THREE), "next");
});

test("reviewKeyAction lets N through when there is no conversation to review", () => {
  assert.equal(reviewKeyAction(press("n"), { formOpen: false, index: 0, count: 0 }), "next");
  assert.equal(reviewKeyAction(press("Enter"), { formOpen: false, index: 0, count: 0 }), null);
  assert.equal(reviewKeyAction(press("c"), { formOpen: false, index: 0, count: 0 }), null);
});

test("reviewKeyAction does nothing while a text field has focus", () => {
  for (const tagName of ["INPUT", "TEXTAREA", "SELECT"]) {
    for (const key of ["Enter", "c", "n", "ArrowDown"]) {
      assert.equal(reviewKeyAction(press(key, { target: { tagName } }), LAST_OF_THREE), null, `${tagName} ${key}`);
    }
  }
  assert.equal(reviewKeyAction(press("Enter", { target: { tagName: "DIV", isContentEditable: true } }), FIRST_OF_THREE), null);
});

test("reviewKeyAction does nothing while the change form is open", () => {
  for (const key of ["Enter", "c", "n", "ArrowDown", "ArrowUp"]) {
    assert.equal(reviewKeyAction(press(key), { formOpen: true, index: 2, count: 3 }), null, key);
  }
});

test("reviewKeyAction leaves Enter to a focused button or link so a card is approved once", () => {
  assert.equal(reviewKeyAction(press("Enter", { target: { tagName: "BUTTON" } }), FIRST_OF_THREE), null);
  assert.equal(reviewKeyAction(press("Enter", { target: { tagName: "A" } }), FIRST_OF_THREE), null);
  assert.equal(reviewKeyAction(press("c", { target: { tagName: "BUTTON" } }), FIRST_OF_THREE), "change");
});

test("reviewKeyAction ignores browser shortcuts, auto-repeat and other keys", () => {
  assert.equal(reviewKeyAction(press("c", { ctrlKey: true }), FIRST_OF_THREE), null);
  assert.equal(reviewKeyAction(press("Enter", { repeat: true }), FIRST_OF_THREE), null);
  assert.equal(reviewKeyAction(press("h"), FIRST_OF_THREE), null);
  assert.equal(reviewKeyAction(press("5"), FIRST_OF_THREE), null);
});

test("moveIndex steps one card and stops at both ends", () => {
  assert.equal(moveIndex(0, 3, 1), 1);
  assert.equal(moveIndex(2, 3, 1), 2);
  assert.equal(moveIndex(0, 3, -1), 0);
  assert.equal(moveIndex(0, 0, 1), 0);
});
