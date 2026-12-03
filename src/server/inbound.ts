import type { DatabaseSync } from "node:sqlite";
import type { CallRow, CompanyRow, NumberRow } from "../shared/types.ts";
import { berlinTime, daypartOf } from "./days.ts";
import { normalizePhone } from "./import.ts";
import type { CallLogRow } from "./phone.ts";
import { closeCall, selectOne, sessionIcpOf } from "./picks.ts";

// The database side of a call that rings in: its row, its miss, its callback.

// The live detection stamps a call when the poll saw it, the call log when it rang: one miss seen both ways is one call.
const MISSED_MATCH_MS = 60_000;
const isoAt = (ms: number): string => new Date(ms).toISOString();

// A caller's number as the network or the call log wrote it; what is no phone number (withheld = "") stays as it is.
function inboundNumber(raw: string): string {
  const normalized = normalizePhone(raw);
  return "e164" in normalized ? normalized.e164 : raw;
}

// A number on no list still gets its row, so no call is lost; the first number with this e164 is the record (a shared switchboard can be on several).
// call.icp = the first ICP of the running session that matches the firm; outside a session, or with none matching, null.
export function openInboundCall(db: DatabaseSync, sessionId: number | null, rawNumber: string, startedAt: string): CallRow {
  const e164 = inboundNumber(rawNumber);
  const number = selectOne<NumberRow>(db, "SELECT * FROM number WHERE e164 = ? ORDER BY id LIMIT 1", e164);
  const company = number === undefined ? undefined : selectOne<CompanyRow>(db, "SELECT * FROM company WHERE id = ?", number.company_id);
  const icp = sessionId === null || company === undefined ? null : sessionIcpOf(db, sessionId, company);
  const moment = berlinTime(new Date(startedAt));
  const { lastInsertRowid } = db
    .prepare(
      `INSERT INTO call (session_id, e164, number_id, company_id, person_id, icp, direction, started_at, daypart, weekday)
       VALUES (?, ?, ?, ?, ?, ?, 'in', ?, ?, ?)`,
    )
    .run(sessionId, e164, number?.id ?? null, number?.company_id ?? null, number?.person_id ?? null, icp, startedAt, daypartOf(moment.minutes), moment.weekday);
  const row = selectOne<CallRow>(db, "SELECT * FROM call WHERE id = ?", Number(lastInsertRowid));
  if (row === undefined) throw new Error(`call ${String(lastInsertRowid)} not found after its insert`);
  return row;
}

// Closed as missed_in; a number on a list also gets a callback, unless one for it is still open (two misses are one call back).
export function recordMissedCall(db: DatabaseSync, call: CallRow, endedAt: string): void {
  closeCall(db, call.id, { result: "missed_in", answeredAt: null, endedAt }, endedAt);
  if (call.number_id === null || call.company_id === null) return;
  const open = selectOne<{ id: number }>(db, "SELECT id FROM callback WHERE number_id = ? AND kind = 'missed_in' AND done_call_id IS NULL", call.number_id);
  if (open !== undefined) return;
  db.prepare("INSERT INTO callback (company_id, person_id, number_id, due_at, kind) VALUES (?, ?, ?, ?, 'missed_in')").run(
    call.company_id,
    call.person_id,
    call.number_id,
    call.started_at,
  );
}

// A restart cannot know whether the call that was ringing in got answered: it counts as missed, and the call log at the next start settles it.
// A call that is already closed is left alone.
export function closeInboundCallAsMissed(db: DatabaseSync, callId: number, endedAt: string): void {
  const call = selectOne<CallRow>(db, "SELECT * FROM call WHERE id = ? AND direction = 'in' AND result IS NULL", callId);
  if (call !== undefined) recordMissedCall(db, call, endedAt);
}

// Missed calls from the prepaid SIM's call log. A miss that already has its call row (key: call-log date + number) is not added twice.
export function importMissedCalls(db: DatabaseSync, missed: CallLogRow[]): void {
  for (const row of missed) {
    const seen = selectOne<{ id: number }>(
      db,
      "SELECT id FROM call WHERE direction = 'in' AND result = 'missed_in' AND e164 = ? AND started_at BETWEEN ? AND ?",
      inboundNumber(row.number),
      isoAt(row.date - MISSED_MATCH_MS),
      isoAt(row.date + MISSED_MATCH_MS),
    );
    if (seen !== undefined) continue;
    const startedAt = isoAt(row.date);
    recordMissedCall(db, openInboundCall(db, null, row.number, startedAt), startedAt);
  }
}
