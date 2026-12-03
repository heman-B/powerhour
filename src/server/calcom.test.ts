import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import type { JobRow, ReviewOutput, ReviewRow } from "../shared/types.ts";
import {
  CalcomFailed, FREE_SLOTS_SHOWN, MeetingBlocked, RESERVATION_MINUTES, bookSlot, calendarCheck, eventTypesAnswer, freeSlots, inviteEmail, listEventTypes,
  parseEventTypeId, parseMeetingBody, readEventTypeId, reserveMeeting, reserveSlot, saveEventTypeId, sendInvite,
} from "./calcom.ts";
import type { Calcom, HttpFetch } from "./calcom.ts";
import { loadConfig } from "./config.ts";
import { openDb } from "./db.ts";
import { importCsv } from "./import.ts";
import { createJobHandlers } from "./jobs.ts";
import { selectAll, selectOne } from "./picks.ts";

const COLUMNS = loadConfig(join(import.meta.dirname, "..", "..", "powerhour.config.json")).csvColumns;
const NOW = "2026-12-02T09:00:00.000Z";
const AGREED = "2026-12-03T09:00:00+01:00"; // Thursday 09:00 Berlin
const AGREED_UTC = "2026-12-03T08:00:00.000Z";
const KEY = "cal_live_test";
const EVENT_TYPE = 42;

// --- the cal.com edge: a fake fetch that records what the code sent ---

interface Sent {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}
interface Answer {
  status: number;
  body: unknown;
}

function fakeHttp(answer: (sent: Sent) => Answer): { http: HttpFetch; sent: Sent[] } {
  const sent: Sent[] = [];
  const http: HttpFetch = async (url, init) => {
    const request: Sent = {
      url,
      method: init.method ?? "GET",
      headers: init.headers as Record<string, string>,
      body: typeof init.body === "string" ? JSON.parse(init.body) : undefined,
    };
    sent.push(request);
    const reply = answer(request);
    return new Response(typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body), { status: reply.status });
  };
  return { http, sent };
}

const ready = (http: HttpFetch, over: Partial<Calcom> = {}): Calcom => ({ http, apiKey: KEY, eventTypeId: () => EVENT_TYPE, ...over });

const RESERVED: Answer = { status: 201, body: { status: "success", data: { reservationUid: "res-1", reservationDuration: RESERVATION_MINUTES } } };
const BOOKED: Answer = { status: 201, body: { status: "success", data: { uid: "booking-1", status: "accepted" } } };
const SLOT_GONE: Answer = { status: 409, body: { status: "error", error: { code: "CONFLICT", message: "slot is no longer available" } } };
const SLOTS: Answer = {
  status: 200,
  body: {
    status: "success",
    data: {
      "2026-12-04": [{ start: "2026-12-04T09:00:00.000+01:00" }],
      "2026-12-03": [{ start: "2026-12-03T10:00:00.000+01:00" }, { start: "2026-12-03T14:00:00.000+01:00" }],
    },
  },
};
const answerByPath = (routes: Record<string, Answer>): ((sent: Sent) => Answer) => (sent) => {
  const reply = routes[`${sent.method} ${new URL(sent.url).pathname}`];
  if (reply === undefined) throw new Error(`unexpected request ${sent.method} ${sent.url}`);
  return reply;
};
const ALL_OK = answerByPath({ "POST /v2/slots/reservations": RESERVED, "POST /v2/bookings": BOOKED, "GET /v2/slots": SLOTS });

// --- the wire ---

describe("reserveSlot", () => {
  it("posts the slot start in UTC with the reservation length of 180 minutes, the key and the slots version, and returns the reservation uid", async () => {
    const { http, sent } = fakeHttp(() => RESERVED);
    assert.equal(await reserveSlot(ready(http), AGREED), "res-1");
    assert.deepEqual(sent, [
      {
        url: "https://api.cal.com/v2/slots/reservations",
        method: "POST",
        headers: { Authorization: `Bearer ${KEY}`, "cal-api-version": "2024-09-04", "Content-Type": "application/json" },
        body: { eventTypeId: EVENT_TYPE, slotStart: AGREED_UTC, reservationDuration: 180 },
      },
    ]);
  });

  it("holds the plan's reservation length of 180 minutes", () => {
    assert.equal(RESERVATION_MINUTES, 180);
  });

  it("fails with cal.com's own message when it refuses the reservation", async () => {
    const { http } = fakeHttp(() => ({ status: 400, body: { status: "error", error: { code: "BAD", message: "reservationDuration is too long" } } }));
    await assert.rejects(reserveSlot(ready(http), AGREED), (error: Error) => error instanceof CalcomFailed && /400.*reservationDuration is too long/.test(error.message));
  });

  it("fails when the answer carries no reservationUid", async () => {
    const { http } = fakeHttp(() => ({ status: 201, body: { status: "success", data: {} } }));
    await assert.rejects(reserveSlot(ready(http), AGREED), /no reservationUid/);
  });

  it("fails loudly on a start that is no time, before any request", async () => {
    const { http, sent } = fakeHttp(() => RESERVED);
    await assert.rejects(reserveSlot(ready(http), "Donnerstag um neun"), /is not a time/);
    assert.equal(sent.length, 0);
  });
});

describe("bookSlot", () => {
  const invitee = { name: "Anna Weber", email: "anna@example.com" };

  it("posts the attendee with Berlin and German, the start in UTC, the key and the bookings version, and returns the booking uid", async () => {
    const { http, sent } = fakeHttp(() => BOOKED);
    assert.deepEqual(await bookSlot(ready(http), invitee, AGREED), { booked: { uid: "booking-1" } });
    assert.deepEqual(sent, [
      {
        url: "https://api.cal.com/v2/bookings",
        method: "POST",
        headers: { Authorization: `Bearer ${KEY}`, "cal-api-version": "2026-02-25", "Content-Type": "application/json" },
        body: {
          eventTypeId: EVENT_TYPE,
          start: AGREED_UTC,
          attendee: { name: "Anna Weber", email: "anna@example.com", timeZone: "Europe/Berlin", language: "de" },
        },
      },
    ]);
  });

  it("answers refused with cal.com's reason for a slot that is gone (409) or a request it rejects (400), and sends once", async () => {
    for (const status of [409, 400]) {
      const { http, sent } = fakeHttp(() => ({ ...SLOT_GONE, status }));
      const result = await bookSlot(ready(http), invitee, AGREED);
      assert.deepEqual(result, { refused: `cal.com refused the booking (${status}): slot is no longer available` });
      assert.equal(sent.length, 1);
    }
  });

  it("fails, not refuses, when cal.com errors (500), rejects the key (401) or cannot be reached", async () => {
    for (const status of [500, 401]) {
      const { http } = fakeHttp(() => ({ status, body: "gateway trouble" }));
      await assert.rejects(bookSlot(ready(http), invitee, AGREED), (error: Error) => error instanceof CalcomFailed && error.message.includes(String(status)));
    }
    await assert.rejects(bookSlot(ready(async () => Promise.reject(new Error("ECONNRESET"))), invitee, AGREED), /could not be reached: ECONNRESET/);
  });

  it("fails when a booking is accepted without a uid", async () => {
    const { http } = fakeHttp(() => ({ status: 201, body: { status: "success", data: {} } }));
    await assert.rejects(bookSlot(ready(http), invitee, AGREED), /no uid/);
  });
});

describe("freeSlots", () => {
  it("asks for the event type's slots in Berlin over 14 days from the later of the wanted time and now, and answers the earliest first", async () => {
    const { http, sent } = fakeHttp(() => SLOTS);
    const slots = await freeSlots(ready(http), AGREED, NOW);
    assert.deepEqual(slots, ["2026-12-03T10:00:00.000+01:00", "2026-12-03T14:00:00.000+01:00", "2026-12-04T09:00:00.000+01:00"]);
    const [request] = sent;
    assert.equal(request?.method, "GET");
    assert.equal(request?.headers["cal-api-version"], "2024-09-04");
    assert.equal(request?.headers.Authorization, `Bearer ${KEY}`);
    const url = new URL(request?.url ?? "");
    assert.equal(url.pathname, "/v2/slots");
    assert.deepEqual(Object.fromEntries(url.searchParams), {
      eventTypeId: "42", start: AGREED_UTC, end: "2026-12-17T08:00:00.000Z", timeZone: "Europe/Berlin",
    });
  });

  it("starts at now when the wanted time has passed, and drops slots before the start", async () => {
    const { http, sent } = fakeHttp(() => ({ status: 200, body: { data: { "2026-12-02": ["2026-12-02T08:00:00.000Z", "2026-12-02T12:00:00.000Z"] } } }));
    assert.deepEqual(await freeSlots(ready(http), "2026-11-20T09:00:00Z", NOW), ["2026-12-02T12:00:00.000Z"]);
    assert.equal(new URL(sent[0]?.url ?? "").searchParams.get("start"), NOW);
  });

  it("shows at most 6 slots", async () => {
    const day = Array.from({ length: 10 }, (_, hour) => ({ start: `2026-12-03T${String(hour + 8).padStart(2, "0")}:00:00.000+01:00` }));
    const { http } = fakeHttp(() => ({ status: 200, body: { data: { "2026-12-03": day } } }));
    assert.equal(FREE_SLOTS_SHOWN, 6);
    assert.equal((await freeSlots(ready(http), AGREED, NOW)).length, 6);
  });

  it("answers an empty list when cal.com has no free slot", async () => {
    const { http } = fakeHttp(() => ({ status: 200, body: { status: "success", data: {} } }));
    assert.deepEqual(await freeSlots(ready(http), AGREED, NOW), []);
  });

  it("fails on an answer that is not a map of days", async () => {
    const { http } = fakeHttp(() => ({ status: 200, body: { data: ["2026-12-03T09:00:00Z"] } }));
    await assert.rejects(freeSlots(ready(http), AGREED, NOW), /not a map of days/);
  });
});

describe("listEventTypes", () => {
  it("reads id, title and length with the event types version, asking for the key only", async () => {
    const { http, sent } = fakeHttp(() => ({ status: 200, body: { status: "success", data: [{ id: 7, title: "Kennenlernen", lengthInMinutes: 30, slug: "x", hidden: false }] } }));
    assert.deepEqual(await listEventTypes(ready(http, { eventTypeId: () => null })), [{ id: 7, title: "Kennenlernen", lengthInMinutes: 30 }]);
    assert.equal(sent[0]?.url, "https://api.cal.com/v2/event-types");
    assert.equal(sent[0]?.headers["cal-api-version"], "2026-06-12");
  });

  it("fails on an entry without a title", async () => {
    const { http } = fakeHttp(() => ({ status: 200, body: { data: [{ id: 7, lengthInMinutes: 30 }] } }));
    await assert.rejects(listEventTypes(ready(http)), /without id, title or length/);
  });

  it("answers the list with the picked event type, null when none is picked", async () => {
    const { http } = fakeHttp(() => ({ status: 200, body: { data: [{ id: 42, title: "Kennenlernen", lengthInMinutes: 30 }] } }));
    assert.equal((await eventTypesAnswer(ready(http))).selected, 42);
    assert.equal((await eventTypesAnswer(ready(http, { eventTypeId: () => null }))).selected, null);
  });
});

// --- the setting row, the bodies, the start check ---

describe("event type setting", () => {
  it("is null before a pick, then holds the pick and takes a new one over", () => {
    const db = openDb(":memory:");
    assert.equal(readEventTypeId(db), null);
    saveEventTypeId(db, 42);
    assert.equal(readEventTypeId(db), 42);
    saveEventTypeId(db, 7);
    assert.equal(readEventTypeId(db), 7);
    assert.equal(selectOne<{ n: number }>(db, "SELECT count(*) AS n FROM setting")?.n, 1);
  });

  it("fails loudly when the stored value is not an event type id", () => {
    const db = openDb(":memory:");
    db.prepare("INSERT INTO setting (key, value) VALUES ('calcom_event_type', 'abc')").run();
    assert.throws(() => readEventTypeId(db), /not an event type id/);
  });
});

describe("route bodies", () => {
  it("parseMeetingBody takes an empty body, a trimmed email and a start with a zone", () => {
    assert.deepEqual(parseMeetingBody({}), {});
    assert.deepEqual(parseMeetingBody({ email: " anna@example.com ", start: "2026-12-03T09:00:00.000+01:00" }), { email: "anna@example.com", start: "2026-12-03T09:00:00.000+01:00" });
  });

  const badMeetings: [string, Record<string, unknown>, RegExp][] = [
    ["an email that is not text", { email: 4 }, /email must be an address/],
    ["an empty email", { email: "  " }, /email must be an address/],
    ["an email without a domain dot", { email: "anna@example" }, /email must be an address/],
    ["an email with a space inside", { email: "an na@example.org" }, /email must be an address/],
    ["a start that is not text", { start: 1764748800 }, /start must be an ISO 8601 time with a time zone/],
    ["a start without a time zone", { start: "2026-12-03T09:00:00" }, /start must be an ISO 8601 time with a time zone/],
    ["a start in words", { start: "Donnerstag um neun" }, /start must be an ISO 8601 time with a time zone/],
    ["a start that is no date", { start: "2026-13-03T09:00:00Z" }, /start must be an ISO 8601 time with a time zone/],
  ];
  for (const [name, body, reason] of badMeetings) {
    it(`parseMeetingBody refuses ${name}`, () => {
      assert.match(String(parseMeetingBody(body)), reason);
    });
  }

  it("parseEventTypeId takes a whole number from 1 and refuses anything else", () => {
    assert.equal(parseEventTypeId({ id: 7 }), 7);
    for (const id of ["7", 0, -3, 1.5, null, undefined]) assert.match(String(parseEventTypeId({ id })), /id must be a whole number/, String(id));
  });
});

describe("calendarCheck", () => {
  const unused = ready(async () => Promise.reject(new Error("no request expected")));

  it("warns when the key is missing, never fails", () => {
    const check = calendarCheck({ ...unused, apiKey: undefined });
    assert.deepEqual([check.name, check.status], ["cal.com key", "warn"]);
    assert.match(check.text, /cal\.com key missing/);
  });

  it("warns to pick an event type when only that is missing", () => {
    const check = calendarCheck({ ...unused, eventTypeId: () => null });
    assert.equal(check.status, "warn");
    assert.match(check.text, /pick an event type/);
  });

  it("is ok with key and event type", () => {
    assert.equal(calendarCheck(unused).status, "ok");
  });
});

describe("inviteEmail", () => {
  const cases: [string, Parameters<typeof inviteEmail>[0], string | null][] = [
    ["what I typed, over the stored and spoken ones", { typed: "typed@example.org", person: "csv@example.org", spoken: "said@example.org" }, "typed@example.org"],
    ["the person's stored address, over the spoken one", { typed: undefined, person: "csv@example.org", spoken: "said@example.org" }, "csv@example.org"],
    ["the spoken address when the person has none", { typed: undefined, person: null, spoken: " said@example.org " }, "said@example.org"],
    ["a spoken address that is not an address, skipped", { typed: undefined, person: null, spoken: "anna at firma" }, null],
    ["nothing anywhere", { typed: undefined, person: null, spoken: null }, null],
    ["a blank stored address, skipped", { typed: undefined, person: "  ", spoken: null }, null],
  ];
  for (const [name, candidates, expected] of cases) {
    it(`uses ${name}`, () => {
      assert.equal(inviteEmail(candidates), expected);
    });
  }
});

// --- the database side: a real db, the cal.com edge faked ---

const reviewOutput = (over: Partial<ReviewOutput> = {}): ReviewOutput => ({
  who: "prospect", gatekeeper: null, direct_line: null, email: null, prospect_cares: [], objections: [], signals: [], me_well: [], me_fix: [], next_steps: [],
  decision: "meeting", reason: "Termin vereinbart", callback_at: null, meeting_start: AGREED, email_draft: null, summary: "Termin Donnerstag", ...over,
});

function insert(db: DatabaseSync, table: string, values: Record<string, SQLInputValue>): number {
  const columns = Object.keys(values);
  return Number(db.prepare(`INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`).run(...Object.values(values)).lastInsertRowid);
}

interface World {
  db: DatabaseSync;
  callId: number;
}

// A company with one person (name Anna Weber, email as given) imported from a real CSV that also carries a general_email column.
function world(personEmail: string, over: { decision?: string; ai?: ReviewOutput; person?: boolean } = {}): World {
  const db = openDb(":memory:");
  const rows = over.person === false ? "Firma Eins;030 23125111;info@example.com;;;" : `Firma Eins;030 23125111;info@example.com;Anna Weber;Geschäftsführerin;${personEmail}`;
  importCsv(db, `company_name;switchboard;general_email;name;role;email\n${rows}\n`, COLUMNS, tmpdir());
  const companyId = selectOne<{ id: number }>(db, "SELECT id FROM company")?.id ?? 0;
  const personId = selectOne<{ id: number }>(db, "SELECT id FROM person")?.id ?? null;
  const callId = insert(db, "call", {
    e164: "+493023125112", direction: "out", started_at: "2026-12-02T08:00:00.000Z", answered_at: "2026-12-02T08:00:10.000Z", ended_at: "2026-12-02T08:03:00.000Z",
    result: "talked", company_id: companyId, person_id: personId, transcript_mic: "[]", transcript_note: "[]",
  });
  const ai = over.ai ?? reviewOutput();
  insert(db, "review", { call_id: callId, ai: JSON.stringify(ai), decision: over.decision ?? ai.decision, reason: ai.reason });
  return { db, callId };
}

const reviewRow = (db: DatabaseSync, callId: number): ReviewRow => {
  const row = selectOne<ReviewRow>(db, "SELECT * FROM review WHERE call_id = ?", callId);
  assert.ok(row !== undefined);
  return { ...row };
};

describe("sendInvite", () => {
  it("books the agreed time for the person's stored address, marks the invite sent, and sends one request", async () => {
    const { db, callId } = world("anna@example.com");
    const { http, sent } = fakeHttp(ALL_OK);
    const answer = await sendInvite(db, ready(http), callId, {}, NOW);
    assert.deepEqual(answer, { booked: { start: AGREED_UTC, email: "anna@example.com" } });
    assert.deepEqual(sent.map((request) => `${request.method} ${new URL(request.url).pathname}`), ["POST /v2/bookings"]);
    assert.deepEqual(sent[0]?.body, {
      eventTypeId: EVENT_TYPE,
      start: AGREED_UTC,
      attendee: { name: "Anna Weber", email: "anna@example.com", timeZone: "Europe/Berlin", language: "de" },
    });
    const row = reviewRow(db, callId);
    assert.deepEqual([row.invite_sent_at, row.meeting_start], [NOW, AGREED_UTC]);
  });

  it("answers refused with free slots when the slot is gone, sends nothing more, and leaves the invite unsent", async () => {
    const { db, callId } = world("anna@example.com");
    const { http, sent } = fakeHttp(answerByPath({ "POST /v2/bookings": SLOT_GONE, "GET /v2/slots": SLOTS }));
    const answer = await sendInvite(db, ready(http), callId, {}, NOW);
    assert.deepEqual(answer, {
      refused: "cal.com refused the booking (409): slot is no longer available",
      freeSlots: ["2026-12-03T10:00:00.000+01:00", "2026-12-03T14:00:00.000+01:00", "2026-12-04T09:00:00.000+01:00"],
    });
    assert.deepEqual(sent.map((request) => `${request.method} ${new URL(request.url).pathname}`), ["POST /v2/bookings", "GET /v2/slots"]);
    assert.equal(reviewRow(db, callId).invite_sent_at, null);
  });

  it("refuses with 'type the email' and sends nothing when no email exists anywhere", async () => {
    const { db, callId } = world("");
    const { http, sent } = fakeHttp(ALL_OK);
    assert.deepEqual(await sendInvite(db, ready(http), callId, {}, NOW), { refused: "Type the email address for the invite.", freeSlots: [] });
    assert.equal(sent.length, 0);
    assert.equal(reviewRow(db, callId).invite_sent_at, null);
  });

  it("still asks for the email when the CSV carried only the company's general_email, and the import stored it nowhere", async () => {
    const { db, callId } = world("");
    assert.equal(selectOne<{ email: string | null }>(db, "SELECT email FROM person")?.email, null);
    const { http, sent } = fakeHttp(ALL_OK);
    const answer = await sendInvite(db, ready(http), callId, {}, NOW);
    assert.ok(answer !== null && "refused" in answer && /Type the email/.test(answer.refused));
    assert.equal(sent.length, 0);
    const { db: noPersonDb, callId: noPersonCall } = world("", { person: false });
    const second = await sendInvite(noPersonDb, ready(http), noPersonCall, {}, NOW);
    assert.ok(second !== null && "refused" in second);
    assert.equal(sent.length, 0);
    assert.equal(selectOne<{ n: number }>(noPersonDb, "SELECT count(*) AS n FROM person WHERE email LIKE '%info@%'")?.n, 0);
  });

  it("books for the address the spoken note taught when the person has none, and for the one I typed over both", async () => {
    const spoken = world("", { ai: reviewOutput({ email: "anna.weber@example.com" }) });
    const first = fakeHttp(ALL_OK);
    assert.deepEqual(await sendInvite(spoken.db, ready(first.http), spoken.callId, {}, NOW), { booked: { start: AGREED_UTC, email: "anna.weber@example.com" } });

    const typed = world("csv@example.com", { ai: reviewOutput({ email: "said@example.com" }) });
    const second = fakeHttp(ALL_OK);
    const answer = await sendInvite(typed.db, ready(second.http), typed.callId, { email: "typed@example.com" }, NOW);
    assert.deepEqual(answer, { booked: { start: AGREED_UTC, email: "typed@example.com" } });
    assert.equal((second.sent[0]?.body as { attendee: { email: string } }).attendee.email, "typed@example.com");
  });

  it("books the free slot I picked instead of the agreed time", async () => {
    const { db, callId } = world("anna@example.com");
    const { http, sent } = fakeHttp(ALL_OK);
    const answer = await sendInvite(db, ready(http), callId, { start: "2026-12-04T09:00:00.000+01:00" }, NOW);
    assert.deepEqual(answer, { booked: { start: "2026-12-04T08:00:00.000Z", email: "anna@example.com" } });
    assert.equal((sent[0]?.body as { start: string }).start, "2026-12-04T08:00:00.000Z");
  });

  it("offers free slots, books nothing, when no time was agreed and none was picked", async () => {
    const { db, callId } = world("anna@example.com", { ai: reviewOutput({ meeting_start: null }) });
    const { http, sent } = fakeHttp(ALL_OK);
    const answer = await sendInvite(db, ready(http), callId, {}, NOW);
    assert.ok(answer !== null && "refused" in answer);
    assert.match(answer.refused, /No meeting time was agreed/);
    assert.equal(answer.freeSlots.length, 3);
    assert.deepEqual(sent.map((request) => request.method), ["GET"]);
  });

  it("says 'cal.com key missing' and sends nothing without a key, 'pick an event type' without one", async () => {
    const { db, callId } = world("anna@example.com");
    const { http, sent } = fakeHttp(ALL_OK);
    await assert.rejects(sendInvite(db, ready(http, { apiKey: undefined }), callId, {}, NOW), (error: Error) => error instanceof MeetingBlocked && error.message === "cal.com key missing");
    await assert.rejects(sendInvite(db, ready(http, { eventTypeId: () => null }), callId, {}, NOW), (error: Error) => error instanceof MeetingBlocked && error.message === "pick an event type");
    assert.equal(sent.length, 0);
  });

  it("refuses a second invite for the same call and a call whose decision is not a meeting, sending nothing", async () => {
    const { db, callId } = world("anna@example.com");
    const { http, sent } = fakeHttp(ALL_OK);
    await sendInvite(db, ready(http), callId, {}, NOW);
    await assert.rejects(sendInvite(db, ready(http), callId, {}, NOW), /already sent/);
    const other = world("anna@example.com", { ai: reviewOutput({ decision: "email", meeting_start: null }) });
    await assert.rejects(sendInvite(other.db, ready(http), other.callId, {}, NOW), /not a meeting/);
    assert.equal(sent.length, 1);
  });

  it("answers null for a call that has no review", async () => {
    const { db } = world("anna@example.com");
    const { http, sent } = fakeHttp(ALL_OK);
    assert.equal(await sendInvite(db, ready(http), 99, {}, NOW), null);
    assert.equal(sent.length, 0);
  });

  it("names the invitee after the company when the call has no person, and after 'Gast' when it has neither", async () => {
    const withCompany = world("", { person: false });
    const first = fakeHttp(ALL_OK);
    await sendInvite(withCompany.db, ready(first.http), withCompany.callId, { email: "info@example.com" }, NOW);
    assert.equal((first.sent[0]?.body as { attendee: { name: string } }).attendee.name, "Firma Eins");

    const bare = openDb(":memory:");
    const callId = insert(bare, "call", { e164: "+493023125112", direction: "in", started_at: NOW, result: "talked" });
    insert(bare, "review", { call_id: callId, ai: JSON.stringify(reviewOutput()), decision: "meeting", reason: "r" });
    const second = fakeHttp(ALL_OK);
    await sendInvite(bare, ready(second.http), callId, { email: "x@example.org" }, NOW);
    assert.equal((second.sent[0]?.body as { attendee: { name: string } }).attendee.name, "Gast");
  });

  it("a cal.com failure leaves the invite unsent and surfaces as a failure", async () => {
    const { db, callId } = world("anna@example.com");
    const { http } = fakeHttp(() => ({ status: 503, body: "down" }));
    await assert.rejects(sendInvite(db, ready(http), callId, {}, NOW), CalcomFailed);
    assert.equal(reviewRow(db, callId).invite_sent_at, null);
  });

  describe("the brief job", () => {
    const jobsOf = (db: DatabaseSync): string[] => selectAll<JobRow>(db, "SELECT * FROM job ORDER BY id").map((row) => `${row.kind} call ${row.call_id} ${row.status} ${row.next_at}`);

    it("queues one brief job for the call once the invite is sent", async () => {
      const { db, callId } = world("anna@example.com");
      await sendInvite(db, ready(fakeHttp(ALL_OK).http), callId, {}, NOW);
      assert.deepEqual(jobsOf(db), [`brief call ${callId} queued ${NOW}`]);
    });

    it("queues nothing when the invite is refused: no email, no time, or the slot taken", async () => {
      const noEmail = world("");
      await sendInvite(noEmail.db, ready(fakeHttp(ALL_OK).http), noEmail.callId, {}, NOW);
      const noTime = world("anna@example.com", { ai: reviewOutput({ meeting_start: null }) });
      await sendInvite(noTime.db, ready(fakeHttp(ALL_OK).http), noTime.callId, {}, NOW);
      const taken = world("anna@example.com");
      await sendInvite(taken.db, ready(fakeHttp(answerByPath({ "POST /v2/bookings": SLOT_GONE, "GET /v2/slots": SLOTS })).http), taken.callId, {}, NOW);
      for (const { db } of [noEmail, noTime, taken]) assert.deepEqual(jobsOf(db), []);
    });

    it("queues nothing when cal.com fails or the tap is refused for a missing key or a decision that is no meeting", async () => {
      const failed = world("anna@example.com");
      await assert.rejects(sendInvite(failed.db, ready(fakeHttp(() => ({ status: 503, body: "down" })).http), failed.callId, {}, NOW), CalcomFailed);
      const noKey = world("anna@example.com");
      await assert.rejects(sendInvite(noKey.db, ready(fakeHttp(ALL_OK).http, { apiKey: undefined }), noKey.callId, {}, NOW), MeetingBlocked);
      const email = world("anna@example.com", { ai: reviewOutput({ decision: "email", meeting_start: null }) });
      await assert.rejects(sendInvite(email.db, ready(fakeHttp(ALL_OK).http), email.callId, {}, NOW), MeetingBlocked);
      for (const { db } of [failed, noKey, email]) assert.deepEqual(jobsOf(db), []);
    });

    it("a second invite is refused and queues no second job", async () => {
      const { db, callId } = world("anna@example.com");
      const { http } = fakeHttp(ALL_OK);
      await sendInvite(db, ready(http), callId, {}, NOW);
      await assert.rejects(sendInvite(db, ready(http), callId, {}, "2026-12-02T10:00:00.000Z"), /already sent/);
      assert.deepEqual(jobsOf(db), [`brief call ${callId} queued ${NOW}`]);
    });
  });
});

describe("reserveMeeting and the review job", () => {
  it("reserves the agreed slot and keeps the uid and the start in UTC", async () => {
    const { db, callId } = world("anna@example.com");
    const { http, sent } = fakeHttp(ALL_OK);
    await reserveMeeting(db, ready(http), callId);
    assert.equal(sent.length, 1);
    const row = reviewRow(db, callId);
    assert.deepEqual([row.reservation_uid, row.meeting_start, row.invite_sent_at], ["res-1", AGREED_UTC, null]);
  });

  it("does nothing for other decisions, with no agreed time, or with a reservation already held", async () => {
    const { http, sent } = fakeHttp(ALL_OK);
    const email = world("a@example.org", { ai: reviewOutput({ decision: "email", meeting_start: null }) });
    await reserveMeeting(email.db, ready(http), email.callId);
    const noTime = world("a@example.org", { ai: reviewOutput({ meeting_start: null }) });
    await reserveMeeting(noTime.db, ready(http), noTime.callId);
    const held = world("a@example.org");
    held.db.prepare("UPDATE review SET reservation_uid = 'old'").run();
    await reserveMeeting(held.db, ready(http), held.callId);
    assert.equal(sent.length, 0);
    assert.equal(reviewRow(held.db, held.callId).reservation_uid, "old");
  });

  it("skips quietly without a key or an event type: the review stays complete and the tap says what is missing", async () => {
    const { db, callId } = world("anna@example.com");
    const { http, sent } = fakeHttp(ALL_OK);
    await reserveMeeting(db, ready(http, { apiKey: undefined }), callId);
    await reserveMeeting(db, ready(http, { eventTypeId: () => null }), callId);
    assert.equal(sent.length, 0);
    assert.equal(reviewRow(db, callId).reservation_uid, null);
  });

  function jobWorld(calcom: Calcom): { db: DatabaseSync; callId: number; modelCalls: number[]; run: () => Promise<void> } {
    const db = openDb(":memory:");
    const callId = insert(db, "call", {
      e164: "+493023125112", direction: "out", started_at: "2026-12-02T08:00:00.000Z", answered_at: "2026-12-02T08:00:10.000Z", ended_at: "2026-12-02T08:03:00.000Z",
      result: "talked", transcript_mic: "[]", transcript_note: "[]",
    });
    const modelCalls: number[] = [];
    const handlers = createJobHandlers({
      db, now: () => NOW, audioDir: "unused", whisperModel: "unused", calcom,
      whisper: async () => Promise.reject(new Error("transcribe is not run here")),
      fix: async () => Promise.reject(new Error("fix is not run here")),
      worst: async () => Promise.reject(new Error("worst is not run here")),
      prep: async () => Promise.reject(new Error("prep is not run here")),
      brief: async () => Promise.reject(new Error("brief is not run here")),
      icpLibrary: () => null,
      founder: () => "",
      emailTips: () => [],
      tips: () => [],
      meetingTips: () => [],
      review: async () => {
        modelCalls.push(callId);
        return reviewOutput();
      },
    });
    return { db, callId, modelCalls, run: () => handlers.review(callId) };
  }

  it("the review job holds the slot and never books: the only request is the reservation", async () => {
    const { http, sent } = fakeHttp(ALL_OK);
    const { db, callId, run } = jobWorld(ready(http));
    await run();
    assert.deepEqual(sent.map((request) => `${request.method} ${new URL(request.url).pathname}`), ["POST /v2/slots/reservations"]);
    const row = reviewRow(db, callId);
    assert.deepEqual([row.decision, row.reservation_uid, row.invite_sent_at], ["meeting", "res-1", null]);
  });

  it("a reservation that failed is tried again on the job's rerun without asking the model twice", async () => {
    let cal = 0;
    const { http, sent } = fakeHttp(() => (++cal === 1 ? { status: 503, body: "down" } : RESERVED));
    const { db, callId, modelCalls, run } = jobWorld(ready(http));
    await assert.rejects(run(), CalcomFailed);
    assert.equal(reviewRow(db, callId).decision, "meeting"); // the review is stored; only the hold is missing
    assert.equal(reviewRow(db, callId).reservation_uid, null);
    await run();
    assert.equal(reviewRow(db, callId).reservation_uid, "res-1");
    assert.equal(modelCalls.length, 1);
    assert.equal(sent.length, 2);
  });
});
