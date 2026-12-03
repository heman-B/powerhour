import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import type { AskFor, CallResult, CallRow, CallView, CallbackRow, CompanyRow, HistoryEntry, NumberRow, PersonRow, PickData, PickResult, ReviewInput, ReviewOutput, StartAnswer } from "../shared/types.ts";
import { berlinTime, daypartOf } from "./days.ts";
import { icpOf, leftOutOf, readIcps, takes } from "./icp.ts";
import { countCallable, outcomeUpdate } from "./rules.ts";
import type { NumberUpdate } from "./rules.ts";

// The database side of the who-is-next rules: what pickNext reads, what a finished call writes back, what the call screen shows.

export function selectAll<T>(db: DatabaseSync, sql: string, ...params: SQLInputValue[]): T[] {
  return db.prepare(sql).all(...params) as unknown as T[];
}

export function selectOne<T>(db: DatabaseSync, sql: string, ...params: SQLInputValue[]): T | undefined {
  return db.prepare(sql).get(...params) as unknown as T | undefined;
}

const requireRow = <T>(row: T | undefined, what: string): T => {
  if (row === undefined) throw new Error(`${what} not found`);
  return row;
};

export type PickTarget = Extract<PickResult, { kind: "call" }>;

// --- reading for pickNext ---

// Calling hours per ICP come from the ICP library; until then every ICP uses the default 08:00–18:00.
// All calls are loaded, not only the chosen numbers': rule 7 counts every dial the line made today.
// A firm belongs to the first of `icps` (rotation order) that takes it, judged against every stored ICP;
// the firms no chosen ICP takes are not loaded.
export function loadPickData(db: DatabaseSync, sessionId: number, icps: string[]): PickData {
  const stored = readIcps(db);
  const chosen = icps.map((name) => {
    const found = stored.find((icp) => icp.name === name);
    if (found === undefined) throw new Error(`ICP "${name}" not found`);
    return found;
  });
  const everyCompany = selectAll<CompanyRow>(db, "SELECT * FROM company ORDER BY id");
  const placed = icpOf(everyCompany, chosen, stored);
  const companies = everyCompany.filter((company) => company.id in placed);
  const kept = new Set(companies.map((company) => company.id));
  const people = selectAll<PersonRow>(db, "SELECT * FROM person ORDER BY id").filter((person) => kept.has(person.company_id));
  const numbers = selectAll<NumberRow>(db, "SELECT * FROM number ORDER BY id").filter((number) => kept.has(number.company_id));
  const calls = selectAll<CallRow>(db, "SELECT * FROM call ORDER BY id");
  const callbacks = selectAll<CallbackRow>(db, "SELECT * FROM callback ORDER BY id"); // open ones and the done ones, whose call is in `calls`
  return { sessionId, icps, icpOf: placed, callingHours: {}, companies, people, numbers, calls, callbacks };
}

export const icpNames = (db: DatabaseSync): string[] => readIcps(db).map((icp) => icp.name);

// The stored ICPs with the number of firms each takes: a session over one that takes none would end at once.
export function icpFirmCounts(db: DatabaseSync): { name: string; firms: number }[] {
  const companies = selectAll<CompanyRow>(db, "SELECT * FROM company");
  const stored = readIcps(db);
  return stored.map((icp) => ({ name: icp.name, firms: companies.filter((company) => takes(company, icp, stored)).length }));
}

// 0 is "no session": the start screen asks before one exists. unknownSize = the taken firms with no size at all.
export function icpReadiness(db: DatabaseSync, now: string): StartAnswer["icps"] {
  const stored = readIcps(db);
  const companies = selectAll<CompanyRow>(db, "SELECT * FROM company ORDER BY id");
  return stored.map((icp) => {
    const data = loadPickData(db, 0, [icp.name]);
    const unknownSize = data.companies.filter((company) => company.employees_min === null && company.employees_max === null).length;
    return {
      name: icp.name, filter: icp.filter, firms: data.companies.length, ready: countCallable(new Date(now), data), unknownSize,
      leftOut: leftOutOf(companies, icp, stored),
    };
  });
}

// The ICP a firm is dialled under in a session: the first of the session's ICPs (its order) that takes it; null = none does.
export function sessionIcpOf(db: DatabaseSync, sessionId: number, company: CompanyRow): string | null {
  const session = selectOne<{ icps: string }>(db, "SELECT icps FROM session WHERE id = ?", sessionId);
  if (session === undefined) throw new Error(`session ${sessionId} not found`);
  const stored = readIcps(db);
  const ordered = (JSON.parse(session.icps) as string[]).flatMap((name) => stored.filter((icp) => icp.name === name));
  return icpOf([company], ordered, stored)[company.id] ?? null;
}

// callbacksDue = what the callbacks add to the callable count, so it follows the same rules as pickNext.
export function readySummary(db: DatabaseSync, sessionId: number, icps: string[], now: string): { callable: number; callbacksDue: number } {
  const data = loadPickData(db, sessionId, icps);
  const callable = countCallable(new Date(now), data);
  return { callable, callbacksDue: callable - countCallable(new Date(now), { ...data, callbacks: [] }) };
}

export function sessionStats(db: DatabaseSync, sessionId: number): { dials: number; conversations: number } {
  const row = selectOne<{ dials: number; conversations: number }>(
    db,
    "SELECT count(*) AS dials, COALESCE(SUM(result = 'talked'), 0) AS conversations FROM call WHERE session_id = ? AND direction = 'out'",
    sessionId,
  );
  const { dials, conversations } = requireRow(row, "session stats");
  return { dials, conversations };
}

// --- writing a call ---

// The row carries everything rules 4–6 read (company, number, ICP, weekday, daypart). A callback dial also marks its callback done.
export function openOutboundCall(db: DatabaseSync, sessionId: number, target: PickTarget, now: string): CallRow {
  const number = requireRow(selectOne<NumberRow>(db, "SELECT * FROM number WHERE id = ?", target.numberId), `number ${target.numberId}`);
  const company = requireRow(selectOne<CompanyRow>(db, "SELECT * FROM company WHERE id = ?", number.company_id), `company ${number.company_id}`);
  const moment = berlinTime(new Date(now));
  const { lastInsertRowid } = db
    .prepare(
      `INSERT INTO call (session_id, e164, number_id, company_id, person_id, icp, direction, started_at, daypart, weekday)
       VALUES (?, ?, ?, ?, ?, ?, 'out', ?, ?, ?)`,
    )
    .run(sessionId, number.e164, number.id, company.id, target.personId, sessionIcpOf(db, sessionId, company), now, daypartOf(moment.minutes), moment.weekday);
  const callId = Number(lastInsertRowid);
  if (target.reason === "callback" || target.reason === "missed_in") {
    db.prepare(
      `UPDATE callback SET done_call_id = ?
       WHERE id = (SELECT id FROM callback WHERE done_call_id IS NULL AND number_id = ? AND kind = ? ORDER BY due_at LIMIT 1)`,
    ).run(callId, number.id, target.reason === "missed_in" ? "missed_in" : "agreed");
  }
  return requireRow(selectOne<CallRow>(db, "SELECT * FROM call WHERE id = ?", callId), `call ${callId}`);
}

// The row opens when the card is shown; the dial comes later, and rules 5–6 and the ring stats read the dial's moment.
export function stampDialStart(db: DatabaseSync, callId: number, now: string): void {
  const moment = berlinTime(new Date(now));
  db.prepare("UPDATE call SET started_at = ?, daypart = ?, weekday = ? WHERE id = ?").run(now, daypartOf(moment.minutes), moment.weekday, callId);
}

// A call that was never dialed is no call: the row goes and the callback it was working on stays due. Both skip an answered call: it happened.
export function dropUnansweredCall(db: DatabaseSync, callId: number): void {
  db.prepare("UPDATE callback SET done_call_id = NULL WHERE done_call_id = ? AND done_call_id IN (SELECT id FROM call WHERE answered_at IS NULL)").run(callId);
  db.prepare("DELETE FROM call WHERE id = ? AND answered_at IS NULL").run(callId);
}

export interface CallClose {
  result: CallResult;
  answeredAt: string | null;
  endedAt: string;
}

const NUMBER_COLUMNS = ["no_answers", "archived", "archived_at", "came_back", "dead"] as const satisfies readonly (keyof NumberUpdate)[];

// After the call: the result on the call row and the outcome row's effect on its number.
export function closeCall(db: DatabaseSync, callId: number, close: CallClose, now: string): void {
  const call = requireRow(selectOne<CallRow>(db, "SELECT * FROM call WHERE id = ?", callId), `call ${callId}`);
  db.prepare("UPDATE call SET result = ?, answered_at = ?, ended_at = ? WHERE id = ?").run(close.result, close.answeredAt, close.endedAt, callId);
  if (call.number_id === null) return;
  const number = requireRow(selectOne<NumberRow>(db, "SELECT * FROM number WHERE id = ?", call.number_id), `number ${call.number_id}`);
  const update = outcomeUpdate(close.result, number, new Date(now));
  const columns = NUMBER_COLUMNS.filter((column) => column in update);
  if (columns.length === 0) return;
  db.prepare(`UPDATE number SET ${columns.map((column) => `${column} = ?`).join(", ")} WHERE id = ?`).run(
    ...columns.map((column) => update[column] as SQLInputValue),
    number.id,
  );
}

// --- what the call screen shows ---

const joinParts = (parts: (string | null)[]): string | null => {
  const present = parts.filter((part): part is string => part !== null && part.trim() !== "");
  return present.length === 0 ? null : present.join(", ");
};

const joinWords = (words: (string | null)[]): string => words.filter((word) => word !== null && word.trim() !== "").join(" ");

// The people to ask for: the call's person first, then the firm's others in import order (= id order).
function askForOf(db: DatabaseSync, call: CallRow): AskFor[] {
  if (call.company_id === null) return [];
  return selectAll<PersonRow>(db, "SELECT * FROM person WHERE company_id = ? ORDER BY (id IS ?) DESC, id", call.company_id, call.person_id).map((person) => ({
    salutation: person.salutation,
    name: person.name,
    role: person.role,
  }));
}

// A switchboard or learned firm line belongs to no one person.
function isSharedLine(db: DatabaseSync, call: CallRow): boolean {
  if (call.number_id === null) return false;
  return requireRow(selectOne<NumberRow>(db, "SELECT * FROM number WHERE id = ?", call.number_id), `number ${call.number_id}`).person_id === null;
}

// Who = salutation + name, role, company; fact = the first trigger the firm has (job ad, news, register change, each with its date),
// else the firm's note, else the person's. The reason line waits for call prep.
interface CardRows {
  company: CompanyRow | undefined;
  person: PersonRow | undefined;
}

const cardRows = (db: DatabaseSync, call: CallRow): CardRows => ({
  company: call.company_id === null ? undefined : selectOne<CompanyRow>(db, "SELECT * FROM company WHERE id = ?", call.company_id),
  person: call.person_id === null ? undefined : selectOne<PersonRow>(db, "SELECT * FROM person WHERE id = ?", call.person_id),
});

const whoOf = ({ company, person }: CardRows): string | null =>
  joinParts([person === undefined ? null : joinWords([person.salutation, person.name]), person?.role ?? null, company?.name ?? null]);

const dated = (text: string | null | undefined, since: string | null | undefined): string | null =>
  text === null || text === undefined || text.trim() === "" ? null : `${text}${since ? ` since ${since}` : ""}`;
const triggerOf = ({ company }: CardRows): string | null =>
  [dated(company?.ad_title, company?.ad_since), dated(company?.news_title, company?.news_since), dated(company?.register_change, company?.register_change_since)]
    .find((value) => value !== null) ?? null;

// The review reads Scout's notes when no trigger is set; the call screen never shows them.
export function reviewCard(db: DatabaseSync, call: CallRow): ReviewInput["card"] {
  const rows = cardRows(db, call);
  const note = [rows.company?.note, rows.person?.note].find((value) => value !== null && value !== undefined && value.trim() !== "") ?? null;
  return { who: whoOf(rows), fact: triggerOf(rows) ?? note, reason: null };
}

export function callCard(db: DatabaseSync, call: CallRow): Pick<CallView, "card" | "proofUrl" | "history" | "askFor" | "sharedLine"> {
  const rows = cardRows(db, call);
  const { company } = rows;
  const employees = company?.employees?.trim() ? `${company.employees.trim()} Mitarbeiter` : null;
  return {
    card: { who: whoOf(rows), basics: joinParts([employees, company?.industry ?? null, company?.metro ?? company?.city ?? null]), fact: triggerOf(rows), reason: null },
    proofUrl: company?.source_url ?? null,
    history: call.company_id === null ? [] : historyOf(db, call.company_id, call.id),
    askFor: askForOf(db, call),
    sharedLine: isSharedLine(db, call),
  };
}

// Earlier finished calls to the company, newest first; summary and gatekeeper come from the call's review once it exists.
function historyOf(db: DatabaseSync, companyId: number, exceptCallId: number): HistoryEntry[] {
  return selectAll<{ started_at: string; result: CallResult; ai: string | null }>(
    db,
    `SELECT call.started_at, call.result, review.ai FROM call LEFT JOIN review ON review.call_id = call.id
     WHERE call.company_id = ? AND call.id != ? AND call.result IS NOT NULL ORDER BY call.started_at DESC, call.id DESC`,
    companyId,
    exceptCallId,
  ).map((row) => {
    const reviewed = row.ai === null ? null : (JSON.parse(row.ai) as Pick<ReviewOutput, "summary" | "gatekeeper">);
    return { at: row.started_at, result: row.result, summary: reviewed?.summary ?? null, gatekeeper: reviewed?.gatekeeper?.name ?? null };
  });
}
