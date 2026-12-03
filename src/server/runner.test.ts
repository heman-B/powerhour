import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { IcpFilter, PrepOutput, StartAnswer, Tip, ViewState } from "../shared/types.ts";
import { createAudioStore } from "./audio.ts";
import type { AudioStore } from "./audio.ts";
import { openDb } from "./db.ts";
import { createIcp, deleteIcp, overlapOf, replaceIcp } from "./icp.ts";
import { HOST, createApi, listen } from "./main.ts";
import type { Exec, PlaceCall } from "./phone.ts";
import { reviewAnswer } from "./review.ts";
import { OFF_HOOK, createRunner } from "./runner.ts";
import type { Runner } from "./runner.ts";

const FIRST = "+493023125678"; // Firma Eins, Anna Weber's direct line: first in import order
const SECOND = "+496990009321"; // Firma Zwei's switchboard
const HOUR_MS = 3_600_000;
// Wednesday 2 Dec 2026, 10:00 Berlin: a business day, inside calling hours.
const START = Date.parse("2026-12-02T09:00:00.000Z");
const fixture = (name: string): string => readFileSync(join(import.meta.dirname, "fixtures", name), "utf8");
const PCM = Buffer.alloc(8, 1);
const OPENER_TIP: Tip = { file: "openers.md", name: "Permission opener", score: 3.4, text: "- **How it works:** Ask first." };
const iso = (ms: number): string => new Date(ms).toISOString();
const ANY_FIRM: IcpFilter = { employeesMin: null, employeesMax: null, industries: [], states: [], cities: [], countries: [] };

interface World {
  dir: string;
  db: DatabaseSync;
  runner: Runner;
  sent: string[]; // every adb command, joined, and "place call <e164>" for each Phone Link dial
  dump: string; // what `dumpsys telephony.registry` answers
  dumpFails: boolean;
  dialFails: boolean; // Phone Link's placer throws: unknown whether Call was pressed
  dialRefused: string | null; // Phone Link's placer refuses with this text: nothing was pressed
  beforeDialAnswer: (() => void) | null; // runs inside the placer, after the call row exists
  callLog: string; // what the call log query answers
  callLogFails: boolean;
  stateAtDial: string | null; // session.state as saved when the call was placed
  clockMs: number;
  audioFails: boolean;
  handled: string[]; // every job the queue handed to a handler, "kind callId"
  topUps: string[]; // every prep top-up the runner asked for, "sessionId icps"
  topUpFails: boolean;
  onTopUp: (() => void) | null; // runs inside the top-up, as the real one enqueues the firm's prep job there
  openerReads: number; // how often the runner read the standard opener
  openerFails: boolean;
  restart(): Runner; // a new runner on the same db and files, as after a crash
}

async function makeWorld(dumpAtStart = "dump-main-sim-off.txt"): Promise<World> {
  const dir = await mkdtemp(join(tmpdir(), "powerhour-runner-"));
  const db = openDb(":memory:");
  createIcp(db, { name: "Handwerk", filter: ANY_FIRM, excluded: [], moveHere: [] }, iso(START)); // no lists, no bounds: every firm is Handwerk
  const addCompany = db.prepare("INSERT INTO company (name, import_order) VALUES (?, ?)");
  const addPerson = db.prepare("INSERT INTO person (company_id, name, role) VALUES (?, ?, ?)");
  const addNumber = db.prepare("INSERT INTO number (company_id, person_id, e164, kind) VALUES (?, ?, ?, ?)");
  const firmOne = Number(addCompany.run("Firma Eins", 1).lastInsertRowid);
  const anna = Number(addPerson.run(firmOne, "Anna Weber", "Geschäftsführerin").lastInsertRowid);
  addNumber.run(firmOne, anna, FIRST, "direct");
  addNumber.run(Number(addCompany.run("Firma Zwei", 2).lastInsertRowid), null, SECOND, "switchboard");

  const world = {
    dir, db, sent: [] as string[], dump: fixture(dumpAtStart), dumpFails: false, dialFails: false, dialRefused: null, beforeDialAnswer: null, callLog: "", callLogFails: false,
    stateAtDial: null as string | null, clockMs: START, audioFails: false, handled: [] as string[],
    topUps: [] as string[], topUpFails: false, onTopUp: null, openerReads: 0, openerFails: false,
  } as World;
  const exec: Exec = async (args) => {
    const command = args.join(" ");
    world.sent.push(command);
    if (command === "devices") return "List of devices attached\nR58M1234ABC\tdevice\n";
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
    if (command === "shell input keyevent KEYCODE_ENDCALL") world.dump = fixture("dump-idle.txt"); // the phone hangs up
    if (command.startsWith("shell input keyevent")) return "";
    throw new Error(`unplanned adb call: ${command}`);
  };
  const placeCall: PlaceCall = async (e164) => {
    world.sent.push(`place call ${e164}`);
    world.stateAtDial = (db.prepare("SELECT state FROM session").get() as { state: string }).state;
    world.beforeDialAnswer?.();
    if (world.dialFails) throw new Error("Phone Link did not finish in 40 s");
    if (world.dialRefused !== null) return { refused: world.dialRefused };
    return { placed: true };
  };
  world.restart = () => {
    const real = createAudioStore(join(dir, "audio"));
    const audio: AudioStore = {
      ...real,
      append: (...args) => (world.audioFails ? Promise.reject(new Error("disk full")) : real.append(...args)),
    };
    return createRunner({
      db, exec, placeCall, callSimCarrierId: 9101, audio, audioDir: join(dir, "audio"), backupDir: join(dir, "backup"),
      jobs: {
        transcribe: async (callId) => void world.handled.push(`transcribe ${callId}`),
        review: async (callId) => void world.handled.push(`review ${callId}`),
        fix: async (sessionId) => void world.handled.push(`fix ${sessionId}`),
        worst: async (sessionId) => void world.handled.push(`worst ${sessionId}`),
        prep: async (companyId) => void world.handled.push(`prep ${companyId}`),
        brief: async (callId) => void world.handled.push(`brief ${callId}`),
      },
      topUp: (sessionId, icps) => {
        if (world.topUpFails) throw new Error("sales folder unreadable");
        world.topUps.push(`${sessionId} ${icps.join(",")}`);
        world.onTopUp?.();
      },
      openerTip: () => {
        world.openerReads += 1;
        if (world.openerFails) throw new Error("sales folder unreadable");
        return OPENER_TIP;
      },
      freeBytes: async () => 50 * 1024 ** 3, now: () => iso(world.clockMs),
    });
  };
  world.runner = world.restart();
  return world;
}

const dispose = (world: World): Promise<void> => rm(world.dir, { recursive: true });
const row = <T extends object>(db: DatabaseSync, sql: string): T => ({ ...(db.prepare(sql).get() as T) }); // a plain object, so deepEqual compares it
const dialed = (world: World): string[] => world.sent.filter((command) => command.startsWith("place call ")).map((command) => command.slice("place call ".length));
const sentKey = (world: World, keyCode: string): boolean => world.sent.includes(`shell input keyevent ${keyCode}`);

// begin → briefing (checks pass) → practice → ready
async function toReady(world: World, icps = ["Handwerk"]): Promise<void> {
  const begun = await world.runner.begin({ icps, bothSides: true });
  assert.ok("view" in begun, "the session should start");
  assert.equal(begun.view.screen, "briefing");
  await world.runner.key({ key: "next" });
  await world.runner.key({ key: "next" });
  assert.equal(world.runner.view().screen, "ready");
}

// ... → the hour starts, the first card is shown (preview), nothing is dialed yet
async function startPreview(world: World): Promise<number> {
  await toReady(world);
  await world.runner.key({ key: "next" });
  assert.equal(world.runner.view().screen, "preview");
  const callId = world.runner.view().call?.id;
  assert.ok(callId !== undefined, "the first card should be shown");
  return callId;
}

// The key Enter in the preview: dial now.
async function dialNow(world: World): Promise<void> {
  assert.equal(world.runner.view().screen, "preview");
  await world.runner.key({ key: "next" });
}

// ... → the hour starts and the first number rings
async function startHour(world: World): Promise<number> {
  const callId = await startPreview(world);
  await dialNow(world);
  return callId;
}

async function showDump(world: World, name: string): Promise<void> {
  world.dump = fixture(name);
  await world.runner.tick();
}

// The phone answers the call that is ringing.
async function answer(world: World): Promise<void> {
  await showDump(world, "dump-dialing.txt");
  await showDump(world, "dump-active.txt");
  assert.equal(world.runner.view().screen, "talking");
}

describe("runner: the session", () => {
  it("refuses to start, naming the failed check, when the phone is missing", async () => {
    const world = await makeWorld();
    try {
      world.dumpFails = true;
      const begun = await world.runner.begin({ icps: ["Handwerk"], bothSides: false });
      assert.ok("refused" in begun);
      assert.match(begun.refused, /device offline|does not answer/);
      assert.equal(world.runner.view().screen, "start");
      assert.equal(world.runner.view().checks[0]?.status, "fail");
      assert.equal(row<{ n: number }>(world.db, "SELECT count(*) AS n FROM call").n, 0);
      assert.notEqual(row<{ ended_at: string | null }>(world.db, "SELECT ended_at FROM session").ended_at, null);
    } finally {
      await dispose(world);
    }
  });

  it("stores the chosen ICPs and both-sides flag on the session row", async () => {
    const world = await makeWorld();
    try {
      await toReady(world);
      const session = row<{ icps: string; both_sides: number }>(world.db, "SELECT * FROM session");
      assert.deepEqual([JSON.parse(session.icps), session.both_sides], [["Handwerk"], 1]);
    } finally {
      await dispose(world);
    }
  });

  it("walks briefing, practice and ready: the practice timer ends it after 5 minutes, and ready shows what can be called", async () => {
    const world = await makeWorld();
    try {
      await world.runner.begin({ icps: ["Handwerk"], bothSides: false });
      await world.runner.key({ key: "next" });
      assert.equal(world.runner.view().screen, "practice");
      world.clockMs += 299_900;
      await world.runner.tick();
      assert.equal(world.runner.view().screen, "practice");
      world.clockMs += 100;
      await world.runner.tick();
      const view = world.runner.view();
      assert.equal(view.screen, "ready");
      assert.deepEqual(view.ready, { callable: 2, callbacksDue: 0 });
      assert.equal(view.hour, null);
      assert.deepEqual(view.stats, { dials: 0, conversations: 0 });
    } finally {
      await dispose(world);
    }
  });

  it("counts callbacks due on the ready screen", async () => {
    const world = await makeWorld();
    try {
      world.db.prepare("INSERT INTO callback (company_id, number_id, due_at, kind) VALUES (1, 1, ?, 'agreed')").run(iso(START - 60_000));
      await toReady(world);
      assert.deepEqual(world.runner.view().ready, { callable: 3, callbacksDue: 1 });
    } finally {
      await dispose(world);
    }
  });

  it("starts the hour on the key next: the first number rings, the clock runs, the call row carries what rules 4-6 read", async () => {
    const world = await makeWorld();
    try {
      const callId = await startHour(world);
      const view = world.runner.view();
      assert.equal(view.screen, "ringing");
      assert.deepEqual(view.hour, { leftMs: HOUR_MS, runningSince: iso(START) });
      assert.deepEqual(dialed(world), [FIRST]);
      assert.deepEqual(view.call?.card, { who: "Anna Weber, Geschäftsführerin, Firma Eins", basics: null, fact: null, reason: null });
      assert.equal(view.call?.e164, FIRST);
      assert.deepEqual(view.call?.askFor, [{ salutation: null, name: "Anna Weber", role: "Geschäftsführerin" }]);
      assert.equal(view.call?.sharedLine, false); // Anna's own number
      const call = row<{ direction: string; session_id: number; number_id: number; company_id: number; person_id: number; icp: string; daypart: string; weekday: number; result: null }>(
        world.db,
        `SELECT * FROM call WHERE id = ${callId}`,
      );
      assert.deepEqual(
        [call.direction, call.session_id, call.number_id, call.company_id, call.person_id, call.icp, call.daypart, call.weekday, call.result],
        ["out", 1, 1, 1, 1, "Handwerk", "early", 3, null],
      );
    } finally {
      await dispose(world);
    }
  });

  it("saves the session state before dialing", async () => {
    const world = await makeWorld();
    try {
      await startHour(world);
      const saved = JSON.parse(world.stateAtDial ?? "null") as { machine: { kind: string }; callId: number | null; savedAt: string };
      assert.equal(saved.machine.kind, "ringing");
      assert.equal(saved.savedAt, iso(START));
      assert.equal(JSON.parse(row<{ state: string }>(world.db, "SELECT state FROM session").state).callId, 1);
    } finally {
      await dispose(world);
    }
  });

  it("walks one answered call: talking, the 20 s gap, then the next card is shown before its number is dialed", async () => {
    const world = await makeWorld();
    try {
      const callId = await startHour(world);
      await answer(world);
      await world.runner.audio(callId, "mic", 0, PCM);
      assert.equal(world.runner.view().call?.answeredAt, iso(START));

      world.clockMs += 60_000;
      await showDump(world, "dump-idle.txt");
      assert.equal(world.runner.view().screen, "gap");
      assert.equal(world.runner.view().call?.gapEndsAt, iso(START + 80_000));
      await world.runner.audio(callId, "note", 0, PCM);
      const wavExists = (track: string): boolean => existsSync(join(world.dir, "audio", `${callId}-${track}.wav`));
      assert.equal(wavExists("mic"), false); // stopped, but open for the tail grace

      world.clockMs += 3000;
      await world.runner.tick();
      assert.equal(wavExists("mic"), true);

      world.clockMs += 16_900;
      await world.runner.tick();
      assert.equal(world.runner.view().screen, "gap");
      assert.deepEqual(dialed(world), [FIRST]);
      world.clockMs += 100;
      await world.runner.tick();
      assert.equal(world.runner.view().screen, "preview");
      assert.deepEqual(dialed(world), [FIRST]);
      assert.equal(world.runner.view().call?.e164, SECOND);
      await dialNow(world);
      assert.equal(world.runner.view().screen, "ringing");
      assert.deepEqual(dialed(world), [FIRST, SECOND]);
      world.clockMs += 3000;
      await world.runner.tick();
      assert.equal(wavExists("note"), true);

      const call = row<{ result: string; answered_at: string; ended_at: string }>(world.db, `SELECT * FROM call WHERE id = ${callId}`);
      assert.deepEqual([call.result, call.answered_at, call.ended_at], ["talked", iso(START), iso(START + 60_000)]);
      assert.deepEqual(world.runner.view().stats, { dials: 2, conversations: 1 });
    } finally {
      await dispose(world);
    }
  });

  it("hangs up after 25 s of ringing, logs no answer on the call and the number, and shows the next card without dialing it", async () => {
    const world = await makeWorld();
    try {
      await startHour(world);
      world.clockMs += 24_900;
      await world.runner.tick();
      assert.ok(!sentKey(world, "KEYCODE_ENDCALL"));
      world.clockMs += 100;
      await world.runner.tick();
      assert.ok(sentKey(world, "KEYCODE_ENDCALL"));
      await showDump(world, "dump-alerting.txt");
      await showDump(world, "dump-idle-local.txt");
      assert.equal(row<{ result: string }>(world.db, "SELECT result FROM call WHERE id = 1").result, "no_answer");
      assert.equal(row<{ no_answers: number }>(world.db, "SELECT no_answers FROM number WHERE id = 1").no_answers, 1);
      assert.deepEqual(dialed(world), [FIRST]);
      assert.equal(world.runner.view().screen, "preview");
      assert.deepEqual([world.runner.view().call?.askFor, world.runner.view().call?.sharedLine], [[], true]); // Firma Zwei: switchboard only, no people
      await dialNow(world);
      assert.deepEqual(dialed(world), [FIRST, SECOND]);
    } finally {
      await dispose(world);
    }
  });

  it("logs a busy number as busy, leaves its no-answer count alone, and shows the next card", async () => {
    const world = await makeWorld();
    try {
      await startHour(world);
      await showDump(world, "dump-dialing.txt");
      await showDump(world, "dump-idle-busy.txt");
      assert.equal(row<{ result: string }>(world.db, "SELECT result FROM call WHERE id = 1").result, "busy");
      assert.equal(row<{ no_answers: number }>(world.db, "SELECT no_answers FROM number WHERE id = 1").no_answers, 0);
      assert.equal(world.runner.view().screen, "preview");
      await dialNow(world);
      assert.deepEqual(dialed(world), [FIRST, SECOND]);
    } finally {
      await dispose(world);
    }
  });

  it("marks a dead number dead and shows the next card", async () => {
    const world = await makeWorld();
    try {
      await startHour(world);
      await showDump(world, "dump-dialing.txt");
      await showDump(world, "dump-idle-invalid.txt");
      assert.equal(row<{ result: string }>(world.db, "SELECT result FROM call WHERE id = 1").result, "dead");
      assert.equal(row<{ dead: number }>(world.db, "SELECT dead FROM number WHERE id = 1").dead, 1);
      assert.equal(world.runner.view().screen, "preview");
      await dialNow(world);
      assert.deepEqual(dialed(world), [FIRST, SECOND]);
    } finally {
      await dispose(world);
    }
  });

  it("never dials a number phone.ts refuses (not German): it counts as dead and the next card is shown", async () => {
    const world = await makeWorld();
    try {
      const foreign = Number(world.db.prepare("INSERT INTO company (name, import_order) VALUES ('Firma Wien', 0)").run().lastInsertRowid);
      world.db.prepare("INSERT INTO number (company_id, e164, kind) VALUES (?, '+4300000000000', 'switchboard')").run(foreign);
      await startHour(world);
      assert.equal(sentKey(world, "KEYCODE_ENDCALL"), false);
      assert.ok(!world.sent.some((command) => command.includes("+4300000000000")));
      const refused = row<{ result: string; e164: string }>(world.db, "SELECT * FROM call WHERE id = 1");
      assert.deepEqual([refused.e164, refused.result], ["+4300000000000", "dead"]);
      assert.equal(row<{ dead: number }>(world.db, "SELECT dead FROM number WHERE e164 = '+4300000000000'").dead, 1);
      assert.deepEqual(dialed(world), []);
      assert.equal(world.runner.view().screen, "preview");
      assert.equal(world.runner.view().call?.e164, FIRST);
      await dialNow(world);
      assert.deepEqual(dialed(world), [FIRST]);
      assert.equal(world.runner.view().screen, "ringing");
    } finally {
      await dispose(world);
    }
  });

  it("sends mute, digit and hangup keys to the phone during the call", async () => {
    const world = await makeWorld();
    try {
      await startHour(world);
      await answer(world);
      await world.runner.key({ key: "mute" });
      assert.equal(world.runner.view().call?.muted, true);
      await world.runner.key({ key: "digit", value: "3" });
      await world.runner.key({ key: "hangup" });
      assert.ok(sentKey(world, "KEYCODE_MUTE"));
      assert.ok(sentKey(world, "KEYCODE_3"));
      assert.ok(sentKey(world, "KEYCODE_ENDCALL"));
    } finally {
      await dispose(world);
    }
  });

  it("the voicemail key hangs up, closes the call as voicemail with no gap, and shows the next card", async () => {
    const world = await makeWorld();
    try {
      await startHour(world);
      await answer(world);
      await world.runner.key({ key: "voicemail" });
      assert.equal(world.runner.view().screen, "preview");
      assert.equal(row<{ result: string }>(world.db, "SELECT result FROM call WHERE id = 1").result, "voicemail");
      assert.equal(row<{ no_answers: number }>(world.db, "SELECT no_answers FROM number WHERE id = 1").no_answers, 1);
      assert.ok(sentKey(world, "KEYCODE_ENDCALL"));
      assert.deepEqual(dialed(world), [FIRST]);
      await dialNow(world);
      assert.deepEqual(dialed(world), [FIRST, SECOND]);
    } finally {
      await dispose(world);
    }
  });

  it("pauses with 'phone not reachable' when the phone stops answering, stops the hour clock, and logs the pause", async () => {
    const world = await makeWorld();
    try {
      await startHour(world);
      world.clockMs += 5000;
      world.dumpFails = true;
      await world.runner.tick();
      const view = world.runner.view();
      assert.equal(view.screen, "paused");
      assert.equal(view.pause?.reason, "phone not reachable: device offline");
      assert.deepEqual(view.hour, { leftMs: HOUR_MS - 5000, runningSince: null });
      assert.deepEqual(view.phone, { ok: false, text: "device offline" });
      assert.equal(row<{ reason: string }>(world.db, "SELECT reason FROM pause").reason, "phone not reachable: device offline");
    } finally {
      await dispose(world);
    }
  });

  it("pauses as phone lost when the dial throws, and leaves the call open for the call log to settle", async () => {
    const world = await makeWorld();
    try {
      world.dialFails = true;
      await startHour(world);
      const view = world.runner.view();
      assert.equal(view.screen, "paused");
      assert.match(view.phone.text, /Phone Link did not finish/);
      assert.match(view.pause?.reason ?? "", /^phone not reachable: /);
      assert.deepEqual(row<{ result: null; answered_at: null }>(world.db, "SELECT result, answered_at FROM call WHERE id = 1"), { result: null, answered_at: null });
      assert.match(row<{ reason: string }>(world.db, "SELECT reason FROM pause").reason, /^phone not reachable: /);
    } finally {
      await dispose(world);
    }
  });

  it("drops a call whose dial Phone Link refused: no call row, no no-answer on the number, a pause row with the cause", async () => {
    const world = await makeWorld();
    try {
      world.dialRefused = "x";
      await startHour(world);
      const view = world.runner.view();
      assert.equal(view.screen, "paused");
      assert.equal(view.call, null);
      assert.equal(view.pause?.reason, "Dial failed: x");
      assert.equal(row<{ n: number }>(world.db, "SELECT count(*) AS n FROM call").n, 0);
      assert.equal(row<{ no_answers: number }>(world.db, "SELECT no_answers FROM number WHERE id = 1").no_answers, 0);
      assert.equal(row<{ reason: string }>(world.db, "SELECT reason FROM pause").reason, "Dial failed: x");
      assert.equal(JSON.parse(row<{ state: string }>(world.db, "SELECT state FROM session").state).callId, null);
    } finally {
      await dispose(world);
    }
  });

  it("never dials while a call is up on the phone: no Phone Link, no call row, a pause that says why", async () => {
    const world = await makeWorld();
    try {
      await toReady(world);
      world.dump = fixture("dump-active.txt");
      await world.runner.key({ key: "next" });
      await dialNow(world);
      assert.deepEqual(dialed(world), []);
      assert.equal(world.runner.view().screen, "paused");
      assert.equal(world.runner.view().pause?.reason, `Dial failed: ${OFF_HOOK}`);
      assert.equal(row<{ n: number }>(world.db, "SELECT count(*) AS n FROM call").n, 0);
    } finally {
      await dispose(world);
    }
  });

  it("follows a refused dial the phone shows as dialing (pressed by hand): no pause, the call stays and answers", async () => {
    const world = await makeWorld();
    try {
      world.dialRefused = "x";
      world.beforeDialAnswer = () => void (world.dump = fixture("dump-dialing.txt"));
      await startHour(world);
      assert.equal(world.runner.view().screen, "ringing");
      assert.equal(row<{ n: number }>(world.db, "SELECT count(*) AS n FROM pause").n, 0);
      assert.equal(row<{ n: number }>(world.db, "SELECT count(*) AS n FROM call").n, 1);
      await showDump(world, "dump-active.txt");
      assert.equal(world.runner.view().screen, "talking");
    } finally {
      await dispose(world);
    }
  });

  it("resumes after a refused dial without closing or inventing a call, then dials again", async () => {
    const world = await makeWorld();
    try {
      world.dialRefused = "x";
      await startHour(world);
      const sentBeforeResume = world.sent.length;
      world.dialRefused = null;
      await world.runner.key({ key: "resume" });
      await dialNow(world);
      assert.equal(world.sent.slice(sentBeforeResume).some((command) => command.includes("call_log")), false);
      assert.equal(world.runner.view().screen, "ringing");
      assert.deepEqual(dialed(world), [FIRST, FIRST]);
      assert.deepEqual(row<{ n: number; open: number }>(world.db, "SELECT count(*) AS n, count(*) FILTER (WHERE result IS NULL) AS open FROM call"), { n: 1, open: 1 });
      assert.equal(row<{ no_answers: number }>(world.db, "SELECT no_answers FROM number WHERE id = 1").no_answers, 0);
      assert.notEqual(row<{ resumed_at: string | null }>(world.db, "SELECT resumed_at FROM pause").resumed_at, null);
    } finally {
      await dispose(world);
    }
  });

  it("resumes into a second refusal without a call row: still no no-answer, a second pause row", async () => {
    const world = await makeWorld();
    try {
      world.dialRefused = "x";
      await startHour(world);
      await world.runner.key({ key: "resume" });
      await dialNow(world);
      assert.equal(world.runner.view().screen, "paused");
      assert.equal(row<{ n: number }>(world.db, "SELECT count(*) AS n FROM call").n, 0);
      assert.equal(row<{ no_answers: number }>(world.db, "SELECT no_answers FROM number WHERE id = 1").no_answers, 0);
      assert.equal(row<{ n: number }>(world.db, "SELECT count(*) AS n FROM pause").n, 2);
    } finally {
      await dispose(world);
    }
  });

  it("frees the callback a refused dial was working on, so it stays due", async () => {
    const world = await makeWorld();
    try {
      world.db.prepare("INSERT INTO callback (company_id, number_id, due_at, kind) VALUES (1, 1, ?, 'agreed')").run(iso(START - 60_000));
      world.beforeDialAnswer = () => {
        assert.equal(row<{ done_call_id: number | null }>(world.db, "SELECT done_call_id FROM callback").done_call_id, 1);
      };
      world.dialRefused = "x";
      await startHour(world);
      assert.equal(world.runner.view().screen, "paused");
      assert.equal(row<{ n: number }>(world.db, "SELECT count(*) AS n FROM call").n, 0);
      assert.equal(row<{ done_call_id: number | null }>(world.db, "SELECT done_call_id FROM callback").done_call_id, null);
    } finally {
      await dispose(world);
    }
  });

  it("never deletes an answered call when the dial is refused: the row and its callback link stay", async () => {
    const world = await makeWorld();
    try {
      world.db.prepare("INSERT INTO callback (company_id, number_id, due_at, kind) VALUES (1, 1, ?, 'agreed')").run(iso(START - 60_000));
      world.beforeDialAnswer = () => void world.db.prepare("UPDATE call SET answered_at = ? WHERE id = 1").run(iso(START));
      world.dialRefused = "x";
      await startHour(world);
      assert.equal(world.runner.view().screen, "paused");
      assert.equal(row<{ answered_at: string }>(world.db, "SELECT answered_at FROM call WHERE id = 1").answered_at, iso(START));
      assert.equal(row<{ done_call_id: number | null }>(world.db, "SELECT done_call_id FROM callback").done_call_id, 1);
    } finally {
      await dispose(world);
    }
  });

  it("refuses a second session while one is running", async () => {
    const world = await makeWorld();
    try {
      await toReady(world);
      assert.deepEqual(await world.runner.begin({ icps: ["Handwerk"], bothSides: false }), { refused: "a session is already running" });
    } finally {
      await dispose(world);
    }
  });

  it("pushes every new view to subscribers until they leave", async () => {
    const world = await makeWorld();
    try {
      const seen: string[] = [];
      const unsubscribe = world.runner.subscribe((view) => seen.push(view.call?.calling === true ? "calling" : view.screen));
      await startHour(world);
      unsubscribe();
      await world.runner.key({ key: "hangup" });
      assert.deepEqual(seen, ["checking", "briefing", "practice", "ready", "picking", "preview", "calling", "ringing"]);
    } finally {
      await dispose(world);
    }
  });

  it("answers the start screen with each ICP's filter and ready count, and the checks", async () => {
    const world = await makeWorld();
    try {
      const answer = await world.runner.startAnswer();
      assert.deepEqual(answer.icps, [{ name: "Handwerk", filter: ANY_FIRM, firms: 2, ready: 2, unknownSize: 2, leftOut: [] }]);
      assert.deepEqual(answer.checks.map((entry) => entry.name), ["phone", "sim", "call SIM", "call audio", "disk"]);
      assert.deepEqual(world.runner.icps(), [{ name: "Handwerk", firms: 2 }]);
      assert.deepEqual(answer.unmatched, []);
    } finally {
      await dispose(world);
    }
  });

  // Four firms: A Chemnitz 10-20 · B Dresden 30-40 · C "chemnitz" with no size · D no city, 40. One ICP: Chemnitz.
  async function seedFourFirms(world: World): Promise<void> {
    const { db } = world;
    db.exec("DELETE FROM icp");
    createIcp(db, { name: "Chemnitz", filter: { ...ANY_FIRM, cities: ["Chemnitz"] }, excluded: [], moveHere: [] }, iso(START));
    const set = db.prepare("UPDATE company SET city = ?, industry = ?, country = ?, employees_min = ?, employees_max = ? WHERE id = ?");
    set.run("Chemnitz", "Metallbau", "Deutschland", 10, 20, 1);
    set.run("Dresden", "Elektro", "Deutschland", 30, 40, 2);
    db.prepare("INSERT INTO company (name, city, industry, country, import_order) VALUES ('Firma Drei', 'chemnitz', 'metallbau', 'Deutschland', 3)").run();
    db.prepare("INSERT INTO company (name, country, employees_min, employees_max, import_order) VALUES ('Firma Vier', NULL, 40, 40, 4)").run();
  }

  it("answers the start screen's values: each distinct value with its firm count, by value", async () => {
    const world = await makeWorld();
    try {
      await seedFourFirms(world);
      const { values } = await world.runner.startAnswer();
      assert.deepEqual(values.cities, [{ value: "Chemnitz", firms: 2 }, { value: "Dresden", firms: 1 }]);
      assert.deepEqual(values.industries, [{ value: "Elektro", firms: 1 }, { value: "Metallbau", firms: 2 }]);
      assert.deepEqual(values.countries, [{ value: "Deutschland", firms: 3 }]);
      assert.deepEqual(values.states, []);
    } finally {
      await dispose(world);
    }
  });

  it("answers how many firms lack each value, size included", async () => {
    const world = await makeWorld();
    try {
      await seedFourFirms(world);
      assert.deepEqual((await world.runner.startAnswer()).values.missing, { industry: 1, state: 4, city: 1, country: 1, employees: 1 });
    } finally {
      await dispose(world);
    }
  });

  it("answers the firms no ICP matches, and each ICP's matching firms of unknown size", async () => {
    const world = await makeWorld();
    try {
      await seedFourFirms(world);
      const answer: StartAnswer = await world.runner.startAnswer();
      assert.deepEqual(answer.unmatched.map((firm) => firm.city), ["Dresden", null]); // the firm with no city matches no city filter
      assert.deepEqual(answer.icps.map((entry) => [entry.name, entry.unknownSize]), [["Chemnitz", 1]]);
      assert.deepEqual(world.runner.icps(), [{ name: "Chemnitz", firms: 2 }]);
    } finally {
      await dispose(world);
    }
  });
});

describe("runner: the hour", () => {
  it("ends mid-call: the call and its gap finish, the screen says so meanwhile, then over with no further dial", async () => {
    const world = await makeWorld();
    try {
      const callId = await startHour(world);
      await answer(world);
      await world.runner.audio(callId, "mic", 0, PCM);
      world.clockMs = START + HOUR_MS - 1;
      await world.runner.tick();
      assert.equal(world.runner.view().hourEndsAfterCall, false);
      world.clockMs += 1;
      await world.runner.tick();
      assert.equal(world.runner.view().screen, "talking");
      assert.equal(world.runner.view().hourEndsAfterCall, true);

      await showDump(world, "dump-idle.txt");
      assert.equal(world.runner.view().screen, "gap");
      assert.equal(world.runner.view().hourEndsAfterCall, true);
      world.clockMs += 20_000;
      await world.runner.tick();
      const view = world.runner.view();
      assert.equal(view.screen, "over");
      assert.deepEqual(view.over, { reason: "the hour is over", nextAt: null });
      assert.equal(row<{ result: string }>(world.db, `SELECT result FROM call WHERE id = ${callId}`).result, "talked");
      assert.deepEqual(dialed(world), [FIRST]);
    } finally {
      await dispose(world);
    }
  });

  it("an empty list ends the hour early: over with the reason and the time of the next due callback", async () => {
    const world = await makeWorld();
    try {
      const callbackAt = iso(START + 4 * HOUR_MS);
      world.db.prepare("INSERT INTO callback (company_id, number_id, due_at, kind) VALUES (1, 1, ?, 'agreed')").run(callbackAt);
      await startHour(world);
      world.clockMs += 25_000;
      await world.runner.tick(); // hangs up
      await showDump(world, "dump-alerting.txt");
      await showDump(world, "dump-idle-local.txt");
      assert.deepEqual(dialed(world), [FIRST]);
      await dialNow(world);
      assert.deepEqual(dialed(world), [FIRST, SECOND]);
      await showDump(world, "dump-dialing.txt");
      await showDump(world, "dump-idle-busy.txt");
      const view = world.runner.view();
      assert.equal(view.screen, "over");
      assert.deepEqual(view.over, { reason: "nobody is left to call right now", nextAt: callbackAt });
      assert.equal(view.hour, null);
      assert.deepEqual(view.stats, { dials: 2, conversations: 0 });
    } finally {
      await dispose(world);
    }
  });

  it("over + the key next opens the review of this session, which stays open; the key next there ends it, writes the day's backup and returns to start", async () => {
    const world = await makeWorld();
    try {
      await startHour(world);
      world.clockMs += 25_000;
      await world.runner.tick();
      await showDump(world, "dump-alerting.txt");
      await showDump(world, "dump-idle-local.txt");
      await dialNow(world);
      await showDump(world, "dump-dialing.txt");
      await showDump(world, "dump-idle-busy.txt");
      assert.equal(world.runner.view().screen, "over");
      assert.equal(existsSync(join(world.dir, "backup", "2026-12-02.db")), false);

      await world.runner.key({ key: "next" });
      const reviewing = world.runner.view();
      assert.equal(reviewing.screen, "review");
      assert.equal(reviewing.reviewSessionId, 1);
      assert.deepEqual(reviewing.stats, { dials: 2, conversations: 0 });
      assert.equal(row<{ ended_at: string | null }>(world.db, "SELECT ended_at FROM session").ended_at, null);
      assert.equal(existsSync(join(world.dir, "backup", "2026-12-02.db")), false);

      await world.runner.key({ key: "next" });
      const view = world.runner.view();
      assert.equal(view.screen, "start");
      assert.equal(view.stats, null);
      assert.notEqual(row<{ ended_at: string | null }>(world.db, "SELECT ended_at FROM session").ended_at, null);
      assert.equal(existsSync(join(world.dir, "backup", "2026-12-02.db")), true);
      assert.ok("view" in (await world.runner.begin({ icps: ["Handwerk"], bothSides: false })), "a new session can start");
    } finally {
      await dispose(world);
    }
  });

  it("names the backup after the Berlin day: 23:30 UTC is already the next day", async () => {
    const world = await makeWorld();
    try {
      world.clockMs = Date.parse("2026-12-02T23:30:00.000Z");
      await world.runner.begin({ icps: ["Handwerk"], bothSides: false });
      await world.runner.key({ key: "next" });
      await world.runner.key({ key: "next" });
      world.clockMs = Date.parse("2026-12-02T23:40:00.000Z");
      await world.runner.key({ key: "next" }); // ready → picking: outside calling hours, so the list is empty
      assert.equal(world.runner.view().screen, "over");
      await world.runner.key({ key: "next" });
      await world.runner.key({ key: "next" });
      assert.equal(existsSync(join(world.dir, "backup", "2026-12-03.db")), true);
    } finally {
      await dispose(world);
    }
  });
});

// ... → the first call is a conversation, its gap is over, and the second number rings
async function throughFirstConversation(world: World): Promise<number> {
  const callId = await startHour(world);
  await answer(world);
  await world.runner.audio(callId, "mic", 0, PCM);
  await showDump(world, "dump-idle.txt");
  world.clockMs += 20_000;
  await world.runner.tick();
  await dialNow(world);
  assert.equal(world.runner.view().screen, "ringing");
  return callId;
}

const jobRows = (world: World): unknown[] => world.db.prepare("SELECT kind, call_id, status FROM job ORDER BY id").all().map((job) => ({ ...job }));

describe("runner: jobs and the review screen", () => {
  it("queues the transcribe job when the gap ends on a conversation, and none for a call nobody answered", async () => {
    const world = await makeWorld();
    try {
      const callId = await throughFirstConversation(world);
      assert.deepEqual(jobRows(world), [{ kind: "transcribe", call_id: callId, status: "queued" }]);
      world.clockMs += 25_000;
      await world.runner.tick(); // hangs up the second call
      await showDump(world, "dump-alerting.txt");
      await showDump(world, "dump-idle-local.txt");
      assert.equal(row<{ result: string }>(world.db, "SELECT result FROM call WHERE id = 2").result, "no_answer");
      assert.deepEqual(jobRows(world), [{ kind: "transcribe", call_id: callId, status: "queued" }]);
    } finally {
      await dispose(world);
    }
  });

  const sessionJobs = (world: World): unknown[] => world.db.prepare("SELECT kind, session_id, status FROM job ORDER BY id").all().map((job) => ({ ...job }));

  // A finished Friday session with two conversations, one review of which holds the note `fix` will pick from.
  function addFridaySession(world: World): void {
    const friday = "2026-11-27T09:00:00.000Z";
    const session = Number(world.db.prepare("INSERT INTO session (started_at, ended_at, icps, both_sides, state) VALUES (?, ?, '[]', 0, '{}')").run(friday, friday).lastInsertRowid);
    for (const note of ["Ask first.", null]) {
      const call = Number(
        world.db.prepare("INSERT INTO call (session_id, e164, direction, started_at, result) VALUES (?, ?, 'out', ?, 'talked')").run(session, FIRST, friday).lastInsertRowid,
      );
      const ai = JSON.stringify({ me_fix: note === null ? [] : [note], objections: [], summary: "s" });
      world.db.prepare("INSERT INTO review (call_id, ai, decision, reason) VALUES (?, ?, 'email', 'r')").run(call, ai);
    }
  }

  it("a session start fixes the goal from the earlier sessions (3 with none) and queues the fix job on the first session of the day when yesterday left notes", async () => {
    const fresh = await makeWorld();
    try {
      assert.ok("view" in (await fresh.runner.begin({ icps: ["Handwerk"], bothSides: true })));
      assert.deepEqual(row<{ goal_conversations: number | null }>(fresh.db, "SELECT goal_conversations FROM session"), { goal_conversations: 3 });
      assert.deepEqual(sessionJobs(fresh), []);
    } finally {
      await dispose(fresh);
    }
    const world = await makeWorld();
    try {
      addFridaySession(world);
      world.clockMs = Date.parse("2026-11-30T09:00:00.000Z"); // Monday 10:00 Berlin
      assert.ok("view" in (await world.runner.begin({ icps: ["Handwerk"], bothSides: true })));
      assert.deepEqual(row<{ goal_conversations: number | null }>(world.db, "SELECT goal_conversations FROM session WHERE id = 2"), { goal_conversations: 2 });
      assert.deepEqual(sessionJobs(world), [{ kind: "fix", session_id: 2, status: "queued" }]);
      await world.runner.runJobs();
      assert.deepEqual(world.handled, ["fix 2"]);
    } finally {
      await dispose(world);
    }
  });

  it("queues no fix job for a session that is not the day's first", async () => {
    const world = await makeWorld();
    try {
      addFridaySession(world);
      world.db.prepare("INSERT INTO session (started_at, ended_at, icps, both_sides, state) VALUES ('2026-11-30T07:00:00.000Z', '2026-11-30T07:05:00.000Z', '[]', 0, '{}')").run();
      world.clockMs = Date.parse("2026-11-30T09:00:00.000Z");
      assert.ok("view" in (await world.runner.begin({ icps: ["Handwerk"], bothSides: true })));
      assert.deepEqual(sessionJobs(world), []);
    } finally {
      await dispose(world);
    }
  });

  it("shows the jobs that failed once and wait for a retry as offlineJobs, and none while all is well", async () => {
    const world = await makeWorld();
    try {
      await throughFirstConversation(world);
      assert.equal(world.runner.view().offlineJobs, 0);
      world.db.prepare("UPDATE job SET attempts = 2").run();
      assert.equal(world.runner.view().offlineJobs, 1);
    } finally {
      await dispose(world);
    }
  });

  it("runJobs hands every due job to its handler, the review job the transcribe job queued included, and publishes the view", async () => {
    const world = await makeWorld();
    try {
      const callId = await throughFirstConversation(world);
      world.db.prepare("INSERT INTO job (kind, call_id, next_at) VALUES ('review', ?, ?)").run(callId, iso(world.clockMs));
      const views: ViewState[] = [];
      world.runner.subscribe((view) => views.push(view));
      await world.runner.runJobs();
      assert.deepEqual(world.handled, [`transcribe ${callId}`, `review ${callId}`]);
      assert.deepEqual(jobRows(world), [{ kind: "transcribe", call_id: callId, status: "done" }, { kind: "review", call_id: callId, status: "done" }]);
      assert.ok(views.length >= 1);
    } finally {
      await dispose(world);
    }
  });

  it("after a restart a job that has been running for over 10 minutes is queued again, and a conversation without a job gets one", async () => {
    const world = await makeWorld();
    try {
      const callId = await throughFirstConversation(world);
      world.db.prepare("UPDATE job SET status = 'running', started_at = ?").run(iso(world.clockMs - 11 * 60_000));
      const second = world.restart();
      await second.resume();
      assert.deepEqual(jobRows(world), [{ kind: "transcribe", call_id: callId, status: "queued" }]);

      world.db.prepare("DELETE FROM job").run();
      await world.restart().resume();
      assert.deepEqual(jobRows(world), [{ kind: "transcribe", call_id: callId, status: "queued" }]);
    } finally {
      await dispose(world);
    }
  });

  it("a restart on the review screen brings the review back, for the same session", async () => {
    const world = await makeWorld();
    try {
      await startHour(world);
      world.clockMs += 25_000;
      await world.runner.tick();
      await showDump(world, "dump-alerting.txt");
      await showDump(world, "dump-idle-local.txt");
      await dialNow(world);
      await showDump(world, "dump-dialing.txt");
      await showDump(world, "dump-idle-busy.txt");
      await world.runner.key({ key: "next" });
      assert.equal(world.runner.view().screen, "review");

      const second = world.restart();
      await second.resume();
      assert.equal(second.view().screen, "review");
      assert.equal(second.view().reviewSessionId, 1);
      await second.key({ key: "next" });
      assert.equal(second.view().screen, "start");
      assert.notEqual(row<{ ended_at: string | null }>(world.db, "SELECT ended_at FROM session").ended_at, null);
    } finally {
      await dispose(world);
    }
  });
});

describe("runner: call prep", () => {
  const PREP: PrepOutput = {
    glance: [], gatekeeper_questions: [],
    reason: "Sie suchen Verstärkung.", opener: { words: "Guten Tag.", tip_name: "Permission opener" }, objections: [],
    gatekeeper: { words: "Bitte durchstellen.", tip_name: "Permission opener" }, talk_track: [], enough_for_track: false, facts_used: [],
  };
  const storePrepRow = (world: World, companyId: number, output: PrepOutput | null): void =>
    void world.db.prepare("INSERT OR REPLACE INTO prep (company_id, input_hash, output, created_at) VALUES (?, 'h', ?, ?)").run(companyId, output === null ? null : JSON.stringify(output), iso(START - 3_600_000));

  it("asks for a top-up when the session starts and at every pick, with the session id and its ICPs, and not when the start fails its checks", async () => {
    const failed = await makeWorld();
    try {
      failed.dumpFails = true;
      assert.ok("refused" in (await failed.runner.begin({ icps: ["Handwerk"], bothSides: false })));
      assert.deepEqual(failed.topUps, []);
    } finally {
      await dispose(failed);
    }
    const world = await makeWorld();
    try {
      await toReady(world);
      assert.deepEqual(world.topUps, ["1 Handwerk"]); // briefing, practice and ready pick nothing
      await world.runner.key({ key: "next" });
      assert.deepEqual(world.topUps, ["1 Handwerk", "1 Handwerk"]); // the first pick
      world.clockMs += 25_000;
      await world.runner.tick();
      await showDump(world, "dump-alerting.txt");
      await showDump(world, "dump-idle-local.txt"); // no answer: the second pick
      assert.equal(world.topUps.length, 3);
    } finally {
      await dispose(world);
    }
  });

  it("shows a banner when the top-up fails and goes on dialing", async () => {
    const world = await makeWorld();
    try {
      world.topUpFails = true;
      await startHour(world);
      assert.equal(world.runner.view().screen, "ringing");
      assert.deepEqual(dialed(world), [FIRST]);
      assert.match(world.runner.view().alert ?? "", /Call prep could not be queued: sales folder unreadable/);
    } finally {
      await dispose(world);
    }
  });

  it("the call carries the prep of the dialed firm, a failed one as card null, and null for a firm without one", async () => {
    const world = await makeWorld();
    try {
      storePrepRow(world, 1, PREP);
      await startHour(world);
      assert.deepEqual(world.runner.view().call?.prep, { card: PREP, at: iso(START - 3_600_000) });

      world.clockMs += 25_000;
      await world.runner.tick();
      await showDump(world, "dump-alerting.txt");
      await showDump(world, "dump-idle-local.txt"); // Firma Zwei rings
      assert.equal(world.runner.view().call?.e164, SECOND);
      assert.equal(world.runner.view().call?.prep, null);
      storePrepRow(world, 2, null);
      assert.deepEqual(world.runner.view().call?.prep, { card: null, at: iso(START - 3_600_000) });
    } finally {
      await dispose(world);
    }
  });

  it("every call carries the standard opener, prepped or not, read once at the session start and not on the view path", async () => {
    const world = await makeWorld();
    try {
      await startHour(world);
      assert.deepEqual(world.runner.view().call?.openerTip, OPENER_TIP);
      assert.equal(world.runner.view().call?.prep, null);
      await answer(world);
      world.runner.view();
      assert.equal(world.openerReads, 1);
    } finally {
      await dispose(world);
    }
  });

  it("reads the standard opener again when a restart resumes the session", async () => {
    const world = await makeWorld();
    try {
      await startHour(world);
      await answer(world);
      const second = world.restart();
      await second.resume();
      assert.equal(world.openerReads, 2);
      assert.deepEqual(second.view().call?.openerTip, OPENER_TIP);
    } finally {
      await dispose(world);
    }
  });

  it("an unreadable sales folder shows a banner, the calls carry no opener and the dialing goes on", async () => {
    const world = await makeWorld();
    try {
      world.openerFails = true;
      await startHour(world);
      assert.deepEqual(dialed(world), [FIRST]);
      assert.equal(world.runner.view().call?.openerTip, null);
      assert.match(world.runner.view().alert ?? "", /The standard opener could not be read: sales folder unreadable/);
    } finally {
      await dispose(world);
    }
  });

  it("a prep that lands while the phone rings or the call runs shows on the next view", async () => {
    const world = await makeWorld();
    try {
      await startHour(world);
      assert.equal(world.runner.view().call?.prep, null);
      storePrepRow(world, 1, PREP);
      assert.equal(world.runner.view().call?.prep?.card?.reason, PREP.reason);
      await answer(world);
      assert.equal(world.runner.view().call?.prep?.card?.reason, PREP.reason);
    } finally {
      await dispose(world);
    }
  });
});

describe("runner: the dial waits for its firm's prep", () => {
  const addPrepJob = (world: World, companyId: number, status: string): void =>
    void world.db.prepare("INSERT INTO job (kind, company_id, status) VALUES ('prep', ?, ?)").run(companyId, status);
  const setPrepJobStatus = (world: World, status: string): void => void world.db.prepare("UPDATE job SET status = ? WHERE kind = 'prep'").run(status);
  const PICKED_FIRM = "Firma Eins"; // company 1: the first number picked

  for (const status of ["queued", "running"]) {
    it(`a firm whose prep job is ${status} is not dialed yet: the screen says whose card is being written`, async () => {
      const world = await makeWorld();
      try {
        addPrepJob(world, 1, status);
        await toReady(world);
        await world.runner.key({ key: "next" });
        assert.equal(world.runner.view().screen, "picking");
        assert.equal(world.runner.view().preparing, PICKED_FIRM);
        assert.deepEqual(dialed(world), []);
      } finally {
        await dispose(world);
      }
    });
  }

  for (const status of ["done", "failed"]) {
    it(`a firm whose prep job is ${status} is dialed at once`, async () => {
      const world = await makeWorld();
      try {
        addPrepJob(world, 1, status);
        await startHour(world);
        assert.deepEqual(dialed(world), [FIRST]);
        assert.equal(world.runner.view().preparing, null);
      } finally {
        await dispose(world);
      }
    });
  }

  it("a firm with no prep job, or only another firm's, is dialed at once, and picking showed preparing null", async () => {
    const world = await makeWorld();
    try {
      addPrepJob(world, 2, "queued");
      const preparingSeen: (string | null)[] = [];
      world.runner.subscribe((view) => view.screen === "picking" && preparingSeen.push(view.preparing));
      await startHour(world);
      assert.deepEqual(dialed(world), [FIRST]);
      assert.deepEqual(preparingSeen, [null]);
    } finally {
      await dispose(world);
    }
  });

  it("the top-up runs before the pending check: a job the top-up enqueues makes the first pick wait", async () => {
    const world = await makeWorld();
    try {
      world.onTopUp = () => {
        if (world.topUps.length === 2) addPrepJob(world, 1, "queued"); // the pick's top-up; the first one is the session start's
      };
      await toReady(world);
      await world.runner.key({ key: "next" });
      assert.equal(world.runner.view().preparing, PICKED_FIRM);
      assert.deepEqual(dialed(world), []);
    } finally {
      await dispose(world);
    }
  });

  it("shows the card on the next poll once the prep job is done, and the screen stops saying it is preparing", async () => {
    const world = await makeWorld();
    try {
      addPrepJob(world, 1, "running");
      await toReady(world);
      await world.runner.key({ key: "next" });
      world.clockMs += 1_999;
      await world.runner.tick();
      assert.equal(world.runner.view().screen, "picking", "the poll is every 2 s, not sooner");
      setPrepJobStatus(world, "done");
      world.clockMs += 1;
      await world.runner.tick();
      assert.equal(world.runner.view().screen, "preview");
      assert.deepEqual(dialed(world), [], "the card is read first");
      await dialNow(world);
      assert.deepEqual(dialed(world), [FIRST]);
      assert.equal(world.runner.view().screen, "ringing");
      assert.equal(world.runner.view().preparing, null);
    } finally {
      await dispose(world);
    }
  });

  it("shows the card after 60 s with whatever prep exists when the prep job never finishes, and dials it on Enter", async () => {
    const world = await makeWorld();
    try {
      addPrepJob(world, 1, "running");
      await toReady(world);
      await world.runner.key({ key: "next" });
      for (let waited = 2_000; waited < 60_000; waited += 2_000) {
        world.clockMs += 2_000;
        await world.runner.tick();
        assert.equal(world.runner.view().screen, "picking", `${waited} ms`);
      }
      world.clockMs += 2_000;
      await world.runner.tick();
      assert.equal(world.runner.view().screen, "preview");
      assert.deepEqual(dialed(world), []);
      await dialNow(world);
      assert.equal(world.runner.view().screen, "ringing");
      assert.deepEqual(dialed(world), [FIRST]);
    } finally {
      await dispose(world);
    }
  });

  it("a pause pressed while waiting pauses at once and the cancelled poll never dials", async () => {
    const world = await makeWorld();
    try {
      addPrepJob(world, 1, "running");
      await toReady(world);
      await world.runner.key({ key: "next" });
      await world.runner.key({ key: "pause", value: "lunch" });
      assert.equal(world.runner.view().screen, "paused");
      assert.equal(world.runner.view().preparing, null);
      world.clockMs += 10_000;
      await world.runner.tick();
      assert.deepEqual(dialed(world), []);
      assert.equal(world.runner.view().screen, "paused");
    } finally {
      await dispose(world);
    }
  });
});

describe("runner: pause", () => {
  it("a pause pressed in the call waits for the gap, shows as pending, then stops the clock; resume runs it again with the same time left and shows the next card", async () => {
    const world = await makeWorld();
    try {
      await startHour(world);
      await answer(world);
      await world.runner.key({ key: "pause", value: "emergency" });
      assert.equal(world.runner.view().screen, "talking");
      assert.equal(world.runner.view().pendingPause, "emergency");
      world.clockMs += 30_000;
      await showDump(world, "dump-idle.txt");
      assert.equal(world.runner.view().pendingPause, "emergency");
      world.clockMs += 20_000;
      await world.runner.tick();
      const paused = world.runner.view();
      assert.equal(paused.screen, "paused");
      assert.equal(paused.pause?.reason, "emergency");
      assert.deepEqual(paused.hour, { leftMs: HOUR_MS - 50_000, runningSince: null });
      assert.deepEqual(row<{ reason: string; resumed_at: string | null }>(world.db, "SELECT reason, resumed_at FROM pause"), { reason: "emergency", resumed_at: null });

      world.clockMs += 10 * 60_000; // paused for ten minutes: the hour does not run
      await world.runner.tick();
      assert.deepEqual(world.runner.view().hour, { leftMs: HOUR_MS - 50_000, runningSince: null });
      await world.runner.key({ key: "resume" });
      const resumed = world.runner.view();
      assert.equal(resumed.screen, "preview");
      assert.deepEqual(resumed.hour, { leftMs: HOUR_MS - 50_000, runningSince: iso(world.clockMs) });
      await dialNow(world);
      assert.deepEqual(dialed(world), [FIRST, SECOND]);
      assert.notEqual(row<{ resumed_at: string | null }>(world.db, "SELECT resumed_at FROM pause").resumed_at, null);
    } finally {
      await dispose(world);
    }
  });

  it("a pause from ready stops nothing, and resume starts the whole hour", async () => {
    const world = await makeWorld();
    try {
      await toReady(world);
      await world.runner.key({ key: "pause", value: "phone call" });
      assert.equal(world.runner.view().screen, "paused");
      assert.equal(world.runner.view().hour, null);
      world.clockMs += 60_000;
      await world.runner.key({ key: "resume" });
      assert.deepEqual(world.runner.view().hour, { leftMs: HOUR_MS, runningSince: iso(world.clockMs) });
      assert.equal(world.runner.view().screen, "preview");
    } finally {
      await dispose(world);
    }
  });

  it("resume does not dial when the hour ran out meanwhile: the session is over", async () => {
    const world = await makeWorld();
    try {
      await startHour(world);
      await answer(world);
      await world.runner.key({ key: "pause", value: "x" });
      world.clockMs = START + HOUR_MS + 1000;
      await world.runner.tick(); // the hour timer flags the call
      await showDump(world, "dump-idle.txt");
      world.clockMs += 20_000;
      await world.runner.tick();
      assert.equal(world.runner.view().screen, "paused");
      assert.deepEqual(world.runner.view().hour, { leftMs: 0, runningSince: null });
      await world.runner.key({ key: "resume" });
      assert.equal(world.runner.view().screen, "over");
      assert.deepEqual(dialed(world), [FIRST]);
    } finally {
      await dispose(world);
    }
  });
});

describe("runner: the phone comes back", () => {
  const callLogRow = (e164: string, dateMs: number, durationSeconds: number): string => `Row: 0 number=${e164}, date=${dateMs}, duration=${durationSeconds}, type=2, subscription_id=3\n`;

  it("stays paused, showing why, while the phone does not answer on resume; the open call stays open", async () => {
    const world = await makeWorld();
    try {
      await startHour(world);
      world.dumpFails = true;
      await world.runner.tick();
      assert.equal(world.runner.view().screen, "paused");
      world.callLogFails = true;
      await world.runner.key({ key: "resume" });
      const view = world.runner.view();
      assert.equal(view.screen, "paused");
      assert.deepEqual(view.phone, { ok: false, text: "device offline" });
      assert.equal(row<{ result: string | null }>(world.db, "SELECT result FROM call WHERE id = 1").result, null);
    } finally {
      await dispose(world);
    }
  });

  it("closes the open call from the call log once the phone answers (duration 0: no answer), then shows the next card", async () => {
    const world = await makeWorld();
    try {
      await startHour(world);
      world.dumpFails = true;
      await world.runner.tick();
      world.dumpFails = false;
      world.callLog = callLogRow(FIRST, START + 20_000, 0);
      await world.runner.key({ key: "resume" });
      const call = row<{ result: string; ended_at: string }>(world.db, "SELECT * FROM call WHERE id = 1");
      assert.deepEqual([call.result, call.ended_at], ["no_answer", iso(START + 20_000)]);
      assert.equal(row<{ no_answers: number }>(world.db, "SELECT no_answers FROM number WHERE id = 1").no_answers, 1);
      assert.equal(world.runner.view().screen, "preview");
      await dialNow(world);
      assert.equal(world.runner.view().screen, "ringing");
      assert.deepEqual(dialed(world), [FIRST, SECOND]);
    } finally {
      await dispose(world);
    }
  });

  it("closes the open call as talked when the log shows time on the call, with the note marked missing", async () => {
    const world = await makeWorld();
    try {
      await startHour(world);
      await answer(world);
      world.dumpFails = true;
      await world.runner.tick();
      world.dumpFails = false;
      world.callLog = callLogRow(FIRST, START - 3000, 45);
      await world.runner.key({ key: "resume" });
      const call = row<{ result: string; answered_at: string; ended_at: string; note_missing: number }>(world.db, "SELECT * FROM call WHERE id = 1");
      assert.deepEqual([call.result, call.answered_at, call.ended_at, call.note_missing], ["talked", iso(START - 3000), iso(START + 42_000), 1]);
      assert.deepEqual(jobRows(world), [{ kind: "transcribe", call_id: 1, status: "queued" }]); // closed from the log, still transcribed
    } finally {
      await dispose(world);
    }
  });
});

describe("runner: restart", () => {
  it("resumes a call the phone is still in: talking again, the recording before the restart kept, the hour still running", async () => {
    const world = await makeWorld();
    try {
      const callId = await startHour(world);
      await answer(world);
      await world.runner.audio(callId, "mic", 0, PCM);
      world.clockMs += 30_000;

      const second = world.restart(); // the old process is gone; its mic file was never closed
      await second.resume();
      const view = second.view();
      assert.equal(view.screen, "talking");
      assert.equal(view.call?.id, callId);
      assert.equal(view.call?.e164, FIRST);
      assert.deepEqual(view.hour, { leftMs: HOUR_MS, runningSince: iso(START) });
      assert.equal(readFileSync(join(world.dir, "audio", `${callId}-mic-part1.wav`)).length, 44 + PCM.length);
      assert.equal(row<{ audio_partial: number }>(world.db, "SELECT audio_partial FROM call").audio_partial, 1);

      await second.audio(callId, "mic", 0, PCM); // the browser went on recording: the track is open again
      world.clockMs = START + HOUR_MS - 1;
      await second.tick();
      assert.equal(second.view().hourEndsAfterCall, false);
      world.clockMs += 1;
      await second.tick();
      assert.equal(second.view().hourEndsAfterCall, true); // the hour timer was armed again for what was left

      world.dump = fixture("dump-idle.txt");
      await second.tick();
      assert.equal(second.view().screen, "gap"); // the phone's end is noticed
      world.clockMs += 3000;
      await second.tick();
      assert.equal(readFileSync(join(world.dir, "audio", `${callId}-mic.wav`)).length, 44 + PCM.length);
    } finally {
      await dispose(world);
    }
  });

  it("pauses 'resumed after restart' when the call is over, closing it from the call log; the hour clock stops where the program last saved", async () => {
    const world = await makeWorld();
    try {
      const callId = await startHour(world);
      await answer(world);
      world.clockMs += 40_000;
      await world.runner.key({ key: "mute" }); // one more save: the state is saved at +40 s

      world.clockMs += 3 * 60_000; // the program was down for 3 minutes; the call ended meanwhile
      world.dump = fixture("dump-idle.txt");
      world.callLog = `Row: 0 number=${FIRST}, date=${START}, duration=38, type=2, subscription_id=3\n`;
      const second = world.restart();
      await second.resume();
      const view = second.view();
      assert.equal(view.screen, "paused");
      assert.equal(view.pause?.reason, "resumed after restart");
      assert.deepEqual(view.hour, { leftMs: HOUR_MS - 40_000, runningSince: null });
      assert.equal(row<{ result: string }>(world.db, `SELECT result FROM call WHERE id = ${callId}`).result, "talked");
      assert.equal(row<{ reason: string }>(world.db, "SELECT reason FROM pause").reason, "resumed after restart");

      await second.key({ key: "resume" }); // never automatic: only the key goes on
      assert.equal(second.view().screen, "preview");
      await second.key({ key: "next" });
      assert.equal(second.view().screen, "ringing");
      assert.deepEqual(dialed(world), [FIRST, SECOND]);
    } finally {
      await dispose(world);
    }
  });

  it("pauses 'phone not reachable' when the phone cannot be asked at restart", async () => {
    const world = await makeWorld();
    try {
      await startHour(world);
      world.dumpFails = true;
      const second = world.restart();
      await second.resume();
      assert.equal(second.view().screen, "paused");
      assert.equal(second.view().pause?.reason, "phone not reachable");
      assert.equal(second.view().phone.ok, false);
    } finally {
      await dispose(world);
    }
  });

  it("does nothing when no session is open", async () => {
    const world = await makeWorld();
    try {
      await world.runner.resume();
      assert.equal(world.runner.view().screen, "start");
    } finally {
      await dispose(world);
    }
  });
});

describe("runner: the preview", () => {
  const callbackLink = (world: World): number | null => row<{ done_call_id: number | null }>(world.db, "SELECT done_call_id FROM callback").done_call_id;
  const callCount = (world: World): number => row<{ n: number }>(world.db, "SELECT count(*) AS n FROM call").n;
  const dueCallback = (world: World): void =>
    void world.db.prepare("INSERT INTO callback (company_id, number_id, due_at, kind) VALUES (1, 1, ?, 'agreed')").run(iso(START - 60_000));

  it("opens the call row for the card without dialing: the view shows the card and the dial time, a callback is linked", async () => {
    const world = await makeWorld();
    try {
      dueCallback(world);
      const callId = await startPreview(world);
      const view = world.runner.view();
      assert.equal(view.screen, "preview");
      assert.equal(view.call?.id, callId);
      assert.deepEqual([view.call?.dialAt, view.call?.calling, view.call?.answeredAt], [iso(START + 20_000), false, null]);
      assert.equal(view.call?.e164, FIRST);
      assert.equal(view.call?.card.who, "Firma Eins"); // a callback target names no person
      assert.deepEqual(row<{ result: null; direction: string }>(world.db, `SELECT result, direction FROM call WHERE id = ${callId}`), { result: null, direction: "out" });
      assert.equal(callbackLink(world), callId);
      assert.deepEqual(dialed(world), []);
    } finally {
      await dispose(world);
    }
  });

  it("dials by itself when the 20 s read time is over, not before", async () => {
    const world = await makeWorld();
    try {
      await startPreview(world);
      world.clockMs += 19_999;
      await world.runner.tick();
      assert.equal(world.runner.view().screen, "preview");
      assert.deepEqual(dialed(world), []);
      world.clockMs += 1;
      await world.runner.tick();
      assert.equal(world.runner.view().screen, "ringing");
      assert.equal(world.runner.view().call?.dialAt, null);
      assert.deepEqual(dialed(world), [FIRST]);
    } finally {
      await dispose(world);
    }
  });

  it("the dial re-stamps started_at, daypart and weekday of the open row to the dial moment, and places the call", async () => {
    const world = await makeWorld();
    try {
      const callId = await startPreview(world);
      const opened = row<{ started_at: string; daypart: string; weekday: number }>(world.db, `SELECT started_at, daypart, weekday FROM call WHERE id = ${callId}`);
      assert.deepEqual(opened, { started_at: iso(START), daypart: "early", weekday: 3 });
      world.clockMs = Date.parse("2026-12-02T11:30:00.000Z"); // 12:30 Berlin, the same Wednesday
      await dialNow(world);
      assert.deepEqual(row(world.db, `SELECT started_at, daypart, weekday FROM call WHERE id = ${callId}`), { started_at: iso(world.clockMs), daypart: "midday", weekday: 3 });
      assert.deepEqual(dialed(world), [FIRST]);
      assert.equal(callCount(world), 1);
    } finally {
      await dispose(world);
    }
  });

  it("the pause key in the preview deletes the row and frees the callback, and the cancelled read timer never dials", async () => {
    const world = await makeWorld();
    try {
      dueCallback(world);
      await startPreview(world);
      assert.equal(callbackLink(world), 1);
      await world.runner.key({ key: "pause", value: "coffee" });
      assert.equal(world.runner.view().screen, "paused");
      assert.equal(world.runner.view().call, null);
      assert.equal(callCount(world), 0);
      assert.equal(callbackLink(world), null);
      world.clockMs += 30_000;
      await world.runner.tick();
      assert.equal(world.runner.view().screen, "paused");
      assert.deepEqual(dialed(world), []);
    } finally {
      await dispose(world);
    }
  });

  it("a call ringing in during the preview drops the row, and the pick is made again after it", async () => {
    const world = await makeWorld();
    try {
      await startPreview(world);
      await world.runner.tick(); // preview is polled like picking
      world.dump = ringingIn(SECOND);
      await world.runner.tick();
      assert.equal(world.runner.view().screen, "inbound");
      assert.deepEqual(world.db.prepare("SELECT direction, e164 FROM call").all().map((call) => ({ ...call })), [{ direction: "in", e164: SECOND }]);
      world.dump = fixture("dump-idle.txt");
      await world.runner.tick();
      const view = world.runner.view();
      assert.deepEqual([view.screen, view.call?.e164], ["preview", SECOND]); // the missed call is called back first
      assert.deepEqual(dialed(world), []);
    } finally {
      await dispose(world);
    }
  });

  it("Ctrl+C in the preview deletes the row and ends the session without asking the phone", async () => {
    const world = await makeWorld();
    try {
      await startPreview(world);
      const sentBefore = world.sent.length;
      await world.runner.closeForExit();
      assert.equal(callCount(world), 0);
      assert.notEqual(row<{ ended_at: string | null }>(world.db, "SELECT ended_at FROM session").ended_at, null);
      assert.equal(existsSync(join(world.dir, "backup", "2026-12-02.db")), true);
      assert.deepEqual(world.sent.slice(sentBefore), []);
      const second = world.restart();
      await second.resume();
      assert.equal(second.view().screen, "start");
    } finally {
      await dispose(world);
    }
  });
});

describe("runner: Ctrl+C", () => {
  const session =(world: World) => row<{ ended_at: string | null; state: string }>(world.db, "SELECT ended_at, state FROM session");

  it("ends a session outside a call and writes the day's backup; the restart finds nothing to resume", async () => {
    const world = await makeWorld();
    try {
      await toReady(world);
      await world.runner.closeForExit();
      assert.notEqual(session(world).ended_at, null);
      assert.equal(existsSync(join(world.dir, "backup", "2026-12-02.db")), true);
      const second = world.restart();
      await second.resume();
      assert.equal(second.view().screen, "start");
    } finally {
      await dispose(world);
    }
  });

  it("during a call leaves the session open, flagged, and the restart closes the call from the call log and ends it", async () => {
    const world = await makeWorld();
    try {
      const callId = await startHour(world);
      await answer(world);
      await world.runner.closeForExit();
      assert.equal(session(world).ended_at, null);
      assert.equal((JSON.parse(session(world).state) as { stopped: boolean }).stopped, true);

      world.clockMs += 60_000;
      world.dump = fixture("dump-idle.txt");
      world.callLog = `Row: 0 number=${FIRST}, date=${START}, duration=38, type=2, subscription_id=3\n`;
      const second = world.restart();
      await second.resume();
      assert.equal(second.view().screen, "start");
      assert.notEqual(session(world).ended_at, null);
      assert.equal(row<{ result: string }>(world.db, `SELECT result FROM call WHERE id = ${callId}`).result, "talked");
    } finally {
      await dispose(world);
    }
  });

  it("from a pause that still holds a call, closes the call from the call log, then ends the session", async () => {
    const world = await makeWorld();
    try {
      const callId = await startHour(world);
      world.dumpFails = true;
      await world.runner.tick();
      assert.equal(world.runner.view().screen, "paused");
      world.dumpFails = false;
      world.callLog = `Row: 0 number=${FIRST}, date=${START}, duration=0, type=2, subscription_id=3\n`;
      await world.runner.closeForExit();
      assert.notEqual(session(world).ended_at, null);
      assert.equal(row<{ result: string }>(world.db, `SELECT result FROM call WHERE id = ${callId}`).result, "no_answer");
    } finally {
      await dispose(world);
    }
  });

  it("from a pause that still holds a call, leaves the session paused when the phone cannot settle it", async () => {
    const world = await makeWorld();
    try {
      await startHour(world);
      world.dumpFails = true;
      await world.runner.tick();
      world.callLogFails = true;
      await world.runner.closeForExit();
      assert.equal(session(world).ended_at, null);
      assert.equal((JSON.parse(session(world).state) as { stopped: boolean }).stopped, false);
    } finally {
      await dispose(world);
    }
  });

  it("does nothing without a session", async () => {
    const world = await makeWorld();
    try {
      await world.runner.closeForExit();
      assert.equal(row<{ n: number }>(world.db, "SELECT count(*) AS n FROM session").n, 0);
    } finally {
      await dispose(world);
    }
  });
});

describe("runner: tail grace", () => {
  async function talkingCall(world: World): Promise<number> {
    const callId = await startHour(world);
    await answer(world);
    await world.runner.audio(callId, "mic", 0, PCM);
    return callId;
  }

  it("appends a mic chunk that arrives 2.9 s after the call ended, and the WAV holds it", async () => {
    const world = await makeWorld();
    try {
      const callId = await talkingCall(world);
      await showDump(world, "dump-idle.txt");
      world.clockMs += 2900;
      await world.runner.tick();
      await world.runner.audio(callId, "mic", 1, PCM);
      world.clockMs += 100;
      await world.runner.tick();
      const wav = readFileSync(join(world.dir, "audio", `${callId}-mic.wav`));
      assert.equal(wav.length, 44 + 2 * PCM.length);
      assert.equal(world.runner.view().alert, null);
    } finally {
      await dispose(world);
    }
  });

  it("answers 'not open' for a mic chunk 3.1 s after the call ended, without a banner", async () => {
    const world = await makeWorld();
    try {
      const callId = await talkingCall(world);
      await showDump(world, "dump-idle.txt");
      world.clockMs += 1500;
      await world.runner.audio(callId, "note", 0, PCM); // the browser keeps the note track alive, so no stall
      world.clockMs += 1600;
      await world.runner.tick();
      await assert.rejects(world.runner.audio(callId, "mic", 1, PCM), /not open/);
      assert.equal(world.runner.view().alert, null);
    } finally {
      await dispose(world);
    }
  });

  it("keeps the note track open for the tail after the gap has ended", async () => {
    const world = await makeWorld();
    try {
      const callId = await talkingCall(world);
      await showDump(world, "dump-idle.txt");
      world.clockMs += 20_000;
      await world.runner.tick();
      assert.equal(world.runner.view().screen, "preview");
      world.clockMs += 2900;
      await world.runner.tick();
      await world.runner.audio(callId, "note", 0, PCM);
      world.clockMs += 100;
      await world.runner.tick();
      assert.equal(readFileSync(join(world.dir, "audio", `${callId}-note.wav`)).length, 44 + PCM.length);
    } finally {
      await dispose(world);
    }
  });

  it("raises no stall banner for the stopped mic track while the grace runs", async () => {
    const world = await makeWorld();
    try {
      await talkingCall(world);
      world.clockMs += 10_000; // no tick: the stall check has not seen the silent mic yet
      await showDump(world, "dump-idle.txt");
      world.clockMs += 2900;
      await world.runner.tick();
      assert.equal(world.runner.view().alert, null);
    } finally {
      await dispose(world);
    }
  });

  it("closes the recordings at once when the phone is lost", async () => {
    const world = await makeWorld();
    try {
      const callId = await talkingCall(world);
      world.dumpFails = true;
      await world.runner.tick();
      assert.equal(world.runner.view().screen, "paused");
      assert.ok(existsSync(join(world.dir, "audio", `${callId}-mic.wav`)));
      await assert.rejects(world.runner.audio(callId, "mic", 1, PCM), /not open/);
    } finally {
      await dispose(world);
    }
  });
});

describe("runner: recording trouble", () => {
  it("shows a banner and marks the recording partial when the mic stops for more than 3 s", async () => {
    const world = await makeWorld();
    try {
      await startHour(world);
      await answer(world);
      world.clockMs += 3000;
      await world.runner.tick();
      assert.equal(world.runner.view().alert, null);
      world.clockMs += 1;
      await world.runner.tick();
      assert.match(world.runner.view().alert ?? "", /microphone stopped/);
      assert.equal(row<{ audio_partial: number }>(world.db, "SELECT audio_partial FROM call").audio_partial, 1);
    } finally {
      await dispose(world);
    }
  });

  it("stays quiet while chunks keep arriving", async () => {
    const world = await makeWorld();
    try {
      const callId = await startHour(world);
      await answer(world);
      world.clockMs += 2900;
      await world.runner.audio(callId, "mic", 0, PCM);
      world.clockMs += 2900;
      await world.runner.tick();
      assert.equal(world.runner.view().alert, null);
    } finally {
      await dispose(world);
    }
  });

  it("shows a banner and marks the recording partial when a chunk cannot be written, and the call goes on", async () => {
    const world = await makeWorld();
    try {
      const callId = await startHour(world);
      await answer(world);
      world.audioFails = true;
      await assert.rejects(world.runner.audio(callId, "mic", 0, PCM), /disk full/);
      assert.match(world.runner.view().alert ?? "", /disk full/);
      assert.equal(row<{ audio_partial: number }>(world.db, "SELECT audio_partial FROM call").audio_partial, 1);
      assert.equal(world.runner.view().screen, "talking");
    } finally {
      await dispose(world);
    }
  });

  it("rejects a chunk for a closed call without raising a banner", async () => {
    const world = await makeWorld();
    try {
      const callId = await startHour(world);
      await assert.rejects(world.runner.audio(callId, "mic", 0, PCM), /not open/);
      assert.equal(world.runner.view().alert, null);
    } finally {
      await dispose(world);
    }
  });
});

describe("runner behind the API routes", () => {
  let world: World;
  let server: Server;
  let base: string;

  before(async () => {
    world = await makeWorld();
    const api = createApi(
      world.runner,
      () => {
        throw new Error("not used here");
      },
      {
        answer: (sessionId) => reviewAnswer(world.db, sessionId),
        apply: () => {
          throw new Error("not used here");
        },
        retry: () => "unknown",
      },
      {
        create: (body) => createIcp(world.db, body, iso(START)),
        replace: (body) => replaceIcp(world.db, body),
        overlap: (body) => overlapOf(world.db, body),
        remove: (name) => deleteIcp(world.db, name),
      },
    );
    server = await listen(async (request, response) => {
      if (!(await api(request, response))) {
        response.writeHead(404).end("not found");
      }
    }, 0);
    base = `http://${HOST}:${(server.address() as AddressInfo).port}`;
  });

  after(async () => {
    server.closeAllConnections();
    server.close();
    await dispose(world);
  });

  const post = (path: string, body: unknown): Promise<Response> =>
    fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: typeof body === "string" ? body : JSON.stringify(body) });

  // The route checks themselves are in main.test.ts; this one wires the real runner behind them.
  it("runs one call over the routes: start screen, session, SSE, keys, audio", async () => {
    const start = (await (await fetch(`${base}/api/start`)).json()) as StartAnswer;
    assert.deepEqual(start.icps, [{ name: "Handwerk", filter: ANY_FIRM, firms: 2, ready: 2, unknownSize: 2, leftOut: [] }]);

    const events = new AbortController();
    const stream = await fetch(`${base}/api/events`, { signal: events.signal });
    assert.match(stream.headers.get("content-type") ?? "", /^text\/event-stream/);
    const reader = stream.body?.getReader() as ReadableStreamDefaultReader<Uint8Array>;
    let buffered = "";
    const nextView = async (): Promise<ViewState> => {
      while (!buffered.includes("\n\n")) {
        const { value } = await reader.read();
        buffered += new TextDecoder().decode(value);
      }
      const end = buffered.indexOf("\n\n");
      const message = buffered.slice(0, end);
      buffered = buffered.slice(end + 2);
      assert.match(message, /^data: /);
      return JSON.parse(message.slice("data: ".length)) as ViewState;
    };
    assert.equal((await nextView()).screen, "start");

    assert.equal((await post("/api/session", { icps: ["Anwalt"], bothSides: false })).status, 400);
    const started = await post("/api/session", { icps: ["Handwerk"], bothSides: false });
    assert.equal(started.status, 200);
    assert.equal(((await started.json()) as ViewState).screen, "briefing");
    assert.equal((await nextView()).screen, "checking");
    assert.equal((await nextView()).screen, "briefing");
    assert.equal((await post("/api/session", { icps: ["Handwerk"], bothSides: false })).status, 409);

    assert.equal((await post("/api/key", { key: "next" })).status, 204);
    assert.equal((await nextView()).screen, "practice");
    assert.equal((await post("/api/key", { key: "next" })).status, 204);
    assert.equal((await nextView()).screen, "ready");
    assert.equal((await post("/api/key", { key: "next" })).status, 204);
    assert.equal((await nextView()).screen, "picking");
    const preview = await nextView();
    assert.equal(preview.screen, "preview");
    assert.notEqual(preview.call?.dialAt, null);
    assert.equal((await post("/api/key", { key: "next" })).status, 204);
    assert.equal((await nextView()).call?.calling, true);
    const ringing = await nextView();
    assert.equal(ringing.screen, "ringing");
    assert.equal(ringing.call?.calling, false);

    world.dump = fixture("dump-active.txt");
    await world.runner.tick();
    assert.equal((await nextView()).screen, "talking");
    assert.equal((await post("/api/key", { key: "digit", value: "7" })).status, 204);
    const callId = ringing.call?.id;
    assert.equal((await fetch(`${base}/api/audio/${callId}/mic?seq=0`, { method: "POST", body: PCM })).status, 204);
    events.abort();
  });
});

// A dump with a call ringing in on the prepaid slot (1); `base` is what the foreground does meanwhile, 5 = a first call, 6 = call waiting.
function ringingIn(number: string, base = "dump-idle.txt", ringingState = 5): string {
  const [main = "", prepaid = ""] = fixture(base).split("Phone Id=1");
  const ringing = prepaid.replace("mRingingCallState=0", `mRingingCallState=${ringingState}`).replace("mCallIncomingNumber=", `mCallIncomingNumber=${number}`);
  return `${main}Phone Id=1${ringing}`;
}

describe("runner: calls coming in", () => {
  const UNKNOWN = "+496990009199";
  const callRows = (world: World): Record<string, unknown>[] =>
    world.db
      .prepare("SELECT id, session_id, e164, number_id, company_id, person_id, icp, direction, started_at, answered_at, ended_at, result FROM call ORDER BY id")
      .all()
      .map((call) => ({ ...call }));
  const callbacks = (world: World): Record<string, unknown>[] =>
    world.db.prepare("SELECT company_id, person_id, number_id, due_at, kind, done_call_id FROM callback ORDER BY id").all().map((entry) => ({ ...entry }));
  const ringIn = async (world: World, number: string): Promise<void> => {
    world.dump = ringingIn(number);
    await world.runner.tick();
  };
  const stopRinging = async (world: World): Promise<void> => {
    world.dump = fixture("dump-idle.txt");
    await world.runner.tick();
  };
  // the first call is a conversation and its gap is running
  async function intoGap(world: World): Promise<void> {
    await startHour(world);
    await answer(world);
    await showDump(world, "dump-idle.txt");
    assert.equal(world.runner.view().screen, "gap");
  }

  it("shows a prospect calling back with their record, in ready, and opens an inbound call row for the session", async () => {
    const world = await makeWorld();
    try {
      await toReady(world);
      await ringIn(world, FIRST);
      const view = world.runner.view();
      assert.equal(view.screen, "inbound");
      assert.deepEqual([view.call?.known, view.call?.e164, view.call?.card.who, view.call?.ringingSince], [true, FIRST, "Anna Weber, Geschäftsführerin, Firma Eins", iso(START)]);
      assert.deepEqual(callRows(world), [
        { id: 1, session_id: 1, e164: FIRST, number_id: 1, company_id: 1, person_id: 1, icp: "Handwerk", direction: "in", started_at: iso(START), answered_at: null, ended_at: null, result: null },
      ]);
      assert.equal(view.call?.id, 1);
    } finally {
      await dispose(world);
    }
  });

  it("stores no ICP on an inbound call from a firm none of the running session's ICPs matches", async () => {
    const world = await makeWorld();
    try {
      createIcp(world.db, { name: "Dresden", filter: { ...ANY_FIRM, cities: ["Dresden"] }, excluded: [], moveHere: [] }, iso(START));
      await toReady(world, ["Dresden"]);
      await ringIn(world, FIRST);
      assert.deepEqual([callRows(world)[0]?.session_id, callRows(world)[0]?.company_id, callRows(world)[0]?.icp], [1, 1, null]);
    } finally {
      await dispose(world);
    }
  });

  it("matches a number the network sent in national form, and tells the ring once however long it lasts", async () => {
    const world = await makeWorld();
    try {
      await toReady(world);
      await ringIn(world, "03023125678");
      await world.runner.tick();
      await world.runner.tick();
      assert.equal(callRows(world).length, 1);
      assert.deepEqual([world.runner.view().call?.known, world.runner.view().call?.e164], [true, FIRST]);
    } finally {
      await dispose(world);
    }
  });

  it("shows a number on no list as an unknown caller with the number, and a withheld number with none", async () => {
    const world = await makeWorld();
    try {
      await toReady(world);
      await ringIn(world, UNKNOWN);
      const unknown = world.runner.view();
      assert.deepEqual([unknown.screen, unknown.call?.known, unknown.call?.e164, unknown.call?.card.who], ["inbound", false, UNKNOWN, null]);
      assert.deepEqual([callRows(world)[0]?.number_id, callRows(world)[0]?.company_id], [null, null]);
      await stopRinging(world);
      await ringIn(world, "");
      assert.deepEqual([world.runner.view().screen, world.runner.view().call?.known, world.runner.view().call?.e164], ["inbound", false, ""]);
    } finally {
      await dispose(world);
    }
  });

  it("answered becomes talking with the inbound call as the call, the mic recorded; its gap then returns to ready and queues the transcript", async () => {
    const world = await makeWorld();
    try {
      await toReady(world);
      await ringIn(world, FIRST);
      world.clockMs += 9000;
      world.dump = fixture("dump-active.txt");
      await world.runner.tick();
      const talking = world.runner.view();
      assert.deepEqual([talking.screen, talking.call?.id, talking.call?.answeredAt, talking.hour], ["talking", 1, iso(START + 9000), { leftMs: HOUR_MS, runningSince: null }]);
      await world.runner.audio(1, "mic", 0, PCM);
      world.clockMs += 60_000;
      await showDump(world, "dump-idle.txt");
      assert.equal(world.runner.view().screen, "gap");
      world.clockMs += 20_000;
      await world.runner.tick();
      const back = world.runner.view();
      assert.deepEqual([back.screen, back.hour, back.stats], ["ready", null, { dials: 0, conversations: 0 }]);
      assert.equal(row<{ result: string }>(world.db, "SELECT result FROM call WHERE id = 1").result, "talked");
      assert.deepEqual(jobRows(world), [{ kind: "transcribe", call_id: 1, status: "queued" }]);
      assert.deepEqual(dialed(world), []);
    } finally {
      await dispose(world);
    }
  });

  it("ended unanswered returns to ready: the call is missed_in and the number is called back, first of the next hour", async () => {
    const world = await makeWorld();
    try {
      await toReady(world);
      await ringIn(world, SECOND);
      await stopRinging(world);
      assert.equal(world.runner.view().screen, "ready");
      assert.equal(row<{ result: string }>(world.db, "SELECT result FROM call").result, "missed_in");
      assert.deepEqual(callbacks(world), [{ company_id: 2, person_id: null, number_id: 2, due_at: iso(START), kind: "missed_in", done_call_id: null }]);
      assert.deepEqual(world.runner.view().ready, { callable: 3, callbacksDue: 1 });
      await world.runner.key({ key: "next" });
      await dialNow(world);
      assert.deepEqual(dialed(world), [SECOND]); // cold order would dial FIRST
      assert.equal(row<{ done_call_id: number }>(world.db, "SELECT * FROM callback").done_call_id, 2);
    } finally {
      await dispose(world);
    }
  });

  it("ended unanswered returns to the gap that was running, which then ends as usual", async () => {
    const world = await makeWorld();
    try {
      await intoGap(world);
      await ringIn(world, SECOND);
      assert.equal(world.runner.view().screen, "inbound");
      await stopRinging(world);
      assert.equal(world.runner.view().screen, "gap");
      world.clockMs += 20_000;
      await world.runner.tick();
      assert.equal(world.runner.view().screen, "preview"); // the missed call is first: SECOND, not FIRST again
      await dialNow(world);
      assert.deepEqual(dialed(world), [FIRST, SECOND]);
      assert.equal(row<{ result: string }>(world.db, "SELECT result FROM call WHERE id = 1").result, "talked");
    } finally {
      await dispose(world);
    }
  });

  it("answered while the gap runs closes the first call as talked, then the inbound call is the call", async () => {
    const world = await makeWorld();
    try {
      await intoGap(world);
      world.clockMs += 5000;
      await ringIn(world, SECOND);
      world.clockMs += 3000;
      world.dump = fixture("dump-active.txt");
      await world.runner.tick();
      const talking = world.runner.view();
      assert.deepEqual([talking.screen, talking.call?.id, talking.call?.e164], ["talking", 2, SECOND]);
      assert.deepEqual(callRows(world).map((call) => [call.id, call.direction, call.result]), [[1, "out", "talked"], [2, "in", null]]);
      world.clockMs += 60_000;
      await showDump(world, "dump-idle.txt");
      world.clockMs += 20_000;
      await world.runner.tick(); // the inbound gap ends: the hour runs on, so the next card is shown
      assert.equal(world.runner.view().screen, "preview");
      assert.deepEqual(jobRows(world), [{ kind: "transcribe", call_id: 1, status: "queued" }, { kind: "transcribe", call_id: 2, status: "queued" }]);
    } finally {
      await dispose(world);
    }
  });

  it("ended unanswered returns to paused with the same reason", async () => {
    const world = await makeWorld();
    try {
      await toReady(world);
      await world.runner.key({ key: "pause", value: "lunch" });
      await ringIn(world, FIRST);
      assert.equal(world.runner.view().screen, "inbound");
      await stopRinging(world);
      const paused = world.runner.view();
      assert.deepEqual([paused.screen, paused.pause?.reason], ["paused", "lunch"]);
      assert.equal(row<{ n: number }>(world.db, "SELECT count(*) AS n FROM pause").n, 1);
    } finally {
      await dispose(world);
    }
  });

  it("call waiting while ringing or talking logs a missed call and callback, and the call in hand stays", async () => {
    const world = await makeWorld();
    try {
      await startHour(world);
      world.dump = ringingIn(SECOND, "dump-dialing.txt", 6);
      await world.runner.tick();
      assert.deepEqual([world.runner.view().screen, world.runner.view().call?.id], ["ringing", 1]);
      world.dump = ringingIn(SECOND, "dump-active.txt", 6);
      await world.runner.tick();
      await world.runner.tick(); // the same ring is not a second call
      const talking = world.runner.view();
      assert.deepEqual([talking.screen, talking.call?.id], ["talking", 1]);
      assert.deepEqual(callRows(world).map((call) => [call.id, call.direction, call.result, call.session_id]), [[1, "out", null, 1], [2, "in", "missed_in", 1]]);
      assert.deepEqual(callbacks(world).map((entry) => [entry.number_id, entry.kind]), [[2, "missed_in"]]);
      await showDump(world, "dump-idle.txt"); // the call in hand ends normally
      assert.equal(world.runner.view().screen, "gap");
    } finally {
      await dispose(world);
    }
  });

  it("a second miss of the same number adds a call row but no second callback", async () => {
    const world = await makeWorld();
    try {
      await toReady(world);
      for (let miss = 0; miss < 2; miss += 1) {
        await ringIn(world, SECOND);
        await stopRinging(world);
      }
      assert.equal(callRows(world).length, 2);
      assert.equal(callbacks(world).length, 1);
    } finally {
      await dispose(world);
    }
  });

  it("the phone going silent while it rings returns to the origin, logs it as missed and shows the phone as lost", async () => {
    const world = await makeWorld();
    try {
      await toReady(world);
      await ringIn(world, FIRST);
      world.dumpFails = true;
      await world.runner.tick();
      const view = world.runner.view();
      assert.deepEqual([view.screen, view.phone], ["ready", { ok: false, text: "device offline" }]);
      assert.equal(row<{ result: string }>(world.db, "SELECT result FROM call").result, "missed_in");
    } finally {
      await dispose(world);
    }
  });

  it("a silent phone outside a call only shows in the header and never pauses; it shows connected again once it answers", async () => {
    const world = await makeWorld();
    try {
      await toReady(world);
      world.dumpFails = true;
      await world.runner.tick();
      await world.runner.tick();
      assert.deepEqual([world.runner.view().screen, world.runner.view().phone], ["ready", { ok: false, text: "device offline" }]);
      world.dumpFails = false;
      await world.runner.tick();
      assert.deepEqual(world.runner.view().phone, { ok: true, text: "phone connected" });
    } finally {
      await dispose(world);
    }
  });

  it("ignores a ring while briefing or practicing: no call row, and the poll is not even sent", async () => {
    const world = await makeWorld();
    try {
      await world.runner.begin({ icps: ["Handwerk"], bothSides: false });
      world.sent.length = 0;
      await ringIn(world, FIRST);
      assert.equal(world.runner.view().screen, "briefing");
      assert.deepEqual([callRows(world), world.sent.filter((command) => command.includes("dumpsys"))], [[], []]);
    } finally {
      await dispose(world);
    }
  });

  it("outside a session a ring gets a call row with no session: missed ends as missed_in plus callback, answered as talked", async () => {
    const world = await makeWorld();
    try {
      await world.runner.startAnswer();
      await ringIn(world, FIRST);
      assert.equal(world.runner.view().screen, "start");
      assert.deepEqual(callRows(world), [
        { id: 1, session_id: null, e164: FIRST, number_id: 1, company_id: 1, person_id: 1, icp: null, direction: "in", started_at: iso(START), answered_at: null, ended_at: null, result: null },
      ]);
      await stopRinging(world);
      assert.deepEqual([callRows(world)[0]?.result, callbacks(world).length], ["missed_in", 1]);

      await ringIn(world, UNKNOWN);
      world.clockMs += 4000;
      world.dump = fixture("dump-active.txt");
      await world.runner.tick();
      world.clockMs += 30_000;
      await stopRinging(world);
      assert.deepEqual(callRows(world)[1], {
        id: 2, session_id: null, e164: UNKNOWN, number_id: null, company_id: null, person_id: null, icp: null, direction: "in",
        started_at: iso(START), answered_at: iso(START + 4000), ended_at: iso(START + 34_000), result: "talked",
      });
      assert.deepEqual(world.runner.view().screen, "start");
    } finally {
      await dispose(world);
    }
  });

  it("does not poll the phone on the start screen before the checks found the SIM", async () => {
    const world = await makeWorld();
    try {
      world.dump = ringingIn(FIRST);
      await world.runner.tick();
      assert.deepEqual([callRows(world), world.sent], [[], []]);
    } finally {
      await dispose(world);
    }
  });

  it("refuses to start a session while a call is coming in", async () => {
    const world = await makeWorld();
    try {
      await world.runner.startAnswer();
      await ringIn(world, FIRST);
      const begun = await world.runner.begin({ icps: ["Handwerk"], bothSides: false });
      assert.deepEqual(begun, { refused: "a call is coming in: finish it first" });
      assert.equal(row<{ n: number }>(world.db, "SELECT count(*) AS n FROM session").n, 0);
    } finally {
      await dispose(world);
    }
  });
});

describe("runner: missed calls from the call log at session start", () => {
  const D1 = START - 3_600_000; // an hour before the session
  const logRow = (index: number, number: string, dateMs: number, type: number, subscription = 3): string =>
    `Row: ${index} number=${number}, date=${dateMs}, duration=0, type=${type}, subscription_id=${subscription}\n`;
  const callbacks = (world: World): unknown[] => world.db.prepare("SELECT number_id, due_at, kind, done_call_id FROM callback ORDER BY id").all().map((entry) => ({ ...entry }));
  const calls = (world: World): unknown[] =>
    world.db.prepare("SELECT session_id, e164, number_id, direction, started_at, result FROM call ORDER BY id").all().map((entry) => ({ ...entry }));

  it("turns a miss on the prepaid SIM into a callback that tops the first pick; a miss on the main SIM is ignored", async () => {
    const world = await makeWorld();
    try {
      world.callLog = logRow(0, FIRST, D1 + 1000, 3, 2) + logRow(1, SECOND, D1, 3);
      await toReady(world);
      assert.deepEqual(calls(world), [{ session_id: null, e164: SECOND, number_id: 2, direction: "in", started_at: iso(D1), result: "missed_in" }]);
      assert.deepEqual(callbacks(world), [{ number_id: 2, due_at: iso(D1), kind: "missed_in", done_call_id: null }]);
      assert.deepEqual(world.runner.view().ready, { callable: 3, callbacksDue: 1 });
      await world.runner.key({ key: "next" });
      await dialNow(world);
      assert.deepEqual(dialed(world), [SECOND]);
    } finally {
      await dispose(world);
    }
  });

  it("ignores misses older than 14 days: the SIM's log reaches back before the program", async () => {
    const world = await makeWorld();
    try {
      world.callLog = logRow(0, SECOND, START - 15 * 86_400_000, 3) + logRow(1, "+496990009401", START - 400 * 86_400_000, 3);
      await toReady(world);
      assert.deepEqual(calls(world), []);
      assert.deepEqual(callbacks(world), []);
    } finally {
      await dispose(world);
    }
  });

  it("adds the same call-log row only once, even when the log lists it twice", async () => {
    const world = await makeWorld();
    try {
      world.callLog = logRow(0, SECOND, D1, 3) + logRow(1, SECOND, D1, 3);
      await toReady(world);
      assert.equal(calls(world).length, 1);
      assert.equal(callbacks(world).length, 1);
    } finally {
      await dispose(world);
    }
  });

  it("does not add a miss that already has its call row from a live session, though the two clocks differ by seconds", async () => {
    const world = await makeWorld();
    try {
      world.db.prepare("INSERT INTO call (session_id, e164, number_id, company_id, direction, started_at, result) VALUES (NULL, ?, 2, 2, 'in', ?, 'missed_in')").run(SECOND, iso(D1 + 25_000));
      world.db.prepare("INSERT INTO callback (company_id, number_id, due_at, kind) VALUES (2, 2, ?, 'missed_in')").run(iso(D1 + 25_000));
      world.callLog = logRow(0, SECOND, D1, 3);
      await toReady(world);
      assert.equal(calls(world).length, 1);
      assert.equal(callbacks(world).length, 1);
    } finally {
      await dispose(world);
    }
  });

  it("skips a miss the founder already answered or returned, and keeps two misses of one number to a single callback", async () => {
    const world = await makeWorld();
    try {
      world.callLog = logRow(0, FIRST, D1, 3) + logRow(1, FIRST, D1 + 60_000, 2) + logRow(2, SECOND, D1, 3) + logRow(3, SECOND, D1 + 600_000, 3);
      await toReady(world);
      assert.deepEqual(calls(world).map((call) => [(call as { e164: string }).e164, (call as { started_at: string }).started_at]), [[SECOND, iso(D1)], [SECOND, iso(D1 + 600_000)]]);
      assert.equal(callbacks(world).length, 1);
    } finally {
      await dispose(world);
    }
  });

  it("keeps a call from a number on no list as a call row, with no callback; a withheld number too", async () => {
    const world = await makeWorld();
    try {
      world.callLog = logRow(0, "+496990009199", D1, 3) + logRow(1, "", D1 + 1000, 3);
      await toReady(world);
      assert.deepEqual(calls(world), [
        { session_id: null, e164: "+496990009199", number_id: null, direction: "in", started_at: iso(D1), result: "missed_in" },
        { session_id: null, e164: "", number_id: null, direction: "in", started_at: iso(D1 + 1000), result: "missed_in" },
      ]);
      assert.deepEqual(callbacks(world), []);
    } finally {
      await dispose(world);
    }
  });

  it("starts the session when the phone cannot give its call log, and says so on screen", async () => {
    const world = await makeWorld();
    try {
      world.callLogFails = true;
      const begun = await world.runner.begin({ icps: ["Handwerk"], bothSides: false });
      assert.ok("view" in begun);
      assert.equal(begun.view.screen, "briefing");
      assert.equal(world.runner.view().alert, "Missed calls could not be read from the phone: device offline");
      assert.deepEqual(calls(world), []);
    } finally {
      await dispose(world);
    }
  });

  it("a blocked company's missed call is logged but never offered again: the callback is skipped by the rules", async () => {
    const world = await makeWorld();
    try {
      world.db.prepare("UPDATE company SET blocked_at = ?, blocked_reason = 'x' WHERE id = 2").run(iso(START - 1000));
      world.callLog = logRow(0, SECOND, D1, 3);
      await toReady(world);
      assert.deepEqual(world.runner.view().ready, { callable: 1, callbacksDue: 0 });
      await world.runner.key({ key: "next" });
      await dialNow(world);
      assert.deepEqual(dialed(world), [FIRST]);
    } finally {
      await dispose(world);
    }
  });
});

// The opener the screen showed when an outbound call was answered is stored on the call: the report counts the call under it.
describe("runner: the opener stamp", () => {
  const CARD_TIP = "Card opener"; // not OPENER_TIP's name, so the two sources can be told apart
  const PREP: PrepOutput = {
    glance: [], gatekeeper_questions: [],
    reason: "Sie suchen Verstärkung.", opener: { words: "Guten Tag.", tip_name: CARD_TIP }, objections: [],
    gatekeeper: { words: "Bitte durchstellen.", tip_name: CARD_TIP }, talk_track: [], enough_for_track: false, facts_used: [],
  };
  const storePrepRow = (world: World, companyId: number, output: PrepOutput | null): void =>
    void world.db.prepare("INSERT OR REPLACE INTO prep (company_id, input_hash, output, created_at) VALUES (?, 'h', ?, ?)").run(companyId, output === null ? null : JSON.stringify(output), iso(START));
  const stampOf = (world: World, callId: number): string | null => row<{ opener: string | null }>(world.db, `SELECT opener FROM call WHERE id = ${callId}`).opener;

  it("answered with a prep card stores the card's tip name, and only when the call is answered, not while it rings", async () => {
    const world = await makeWorld();
    try {
      storePrepRow(world, 1, PREP);
      const callId = await startHour(world);
      assert.equal(stampOf(world, callId), null);
      await answer(world);
      assert.equal(stampOf(world, callId), CARD_TIP);
    } finally {
      await dispose(world);
    }
  });

  it("answered with a 'no prep' row stores the standard opener's tip name", async () => {
    const world = await makeWorld();
    try {
      storePrepRow(world, 1, null);
      const callId = await startHour(world);
      await answer(world);
      assert.equal(stampOf(world, callId), OPENER_TIP.name);
    } finally {
      await dispose(world);
    }
  });

  it("answered with no prep row stores the standard opener's tip name", async () => {
    const world = await makeWorld();
    try {
      const callId = await startHour(world);
      await answer(world);
      assert.equal(stampOf(world, callId), OPENER_TIP.name);
    } finally {
      await dispose(world);
    }
  });

  it("answered with no prep row and no standard opener stores null", async () => {
    const world = await makeWorld();
    try {
      world.openerFails = true;
      const callId = await startHour(world);
      await answer(world);
      assert.equal(stampOf(world, callId), null);
    } finally {
      await dispose(world);
    }
  });

  it("stores what the screen showed at the moment of the answer: a prep that lands later changes nothing", async () => {
    const world = await makeWorld();
    try {
      const callId = await startHour(world);
      await answer(world);
      storePrepRow(world, 1, PREP);
      assert.equal(world.runner.view().call?.prep?.card?.opener.tip_name, CARD_TIP);
      assert.equal(stampOf(world, callId), OPENER_TIP.name);
    } finally {
      await dispose(world);
    }
  });

  it("stores nothing for a call nobody answered", async () => {
    const world = await makeWorld();
    try {
      storePrepRow(world, 1, PREP);
      const callId = await startHour(world);
      world.clockMs += 25_000;
      await world.runner.tick();
      await showDump(world, "dump-alerting.txt");
      await showDump(world, "dump-idle-local.txt");
      assert.equal(row<{ result: string }>(world.db, `SELECT result FROM call WHERE id = ${callId}`).result, "no_answer");
      assert.equal(stampOf(world, callId), null);
    } finally {
      await dispose(world);
    }
  });

  it("never stamps an inbound call, answered or not, even for a firm with a prep card", async () => {
    const world = await makeWorld();
    try {
      storePrepRow(world, 1, PREP);
      await toReady(world);
      world.dump = ringingIn(FIRST);
      await world.runner.tick();
      world.dump = fixture("dump-active.txt");
      await world.runner.tick();
      assert.equal(world.runner.view().screen, "talking");
      assert.deepEqual(row<{ direction: string; opener: string | null }>(world.db, "SELECT direction, opener FROM call WHERE id = 1"), { direction: "in", opener: null });
    } finally {
      await dispose(world);
    }
  });

  it("keeps the stamp of a call that is already talking when the program restarts", async () => {
    const world = await makeWorld();
    try {
      storePrepRow(world, 1, PREP);
      const callId = await startHour(world);
      await answer(world);
      assert.equal(stampOf(world, callId), CARD_TIP);
      storePrepRow(world, 1, null); // what the screen would show now differs from what it showed at the answer
      const second = world.restart();
      await second.resume();
      assert.equal(second.view().screen, "talking");
      assert.equal(stampOf(world, callId), CARD_TIP);
    } finally {
      await dispose(world);
    }
  });

  it("stamps the card's tip name when the restart finds the ringing call answered meanwhile", async () => {
    const world = await makeWorld();
    try {
      storePrepRow(world, 1, PREP);
      const callId = await startHour(world);
      world.dump = fixture("dump-active.txt"); // answered while the program was down: step() never saw it
      const second = world.restart();
      await second.resume();
      assert.equal(second.view().screen, "talking");
      assert.equal(stampOf(world, callId), CARD_TIP);
    } finally {
      await dispose(world);
    }
  });

  it("stamps the standard opener's tip name on a resumed outbound talking call that has no stamp and no prep card", async () => {
    const world = await makeWorld();
    try {
      const callId = await startHour(world);
      await answer(world);
      world.db.prepare("UPDATE call SET opener = NULL WHERE id = ?").run(callId);
      const second = world.restart();
      await second.resume();
      assert.equal(second.view().screen, "talking");
      assert.equal(stampOf(world, callId), OPENER_TIP.name);
    } finally {
      await dispose(world);
    }
  });

  it("never stamps a resumed inbound talking call, even for a firm with a prep card", async () => {
    const world = await makeWorld();
    try {
      storePrepRow(world, 1, PREP);
      await toReady(world);
      world.dump = ringingIn(FIRST);
      await world.runner.tick();
      world.dump = fixture("dump-active.txt");
      await world.runner.tick();
      assert.equal(world.runner.view().screen, "talking");
      const second = world.restart();
      await second.resume();
      assert.equal(second.view().screen, "talking");
      assert.deepEqual(row<{ direction: string; opener: string | null }>(world.db, "SELECT direction, opener FROM call WHERE id = 1"), { direction: "in", opener: null });
    } finally {
      await dispose(world);
    }
  });
});
