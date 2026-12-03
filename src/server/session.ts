import type { CallResult, Check, Digit, KeyBody, PickResult, Track, ViewState } from "../shared/types.ts";
import type { PhoneEvent } from "./phone.ts";
import type { PickTarget } from "./picks.ts";

export const RING_MS = 25_000;
export const READ_MS = 20_000; // how long the card is read before the dial; Enter dials at once
export const PREP_WAIT_MS = 60_000; // how long a pick waits for its firm's card before it dials without one
export const PREP_POLL_MS = 2_000;
export const GAP_MS = 20_000;
export const PRACTICE_MS = 5 * 60_000;
export const HOUR_MS = 60 * 60_000;
export const PHONE_LOST_REASON = "phone not reachable";
export const LIST_EMPTY_REASON = "nobody is left to call right now";
export const HOUR_OVER_REASON = "the hour is over";

export type TimerName = "ring" | "read" | "gap" | "hour" | "practice" | "prepWait";

export type Hour = NonNullable<ViewState["hour"]>; // leftMs is what was left at runningSince; runningSince null = stopped

interface Setup {
  icps: string[];
  bothSides: boolean;
}

// What a call carries from dial to the end of its gap.
interface Run extends Setup {
  hour: Hour;
  pausePending: string | null; // a pause asked for during the call: paused once the call and its gap are over
  hourEnded: boolean; // the hour ran out mid-call: over once the call and its gap are over
  ringingSince: string;
  inboundFrom: Origin | null; // an answered inbound call: the state it came from, which follows its gap; null = an outbound call
}

type Ready = Setup & { kind: "ready" };
// prepWaitSince/waitingFor: set while the picked firm's prep job is still queued or running; null = not waiting.
type Picking = Setup & { kind: "picking"; hour: Hour; prepWaitSince: string | null; waitingFor: string | null };
type Gap = Run & { kind: "gap"; answeredAt: string; endedAt: string; gapEndsAt: string };
type Paused = Setup & { kind: "paused"; hour: Hour | null; reason: string; since: string }; // hour null = paused before the hour began
type Over = Setup & { kind: "over"; reason: string; nextAt: string | null };

// The states a call can ring in from, and `over` for the gap that ended while it rang.
export type Origin = Ready | Picking | Gap | Paused | Over;

// `start` is also where a finished session lands.
export type SessionState =
  | { kind: "start"; checks: Check[] }
  | (Setup & { kind: "checking" })
  | (Setup & { kind: "briefing" })
  | (Setup & { kind: "practice" })
  | Ready
  | Picking
  | (Run & { kind: "preview"; dialAt: string }) // the picked card is read; the call row is open, nothing is dialed yet
  | (Run & { kind: "ringing"; hangingUp: boolean })
  | (Run & { kind: "talking"; answeredAt: string; muted: boolean; recordingOther: boolean })
  | Gap
  | (Setup & { kind: "inbound"; hour: Hour | null; number: string; ringingSince: string; origin: Origin }) // hour = the origin's, null before the hour began
  | Paused
  | Over
  | (Setup & { kind: "review" }); // the session is closed once the key next leaves it

export type Event =
  | { kind: "begin"; icps: string[]; bothSides: boolean } // POST /api/session
  | { kind: "checks"; ok: boolean; reasons: Check[] }
  | { kind: "key"; key: KeyBody }
  | { kind: "phone"; event: PhoneEvent }
  | { kind: "timer"; name: TimerName }
  | { kind: "picked"; result: PickResult; prepPending: string | null }; // prepPending = the picked firm's name while its prep job is queued or running

export type Effect =
  | { kind: "runChecks" }
  | { kind: "pick"; icps: string[] }
  | { kind: "openCall"; target: PickTarget } // the call row of the picked firm, opened for the preview; nothing is dialed
  | { kind: "dial" } // places the call of the open row
  | { kind: "hangup" }
  | { kind: "toggleMute" }
  | { kind: "digit"; digit: Digit }
  | { kind: "record"; track: Track; on: boolean } // off = stop, the file closes after the tail grace
  | { kind: "closeTrackNow"; track: Track } // the phone is gone: close at once, no tail expected
  | { kind: "timer"; name: TimerName; ms: number }
  | { kind: "cancelTimer"; name: TimerName }
  | { kind: "closeCall"; result: CallResult; answeredAt: string | null; endedAt: string }
  | { kind: "dropCall" } // no dial left the laptop: the call row is deleted, it was no call
  | { kind: "logPause"; reason: string }
  | { kind: "logResume" }
  | { kind: "openInbound"; number: string } // the call row of a call that rings in, record looked up by its number
  | { kind: "adoptInbound" } // the open inbound call becomes the call of the session: after this, closeCall and record mean it
  | { kind: "missedInbound" } // it rang out unanswered: closed as missed_in, a callback for the number
  | { kind: "endSession" };

export interface Step {
  state: SessionState;
  effects: Effect[];
}

export const INITIAL_STATE: SessionState = { kind: "start", checks: [] };

const stay = (state: SessionState): Step => ({ state, effects: [] });
const plus = (effects: Effect[], then: Step): Step => ({ state: then.state, effects: [...effects, ...then.effects] });
const plusMs = (iso: string, ms: number): string => new Date(Date.parse(iso) + ms).toISOString();
const setupOf = ({ icps, bothSides }: Setup): Setup => ({ icps, bothSides });

export const stopHour = (hour: Hour, now: string): Hour =>
  hour.runningSince === null ? hour : { leftMs: Math.max(0, hour.leftMs - (Date.parse(now) - Date.parse(hour.runningSince))), runningSince: null };

// The clock stops while paused; every pause is a pause row.
function pausedFrom(from: Setup & { hour: Hour | null }, reason: string, now: string): Step {
  return {
    state: { kind: "paused", ...setupOf(from), hour: from.hour === null ? null : stopHour(from.hour, now), reason, since: now },
    effects: [{ kind: "cancelTimer", name: "hour" }, { kind: "logPause", reason }],
  };
}

const overStep = (from: Setup, reason: string, nextAt: string | null): Step => ({
  state: { kind: "over", ...setupOf(from), reason, nextAt },
  effects: [{ kind: "cancelTimer", name: "hour" }],
});

const pickingOf = (from: Setup, hour: Hour): Picking => ({ kind: "picking", ...setupOf(from), hour, prepWaitSince: null, waitingFor: null });

// Back to where an inbound call rang in. Picking was only ever the moment before a pick, so it picks again, with a fresh prep wait:
// the call in between may have taken longer than the cap.
const restore = (origin: Origin): Step =>
  origin.kind === "picking" ? { state: pickingOf(origin, origin.hour), effects: [{ kind: "pick", icps: origin.icps }] } : stay(origin);

// What follows a finished call: the flagged pause, else over when the hour ran out, else where an inbound call came from, else the next pick.
function afterCall(run: Run, now: string): Step {
  if (run.pausePending !== null) return pausedFrom(run, run.pausePending, now);
  if (run.hourEnded) return overStep(run, HOUR_OVER_REASON, null);
  if (run.inboundFrom !== null) return restore(run.inboundFrom);
  return { state: pickingOf(run, run.hour), effects: [{ kind: "pick", icps: run.icps }] };
}

const flagPause = <S extends Run>(state: S, reason: string): S => (state.pausePending === null ? { ...state, pausePending: reason } : state);

const isKey = (event: Event, name: KeyBody["key"]): boolean => event.kind === "key" && event.key.key === name;

function ringingStopped(state: Extract<SessionState, { kind: "ringing" }>): Step {
  return state.hangingUp ? stay(state) : { state: { ...state, hangingUp: true }, effects: [{ kind: "hangup" }] };
}

function fromRinging(state: Extract<SessionState, { kind: "ringing" }>, event: Event, now: string): Step {
  if (event.kind === "phone" && event.event.kind === "answered") {
    const talking: SessionState = {
      kind: "talking", ...setupOf(state), hour: state.hour, pausePending: state.pausePending, hourEnded: state.hourEnded,
      ringingSince: state.ringingSince, inboundFrom: state.inboundFrom, answeredAt: now, muted: false, recordingOther: false,
    };
    return { state: talking, effects: [{ kind: "cancelTimer", name: "ring" }, { kind: "record", track: "mic", on: true }] };
  }
  if (event.kind === "phone" && event.event.kind === "unanswered") {
    return plus(
      [{ kind: "cancelTimer", name: "ring" }, { kind: "closeCall", result: event.event.cause, answeredAt: null, endedAt: now }],
      afterCall(state, now),
    );
  }
  if (event.kind === "phone" && event.event.kind === "dialFailed") {
    return plus([{ kind: "cancelTimer", name: "ring" }, { kind: "dropCall" }], pausedFrom(state, `Dial failed: ${event.event.reason}`, now));
  }
  if ((event.kind === "timer" && event.name === "ring") || isKey(event, "hangup")) return ringingStopped(state);
  if (event.kind === "key" && event.key.key === "pause") return ringingStopped(flagPause(state, event.key.value));
  return stay(state);
}

function fromTalking(state: Extract<SessionState, { kind: "talking" }>, event: Event, now: string): Step {
  const closeTracks: Effect[] = [
    { kind: "record", track: "mic", on: false },
    ...(state.recordingOther ? [{ kind: "record", track: "other", on: false } as const] : []),
  ];
  if (event.kind === "phone" && event.event.kind === "ended") {
    const gap: SessionState = {
      kind: "gap", ...setupOf(state), hour: state.hour, pausePending: state.pausePending, hourEnded: state.hourEnded,
      ringingSince: state.ringingSince, inboundFrom: state.inboundFrom, answeredAt: state.answeredAt, endedAt: now, gapEndsAt: plusMs(now, GAP_MS),
    };
    return { state: gap, effects: [...closeTracks, { kind: "record", track: "note", on: true }, { kind: "timer", name: "gap", ms: GAP_MS }] };
  }
  if (event.kind !== "key") return stay(state);
  switch (event.key.key) {
    case "hangup":
      return { state, effects: [{ kind: "hangup" }] };
    case "voicemail":
      return plus(
        [{ kind: "hangup" }, ...closeTracks, { kind: "closeCall", result: "voicemail", answeredAt: state.answeredAt, endedAt: now }],
        afterCall(state, now),
      );
    case "agreed":
      if (!state.bothSides || state.recordingOther) return stay(state);
      return { state: { ...state, recordingOther: true }, effects: [{ kind: "record", track: "other", on: true }] };
    case "mute":
      return { state: { ...state, muted: !state.muted }, effects: [{ kind: "toggleMute" }] };
    case "digit":
      return { state, effects: [{ kind: "digit", digit: event.key.value }] };
    case "pause":
      return stay(flagPause(state, event.key.value));
    case "resume":
    case "next":
    case "back":
      return stay(state);
  }
}

function fromGap(state: Extract<SessionState, { kind: "gap" }>, event: Event, now: string): Step {
  if (event.kind === "timer" && event.name === "gap") {
    return plus(
      [{ kind: "record", track: "note", on: false }, { kind: "closeCall", result: "talked", answeredAt: state.answeredAt, endedAt: state.endedAt }],
      afterCall(state, now),
    );
  }
  if (event.kind === "key" && event.key.key === "pause") return stay(flagPause(state, event.key.value));
  return stay(state);
}

// The phone is gone: stop what we hold open, keep every recording written so far. A call still open on the
// phone is closed from the call log once the phone is back.
function whenPhoneLost(state: Extract<SessionState, { kind: "ringing" | "talking" | "gap" }>, reason: string, now: string): Step {
  const paused = pausedFrom(state, `${PHONE_LOST_REASON}: ${reason}`, now);
  if (state.kind === "ringing") return plus([{ kind: "cancelTimer", name: "ring" }], paused);
  if (state.kind === "talking") {
    const tracks: Effect[] = [{ kind: "closeTrackNow", track: "mic" }, ...(state.recordingOther ? [{ kind: "closeTrackNow", track: "other" } as const] : [])];
    return plus(tracks, paused);
  }
  return plus(
    [
      { kind: "cancelTimer", name: "gap" },
      { kind: "closeTrackNow", track: "note" },
      { kind: "closeCall", result: "talked", answeredAt: state.answeredAt, endedAt: state.endedAt },
    ],
    paused,
  );
}

function fromPaused(state: Extract<SessionState, { kind: "paused" }>, event: Event, now: string): Step {
  if (!isKey(event, "resume")) return stay(state);
  const hour: Hour = state.hour ?? { leftMs: HOUR_MS, runningSince: null };
  if (hour.leftMs <= 0) return plus([{ kind: "logResume" }], overStep(state, HOUR_OVER_REASON, null));
  return {
    state: pickingOf(state, { leftMs: hour.leftMs, runningSince: now }),
    effects: [{ kind: "logResume" }, { kind: "timer", name: "hour", ms: hour.leftMs }, { kind: "pick", icps: state.icps }],
  };
}

// Before the first call: no clock yet, so pause here stops nothing.
function fromReady(state: Extract<SessionState, { kind: "ready" }>, event: Event, now: string): Step {
  if (isKey(event, "next")) {
    return {
      state: pickingOf(state, { leftMs: HOUR_MS, runningSince: now }),
      effects: [{ kind: "timer", name: "hour", ms: HOUR_MS }, { kind: "pick", icps: state.icps }],
    };
  }
  if (event.kind === "key" && event.key.key === "pause") return pausedFrom({ ...state, hour: null }, event.key.value, now);
  if (isKey(event, "back")) return { state: INITIAL_STATE, effects: [{ kind: "endSession" }] };
  return stay(state);
}

function fromPicking(state: Extract<SessionState, { kind: "picking" }>, event: Event, now: string): Step {
  if (event.kind === "picked") {
    if (event.result.kind === "empty") return overStep(state, LIST_EMPTY_REASON, event.result.nextAt);
    const waitedMs = state.prepWaitSince === null ? 0 : Date.parse(now) - Date.parse(state.prepWaitSince);
    if (event.prepPending !== null && waitedMs < PREP_WAIT_MS) {
      return {
        state: { ...state, prepWaitSince: state.prepWaitSince ?? now, waitingFor: event.prepPending },
        effects: [{ kind: "timer", name: "prepWait", ms: PREP_POLL_MS }],
      };
    }
    const preview: SessionState = {
      kind: "preview", ...setupOf(state), hour: state.hour, pausePending: null, hourEnded: false, ringingSince: now, inboundFrom: null, dialAt: plusMs(now, READ_MS),
    };
    return { state: preview, effects: [{ kind: "openCall", target: event.result }, { kind: "timer", name: "read", ms: READ_MS }] };
  }
  if (event.kind === "timer" && event.name === "prepWait") return { state, effects: [{ kind: "pick", icps: state.icps }] };
  if (event.kind === "timer" && event.name === "hour") return plus([{ kind: "cancelTimer", name: "prepWait" }], overStep(state, HOUR_OVER_REASON, null));
  if (event.kind === "key" && event.key.key === "pause") return plus([{ kind: "cancelTimer", name: "prepWait" }], pausedFrom(state, event.key.value, now));
  return stay(state);
}

// Reading is part of the hour. Leaving without a dial deletes the call row the preview opened.
function fromPreview(state: Extract<SessionState, { kind: "preview" }>, event: Event, now: string): Step {
  const dialNow = (cancel: Effect[]): Step => ({
    state: { kind: "ringing", ...setupOf(state), hour: state.hour, pausePending: null, hourEnded: false, ringingSince: now, inboundFrom: null, hangingUp: false },
    effects: [...cancel, { kind: "dial" }, { kind: "timer", name: "ring", ms: RING_MS }],
  });
  const dropped: Effect[] = [{ kind: "cancelTimer", name: "read" }, { kind: "dropCall" }];
  if (event.kind === "timer" && event.name === "read") return dialNow([]);
  if (isKey(event, "next")) return dialNow([{ kind: "cancelTimer", name: "read" }]);
  if (event.kind === "timer" && event.name === "hour") return plus(dropped, overStep(state, HOUR_OVER_REASON, null));
  if (event.kind === "key" && event.key.key === "pause") return plus(dropped, pausedFrom(state, event.key.value, now));
  return stay(state);
}

// --- an incoming call ---

const STOPPED_HOUR: Hour = { leftMs: HOUR_MS, runningSince: null }; // an inbound call before the hour began still needs a clock to carry

const hourOf = (origin: Origin): Hour | null => (origin.kind === "ready" || origin.kind === "over" ? null : origin.hour);

function asOrigin(state: SessionState): Origin {
  if (state.kind === "ready" || state.kind === "picking" || state.kind === "gap" || state.kind === "paused" || state.kind === "over") return state;
  throw new Error(`session: ${state.kind} cannot follow a call that rang in`);
}

function incomingCall(state: SessionState, number: string, now: string): Step {
  switch (state.kind) {
    case "ready":
    case "picking":
    case "gap":
    case "paused":
      return {
        state: { kind: "inbound", ...setupOf(state), hour: hourOf(state), number, ringingSince: now, origin: state },
        effects: [{ kind: "openInbound", number }],
      };
    case "preview": // no call was placed: the row goes, and the pick is made again after the inbound call, as from picking
      return {
        state: { kind: "inbound", ...setupOf(state), hour: state.hour, number, ringingSince: now, origin: pickingOf(state, state.hour) },
        effects: [{ kind: "cancelTimer", name: "read" }, { kind: "dropCall" }, { kind: "openInbound", number }],
      };
    case "ringing":
    case "talking": // call waiting: logged for the callback queue, the call in hand goes on
      return { state, effects: [{ kind: "openInbound", number }, { kind: "missedInbound" }] };
    default:
      return stay(state);
  }
}

// The clock and the gap run on while it rings; the pick the gap ends with waits until the call has been dealt with.
function originAfter(origin: Origin, event: Event, now: string): { origin: Origin; effects: Effect[] } {
  const stepped = next(origin, event, now);
  return { origin: asOrigin(stepped.state), effects: stepped.effects.filter((effect) => effect.kind !== "pick") };
}

function originTimer(state: Extract<SessionState, { kind: "inbound" }>, event: Event, now: string): Step {
  const after = originAfter(state.origin, event, now);
  return { state: { ...state, origin: after.origin, hour: hourOf(after.origin) }, effects: after.effects };
}

// Answering ends a gap still running: its note and its call close first, while the runner's current call is still that one.
function answeredInbound(state: Extract<SessionState, { kind: "inbound" }>, now: string): Step {
  const gapEnded = state.origin.kind === "gap" ? originAfter(state.origin, { kind: "timer", name: "gap" }, now) : null;
  const origin = gapEnded === null ? state.origin : gapEnded.origin;
  const talking: SessionState = {
    kind: "talking", ...setupOf(state), hour: hourOf(origin) ?? STOPPED_HOUR, pausePending: null, hourEnded: false,
    ringingSince: state.ringingSince, inboundFrom: origin, answeredAt: now, muted: false, recordingOther: false,
  };
  const closeGap: Effect[] = gapEnded === null ? [] : [{ kind: "cancelTimer", name: "gap" }, ...gapEnded.effects];
  return { state: talking, effects: [...closeGap, { kind: "adoptInbound" }, { kind: "record", track: "mic", on: true }] };
}

function fromInbound(state: Extract<SessionState, { kind: "inbound" }>, event: Event, now: string): Step {
  if (event.kind === "timer") return originTimer(state, event, now);
  if (event.kind !== "phone") return stay(state);
  switch (event.event.kind) {
    case "answered":
      return answeredInbound(state, now);
    case "unanswered":
    case "lost": // the poll cannot tell whether it was answered: logged as missed, the call log settles it at the next start
      return plus([{ kind: "missedInbound" }], restore(state.origin));
    default:
      return stay(state);
  }
}

export function next(state: SessionState, event: Event, now: string): Step {
  if (event.kind === "phone" && event.event.kind === "incoming") return incomingCall(state, event.event.number, now);
  switch (state.kind) {
    case "start":
      return event.kind === "begin"
        ? { state: { kind: "checking", icps: event.icps, bothSides: event.bothSides }, effects: [{ kind: "runChecks" }] }
        : stay(state);
    case "checking":
      if (event.kind !== "checks") return stay(state);
      if (!event.ok) return { state: { kind: "start", checks: event.reasons }, effects: [{ kind: "endSession" }] };
      return stay({ kind: "briefing", ...setupOf(state) });
    case "briefing":
      return isKey(event, "next")
        ? { state: { kind: "practice", ...setupOf(state) }, effects: [{ kind: "timer", name: "practice", ms: PRACTICE_MS }] }
        : stay(state);
    case "practice":
      return isKey(event, "next") || (event.kind === "timer" && event.name === "practice")
        ? { state: { kind: "ready", ...setupOf(state) }, effects: [{ kind: "cancelTimer", name: "practice" }] }
        : stay(state);
    case "ready":
      return fromReady(state, event, now);
    case "picking":
      return fromPicking(state, event, now);
    case "preview":
      return fromPreview(state, event, now);
    case "ringing":
    case "talking":
    case "gap":
      if (event.kind === "phone" && event.event.kind === "lost") return whenPhoneLost(state, event.event.reason, now);
      if (event.kind === "timer" && event.name === "hour") return stay({ ...state, hourEnded: true });
      if (state.kind === "ringing") return fromRinging(state, event, now);
      return state.kind === "talking" ? fromTalking(state, event, now) : fromGap(state, event, now);
    case "inbound":
      return fromInbound(state, event, now);
    case "paused":
      return fromPaused(state, event, now);
    case "over":
      return isKey(event, "next") ? stay({ kind: "review", ...setupOf(state) }) : stay(state);
    case "review":
      return isKey(event, "next") ? { state: INITIAL_STATE, effects: [{ kind: "endSession" }] } : stay(state);
  }
}
