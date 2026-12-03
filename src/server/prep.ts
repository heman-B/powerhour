import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import type { CompanyRow, CurrentOpenerBody, NumberRow, PersonRow, PrepInput, PrepOutput, PrepRow, ReviewOutput, SessionRow, Tip } from "../shared/types.ts";
import { prepSchema } from "./ai-prep.ts";
import { CALL_FILES } from "./briefing.ts";
import { loadPickData, selectAll, selectOne, sessionIcpOf } from "./picks.ts";
import { firstAsked, pickNext } from "./rules.ts";

// The data side of the `prep` job: which firms get one, what it reads, when it is current, where it is kept.

export const PREPS_KEPT_READY = 30; // an hour is ~25 dials; a 2,000-row import must not queue 2,000 Sonnet calls
export const PREP_ASKS = 2; // one try and one retry, then the "no prep" row
const HISTORY_CALLS = 5;
const HEADING_UP_TO_3 = /^#{1,3} /;
const OPENERS_FILE = "openers.md";
const CURRENT_OPENER_KEY = "current_opener";

// What the sales files say, read by the caller: the folder's eligible tips, icp-library.md (null = the file is missing), founder.md.
export interface PrepSources {
  tips: Tip[];
  library: string | null;
  founder: string;
}

const known = (value: string | null): string | null => (value === null || value.trim() === "" ? null : value.trim());

// Only a firm with something to tailor the call on (a trigger, what its own pages say, a note on it or its person) is worth
// a prep; the rest ring with the standard opener.
export const hasPrepFacts = (company: CompanyRow, people: PersonRow[]): boolean =>
  [company.ad_title, company.news_title, company.register_change, company.about_company, company.note].some((value) => known(value) !== null) ||
  people.some((person) => person.company_id === company.id && known(person.note) !== null);

// --- the opener test: one openers.md tip is shown to every firm and used by every prep ---

export const openerChoices = (tips: Tip[]): string[] => tips.filter((tip) => tip.file === OPENERS_FILE).map((tip) => tip.name);

export function readCurrentOpener(db: DatabaseSync): string | null {
  return selectOne<{ value: string }>(db, "SELECT value FROM setting WHERE key = ?", CURRENT_OPENER_KEY)?.value ?? null;
}

// null stops the test.
export function saveCurrentOpener(db: DatabaseSync, name: string | null): void {
  if (name === null) {
    db.prepare("DELETE FROM setting WHERE key = ?").run(CURRENT_OPENER_KEY);
    return;
  }
  db.prepare("INSERT INTO setting (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(CURRENT_OPENER_KEY, name);
}

// The test that is on: the setting, unless its tip is gone from openers.md (then the best-scored tip is shown and no test runs).
export function testedOpener(db: DatabaseSync, tips: Tip[]): string | null {
  const name = readCurrentOpener(db);
  return name !== null && openerChoices(tips).includes(name) ? name : null;
}

// A string is the reason for the 400.
export function parseCurrentOpenerBody(raw: Record<string, unknown>, choices: string[]): CurrentOpenerBody | string {
  const { name } = raw;
  if (name === null) return { name };
  if (typeof name !== "string") return "name must be the name of an openers.md tip, or null to stop the test";
  if (!choices.includes(name)) return `"${name}" is not an eligible openers.md tip`;
  return { name };
}

// --- the input ---

export function readIcpLibrary(file: string): string | null {
  try {
    return readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

// The `### ICP <name>` section (a `: <description>` may follow the name) up to the next heading of level 1-3, so the
// "## Countries" table behind the last ICP is never read as an offer. No library, no section, or nothing under it: null.
export function icpSection(library: string | null, icp: string): string | null {
  if (library === null) return null;
  const lines = library.split(/\r?\n/);
  const heading = `### ICP ${icp}`;
  const start = lines.findIndex((line) => line.trim() === heading || line.startsWith(`${heading}:`));
  if (start === -1) return null;
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => HEADING_UP_TO_3.test(line));
  const body = (end === -1 ? rest : rest.slice(0, end)).join("\n").trim();
  return body === "" ? null : `${(lines[start] as string).trim()}\n${body}`;
}

// Time rules (hours, spacing) decide when a firm is called, never whom to ask for, so the person is a fact of the data.
function askedPerson(db: DatabaseSync, company: CompanyRow): PersonRow | undefined {
  const people = selectAll<PersonRow>(db, "SELECT * FROM person WHERE company_id = ?", company.id);
  const personId = firstAsked(company, people, selectAll<NumberRow>(db, "SELECT * FROM number WHERE company_id = ?", company.id));
  return people.find((person) => person.id === personId);
}

function historyLine(review: ReviewOutput): string {
  const parts = [review.summary];
  const gatekeeper = known(review.gatekeeper?.said ?? null);
  if (gatekeeper !== null) parts.push(`gatekeeper said: ${gatekeeper}`);
  if (review.objections.length > 0) parts.push(`objections: ${review.objections.map((objection) => objection.said).join("; ")}`);
  return parts.join(" · ");
}

// The company's last reviewed calls, newest first; exceptCallId (the brief's own call) is left out, null = none.
export function historyOf(db: DatabaseSync, companyId: number, exceptCallId: number | null): string[] {
  return selectAll<{ ai: string }>(
    db,
    `SELECT review.ai FROM review JOIN call ON call.id = review.call_id WHERE call.company_id = ? AND (? IS NULL OR call.id != ?)
     ORDER BY call.started_at DESC, call.id DESC LIMIT ${HISTORY_CALLS}`,
    companyId,
    exceptCallId,
    exceptCallId,
  ).map((row) => historyLine(JSON.parse(row.ai) as ReviewOutput));
}

// icp = the name whose `### ICP <name>` section the model reads; null = none (no session, or no ICP of it matches the firm).
export function buildPrepInput(db: DatabaseSync, companyId: number, icp: string | null, sources: PrepSources): PrepInput {
  const company = selectOne<CompanyRow>(db, "SELECT * FROM company WHERE id = ?", companyId);
  if (company === undefined) throw new Error(`company ${companyId} not found`);
  const person = askedPerson(db, company);
  const tested = testedOpener(db, sources.tips);
  return {
    founder: sources.founder,
    icp: icp === null ? null : icpSection(sources.library, icp),
    record: {
      company: known(company.name),
      city: known(company.city),
      employees: known(company.employees),
      about_company: known(company.about_company),
      ad_title: known(company.ad_title),
      ad_since: known(company.ad_since),
      news_title: known(company.news_title),
      news_since: known(company.news_since),
      register_change: known(company.register_change),
      register_change_since: known(company.register_change_since),
      note: known(company.note),
      person_salutation: known(person?.salutation ?? null),
      person_name: known(person?.name ?? null),
      person_role: known(person?.role ?? null),
      person_note: known(person?.note ?? null),
      person_also_at: known(person?.also_at ?? null),
    },
    sourceUrl: known(company.source_url),
    history: historyOf(db, companyId, null),
    tips: prepTips(sources.tips, tested),
  };
}

// The tips a prep sees: the call files only; a test on leaves one openers.md tip, so the prep's opener is that one.
// Exported so the live eval sends what production sends.
export const prepTips = (tips: Tip[], tested: string | null): Tip[] =>
  tips.filter((tip) => CALL_FILES.includes(tip.file) && (tested === null || tip.file !== OPENERS_FILE || tip.name === tested));

// Tips are left out: a sales-knowledge edit does not re-run the preps (the card shows the prep's date). A changed offer does,
// and so does a started, changed or stopped opener test (`tested`), because it changes which tips the model sees.
// The output schema is in it, so a new card shape re-writes every stored card.
export const prepHash = (input: PrepInput, tested: string | null): string =>
  createHash("sha256")
    .update(JSON.stringify({ founder: input.founder, icp: input.icp, record: input.record, history: input.history, tested, shape: prepSchema }))
    .digest("hex");

// The ICP a firm's prep is written for: its ICP in the newest session (the one being dialled, else the last one); null = no session or none matches.
function prepIcpOf(db: DatabaseSync, companyId: number): string | null {
  const company = selectOne<CompanyRow>(db, "SELECT * FROM company WHERE id = ?", companyId);
  const newest = selectOne<{ id: number }>(db, "SELECT id FROM session ORDER BY id DESC LIMIT 1");
  return company === undefined || newest === undefined ? null : sessionIcpOf(db, newest.id, company);
}

// The firm's input and the hash its stored prep must carry to be current: one owner, so the job and the top-up always agree.
export function prepInputOf(db: DatabaseSync, companyId: number, sources: PrepSources): { input: PrepInput; hash: string } {
  const input = buildPrepInput(db, companyId, prepIcpOf(db, companyId), sources);
  return { input, hash: prepHash(input, testedOpener(db, sources.tips)) };
}

// --- the store ---

// The firm's stored prep, stale or not: a stale one stays on the card (with its date) until topUpPreps has the new one written.
export const currentPrep = (db: DatabaseSync, companyId: number): PrepRow | undefined => selectOne<PrepRow>(db, "SELECT * FROM prep WHERE company_id = ?", companyId);

// output null = the prep failed twice: the card says "no prep" and the same input is not asked again.
export function storePrep(db: DatabaseSync, companyId: number, inputHash: string, output: PrepOutput | null, now: string): void {
  db.prepare(
    `INSERT INTO prep (company_id, input_hash, output, created_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (company_id) DO UPDATE SET input_hash = excluded.input_hash, output = excluded.output, created_at = excluded.created_at`,
  ).run(companyId, inputHash, output === null ? null : JSON.stringify(output), now);
}

// --- the queue ---

// One prep job per firm at a time; unlike a session job, a later change of the input queues a new one.
export function enqueuePrepJob(db: DatabaseSync, companyId: number, now: string): void {
  if (selectOne<{ id: number }>(db, "SELECT id FROM job WHERE kind = 'prep' AND company_id = ? AND status IN ('queued', 'running')", companyId) !== undefined) return;
  db.prepare("INSERT INTO job (kind, company_id, next_at) VALUES ('prep', ?, ?)").run(companyId, now);
}

// The firms with prep facts that pickNext would hand out next: open callbacks first, soonest due first (pickNext dials them
// before any cold firm, and their prep must carry the talk that set them up), then the cold order.
function nextFirms(db: DatabaseSync, now: Date, sessionId: number, icps: string[]): number[] {
  const data = loadPickData(db, sessionId, icps);
  let companies = data.companies.filter((company) => hasPrepFacts(company, data.people));
  const prepable = new Set(companies.map((company) => company.id));
  const open = data.callbacks.filter((callback) => callback.done_call_id === null && prepable.has(callback.company_id));
  const firms = [...new Set(open.sort((first, second) => Date.parse(first.due_at) - Date.parse(second.due_at)).map((callback) => callback.company_id))];
  companies = companies.filter((company) => !firms.includes(company.id));
  while (firms.length < PREPS_KEPT_READY) {
    const result = pickNext(now, { ...data, companies, callbacks: [] });
    if (result.kind === "empty") break;
    const number = data.numbers.find((candidate) => candidate.id === result.numberId);
    if (number === undefined) throw new Error(`pickNext named number ${result.numberId}, which is not in the loaded data`);
    firms.push(number.company_id);
    companies = companies.filter((company) => company.id !== number.company_id);
  }
  return firms;
}

// The same input is current, except a "no prep" row from before the open session began: an outage or a bad answer
// costs the firm one more ask per session, never the whole day.
function isCurrent(stored: PrepRow | undefined, inputHash: string, sessionStart: string | null): boolean {
  if (stored === undefined || stored.input_hash !== inputHash) return false;
  return !(stored.output === null && sessionStart !== null && stored.created_at < sessionStart);
}

function sessionStartOf(db: DatabaseSync, sessionId: number): string | null {
  if (sessionId === 0) return null;
  const session = selectOne<SessionRow>(db, "SELECT * FROM session WHERE id = ?", sessionId);
  if (session === undefined) throw new Error(`session ${sessionId} not found`);
  return session.started_at;
}

// Keeps the next PREPS_KEPT_READY firms prepared: each that lacks a prep of its current input gets a job (never a second while one waits).
// sessionId 0 = no session; inside one, the 40% new/retry rule then orders the firms as the picks will.
export function topUpPreps(db: DatabaseSync, now: string, sessionId: number, icps: string[], sources: PrepSources): void {
  const sessionStart = sessionStartOf(db, sessionId);
  for (const companyId of nextFirms(db, new Date(now), sessionId, icps)) {
    if (isCurrent(currentPrep(db, companyId), prepInputOf(db, companyId, sources).hash, sessionStart)) continue;
    enqueuePrepJob(db, companyId, now);
  }
}

// The opener every firm rings with: the tip under test (`current`, the setting) while it is still an eligible openers.md tip, else the
// highest-scored one (the first of equals); null when openers.md has none.
export function standardOpener(tips: Tip[], current: string | null): Tip | null {
  const openers = tips.filter((tip) => tip.file === OPENERS_FILE);
  return openers.find((tip) => tip.name === current) ?? openers.reduce<Tip | null>((best, tip) => (best === null || tip.score > best.score ? tip : best), null);
}

// --- the job ---

// Two asks, then the "no prep" row so the same input is not asked again; the last error is thrown so the job keeps its text.
export async function runPrepJob(
  db: DatabaseSync,
  companyId: number,
  sources: PrepSources,
  ask: (input: PrepInput) => Promise<PrepOutput>,
  now: () => string,
): Promise<void> {
  const { input, hash: inputHash } = prepInputOf(db, companyId, sources);
  const stored = currentPrep(db, companyId);
  // a rerun after a crash keeps the answer it already stored; a "no prep" row is asked over, because only topUpPreps' retry queues it
  if (stored?.input_hash === inputHash && stored.output !== null) return;
  let lastError: unknown;
  for (let attempt = 0; attempt < PREP_ASKS; attempt += 1) {
    let output: PrepOutput;
    try {
      output = await ask(input);
    } catch (error) {
      lastError = error;
      continue;
    }
    storePrep(db, companyId, inputHash, output, now());
    return;
  }
  storePrep(db, companyId, inputHash, null, now());
  throw lastError;
}
