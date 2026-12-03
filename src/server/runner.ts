import type { DatabaseSync } from "node:sqlite";
import type { CallRow, CallView, Check, CompanyRow, KeyBody, PrepOutput, SessionBody, StartAnswer, Tip, Track, ViewState } from "../shared/types.ts";
import { MIC_STALL_MS, TAIL_GRACE_MS, TrackClosedError, diskCheck } from "./audio.ts";
import type { AudioStore } from "./audio.ts";
import { berlinTime } from "./days.ts";
import { backupDb } from "./db.ts";
import { importMissedCalls, openInboundCall, recordMissedCall } from "./inbound.ts";
import { enqueueTalkedCalls, offlineJobs, requeueStaleJobs, runDueJobs, startSessionJobs } from "./jobs.ts";
import type { JobHandlers } from "./jobs.ts";
import {
  POLL_MS, dial, errorText, germanNumberProblem, hangUp, newInboundTracker, newTracker, noticeIncoming, pollSnapshot, readCallLog, runStartChecks, sendDigit,
  toggleMute, trackCall, trackInbound, unreturnedMissedCalls,
} from "./phone.ts";
import type { CallLogRow, CallTracker, Exec, PhoneEvent, PlaceCall, Snapshot } from "./phone.ts";
import { filterValues, icpOf, readIcps } from "./icp.ts";
import { callCard, closeCall, dropUnansweredCall, icpFirmCounts, icpReadiness, loadPickData, openOutboundCall, readySummary, selectAll, selectOne, sessionStats, stampDialStart } from "./picks.ts";
import { currentPrep } from "./prep.ts";
import { closeOpenCall, resumeOpenSession } from "./resume.ts";
import type { SavedState } from "./resume.ts";
import { pickNext } from "./rules.ts";
import { INITIAL_STATE, next } from "./session.ts";
import type { Effect, Event, SessionState, TimerName } from "./session.ts";

export interface RunnerDeps {
  db: DatabaseSync;
  exec: Exec;
  placeCall: PlaceCall; // phoneLinkCall: the call's sound reaches the laptop only when Phone Link places it
  callSimCarrierId: number; // config.callSimCarrierId
  audio: AudioStore;
  audioDir: string; // where the audio store writes: a restart wraps what a crash left there
  backupDir: string;
  jobs: JobHandlers; // what the queue runs: transcribe, review, fix, worst, prep, brief
  topUp: (sessionId: number, icps: string[]) => void; // topUpPreps with its sources bound
  openerTip: () => Tip | null; // standardOpener over the sales folder's tips; read once per session (begin, resume), never on the view path
  freeBytes: () => Promise<number>;
  now: () => string; // ISO
}

export interface Runner {
  view(): ViewState;
  subscribe(listener: (view: ViewState) => void): () => void;
  icps(): { name: string; firms: number }[]; // every stored ICP with the firms it matches
  startAnswer(): Promise<StartAnswer>;
  begin(body: SessionBody): Promise<{ view: ViewState } | { refused: string }>;
  key(body: KeyBody): Promise<void>;
  audio(callId: number, track: Track, seq: number, pcm: Buffer): Promise<void>;
  resume(): Promise<void>; // once at start, before the first tick: picks up a session a crash left open
  closeForExit(): Promise<void>; // Ctrl+C: ends the session, or during a call leaves it to the restart's call-log check
  tick(): Promise<void>; // one phone poll + due timers; the interval below calls it every 300 ms
  runJobs(): Promise<void>; // every due job, one at a time; the second interval below calls it, never tick (a transcription takes minutes)
  start(): void;
  stop(): void;
}

const PHONE_CONNECTED = { ok: true, text: "phone connected" };
const JOB_POLL_MS = 5000;
export const OFF_HOOK = "a call is still on the phone: end it, then Resume";
const OFF_HOOK_WAIT_MS = 4000;
const MISSED_MAX_AGE_MS = 14 * 86_400_000;
const OFF_HOOK_POLL_MS = 400;

type ShownCall = Pick<CallView, "e164" | "known" | "card" | "proofUrl" | "history" | "askFor" | "sharedLine">;

const hasFailed = (checks: Check[]): boolean => checks.some((entry) => entry.status === "fail");

// Polled while a call can ring in or is running; briefing, practice, over and review skip it, so a call then waits for the call log at the next start.
const POLLED_STATES: readonly SessionState["kind"][] = ["start", "ready", "picking", "preview", "ringing", "talking", "gap", "inbound", "paused"];

// The ringing-in call between its first poll and its end.
interface InboundCall {
  call: CallRow;
  shown: ShownCall;
  tracker: CallTracker;
  answeredAt: string | null; // outside a session only: the machine holds it inside one
}

export function createRunner(deps: RunnerDeps): Runner {
  const { db } = deps;
  let state: SessionState = INITIAL_STATE;
  let sessionId: number | null = null;
  let callId: number | null = null;
  let shownCall: ShownCall | null = null;
  let calling = false; // the dial script is running
  let placedAt: string | null = null; // when Call was pressed; null after a restart: the state's ringingSince stands
  let slot: number | null = null;
  let subscriptionId: string | null = null;
  let tracker: CallTracker = newTracker();
  let inbound: InboundCall | null = null;
  let ringAnnounced = false; // the dump still shows the ring already turned into an `incoming` event
  let phoneStatus = { ok: false, text: "not checked yet" };
  let alert: string | null = null;
  let micAlerted = false;
  let openerTip: Tip | null = null; // the session's standard opener
  const deadlines = new Map<TimerName, number>();
  // Stopped tracks stay open for the tail grace so the browser's last chunk still lands; independent of the session.
  const pendingCloses: { callId: number; track: Track; atMs: number }[] = [];
  const listeners = new Set<(view: ViewState) => void>();
  let chain: Promise<void> = Promise.resolve();
  let interval: NodeJS.Timeout | null = null;
  let jobInterval: NodeJS.Timeout | null = null;
  let ticking = false;
  let runningJobs = false;

  const insertSession = db.prepare("INSERT INTO session (started_at, icps, both_sides, state) VALUES (?, ?, ?, ?)");
  const saveSession = db.prepare("UPDATE session SET state = ? WHERE id = ?");
  const endSessionRow = db.prepare("UPDATE session SET ended_at = ? WHERE id = ?");
  const markPartial = db.prepare("UPDATE call SET audio_partial = 1 WHERE id = ?");
  const stampOpener = db.prepare("UPDATE call SET opener = ? WHERE id = ?");
  const insertPause = db.prepare("INSERT INTO pause (session_id, at, reason) VALUES (?, ?, ?)");
  const resumePause = db.prepare("UPDATE pause SET resumed_at = ? WHERE session_id = ? AND resumed_at IS NULL");

  const nowMs = (): number => Date.parse(deps.now());
  const requireSession = (): number => {
    if (sessionId === null) throw new Error("runner: no open session");
    return sessionId;
  };
  const requireCall = (): number => {
    if (callId === null) throw new Error("runner: no open call");
    return callId;
  };
  const requireInbound = (): InboundCall => {
    if (inbound === null) throw new Error("runner: no incoming call");
    return inbound;
  };

  // The saved state is what a restart resumes from; callId rides along because the pure machine never sees row ids.
  const save = (stopped = false): void => {
    if (sessionId === null) return;
    const saved: SavedState = { machine: state, callId, inboundCallId: inbound?.call.id ?? null, savedAt: deps.now(), stopped };
    saveSession.run(JSON.stringify(saved), sessionId);
  };

  const showCall = (call: CallRow): ShownCall => ({ e164: call.e164, known: call.number_id !== null, ...callCard(db, call) });
  const requireCallRow = (id: number): CallRow => {
    const row = selectOne<CallRow>(db, "SELECT * FROM call WHERE id = ?", id);
    if (row === undefined) throw new Error(`call ${id} not found`);
    return row;
  };

  // Read when the view is built, not when the call opens: the prep job may finish while the phone rings or the call runs.
  function prepOf(companyId: number | null): CallView["prep"] {
    const stored = companyId === null ? undefined : currentPrep(db, companyId);
    if (stored === undefined) return null;
    return { card: stored.output === null ? null : (JSON.parse(stored.output) as PrepOutput), at: stored.created_at };
  }

  // The firm's name while its prep job is queued or running (the session waits for it); a firm without a name shows its number.
  function pendingPrepOf(numberId: number): string | null {
    const pending = selectOne<{ label: string }>(
      db,
      `SELECT COALESCE(company.name, number.e164) AS label FROM number
       JOIN company ON company.id = number.company_id
       JOIN job ON job.company_id = company.id AND job.kind = 'prep' AND job.status IN ('queued', 'running')
       WHERE number.id = ? LIMIT 1`,
      numberId,
    );
    return pending === undefined ? null : pending.label;
  }

  // What the screen showed when an outbound call was answered (the prep card's opener, else the standard one): the opener test counts the call under it.
  function stampShownOpener(forCall: number): void {
    const { company_id: companyId } = requireCallRow(forCall);
    stampOpener.run(prepOf(companyId)?.card?.opener.tip_name ?? openerTip?.name ?? null, forCall);
  }

  function callView(running: Extract<SessionState, { kind: "preview" | "ringing" | "talking" | "gap" }>): CallView | null {
    if (callId === null || shownCall === null) return null;
    return {
      id: callId,
      ...shownCall,
      prep: prepOf(requireCallRow(callId).company_id),
      openerTip,
      calling,
      ringingSince: placedAt ?? running.ringingSince,
      answeredAt: running.kind === "preview" || running.kind === "ringing" ? null : running.answeredAt,
      gapEndsAt: running.kind === "gap" ? running.gapEndsAt : null,
      dialAt: running.kind === "preview" ? running.dialAt : null,
      muted: running.kind === "talking" && running.muted,
      recordingOther: running.kind === "talking" && running.recordingOther,
    };
  }

  function inboundView(ringing: Extract<SessionState, { kind: "inbound" }>): CallView {
    const { call, shown } = requireInbound();
    return {
      id: call.id, ...shown, prep: prepOf(call.company_id), openerTip, calling: false, ringingSince: ringing.ringingSince, answeredAt: null, gapEndsAt: null, dialAt: null, muted: false, recordingOther: false,
    };
  }

  const view = (): ViewState => {
    const base: ViewState = {
      screen: state.kind, checks: [], hour: null, phone: phoneStatus, call: null, pause: null, pendingPause: null,
      hourEndsAfterCall: false, preparing: null, stats: null, ready: null, over: null, reviewSessionId: null, bothSides: false, alert, offlineJobs: offlineJobs(db),
    };
    if (state.kind === "start") return { ...base, checks: state.checks };
    const inSession: ViewState = {
      ...base, bothSides: state.bothSides, stats: sessionId === null ? null : sessionStats(db, sessionId),
    };
    switch (state.kind) {
      case "checking":
      case "briefing":
      case "practice":
        return inSession;
      case "ready":
        return { ...inSession, ready: readySummary(db, requireSession(), state.icps, deps.now()) };
      case "picking":
        return { ...inSession, hour: state.hour, preparing: state.waitingFor };
      case "inbound":
        return { ...inSession, hour: state.hour, call: inboundView(state) };
      case "paused":
        return { ...inSession, hour: state.hour, pause: { reason: state.reason, since: state.since } };
      case "over":
        return { ...inSession, over: { reason: state.reason, nextAt: state.nextAt } };
      case "review":
        return { ...inSession, reviewSessionId: requireSession() };
      case "preview":
      case "ringing":
      case "talking":
      case "gap":
        return { ...inSession, hour: state.hour, call: callView(state), pendingPause: state.pausePending, hourEndsAfterCall: state.hourEnded };
    }
  };

  const publish = (): void => {
    const current = view();
    for (const listener of listeners) listener(current);
  };

  const lost = (error: unknown): Event => {
    console.error(`phone lost: ${errorText(error)}`);
    return { kind: "phone", event: { kind: "lost", reason: errorText(error) } };
  };

  async function phoneCommand(command: () => Promise<void>): Promise<Event | null> {
    try {
      await command();
      return null;
    } catch (error) {
      return lost(error);
    }
  }

  async function phonePhase(): Promise<Snapshot["phase"]> {
    if (slot === null) throw new Error("runner: dialing but no SIM slot was found by the start checks");
    return (await pollSnapshot(deps.exec, slot)).phase;
  }

  // A call we just hung up (voicemail key, hang-up) shows on the phone for a moment after the key.
  async function phoneIdleSoon(): Promise<boolean> {
    for (let waited = 0; ; waited += OFF_HOOK_POLL_MS) {
      if ((await phonePhase()) === "idle") return true;
      if (waited >= OFF_HOOK_WAIT_MS) return false;
      await new Promise((resolve) => setTimeout(resolve, OFF_HOOK_POLL_MS));
    }
  }

  // A refusal means the script pressed nothing (dialFailed); a throw may have pressed Call, so the call log settles it (lost).
  // The phone is asked before and after: a live call never gets a second number, and a dialog pressed by hand after
  // the script gave up is a real call that is followed, never dropped.
  async function placeOutbound(e164: string): Promise<Event | null> {
    try {
      if (!(await phoneIdleSoon())) return { kind: "phone", event: { kind: "dialFailed", reason: OFF_HOOK } };
      const answer = await dial(deps.placeCall, e164);
      if ("placed" in answer) return null;
      if ((await phonePhase()) !== "idle") {
        console.error(`dial refused (${answer.refused}), but the phone is in a call: following it`);
        return null;
      }
      console.error(`dial refused: ${answer.refused}`);
      return { kind: "phone", event: { kind: "dialFailed", reason: answer.refused } };
    } catch (error) {
      return lost(error);
    }
  }

  // The mic or disk failing is outside our control: the call goes on, the screen says so, the recording is marked partial.
  function recordingFailed(error: unknown, forCall: number | null): void {
    alert = `Recording problem: ${errorText(error)}. The call goes on.`;
    if (forCall !== null) markPartial.run(forCall);
  }

  async function closeTrack(forCall: number, track: Track): Promise<void> {
    try {
      await deps.audio.close(forCall, track);
    } catch (error) {
      recordingFailed(error, forCall);
    }
  }

  async function collectChecks(): Promise<{ checks: Check[] }> {
    try {
      const phone = await runStartChecks(deps.exec, deps.callSimCarrierId);
      const checks = [...phone.checks, diskCheck(await deps.freeBytes())];
      phoneStatus = phone.checks[0]?.status === "ok" ? PHONE_CONNECTED : { ok: false, text: phone.checks[0]?.text ?? "not checked yet" };
      slot = phone.slot;
      subscriptionId = phone.subscriptionId;
      return { checks };
    } catch (error) {
      slot = null;
      subscriptionId = null;
      return { checks: [{ name: "checks", status: "fail", text: errorText(error) }] };
    }
  }

  // Preps are an aid: a top-up that fails (sales folder unreadable) is shown, and the dialing goes on with the standard opener.
  function queuePreps(forSession: number, icps: string[]): void {
    try {
      deps.topUp(forSession, icps);
    } catch (error) {
      alert = `Call prep could not be queued: ${errorText(error)}. Calls go on with the standard opener.`;
      publish();
    }
  }

  // The sales folder is outside our control: unreadable, the calls ring without an opener line and the screen says why.
  function loadOpenerTip(): void {
    try {
      openerTip = deps.openerTip();
    } catch (error) {
      openerTip = null;
      alert = `The standard opener could not be read: ${errorText(error)}.`;
      publish();
    }
  }

  async function perform(effect: Effect): Promise<Event | null> {
    switch (effect.kind) {
      case "runChecks": {
        const { checks } = await collectChecks();
        return { kind: "checks", ok: !hasFailed(checks), reasons: checks };
      }
      case "pick": {
        const result = pickNext(new Date(deps.now()), loadPickData(db, requireSession(), effect.icps));
        queuePreps(requireSession(), effect.icps); // first: the firm just picked is in the window, so its job exists when pendingPrepOf looks
        return { kind: "picked", result, prepPending: result.kind === "call" ? pendingPrepOf(result.numberId) : null };
      }
      case "openCall": {
        const call = openOutboundCall(db, requireSession(), effect.target, deps.now());
        callId = call.id;
        shownCall = showCall(call);
        tracker = newTracker();
        placedAt = null; // the previous call's dial moment must not show on this card
        return null;
      }
      case "dial": {
        const call = requireCallRow(requireCall());
        // Never dial what phone.ts refuses (not a German number): it counts as dead, so the number is never picked again.
        if (germanNumberProblem(call.e164) !== null) return { kind: "phone", event: { kind: "unanswered", cause: "dead" } };
        stampDialStart(db, call.id, deps.now());
        calling = true;
        publish(); // "Calling…" while Phone Link opens: the step publishes only after its effects
        const failed = await placeOutbound(call.e164);
        calling = false;
        if (failed === null) placedAt = deps.now();
        return failed;
      }
      case "dropCall": {
        dropUnansweredCall(db, requireCall());
        callId = null;
        shownCall = null;
        return null;
      }
      case "hangup":
        tracker = { ...tracker, hangupSent: true };
        return phoneCommand(() => hangUp(deps.exec));
      case "toggleMute":
        return phoneCommand(() => toggleMute(deps.exec));
      case "digit":
        return phoneCommand(() => sendDigit(deps.exec, effect.digit));
      case "record": {
        const recordedCall = requireCall();
        if (!effect.on) {
          pendingCloses.push({ callId: recordedCall, track: effect.track, atMs: nowMs() + TAIL_GRACE_MS });
          return null;
        }
        try {
          await deps.audio.open(recordedCall, effect.track, nowMs());
        } catch (error) {
          recordingFailed(error, recordedCall);
        }
        return null;
      }
      case "closeTrackNow":
        await closeTrack(requireCall(), effect.track);
        return null;
      case "timer":
        deadlines.set(effect.name, nowMs() + effect.ms);
        return null;
      case "cancelTimer":
        deadlines.delete(effect.name);
        return null;
      case "closeCall":
        closeCall(db, requireCall(), { result: effect.result, answeredAt: effect.answeredAt, endedAt: effect.endedAt }, deps.now());
        if (effect.result === "talked") enqueueTalkedCalls(db, deps.now());
        return null;
      case "logPause":
        insertPause.run(requireSession(), deps.now(), effect.reason);
        return null;
      case "logResume":
        resumePause.run(deps.now(), requireSession());
        return null;
      case "openInbound": {
        const call = openInboundCall(db, requireSession(), effect.number, deps.now());
        inbound = { call, shown: showCall(call), tracker: newInboundTracker(), answeredAt: null };
        return null;
      }
      case "adoptInbound": {
        const adopted = requireInbound();
        callId = adopted.call.id;
        shownCall = adopted.shown;
        tracker = adopted.tracker;
        inbound = null;
        return null;
      }
      case "missedInbound":
        recordMissedCall(db, requireInbound().call, deps.now());
        inbound = null;
        return null;
      case "endSession": {
        const now = deps.now();
        endSessionRow.run(now, requireSession());
        await backupDb(db, deps.backupDir, berlinTime(new Date(now)).date);
        sessionId = null;
        callId = null;
        shownCall = null;
        slot = null;
        subscriptionId = null;
        micAlerted = false;
        deadlines.clear();
        return null;
      }
    }
  }

  // The state is saved before its effects run; effects that fail on the phone come back as follow-up events.
  async function step(event: Event): Promise<void> {
    if (event.kind === "phone" && event.event.kind === "lost") phoneStatus = { ok: false, text: event.event.reason };
    const result = next(state, event, deps.now());
    const wasRinging = state.kind === "ringing"; // an inbound call answers from `inbound`, never from here
    state = result.state;
    save();
    if (wasRinging && state.kind === "talking") stampShownOpener(requireCall());
    const followUps: Event[] = [];
    for (const effect of result.effects) {
      const followUp = await perform(effect);
      if (followUp !== null) followUps.push(followUp);
    }
    save();
    publish();
    for (const followUp of followUps) await step(followUp);
  }

  // One event at a time, so a poll, a timer and a key press never interleave their effects.
  function dispatch(event: Event): Promise<void> {
    const run = chain.then(() => step(event));
    chain = run.catch(() => undefined);
    return run;
  }

  const openTrack = (): Track | null => (state.kind === "talking" ? "mic" : state.kind === "gap" ? "note" : null);

  function checkMicStall(): void {
    const track = openTrack();
    if (track === null || callId === null || micAlerted) return;
    const silent = deps.audio.silentMs(callId, track, nowMs());
    if (silent === null || silent <= MIC_STALL_MS) return;
    micAlerted = true;
    alert = `The microphone stopped: nothing recorded for ${Math.round(silent / 1000)} s. The call goes on.`;
    markPartial.run(callId);
    publish();
  }

  // Resuming after the phone was lost: a call the phone no longer shows is closed from its call log first.
  // False = the phone does not answer yet, so the session stays paused with the reason on screen.
  async function phoneBack(): Promise<boolean> {
    try {
      if (slot === null || subscriptionId === null) {
        const { checks } = await collectChecks();
        if (slot === null || subscriptionId === null) throw new Error(checks.find((entry) => entry.status === "fail")?.text ?? "phone not checked");
      }
      await closeOpenCall({ db, exec: deps.exec, audioDir: deps.audioDir, now: deps.now }, callId, subscriptionId);
      enqueueTalkedCalls(db, deps.now()); // the call log may have closed it as a conversation
      phoneStatus = PHONE_CONNECTED;
      return true;
    } catch (error) {
      phoneStatus = { ok: false, text: errorText(error) };
      publish();
      return false;
    }
  }

  function followOwnCall(snapshot: Snapshot): PhoneEvent | null {
    const polled = trackCall(tracker, snapshot);
    tracker = polled.tracker;
    return polled.event;
  }

  function followInbound(snapshot: Snapshot): PhoneEvent | null {
    const current = requireInbound();
    const polled = trackInbound(current.tracker, snapshot);
    inbound = { ...current, tracker: polled.tracker };
    return polled.event;
  }

  // No session, so no machine: the call gets its row and its end, and nothing is recorded or reviewed.
  function followCallOutsideSession(snapshot: Snapshot): void {
    const notice = noticeIncoming(ringAnnounced, snapshot);
    ringAnnounced = notice.announced;
    if (inbound === null) {
      if (notice.event?.kind !== "incoming") return;
      const call = openInboundCall(db, null, notice.event.number, deps.now());
      inbound = { call, shown: showCall(call), tracker: newInboundTracker(), answeredAt: null };
      return;
    }
    const event = followInbound(snapshot);
    const current = requireInbound();
    const now = deps.now();
    if (event?.kind === "answered") {
      inbound = { ...current, answeredAt: now };
    } else if (event?.kind === "unanswered") {
      recordMissedCall(db, current.call, now);
      inbound = null;
    } else if (event?.kind === "ended") {
      closeCall(db, current.call.id, { result: "talked", answeredAt: current.answeredAt, endedAt: now }, now);
      inbound = null;
    }
  }

  // One poll: our own call's progress, the inbound call's, and a new ring. The call states and `inbound` need the phone;
  // elsewhere a silent phone only shows in the header.
  async function pollPhone(): Promise<void> {
    const inCall = state.kind === "ringing" || state.kind === "talking" || state.kind === "gap";
    const needsPhone = inCall || state.kind === "inbound";
    if (slot === null) {
      if (needsPhone) throw new Error("runner: a call is running but no SIM slot was found by the start checks");
      return;
    }
    if (!POLLED_STATES.includes(state.kind)) return;
    let snapshot: Snapshot;
    try {
      snapshot = await pollSnapshot(deps.exec, slot);
    } catch (error) {
      if (needsPhone) {
        await dispatch(lost(error));
      } else if (phoneStatus.ok || phoneStatus.text !== errorText(error)) {
        phoneStatus = { ok: false, text: errorText(error) };
        publish();
      }
      return;
    }
    phoneStatus = PHONE_CONNECTED;
    if (state.kind === "start") {
      followCallOutsideSession(snapshot);
      return;
    }
    const event = state.kind === "inbound" ? followInbound(snapshot) : inCall ? followOwnCall(snapshot) : null;
    if (event !== null) await dispatch({ kind: "phone", event });
    const notice = noticeIncoming(ringAnnounced, snapshot);
    ringAnnounced = notice.announced;
    if (notice.event !== null) await dispatch({ kind: "phone", event: notice.event });
  }

  // Calls missed while we were busy or the program was closed top the first pick. The phone not answering is shown, never a stop.
  async function readMissedCalls(): Promise<void> {
    if (subscriptionId === null) throw new Error("runner: the checks passed without a SIM subscription");
    let log: CallLogRow[];
    try {
      log = await readCallLog(deps.exec, subscriptionId);
    } catch (error) {
      alert = `Missed calls could not be read from the phone: ${errorText(error)}`;
      publish();
      return;
    }
    const oldest = nowMs() - MISSED_MAX_AGE_MS; // the SIM's log reaches back before the program: those are no callbacks
    importMissedCalls(db, unreturnedMissedCalls(log).filter((missed) => missed.date >= oldest));
  }

  async function tick(): Promise<void> {
    await pollPhone();
    for (const [name, dueMs] of [...deadlines]) {
      if (nowMs() < dueMs) continue;
      deadlines.delete(name);
      await dispatch({ kind: "timer", name });
    }
    for (const pending of pendingCloses.filter((entry) => nowMs() >= entry.atMs)) {
      pendingCloses.splice(pendingCloses.indexOf(pending), 1);
      await closeTrack(pending.callId, pending.track);
    }
    checkMicStall();
  }

  async function runJobs(): Promise<void> {
    await runDueJobs(db, deps.jobs, deps.now);
    publish(); // a finished job changes what the header and the review screen show
  }

  return {
    view,
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },

    icps: () => icpFirmCounts(db),

    async startAnswer() {
      const { checks } = await collectChecks();
      publish();
      const companies = selectAll<CompanyRow>(db, "SELECT * FROM company ORDER BY import_order, id");
      const stored = readIcps(db);
      const matched = icpOf(companies, stored, stored);
      const unmatched = companies.filter((company) => !(company.id in matched)).map(({ id, name, city, employees }) => ({ id, name, city, employees }));
      return { icps: icpReadiness(db, deps.now()), values: filterValues(companies), unmatched, checks };
    },

    async begin(body) {
      if (sessionId !== null) return { refused: "a session is already running" };
      if (inbound !== null) return { refused: "a call is coming in: finish it first" };
      alert = null;
      micAlerted = false;
      const initial: SavedState = { machine: INITIAL_STATE, callId: null, inboundCallId: null, savedAt: deps.now(), stopped: false };
      sessionId = Number(insertSession.run(deps.now(), JSON.stringify(body.icps), body.bothSides ? 1 : 0, JSON.stringify(initial)).lastInsertRowid);
      startSessionJobs(db, sessionId, deps.now());
      await dispatch({ kind: "begin", icps: body.icps, bothSides: body.bothSides });
      if (state.kind === "start") return { refused: state.checks.filter((entry) => entry.status === "fail").map((entry) => entry.text).join("; ") };
      loadOpenerTip();
      queuePreps(requireSession(), body.icps); // briefing and practice give the preps their first 5+ minutes
      await readMissedCalls();
      return { view: view() };
    },

    async key(body) {
      if (body.key === "resume" && state.kind === "paused" && !(await phoneBack())) return;
      await dispatch({ kind: "key", key: body });
    },

    async audio(forCallId, track, seq, pcm) {
      try {
        await deps.audio.append(forCallId, track, seq, pcm, nowMs());
      } catch (error) {
        if (error instanceof TrackClosedError) throw error;
        recordingFailed(error, forCallId);
        publish();
        throw error;
      }
    },

    async resume() {
      const resumed = await resumeOpenSession({ db, exec: deps.exec, audioDir: deps.audioDir, callSimCarrierId: deps.callSimCarrierId, now: deps.now });
      requeueStaleJobs(db, deps.now());
      enqueueTalkedCalls(db, deps.now()); // the restart may have closed a call as a conversation
      if (resumed === null) return;
      sessionId = resumed.sessionId;
      loadOpenerTip();
      state = resumed.state;
      callId = resumed.callId;
      slot = resumed.slot;
      subscriptionId = resumed.subscriptionId;
      phoneStatus = resumed.phoneProblem === null ? PHONE_CONNECTED : { ok: false, text: resumed.phoneProblem };
      if ((state.kind === "talking" || state.kind === "ringing") && callId !== null) {
        tracker = { ...newTracker(), answered: state.kind === "talking", seenOngoing: true };
        const resumedCall = requireCallRow(callId);
        shownCall = showCall(resumedCall);
        // An answer the restart itself found (ringing → talking in resume.ts) never passed through step(); a stamp made before the crash stays.
        if (state.kind === "talking" && resumedCall.direction === "out" && resumedCall.opener === null) stampShownOpener(callId);
      }
      for (const effect of resumed.effects) await perform(effect);
      save();
      publish();
    },

    // Never waits for a running step (a dial can take 40 s): the state was saved before its effects began.
    async closeForExit() {
      if (sessionId === null) return;
      if (state.kind === "ringing" || state.kind === "talking" || state.kind === "gap" || state.kind === "inbound") {
        save(true); // only the phone knows how the call ended
        return;
      }
      if (state.kind === "preview") await perform({ kind: "dropCall" }); // no call was placed: nothing to ask the phone
      // A pause after the phone was lost can still hold the call; without the phone it stays paused, as after a crash.
      if (callId !== null && requireCallRow(callId).result === null && !(await phoneBack())) return;
      await perform({ kind: "endSession" });
    },

    tick,
    runJobs,

    start() {
      if (interval !== null) throw new Error("runner: already started");
      const internalError = (error: unknown): void => {
        alert = `Internal error: ${errorText(error)}`;
        console.error(error);
        publish();
      };
      interval = setInterval(() => {
        if (ticking) return;
        ticking = true;
        tick()
          .catch(internalError)
          .finally(() => {
            ticking = false;
          });
      }, POLL_MS);
      jobInterval = setInterval(() => {
        if (runningJobs) return;
        runningJobs = true;
        runJobs()
          .catch(internalError)
          .finally(() => {
            runningJobs = false;
          });
      }, JOB_POLL_MS);
    },

    stop() {
      if (interval !== null) clearInterval(interval);
      if (jobInterval !== null) clearInterval(jobInterval);
      interval = null;
      jobInterval = null;
    },
  };
}
