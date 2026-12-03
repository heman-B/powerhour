import { existsSync } from "node:fs";
import { readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { CallResult, CallRow, SessionRow, Track } from "../shared/types.ts";
import { wavHeader } from "./audio.ts";
import { closeInboundCallAsMissed } from "./inbound.ts";
import { errorText, pollSnapshot, readCallLog, runStartChecks } from "./phone.ts";
import type { CallLogRow, Exec } from "./phone.ts";
import { closeCall, dropUnansweredCall, selectOne } from "./picks.ts";
import { PHONE_LOST_REASON, PRACTICE_MS, RING_MS, next, stopHour } from "./session.ts";
import type { Effect, Hour, SessionState } from "./session.ts";

// Crash or restart with an open session. Everything the program needs to carry on is in `session.state`.

export const RESTART_REASON = "resumed after restart";

const CALL_LOG_MATCH_MS = 60_000;

// Written by the runner after every step; read here after a crash.
export interface SavedState {
  machine: SessionState;
  callId: number | null;
  inboundCallId: number | null; // the call ringing in while the machine is `inbound`, which has no id of its own
  savedAt: string;
  stopped: boolean; // Ctrl+C came during a call: the restart ends the session once the phone has settled the call
}

export interface OpenSession extends SavedState {
  sessionId: number;
}

export function findOpenSession(db: DatabaseSync): OpenSession | null {
  const row = selectOne<SessionRow>(db, "SELECT * FROM session WHERE ended_at IS NULL ORDER BY id DESC LIMIT 1");
  if (row === undefined) return null;
  const saved: unknown = JSON.parse(row.state);
  if (typeof saved !== "object" || saved === null || !("machine" in saved) || !("callId" in saved) || !("inboundCallId" in saved) || !("savedAt" in saved) || !("stopped" in saved)) {
    throw new Error(`session ${row.id}: the saved state is unreadable`);
  }
  return { sessionId: row.id, ...(saved as SavedState) };
}

// --- audio left behind by a crash ---

const PCM_FILE = /^(\d+)-(mic|note|other)\.pcm$/;

// Every data/audio/*.pcm without its WAV becomes a WAV; the caller marks the call partial.
export async function wrapLeftoverPcm(audioDir: string): Promise<{ callId: number; track: Track }[]> {
  let names: string[];
  try {
    names = await readdir(audioDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const wrapped: { callId: number; track: Track }[] = [];
  for (const name of names) {
    const match = PCM_FILE.exec(name);
    if (match === null || names.includes(name.replace(/\.pcm$/, ".wav"))) continue;
    const pcm = await readFile(join(audioDir, name));
    const whole = pcm.subarray(0, pcm.length - (pcm.length % 2)); // a crash can cut a sample in half
    await writeFile(join(audioDir, name.replace(/\.pcm$/, ".wav")), Buffer.concat([wavHeader(whole.length), whole]));
    await rm(join(audioDir, name));
    wrapped.push({ callId: Number(match[1]), track: match[2] as Track });
  }
  return wrapped;
}

// A track that records on after a restart would overwrite its WAV on close: the earlier part is kept under its own name.
async function keepEarlierPart(audioDir: string, callId: number, track: Track): Promise<void> {
  const wav = join(audioDir, `${callId}-${track}.wav`);
  if (!existsSync(wav)) return;
  let part = 1;
  while (existsSync(join(audioDir, `${callId}-${track}-part${part}.wav`))) part += 1;
  await rename(wav, join(audioDir, `${callId}-${track}-part${part}.wav`));
}

// --- the call log closes a call we lost track of ---

export interface CallCloser {
  db: DatabaseSync;
  exec: Exec;
  audioDir: string;
  now: () => string;
}

// The log's date is when the call was placed; the ring time is not in it, so answered_at is early by that much.
function closeFromLog(closer: CallCloser, call: CallRow, log: CallLogRow[]): CallResult {
  const placedMs = Date.parse(call.started_at);
  const hit = log
    .filter((row) => row.number === call.e164 && Math.abs(row.date - placedMs) <= CALL_LOG_MATCH_MS)
    .sort((first, second) => Math.abs(first.date - placedMs) - Math.abs(second.date - placedMs))[0];
  const now = closer.now();
  if (hit === undefined || hit.duration <= 0) {
    const endedAt = hit === undefined ? call.started_at : new Date(hit.date).toISOString();
    closeCall(closer.db, call.id, { result: "no_answer", answeredAt: null, endedAt }, now);
    return "no_answer";
  }
  const answeredAt = new Date(hit.date).toISOString();
  closeCall(closer.db, call.id, { result: "talked", answeredAt, endedAt: new Date(hit.date + hit.duration * 1000).toISOString() }, now);
  if (!existsSync(join(closer.audioDir, `${call.id}-note.wav`))) closer.db.prepare("UPDATE call SET note_missing = 1 WHERE id = ?").run(call.id);
  return "talked";
}

// Closes the call if it is still open; null = nothing was open. Throws when the phone does not answer: the call stays open.
export async function closeOpenCall(closer: CallCloser, callId: number | null, subscriptionId: string): Promise<CallResult | null> {
  if (callId === null) return null;
  const call = selectOne<CallRow>(closer.db, "SELECT * FROM call WHERE id = ? AND result IS NULL", callId);
  if (call === undefined) return null;
  return closeFromLog(closer, call, await readCallLog(closer.exec, subscriptionId));
}

// --- the restart itself ---

export interface ResumeDeps extends CallCloser {
  callSimCarrierId: number;
}

export interface Resumed {
  sessionId: number;
  state: SessionState;
  callId: number | null;
  effects: Effect[]; // for the runner to carry out
  slot: number | null;
  subscriptionId: string | null;
  phoneProblem: string | null; // why the phone could not be asked; null = it answered
}

type Running = Exclude<SessionState, { kind: "start" }>;

const hourLeftMs = (hour: Hour, now: string): number =>
  hour.runningSince === null ? hour.leftMs : hour.leftMs - (Date.parse(now) - Date.parse(hour.runningSince));

// The clock stops where the program last saved: the downtime is not the founder's hour.
function pausedState(machine: Running, hour: Hour | null, savedAt: string, reason: string, now: string): { state: SessionState; effects: Effect[] } {
  return {
    state: { kind: "paused", icps: machine.icps, bothSides: machine.bothSides, hour: hour === null ? null : stopHour(hour, savedAt), reason, since: now },
    effects: [{ kind: "logPause", reason }],
  };
}

// Reopens the recording of a call the phone is still in; the part recorded before the crash stays as its own file.
async function recordAgain(deps: ResumeDeps, machine: Extract<SessionState, { kind: "talking" }>, callId: number): Promise<Effect[]> {
  const tracks: Track[] = machine.recordingOther ? ["mic", "other"] : ["mic"];
  const effects: Effect[] = [];
  for (const track of tracks) {
    await keepEarlierPart(deps.audioDir, callId, track);
    effects.push({ kind: "record", track, on: true });
  }
  deps.db.prepare("UPDATE call SET audio_partial = 1 WHERE id = ?").run(callId);
  return [...effects, hourTimer(machine.hour, deps.now())];
}

const hourTimer = (hour: Hour, now: string): Effect => ({ kind: "timer", name: "hour", ms: Math.max(0, hourLeftMs(hour, now)) });

// The phone still rings: the ring clock runs on from the dial, and a hang-up sent before the crash is sent again.
function ringAgain(machine: Extract<SessionState, { kind: "ringing" }>, now: string): Effect[] {
  const ringLeft = Math.max(0, RING_MS - (Date.parse(now) - Date.parse(machine.ringingSince)));
  const ring: Effect[] = machine.hangingUp ? [{ kind: "hangup" }] : [{ kind: "timer", name: "ring", ms: ringLeft }];
  return [...ring, hourTimer(machine.hour, now)];
}

export async function resumeOpenSession(deps: ResumeDeps): Promise<Resumed | null> {
  for (const { callId } of await wrapLeftoverPcm(deps.audioDir)) deps.db.prepare("UPDATE call SET audio_partial = 1 WHERE id = ?").run(callId);
  const open = findOpenSession(deps.db);
  if (open === null) return null;
  const now = deps.now();
  const { machine } = open;
  const ended = (): null => {
    deps.db.prepare("UPDATE session SET ended_at = ? WHERE id = ?").run(now, open.sessionId);
    return null;
  };
  if (machine.kind === "start" || machine.kind === "checking") return ended();
  if (machine.kind === "inbound" && open.inboundCallId !== null) closeInboundCallAsMissed(deps.db, open.inboundCallId, now);

  const checked = await runStartChecks(deps.exec, deps.callSimCarrierId);
  const { slot, subscriptionId } = checked;
  const failedCheck = checked.checks.find((entry) => entry.status === "fail")?.text ?? "phone not checked";
  const resumed = (state: SessionState, effects: Effect[], phoneProblem: string | null): Resumed => ({
    sessionId: open.sessionId, state, callId: open.callId, effects, slot, subscriptionId, phoneProblem,
  });
  const pausedFor = (reason: string, hour: Hour | null, phoneProblem: string | null): Resumed => {
    const paused = pausedState(machine, hour, open.savedAt, reason, now);
    return resumed(paused.state, paused.effects, phoneProblem);
  };

  if (machine.kind === "briefing" || machine.kind === "ready" || machine.kind === "over" || machine.kind === "review" || machine.kind === "paused") {
    return resumed(machine, [], slot === null ? failedCheck : null);
  }
  if (machine.kind === "practice") return resumed(machine, [{ kind: "timer", name: "practice", ms: PRACTICE_MS }], slot === null ? failedCheck : null);
  if (machine.kind === "picking") return pausedFor(RESTART_REASON, machine.hour, slot === null ? failedCheck : null);
  if (machine.kind === "preview") {
    if (open.callId !== null) dropUnansweredCall(deps.db, open.callId); // no call was placed: the row goes, as dropCall does; null = the crash came before it opened
    return pausedFor(RESTART_REASON, machine.hour, slot === null ? failedCheck : null);
  }

  // ringing, talking or gap: the phone says what became of the call.
  if (slot === null || subscriptionId === null) return pausedFor(PHONE_LOST_REASON, machine.hour, failedCheck);
  try {
    // Android writes the call-log row only when the call ends: a call the phone still holds must never be closed from the log.
    if ((machine.kind === "talking" || machine.kind === "ringing") && open.callId !== null) {
      const { phase } = await pollSnapshot(deps.exec, slot);
      if (machine.kind === "talking" && phase !== "idle") return resumed(machine, await recordAgain(deps, machine, open.callId), null);
      if (machine.kind === "ringing" && phase === "answered") {
        const step = next(machine, { kind: "phone", event: { kind: "answered" } }, now);
        deps.db.prepare("UPDATE call SET audio_partial = 1 WHERE id = ?").run(open.callId); // the start of the conversation was not recorded
        return resumed(step.state, [...step.effects, hourTimer(machine.hour, now)], null);
      }
      if (machine.kind === "ringing" && phase !== "idle") return resumed(machine, ringAgain(machine, now), null);
    }
    await closeOpenCall(deps, open.callId, subscriptionId);
  } catch (error) {
    return pausedFor(PHONE_LOST_REASON, machine.hour, errorText(error)); // the open call is closed once the phone answers
  }
  return open.stopped ? ended() : pausedFor(RESTART_REASON, machine.hour, null);
}
