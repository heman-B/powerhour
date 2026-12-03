import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import type { CallRow } from "../shared/types.ts";
import { wavHeader } from "./audio.ts";
import { openDb } from "./db.ts";
import { createIcp } from "./icp.ts";
import type { Exec } from "./phone.ts";
import { closeOpenCall, findOpenSession, resumeOpenSession, wrapLeftoverPcm } from "./resume.ts";
import type { Resumed } from "./resume.ts";
import { INITIAL_STATE, next } from "./session.ts";
import type { Event, SessionState } from "./session.ts";

const FIRST = "+493023125678";
const T0 = "2026-12-02T09:00:00.000Z"; // the hour starts, the call is placed
const T1 = "2026-12-02T09:00:07.000Z"; // answered
const T2 = "2026-12-02T09:00:30.000Z"; // the call ends
const SAVED_AT = "2026-12-02T09:00:40.000Z"; // the last save before the crash
const RESTART_AT = "2026-12-02T09:03:00.000Z"; // the program is back
const HOUR_MS = 3_600_000;
const T0_MS = Date.parse(T0);
const ICPS = ["Handwerk"];
const TARGET = { kind: "call", numberId: 1, personId: 1, reason: "new" } as const;
const fixture = (name: string): string => readFileSync(join(import.meta.dirname, "fixtures", name), "utf8");
const PCM = Buffer.alloc(8, 3);

// --- the saved machine states, built with the real machine ---

const begin: Event = { kind: "begin", icps: ICPS, bothSides: true };
const checksOk: Event = { kind: "checks", ok: true, reasons: [] };
const nextKey: Event = { kind: "key", key: { key: "next" } };

function machineAfter(events: [Event, string][]): SessionState {
  let state = INITIAL_STATE;
  for (const [event, at] of events) state = next(state, event, at).state;
  return state;
}

const toReady: [Event, string][] = [[begin, T0], [checksOk, T0], [nextKey, T0], [nextKey, T0]];
const toPicking: [Event, string][] = [...toReady, [nextKey, T0]];
const toPreview: [Event, string][] = [...toPicking, [{ kind: "picked", result: TARGET, prepPending: null }, T0]];
const toRinging: [Event, string][] = [...toPreview, [{ kind: "timer", name: "read" }, T0]];
const toTalking: [Event, string][] = [...toRinging, [{ kind: "phone", event: { kind: "answered" } }, T1]];
const toGap: [Event, string][] = [...toTalking, [{ kind: "phone", event: { kind: "ended" } }, T2]];

// --- a world: db, files, a fake phone ---

interface World {
  dir: string;
  audioDir: string;
  db: DatabaseSync;
  dump: string;
  noDevice: boolean;
  dumpFails: boolean;
  callLog: string;
  callLogFails: boolean;
  clock: string;
  sent: string[];
}

async function makeWorld(): Promise<World> {
  const dir = await mkdtemp(join(tmpdir(), "powerhour-resume-"));
  const db = openDb(":memory:");
  createIcp(db, { name: "Handwerk", filter: { employeesMin: null, employeesMax: null, industries: [], states: [], cities: [], countries: [] }, excluded: [], moveHere: [] }, T0);
  db.prepare("INSERT INTO company (name, import_order) VALUES ('Firma Eins', 1)").run();
  db.prepare("INSERT INTO person (company_id, name) VALUES (1, 'Anna Weber')").run();
  db.prepare("INSERT INTO number (company_id, person_id, e164, kind) VALUES (1, 1, ?, 'direct')").run(FIRST);
  return { dir, audioDir: join(dir, "audio"), db, dump: fixture("dump-idle.txt"), noDevice: false, dumpFails: false, callLog: "", callLogFails: false, clock: RESTART_AT, sent: [] };
}

function deps(world: World) {
  const exec: Exec = async (args) => {
    const command = args.join(" ");
    world.sent.push(command);
    if (command === "devices") return world.noDevice ? "List of devices attached\n" : "List of devices attached\nR58M1234ABC\tdevice\n";
    if (command === "shell dumpsys telephony.registry") {
      if (world.dumpFails) throw new Error("device offline");
      return world.dump;
    }
    if (command === "shell dumpsys isub") return fixture("isub.txt").replace("defaultVoiceSubId=-1", "defaultVoiceSubId=3");
    if (command === "shell dumpsys bluetooth_manager") return fixture("bluetooth-linked.txt");
    if (command.startsWith("shell content query --uri content://call_log/calls")) {
      if (world.callLogFails) throw new Error("device offline");
      return world.callLog;
    }
    throw new Error(`unplanned adb call: ${command}`);
  };
  return { db: world.db, exec, audioDir: world.audioDir, callSimCarrierId: 9101, now: () => world.clock };
}

// A session row the way the runner leaves it: the machine, the open call and the time of the last save.
function leaveSession(world: World, machine: SessionState, callId: number | null, savedAt = SAVED_AT, over: Record<string, SQLInputValue> = {}, inboundCallId: number | null = null): number {
  const state = JSON.stringify({ machine, callId, inboundCallId, savedAt, stopped: false });
  const columns = { started_at: T0, icps: '["Handwerk"]', both_sides: 1, state, ...over };
  const result = world.db
    .prepare(`INSERT INTO session (${Object.keys(columns).join(", ")}) VALUES (${Object.keys(columns).map(() => "?").join(", ")})`)
    .run(...Object.values(columns));
  return Number(result.lastInsertRowid);
}

function leaveCall(world: World, over: Record<string, SQLInputValue> = {}): number {
  const columns = { session_id: null, e164: FIRST, number_id: 1, company_id: 1, person_id: 1, icp: "Handwerk", direction: "out", started_at: T0, ...over };
  const result = world.db
    .prepare(`INSERT INTO call (${Object.keys(columns).join(", ")}) VALUES (${Object.keys(columns).map(() => "?").join(", ")})`)
    .run(...Object.values(columns));
  return Number(result.lastInsertRowid);
}

const callRow = (world: World, id: number): CallRow => ({ ...(world.db.prepare("SELECT * FROM call WHERE id = ?").get(id) as unknown as CallRow) });
const callLogRow = (dateMs: number, durationSeconds: number, number = FIRST): string => `Row: 0 number=${number}, date=${dateMs}, duration=${durationSeconds}, type=2, subscription_id=3\n`;
const resumed = (result: Resumed | null): Resumed => {
  assert.ok(result !== null, "a session should have been resumed");
  return result;
};

async function inWorld(test: (world: World) => Promise<void>): Promise<void> {
  const world = await makeWorld();
  try {
    await test(world);
  } finally {
    await rm(world.dir, { recursive: true });
  }
}

describe("wrapLeftoverPcm", () => {
  it("wraps a .pcm that has no WAV into a WAV with the header and the samples, and removes the .pcm", async () => {
    await inWorld(async (world) => {
      await mkdir(world.audioDir);
      await writeFile(join(world.audioDir, "7-mic.pcm"), PCM);
      assert.deepEqual(await wrapLeftoverPcm(world.audioDir), [{ callId: 7, track: "mic" }]);
      assert.deepEqual(readFileSync(join(world.audioDir, "7-mic.wav")), Buffer.concat([wavHeader(PCM.length), PCM]));
      assert.equal(existsSync(join(world.audioDir, "7-mic.pcm")), false);
    });
  });

  it("wraps every track of every call: mic, note and other", async () => {
    await inWorld(async (world) => {
      await mkdir(world.audioDir);
      for (const name of ["7-mic.pcm", "7-note.pcm", "8-other.pcm"]) await writeFile(join(world.audioDir, name), PCM);
      const wrapped = await wrapLeftoverPcm(world.audioDir);
      assert.deepEqual(wrapped.map((entry) => `${entry.callId}-${entry.track}`).sort(), ["7-mic", "7-note", "8-other"]);
    });
  });

  it("leaves a .pcm alone when its WAV already exists, and ignores other files", async () => {
    await inWorld(async (world) => {
      await mkdir(world.audioDir);
      await writeFile(join(world.audioDir, "7-mic.pcm"), PCM);
      await writeFile(join(world.audioDir, "7-mic.wav"), "finished");
      await writeFile(join(world.audioDir, "notes.pcm"), PCM);
      await writeFile(join(world.audioDir, "9-bass.pcm"), PCM);
      assert.deepEqual(await wrapLeftoverPcm(world.audioDir), []);
      assert.equal(readFileSync(join(world.audioDir, "7-mic.wav"), "utf8"), "finished");
      assert.deepEqual((await readdir(world.audioDir)).sort(), ["7-mic.pcm", "7-mic.wav", "9-bass.pcm", "notes.pcm"]);
    });
  });

  it("drops half a sample left by a crash in the middle of a write", async () => {
    await inWorld(async (world) => {
      await mkdir(world.audioDir);
      await writeFile(join(world.audioDir, "7-mic.pcm"), Buffer.concat([PCM, Buffer.from([9])]));
      await wrapLeftoverPcm(world.audioDir);
      assert.equal(readFileSync(join(world.audioDir, "7-mic.wav")).length, 44 + PCM.length);
    });
  });

  it("finds nothing when there is no audio folder yet", async () => {
    await inWorld(async (world) => {
      assert.deepEqual(await wrapLeftoverPcm(world.audioDir), []);
    });
  });
});

describe("findOpenSession", () => {
  it("finds nothing when every session has ended", async () => {
    await inWorld(async (world) => {
      leaveSession(world, machineAfter(toReady), null, SAVED_AT, { ended_at: T2 });
      assert.equal(findOpenSession(world.db), null);
    });
  });

  it("returns the newest open session with its machine, call and save time", async () => {
    await inWorld(async (world) => {
      leaveSession(world, machineAfter(toReady), null);
      const newest = leaveSession(world, machineAfter(toRinging), 5);
      const open = findOpenSession(world.db);
      assert.deepEqual([open?.sessionId, open?.machine.kind, open?.callId, open?.savedAt], [newest, "ringing", 5, SAVED_AT]);
    });
  });

  it("fails loudly on a saved state it cannot read", async () => {
    await inWorld(async (world) => {
      world.db.prepare("INSERT INTO session (started_at, icps, both_sides, state) VALUES (?, '[]', 0, '{\"machine\":{}}')").run(T0);
      assert.throws(() => findOpenSession(world.db), /session 1: the saved state is unreadable/);
    });
  });

  it("returns the call that was ringing in with the rest of the saved state, and refuses a state saved without it", async () => {
    await inWorld(async (world) => {
      leaveSession(world, machineAfter(toReady), null, SAVED_AT, {}, 7);
      assert.equal(findOpenSession(world.db)?.inboundCallId, 7);
      world.db.prepare("UPDATE session SET state = ?").run(JSON.stringify({ machine: machineAfter(toReady), callId: null, savedAt: SAVED_AT, stopped: false }));
      assert.throws(() => findOpenSession(world.db), /the saved state is unreadable/);
    });
  });

  it("refuses a state saved without the Ctrl+C flag", async () => {
    await inWorld(async (world) => {
      world.db.prepare("INSERT INTO session (started_at, icps, both_sides, state) VALUES (?, '[]', 0, ?)").run(T0, JSON.stringify({ machine: machineAfter(toReady), callId: null, inboundCallId: null, savedAt: SAVED_AT }));
      assert.throws(() => findOpenSession(world.db), /the saved state is unreadable/);
    });
  });
});

describe("resumeOpenSession: nothing to resume", () => {
  it("returns null with no open session, and still wraps what a crash left in the audio folder, marking its call partial", async () => {
    await inWorld(async (world) => {
      const callId = leaveCall(world, { result: "talked" });
      await mkdir(world.audioDir);
      await writeFile(join(world.audioDir, `${callId}-note.pcm`), PCM);
      assert.equal(await resumeOpenSession(deps(world)), null);
      assert.equal(existsSync(join(world.audioDir, `${callId}-note.wav`)), true);
      assert.equal(callRow(world, callId).audio_partial, 1);
      assert.deepEqual(world.sent, []); // the phone is not asked when there is nothing to resume
    });
  });

  for (const [name, machine] of [["start", INITIAL_STATE], ["checking", machineAfter([[begin, T0]])]] as const) {
    it(`ends a session that crashed in ${name}, before its checks passed, and returns null`, async () => {
      await inWorld(async (world) => {
        const sessionId = leaveSession(world, machine, null);
        assert.equal(await resumeOpenSession(deps(world)), null);
        assert.equal(findOpenSession(world.db), null);
        assert.equal((world.db.prepare("SELECT ended_at FROM session WHERE id = ?").get(sessionId) as { ended_at: string }).ended_at, RESTART_AT);
      });
    });
  }
});

describe("resumeOpenSession: no call in flight", () => {
  for (const [name, events] of [["briefing", toReady.slice(0, 2)], ["ready", toReady]] as const) {
    it(`brings a saved ${name} back as it was, with nothing to carry out`, async () => {
      await inWorld(async (world) => {
        const machine = machineAfter([...events]);
        leaveSession(world, machine, null);
        const result = resumed(await resumeOpenSession(deps(world)));
        assert.deepEqual([result.state, result.effects, result.phoneProblem], [machine, [], null]);
      });
    });
  }

  it("brings a saved practice back with its 5-minute timer started again", async () => {
    await inWorld(async (world) => {
      const machine = machineAfter(toReady.slice(0, 3));
      leaveSession(world, machine, null);
      const result = resumed(await resumeOpenSession(deps(world)));
      assert.deepEqual([result.state, result.effects], [machine, [{ kind: "timer", name: "practice", ms: 300_000 }]]);
    });
  });

  it("keeps a saved pause and its reason without logging a second pause", async () => {
    await inWorld(async (world) => {
      const paused = machineAfter([...toPicking, [{ kind: "key", key: { key: "pause", value: "lunch" } }, T2]]);
      leaveSession(world, paused, null);
      const result = resumed(await resumeOpenSession(deps(world)));
      assert.deepEqual([result.state, result.effects], [paused, []]);
    });
  });

  it("keeps a saved over screen", async () => {
    await inWorld(async (world) => {
      const over = machineAfter([...toPicking, [{ kind: "picked", result: { kind: "empty", nextAt: null }, prepPending: null }, T1]]);
      leaveSession(world, over, null);
      assert.deepEqual(resumed(await resumeOpenSession(deps(world))).state, over);
    });
  });

  it("keeps a saved review screen as it was, with nothing to carry out", async () => {
    await inWorld(async (world) => {
      const review = machineAfter([
        ...toPicking, [{ kind: "picked", result: { kind: "empty", nextAt: null }, prepPending: null }, T1], [{ kind: "key", key: { key: "next" } }, T2],
      ]);
      assert.equal(review.kind, "review");
      leaveSession(world, review, null);
      const result = resumed(await resumeOpenSession(deps(world)));
      assert.deepEqual([result.state, result.effects, result.phoneProblem], [review, [], null]);
    });
  });

  it("pauses 'resumed after restart' from picking, with the hour clock stopped where the program last saved", async () => {
    await inWorld(async (world) => {
      leaveSession(world, machineAfter(toPicking), null);
      const result = resumed(await resumeOpenSession(deps(world)));
      assert.deepEqual(result.state, { kind: "paused", icps: ICPS, bothSides: true, hour: { leftMs: HOUR_MS - 40_000, runningSince: null }, reason: "resumed after restart", since: RESTART_AT });
      assert.deepEqual(result.effects, [{ kind: "logPause", reason: "resumed after restart" }]);
    });
  });

  it("pauses 'resumed after restart' from the preview and deletes the unanswered row and its callback link, as dropCall does", async () => {
    await inWorld(async (world) => {
      const preview = machineAfter(toPreview);
      assert.equal(preview.kind, "preview");
      const callId = leaveCall(world);
      world.db.prepare("INSERT INTO callback (company_id, number_id, due_at, kind, done_call_id) VALUES (1, 1, ?, 'agreed', ?)").run(T0, callId);
      leaveSession(world, preview, callId);
      const result = resumed(await resumeOpenSession(deps(world)));
      assert.deepEqual(result.state, { kind: "paused", icps: ICPS, bothSides: true, hour: { leftMs: HOUR_MS - 40_000, runningSince: null }, reason: "resumed after restart", since: RESTART_AT });
      assert.deepEqual(result.effects, [{ kind: "logPause", reason: "resumed after restart" }]);
      assert.equal(world.db.prepare("SELECT count(*) AS n FROM call").get()?.n, 0);
      assert.equal(world.db.prepare("SELECT done_call_id FROM callback").get()?.done_call_id, null);
      assert.equal(world.sent.some((command) => command.includes("call_log")), false); // no call was placed: the log is never asked
    });
  });

  it("pauses from the preview when the crash came before the row opened: no call id, nothing to delete", async () => {
    await inWorld(async (world) => {
      leaveSession(world, machineAfter(toPreview), null);
      assert.equal(resumed(await resumeOpenSession(deps(world))).state.kind, "paused");
    });
  });

  it("an answered call survives a stale preview state: only an unanswered row is deleted", async () => {
    await inWorld(async (world) => {
      const callId = leaveCall(world, { answered_at: T1 });
      leaveSession(world, machineAfter(toPreview), callId);
      await resumeOpenSession(deps(world));
      assert.equal(world.db.prepare("SELECT count(*) AS n FROM call").get()?.n, 1);
    });
  });

  it("tells the runner the slot and the SIM it will poll, and why when the phone is not there", async () => {
    await inWorld(async (world) => {
      leaveSession(world, machineAfter(toReady), null);
      const there = resumed(await resumeOpenSession(deps(world)));
      assert.deepEqual([there.slot, there.subscriptionId, there.phoneProblem], [1, "3", null]);
      world.noDevice = true;
      const gone = resumed(await resumeOpenSession(deps(world)));
      assert.deepEqual([gone.slot, gone.subscriptionId], [null, null]);
      assert.match(gone.phoneProblem ?? "", /no phone found/);
    });
  });
});

describe("resumeOpenSession: the phone is still in the call", () => {
  const phoneInCall = (world: World): void => {
    world.dump = fixture("dump-active.txt");
  };

  it("goes on talking: the mic is recorded again, the hour timer armed for what is left, the call marked partial", async () => {
    await inWorld(async (world) => {
      phoneInCall(world);
      const callId = leaveCall(world);
      const machine = machineAfter(toTalking);
      leaveSession(world, machine, callId);
      const result = resumed(await resumeOpenSession(deps(world)));
      assert.deepEqual(result.state, machine);
      assert.equal(result.callId, callId);
      assert.deepEqual(result.effects, [{ kind: "record", track: "mic", on: true }, { kind: "timer", name: "hour", ms: HOUR_MS - 180_000 }]);
      assert.equal(callRow(world, callId).audio_partial, 1);
      assert.equal(callRow(world, callId).result, null); // the call is still open: no call-log close
      assert.ok(!world.sent.some((command) => command.includes("call_log")));
    });
  });

  it("keeps what was recorded before the crash under its own name, so the new recording cannot overwrite it", async () => {
    await inWorld(async (world) => {
      phoneInCall(world);
      const callId = leaveCall(world);
      leaveSession(world, machineAfter(toTalking), callId);
      await mkdir(world.audioDir);
      await writeFile(join(world.audioDir, `${callId}-mic.pcm`), PCM);
      await resumeOpenSession(deps(world));
      assert.deepEqual(readFileSync(join(world.audioDir, `${callId}-mic-part1.wav`)), Buffer.concat([wavHeader(PCM.length), PCM]));
      assert.equal(existsSync(join(world.audioDir, `${callId}-mic.wav`)), false);
    });
  });

  it("names a second earlier part part2: a restart never overwrites a recording", async () => {
    await inWorld(async (world) => {
      phoneInCall(world);
      const callId = leaveCall(world);
      leaveSession(world, machineAfter(toTalking), callId);
      await mkdir(world.audioDir);
      await writeFile(join(world.audioDir, `${callId}-mic-part1.wav`), "first part");
      await writeFile(join(world.audioDir, `${callId}-mic.pcm`), PCM);
      await resumeOpenSession(deps(world));
      assert.equal(readFileSync(join(world.audioDir, `${callId}-mic-part1.wav`), "utf8"), "first part");
      assert.equal(readFileSync(join(world.audioDir, `${callId}-mic-part2.wav`)).length, 44 + PCM.length);
    });
  });

  it("records the other side again when the agreed key had started it", async () => {
    await inWorld(async (world) => {
      phoneInCall(world);
      const callId = leaveCall(world);
      leaveSession(world, machineAfter([...toTalking, [{ kind: "key", key: { key: "agreed" } }, T1]]), callId);
      const result = resumed(await resumeOpenSession(deps(world)));
      assert.deepEqual(result.effects.slice(0, 2), [{ kind: "record", track: "mic", on: true }, { kind: "record", track: "other", on: true }]);
    });
  });

  it("saved ringing, the phone answered meanwhile: goes on as talking, records the mic, marks the call partial, never reads the log", async () => {
    await inWorld(async (world) => {
      phoneInCall(world);
      const callId = leaveCall(world);
      leaveSession(world, machineAfter(toRinging), callId);
      const result = resumed(await resumeOpenSession(deps(world)));
      assert.equal(result.state.kind, "talking");
      assert.deepEqual(result.effects, [
        { kind: "cancelTimer", name: "ring" },
        { kind: "record", track: "mic", on: true },
        { kind: "timer", name: "hour", ms: HOUR_MS - 180_000 },
      ]);
      assert.deepEqual([callRow(world, callId).result, callRow(world, callId).audio_partial], [null, 1]);
      assert.ok(!world.sent.some((command) => command.includes("call_log")));
    });
  });

  it("saved ringing, the phone still rings: stays ringing, the ring timer runs on from the dial, never reads the log", async () => {
    await inWorld(async (world) => {
      world.dump = fixture("dump-alerting.txt");
      world.clock = "2026-12-02T09:00:10.000Z";
      const callId = leaveCall(world);
      const machine = machineAfter(toRinging);
      leaveSession(world, machine, callId, "2026-12-02T09:00:05.000Z");
      const result = resumed(await resumeOpenSession(deps(world)));
      assert.deepEqual(result.state, machine);
      assert.deepEqual(result.effects, [{ kind: "timer", name: "ring", ms: 15_000 }, { kind: "timer", name: "hour", ms: HOUR_MS - 10_000 }]);
      assert.equal(callRow(world, callId).result, null);
      assert.ok(!world.sent.some((command) => command.includes("call_log")));
    });
  });

  it("saved ringing while hanging up, the phone still rings: the hang-up is sent again", async () => {
    await inWorld(async (world) => {
      world.dump = fixture("dump-dialing.txt");
      const callId = leaveCall(world);
      leaveSession(world, machineAfter([...toRinging, [{ kind: "key", key: { key: "hangup" } }, T0]]), callId);
      const result = resumed(await resumeOpenSession(deps(world)));
      assert.equal(result.state.kind, "ringing");
      assert.deepEqual(result.effects[0], { kind: "hangup" });
    });
  });
});

describe("resumeOpenSession: the call is over when the program is back", () => {
  it("closes it as talked from the call log, marks the note missing, and pauses 'resumed after restart' with the clock stopped at the last save", async () => {
    await inWorld(async (world) => {
      const callId = leaveCall(world);
      leaveSession(world, machineAfter(toTalking), callId);
      world.callLog = callLogRow(T0_MS + 5000, 24);
      const result = resumed(await resumeOpenSession(deps(world)));
      assert.deepEqual(result.state, { kind: "paused", icps: ICPS, bothSides: true, hour: { leftMs: HOUR_MS - 40_000, runningSince: null }, reason: "resumed after restart", since: RESTART_AT });
      assert.deepEqual(result.effects, [{ kind: "logPause", reason: "resumed after restart" }]);
      const call = callRow(world, callId);
      assert.deepEqual([call.result, call.answered_at, call.ended_at, call.note_missing], ["talked", iso(T0_MS + 5000), iso(T0_MS + 29_000), 1]);
    });
  });

  it("does not mark the note missing when a note recording was left behind and wrapped", async () => {
    await inWorld(async (world) => {
      const callId = leaveCall(world);
      leaveSession(world, machineAfter(toGap), callId);
      await mkdir(world.audioDir);
      await writeFile(join(world.audioDir, `${callId}-note.pcm`), PCM);
      world.callLog = callLogRow(T0_MS + 5000, 24);
      await resumeOpenSession(deps(world));
      const call = callRow(world, callId);
      assert.deepEqual([call.result, call.note_missing, call.audio_partial], ["talked", 0, 1]);
      assert.equal(existsSync(join(world.audioDir, `${callId}-note.wav`)), true);
    });
  });

  it("closes a log row with duration 0 as no answer, counts it on the number, and ends it where the log says", async () => {
    await inWorld(async (world) => {
      const callId = leaveCall(world);
      leaveSession(world, machineAfter(toRinging), callId);
      world.callLog = callLogRow(T0_MS + 1000, 0);
      await resumeOpenSession(deps(world));
      const call = callRow(world, callId);
      assert.deepEqual([call.result, call.answered_at, call.ended_at], ["no_answer", null, iso(T0_MS + 1000)]);
      assert.equal((world.db.prepare("SELECT no_answers FROM number WHERE id = 1").get() as { no_answers: number }).no_answers, 1);
    });
  });

  it("closes a call missing from the log as no answer, ended where it started", async () => {
    await inWorld(async (world) => {
      const callId = leaveCall(world);
      leaveSession(world, machineAfter(toRinging), callId);
      world.callLog = callLogRow(T0_MS + 1000, 30, "+496990009099");
      await resumeOpenSession(deps(world));
      const call = callRow(world, callId);
      assert.deepEqual([call.result, call.ended_at], ["no_answer", T0]);
    });
  });

  it("matches the log row within 60 s of the call's start, not at 61 s", async () => {
    await inWorld(async (world) => {
      const inside = leaveCall(world);
      const outside = leaveCall(world, { number_id: 1 });
      leaveSession(world, machineAfter(toTalking), inside);
      world.callLog = callLogRow(T0_MS - 60_000, 12);
      await resumeOpenSession(deps(world));
      assert.equal(callRow(world, inside).result, "talked");
      world.db.prepare("UPDATE session SET ended_at = ?").run(T2);
      leaveSession(world, machineAfter(toTalking), outside);
      world.callLog = callLogRow(T0_MS + 61_000, 12);
      await resumeOpenSession(deps(world));
      assert.equal(callRow(world, outside).result, "no_answer");
    });
  });

  it("takes the row nearest to the call's start when the same number was called twice", async () => {
    await inWorld(async (world) => {
      const callId = leaveCall(world);
      leaveSession(world, machineAfter(toTalking), callId);
      world.callLog = callLogRow(T0_MS + 50_000, 99) + callLogRow(T0_MS + 4000, 12);
      await resumeOpenSession(deps(world));
      assert.equal(callRow(world, callId).ended_at, iso(T0_MS + 16_000));
    });
  });

  it("leaves a call that is already closed alone, and still pauses", async () => {
    await inWorld(async (world) => {
      const callId = leaveCall(world, { result: "talked", answered_at: T1, ended_at: T2 });
      leaveSession(world, machineAfter(toGap), callId);
      world.callLog = callLogRow(T0_MS, 0);
      const result = resumed(await resumeOpenSession(deps(world)));
      assert.equal(result.state.kind, "paused");
      assert.deepEqual([callRow(world, callId).result, callRow(world, callId).ended_at], ["talked", T2]);
    });
  });

  it("pauses without a call to close when the program died before the call row was written", async () => {
    await inWorld(async (world) => {
      leaveSession(world, machineAfter(toRinging), null);
      const result = resumed(await resumeOpenSession(deps(world)));
      assert.equal(result.state.kind, "paused");
      assert.equal(result.callId, null);
      assert.ok(!world.sent.some((command) => command.includes("call_log")));
    });
  });
});

describe("resumeOpenSession: Ctrl+C came during a call", () => {
  const stop = (world: World): void => void world.db.prepare("UPDATE session SET state = json_set(state, '$.stopped', json('true'))").run();
  const endedAt = (world: World, sessionId: number): string | null => (world.db.prepare("SELECT ended_at FROM session WHERE id = ?").get(sessionId) as { ended_at: string | null }).ended_at;

  it("closes the call from the call log, then ends the session instead of pausing", async () => {
    await inWorld(async (world) => {
      const callId = leaveCall(world);
      const sessionId = leaveSession(world, machineAfter(toTalking), callId);
      stop(world);
      world.callLog = callLogRow(T0_MS + 5000, 24);
      assert.equal(await resumeOpenSession(deps(world)), null);
      assert.equal(endedAt(world, sessionId), RESTART_AT);
      assert.equal(world.db.prepare("SELECT count(*) AS n FROM pause").get()?.n, 0);
      assert.deepEqual([callRow(world, callId).result, callRow(world, callId).ended_at], ["talked", iso(T0_MS + 29_000)]);
    });
  });

  it("ends the session from the gap and from a ringing-in call too, the ringing one closed as missed", async () => {
    await inWorld(async (world) => {
      const gapCall = leaveCall(world);
      const inboundId = leaveCall(world, { direction: "in", started_at: T2 });
      const sessionId = leaveSession(world, machineAfter([...toGap, [{ kind: "phone", event: { kind: "incoming", number: FIRST } }, T2]]), gapCall, SAVED_AT, {}, inboundId);
      stop(world);
      world.callLog = callLogRow(T0_MS + 5000, 24);
      assert.equal(await resumeOpenSession(deps(world)), null);
      assert.equal(endedAt(world, sessionId), RESTART_AT);
      assert.deepEqual([callRow(world, gapCall).result, callRow(world, inboundId).result], ["talked", "missed_in"]);
    });
  });

  it("goes on with the call the phone still holds: the session stays open", async () => {
    await inWorld(async (world) => {
      world.dump = fixture("dump-active.txt");
      const callId = leaveCall(world);
      const sessionId = leaveSession(world, machineAfter(toTalking), callId);
      stop(world);
      assert.equal(resumed(await resumeOpenSession(deps(world))).state.kind, "talking");
      assert.equal(endedAt(world, sessionId), null);
    });
  });

  it("pauses as for a crash when the phone cannot settle the call: the call and the session stay open", async () => {
    await inWorld(async (world) => {
      const callId = leaveCall(world);
      const sessionId = leaveSession(world, machineAfter(toTalking), callId);
      stop(world);
      world.callLogFails = true;
      const result = resumed(await resumeOpenSession(deps(world)));
      assert.deepEqual([result.state.kind, endedAt(world, sessionId), callRow(world, callId).result], ["paused", null, null]);
    });
  });
});

describe("resumeOpenSession: a call was ringing in", () => {
  const ringsIn: Event = { kind: "phone", event: { kind: "incoming", number: FIRST } };
  const callbacks = (world: World): unknown[] => world.db.prepare("SELECT number_id, due_at, kind, done_call_id FROM callback ORDER BY id").all().map((entry) => ({ ...entry }));
  const ringingInCall = (world: World, over: Record<string, SQLInputValue> = {}): number => leaveCall(world, { direction: "in", started_at: T1, ...over });
  const PAUSED_AT_SAVE = (hour: { leftMs: number; runningSince: null } | null) =>
    ({ kind: "paused", icps: ICPS, bothSides: true, hour, reason: "resumed after restart", since: RESTART_AT }) as const;

  it("from ready: the ringing call is closed as missed with its callback, and the session pauses as for any restart", async () => {
    await inWorld(async (world) => {
      const inboundId = ringingInCall(world);
      leaveSession(world, machineAfter([...toReady, [ringsIn, T1]]), null, SAVED_AT, {}, inboundId);
      const result = resumed(await resumeOpenSession(deps(world)));
      assert.deepEqual(result.state, PAUSED_AT_SAVE(null));
      assert.deepEqual(result.effects, [{ kind: "logPause", reason: "resumed after restart" }]);
      const call = callRow(world, inboundId);
      assert.deepEqual([call.result, call.ended_at, call.answered_at], ["missed_in", RESTART_AT, null]);
      assert.deepEqual(callbacks(world), [{ number_id: 1, due_at: T1, kind: "missed_in", done_call_id: null }]);
    });
  });

  it("from the gap: the gap's call is closed from the call log as before, the ringing one as missed", async () => {
    await inWorld(async (world) => {
      const gapCall = leaveCall(world);
      const inboundId = ringingInCall(world, { started_at: T2 });
      leaveSession(world, machineAfter([...toGap, [ringsIn, T2]]), gapCall, SAVED_AT, {}, inboundId);
      world.callLog = callLogRow(T0_MS + 5000, 24);
      const result = resumed(await resumeOpenSession(deps(world)));
      assert.deepEqual(result.state, PAUSED_AT_SAVE({ leftMs: HOUR_MS - 40_000, runningSince: null }));
      assert.equal(callRow(world, gapCall).result, "talked");
      assert.equal(callRow(world, inboundId).result, "missed_in");
      assert.deepEqual(callbacks(world), [{ number_id: 1, due_at: T2, kind: "missed_in", done_call_id: null }]);
    });
  });

  it("adds no second callback while one for the number is still open", async () => {
    await inWorld(async (world) => {
      world.db.prepare("INSERT INTO callback (company_id, number_id, due_at, kind) VALUES (1, 1, ?, 'missed_in')").run(T0);
      const inboundId = ringingInCall(world);
      leaveSession(world, machineAfter([...toReady, [ringsIn, T1]]), null, SAVED_AT, {}, inboundId);
      await resumeOpenSession(deps(world));
      assert.equal(callRow(world, inboundId).result, "missed_in");
      assert.deepEqual(callbacks(world), [{ number_id: 1, due_at: T0, kind: "missed_in", done_call_id: null }]);
    });
  });

  it("a caller on no list is closed as missed with no callback", async () => {
    await inWorld(async (world) => {
      const inboundId = ringingInCall(world, { e164: "+496990009199", number_id: null, company_id: null, person_id: null, icp: null });
      leaveSession(world, machineAfter([...toReady, [ringsIn, T1]]), null, SAVED_AT, {}, inboundId);
      await resumeOpenSession(deps(world));
      assert.equal(callRow(world, inboundId).result, "missed_in");
      assert.deepEqual(callbacks(world), []);
    });
  });

  it("leaves the ringing call alone when it was already closed, and touches no other open call", async () => {
    await inWorld(async (world) => {
      const closed = ringingInCall(world, { result: "talked", answered_at: T1, ended_at: T2 });
      const open = ringingInCall(world);
      leaveSession(world, machineAfter([...toReady, [ringsIn, T1]]), null, SAVED_AT, {}, closed);
      await resumeOpenSession(deps(world));
      assert.deepEqual([callRow(world, closed).result, callRow(world, open).result], ["talked", null]);
      assert.deepEqual(callbacks(world), []);
    });
  });

  it("closes no ringing call for a machine that is not inbound", async () => {
    await inWorld(async (world) => {
      const inboundId = ringingInCall(world);
      leaveSession(world, machineAfter(toReady), null, SAVED_AT, {}, inboundId);
      await resumeOpenSession(deps(world));
      assert.equal(callRow(world, inboundId).result, null);
    });
  });
});

describe("resumeOpenSession: the phone cannot be asked", () => {
  it("pauses 'phone not reachable' and leaves the open call open when no phone is plugged in", async () => {
    await inWorld(async (world) => {
      const callId = leaveCall(world);
      leaveSession(world, machineAfter(toTalking), callId);
      world.noDevice = true;
      const result = resumed(await resumeOpenSession(deps(world)));
      assert.deepEqual([result.state.kind, (result.state as { reason?: string }).reason], ["paused", "phone not reachable"]);
      assert.deepEqual(result.effects, [{ kind: "logPause", reason: "phone not reachable" }]);
      assert.match(result.phoneProblem ?? "", /no phone found/);
      assert.equal(callRow(world, callId).result, null);
    });
  });

  it("pauses 'phone not reachable' when the poll fails, and the call stays open", async () => {
    await inWorld(async (world) => {
      const callId = leaveCall(world);
      leaveSession(world, machineAfter(toTalking), callId);
      world.dumpFails = true;
      const result = resumed(await resumeOpenSession(deps(world)));
      assert.equal(result.state.kind, "paused");
      assert.equal(result.phoneProblem === null, false);
      assert.equal(callRow(world, callId).result, null);
    });
  });

  it("pauses 'phone not reachable' when the call log cannot be read, and the call stays open", async () => {
    await inWorld(async (world) => {
      const callId = leaveCall(world);
      leaveSession(world, machineAfter(toGap), callId);
      world.callLogFails = true;
      const result = resumed(await resumeOpenSession(deps(world)));
      assert.equal((result.state as { reason?: string }).reason, "phone not reachable");
      assert.equal(result.phoneProblem, "device offline");
      assert.equal(callRow(world, callId).result, null);
    });
  });
});

describe("closeOpenCall", () => {
  it("closes the call and says how, using the SIM's call log", async () => {
    await inWorld(async (world) => {
      const callId = leaveCall(world);
      world.callLog = callLogRow(T0_MS + 3000, 20);
      assert.equal(await closeOpenCall(deps(world), callId, "3"), "talked");
      assert.equal(callRow(world, callId).result, "talked");
      assert.ok(world.sent.includes("shell content query --uri content://call_log/calls --projection number:date:duration:type:subscription_id --where subscription_id=3"));
    });
  });

  it("does nothing, and does not ask the phone, when there is no call or it is already closed", async () => {
    await inWorld(async (world) => {
      const closed = leaveCall(world, { result: "busy", ended_at: T1 });
      assert.equal(await closeOpenCall(deps(world), null, "3"), null);
      assert.equal(await closeOpenCall(deps(world), closed, "3"), null);
      assert.equal(await closeOpenCall(deps(world), 999, "3"), null);
      assert.deepEqual(world.sent, []);
    });
  });

  it("throws when the phone does not answer, and the call stays open", async () => {
    await inWorld(async (world) => {
      const callId = leaveCall(world);
      world.callLogFails = true;
      await assert.rejects(closeOpenCall(deps(world), callId, "3"), /device offline/);
      assert.equal(callRow(world, callId).result, null);
    });
  });
});

const iso = (ms: number): string => new Date(ms).toISOString();
