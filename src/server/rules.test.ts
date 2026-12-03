import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { CallRow, CallbackRow, CompanyRow, NumberRow, PersonRow, PickData, PickResult } from "../shared/types.ts";
import { countCallable, doNotCall, outcomeUpdate, pickNext } from "./rules.ts";

// Wednesday 2 Dec 2026, 10:00 Berlin (CET = UTC+1): a business day, early daypart.
const NOW = new Date("2026-12-02T09:00:00Z");
const EMPTY: PickResult = { kind: "empty", nextAt: null };
const FIRST_NEW: PickResult = { kind: "call", numberId: 1, personId: 1, reason: "new" };

function companyRow(id: number, over: Partial<CompanyRow> = {}): CompanyRow {
  return {
    id, register_id: null, domain: null, name_city: null, name: `Firma ${id}`, city: null, metro: null, employees: null, employees_min: null, employees_max: null, industry: null, about_company: null, state: null, country: null,
    ad_title: null, ad_since: null, ad_source: null, news_title: null, news_since: null, register_change: null, register_change_since: null, note: null, source_url: null, import_order: id,
    blocked_at: null, blocked_reason: null, blocked_call_id: null, not_interested_at: null, ...over,
  };
}

function personRow(id: number, companyId: number): PersonRow {
  return { id, company_id: companyId, name: `Person ${id}`, salutation: null, role: null, email: null, contact_no: null, also_at: null, note: null };
}

function numberRow(id: number, companyId: number, over: Partial<NumberRow> = {}): NumberRow {
  return {
    id, company_id: companyId, person_id: null, e164: `+493023125${String(id).padStart(3, "0")}`, kind: "direct",
    no_answers: 0, archived: "none", archived_at: null, came_back: 0, dead: 0, ...over,
  };
}

function callRow(id: number, over: Partial<CallRow> = {}): CallRow {
  return {
    id, session_id: 0, e164: "+493023125000", number_id: null, company_id: null, person_id: null, icp: "Handwerk",
    direction: "out", started_at: "2026-12-02T08:00:00Z", answered_at: null, ended_at: null, result: "no_answer",
    daypart: null, weekday: null, audio_partial: 0, note_missing: 0, transcript_mic: null, transcript_note: null,
    transcript_other: null, opener: null, ...over,
  };
}

function callbackRow(id: number, companyId: number, numberId: number, over: Partial<CallbackRow> = {}): CallbackRow {
  return { id, company_id: companyId, person_id: null, number_id: numberId, due_at: "2026-12-02T08:00:00Z", kind: "agreed", done_call_id: null, ...over };
}

// One company, one person, one direct number: a new person, callable now. Every company sits in "Handwerk" unless `icpOf` says otherwise.
function data(over: Partial<PickData> = {}): PickData {
  const companies = over.companies ?? [companyRow(1)];
  return {
    sessionId: 1, icps: ["Handwerk"], icpOf: Object.fromEntries(companies.map((company) => [company.id, "Handwerk"])), callingHours: {}, companies, people: [personRow(1, 1)],
    numbers: [numberRow(1, 1, { person_id: 1 })], calls: [], callbacks: [], ...over,
  };
}

// A person 1 whose number 1 was dialed `calls` earlier: a retry candidate.
function dialed(calls: CallRow[], over: Partial<PickData> = {}): PickData {
  return data({ calls: calls.map((call) => ({ ...call, number_id: 1, company_id: 1, person_id: 1 })), ...over });
}

function todaysDials(count: number, over: Partial<CallRow> = {}): CallRow[] {
  return Array.from({ length: count }, (_, position) => callRow(1000 + position, { company_id: 99, session_id: 2, ...over }));
}

describe("pickNext rule 1: inside calling hours on a business day", () => {
  it("calls at 08:00 Berlin and not at 07:59, and stops at 18:00", () => {
    assert.deepEqual(pickNext(new Date("2026-12-02T06:59:00Z"), data()), EMPTY);
    assert.deepEqual(pickNext(new Date("2026-12-02T07:00:00Z"), data()), FIRST_NEW);
    assert.deepEqual(pickNext(new Date("2026-12-02T16:59:00Z"), data()), FIRST_NEW);
    assert.deepEqual(pickNext(new Date("2026-12-02T17:00:00Z"), data()), EMPTY);
  });

  it("follows summer time: 08:00 Berlin is 06:00Z in July", () => {
    assert.deepEqual(pickNext(new Date("2026-07-15T05:59:00Z"), data()), EMPTY);
    assert.deepEqual(pickNext(new Date("2026-07-15T06:00:00Z"), data()), FIRST_NEW);
  });

  it("uses the ICP's own calling hours when set", () => {
    const hours = { callingHours: { Handwerk: { from: "09:00", to: "10:00" } } };
    assert.deepEqual(pickNext(new Date("2026-12-02T08:59:00Z"), data(hours)), FIRST_NEW);
    assert.deepEqual(pickNext(new Date("2026-12-02T09:00:00Z"), data(hours)), EMPTY);
    assert.deepEqual(pickNext(new Date("2026-12-02T07:30:00Z"), data(hours)), EMPTY);
  });

  it("reads a firm's calling hours under the ICP icpOf gives it, so firms of two ICPs can have different windows", () => {
    const companies = [companyRow(1), companyRow(2)];
    const people = [personRow(1, 1), personRow(2, 2)];
    const numbers = [numberRow(1, 1, { person_id: 1 }), numberRow(2, 2, { person_id: 2 })];
    const pickData = data({ companies, people, numbers, icps: ["Spät", "Handwerk"], icpOf: { 1: "Spät", 2: "Handwerk" }, callingHours: { Spät: { from: "12:00", to: "13:00" } } });
    assert.deepEqual(pickNext(NOW, pickData), { kind: "call", numberId: 2, personId: 2, reason: "new" });
  });

  it("does not call on a weekend", () => {
    assert.deepEqual(pickNext(new Date("2026-12-05T09:00:00Z"), data()), EMPTY);
    assert.deepEqual(pickNext(new Date("2026-12-06T09:00:00Z"), data()), EMPTY);
    assert.deepEqual(pickNext(new Date("2026-12-07T09:00:00Z"), data()), FIRST_NEW);
  });

  it("does not call on a national holiday", () => {
    assert.deepEqual(pickNext(new Date("2026-12-25T09:00:00Z"), data()), EMPTY);
  });

  it("does not call on Easter Monday 2027 but does on the Tuesday", () => {
    assert.deepEqual(pickNext(new Date("2027-03-29T09:00:00Z"), data()), EMPTY);
    assert.deepEqual(pickNext(new Date("2027-03-30T09:00:00Z"), data()), FIRST_NEW);
  });

  it("does not call on Saxony's Buß- und Bettag or Reformationstag", () => {
    assert.deepEqual(pickNext(new Date("2026-11-18T09:00:00Z"), data()), EMPTY);
    assert.deepEqual(pickNext(new Date("2025-10-31T09:00:00Z"), data()), EMPTY);
    assert.deepEqual(pickNext(new Date("2026-11-17T09:00:00Z"), data()), FIRST_NEW);
  });
});

describe("pickNext rule 2: company open and in a chosen ICP", () => {
  it("skips a blocked company", () => {
    assert.deepEqual(pickNext(NOW, data({ companies: [companyRow(1, { blocked_at: "2026-11-01T10:00:00Z" })] })), EMPTY);
  });

  it("skips a not-interested company", () => {
    assert.deepEqual(pickNext(NOW, data({ companies: [companyRow(1, { not_interested_at: "2026-11-01T10:00:00Z" })] })), EMPTY);
  });

  it("skips a company that no chosen ICP matches (it has no entry in icpOf)", () => {
    assert.deepEqual(pickNext(NOW, data({ icpOf: {} })), EMPTY);
  });

  it("skips such a company's callbacks too, missed-in and agreed alike", () => {
    const callbacks = [callbackRow(1, 1, 1, { person_id: 1, kind: "missed_in" }), callbackRow(2, 1, 1, { person_id: 1 })];
    assert.deepEqual(pickNext(NOW, data({ callbacks })), { kind: "call", numberId: 1, personId: 1, reason: "missed_in" });
    assert.deepEqual(pickNext(NOW, data({ callbacks, icpOf: {} })), EMPTY);
    assert.equal(countCallable(NOW, data({ callbacks, icpOf: {} })), 0);
  });
});

describe("pickNext rule 3: number not archived, not dead", () => {
  it("skips a hard-archived, a soft-archived and a dead number", () => {
    const recent = "2026-11-25T09:00:00Z";
    for (const over of [{ archived: "hard", archived_at: recent }, { archived: "soft", archived_at: recent }, { dead: 1 }] as Partial<NumberRow>[]) {
      assert.deepEqual(pickNext(NOW, data({ numbers: [numberRow(1, 1, { person_id: 1, ...over })] })), EMPTY, JSON.stringify(over));
    }
  });

  it("archives a person with it: a dead only number leaves nobody, another number leaves the person", () => {
    const dead = numberRow(1, 1, { person_id: 1, dead: 1 });
    assert.deepEqual(pickNext(NOW, data({ numbers: [dead] })), EMPTY);
    const withMobile = numberRow(2, 1, { person_id: 1, kind: "mobile" });
    assert.deepEqual(pickNext(NOW, data({ numbers: [dead, withMobile] })), { kind: "call", numberId: 2, personId: 1, reason: "new" });
  });
});

describe("pickNext rule 4: one cold call per company per day", () => {
  const twoPeople = {
    people: [personRow(1, 1), personRow(2, 1)],
    numbers: [numberRow(1, 1, { person_id: 1 }), numberRow(2, 1, { person_id: 2 })],
  };

  it("does not call a second person of a company that was dialed today", () => {
    const today = callRow(1, { company_id: 1, person_id: 1, number_id: 1 });
    assert.deepEqual(pickNext(NOW, data({ ...twoPeople, calls: [today] })), EMPTY);
  });

  it("calls the second person when the first was dialed yesterday", () => {
    const yesterday = callRow(1, { company_id: 1, person_id: 1, number_id: 1, started_at: "2026-12-01T09:00:00Z" });
    assert.deepEqual(pickNext(NOW, data({ ...twoPeople, calls: [yesterday] })), { kind: "call", numberId: 2, personId: 2, reason: "new" });
  });
});

describe("pickNext rule 5: two business days between attempts on a number", () => {
  const busyOn = (startedAt: string) => callRow(1, { started_at: startedAt, result: "busy" });

  it("waits one business day, calls on the second", () => {
    const monday = busyOn("2026-11-30T09:00:00Z");
    assert.deepEqual(pickNext(new Date("2026-12-01T09:00:00Z"), dialed([monday])), EMPTY);
    assert.deepEqual(pickNext(new Date("2026-12-02T09:00:00Z"), dialed([monday])), { kind: "call", numberId: 1, personId: 1, reason: "retry" });
  });

  it("does not count the weekend: Friday to Monday is one business day", () => {
    const friday = busyOn("2026-11-27T09:00:00Z");
    assert.deepEqual(pickNext(new Date("2026-11-30T09:00:00Z"), dialed([friday])), EMPTY);
    assert.deepEqual(pickNext(new Date("2026-12-01T09:00:00Z"), dialed([friday])), { kind: "call", numberId: 1, personId: 1, reason: "retry" });
  });

  it("does not count a holiday: Thursday before Easter 2027 to the Tuesday after is one", () => {
    const thursday = busyOn("2027-03-25T09:00:00Z");
    assert.deepEqual(pickNext(new Date("2027-03-30T09:00:00Z"), dialed([thursday])), EMPTY);
    assert.deepEqual(pickNext(new Date("2027-03-31T09:00:00Z"), dialed([thursday])), { kind: "call", numberId: 1, personId: 1, reason: "retry" });
  });
});

describe("pickNext rule 6: after a no-answer, a new weekday-daypart slot", () => {
  const miss = callRow(2, { started_at: "2026-11-30T09:00:00Z", result: "no_answer", weekday: 1, daypart: "early" });
  const elevenZ = new Date("2026-12-02T11:00:00Z"); // 12:00 Berlin, midday

  it("does not call in the daypart of the last miss", () => {
    assert.deepEqual(pickNext(NOW, dialed([miss])), EMPTY);
  });

  it("calls in a different daypart", () => {
    assert.deepEqual(pickNext(elevenZ, dialed([miss])), { kind: "call", numberId: 1, personId: 1, reason: "retry" });
  });

  it("treats a voicemail like a no-answer", () => {
    assert.deepEqual(pickNext(NOW, dialed([{ ...miss, result: "voicemail" }])), EMPTY);
  });

  it("does not reuse a (weekday, daypart) pair that any earlier attempt used", () => {
    const usedSlot = callRow(1, { started_at: "2026-11-25T11:00:00Z", result: "busy", weekday: 3, daypart: "midday" });
    assert.deepEqual(pickNext(elevenZ, dialed([usedSlot, miss])), EMPTY);
  });

  it("puts no slot limit on a number that never missed", () => {
    const busy = callRow(1, { started_at: "2026-11-25T09:00:00Z", result: "busy", weekday: 3, daypart: "early" });
    assert.deepEqual(pickNext(NOW, dialed([busy])), { kind: "call", numberId: 1, personId: 1, reason: "retry" });
  });
});

describe("pickNext rule 7: 80 dials a day", () => {
  it("calls at 79 dials today and stops at 80", () => {
    assert.deepEqual(pickNext(NOW, data({ calls: todaysDials(79) })), FIRST_NEW);
    assert.deepEqual(pickNext(NOW, data({ calls: todaysDials(80) })), EMPTY);
  });

  it("counts only today's dials, and only outbound ones", () => {
    const yesterday = todaysDials(80, { started_at: "2026-12-01T09:00:00Z" });
    assert.deepEqual(pickNext(NOW, data({ calls: yesterday })), FIRST_NEW);
    assert.deepEqual(pickNext(NOW, data({ calls: todaysDials(80, { direction: "in" }) })), FIRST_NEW);
  });
});

describe("pickNext order", () => {
  const threeCompanies = {
    companies: [companyRow(1), companyRow(2), companyRow(3)],
    people: [personRow(1, 1)],
    numbers: [numberRow(1, 1, { person_id: 1 }), numberRow(2, 2, { kind: "switchboard" }), numberRow(3, 3, { kind: "switchboard" })],
  };
  const agreed = callbackRow(1, 2, 2);
  const missed = callbackRow(2, 3, 3, { kind: "missed_in" });

  it("takes a missed inbound callback before an agreed one before a cold call", () => {
    assert.deepEqual(pickNext(NOW, data({ ...threeCompanies, callbacks: [agreed, missed] })), { kind: "call", numberId: 3, personId: null, reason: "missed_in" });
    assert.deepEqual(pickNext(NOW, data({ ...threeCompanies, callbacks: [agreed] })), { kind: "call", numberId: 2, personId: null, reason: "callback" });
    assert.deepEqual(pickNext(NOW, data({ ...threeCompanies, callbacks: [] })), FIRST_NEW);
  });

  it("takes missed inbound callbacks oldest first", () => {
    const older = callbackRow(3, 2, 2, { kind: "missed_in", due_at: "2026-12-01T08:00:00Z" });
    const newer = callbackRow(4, 3, 3, { kind: "missed_in", due_at: "2026-12-02T08:00:00Z" });
    assert.deepEqual(pickNext(NOW, data({ ...threeCompanies, callbacks: [newer, older] })), { kind: "call", numberId: 2, personId: null, reason: "missed_in" });
  });

  it("takes agreed callbacks earliest first and carries the callback's person", () => {
    const later = callbackRow(3, 3, 3, { due_at: "2026-12-02T08:30:00Z" });
    const sooner = callbackRow(4, 1, 1, { person_id: 1, due_at: "2026-12-02T08:10:00Z" });
    assert.deepEqual(pickNext(NOW, data({ ...threeCompanies, callbacks: [later, sooner] })), { kind: "call", numberId: 1, personId: 1, reason: "callback" });
  });

  it("treats an agreed callback as due from 2 minutes ahead, not 2 minutes and a second", () => {
    const edge = callbackRow(1, 2, 2, { due_at: "2026-12-02T09:02:00Z" });
    const beyond = callbackRow(1, 2, 2, { due_at: "2026-12-02T09:02:01Z" });
    assert.deepEqual(pickNext(NOW, data({ ...threeCompanies, callbacks: [edge] })), { kind: "call", numberId: 2, personId: null, reason: "callback" });
    assert.deepEqual(pickNext(NOW, data({ ...threeCompanies, callbacks: [beyond] })), FIRST_NEW);
  });

  it("skips a callback that rules 1-3 or 7 block and takes the next one", () => {
    const blockedCompany = { companies: [companyRow(1), companyRow(2, { blocked_at: "2026-11-01T10:00:00Z" }), companyRow(3)] };
    assert.deepEqual(pickNext(NOW, data({ ...threeCompanies, ...blockedCompany, callbacks: [callbackRow(1, 2, 2, { kind: "missed_in" }), callbackRow(2, 3, 3)] })), { kind: "call", numberId: 3, personId: null, reason: "callback" });
    const deadNumber = { numbers: [numberRow(1, 1, { person_id: 1 }), numberRow(2, 2, { kind: "switchboard", dead: 1 }), numberRow(3, 3, { kind: "switchboard" })] };
    assert.deepEqual(pickNext(NOW, data({ ...threeCompanies, ...deadNumber, callbacks: [callbackRow(1, 2, 2), callbackRow(2, 3, 3, { due_at: "2026-12-02T08:30:00Z" })] })), { kind: "call", numberId: 3, personId: null, reason: "callback" });
  });

  it("calls back only inside calling hours and under the dial cap", () => {
    const withCallback = data({ ...threeCompanies, callbacks: [agreed] });
    assert.equal(pickNext(new Date("2026-12-02T06:59:00Z"), withCallback).kind, "empty");
    assert.equal(pickNext(NOW, { ...withCallback, calls: todaysDials(80) }).kind, "empty");
  });

  it("ignores rules 4, 5 and 6 for a callback: dialed today, last attempt yesterday, same slot", () => {
    const earlier = callRow(1, { company_id: 2, number_id: 2, started_at: "2026-12-02T08:00:00Z", result: "no_answer", weekday: 3, daypart: "early" });
    assert.deepEqual(pickNext(NOW, data({ ...threeCompanies, calls: [earlier], callbacks: [agreed] })), { kind: "call", numberId: 2, personId: null, reason: "callback" });
  });

  it("orders a person's numbers learned, direct, mobile, switchboard", () => {
    const people = [personRow(1, 1)];
    const learned = numberRow(5, 1, { person_id: 1, kind: "learned" });
    const direct = numberRow(4, 1, { person_id: 1, kind: "direct" });
    const mobile = numberRow(3, 1, { person_id: 1, kind: "mobile" });
    const switchboard = numberRow(2, 1, { kind: "switchboard" });
    const pick = (numbers: NumberRow[]) => pickNext(NOW, data({ people, numbers }));
    assert.deepEqual(pick([switchboard, mobile, direct, learned]), { kind: "call", numberId: 5, personId: 1, reason: "new" });
    assert.deepEqual(pick([switchboard, mobile, direct, { ...learned, dead: 1 }]), { kind: "call", numberId: 4, personId: 1, reason: "new" });
    assert.deepEqual(pick([switchboard, mobile, { ...direct, archived: "hard" }, { ...learned, dead: 1 }]), { kind: "call", numberId: 3, personId: 1, reason: "new" });
    assert.deepEqual(pick([switchboard, { ...mobile, dead: 1 }, { ...direct, dead: 1 }, { ...learned, dead: 1 }]), { kind: "call", numberId: 2, personId: 1, reason: "new" });
  });

  it("calls a company with no people on its own numbers, without a person", () => {
    assert.deepEqual(pickNext(NOW, data({ people: [], numbers: [numberRow(1, 1, { kind: "switchboard" })] })), { kind: "call", numberId: 1, personId: null, reason: "new" });
  });
});

describe("pickNext cold order: new people and retries", () => {
  const newAndRetry = {
    companies: [companyRow(1), companyRow(2), companyRow(3)],
    people: [personRow(2, 2), personRow(3, 3)],
    numbers: [numberRow(2, 2, { person_id: 2 }), numberRow(3, 3, { person_id: 3 })],
  };
  const priorRetry = callRow(1, { company_id: 3, person_id: 3, number_id: 3, started_at: "2026-11-25T09:00:00Z", result: "busy" });
  const NEW_PICK: PickResult = { kind: "call", numberId: 2, personId: 2, reason: "new" };
  const RETRY_PICK: PickResult = { kind: "call", numberId: 3, personId: 3, reason: "retry" };

  // This session's dials: `fresh` first-ever dials and `again` repeat dials, all to people outside the candidates.
  function sessionDials(fresh: number, again: number): CallRow[] {
    const firsts = Array.from({ length: fresh }, (_, position) => callRow(200 + position, { session_id: 1, person_id: 100 + position, company_id: 100 + position, started_at: `2026-12-02T07:${String(position).padStart(2, "0")}:00Z` }));
    const repeats = Array.from({ length: again }, (_, position) => [
      callRow(300 + position, { session_id: 0, person_id: 500 + position, company_id: 500 + position, started_at: "2026-11-20T09:00:00Z" }),
      callRow(400 + position, { session_id: 1, person_id: 500 + position, company_id: 500 + position, started_at: `2026-12-02T08:${String(position).padStart(2, "0")}:00Z` }),
    ]);
    return [...firsts, ...repeats.flat()];
  }
  const withSession = (fresh: number, again: number, over: Partial<PickData> = {}) => data({ ...newAndRetry, calls: [priorRetry, ...sessionDials(fresh, again)], ...over });

  it("prefers a new person while new dials are under 40% of this session's dials (1 of 3)", () => {
    assert.deepEqual(pickNext(NOW, withSession(1, 2)), NEW_PICK);
  });

  it("prefers a retry once new dials reach 40% (2 of 5), and with no dials yet", () => {
    assert.deepEqual(pickNext(NOW, withSession(2, 3)), RETRY_PICK);
    assert.deepEqual(pickNext(NOW, withSession(0, 0)), RETRY_PICK);
  });

  it("keeps retry preferred at 2 new of 5 cold dials when a callback dial is in the session (it is not in the denominator)", () => {
    const callbackDial = callRow(998, { session_id: 1, person_id: 500, company_id: 500, started_at: "2026-12-02T08:40:00Z" });
    const calls = [priorRetry, ...sessionDials(2, 3), callbackDial];
    assert.deepEqual(pickNext(NOW, withSession(2, 3, { calls, callbacks: [callbackRow(8, 500, 500, { done_call_id: 998 })] })), RETRY_PICK);
    assert.deepEqual(pickNext(NOW, withSession(2, 3, { calls })), NEW_PICK); // unmarked, the same dial counts: 2 of 6
  });

  it("keeps new preferred at 1 new of 3 cold dials when a callback dial is in the session (it is not a new dial)", () => {
    const callbackDial = callRow(999, { session_id: 1, person_id: 700, company_id: 700, started_at: "2026-12-02T08:30:00Z" });
    const done = callbackRow(9, 700, 700, { done_call_id: 999 });
    const calls = [priorRetry, ...sessionDials(1, 2), callbackDial];
    assert.deepEqual(pickNext(NOW, withSession(1, 2, { calls, callbacks: [done] })), NEW_PICK);
    assert.deepEqual(pickNext(NOW, withSession(1, 2, { calls })), RETRY_PICK);
  });

  it("falls back to a retry when new is preferred but no new person is eligible", () => {
    assert.deepEqual(pickNext(NOW, withSession(1, 2, { people: [personRow(3, 3)], numbers: [numberRow(3, 3, { person_id: 3 })] })), RETRY_PICK);
  });

  it("falls back to a new person when a retry is preferred but none is eligible", () => {
    assert.deepEqual(pickNext(NOW, data({ ...newAndRetry, calls: sessionDials(2, 3) })), NEW_PICK);
  });

  it("takes new people in import order", () => {
    const companies = [companyRow(1, { import_order: 5 }), companyRow(2, { import_order: 2 })];
    const people = [personRow(1, 1), personRow(2, 2)];
    const numbers = [numberRow(1, 1, { person_id: 1 }), numberRow(2, 2, { person_id: 2 })];
    assert.deepEqual(pickNext(NOW, data({ companies, people, numbers })), NEW_PICK);
  });

  it("takes a never-dialed firm before a tried firm's next person, even later in the import", () => {
    const companies = [companyRow(1, { import_order: 1 }), companyRow(2, { import_order: 2 })];
    const people = [personRow(1, 1), personRow(3, 1), personRow(2, 2)];
    const numbers = [numberRow(1, 1, { person_id: 1 }), numberRow(3, 1, { person_id: 3 }), numberRow(2, 2, { person_id: 2 })];
    const triedYesterday = [callRow(1, { company_id: 1, person_id: 1, number_id: 1, started_at: "2026-12-01T09:00:00Z" })];
    const pick = (over: Partial<PickData>) => pickNext(NOW, data({ companies, people, numbers, calls: triedYesterday, ...over }));
    assert.deepEqual(pick({}), { kind: "call", numberId: 2, personId: 2, reason: "new" });
    assert.deepEqual(pick({ companies: [companies[0] as CompanyRow] }), { kind: "call", numberId: 3, personId: 3, reason: "new" }); // no untouched firm left
  });

  it("dials a firm first on whoever has an own line, before the boss on the switchboard; with no own line, the file's first person", () => {
    const people = [personRow(1, 1), personRow(2, 1), personRow(3, 1)];
    const switchboard = numberRow(1, 1, { kind: "switchboard" });
    const mobile = numberRow(2, 1, { person_id: 3, kind: "mobile" });
    const direct = numberRow(3, 1, { person_id: 2, kind: "direct" });
    const pick = (numbers: NumberRow[]) => pickNext(NOW, data({ people, numbers }));
    assert.deepEqual(pick([switchboard, mobile, direct]), { kind: "call", numberId: 3, personId: 2, reason: "new" });
    assert.deepEqual(pick([switchboard, mobile]), { kind: "call", numberId: 2, personId: 3, reason: "new" });
    assert.deepEqual(pick([switchboard]), { kind: "call", numberId: 1, personId: 1, reason: "new" });
  });

  it("takes the retry with the oldest last attempt first", () => {
    const companies = [companyRow(2), companyRow(3)];
    const calls = [
      callRow(1, { company_id: 2, person_id: 2, number_id: 2, started_at: "2026-11-25T09:00:00Z", result: "busy" }),
      callRow(2, { company_id: 3, person_id: 3, number_id: 3, started_at: "2026-11-24T09:00:00Z", result: "busy" }),
    ];
    assert.deepEqual(pickNext(NOW, data({ ...newAndRetry, companies, calls })), RETRY_PICK);
  });

  it("rotates new people across the chosen ICPs: the ICP after this session's last new dial", () => {
    const companies = [companyRow(1), companyRow(2), companyRow(3)];
    const people = [personRow(1, 1), personRow(2, 2), personRow(3, 3)];
    const numbers = [numberRow(1, 1, { person_id: 1 }), numberRow(2, 2, { person_id: 2 }), numberRow(3, 3, { person_id: 3 })];
    const base = { icps: ["A", "B"], icpOf: { 1: "A", 2: "A", 3: "B" }, companies, people, numbers };
    const lastNewDial = (icp: string) => [callRow(9, { session_id: 1, company_id: 9, person_id: 9, icp })];
    assert.deepEqual(pickNext(NOW, data(base)), FIRST_NEW);
    assert.deepEqual(pickNext(NOW, data({ ...base, calls: lastNewDial("A") })), { kind: "call", numberId: 3, personId: 3, reason: "new" });
    assert.deepEqual(pickNext(NOW, data({ ...base, calls: lastNewDial("B") })), FIRST_NEW);
  });

  it("skips an ICP that has nobody new left in the rotation", () => {
    assert.deepEqual(pickNext(NOW, data({ icps: ["A", "B"], icpOf: { 1: "B" } })), FIRST_NEW);
  });
});

describe("comeback of a soft-archived number", () => {
  const archivedDaysAgo = (days: number, over: Partial<NumberRow> = {}) =>
    numberRow(1, 1, { person_id: 1, archived: "soft", archived_at: new Date(NOW.getTime() - days * 86_400_000).toISOString(), ...over });

  it("comes back after 90 days, not at 89", () => {
    assert.deepEqual(pickNext(NOW, data({ numbers: [archivedDaysAgo(89)] })), EMPTY);
    assert.deepEqual(pickNext(NOW, data({ numbers: [archivedDaysAgo(90)] })), FIRST_NEW);
  });

  it("comes back early when a re-import brought a newer ad_since", () => {
    const newer = { companies: [companyRow(1, { ad_since: "2026-12-01" })], numbers: [archivedDaysAgo(10)] };
    const older = { companies: [companyRow(1, { ad_since: "2026-11-01" })], numbers: [archivedDaysAgo(10)] };
    assert.deepEqual(pickNext(NOW, data(newer)), FIRST_NEW);
    assert.deepEqual(pickNext(NOW, data(older)), EMPTY);
  });

  it("comes back only once: not again after the attempt, never when hard-archived", () => {
    assert.deepEqual(pickNext(NOW, data({ numbers: [archivedDaysAgo(200, { came_back: 1 })] })), EMPTY);
    assert.deepEqual(pickNext(NOW, data({ numbers: [archivedDaysAgo(200, { archived: "hard" })] })), EMPTY);
  });
});

describe("pickNext: done callbacks", () => {
  const twoCompanies = {
    companies: [companyRow(1), companyRow(2)],
    people: [personRow(1, 1)],
    numbers: [numberRow(1, 1, { person_id: 1 }), numberRow(2, 2, { kind: "switchboard" })],
  };
  const doneCall = callRow(50, { company_id: 2, number_id: 2, started_at: "2026-12-01T09:00:00Z", result: "talked" });

  it("does not offer a callback that a call already did", () => {
    const callbacks = [callbackRow(1, 2, 2, { done_call_id: 50 }), callbackRow(2, 2, 2, { kind: "missed_in", done_call_id: 50 })];
    assert.deepEqual(pickNext(NOW, data({ ...twoCompanies, calls: [doneCall], callbacks })), FIRST_NEW);
  });

  it("still offers an open callback next to a done one", () => {
    const callbacks = [callbackRow(1, 2, 2, { done_call_id: 50 }), callbackRow(2, 2, 2, { due_at: "2026-12-02T08:30:00Z" })];
    assert.deepEqual(pickNext(NOW, data({ ...twoCompanies, calls: [doneCall], callbacks })), { kind: "call", numberId: 2, personId: null, reason: "callback" });
  });

  it("does not report a done callback as the next one", () => {
    const dialedToday = callRow(1, { company_id: 1, person_id: 1, number_id: 1 });
    const callbacks = [callbackRow(1, 2, 2, { due_at: "2026-12-02T11:00:00Z", done_call_id: 50 })];
    assert.deepEqual(pickNext(NOW, data({ ...twoCompanies, calls: [dialedToday, doneCall], callbacks })), EMPTY);
  });
});

describe("pickNext empty", () => {
  it("returns nextAt null when no callback is waiting", () => {
    assert.deepEqual(pickNext(NOW, data({ companies: [], people: [], numbers: [] })), EMPTY);
  });

  it("returns the earliest agreed callback that is not due yet", () => {
    const callbacks = [
      callbackRow(1, 1, 1, { due_at: "2026-12-02T14:00:00Z" }),
      callbackRow(2, 1, 1, { due_at: "2026-12-02T11:00:00Z" }),
    ];
    const dialedToday = callRow(1, { company_id: 1, person_id: 1, number_id: 1 }); // rule 4 leaves no cold call
    assert.deepEqual(pickNext(NOW, data({ calls: [dialedToday], callbacks })), { kind: "empty", nextAt: "2026-12-02T11:00:00Z" });
  });

  it("returns the next callback when the hour is over because the clock is outside calling hours", () => {
    const callbacks = [callbackRow(1, 1, 1, { due_at: "2026-12-03T09:00:00Z" })];
    assert.deepEqual(pickNext(new Date("2026-12-02T17:30:00Z"), data({ callbacks })), { kind: "empty", nextAt: "2026-12-03T09:00:00Z" });
  });

  it("ignores a callback of a blocked company or a dead number, and a missed inbound one", () => {
    const callbacks = [
      callbackRow(1, 2, 2, { due_at: "2026-12-02T11:00:00Z" }),
      callbackRow(2, 3, 3, { due_at: "2026-12-02T12:00:00Z" }),
      callbackRow(3, 1, 1, { due_at: "2026-12-02T13:00:00Z", kind: "missed_in" }),
    ];
    const blocked = {
      companies: [companyRow(1), companyRow(2, { blocked_at: "2026-11-01T10:00:00Z" }), companyRow(3)],
      people: [],
      numbers: [numberRow(1, 1, { kind: "switchboard", dead: 1 }), numberRow(2, 2, { kind: "switchboard" }), numberRow(3, 3, { kind: "switchboard", dead: 1 })],
      callbacks,
    };
    assert.deepEqual(pickNext(NOW, data(blocked)), EMPTY);
  });
});

describe("countCallable", () => {
  const threeCompanies = {
    companies: [companyRow(1), companyRow(2), companyRow(3)],
    people: [personRow(1, 1)],
    numbers: [numberRow(1, 1, { person_id: 1 }), numberRow(2, 2, { kind: "switchboard" }), numberRow(3, 3, { kind: "switchboard" })],
  };

  it("counts every cold target and every callback that could be dialed now", () => {
    assert.equal(countCallable(NOW, data()), 1);
    assert.equal(countCallable(NOW, data(threeCompanies)), 3);
    const callbacks = [callbackRow(1, 2, 2), callbackRow(2, 3, 3, { kind: "missed_in" })];
    assert.equal(countCallable(NOW, data({ ...threeCompanies, callbacks })), 5);
  });

  it("does not count a callback that is not due, done, or blocked by rules 1-3 and 7", () => {
    const notDue = callbackRow(1, 2, 2, { due_at: "2026-12-02T09:02:01Z" });
    const done = callbackRow(2, 2, 2, { done_call_id: 50 });
    const deadNumber = callbackRow(3, 3, 3);
    const numbers = [numberRow(1, 1, { person_id: 1 }), numberRow(2, 2, { kind: "switchboard" }), numberRow(3, 3, { kind: "switchboard", dead: 1 })];
    assert.equal(countCallable(NOW, data({ ...threeCompanies, numbers, callbacks: [notDue, done, deadNumber] })), 2);
  });

  it("counts nothing outside calling hours, on a weekend and at the dial cap", () => {
    assert.equal(countCallable(new Date("2026-12-02T06:59:00Z"), data()), 0);
    assert.equal(countCallable(new Date("2026-12-05T09:00:00Z"), data()), 0);
    assert.equal(countCallable(NOW, data({ calls: todaysDials(80) })), 0);
  });

  it("is 0 exactly when pickNext is empty, on the fixtures of the rules above", () => {
    const monday = callRow(1, { started_at: "2026-11-30T09:00:00Z", result: "busy", company_id: 1, person_id: 1, number_id: 1 });
    const today = callRow(2, { company_id: 1, person_id: 1, number_id: 1 });
    const cases: [string, Date, PickData][] = [
      ["a new person", NOW, data()],
      ["before 08:00", new Date("2026-12-02T06:59:00Z"), data()],
      ["a blocked company", NOW, data({ companies: [companyRow(1, { blocked_at: "2026-11-01T10:00:00Z" })] })],
      ["a firm no chosen ICP matches", NOW, data({ icpOf: {} })],
      ["a dead number", NOW, data({ numbers: [numberRow(1, 1, { person_id: 1, dead: 1 })] })],
      ["dialed today", NOW, data({ calls: [today] })],
      ["busy last Monday: too soon", new Date("2026-12-01T09:00:00Z"), data({ calls: [monday] })],
      ["busy last Monday: a retry", NOW, data({ calls: [monday] })],
      ["the dial cap", NOW, data({ calls: todaysDials(80) })],
      ["a callback next to a cold target", NOW, data({ companies: [companyRow(2)], people: [], numbers: [numberRow(2, 2)], callbacks: [callbackRow(1, 2, 2)] })],
      ["only a callback, dialed today", NOW, data({ companies: [companyRow(1)], callbacks: [callbackRow(1, 1, 1, { person_id: 1 })], calls: [today] })],
      ["nothing at all", NOW, data({ companies: [], people: [], numbers: [] })],
    ];
    for (const [name, now, pickData] of cases) {
      assert.equal(countCallable(now, pickData) === 0, pickNext(now, pickData).kind === "empty", name);
    }
  });
});

describe("outcomeUpdate: the after-call table", () => {
  it("adds one no-answer for a no-answer and for a voicemail", () => {
    assert.deepEqual(outcomeUpdate("no_answer", numberRow(1, 1, { no_answers: 2 }), NOW), { no_answers: 3 });
    assert.deepEqual(outcomeUpdate("voicemail", numberRow(1, 1, { no_answers: 0 }), NOW), { no_answers: 1 });
  });

  it("soft-archives the number on the 6th no-answer, not the 5th", () => {
    assert.deepEqual(outcomeUpdate("no_answer", numberRow(1, 1, { no_answers: 4 }), NOW), { no_answers: 5 });
    assert.deepEqual(outcomeUpdate("no_answer", numberRow(1, 1, { no_answers: 5 }), NOW), { no_answers: 6, archived: "soft", archived_at: "2026-12-02T09:00:00.000Z" });
    assert.deepEqual(outcomeUpdate("voicemail", numberRow(1, 1, { no_answers: 5 }), NOW), { no_answers: 6, archived: "soft", archived_at: "2026-12-02T09:00:00.000Z" });
  });

  it("counts a busy only for spacing: no number change", () => {
    assert.deepEqual(outcomeUpdate("busy", numberRow(1, 1, { no_answers: 5 }), NOW), {});
  });

  it("marks a dead number dead", () => {
    assert.deepEqual(outcomeUpdate("dead", numberRow(1, 1), NOW), { dead: 1 });
  });

  it("leaves the number alone after a conversation (the AI's decision sets what's next)", () => {
    assert.deepEqual(outcomeUpdate("talked", numberRow(1, 1, { no_answers: 3 }), NOW), {});
  });

  it("hard-archives a soft-archived number that does not answer on its comeback", () => {
    const soft = numberRow(1, 1, { archived: "soft", archived_at: "2026-08-01T09:00:00Z", no_answers: 6 });
    assert.deepEqual(outcomeUpdate("no_answer", soft, NOW), { no_answers: 7, archived: "hard", archived_at: "2026-12-02T09:00:00.000Z", came_back: 1 });
  });

  it("un-archives a soft-archived number that answered on its comeback, and leaves a busy alone", () => {
    const soft = numberRow(1, 1, { archived: "soft", archived_at: "2026-08-01T09:00:00Z", no_answers: 6 });
    assert.deepEqual(outcomeUpdate("talked", soft, NOW), { archived: "none", archived_at: null, no_answers: 0, came_back: 1 });
    assert.deepEqual(outcomeUpdate("busy", soft, NOW), {});
  });

  it("lets a callback agreed on the comeback call pass rule 3 once the number is un-archived", () => {
    const soft = numberRow(1, 1, { person_id: 1, archived: "soft", archived_at: "2026-11-25T09:00:00Z", no_answers: 6 });
    const callbacks = [callbackRow(1, 1, 1, { person_id: 1 })];
    assert.deepEqual(pickNext(NOW, data({ numbers: [soft], callbacks })), EMPTY);
    const answered: NumberRow = { ...soft, ...outcomeUpdate("talked", soft, NOW) };
    assert.deepEqual(pickNext(NOW, data({ numbers: [answered], callbacks })), { kind: "call", numberId: 1, personId: 1, reason: "callback" });
  });

  it("blocks the company at once on do-not-call", () => {
    assert.deepEqual(doNotCall(NOW, 42, "asked not to be called"), { blocked_at: "2026-12-02T09:00:00.000Z", blocked_reason: "asked not to be called", blocked_call_id: 42 });
  });

  it("archives everyone reachable only on the shared number when its 6th no-answer lands", () => {
    const shared = numberRow(1, 1, { kind: "switchboard", no_answers: 5 });
    const people = [personRow(1, 1), personRow(2, 1)];
    assert.deepEqual(pickNext(NOW, data({ people, numbers: [shared] })), { kind: "call", numberId: 1, personId: 1, reason: "new" });
    const archived: NumberRow = { ...shared, ...outcomeUpdate("no_answer", shared, NOW) };
    assert.deepEqual(pickNext(NOW, data({ people, numbers: [archived] })), EMPTY);
  });

  it("leaves a person with their own number callable when only the shared one is archived", () => {
    const shared = numberRow(1, 1, { kind: "switchboard", archived: "soft", archived_at: "2026-11-25T09:00:00Z" });
    const own = numberRow(2, 1, { person_id: 1, kind: "mobile" });
    const people = [personRow(1, 1), personRow(2, 1)];
    assert.deepEqual(pickNext(NOW, data({ people, numbers: [shared, own] })), { kind: "call", numberId: 2, personId: 1, reason: "new" });
  });

  it("never offers a hard-archived comeback number again", () => {
    const soft = numberRow(1, 1, { person_id: 1, archived: "soft", archived_at: "2026-08-01T09:00:00Z", no_answers: 6 });
    assert.deepEqual(pickNext(NOW, data({ numbers: [soft] })), FIRST_NEW);
    const afterMiss: NumberRow = { ...soft, ...outcomeUpdate("no_answer", soft, NOW) };
    assert.deepEqual(pickNext(new Date("2026-12-10T09:00:00Z"), data({ numbers: [afterMiss] })), EMPTY);
  });
});
