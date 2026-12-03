import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { KeyBody, PickResult } from "../shared/types.ts";
import type { PhoneEvent } from "./phone.ts";
import { GAP_MS, HOUR_MS, HOUR_OVER_REASON, INITIAL_STATE, LIST_EMPTY_REASON, PHONE_LOST_REASON, PRACTICE_MS, PREP_POLL_MS, PREP_WAIT_MS, READ_MS, RING_MS, next } from "./session.ts";
import type { Effect, Event, Hour, SessionState, Step, TimerName } from "./session.ts";

const T0 = "2026-11-28T10:00:00.000Z"; // the hour starts, the first number is dialed
const T1 = "2026-11-28T10:00:07.000Z"; // answered
const T2 = "2026-11-28T10:01:07.000Z"; // the call ends
const T3 = "2026-11-28T10:01:27.000Z"; // the gap ends
const T4 = "2026-11-28T10:11:27.000Z"; // ten minutes later
const HOUR_END = "2026-11-28T11:00:30.000Z"; // past the 60 minutes that began at T0
const WAITED_59_999 = "2026-11-28T10:00:59.999Z"; // a prep wait that began at T0
const WAITED_60_000 = "2026-11-28T10:01:00.000Z";
const T_READ_ENDS = "2026-11-28T10:00:20.000Z"; // the preview that began at T0 dials 20 s later
const ICPS = ["Handwerk", "Steuerberater"];
const TARGET = { kind: "call", numberId: 5, personId: 2, reason: "new" } as const;
const SPENT_AT_T3 = 87_000; // T0 to T3
const HOUR_LEFT_AT_T3 = HOUR_MS - SPENT_AT_T3;

const begin = (bothSides = true): Event => ({ kind: "begin", icps: ICPS, bothSides });
const checksOk: Event = { kind: "checks", ok: true, reasons: [{ name: "phone", status: "ok", text: "phone connected" }] };
const phone = (event: PhoneEvent): Event => ({ kind: "phone", event });
const key = (body: KeyBody): Event => ({ kind: "key", key: body });
const nextKey = key({ key: "next" });
const timer = (name: TimerName): Event => ({ kind: "timer", name });
const picked = (result: PickResult, prepPending: string | null = null): Event => ({ kind: "picked", result, prepPending });

// Runs events in order; each is [event, time]. Returns every step so a test can look at any of them.
function run(events: [Event, string?][], from: SessionState = INITIAL_STATE): Step[] {
  const steps: Step[] = [];
  let state = from;
  for (const [event, at] of events) {
    const step = next(state, event, at ?? T0);
    steps.push(step);
    state = step.state;
  }
  return steps;
}

const last = (steps: Step[]): Step => steps[steps.length - 1] as Step;
const toReady = (bothSides = true): [Event, string?][] => [[begin(bothSides)], [checksOk], [nextKey], [nextKey]];
const toPicking = (bothSides = true): [Event, string?][] => [...toReady(bothSides), [nextKey, T0]];
const toPreview = (bothSides = true): [Event, string?][] => [...toPicking(bothSides), [picked(TARGET), T0]];
const toRinging = (bothSides = true): [Event, string?][] => [...toPreview(bothSides), [timer("read"), T0]];
const toTalking = (bothSides = true): [Event, string?][] => [...toRinging(bothSides), [phone({ kind: "answered" }), T1]];
const toGap = (bothSides = true): [Event, string?][] => [...toTalking(bothSides), [phone({ kind: "ended" }), T2]];
const stateAfter = (events: [Event, string?][]): SessionState => last(run(events)).state;

describe("start, checking, briefing, practice, ready", () => {
  it("moves from start to checking with the chosen ICPs and runs the checks", () => {
    const step = next(INITIAL_STATE, begin(false), T0);
    assert.deepEqual(step, { state: { kind: "checking", icps: ICPS, bothSides: false }, effects: [{ kind: "runChecks" }] });
  });

  it("ignores everything but begin while in start", () => {
    for (const event of [key({ key: "hangup" }), key({ key: "next" }), key({ key: "pause", value: "x" }), timer("ring"), phone({ kind: "lost", reason: "x" }), checksOk, picked(TARGET)]) {
      assert.deepEqual(next(INITIAL_STATE, event, T0), { state: INITIAL_STATE, effects: [] });
    }
  });

  it("returns to start with the reasons when the checks failed, and ends the session", () => {
    const failure = { name: "phone", status: "fail", text: "no phone found" } as const;
    const step = last(run([[begin()], [{ kind: "checks", ok: false, reasons: [failure] }]]));
    assert.deepEqual(step, { state: { kind: "start", checks: [failure] }, effects: [{ kind: "endSession" }] });
  });

  it("goes from checking to briefing when the checks pass", () => {
    const step = last(run([[begin()], [checksOk]]));
    assert.deepEqual(step, { state: { kind: "briefing", icps: ICPS, bothSides: true }, effects: [] });
  });

  it("ignores keys and phone events while checking", () => {
    const checking = next(INITIAL_STATE, begin(), T0).state;
    for (const event of [key({ key: "pause", value: "x" }), key({ key: "hangup" }), nextKey, phone({ kind: "lost", reason: "x" })]) {
      assert.deepEqual(next(checking, event, T0), { state: checking, effects: [] });
    }
  });

  it("the key next leaves the briefing for the 5-minute practice", () => {
    const step = last(run([[begin()], [checksOk], [nextKey]]));
    assert.deepEqual(step, { state: { kind: "practice", icps: ICPS, bothSides: true }, effects: [{ kind: "timer", name: "practice", ms: 300_000 }] });
  });

  it("arrives with the practice timer at 5 min and the hour at 60 min", () => {
    assert.equal(PRACTICE_MS, 300_000);
    assert.equal(HOUR_MS, 3_600_000);
  });

  it("practice ends by the key next or by its timer, and goes to ready", () => {
    for (const event of [nextKey, timer("practice")]) {
      const step = last(run([[event]], stateAfter([[begin()], [checksOk], [nextKey]])));
      assert.deepEqual(step, { state: { kind: "ready", icps: ICPS, bothSides: true }, effects: [{ kind: "cancelTimer", name: "practice" }] });
    }
  });

  it("ready starts the hour on the key next: the 60-minute timer, then the first pick", () => {
    const step = last(run(toPicking()));
    assert.deepEqual(step.state, { kind: "picking", icps: ICPS, bothSides: true, hour: { leftMs: HOUR_MS, runningSince: T0 }, prepWaitSince: null, waitingFor: null });
    assert.deepEqual(step.effects, [{ kind: "timer", name: "hour", ms: 3_600_000 }, { kind: "pick", icps: ICPS }]);
  });

  it("ready goes back to start on the key back and ends the session", () => {
    assert.deepEqual(next(stateAfter(toReady()), { kind: "key", key: { key: "back" } }, T0), { state: { kind: "start", checks: [] }, effects: [{ kind: "endSession" }] });
  });

  it("ignores hangup, digits and the practice timer in the briefing, the practice and ready", () => {
    const states = [stateAfter([[begin()], [checksOk]]), stateAfter([[begin()], [checksOk], [nextKey]]), stateAfter(toReady())];
    for (const state of states) {
      for (const event of [key({ key: "hangup" }), key({ key: "digit", value: "1" }), timer("ring"), timer("gap"), phone({ kind: "answered" })]) {
        assert.deepEqual(next(state, event, T0), { state, effects: [] }, `${state.kind} ${event.kind}`);
      }
    }
  });

  it("the briefing and the practice have no pause: the key is ignored", () => {
    for (const state of [stateAfter([[begin()], [checksOk]]), stateAfter([[begin()], [checksOk], [nextKey]])]) {
      assert.deepEqual(next(state, key({ key: "pause", value: "x" }), T0), { state, effects: [] });
    }
  });
});

describe("picking", () => {
  it("a picked call whose prep is not pending goes to the preview: the row opens, the 20 s read timer runs, nothing is dialed", () => {
    const step = last(run(toPreview()));
    assert.deepEqual(step.state, {
      kind: "preview", icps: ICPS, bothSides: true, hour: { leftMs: HOUR_MS, runningSince: T0 }, pausePending: null, hourEnded: false,
      ringingSince: T0, inboundFrom: null, dialAt: T_READ_ENDS,
    });
    assert.deepEqual(step.effects, [{ kind: "openCall", target: TARGET }, { kind: "timer", name: "read", ms: 20_000 }]);
    assert.equal(step.effects.some((effect) => effect.kind === "dial"), false);
  });

  it("arrives with the read time at 20 s, the ring timer at 25 s and the gap timer at 20 s", () => {
    assert.equal(READ_MS, 20_000);
    assert.equal(RING_MS, 25_000);
    assert.equal(GAP_MS, 20_000);
  });

  it("an empty list ends the hour early: over with the reason and the next due callback, the hour timer cancelled", () => {
    const step = last(run([...toPicking(), [picked({ kind: "empty", nextAt: "2026-11-28T14:00:00.000Z" }), T0]]));
    assert.deepEqual(step.state, { kind: "over", icps: ICPS, bothSides: true, reason: LIST_EMPTY_REASON, nextAt: "2026-11-28T14:00:00.000Z" });
    assert.deepEqual(step.effects, [{ kind: "cancelTimer", name: "hour" }]);
  });

  it("an empty list without a callback waiting has nextAt null", () => {
    const step = last(run([...toPicking(), [picked({ kind: "empty", nextAt: null })]]));
    assert.equal((step.state as { nextAt: string | null }).nextAt, null);
  });

  it("the hour timer in picking goes over at once", () => {
    const step = last(run([...toPicking(), [timer("hour"), T4]]));
    assert.deepEqual(step.state, { kind: "over", icps: ICPS, bothSides: true, reason: HOUR_OVER_REASON, nextAt: null });
  });

  it("arrives with the prep wait cap at 60 s and its poll at 2 s", () => {
    assert.equal(PREP_WAIT_MS, 60_000);
    assert.equal(PREP_POLL_MS, 2_000);
  });

  it("a picked call whose prep is pending waits: still picking, the wait starts now, the poll timer runs, nothing is dialed", () => {
    const step = last(run([...toPicking(), [picked(TARGET, "Muster GmbH"), T0]]));
    assert.deepEqual(step.state, { kind: "picking", icps: ICPS, bothSides: true, hour: { leftMs: HOUR_MS, runningSince: T0 }, prepWaitSince: T0, waitingFor: "Muster GmbH" });
    assert.deepEqual(step.effects, [{ kind: "timer", name: "prepWait", ms: 2_000 }]);
  });

  it("keeps waiting at 59 999 ms and keeps the wait's start", () => {
    const step = last(run([...toPicking(), [picked(TARGET, "Muster GmbH"), T0], [picked(TARGET, "Muster GmbH"), WAITED_59_999]]));
    assert.equal(step.state.kind === "picking" && step.state.prepWaitSince, T0);
    assert.deepEqual(step.effects, [{ kind: "timer", name: "prepWait", ms: 2_000 }]);
  });

  it("at 60 000 ms the card is shown with whatever prep exists, even while it is still pending: preview, not ringing", () => {
    const step = last(run([...toPicking(), [picked(TARGET, "Muster GmbH"), T0], [picked(TARGET, "Muster GmbH"), WAITED_60_000]]));
    assert.equal(step.state.kind, "preview");
    assert.deepEqual(step.effects, [{ kind: "openCall", target: TARGET }, { kind: "timer", name: "read", ms: 20_000 }]);
  });

  it("a picked call with no prep pending goes to the preview at once, also when it waited before", () => {
    const step = last(run([...toPicking(), [picked(TARGET, "Muster GmbH"), T0], [picked(TARGET, null), T1]]));
    assert.equal(step.state.kind, "preview");
    assert.deepEqual(step.effects, [{ kind: "openCall", target: TARGET }, { kind: "timer", name: "read", ms: 20_000 }]);
  });

  it("an empty list while waiting is over, as without a wait", () => {
    const step = last(run([...toPicking(), [picked(TARGET, "Muster GmbH"), T0], [picked({ kind: "empty", nextAt: null }), T1]]));
    assert.deepEqual(step.state, { kind: "over", icps: ICPS, bothSides: true, reason: LIST_EMPTY_REASON, nextAt: null });
  });

  it("the prepWait timer in picking picks again with the state's ICPs", () => {
    const waiting = stateAfter([...toPicking(), [picked(TARGET, "Muster GmbH"), T0]]);
    assert.deepEqual(next(waiting, timer("prepWait"), T1), { state: waiting, effects: [{ kind: "pick", icps: ICPS }] });
  });

  it("the hour timer while waiting is over and cancels the poll", () => {
    const step = last(run([...toPicking(), [picked(TARGET, "Muster GmbH"), T0], [timer("hour"), HOUR_END]]));
    assert.equal(step.state.kind, "over");
    assert.deepEqual(step.effects, [{ kind: "cancelTimer", name: "prepWait" }, { kind: "cancelTimer", name: "hour" }]);
  });

  it("the pause key while waiting pauses and cancels the poll", () => {
    const step = last(run([...toPicking(), [picked(TARGET, "Muster GmbH"), T0], [key({ key: "pause", value: "lunch" }), T1]]));
    assert.equal(step.state.kind, "paused");
    assert.deepEqual(step.effects, [{ kind: "cancelTimer", name: "prepWait" }, { kind: "cancelTimer", name: "hour" }, { kind: "logPause", reason: "lunch" }]);
  });

  it("the prepWait timer while paused changes nothing", () => {
    const paused = stateAfter([...toPicking(), [key({ key: "pause", value: "lunch" }), T1]]);
    assert.deepEqual(next(paused, timer("prepWait"), T2), { state: paused, effects: [] });
  });

  it("the next pick after a call starts a new wait: afterCall leaves picking with no wait", () => {
    const steps = run([...toPicking(), [picked(TARGET, "Muster GmbH"), T0], [picked(TARGET, null), T0], [timer("read"), T0], [phone({ kind: "unanswered", cause: "no_answer" }), T1]]);
    const { state } = last(steps);
    assert.equal(state.kind === "picking" && state.prepWaitSince, null);
    assert.equal(state.kind === "picking" && state.waitingFor, null);
  });

  it("a wait interrupted by an inbound call that nobody answers starts afresh, so the cap does not carry over", () => {
    const steps = run([
      ...toPicking(), [picked(TARGET, "Muster GmbH"), T0], [phone({ kind: "incoming", number: "+496990009402" }), T1], [phone({ kind: "unanswered", cause: "no_answer" }), T4],
    ]);
    const { state } = last(steps);
    assert.equal(state.kind === "picking" && state.prepWaitSince, null);
    assert.deepEqual(last(steps).effects, [{ kind: "missedInbound" }, { kind: "pick", icps: ICPS }]);
  });

  it("ignores hangup and digits while picking", () => {
    const state = stateAfter(toPicking());
    for (const event of [key({ key: "hangup" }), key({ key: "digit", value: "1" }), nextKey]) assert.deepEqual(next(state, event, T0), { state, effects: [] });
  });
});

describe("preview", () => {
  const RUNNING_HOUR = { leftMs: HOUR_MS, runningSince: T0 };

  it("the read timer dials: ringing from that moment, the dial and the 25 s ring timer, the hour unchanged", () => {
    const step = last(run([[timer("read"), T_READ_ENDS]], stateAfter(toPreview())));
    assert.deepEqual(step.state, {
      kind: "ringing", icps: ICPS, bothSides: true, hour: RUNNING_HOUR, pausePending: null, hourEnded: false, ringingSince: T_READ_ENDS, inboundFrom: null, hangingUp: false,
    });
    assert.deepEqual(step.effects, [{ kind: "dial" }, { kind: "timer", name: "ring", ms: 25_000 }]);
  });

  it("the key next dials at once and cancels the read timer", () => {
    const step = last(run([[nextKey, T1]], stateAfter(toPreview())));
    assert.equal(step.state.kind, "ringing");
    assert.equal(step.state.kind === "ringing" && step.state.ringingSince, T1);
    assert.deepEqual(step.effects, [{ kind: "cancelTimer", name: "read" }, { kind: "dial" }, { kind: "timer", name: "ring", ms: 25_000 }]);
  });

  it("the pause key drops the call, cancels the read timer and pauses with the reason logged, the hour stopped", () => {
    const step = last(run([[key({ key: "pause", value: "coffee" }), T1]], stateAfter(toPreview())));
    assert.deepEqual(step.state, { kind: "paused", icps: ICPS, bothSides: true, hour: { leftMs: HOUR_MS - 7000, runningSince: null }, reason: "coffee", since: T1 });
    assert.deepEqual(step.effects, [{ kind: "cancelTimer", name: "read" }, { kind: "dropCall" }, { kind: "cancelTimer", name: "hour" }, { kind: "logPause", reason: "coffee" }]);
  });

  it("the hour timer drops the call, cancels the read timer and the hour, and goes over", () => {
    const step = last(run([[timer("hour"), HOUR_END]], stateAfter(toPreview())));
    assert.deepEqual(step.state, { kind: "over", icps: ICPS, bothSides: true, reason: HOUR_OVER_REASON, nextAt: null });
    assert.deepEqual(step.effects, [{ kind: "cancelTimer", name: "read" }, { kind: "dropCall" }, { kind: "cancelTimer", name: "hour" }]);
  });

  it("hangup, digits, mute, the ring timer and a lost phone change nothing: no call is up yet", () => {
    const state = stateAfter(toPreview());
    for (const event of [key({ key: "hangup" }), key({ key: "digit", value: "1" }), key({ key: "mute" }), key({ key: "voicemail" }), timer("ring"), timer("prepWait"), phone({ kind: "lost", reason: "x" })]) {
      assert.deepEqual(next(state, event, T1), { state, effects: [] }, `${event.kind}`);
    }
  });

  it("a read timer in any other state is ignored", () => {
    const paused = stateAfter([...toPicking(), [key({ key: "pause", value: "lunch" }), T1]]);
    for (const state of [paused, stateAfter(toPicking()), stateAfter(toRinging()), stateAfter(toTalking()), stateAfter(toGap()), stateAfter(toReady())]) {
      assert.deepEqual(next(state, timer("read"), T3), { state, effects: [] }, state.kind);
    }
  });
});

describe("ringing", () => {
  it("answered starts talking, cancels the ring timer and records the mic", () => {
    const step = last(run(toTalking()));
    assert.equal(step.state.kind, "talking");
    assert.deepEqual(step.effects, [{ kind: "cancelTimer", name: "ring" }, { kind: "record", track: "mic", on: true }]);
    assert.equal((step.state as { answeredAt: string }).answeredAt, T1);
  });

  for (const cause of ["busy", "dead", "no_answer"] as const) {
    it(`ended unanswered (${cause}) closes the call as ${cause} and picks the next number at once`, () => {
      const step = last(run([...toRinging(), [phone({ kind: "unanswered", cause }), T1]]));
      assert.equal(step.state.kind, "picking");
      assert.deepEqual(step.effects, [
        { kind: "cancelTimer", name: "ring" },
        { kind: "closeCall", result: cause, answeredAt: null, endedAt: T1 },
        { kind: "pick", icps: ICPS },
      ]);
    });
  }

  it("the ring timer hangs up once, then waits for the end", () => {
    const steps = run([...toRinging(), [timer("ring"), T1], [timer("ring"), T1]]);
    assert.deepEqual(steps.at(-2)?.effects, [{ kind: "hangup" }]);
    assert.equal((steps.at(-2)?.state as { hangingUp: boolean }).hangingUp, true);
    assert.deepEqual(last(steps).effects, []);
  });

  it("the hangup key does the same as the ring timer", () => {
    const step = last(run([...toRinging(), [key({ key: "hangup" }), T1]]));
    assert.deepEqual(step.effects, [{ kind: "hangup" }]);
  });

  it("after our hangup the end closes the call as no answer", () => {
    const step = last(run([...toRinging(), [timer("ring"), T1], [phone({ kind: "unanswered", cause: "no_answer" }), T1]]));
    assert.deepEqual(step.effects[1], { kind: "closeCall", result: "no_answer", answeredAt: null, endedAt: T1 });
  });

  it("ignores digits, mute and voicemail while ringing", () => {
    const state = stateAfter(toRinging());
    for (const event of [key({ key: "mute" }), key({ key: "voicemail" }), key({ key: "digit", value: "5" }), nextKey]) {
      assert.deepEqual(next(state, event, T1), { state, effects: [] });
    }
  });
});

describe("talking", () => {
  it("the end of the call starts the gap: mic off, note on, 20 s timer", () => {
    const step = last(run(toGap()));
    assert.deepEqual(step.effects, [
      { kind: "record", track: "mic", on: false },
      { kind: "record", track: "note", on: true },
      { kind: "timer", name: "gap", ms: 20_000 },
    ]);
    assert.deepEqual(step.state, {
      kind: "gap", icps: ICPS, bothSides: true, hour: { leftMs: HOUR_MS, runningSince: T0 }, pausePending: null, hourEnded: false,
      ringingSince: T0, inboundFrom: null, answeredAt: T1, endedAt: T2, gapEndsAt: "2026-11-28T10:01:27.000Z",
    });
  });

  it("closes the other-side track too when it was on", () => {
    const steps = run([...toTalking(), [key({ key: "agreed" })], [phone({ kind: "ended" }), T2]]);
    assert.deepEqual(last(steps).effects[1], { kind: "record", track: "other", on: false });
  });

  it("the voicemail key hangs up, closes the call as voicemail and picks the next number without a gap", () => {
    const step = last(run([...toTalking(), [key({ key: "voicemail" }), T2]]));
    assert.equal(step.state.kind, "picking");
    assert.deepEqual(step.effects, [
      { kind: "hangup" },
      { kind: "record", track: "mic", on: false },
      { kind: "closeCall", result: "voicemail", answeredAt: T1, endedAt: T2 },
      { kind: "pick", icps: ICPS },
    ]);
  });

  it("the agreed key starts the other-side track once when both-side recording is on", () => {
    const steps = run([...toTalking(true), [key({ key: "agreed" })], [key({ key: "agreed" })]]);
    assert.deepEqual(steps.at(-2)?.effects, [{ kind: "record", track: "other", on: true }]);
    assert.equal((steps.at(-2)?.state as { recordingOther: boolean }).recordingOther, true);
    assert.deepEqual(last(steps).effects, []);
  });

  it("the agreed key does nothing when both-side recording is off today", () => {
    const step = last(run([...toTalking(false), [key({ key: "agreed" })]]));
    assert.deepEqual(step.effects, []);
    assert.equal((step.state as { recordingOther: boolean }).recordingOther, false);
  });

  it("the mute key toggles the phone's mute and the screen's flag", () => {
    const steps = run([...toTalking(), [key({ key: "mute" })], [key({ key: "mute" })]]);
    assert.deepEqual(steps.at(-2)?.effects, [{ kind: "toggleMute" }]);
    assert.equal((steps.at(-2)?.state as { muted: boolean }).muted, true);
    assert.equal((last(steps).state as { muted: boolean }).muted, false);
  });

  it("a digit key sends that digit", () => {
    const step = last(run([...toTalking(), [key({ key: "digit", value: "#" })]]));
    assert.deepEqual(step.effects, [{ kind: "digit", digit: "#" }]);
  });

  it("the hangup key hangs up and waits for the end", () => {
    const step = last(run([...toTalking(), [key({ key: "hangup" })]]));
    assert.equal(step.state.kind, "talking");
    assert.deepEqual(step.effects, [{ kind: "hangup" }]);
  });
});

describe("gap", () => {
  it("the gap timer stops the note, closes the call as talked and picks the next number", () => {
    const step = last(run([...toGap(), [timer("gap"), T3]]));
    assert.equal(step.state.kind, "picking");
    assert.deepEqual(step.effects, [
      { kind: "record", track: "note", on: false },
      { kind: "closeCall", result: "talked", answeredAt: T1, endedAt: T2 },
      { kind: "pick", icps: ICPS },
    ]);
  });

  it("ignores keys other than pause during the gap", () => {
    const state = stateAfter(toGap());
    assert.deepEqual(next(state, key({ key: "hangup" }), T3), { state, effects: [] });
  });
});

describe("over", () => {
  const over = stateAfter([...toPicking(), [picked({ kind: "empty", nextAt: null })]]);

  it("the key next opens the review; the session stays open, so no end-of-session effect yet", () => {
    assert.deepEqual(next(over, nextKey, T4), { state: { kind: "review", icps: ICPS, bothSides: true }, effects: [] });
  });

  it("ignores every other key, the timers and the phone", () => {
    for (const event of [key({ key: "hangup" }), key({ key: "resume" }), key({ key: "pause", value: "x" }), timer("hour"), timer("gap"), phone({ kind: "lost", reason: "x" })]) {
      assert.deepEqual(next(over, event, T4), { state: over, effects: [] });
    }
  });
});

describe("review", () => {
  const review = stateAfter([...toPicking(), [picked({ kind: "empty", nextAt: null })], [nextKey, T4]]);

  it("the key next ends the session and lands on start", () => {
    assert.equal(review.kind, "review");
    assert.deepEqual(next(review, nextKey, T4), { state: { kind: "start", checks: [] }, effects: [{ kind: "endSession" }] });
  });

  it("ignores every other key, the timers and the phone", () => {
    for (const event of [key({ key: "hangup" }), key({ key: "resume" }), key({ key: "pause", value: "x" }), key({ key: "agreed" }), timer("hour"), timer("gap"), phone({ kind: "lost", reason: "x" })]) {
      assert.deepEqual(next(review, event, T4), { state: review, effects: [] });
    }
  });

  // The replay of the worst moment is the browser's own phase (Screen has no replay): the server sees one key after the review and is done.
  it("over, then the key next into the review, then the key next after the replay: the session ends once, on the last key", () => {
    const steps = run([...toPicking(), [picked({ kind: "empty", nextAt: null })], [nextKey, T4], [nextKey, T4]]);
    assert.deepEqual(steps.map((step) => [step.state.kind, step.effects.map((effect) => effect.kind)]).slice(-3), [
      ["over", ["cancelTimer"]],
      ["review", []],
      ["start", ["endSession"]],
    ]);
  });
});

describe("pause", () => {
  it("from ready pauses at once with no clock to stop, and resume starts the whole hour", () => {
    const steps = run([...toReady(), [key({ key: "pause", value: "phone call" }), T0], [key({ key: "resume" }), T4]]);
    assert.deepEqual(steps.at(-2)?.state, { kind: "paused", icps: ICPS, bothSides: true, hour: null, reason: "phone call", since: T0 });
    assert.deepEqual(steps.at(-2)?.effects, [{ kind: "cancelTimer", name: "hour" }, { kind: "logPause", reason: "phone call" }]);
    assert.deepEqual(last(steps).state, { kind: "picking", icps: ICPS, bothSides: true, hour: { leftMs: HOUR_MS, runningSince: T4 }, prepWaitSince: null, waitingFor: null });
    assert.deepEqual(last(steps).effects, [{ kind: "logResume" }, { kind: "timer", name: "hour", ms: HOUR_MS }, { kind: "pick", icps: ICPS }]);
  });

  it("from picking pauses at once and stops the hour clock", () => {
    const step = last(run([...toPicking(), [key({ key: "pause", value: "lunch" }), T3]]));
    assert.deepEqual(step.state, { kind: "paused", icps: ICPS, bothSides: true, hour: { leftMs: HOUR_LEFT_AT_T3, runningSince: null }, reason: "lunch", since: T3 });
    assert.deepEqual(step.effects, [{ kind: "cancelTimer", name: "prepWait" }, { kind: "cancelTimer", name: "hour" }, { kind: "logPause", reason: "lunch" }]);
  });

  it("from ringing hangs up first, then pauses once the call has ended", () => {
    const steps = run([...toRinging(), [key({ key: "pause", value: "lunch" }), T1], [phone({ kind: "unanswered", cause: "no_answer" }), T3]]);
    assert.deepEqual(steps.at(-2)?.effects, [{ kind: "hangup" }]);
    assert.equal(steps.at(-2)?.state.kind, "ringing");
    assert.deepEqual(last(steps).state, { kind: "paused", icps: ICPS, bothSides: true, hour: { leftMs: HOUR_LEFT_AT_T3, runningSince: null }, reason: "lunch", since: T3 });
    assert.deepEqual(last(steps).effects, [
      { kind: "cancelTimer", name: "ring" },
      { kind: "closeCall", result: "no_answer", answeredAt: null, endedAt: T3 },
      { kind: "cancelTimer", name: "hour" },
      { kind: "logPause", reason: "lunch" },
    ]);
  });

  it("from talking only flags it: pendingPause stays on while the call and its gap run, then it pauses and stops the clock", () => {
    const steps = run([...toTalking(), [key({ key: "pause", value: "emergency" })], [phone({ kind: "ended" }), T2], [timer("gap"), T3]]);
    assert.equal(steps.at(-3)?.state.kind, "talking");
    assert.deepEqual(steps.at(-3)?.effects, []);
    assert.equal((steps.at(-3)?.state as { pausePending: string }).pausePending, "emergency");
    assert.equal(steps.at(-2)?.state.kind, "gap");
    assert.equal((steps.at(-2)?.state as { pausePending: string }).pausePending, "emergency");
    assert.deepEqual(last(steps).state, { kind: "paused", icps: ICPS, bothSides: true, hour: { leftMs: HOUR_LEFT_AT_T3, runningSince: null }, reason: "emergency", since: T3 });
    assert.deepEqual(last(steps).effects.slice(-2), [{ kind: "cancelTimer", name: "hour" }, { kind: "logPause", reason: "emergency" }]);
  });

  it("from the gap is flagged and takes effect when the gap ends", () => {
    const steps = run([...toGap(), [key({ key: "pause", value: "phone call" }), T2], [timer("gap"), T3]]);
    assert.equal(steps.at(-2)?.state.kind, "gap");
    assert.equal(last(steps).state.kind, "paused");
  });

  it("after a voicemail it pauses instead of picking", () => {
    const steps = run([...toTalking(), [key({ key: "pause", value: "x" })], [key({ key: "voicemail" }), T2]]);
    assert.equal(last(steps).state.kind, "paused");
  });

  it("keeps the first reason when pause is pressed twice", () => {
    const steps = run([...toTalking(), [key({ key: "pause", value: "first" })], [key({ key: "pause", value: "second" })]]);
    assert.equal((last(steps).state as { pausePending: string }).pausePending, "first");
  });

  it("the hour clock stays stopped while paused: resume runs it again with the same time left", () => {
    const paused = stateAfter([...toPicking(), [key({ key: "pause", value: "lunch" }), T3]]);
    const step = next(paused, key({ key: "resume" }), T4);
    assert.deepEqual(step.state, { kind: "picking", icps: ICPS, bothSides: true, hour: { leftMs: HOUR_LEFT_AT_T3, runningSince: T4 }, prepWaitSince: null, waitingFor: null });
    assert.deepEqual(step.effects, [{ kind: "logResume" }, { kind: "timer", name: "hour", ms: HOUR_LEFT_AT_T3 }, { kind: "pick", icps: ICPS }]);
  });

  it("stopping the clock twice does not take time off twice", () => {
    const paused = stateAfter([...toPicking(), [key({ key: "pause", value: "lunch" }), T3]]);
    assert.deepEqual(next(paused, key({ key: "pause", value: "again" }), T4), { state: paused, effects: [] });
  });

  it("a paused session ignores every key but resume, and the timers", () => {
    const paused = stateAfter([...toPicking(), [key({ key: "pause", value: "x" }), T3]]);
    for (const event of [key({ key: "hangup" }), nextKey, key({ key: "digit", value: "1" }), timer("hour"), timer("ring")]) {
      assert.deepEqual(next(paused, event, T4), { state: paused, effects: [] });
    }
  });

  it("resume with no hour left (it ran out during the call that was paused after) goes over, not to another call", () => {
    const steps = run([...toTalking(), [key({ key: "pause", value: "x" })], [timer("hour"), T2], [phone({ kind: "ended" }), T2], [timer("gap"), HOUR_END], [key({ key: "resume" }), T4]]);
    assert.deepEqual(steps.at(-2)?.state, { kind: "paused", icps: ICPS, bothSides: true, hour: { leftMs: 0, runningSince: null }, reason: "x", since: HOUR_END });
    assert.deepEqual(last(steps).state, { kind: "over", icps: ICPS, bothSides: true, reason: HOUR_OVER_REASON, nextAt: null });
    assert.equal(last(steps).effects.some((effect) => effect.kind === "pick" || effect.kind === "dial"), false);
  });
});

describe("the hour ends", () => {
  it("in ringing it flags the call: it finishes its dial, then the session is over instead of picking", () => {
    const steps = run([...toRinging(), [timer("hour"), HOUR_END], [phone({ kind: "unanswered", cause: "busy" }), HOUR_END]]);
    assert.equal(steps.at(-2)?.state.kind, "ringing");
    assert.equal((steps.at(-2)?.state as { hourEnded: boolean }).hourEnded, true);
    assert.deepEqual(steps.at(-2)?.effects, []);
    assert.deepEqual(last(steps).state, { kind: "over", icps: ICPS, bothSides: true, reason: HOUR_OVER_REASON, nextAt: null });
    assert.deepEqual(last(steps).effects, [
      { kind: "cancelTimer", name: "ring" },
      { kind: "closeCall", result: "busy", answeredAt: null, endedAt: HOUR_END },
      { kind: "cancelTimer", name: "hour" },
    ]);
  });

  it("in talking it flags the call; the call and its gap finish, then over", () => {
    const steps = run([...toTalking(), [timer("hour"), HOUR_END], [phone({ kind: "ended" }), HOUR_END], [timer("gap"), HOUR_END]]);
    const duringCall = steps.at(-3);
    assert.equal(duringCall?.state.kind, "talking");
    assert.deepEqual(duringCall?.effects, []);
    assert.equal(steps.at(-2)?.state.kind, "gap");
    assert.equal(last(steps).state.kind, "over");
    assert.deepEqual(last(steps).effects.map((effect) => effect.kind), ["record", "closeCall", "cancelTimer"]);
  });

  it("in the gap it flags the call; the gap finishes, then over", () => {
    const steps = run([...toGap(), [timer("hour"), HOUR_END], [timer("gap"), HOUR_END]]);
    assert.equal(steps.at(-2)?.state.kind, "gap");
    assert.equal(last(steps).state.kind, "over");
    assert.deepEqual(last(steps).effects[1], { kind: "closeCall", result: "talked", answeredAt: T1, endedAt: T2 });
  });

  it("after the voicemail key a flagged hour ends the session too", () => {
    const steps = run([...toTalking(), [timer("hour"), HOUR_END], [key({ key: "voicemail" }), HOUR_END]]);
    assert.equal(last(steps).state.kind, "over");
  });

  it("is ignored while paused or in ready: no clock runs there", () => {
    const paused = stateAfter([...toPicking(), [key({ key: "pause", value: "x" }), T3]]);
    assert.deepEqual(next(paused, timer("hour"), HOUR_END), { state: paused, effects: [] });
    const ready = stateAfter(toReady());
    assert.deepEqual(next(ready, timer("hour"), HOUR_END), { state: ready, effects: [] });
  });
});

describe("phone lost", () => {
  const lost = phone({ kind: "lost", reason: "no answer from the phone within 3 s" });

  const LOST_REASON = `${PHONE_LOST_REASON}: no answer from the phone within 3 s`;

  it("pauses with 'phone not reachable: <why>' from ringing, cancels the ring timer and stops the hour clock", () => {
    const step = next(stateAfter(toRinging()), lost, T3);
    assert.deepEqual(step.state, {
      kind: "paused", icps: ICPS, bothSides: true, hour: { leftMs: HOUR_LEFT_AT_T3, runningSince: null },
      reason: "phone not reachable: no answer from the phone within 3 s", since: T3,
    });
    assert.deepEqual(step.effects, [{ kind: "cancelTimer", name: "ring" }, { kind: "cancelTimer", name: "hour" }, { kind: "logPause", reason: LOST_REASON }]);
  });

  it("pauses from talking and closes the recordings written so far", () => {
    const step = next(stateAfter(toTalking()), lost, T2);
    assert.equal(step.state.kind, "paused");
    assert.deepEqual(step.effects, [{ kind: "closeTrackNow", track: "mic" }, { kind: "cancelTimer", name: "hour" }, { kind: "logPause", reason: LOST_REASON }]);
  });

  it("closes the other-side track at once too when it was on", () => {
    const step = next(stateAfter([...toTalking(), [key({ key: "agreed" })]]), lost, T2);
    assert.deepEqual(step.effects.slice(0, 2), [{ kind: "closeTrackNow", track: "mic" }, { kind: "closeTrackNow", track: "other" }]);
  });

  it("pauses from the gap, closing the note and the call (it had ended)", () => {
    const effects: Effect[] = next(stateAfter(toGap()), lost, T3).effects;
    assert.deepEqual(effects, [
      { kind: "cancelTimer", name: "gap" },
      { kind: "closeTrackNow", track: "note" },
      { kind: "closeCall", result: "talked", answeredAt: T1, endedAt: T2 },
      { kind: "cancelTimer", name: "hour" },
      { kind: "logPause", reason: LOST_REASON },
    ]);
  });

  it("is ignored outside a call", () => {
    assert.deepEqual(next(INITIAL_STATE, lost, T0), { state: INITIAL_STATE, effects: [] });
    const picking = stateAfter(toPicking());
    assert.deepEqual(next(picking, lost, T0), { state: picking, effects: [] });
  });
});

describe("dial failed", () => {
  const dialFailed = phone({ kind: "dialFailed", reason: "Phone Link shows X, not Y: nothing pressed" });
  const REASON = "Dial failed: Phone Link shows X, not Y: nothing pressed";

  it("from ringing drops the call, cancels the ring timer, and pauses with the cause and the hour clock stopped", () => {
    const step = next(stateAfter(toRinging()), dialFailed, T3);
    assert.deepEqual(step.state, {
      kind: "paused", icps: ICPS, bothSides: true, hour: { leftMs: HOUR_LEFT_AT_T3, runningSince: null }, reason: REASON, since: T3,
    });
    assert.deepEqual(step.effects, [
      { kind: "cancelTimer", name: "ring" },
      { kind: "dropCall" },
      { kind: "cancelTimer", name: "hour" },
      { kind: "logPause", reason: REASON },
    ]);
  });

  it("is ignored while talking, in the gap and while picking", () => {
    for (const events of [toTalking(), toGap(), toPicking()]) {
      const state = stateAfter(events);
      assert.deepEqual(next(state, dialFailed, T3), { state, effects: [] });
    }
  });

  it("is ignored while a call rings in", () => {
    const inbound = stateAfter([...toPicking(), [phone({ kind: "incoming", number: "+493023125678" }), T1]]);
    assert.equal(inbound.kind, "inbound");
    assert.deepEqual(next(inbound, dialFailed, T3), { state: inbound, effects: [] });
  });
});

describe("an incoming call", () => {
  const NUMBER = "+493023125678";
  const RING_IN = "2026-11-28T10:01:12.000Z"; // five seconds into the gap that started at T2
  const ANSWERED_IN = "2026-11-28T10:01:15.000Z";
  const ENDED_IN = "2026-11-28T10:03:00.000Z";
  const GAP_ENDED_IN = "2026-11-28T10:03:20.000Z";
  const incoming = phone({ kind: "incoming", number: NUMBER });
  const answered = phone({ kind: "answered" });
  const unanswered = phone({ kind: "unanswered", cause: "no_answer" });
  const ended = phone({ kind: "ended" });
  const RUNNING_HOUR = { leftMs: HOUR_MS, runningSince: T0 };
  const STOPPED_FULL_HOUR = { leftMs: HOUR_MS, runningSince: null };

  const pausedAtT0 = (): [Event, string?][] => [...toPicking(), [key({ key: "pause", value: "lunch" }), T0]];
  // [name, the state a call can ring in from, the hour the inbound screen shows]
  const origins = (): [string, SessionState, Hour | null][] => [
    ["ready", stateAfter(toReady()), null],
    ["picking", stateAfter(toPicking()), RUNNING_HOUR],
    ["gap", stateAfter(toGap()), RUNNING_HOUR],
    ["paused", stateAfter(pausedAtT0()), STOPPED_FULL_HOUR],
  ];
  const origin = (name: string): SessionState => {
    const found = origins().find(([candidate]) => candidate === name);
    if (found === undefined) throw new Error(`no origin ${name}`);
    return found[1];
  };

  it("rings in from ready, picking, gap and paused: inbound with its number, remembering the state it came from", () => {
    for (const [name, from, hour] of origins()) {
      const step = next(from, incoming, RING_IN);
      assert.deepEqual(step.state, { kind: "inbound", icps: ICPS, bothSides: true, hour, number: NUMBER, ringingSince: RING_IN, origin: from }, name);
      assert.deepEqual(step.effects, [{ kind: "openInbound", number: NUMBER }], name);
    }
  });

  it("rings in during the preview: the row is dropped and the read timer cancelled, the origin is picking, and the pick is made again after it", () => {
    const preview = stateAfter(toPreview());
    const steps = run([[incoming, RING_IN], [unanswered, T3]], preview);
    assert.deepEqual(steps[0]?.state, {
      kind: "inbound", icps: ICPS, bothSides: true, hour: RUNNING_HOUR, number: NUMBER, ringingSince: RING_IN,
      origin: { kind: "picking", icps: ICPS, bothSides: true, hour: RUNNING_HOUR, prepWaitSince: null, waitingFor: null },
    });
    assert.deepEqual(steps[0]?.effects, [{ kind: "cancelTimer", name: "read" }, { kind: "dropCall" }, { kind: "openInbound", number: NUMBER }]);
    assert.equal(last(steps).state.kind, "picking");
    assert.deepEqual(last(steps).effects, [{ kind: "missedInbound" }, { kind: "pick", icps: ICPS }]);
  });

  it("call waiting, in ringing or talking: logged as missed and the state stays", () => {
    for (const from of [stateAfter(toRinging()), stateAfter(toTalking())]) {
      assert.deepEqual(next(from, incoming, RING_IN), { state: from, effects: [{ kind: "openInbound", number: NUMBER }, { kind: "missedInbound" }] }, from.kind);
    }
  });

  it("is ignored before the hour and after it: start, checking, briefing, practice, over, review", () => {
    const over = stateAfter([...toPicking(), [picked({ kind: "empty", nextAt: null })]]);
    const states = [INITIAL_STATE, stateAfter([[begin()]]), stateAfter([[begin()], [checksOk]]), stateAfter([[begin()], [checksOk], [nextKey]]), over, stateAfter([...toPicking(), [picked({ kind: "empty", nextAt: null })], [nextKey]])];
    for (const state of states) assert.deepEqual(next(state, incoming, RING_IN), { state, effects: [] }, state.kind);
  });

  it("answered from ready: talking with the whole hour still stopped, the call row adopted and the mic recorded", () => {
    const step = next(next(origin("ready"), incoming, RING_IN).state, answered, ANSWERED_IN);
    assert.deepEqual(step.state, {
      kind: "talking", icps: ICPS, bothSides: true, hour: STOPPED_FULL_HOUR, pausePending: null, hourEnded: false, ringingSince: RING_IN,
      inboundFrom: origin("ready"), answeredAt: ANSWERED_IN, muted: false, recordingOther: false,
    });
    assert.deepEqual(step.effects, [{ kind: "adoptInbound" }, { kind: "record", track: "mic", on: true }]);
  });

  it("answered from picking keeps the hour running; from paused it stays stopped", () => {
    for (const [name, hour] of [["picking", RUNNING_HOUR], ["paused", STOPPED_FULL_HOUR]] as const) {
      const step = next(next(origin(name), incoming, RING_IN).state, answered, ANSWERED_IN);
      assert.deepEqual([step.state.kind === "talking" && step.state.hour, step.state.kind === "talking" && step.state.inboundFrom], [hour, origin(name)], name);
    }
  });

  it("answered while the gap still runs: its note and call close first, the pick is dropped, then the inbound call takes over", () => {
    const step = next(next(origin("gap"), incoming, RING_IN).state, answered, ANSWERED_IN);
    assert.deepEqual(step.effects, [
      { kind: "cancelTimer", name: "gap" },
      { kind: "record", track: "note", on: false },
      { kind: "closeCall", result: "talked", answeredAt: T1, endedAt: T2 },
      { kind: "adoptInbound" },
      { kind: "record", track: "mic", on: true },
    ]);
    assert.equal(step.state.kind === "talking" && step.state.inboundFrom?.kind, "picking");
    assert.equal(step.state.kind === "talking" && step.state.hour.runningSince, T0);
  });

  it("answered while a pause waited for the gap: the pause happens, and the inbound call returns to it", () => {
    const flagged = stateAfter([...toGap(), [key({ key: "pause", value: "lunch" }), T2]]);
    const step = next(next(flagged, incoming, RING_IN).state, answered, ANSWERED_IN);
    assert.deepEqual(step.effects.slice(-4), [{ kind: "cancelTimer", name: "hour" }, { kind: "logPause", reason: "lunch" }, { kind: "adoptInbound" }, { kind: "record", track: "mic", on: true }]);
    assert.equal(step.state.kind === "talking" && step.state.inboundFrom?.kind, "paused");
  });

  it("answered after the hour ran out in the gap: the call returns to over, not to picking", () => {
    const flagged = stateAfter([...toGap(), [timer("hour"), HOUR_END]]);
    const step = next(next(flagged, incoming, RING_IN).state, answered, ANSWERED_IN);
    assert.equal(step.state.kind === "talking" && step.state.inboundFrom?.kind, "over");
  });

  it("ended unanswered, or the phone lost: back to the state it came from, logged as missed; picking picks again", () => {
    for (const [name, from] of origins()) {
      for (const event of [unanswered, phone({ kind: "lost", reason: "x" })]) {
        const step = last(run([[incoming, RING_IN], [event, ANSWERED_IN]], from));
        assert.deepEqual(step.state, from, name);
        assert.deepEqual(step.effects, name === "picking" ? [{ kind: "missedInbound" }, { kind: "pick", icps: ICPS }] : [{ kind: "missedInbound" }], name);
      }
    }
  });

  it("the gap timer during the ring ends the gap without a pick, and the unanswered call then returns to picking", () => {
    const steps = run([[incoming, RING_IN], [timer("gap"), T3], [unanswered, T3]], origin("gap"));
    assert.deepEqual(steps[1]?.effects, [{ kind: "record", track: "note", on: false }, { kind: "closeCall", result: "talked", answeredAt: T1, endedAt: T2 }]);
    assert.equal(steps[1]?.state.kind === "inbound" && steps[1].state.origin.kind, "picking");
    assert.deepEqual(steps[2]?.effects, [{ kind: "missedInbound" }, { kind: "pick", icps: ICPS }]);
    assert.equal(steps[2]?.state.kind, "picking");
  });

  it("the hour timer during the ring ends the hour: unanswered, it returns to over", () => {
    const steps = run([[incoming, RING_IN], [timer("hour"), HOUR_END], [unanswered, HOUR_END]], origin("picking"));
    assert.deepEqual(steps[1]?.effects, [{ kind: "cancelTimer", name: "prepWait" }, { kind: "cancelTimer", name: "hour" }]);
    assert.equal(steps[2]?.state.kind, "over");
    assert.deepEqual(steps[2]?.effects, [{ kind: "missedInbound" }]);
  });

  it("an answered inbound call has the gap of any call and then returns to where it rang in", () => {
    for (const [name, from] of origins().filter(([candidate]) => candidate !== "gap")) {
      const steps = run([[incoming, RING_IN], [answered, ANSWERED_IN], [ended, ENDED_IN], [timer("gap"), GAP_ENDED_IN]], from);
      assert.deepEqual(steps[2]?.effects, [{ kind: "record", track: "mic", on: false }, { kind: "record", track: "note", on: true }, { kind: "timer", name: "gap", ms: 20_000 }], name);
      const closing = last(steps);
      assert.deepEqual(closing.state, from, name);
      const closed: Effect[] = [{ kind: "record", track: "note", on: false }, { kind: "closeCall", result: "talked", answeredAt: ANSWERED_IN, endedAt: ENDED_IN }];
      assert.deepEqual(closing.effects, name === "picking" ? [...closed, { kind: "pick", icps: ICPS }] : closed, name);
    }
  });

  it("a pause pressed during the inbound call takes effect after its gap, even from ready", () => {
    const steps = run([[incoming, RING_IN], [answered, ANSWERED_IN], [key({ key: "pause", value: "tired" }), ANSWERED_IN], [ended, ENDED_IN], [timer("gap"), GAP_ENDED_IN]], origin("ready"));
    assert.equal(last(steps).state.kind, "paused");
    assert.ok(last(steps).effects.some((effect) => effect.kind === "logPause" && effect.reason === "tired"));
  });

  it("the hour running out during an inbound call from picking ends in over after its gap", () => {
    const steps = run([[incoming, RING_IN], [answered, ANSWERED_IN], [timer("hour"), HOUR_END], [ended, HOUR_END], [timer("gap"), HOUR_END]], origin("picking"));
    assert.equal(last(steps).state.kind, "over");
  });

  it("ignores keys, a second ring and the end of a call while it rings", () => {
    const ringing = next(origin("ready"), incoming, RING_IN).state;
    for (const event of [key({ key: "hangup" }), key({ key: "next" }), key({ key: "pause", value: "x" }), key({ key: "resume" }), incoming, ended]) {
      assert.deepEqual(next(ringing, event, ANSWERED_IN), { state: ringing, effects: [] });
    }
  });
});
