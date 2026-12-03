import type { DatabaseSync } from "node:sqlite";
import type {
  CallRow, Check, CompanyRow, EventTypeChoice, EventTypesAnswer, MeetingAnswer, MeetingBody, PersonRow, ReviewOutput, ReviewRow,
} from "../shared/types.ts";
import { EMAIL_SHAPE } from "../shared/email.ts";
import { enqueueJob } from "./jobs.ts";
import { selectOne } from "./picks.ts";

// cal.com API v2 with a personal key. Reserve at the review, invite only on the founder's tap.
// Endpoints, headers and versions: cal.com's v2 reference pages (slots/reserve-a-slot, bookings/create-a-booking, slots, event-types/get-all-event-types).

export const RESERVATION_MINUTES = 180; // the docs state no maximum; if cal.com caps it, the reservation call fails and says so
export const SLOTS_WINDOW_DAYS = 14;
export const FREE_SLOTS_SHOWN = 6;

const API_BASE = "https://api.cal.com";
const SLOTS_VERSION = "2024-09-04"; // reservations and slots
const BOOKINGS_VERSION = "2026-02-25";
const EVENT_TYPES_VERSION = "2026-06-12";
const TIME_ZONE = "Europe/Berlin";
const DAY_MS = 24 * 60 * 60_000;
const SETTING_KEY = "calcom_event_type";
const FALLBACK_INVITEE = "Gast"; // cal.com needs a name; the call has neither a person nor a company
const REFUSED_STATUSES: readonly number[] = [400, 409]; // the docs name no code for a slot that is gone; anything else is a failure, not a refusal

export const ISO_WITH_ZONE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/; // no zone = a guess about Berlin, so refused

// --- the cal.com edge ---

export type HttpFetch = (url: string, init: RequestInit) => Promise<Response>;

export interface Calcom {
  http: HttpFetch;
  apiKey: string | undefined;
  eventTypeId: () => number | null; // the `setting` row, read when needed: the Start screen changes it while the server runs
}

// No request was made: the key or event type is missing, or the call's state does not allow an invite. Answers 409.
export class MeetingBlocked extends Error {}
// cal.com answered with a failure, or could not be reached. Answers 502.
export class CalcomFailed extends Error {}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export const calendarProblem = (calcom: Calcom): string | null =>
  calcom.apiKey === undefined ? "cal.com key missing" : calcom.eventTypeId() === null ? "pick an event type" : null;

function requireKey(calcom: Calcom): string {
  if (calcom.apiKey === undefined) throw new MeetingBlocked("cal.com key missing");
  return calcom.apiKey;
}

function requireReady(calcom: Calcom): { apiKey: string; eventTypeId: number } {
  const apiKey = requireKey(calcom);
  const eventTypeId = calcom.eventTypeId();
  if (eventTypeId === null) throw new MeetingBlocked("pick an event type");
  return { apiKey, eventTypeId };
}

const utcIso = (time: string): string => {
  const parsed = new Date(time);
  if (Number.isNaN(parsed.getTime())) throw new Error(`"${time}" is not a time`);
  return parsed.toISOString();
};

interface WireAnswer {
  status: number;
  ok: boolean;
  text: string;
}

async function send(calcom: Calcom, apiKey: string, method: "GET" | "POST", path: string, version: string, body?: unknown): Promise<WireAnswer> {
  const headers: Record<string, string> = { Authorization: `Bearer ${apiKey}`, "cal-api-version": version };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  try {
    const response = await calcom.http(`${API_BASE}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, ok: response.ok, text: await response.text() };
  } catch (error) {
    throw new CalcomFailed(`cal.com could not be reached: ${messageOf(error)}`);
  }
}

// cal.com's error envelope carries error.message (their reference, delegation-credential endpoints); anything else is shown as it came.
function detailOf(text: string): string {
  try {
    const parsed: unknown = JSON.parse(text);
    const message = (parsed as { error?: { message?: unknown } } | null)?.error?.message;
    if (typeof message === "string" && message !== "") return message;
  } catch {
    // not JSON: the raw text is the detail
  }
  return text.trim().slice(0, 200) || "no detail";
}

function dataOf(answer: WireAnswer, what: string): unknown {
  if (!answer.ok) throw new CalcomFailed(`cal.com refused the ${what} (${answer.status}): ${detailOf(answer.text)}`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(answer.text);
  } catch {
    throw new CalcomFailed(`cal.com's ${what} answer is not JSON`);
  }
  if (typeof parsed !== "object" || parsed === null || !("data" in parsed)) throw new CalcomFailed(`cal.com's ${what} answer has no data`);
  return parsed.data;
}

const stringField = (data: unknown, field: string, what: string): string => {
  const value = typeof data === "object" && data !== null ? (data as Record<string, unknown>)[field] : undefined;
  if (typeof value !== "string" || value === "") throw new CalcomFailed(`cal.com's ${what} answer has no ${field}`);
  return value;
};

// --- the four calls ---

// Blocks the slot for others for RESERVATION_MINUTES; the uid is kept on the review row.
export async function reserveSlot(calcom: Calcom, start: string): Promise<string> {
  const { apiKey, eventTypeId } = requireReady(calcom);
  const body = { eventTypeId, slotStart: utcIso(start), reservationDuration: RESERVATION_MINUTES };
  const data = dataOf(await send(calcom, apiKey, "POST", "/v2/slots/reservations", SLOTS_VERSION, body), "slot reservation");
  return stringField(data, "reservationUid", "slot reservation");
}

export interface Invitee {
  name: string;
  email: string;
}

export type BookResult = { booked: { uid: string } } | { refused: string };

// cal.com re-checks the slot itself: a slot that is gone comes back as a refusal, and nothing is sent.
export async function bookSlot(calcom: Calcom, invitee: Invitee, start: string): Promise<BookResult> {
  const { apiKey, eventTypeId } = requireReady(calcom);
  const body = { eventTypeId, start: utcIso(start), attendee: { name: invitee.name, email: invitee.email, timeZone: TIME_ZONE, language: "de" } };
  const answer = await send(calcom, apiKey, "POST", "/v2/bookings", BOOKINGS_VERSION, body);
  if (REFUSED_STATUSES.includes(answer.status)) return { refused: `cal.com refused the booking (${answer.status}): ${detailOf(answer.text)}` };
  return { booked: { uid: stringField(dataOf(answer, "booking"), "uid", "booking") } };
}

// The default format's items are `{start}` in the docs' example and `string` in its schema; both are read.
const slotStarts = (day: unknown): string[] => {
  if (!Array.isArray(day)) throw new CalcomFailed("cal.com's slots answer has a day that is not a list");
  return day.map((slot: unknown) => {
    const start = typeof slot === "string" ? slot : (slot as { start?: unknown } | null)?.start;
    if (typeof start !== "string") throw new CalcomFailed("cal.com's slots answer has a slot without a start");
    return start;
  });
};

// The next free slots from `from` on (never before `now`), earliest first.
export async function freeSlots(calcom: Calcom, from: string, now: string): Promise<string[]> {
  const { apiKey, eventTypeId } = requireReady(calcom);
  const windowStart = Math.max(Date.parse(from), Date.parse(now));
  const query = new URLSearchParams({
    eventTypeId: String(eventTypeId),
    start: new Date(windowStart).toISOString(),
    end: new Date(windowStart + SLOTS_WINDOW_DAYS * DAY_MS).toISOString(),
    timeZone: TIME_ZONE,
  });
  const data = dataOf(await send(calcom, apiKey, "GET", `/v2/slots?${query.toString()}`, SLOTS_VERSION), "slots");
  if (typeof data !== "object" || data === null || Array.isArray(data)) throw new CalcomFailed("cal.com's slots answer is not a map of days");
  return Object.values(data)
    .flatMap(slotStarts)
    .filter((start) => Date.parse(start) >= windowStart)
    .sort((first, second) => Date.parse(first) - Date.parse(second))
    .slice(0, FREE_SLOTS_SHOWN);
}

export async function listEventTypes(calcom: Calcom): Promise<EventTypeChoice[]> {
  const apiKey = requireKey(calcom);
  const data = dataOf(await send(calcom, apiKey, "GET", "/v2/event-types", EVENT_TYPES_VERSION), "event types");
  if (!Array.isArray(data)) throw new CalcomFailed("cal.com's event types answer is not a list");
  return data.map((entry: unknown) => {
    const { id, title, lengthInMinutes } = (entry ?? {}) as Record<string, unknown>;
    if (typeof id !== "number" || typeof title !== "string" || typeof lengthInMinutes !== "number") {
      throw new CalcomFailed("cal.com's event types answer has an entry without id, title or length");
    }
    return { id, title, lengthInMinutes };
  });
}

// --- the setting row ---

export function readEventTypeId(db: DatabaseSync): number | null {
  const row = selectOne<{ value: string }>(db, "SELECT value FROM setting WHERE key = ?", SETTING_KEY);
  if (row === undefined) return null;
  const id = Number(row.value);
  if (!Number.isInteger(id) || id < 1) throw new Error(`setting ${SETTING_KEY} holds "${row.value}", not an event type id`);
  return id;
}

export function saveEventTypeId(db: DatabaseSync, id: number): void {
  db.prepare("INSERT INTO setting (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(SETTING_KEY, String(id));
}

// --- the routes' bodies, checked at the edge: a string is the reason for the 400 ---

export function parseMeetingBody(raw: Record<string, unknown>): MeetingBody | string {
  const { email, start } = raw;
  const body: MeetingBody = {};
  if (email !== undefined) {
    if (typeof email !== "string" || !EMAIL_SHAPE.test(email.trim())) return "email must be an address like name@example.com";
    body.email = email.trim();
  }
  if (start !== undefined) {
    if (typeof start !== "string" || !ISO_WITH_ZONE.test(start) || Number.isNaN(Date.parse(start))) {
      return "start must be an ISO 8601 time with a time zone, e.g. 2026-12-03T09:00:00+01:00";
    }
    body.start = start;
  }
  return body;
}

export function parseEventTypeId(raw: Record<string, unknown>): number | string {
  const { id } = raw;
  if (typeof id !== "number" || !Number.isInteger(id) || id < 1) return "id must be a whole number, the event type's id from cal.com";
  return id;
}

// --- what the review screen and the start screen use ---

// A person's own address first (CSV, or one the spoken note taught us); the company's general mailbox is never stored, so never an invitee.
export function inviteEmail(candidates: { typed: string | undefined; person: string | null; spoken: string | null }): string | null {
  for (const candidate of [candidates.typed, candidates.person, candidates.spoken]) {
    const email = candidate?.trim();
    if (email !== undefined && EMAIL_SHAPE.test(email)) return email;
  }
  return null;
}

export function calendarCheck(calcom: Calcom): Check {
  const problem = calendarProblem(calcom);
  if (problem === null) return { name: "cal.com key", status: "ok", text: "cal.com is ready for meetings" };
  return { name: "cal.com key", status: "warn", text: `${problem}: the meeting buttons do not work until this is fixed` };
}

export async function eventTypesAnswer(calcom: Calcom): Promise<EventTypesAnswer> {
  return { eventTypes: await listEventTypes(calcom), selected: calcom.eventTypeId() };
}

const parseAi = (review: ReviewRow): ReviewOutput => JSON.parse(review.ai) as ReviewOutput; // only ever stored after runReview checked it

// The review job's hold on the slot. Without key or event type the review is still complete and the tap says what is missing; a cal.com failure fails the job, which retries.
export async function reserveMeeting(db: DatabaseSync, calcom: Calcom, callId: number): Promise<void> {
  const review = selectOne<ReviewRow>(db, "SELECT * FROM review WHERE call_id = ?", callId);
  if (review === undefined || review.decision !== "meeting" || review.reservation_uid !== null) return;
  const start = parseAi(review).meeting_start;
  if (start === null || calendarProblem(calcom) !== null) return;
  const uid = await reserveSlot(calcom, start);
  db.prepare("UPDATE review SET reservation_uid = ?, meeting_start = ? WHERE call_id = ?").run(uid, utcIso(start), callId);
}

// The founder's tap. null = the call has no review. Sends only when the address and the time are known and cal.com still has the slot.
export async function sendInvite(db: DatabaseSync, calcom: Calcom, callId: number, body: MeetingBody, now: string): Promise<MeetingAnswer | null> {
  const review = selectOne<ReviewRow>(db, "SELECT * FROM review WHERE call_id = ?", callId);
  const call = selectOne<CallRow>(db, "SELECT * FROM call WHERE id = ?", callId);
  if (review === undefined || call === undefined) return null;
  if (review.decision !== "meeting") throw new MeetingBlocked("the decision for this call is not a meeting");
  if (review.invite_sent_at !== null) throw new MeetingBlocked(`the invite for this call was already sent (${review.invite_sent_at})`);
  requireReady(calcom);
  const ai = parseAi(review);
  const person = call.person_id === null ? undefined : selectOne<PersonRow>(db, "SELECT * FROM person WHERE id = ?", call.person_id);
  const company = call.company_id === null ? undefined : selectOne<CompanyRow>(db, "SELECT * FROM company WHERE id = ?", call.company_id);
  const email = inviteEmail({ typed: body.email, person: person?.email ?? null, spoken: ai.email });
  if (email === null) return { refused: "Type the email address for the invite.", freeSlots: [] };
  const start = body.start ?? review.meeting_start ?? ai.meeting_start;
  if (start === null) return { refused: "No meeting time was agreed: pick one of the free slots.", freeSlots: await freeSlots(calcom, now, now) };
  const result = await bookSlot(calcom, { name: person?.name ?? company?.name ?? FALLBACK_INVITEE, email }, start);
  if ("refused" in result) return { refused: result.refused, freeSlots: await freeSlots(calcom, start, now) };
  db.prepare("UPDATE review SET invite_sent_at = ?, meeting_start = ? WHERE call_id = ?").run(now, utcIso(start), callId);
  enqueueJob(db, "brief", callId, now);
  return { booked: { start: utcIso(start), email } };
}
