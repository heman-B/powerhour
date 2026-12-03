import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import type { CoachOutput, RoleplaySetup, RoleplayTurn, Tip, WorstOutput } from "../shared/types.ts";
import { runCoach } from "./ai-coach.ts";
import { ChatFailed } from "./claude.ts";
import type { Chat } from "./claude.ts";
import { openDb } from "./db.ts";
import { MAX_SITUATIONS, createRoleplay, endRoleplay, insertRoleplay, roleplaySetup, saveRoleplayTurns } from "./roleplay.ts";
import type { KeptRoleplay } from "./roleplay.ts";

const MODEL = "claude-haiku-5-5";
const NOW = "2026-12-02T09:00:00.000Z";

function insert(db: DatabaseSync, table: string, values: Record<string, SQLInputValue>): number {
  const columns = Object.keys(values);
  return Number(db.prepare(`INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`).run(...Object.values(values)).lastInsertRowid);
}

describe("role-play setup", () => {
  const WORST: WorstOutput = { call_id: 1, moment: "Kein Bedarf.", persona: "A tired owner of a roofing firm.", tip_name: null };

  function reviewed(db: DatabaseSync, startedAt: string, said: string[]): void {
    const callId = insert(db, "call", { e164: "+493023125678", direction: "out", started_at: startedAt, result: "talked" });
    insert(db, "review", { call_id: callId, ai: JSON.stringify({ objections: said.map((text) => ({ said: text, my_answer: "x" })) }), decision: "email", reason: "r" });
  }

  it("refuses with no session", () => {
    assert.deepEqual(roleplaySetup(openDb(":memory:"), "practice"), { refused: "no session yet: start one first" });
  });

  it("practice: a generic persona with the objections heard, newest conversation first, no repeats", () => {
    const db = openDb(":memory:");
    const session = insert(db, "session", { started_at: NOW, icps: "[]", both_sides: 0, state: "{}" });
    reviewed(db, "2026-12-01T09:00:00.000Z", ["Zu teuer.", "Kein Interesse."]);
    reviewed(db, "2026-12-02T08:00:00.000Z", ["Schicken Sie eine Mail.", "zu  TEUER."]);
    assert.deepEqual(roleplaySetup(db, "practice"), {
      key: `${session}:practice`,
      sessionId: session,
      setup: { mode: "practice", persona: "", situations: ["Schicken Sie eine Mail.", "zu  TEUER.", "Kein Interesse."], moment: null, real: null },
    });
  });

  it("practice: caps the situations", () => {
    const db = openDb(":memory:");
    insert(db, "session", { started_at: NOW, icps: "[]", both_sides: 0, state: "{}" });
    reviewed(db, NOW, Array.from({ length: MAX_SITUATIONS + 5 }, (_, index) => `Einwand ${index}`));
    const answer = roleplaySetup(db, "practice");
    assert.ok("setup" in answer);
    assert.equal(answer.setup.situations.length, MAX_SITUATIONS);
    assert.equal(answer.setup.situations[0], "Einwand 0");
  });

  it("replay: refused until the worst moment is picked, then the persona, moment and real call of the newest session", () => {
    const db = openDb(":memory:");
    const mic = [{ start: 0, end: 2, text: "Kein Bedarf." }];
    const callId = insert(db, "call", { e164: "+493023125678", direction: "out", started_at: NOW, result: "talked", transcript_mic: JSON.stringify(mic), transcript_note: "[]" });
    const worst = { ...WORST, call_id: callId };
    insert(db, "session", { started_at: "2026-12-01T09:00:00.000Z", icps: "[]", both_sides: 0, state: "{}", worst: JSON.stringify({ ...worst, moment: "Gestern." }) });
    const session = insert(db, "session", { started_at: NOW, icps: "[]", both_sides: 0, state: "{}" });
    assert.match((roleplaySetup(db, "replay") as { refused: string }).refused, /replay is not ready/);
    db.prepare("UPDATE session SET worst = ? WHERE id = ?").run(JSON.stringify(worst), session);
    assert.deepEqual(roleplaySetup(db, "replay"), {
      key: `${session}:replay`,
      sessionId: session,
      setup: { mode: "replay", persona: WORST.persona, situations: [], moment: WORST.moment, real: { mic, note: [], other: null } },
    });
  });

  it("replay: throws when the worst moment's call has no transcript, since the worst job only picks transcribed calls", () => {
    const db = openDb(":memory:");
    const callId = insert(db, "call", { e164: "+493023125678", direction: "out", started_at: NOW, result: "talked" });
    insert(db, "session", { started_at: NOW, icps: "[]", both_sides: 0, state: "{}", worst: JSON.stringify({ ...WORST, call_id: callId }) });
    assert.throws(() => roleplaySetup(db, "replay"), new RegExp(`call ${callId} has no transcript`));
  });
});

const PRACTICE: RoleplaySetup = { mode: "practice", persona: "", situations: ["Kein Bedarf."], moment: null, real: null };
const REPLAY: RoleplaySetup = { mode: "replay", persona: "A roofer.", situations: [], moment: "Zu teuer.", real: { mic: [], note: [], other: null } };
const COACHING: CoachOutput = { went_well: [{ line: "Ruhig geblieben", tip_name: null }], fix: [{ line: "Frage stellen", tip_name: "Permission opener" }], verdict: null };

interface KeptRow {
  id: number;
  sessionId: number;
  startedAt: string;
  setup: RoleplaySetup;
  turns: RoleplayTurn[];
  coaching: CoachOutput | null;
  endedAt: string | null;
}

// The store dependencies of createRoleplay as plain arrays, for the flow tests.
function fakeStore(clock: { now: string }) {
  const rows: KeptRow[] = [];
  const rowOf = (id: number): KeptRow => {
    const row = rows.find((candidate) => candidate.id === id);
    assert.ok(row !== undefined, `no kept row ${id}`);
    return row;
  };
  return {
    rows,
    deps: {
      insert: (kept: KeptRoleplay): number => {
        rows.push({ ...kept, id: rows.length + 1, turns: [...kept.turns], coaching: null, endedAt: null });
        return rows.length;
      },
      saveTurns: (id: number, turns: RoleplayTurn[]): void => void (rowOf(id).turns = [...turns]),
      finish: (id: number, coaching: CoachOutput, endedAt: string): void => {
        rowOf(id).coaching = coaching;
        rowOf(id).endedAt = endedAt;
      },
      now: (): string => clock.now,
    },
  };
}

function roleplayWorld(options: { refuse?: boolean; coachFails?: boolean } = {}) {
  const opened: { setup: RoleplaySetup; chat: Chat; closed: boolean; said: string[] }[] = [];
  const coached: { setup: RoleplaySetup; turns: RoleplayTurn[] }[] = [];
  const clock = { now: "2026-12-02T09:00:00.000Z" };
  const store = fakeStore(clock);
  let key = "1:practice";
  let coachFails = options.coachFails === true;
  const roleplay = createRoleplay({
    ...store.deps,
    setupFor: (mode) => (options.refuse === true ? { refused: "no session yet" } : { key, sessionId: Number.parseInt(key), setup: mode === "practice" ? PRACTICE : REPLAY }),
    open: (forSetup) => {
      const entry = { setup: forSetup, closed: false, said: [] as string[], chat: undefined as unknown as Chat };
      entry.chat = {
        reply: async (text, onText) => {
          entry.said.push(text);
          onText("Antwort");
          return `Antwort ${entry.said.length}`;
        },
        close: () => void (entry.closed = true),
      };
      opened.push(entry);
      return entry.chat;
    },
    coach: async (forSetup, turns) => {
      coached.push({ setup: forSetup, turns: [...turns] });
      if (coachFails) throw new Error("claude is down");
      return COACHING;
    },
  });
  return { roleplay, opened, coached, rows: store.rows, setClock: (next: string) => void (clock.now = next), setKey: (next: string) => void (key = next), fixCoach: () => void (coachFails = false) };
}

describe("role-play", () => {
  it("opens one chat with the setup and goes on with it while the session and mode stay", async () => {
    const world = roleplayWorld();
    const heard: string[] = [];
    assert.deepEqual(await world.roleplay.turn("practice", "Guten Tag", (text) => heard.push(text)), { reply: "Antwort 1" });
    assert.deepEqual(await world.roleplay.turn("practice", "Worum geht's?", () => undefined), { reply: "Antwort 2" });
    assert.equal(world.opened.length, 1);
    assert.deepEqual(world.opened[0]?.setup, PRACTICE);
    assert.deepEqual(world.opened[0]?.said, ["Guten Tag", "Worum geht's?"]);
    assert.deepEqual(heard, ["Antwort"]);
  });

  it("closes the chat and opens a new one when the session or the mode changes", async () => {
    const world = roleplayWorld();
    await world.roleplay.turn("practice", "Eins", () => undefined);
    world.setKey("1:replay");
    await world.roleplay.turn("replay", "Zwei", () => undefined);
    assert.equal(world.opened.length, 2);
    assert.equal(world.opened[0]?.closed, true);
    assert.deepEqual(world.opened[1]?.setup, REPLAY);
    world.setKey("2:practice");
    await world.roleplay.turn("practice", "Drei", () => undefined);
    assert.equal(world.opened.length, 3);
    assert.equal(world.opened[1]?.closed, true);
  });

  it("passes on a refusal and opens nothing", async () => {
    const world = roleplayWorld({ refuse: true });
    assert.deepEqual(await world.roleplay.turn("practice", "Hallo", () => undefined), { refused: "no session yet" });
    assert.deepEqual(await world.roleplay.end("practice"), { refused: "no session yet" });
    assert.equal(world.opened.length, 0);
  });

  it("ends with the coaching for everything said, closes the chat and starts afresh after", async () => {
    const world = roleplayWorld();
    await world.roleplay.turn("practice", "Eins", () => undefined);
    await world.roleplay.turn("practice", "Zwei", () => undefined);
    assert.deepEqual(await world.roleplay.end("practice"), { coaching: COACHING });
    assert.deepEqual(world.coached, [{
      setup: PRACTICE,
      turns: [{ speaker: "me", text: "Eins" }, { speaker: "them", text: "Antwort 1" }, { speaker: "me", text: "Zwei" }, { speaker: "them", text: "Antwort 2" }],
    }]);
    assert.equal(world.opened[0]?.closed, true);
    await world.roleplay.turn("practice", "Neu", () => undefined);
    assert.equal(world.opened.length, 2);
    assert.deepEqual(await world.roleplay.end("practice"), { coaching: COACHING });
    assert.deepEqual(world.coached[1]?.turns.map((turn) => turn.text), ["Neu", "Antwort 1"]);
  });

  it("refuses to end a role-play that is not running or where nobody spoke", async () => {
    const world = roleplayWorld();
    assert.deepEqual(await world.roleplay.end("practice"), { refused: "no role-play is running" });
    await world.roleplay.turn("practice", "x", () => undefined);
    world.setKey("1:replay");
    assert.deepEqual(await world.roleplay.end("replay"), { refused: "no role-play is running" });
    assert.deepEqual(world.coached, []);
  });

  it("keeps what was said when the coaching fails, so it can be asked for again", async () => {
    const world = roleplayWorld({ coachFails: true });
    await world.roleplay.turn("practice", "Eins", () => undefined);
    await assert.rejects(world.roleplay.end("practice"), /claude is down/);
    assert.equal(world.opened[0]?.closed, false);
    world.fixCoach();
    assert.deepEqual(await world.roleplay.end("practice"), { coaching: COACHING });
    assert.equal(world.coached[1]?.turns.length, 2);
  });

  it("a reply that fails records nothing and leaves the role-play running", async () => {
    let fail = true;
    const roleplay = createRoleplay({
      ...fakeStore({ now: NOW }).deps,
      setupFor: () => ({ key: "1:practice", sessionId: 1, setup: PRACTICE }),
      open: () => ({
        reply: async (text) => {
          if (fail) throw new ChatFailed("claude exited with 1");
          return `ok ${text}`;
        },
        close: () => undefined,
      }),
      coach: async (_setup, turns) => ({ went_well: turns.map((turn) => ({ line: turn.text, tip_name: null })), fix: [], verdict: null }),
    });
    await assert.rejects(roleplay.turn("practice", "Eins", () => undefined), ChatFailed);
    fail = false;
    await roleplay.turn("practice", "Zwei", () => undefined);
    assert.deepEqual(await roleplay.end("practice"), { coaching: { went_well: [{ line: "Zwei", tip_name: null }, { line: "ok Zwei", tip_name: null }], fix: [], verdict: null } });
  });

  it("coaching names only tips from the list it was given: an unknown name becomes no tip, the line stays", async () => {
    const tips: Tip[] = [{ file: "openers.md", name: "Permission opener", score: 3.4, text: "- **How it works:** Ask first." }];
    const ask = async (): Promise<unknown> => ({
      went_well: [{ line: "Ruhig", tip_name: "Permission opener" }],
      fix: [{ line: "Frage", tip_name: "Invented trick" }],
    });
    const roleplay = createRoleplay({
      ...fakeStore({ now: NOW }).deps,
      setupFor: () => ({ key: "1:practice", sessionId: 1, setup: PRACTICE }),
      open: () => ({ reply: async () => "Ja?", close: () => undefined }),
      coach: (setup, turns) => runCoach(ask, MODEL, setup, turns, tips, "# The founder"),
    });
    await roleplay.turn("practice", "Guten Tag", () => undefined);
    assert.deepEqual(await roleplay.end("practice"), {
      coaching: { went_well: [{ line: "Ruhig", tip_name: "Permission opener" }], fix: [{ line: "Frage", tip_name: null }], verdict: null },
    });
  });
});

const FIRST_TURN_AT = "2026-12-02T09:00:00.000Z";
const SECOND_TURN_AT = "2026-12-02T09:03:00.000Z";
const END_AT = "2026-12-02T09:05:00.000Z";

describe("role-play kept", () => {
  it("the first answered turn inserts one row: session, mode, clock, setup, both turns, nothing ended", async () => {
    const world = roleplayWorld();
    world.setClock(FIRST_TURN_AT);
    await world.roleplay.turn("practice", "Eins", () => undefined);
    assert.deepEqual(world.rows, [{
      id: 1,
      sessionId: 1,
      startedAt: FIRST_TURN_AT,
      setup: PRACTICE,
      turns: [{ speaker: "me", text: "Eins" }, { speaker: "them", text: "Antwort 1" }],
      coaching: null,
      endedAt: null,
    }]);
  });

  it("a second answered turn rewrites the turns of the same row, the start stays", async () => {
    const world = roleplayWorld();
    world.setClock(FIRST_TURN_AT);
    await world.roleplay.turn("practice", "Eins", () => undefined);
    world.setClock(SECOND_TURN_AT);
    await world.roleplay.turn("practice", "Zwei", () => undefined);
    assert.equal(world.rows.length, 1);
    assert.deepEqual(world.rows[0]?.turns.map((turn) => turn.text), ["Eins", "Antwort 1", "Zwei", "Antwort 2"]);
    assert.equal(world.rows[0]?.startedAt, FIRST_TURN_AT);
  });

  it("a first reply that fails leaves no row, and the next success keeps only its own pair", async () => {
    const store = fakeStore({ now: FIRST_TURN_AT });
    let fail = true;
    const roleplay = createRoleplay({
      ...store.deps,
      setupFor: () => ({ key: "1:practice", sessionId: 1, setup: PRACTICE }),
      open: () => ({
        reply: async (text) => {
          if (fail) throw new ChatFailed("claude exited with 1");
          return `ok ${text}`;
        },
        close: () => undefined,
      }),
      coach: async () => COACHING,
    });
    await assert.rejects(roleplay.turn("practice", "Eins", () => undefined), ChatFailed);
    assert.equal(store.rows.length, 0);
    fail = false;
    await roleplay.turn("practice", "Zwei", () => undefined);
    assert.deepEqual(store.rows.map((row) => row.turns), [[{ speaker: "me", text: "Zwei" }, { speaker: "them", text: "ok Zwei" }]]);
  });

  it("a reply that fails after the row exists changes nothing in it", async () => {
    const store = fakeStore({ now: FIRST_TURN_AT });
    let fail = false;
    const roleplay = createRoleplay({
      ...store.deps,
      setupFor: () => ({ key: "1:practice", sessionId: 1, setup: PRACTICE }),
      open: () => ({
        reply: async (text) => {
          if (fail) throw new ChatFailed("claude exited with 1");
          return `ok ${text}`;
        },
        close: () => undefined,
      }),
      coach: async () => COACHING,
    });
    await roleplay.turn("practice", "Eins", () => undefined);
    fail = true;
    await assert.rejects(roleplay.turn("practice", "Zwei", () => undefined), ChatFailed);
    assert.equal(store.rows.length, 1);
    assert.deepEqual(store.rows[0]?.turns.map((turn) => turn.text), ["Eins", "ok Eins"]);
  });

  it("a row that could not be written is inserted by the next answered turn, with everything said", async () => {
    const store = fakeStore({ now: FIRST_TURN_AT });
    let insertFails = true;
    const roleplay = createRoleplay({
      ...store.deps,
      insert: (kept) => {
        if (insertFails) throw new Error("disk full");
        return store.deps.insert(kept);
      },
      setupFor: () => ({ key: "1:practice", sessionId: 1, setup: PRACTICE }),
      open: () => ({ reply: async (text) => `ok ${text}`, close: () => undefined }),
      coach: async () => COACHING,
    });
    await assert.rejects(roleplay.turn("practice", "Eins", () => undefined), /disk full/);
    insertFails = false;
    await roleplay.turn("practice", "Zwei", () => undefined);
    assert.deepEqual(store.rows.map((row) => row.turns.map((turn) => turn.text)), [["Eins", "ok Eins", "Zwei", "ok Zwei"]]);
  });

  it("ending writes the coaching and the clock into the row; a coaching that throws writes neither, the retry does", async () => {
    const world = roleplayWorld({ coachFails: true });
    world.setClock(FIRST_TURN_AT);
    await world.roleplay.turn("practice", "Eins", () => undefined);
    world.setClock(END_AT);
    await assert.rejects(world.roleplay.end("practice"), /claude is down/);
    assert.equal(world.rows[0]?.coaching, null);
    assert.equal(world.rows[0]?.endedAt, null);
    world.fixCoach();
    await world.roleplay.end("practice");
    assert.equal(world.rows.length, 1);
    assert.deepEqual(world.rows[0]?.coaching, COACHING);
    assert.equal(world.rows[0]?.endedAt, END_AT);
  });

  it("another mode or session starts its own row and leaves the old one as it was, never ended", async () => {
    const world = roleplayWorld();
    await world.roleplay.turn("practice", "Eins", () => undefined);
    world.setKey("1:replay");
    await world.roleplay.turn("replay", "Zwei", () => undefined);
    world.setKey("2:practice");
    await world.roleplay.turn("practice", "Drei", () => undefined);
    assert.deepEqual(world.rows.map((row) => [row.id, row.sessionId, row.setup.mode, row.endedAt]), [[1, 1, "practice", null], [2, 1, "replay", null], [3, 2, "practice", null]]);
    assert.deepEqual(world.rows.map((row) => row.turns.map((turn) => turn.text)), [["Eins", "Antwort 1"], ["Zwei", "Antwort 1"], ["Drei", "Antwort 1"]]);
  });

  it("insert, save and end round-trip through the real table", () => {
    const db = openDb(":memory:");
    const session = insert(db, "session", { started_at: NOW, icps: "[]", both_sides: 0, state: "{}" });
    const turns: RoleplayTurn[] = [{ speaker: "me", text: "Guten Tag" }, { speaker: "them", text: "Ja? Wer ist da?" }];
    const id = insertRoleplay(db, { sessionId: session, startedAt: FIRST_TURN_AT, setup: REPLAY, turns });
    const row = () => db.prepare("SELECT * FROM roleplay WHERE id = ?").get(id) as Record<string, string | number | null>;
    assert.deepEqual({ ...row() }, {
      id, session_id: session, mode: "replay", started_at: FIRST_TURN_AT, ended_at: null, setup: JSON.stringify(REPLAY), turns: JSON.stringify(turns), coaching: null,
    });
    const longer = [...turns, { speaker: "me", text: "Zu teuer?" }, { speaker: "them", text: "Ja." }] satisfies RoleplayTurn[];
    saveRoleplayTurns(db, id, longer);
    assert.deepEqual(JSON.parse(String(row().turns)), longer);
    endRoleplay(db, id, COACHING, END_AT);
    assert.deepEqual(JSON.parse(String(row().coaching)), COACHING);
    assert.equal(row().ended_at, END_AT);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM roleplay").get() as { n: number }).n, 1);
  });
});
