import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import type { CallRow, CompanyRow, IcpFilter, NumberRow } from "../shared/types.ts";
import { openDb } from "./db.ts";
import { createIcp, deleteIcp } from "./icp.ts";
import {
  callCard, closeCall, dropUnansweredCall, reviewCard, icpFirmCounts, icpNames, icpReadiness, loadPickData, openOutboundCall, readySummary, selectAll, selectOne, sessionIcpOf, sessionStats,
  stampDialStart,
} from "./picks.ts";

// Wednesday 2 Dec 2026, 10:00 Berlin: a business day, early daypart.
const NOW = "2026-12-02T09:00:00.000Z";

// An ICP is a filter: no lists and no bounds = it matches every firm.
const ANY: IcpFilter = { employeesMin: null, employeesMax: null, industries: [], states: [], cities: [], countries: [] };
const icp = (db: DatabaseSync, name: string, over: Partial<IcpFilter> = {}, excluded: number[] = []): void =>
  void createIcp(db, { name, filter: { ...ANY, ...over }, excluded, moveHere: [] }, NOW);

// The ICP every test needs: "Handwerk", matching every firm.
function dbWithHandwerk(): DatabaseSync {
  const db = openDb(":memory:");
  icp(db, "Handwerk");
  return db;
}

function insert(db: DatabaseSync, table: string, values: Record<string, SQLInputValue>): number {
  const columns = Object.keys(values);
  const result = db.prepare(`INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`).run(...Object.values(values));
  return Number(result.lastInsertRowid);
}

const company = (db: DatabaseSync, over: Record<string, SQLInputValue> = {}): number =>
  insert(db, "company", { name: "Firma Eins", city: "Chemnitz", import_order: 1, ...over });
const person = (db: DatabaseSync, companyId: number, over: Record<string, SQLInputValue> = {}): number =>
  insert(db, "person", { company_id: companyId, name: "Anna Weber", ...over });
const phone = (db: DatabaseSync, companyId: number, over: Record<string, SQLInputValue> = {}): number =>
  insert(db, "number", { company_id: companyId, e164: "+493023125678", kind: "direct", ...over });
const session = (db: DatabaseSync): number => insert(db, "session", { started_at: NOW, icps: '["Handwerk"]', both_sides: 0, state: "{}" });
const finishedCall = (db: DatabaseSync, over: Record<string, SQLInputValue>): number =>
  insert(db, "call", { e164: "+493023125678", direction: "out", started_at: "2026-11-20T09:00:00.000Z", result: "no_answer", ...over });

function oneNumber(db: DatabaseSync, id: number): NumberRow {
  const row = selectOne<NumberRow>(db, "SELECT * FROM number WHERE id = ?", id);
  assert.ok(row !== undefined);
  return row;
}

function oneCall(db: DatabaseSync, id: number): CallRow {
  const row = selectOne<CallRow>(db, "SELECT * FROM call WHERE id = ?", id);
  assert.ok(row !== undefined);
  return row;
}

describe("loadPickData", () => {
  it("loads the companies, people and numbers of the firms the chosen ICPs match only, and every call and callback", () => {
    const db = openDb(":memory:");
    icp(db, "Handwerk", { cities: ["Chemnitz"] });
    const chosen = company(db);
    const other = company(db, { name: "Andere", city: "Dresden", import_order: 2 });
    const chosenPerson = person(db, chosen);
    person(db, other, { name: "Fremd" });
    const chosenNumber = phone(db, chosen, { person_id: chosenPerson });
    phone(db, other, { e164: "+496990009001" });
    const call = finishedCall(db, { company_id: other, session_id: null });
    insert(db, "callback", { company_id: chosen, number_id: chosenNumber, due_at: NOW, kind: "agreed" });
    insert(db, "callback", { company_id: chosen, number_id: chosenNumber, due_at: NOW, kind: "agreed", done_call_id: call });

    const data = loadPickData(db, 7, ["Handwerk"]);
    assert.equal(data.sessionId, 7);
    assert.deepEqual(data.icps, ["Handwerk"]);
    assert.deepEqual(data.icpOf, { [chosen]: "Handwerk" });
    assert.deepEqual(data.companies.map((row) => row.id), [chosen]);
    assert.deepEqual(data.people.map((row) => row.name), ["Anna Weber"]);
    assert.deepEqual(data.numbers.map((row) => row.id), [chosenNumber]);
    assert.deepEqual(data.calls.map((row) => row.id), [call]); // a dial to another ICP still counts toward the day's cap
    assert.equal(data.callbacks.length, 2);
    assert.deepEqual(data.callingHours, {});
  });

  it("keeps the order of the chosen ICPs and loads nothing for an empty choice", () => {
    const db = dbWithHandwerk();
    icp(db, "B");
    company(db);
    assert.deepEqual(loadPickData(db, 1, ["B", "Handwerk"]).icps, ["B", "Handwerk"]);
    assert.deepEqual(loadPickData(db, 1, []).companies, []);
    assert.deepEqual(loadPickData(db, 1, []).icpOf, {});
  });

  it("gives a firm two chosen ICPs match to the first of them in the chosen order, and loads it once", () => {
    const db = openDb(":memory:");
    icp(db, "Chemnitz", { cities: ["Chemnitz"] });
    icp(db, "Alle");
    const firm = company(db);
    const dresden = company(db, { name: "Zwei", city: "Dresden", import_order: 2 });
    const chemnitzFirst = loadPickData(db, 1, ["Chemnitz", "Alle"]);
    assert.deepEqual(chemnitzFirst.icpOf, { [firm]: "Chemnitz", [dresden]: "Alle" });
    assert.deepEqual(chemnitzFirst.companies.map((row) => row.id), [firm, dresden]);
    assert.deepEqual(loadPickData(db, 1, ["Alle", "Chemnitz"]).icpOf, { [firm]: "Alle", [dresden]: "Alle" });
  });

  it("loads no firm that none of the chosen ICPs matches, with its people and numbers", () => {
    const db = openDb(":memory:");
    icp(db, "Chemnitz", { cities: ["Chemnitz"] });
    const outside = company(db, { city: "Dresden" });
    person(db, outside);
    phone(db, outside);
    const data = loadPickData(db, 1, ["Chemnitz"]);
    assert.deepEqual([data.companies, data.people, data.numbers, data.icpOf], [[], [], [], {}]);
  });

  it("fails loudly for an ICP that is not stored", () => {
    assert.throws(() => loadPickData(dbWithHandwerk(), 1, ["Handwerk", "Anwalt"]), /ICP "Anwalt" not found/);
  });
});

describe("ready counts", () => {
  it("lists every stored ICP with its filter, the number of targets callable now, and the matching firms of unknown size", () => {
    const db = openDb(":memory:");
    const filters = { Anwalt: { cities: ["Leipzig"] }, Handwerk: { cities: ["Chemnitz"] }, Steuerberater: { cities: ["Dresden"] } };
    for (const [name, over] of Object.entries(filters)) icp(db, name, over);
    const handwerk = company(db);
    phone(db, handwerk);
    const steuer = company(db, { name: "Zwei", city: "Dresden", import_order: 2, blocked_at: "2026-11-01T10:00:00.000Z" });
    phone(db, steuer, { e164: "+496990009002" });
    const leer = company(db, { name: "Drei", city: "Leipzig", import_order: 3, employees_min: 5, employees_max: 9 });
    phone(db, leer, { e164: "+496990009003", dead: 1 });
    assert.deepEqual(icpNames(db), ["Anwalt", "Handwerk", "Steuerberater"]);
    assert.deepEqual(icpReadiness(db, NOW), [
      { name: "Anwalt", filter: { ...ANY, cities: ["Leipzig"] }, firms: 1, ready: 0, unknownSize: 0, leftOut: [] },
      { name: "Handwerk", filter: { ...ANY, cities: ["Chemnitz"] }, firms: 1, ready: 1, unknownSize: 1, leftOut: [] },
      { name: "Steuerberater", filter: { ...ANY, cities: ["Dresden"] }, firms: 1, ready: 0, unknownSize: 1, leftOut: [] },
    ]);
  });

  it("counts unknown size among the matching firms only, not among all firms", () => {
    const db = dbWithHandwerk();
    icp(db, "Gross", { employeesMin: 100 });
    phone(db, company(db, { employees_min: 150, employees_max: 150 }));
    phone(db, company(db, { name: "Zwei", import_order: 2 }), { e164: "+496990009002" });
    phone(db, company(db, { name: "Drei", import_order: 3, employees_min: 5, employees_max: 9 }), { e164: "+496990009003" });
    assert.deepEqual(icpReadiness(db, NOW).map((entry) => [entry.name, entry.unknownSize]), [["Gross", 1], ["Handwerk", 1]]);
  });

  it("counts nothing outside calling hours", () => {
    const db = dbWithHandwerk();
    phone(db, company(db));
    assert.deepEqual(icpReadiness(db, "2026-12-02T06:00:00.000Z").map((entry) => [entry.name, entry.ready]), [["Handwerk", 0]]);
  });

  it("counts for each stored ICP the firms it matches, an ICP matching none included", () => {
    const db = dbWithHandwerk();
    icp(db, "Leipzig", { cities: ["Leipzig"] });
    company(db);
    company(db, { name: "Zwei", import_order: 2 });
    assert.deepEqual(icpFirmCounts(db), [{ name: "Handwerk", firms: 2 }, { name: "Leipzig", firms: 0 }]);
  });

  // "Erste" leaves its firm to "Zweite", which takes it; the second firm stays with "Erste".
  function twoIcpsOneLeftOut(): { db: DatabaseSync; leftFirm: number; keptFirm: number } {
    const db = openDb(":memory:");
    const leftFirm = company(db, { name: "Abgegeben", city: "Dresden" });
    const keptFirm = company(db, { name: "Behalten", city: "Chemnitz", import_order: 2 });
    icp(db, "Erste", {}, [leftFirm]);
    icp(db, "Zweite", { cities: ["Dresden"] });
    return { db, leftFirm, keptFirm };
  }

  it("counts a left-out firm for the ICP that took it, not for the one that left it out", () => {
    const { db } = twoIcpsOneLeftOut();
    assert.deepEqual(icpFirmCounts(db), [{ name: "Erste", firms: 1 }, { name: "Zweite", firms: 1 }]);
    assert.deepEqual(icpReadiness(db, NOW).map((entry) => [entry.name, entry.firms]), [["Erste", 1], ["Zweite", 1]]);
  });

  it("lists on the ICP that left a firm out that firm with its name and city, and nothing on the one that took it", () => {
    const { db, leftFirm } = twoIcpsOneLeftOut();
    const answer = icpReadiness(db, NOW);
    assert.deepEqual(answer[0]?.leftOut, [{ id: leftFirm, name: "Abgegeben", city: "Dresden" }]);
    assert.deepEqual(answer[1]?.leftOut, []);
  });

  it("hands a left-out firm back once the ICP that took it is deleted: leftOut empty, the firm counted again", () => {
    const { db, leftFirm } = twoIcpsOneLeftOut();
    assert.equal(deleteIcp(db, "Zweite"), "deleted");
    const [only] = icpReadiness(db, NOW);
    assert.deepEqual(only?.leftOut, []);
    assert.equal(only?.firms, 2);
    assert.deepEqual(icpFirmCounts(db), [{ name: "Erste", firms: 2 }]);
    assert.equal(loadPickData(db, 0, ["Erste"]).icpOf[leftFirm], "Erste");
  });

  it("sorts leftOut by name, a firm without a name last", () => {
    const db = openDb(":memory:");
    const zeta = company(db, { name: "Zeta" });
    const nameless = company(db, { name: null, import_order: 2 });
    const alpha = company(db, { name: "Alpha", import_order: 3 });
    icp(db, "Erste", {}, [zeta, nameless, alpha]);
    icp(db, "Zweite");
    assert.deepEqual(icpReadiness(db, NOW)[0]?.leftOut.map((firm) => firm.id), [alpha, zeta, nameless]);
  });

  it("splits the ready screen's numbers into callable and the callbacks among them", () => {
    const db = dbWithHandwerk();
    const first = company(db);
    const firstNumber = phone(db, first);
    const second = company(db, { name: "Zwei", import_order: 2 });
    phone(db, second, { e164: "+496990009002" });
    assert.deepEqual(readySummary(db, 1, ["Handwerk"], NOW), { callable: 2, callbacksDue: 0 });
    insert(db, "callback", { company_id: first, number_id: firstNumber, due_at: "2026-12-02T08:00:00.000Z", kind: "agreed" });
    insert(db, "callback", { company_id: first, number_id: firstNumber, due_at: "2026-12-02T12:00:00.000Z", kind: "agreed" }); // not due yet
    assert.deepEqual(readySummary(db, 1, ["Handwerk"], NOW), { callable: 3, callbacksDue: 1 });
  });
});

describe("sessionIcpOf", () => {
  const firmRow = (db: DatabaseSync): CompanyRow => {
    const row = selectOne<CompanyRow>(db, "SELECT * FROM company WHERE id = ?", company(db));
    assert.ok(row !== undefined);
    return row;
  };

  it("skips a session ICP that was deleted since, and takes the next one that matches", () => {
    const db = dbWithHandwerk();
    const sessionId = insert(db, "session", { started_at: NOW, icps: '["Gone","Handwerk"]', both_sides: 0, state: "{}" });
    assert.equal(sessionIcpOf(db, sessionId, firmRow(db)), "Handwerk");
  });

  it("leaves a firm to the ICP that took it when the session runs the ICP that left it out alone", () => {
    const db = openDb(":memory:");
    const left = company(db);
    icp(db, "Erste", {}, [left]);
    icp(db, "Zweite");
    const sessionId = insert(db, "session", { started_at: NOW, icps: '["Erste"]', both_sides: 0, state: "{}" });
    const row = selectOne<CompanyRow>(db, "SELECT * FROM company WHERE id = ?", left);
    assert.ok(row !== undefined);
    assert.equal(sessionIcpOf(db, sessionId, row), null);
    assert.deepEqual(loadPickData(db, sessionId, ["Erste"]).companies, []);
  });

  it("fails loudly for a session that does not exist", () => {
    const db = dbWithHandwerk();
    assert.throws(() => sessionIcpOf(db, 99, firmRow(db)), /session 99 not found/);
  });
});

describe("sessionStats", () => {
  it("counts this session's outbound dials and its conversations", () => {
    const db = dbWithHandwerk();
    const mine = session(db);
    const other = session(db);
    finishedCall(db, { session_id: mine, result: "talked" });
    finishedCall(db, { session_id: mine, result: "busy" });
    finishedCall(db, { session_id: mine, result: "talked", direction: "in" });
    finishedCall(db, { session_id: other, result: "talked" });
    assert.deepEqual(sessionStats(db, mine), { dials: 2, conversations: 1 });
    assert.deepEqual(sessionStats(db, 99), { dials: 0, conversations: 0 });
  });
});

describe("openOutboundCall", () => {
  const MIDDAY_WEDNESDAY = "2026-12-02T11:30:00.000Z"; // 12:30 Berlin

  it("writes an outbound row with the number, company, person, ICP, weekday and daypart that rules 4-6 read", () => {
    const db = dbWithHandwerk();
    const sessionId = session(db);
    const companyId = company(db);
    const personId = person(db, companyId);
    const numberId = phone(db, companyId, { person_id: personId });
    const call = openOutboundCall(db, sessionId, { kind: "call", numberId, personId, reason: "new" }, MIDDAY_WEDNESDAY);
    assert.deepEqual(
      [call.direction, call.session_id, call.e164, call.number_id, call.company_id, call.person_id, call.icp, call.started_at, call.daypart, call.weekday, call.result],
      ["out", sessionId, "+493023125678", numberId, companyId, personId, "Handwerk", MIDDAY_WEDNESDAY, "midday", 3, null],
    );
  });

  it("writes the first ICP of the session, in its order, that matches the firm: two overlapping ICPs name the firm once", () => {
    const db = dbWithHandwerk();
    icp(db, "Chemnitz", { cities: ["Chemnitz"] });
    const companyId = company(db);
    const numberId = phone(db, companyId);
    const target = { kind: "call", numberId, personId: null, reason: "new" } as const;
    const sessionWith = (names: string[]): number => insert(db, "session", { started_at: NOW, icps: JSON.stringify(names), both_sides: 0, state: "{}" });
    assert.equal(openOutboundCall(db, sessionWith(["Chemnitz", "Handwerk"]), target, NOW).icp, "Chemnitz");
    assert.equal(openOutboundCall(db, sessionWith(["Handwerk", "Chemnitz"]), target, NOW).icp, "Handwerk");
  });

  it("writes no ICP when none of the session's ICPs matches the firm any more (the filter was edited after the pick)", () => {
    const db = dbWithHandwerk();
    const numberId = phone(db, company(db, { city: "Dresden" }));
    icp(db, "Leipzig", { cities: ["Leipzig"] });
    const sessionId = insert(db, "session", { started_at: NOW, icps: '["Leipzig"]', both_sides: 0, state: "{}" });
    assert.equal(openOutboundCall(db, sessionId, { kind: "call", numberId, personId: null, reason: "new" }, NOW).icp, null);
  });

  it("writes weekday and daypart in Berlin time across the date line (23:30 UTC is already Thursday)", () => {
    const db = dbWithHandwerk();
    const companyId = company(db);
    const numberId = phone(db, companyId);
    const call = openOutboundCall(db, session(db), { kind: "call", numberId, personId: null, reason: "new" }, "2026-12-02T23:30:00.000Z");
    assert.deepEqual([call.person_id, call.weekday, call.daypart], [null, 4, "early"]);
  });

  it("marks the oldest open callback of that number and kind done by a callback dial, and no other", () => {
    const db = dbWithHandwerk();
    const companyId = company(db);
    const numberId = phone(db, companyId);
    const sessionId = session(db);
    const callbackOf = (kind: string, due: string): number => insert(db, "callback", { company_id: companyId, number_id: numberId, due_at: due, kind });
    const later = callbackOf("agreed", "2026-12-02T10:00:00.000Z");
    const earlier = callbackOf("agreed", "2026-12-02T08:00:00.000Z");
    const missed = callbackOf("missed_in", "2026-12-01T08:00:00.000Z");
    const doneOf = (id: number): number | null => selectOne<{ done_call_id: number | null }>(db, "SELECT done_call_id FROM callback WHERE id = ?", id)?.done_call_id ?? null;

    const callbackDial = openOutboundCall(db, sessionId, { kind: "call", numberId, personId: null, reason: "callback" }, NOW);
    assert.deepEqual([doneOf(earlier), doneOf(later), doneOf(missed)], [callbackDial.id, null, null]);
    const missedDial = openOutboundCall(db, sessionId, { kind: "call", numberId, personId: null, reason: "missed_in" }, NOW);
    assert.deepEqual([doneOf(later), doneOf(missed)], [null, missedDial.id]);
    openOutboundCall(db, sessionId, { kind: "call", numberId, personId: null, reason: "retry" }, NOW);
    assert.equal(doneOf(later), null);
  });

  it("fails loudly for a number that does not exist", () => {
    const db = dbWithHandwerk();
    assert.throws(() => openOutboundCall(db, session(db), { kind: "call", numberId: 99, personId: null, reason: "new" }, NOW), /number 99 not found/);
  });
});

describe("stampDialStart", () => {
  it("moves started_at, daypart and weekday to the dial moment, in Berlin time, and touches no other column", () => {
    const db = dbWithHandwerk();
    const numberId = phone(db, company(db));
    const opened = openOutboundCall(db, session(db), { kind: "call", numberId, personId: null, reason: "new" }, NOW); // Wednesday, early
    stampDialStart(db, opened.id, "2026-12-02T23:30:00.000Z"); // Thursday 00:30 Berlin
    const stamped = selectOne<CallRow>(db, "SELECT * FROM call WHERE id = ?", opened.id) as CallRow;
    assert.deepEqual([stamped.started_at, stamped.daypart, stamped.weekday], ["2026-12-02T23:30:00.000Z", "early", 4]);
    assert.deepEqual({ ...stamped, started_at: opened.started_at, daypart: opened.daypart, weekday: opened.weekday }, { ...opened });
  });
});

describe("dropUnansweredCall", () => {
  it("deletes an unanswered call and frees the callback it was working on", () => {
    const db = dbWithHandwerk();
    const companyId = company(db);
    const numberId = phone(db, companyId);
    const callback = insert(db, "callback", { company_id: companyId, number_id: numberId, due_at: NOW, kind: "agreed" });
    const call = openOutboundCall(db, session(db), { kind: "call", numberId, personId: null, reason: "callback" }, NOW);
    dropUnansweredCall(db, call.id);
    assert.equal(selectOne(db, "SELECT id FROM call WHERE id = ?", call.id), undefined);
    assert.equal(selectOne<{ done_call_id: number | null }>(db, "SELECT done_call_id FROM callback WHERE id = ?", callback)?.done_call_id, null);
  });

  it("keeps an answered call and its callback link: it happened", () => {
    const db = dbWithHandwerk();
    const companyId = company(db);
    const numberId = phone(db, companyId);
    const callback = insert(db, "callback", { company_id: companyId, number_id: numberId, due_at: NOW, kind: "agreed" });
    const call = openOutboundCall(db, session(db), { kind: "call", numberId, personId: null, reason: "callback" }, NOW);
    closeCall(db, call.id, { result: "talked", answeredAt: NOW, endedAt: NOW }, NOW);
    dropUnansweredCall(db, call.id);
    assert.notEqual(selectOne(db, "SELECT id FROM call WHERE id = ?", call.id), undefined);
    assert.equal(selectOne<{ done_call_id: number | null }>(db, "SELECT done_call_id FROM callback WHERE id = ?", callback)?.done_call_id, call.id);
  });
});

describe("closeCall: the after-call table, written to the number row", () => {
  const dialed = (db: DatabaseSync, over: Record<string, SQLInputValue> = {}): { callId: number; numberId: number } => {
    const companyId = company(db);
    const numberId = phone(db, companyId, over);
    const call = openOutboundCall(db, session(db), { kind: "call", numberId, personId: null, reason: "new" }, NOW);
    return { callId: call.id, numberId };
  };
  const close = (db: DatabaseSync, callId: number, result: CallRow["result"] & string): void =>
    closeCall(db, callId, { result, answeredAt: null, endedAt: NOW }, NOW);

  it("writes result, answered and ended times on the call row", () => {
    const db = dbWithHandwerk();
    const { callId } = dialed(db);
    closeCall(db, callId, { result: "talked", answeredAt: "2026-12-02T09:00:05.000Z", endedAt: "2026-12-02T09:03:00.000Z" }, NOW);
    const call = oneCall(db, callId);
    assert.deepEqual([call.result, call.answered_at, call.ended_at], ["talked", "2026-12-02T09:00:05.000Z", "2026-12-02T09:03:00.000Z"]);
  });

  it("adds one no-answer for a no-answer and a voicemail", () => {
    const db = dbWithHandwerk();
    const first = dialed(db, { no_answers: 2 });
    close(db, first.callId, "no_answer");
    assert.equal(oneNumber(db, first.numberId).no_answers, 3);
    const second = dialed(db, { e164: "+496990009002" });
    close(db, second.callId, "voicemail");
    assert.equal(oneNumber(db, second.numberId).no_answers, 1);
  });

  it("soft-archives the number on the 6th no-answer", () => {
    const db = dbWithHandwerk();
    const { callId, numberId } = dialed(db, { no_answers: 5 });
    close(db, callId, "no_answer");
    const number = oneNumber(db, numberId);
    assert.deepEqual([number.no_answers, number.archived, number.archived_at], [6, "soft", NOW]);
  });

  it("counts a busy for spacing only: the number does not change", () => {
    const db = dbWithHandwerk();
    const { callId, numberId } = dialed(db, { no_answers: 5 });
    close(db, callId, "busy");
    const number = oneNumber(db, numberId);
    assert.deepEqual([number.no_answers, number.archived, number.dead], [5, "none", 0]);
  });

  it("marks a dead number dead", () => {
    const db = dbWithHandwerk();
    const { callId, numberId } = dialed(db);
    close(db, callId, "dead");
    assert.equal(oneNumber(db, numberId).dead, 1);
  });

  it("un-archives a soft-archived number that answered on its comeback", () => {
    const db = dbWithHandwerk();
    const { callId, numberId } = dialed(db, { no_answers: 6, archived: "soft", archived_at: "2026-08-01T09:00:00.000Z" });
    close(db, callId, "talked");
    const number = oneNumber(db, numberId);
    assert.deepEqual([number.archived, number.archived_at, number.no_answers, number.came_back], ["none", null, 0, 1]);
  });

  it("hard-archives a soft-archived number that does not answer on its comeback", () => {
    const db = dbWithHandwerk();
    const { callId, numberId } = dialed(db, { no_answers: 6, archived: "soft", archived_at: "2026-08-01T09:00:00.000Z" });
    close(db, callId, "no_answer");
    const number = oneNumber(db, numberId);
    assert.deepEqual([number.archived, number.came_back], ["hard", 1]);
  });

  it("closes a call from an unknown caller (no number row) without touching any number", () => {
    const db = dbWithHandwerk();
    const callId = finishedCall(db, { number_id: null, result: null });
    closeCall(db, callId, { result: "missed_in", answeredAt: null, endedAt: NOW }, NOW);
    assert.equal(oneCall(db, callId).result, "missed_in");
  });

  it("fails loudly for a call that does not exist", () => {
    assert.throws(() => closeCall(dbWithHandwerk(), 5, { result: "busy", answeredAt: null, endedAt: NOW }, NOW), /call 5 not found/);
  });
});

describe("callCard", () => {
  const cardOf = (db: DatabaseSync, companyId: number | null, personId: number | null = null) => {
    const callId = finishedCall(db, { company_id: companyId, person_id: personId, result: null, started_at: NOW });
    return callCard(db, oneCall(db, callId));
  };

  it("shows who as person, role and company; the fact from the job ad with its date; the proof link", () => {
    const db = dbWithHandwerk();
    const companyId = company(db, { ad_title: "Elektriker (m/w/d)", ad_since: "2026-11-02", note: "ignored", source_url: "https://example.org/job" });
    const personId = person(db, companyId, { role: "Geschäftsführerin" });
    const view = cardOf(db, companyId, personId);
    assert.deepEqual(view.card, { who: "Anna Weber, Geschäftsführerin, Firma Eins", basics: "Chemnitz", fact: "Elektriker (m/w/d) since 2026-11-02", reason: null });
    assert.equal(view.proofUrl, "https://example.org/job");
  });

  it("shows size, industry and the metro (else the town) as basics, the size as Scout wrote it", () => {
    const db = dbWithHandwerk();
    const firm = company(db, { employees: "~60", industry: "Spedition", metro: "Dresden", city: "Beispielort" });
    assert.equal(cardOf(db, firm).card.basics, "~60 Mitarbeiter, Spedition, Dresden");
    assert.equal(cardOf(db, company(db, { name: "Zwei", import_order: 2, employees: " " })).card.basics, "Chemnitz");
  });

  it("never shows a note on the screen card: the review card still reads the company's, then the person's note", () => {
    const db = dbWithHandwerk();
    const noted = company(db, { note: "baut gerade an" });
    assert.equal(cardOf(db, noted).card.fact, null);
    assert.equal(reviewCard(db, oneCall(db, finishedCall(db, { company_id: noted, result: null, started_at: NOW }))).fact, "baut gerade an");
    const bare = company(db, { name: "Drei", import_order: 3 });
    const personNoted = person(db, bare, { note: "seit 2019 GF" });
    assert.equal(cardOf(db, bare, personNoted).card.fact, null);
    const call = oneCall(db, finishedCall(db, { company_id: bare, person_id: personNoted, result: null, started_at: NOW }));
    assert.deepEqual(reviewCard(db, call), { who: "Anna Weber, Drei", fact: "seit 2019 GF", reason: null });
  });

  it("leaves the date off an ad without one; a trigger beats the note on both cards", () => {
    const db = dbWithHandwerk();
    const firm = company(db, { name: "Zwei", import_order: 2, ad_title: "Maler", note: "ignored" });
    assert.equal(cardOf(db, firm).card.fact, "Maler");
    assert.equal(reviewCard(db, oneCall(db, finishedCall(db, { company_id: firm, result: null, started_at: NOW }))).fact, "Maler");
  });

  it("takes the fact from news, then a register change, each with its date", () => {
    const db = dbWithHandwerk();
    const news = company(db, { news_title: "Neue Halle", news_since: "2026-10-01", register_change: "ignored", note: "ignored" });
    assert.equal(cardOf(db, news).card.fact, "Neue Halle since 2026-10-01");
    const register = company(db, { name: "Zwei", import_order: 2, register_change: "Neuer GF eingetragen", register_change_since: "2026-09-01", note: "ignored" });
    assert.equal(cardOf(db, register).card.fact, "Neuer GF eingetragen since 2026-09-01");
  });

  it("leaves out each missing part of who", () => {
    const db = dbWithHandwerk();
    const companyId = company(db);
    assert.equal(cardOf(db, companyId, person(db, companyId)).card.who, "Anna Weber, Firma Eins");
    const nameless = company(db, { name: null, import_order: 2 });
    assert.equal(cardOf(db, nameless, person(db, nameless, { role: "Inhaber" })).card.who, "Anna Weber, Inhaber");
    assert.equal(cardOf(db, companyId).card.who, "Firma Eins");
  });

  it("shows nothing known as null lines, and no link", () => {
    const db = dbWithHandwerk();
    const bare = company(db, { name: null, city: null });
    const nothing = { card: { who: null, basics: null, fact: null, reason: null }, proofUrl: null, history: [], askFor: [], sharedLine: false };
    assert.deepEqual(cardOf(db, bare), nothing);
    assert.deepEqual(cardOf(db, null), nothing);
  });

  it("puts the salutation before the name in who", () => {
    const db = dbWithHandwerk();
    const companyId = company(db);
    const personId = person(db, companyId, { name: "Jens Krause", salutation: "Herr Dr.", role: "Geschäftsführer" });
    assert.equal(cardOf(db, companyId, personId).card.who, "Herr Dr. Jens Krause, Geschäftsführer, Firma Eins");
  });

  it("lists the call's person first in askFor, then the firm's others by id, with salutation and role", () => {
    const db = dbWithHandwerk();
    const companyId = company(db);
    const other = company(db, { name: "Zwei", import_order: 2 });
    person(db, other, { name: "Fremd" });
    const first = person(db, companyId, { name: "Erste", salutation: "Frau", role: "Inhaberin" });
    const second = person(db, companyId, { name: "Zweiter", salutation: "Herr Dr." });
    person(db, companyId, { name: "Dritte" });
    const askFor = cardOf(db, companyId, second).askFor;
    assert.deepEqual(askFor, [
      { salutation: "Herr Dr.", name: "Zweiter", role: null },
      { salutation: "Frau", name: "Erste", role: "Inhaberin" },
      { salutation: null, name: "Dritte", role: null },
    ]);
    assert.equal(first < second, true);
  });

  it("lists every person by id in askFor when the call has no person", () => {
    const db = dbWithHandwerk();
    const companyId = company(db);
    person(db, companyId, { name: "Erste" });
    person(db, companyId, { name: "Zweite" });
    assert.deepEqual(cardOf(db, companyId).askFor.map((entry) => entry.name), ["Erste", "Zweite"]);
  });

  it("marks a switchboard number as a shared line and a person's own number as not", () => {
    const db = dbWithHandwerk();
    const companyId = company(db);
    const personId = person(db, companyId);
    const board = phone(db, companyId, { e164: "+493023125801", kind: "switchboard" });
    const direct = phone(db, companyId, { e164: "+493023125802", person_id: personId });
    const callOn = (numberId: number | null) =>
      callCard(db, oneCall(db, finishedCall(db, { company_id: companyId, person_id: personId, number_id: numberId, result: null, started_at: NOW }))).sharedLine;
    assert.equal(callOn(board), true);
    assert.equal(callOn(direct), false);
    assert.equal(callOn(null), false);
  });

  it("lists the company's earlier finished calls newest first, without the open call and other companies' calls", () => {
    const db = dbWithHandwerk();
    const companyId = company(db);
    const otherId = company(db, { name: "Zwei", import_order: 2 });
    finishedCall(db, { company_id: companyId, started_at: "2026-11-10T09:00:00.000Z", result: "busy" });
    finishedCall(db, { company_id: companyId, started_at: "2026-11-24T09:00:00.000Z", result: "talked" });
    finishedCall(db, { company_id: companyId, started_at: "2026-11-17T09:00:00.000Z", result: "no_answer" });
    finishedCall(db, { company_id: otherId, started_at: "2026-11-20T09:00:00.000Z", result: "dead" });
    finishedCall(db, { company_id: companyId, started_at: "2026-11-30T09:00:00.000Z", result: null });
    const { history } = cardOf(db, companyId);
    assert.deepEqual(history, [
      { at: "2026-11-24T09:00:00.000Z", result: "talked", summary: null, gatekeeper: null },
      { at: "2026-11-17T09:00:00.000Z", result: "no_answer", summary: null, gatekeeper: null },
      { at: "2026-11-10T09:00:00.000Z", result: "busy", summary: null, gatekeeper: null },
    ]);
  });

  it("shows an earlier call's review summary and the gatekeeper's name, and null where the review has none", () => {
    const db = dbWithHandwerk();
    const companyId = company(db);
    const review = (callId: number, ai: object): number => insert(db, "review", { call_id: callId, ai: JSON.stringify(ai), decision: "email", reason: "will Mail" });
    review(finishedCall(db, { company_id: companyId, started_at: "2026-11-24T09:00:00.000Z", result: "talked" }), {
      summary: "Frau Meier nimmt eine Mail an", gatekeeper: { name: "Frau Meier", said: "Schicken Sie eine Mail" },
    });
    review(finishedCall(db, { company_id: companyId, started_at: "2026-11-17T09:00:00.000Z", result: "talked" }), { summary: "Postfach", gatekeeper: null });
    review(finishedCall(db, { company_id: companyId, started_at: "2026-11-10T09:00:00.000Z", result: "talked" }), { summary: "Chef war unterwegs", gatekeeper: { name: null, said: "unterwegs" } });
    finishedCall(db, { company_id: companyId, started_at: "2026-11-03T09:00:00.000Z", result: "talked" }); // not reviewed yet
    assert.deepEqual(cardOf(db, companyId).history, [
      { at: "2026-11-24T09:00:00.000Z", result: "talked", summary: "Frau Meier nimmt eine Mail an", gatekeeper: "Frau Meier" },
      { at: "2026-11-17T09:00:00.000Z", result: "talked", summary: "Postfach", gatekeeper: null },
      { at: "2026-11-10T09:00:00.000Z", result: "talked", summary: "Chef war unterwegs", gatekeeper: null },
      { at: "2026-11-03T09:00:00.000Z", result: "talked", summary: null, gatekeeper: null },
    ]);
  });
});

describe("selectAll and selectOne", () => {
  it("return rows and undefined for no row", () => {
    const db = dbWithHandwerk();
    company(db);
    assert.equal(selectAll<CompanyRow>(db, "SELECT * FROM company").length, 1);
    assert.equal(selectOne<CompanyRow>(db, "SELECT * FROM company WHERE id = 9"), undefined);
  });
});
