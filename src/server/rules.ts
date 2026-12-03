import type { Archived, CallResult, CallRow, CallbackRow, CompanyRow, Daypart, NumberKind, NumberRow, PersonRow, PickData, PickResult } from "../shared/types.ts";
import { berlinTime, businessDaysBetween, daypartOf, inCallingHours, isBusinessDay } from "./days.ts";

// Pure: nothing here reads the clock or the database.

const DIALS_PER_DAY = 80;
const MIN_BUSINESS_DAYS_BETWEEN_ATTEMPTS = 2;
const NO_ANSWER_LIMIT = 6;
const COMEBACK_DAYS = 90;
const NEW_SHARE_PERCENT = 40;
const CALLBACK_LEAD_MS = 2 * 60_000;
const DAY_MS = 86_400_000;

// Why mobile before switchboard: it reaches the decider without a gatekeeper.
const KIND_ORDER: Record<NumberKind, number> = { learned: 0, direct: 1, mobile: 2, other: 3, switchboard: 4 };
const MISSES: CallResult[] = ["no_answer", "voicemail"];

// --- after the call ---

// Only the columns that change; the caller writes them and nothing else.
export interface NumberUpdate {
  no_answers?: number;
  archived?: Archived;
  archived_at?: string | null;
  came_back?: 1;
  dead?: 1;
}

export interface CompanyBlock {
  blocked_at: string;
  blocked_reason: string;
  blocked_call_id: number;
}

// A person has no archive column: they count as archived once every number that reaches them is archived or dead,
// so archiving a shared number archives everyone reachable only on it.
export function outcomeUpdate(result: CallResult, number: NumberRow, now: Date): NumberUpdate {
  switch (result) {
    case "no_answer":
    case "voicemail":
      return missUpdate(number, now);
    case "dead":
      return { dead: 1 };
    case "talked":
      // They answered, so the line works: it is un-archived (a callback agreed on this call needs a usable number).
      return number.archived === "soft" ? { archived: "none", archived_at: null, no_answers: 0, came_back: 1 } : {};
    case "busy": // counted for spacing (a call row), never toward the 6
    case "missed_in":
      return {};
  }
}

function missUpdate(number: NumberRow, now: Date): NumberUpdate {
  const no_answers = number.no_answers + 1;
  if (number.archived === "soft") return { no_answers, archived: "hard", archived_at: now.toISOString(), came_back: 1 };
  if (no_answers >= NO_ANSWER_LIMIT) return { no_answers, archived: "soft", archived_at: now.toISOString() };
  return { no_answers };
}

// "Do not call" blocks the company at once.
export function doNotCall(now: Date, callId: number, reason: string): CompanyBlock {
  return { blocked_at: now.toISOString(), blocked_reason: reason, blocked_call_id: callId };
}

// --- who is next ---

interface Moment {
  date: string;
  weekday: number;
  minutes: number;
  daypart: Daypart;
  businessDay: boolean;
}

interface Context {
  now: Date;
  moment: Moment;
  data: PickData;
  companyById: Map<number, CompanyRow>;
  numberById: Map<number, NumberRow>;
  outCallsByNumber: Map<number, CallRow[]>;
  companiesDialedToday: Set<number>;
  dialsToday: number;
}

// A person (own numbers + the company's person-less ones), or the company itself when it has no people.
interface Target {
  key: string;
  company: CompanyRow;
  personId: number | null;
  numbers: NumberRow[];
}

interface Candidate {
  target: Target;
  number: NumberRow;
}

type Call = Extract<PickResult, { kind: "call" }>;

function startedMs(call: CallRow): number {
  return Date.parse(call.started_at);
}

function targetKey(call: CallRow): string | null {
  if (call.person_id !== null) return `p${call.person_id}`;
  return call.company_id === null ? null : `c${call.company_id}`;
}

function groupBy<T>(items: T[], key: (item: T) => number | null): Map<number, T[]> {
  const groups = new Map<number, T[]>();
  for (const item of items) {
    const id = key(item);
    if (id !== null) groups.set(id, [...(groups.get(id) ?? []), item]);
  }
  return groups;
}

function buildContext(now: Date, data: PickData): Context {
  const time = berlinTime(now);
  const moment: Moment = { ...time, daypart: daypartOf(time.minutes), businessDay: isBusinessDay(time.date) };
  const outCalls = data.calls.filter((call) => call.direction === "out");
  const companiesDialedToday = new Set<number>();
  let dialsToday = 0;
  for (const call of outCalls) {
    if (berlinTime(new Date(call.started_at)).date !== moment.date) continue;
    dialsToday += 1;
    if (call.company_id !== null) companiesDialedToday.add(call.company_id);
  }
  return {
    now,
    moment,
    data,
    companyById: new Map(data.companies.map((company) => [company.id, company])),
    numberById: new Map(data.numbers.map((number) => [number.id, number])),
    outCallsByNumber: groupBy(outCalls, (call) => call.number_id),
    companiesDialedToday,
    dialsToday,
  };
}

// Rule 2.
function companyOpen(ctx: Context, company: CompanyRow): boolean {
  return company.blocked_at === null && company.not_interested_at === null && company.id in ctx.data.icpOf;
}

// Rules 1, 2 and 7: what a callback needs.
function companyCallable(ctx: Context, company: CompanyRow): boolean {
  if (ctx.dialsToday >= DIALS_PER_DAY) return false;
  if (!ctx.moment.businessDay || !inCallingHours(ctx.moment.minutes, ctx.data.callingHours[ctx.data.icpOf[company.id]])) return false;
  return companyOpen(ctx, company);
}

// Rule 3. A soft-archived number comes back once: after 90 days, or when a re-import brings a newer ad_since.
function numberUsable(ctx: Context, number: NumberRow, company: CompanyRow): boolean {
  if (number.dead === 1 || number.archived === "hard") return false;
  if (number.archived === "none") return true;
  if (number.came_back === 1) return false;
  if (number.archived_at === null) throw new Error(`number ${number.id} is soft-archived without archived_at`);
  const archivedAt = Date.parse(number.archived_at);
  if (ctx.now.getTime() - archivedAt >= COMEBACK_DAYS * DAY_MS) return true;
  return company.ad_since !== null && Date.parse(company.ad_since) > archivedAt;
}

// Rule 6: after a no-answer, never the same (weekday, daypart) again, and not the daypart of the last miss.
function slotFree(ctx: Context, calls: CallRow[]): boolean {
  const misses = calls.filter((call) => call.result !== null && MISSES.includes(call.result));
  if (misses.length === 0) return true;
  const lastMiss = misses.reduce((latest, call) => (startedMs(call) > startedMs(latest) ? call : latest));
  if (lastMiss.daypart === ctx.moment.daypart) return false;
  return !calls.some((call) => call.weekday === ctx.moment.weekday && call.daypart === ctx.moment.daypart);
}

// Rules 3, 5 and 6 (1, 2, 4 and 7 are the company's).
function coldDialable(ctx: Context, number: NumberRow, company: CompanyRow): boolean {
  if (!numberUsable(ctx, number, company)) return false;
  const calls = ctx.outCallsByNumber.get(number.id) ?? [];
  if (calls.length === 0) return true;
  const lastAttempt = new Date(Math.max(...calls.map(startedMs)));
  if (businessDaysBetween(berlinTime(lastAttempt).date, ctx.moment.date) < MIN_BUSINESS_DAYS_BETWEEN_ATTEMPTS) return false;
  return slotFree(ctx, calls);
}

// The callbacks of one kind that are due and pass rules 1–3 and 7, earliest first.
function callableCallbacks(ctx: Context, kind: "missed_in" | "agreed"): CallbackRow[] {
  const horizon = ctx.now.getTime() + CALLBACK_LEAD_MS;
  return ctx.data.callbacks
    .filter((callback) => callback.done_call_id === null && callback.kind === kind && (kind === "missed_in" || Date.parse(callback.due_at) <= horizon))
    .sort((first, second) => Date.parse(first.due_at) - Date.parse(second.due_at))
    .filter((callback) => {
      const company = ctx.companyById.get(callback.company_id);
      const number = ctx.numberById.get(callback.number_id);
      // A company or number missing from the data is outside the chosen ICPs.
      return company !== undefined && number !== undefined && companyCallable(ctx, company) && numberUsable(ctx, number, company);
    });
}

function pickCallback(ctx: Context, kind: "missed_in" | "agreed"): Call | null {
  const [callback] = callableCallbacks(ctx, kind);
  if (callback === undefined) return null;
  return { kind: "call", numberId: callback.number_id, personId: callback.person_id, reason: kind === "missed_in" ? "missed_in" : "callback" };
}

function orderedNumbers(numbers: NumberRow[]): NumberRow[] {
  return [...numbers].sort((first, second) => KIND_ORDER[first.kind] - KIND_ORDER[second.kind] || first.id - second.id);
}

function buildTargets(companies: CompanyRow[], allPeople: PersonRow[], allNumbers: NumberRow[]): Target[] {
  const numbersByCompany = groupBy(allNumbers, (number) => number.company_id);
  const peopleByCompany = groupBy(allPeople, (person) => person.company_id);
  return companies.flatMap((company): Target[] => {
    const numbers = numbersByCompany.get(company.id) ?? [];
    const shared = numbers.filter((number) => number.person_id === null);
    const people = peopleByCompany.get(company.id) ?? [];
    if (people.length === 0) return shared.length === 0 ? [] : [{ key: `c${company.id}`, company, personId: null, numbers: orderedNumbers(shared) }];
    return people.map((person) => ({
      key: `p${person.id}`,
      company,
      personId: person.id,
      numbers: orderedNumbers([...numbers.filter((number) => number.person_id === person.id), ...shared]),
    }));
  });
}

function byImportOrder(first: Candidate, second: Candidate): number {
  return first.target.company.import_order - second.target.company.import_order || first.target.company.id - second.target.company.id || (first.target.personId ?? 0) - (second.target.personId ?? 0);
}

// Inside one firm: whoever has a line that skips the switchboard first (no gatekeeper), then the file's person order.
function byNumberThenPerson(first: Candidate, second: Candidate): number {
  return KIND_ORDER[first.number.kind] - KIND_ORDER[second.number.kind] || (first.target.personId ?? 0) - (second.target.personId ?? 0);
}

// The person a firm's first cold dial goes to, by pickFresh's in-firm order, over numbers neither dead nor hard-archived.
export function firstAsked(company: CompanyRow, people: PersonRow[], numbers: NumberRow[]): number | null {
  const candidates = buildTargets([company], people, numbers).flatMap((target): Candidate[] => {
    const number = target.numbers.find((candidate) => candidate.dead === 0 && candidate.archived !== "hard");
    return number === undefined ? [] : [{ target, number }];
  });
  const [first] = candidates.sort(byNumberThenPerson);
  return first?.target.personId ?? null;
}

// New people, rotating over the chosen ICPs (the ICP after the one of this session's latest new dial): firms never dialed
// before a tried firm's next person, then import order, then byNumberThenPerson.
function pickFresh(fresh: Candidate[], icps: string[], icpOf: Record<number, string>, lastIcp: string | null, triedFirms: Set<number>): Candidate | undefined {
  const tried = (candidate: Candidate) => Number(triedFirms.has(candidate.target.company.id));
  const order = (first: Candidate, second: Candidate) =>
    tried(first) - tried(second) ||
    first.target.company.import_order - second.target.company.import_order ||
    first.target.company.id - second.target.company.id ||
    byNumberThenPerson(first, second);
  const start = lastIcp === null ? 0 : (icps.indexOf(lastIcp) + 1) % icps.length;
  for (let step = 0; step < icps.length; step += 1) {
    const icp = icps[(start + step) % icps.length];
    const [first] = fresh.filter((candidate) => icpOf[candidate.target.company.id] === icp).sort(order);
    if (first !== undefined) return first;
  }
  return undefined;
}

// Every target a cold call could go to now: rules 1–7, each with the number it would dial.
function eligibleCold(ctx: Context): Candidate[] {
  const eligible: Candidate[] = [];
  for (const target of buildTargets(ctx.data.companies, ctx.data.people, ctx.data.numbers)) {
    const { company } = target;
    if (!companyCallable(ctx, company) || ctx.companiesDialedToday.has(company.id)) continue; // rules 1, 2, 4, 7
    const number = target.numbers.find((candidate) => coldDialable(ctx, candidate, company));
    if (number !== undefined) eligible.push({ target, number });
  }
  return eligible;
}

function pickCold(ctx: Context): Call | null {
  const { data } = ctx;
  const outCalls = data.calls.filter((call) => call.direction === "out");
  const firstByKey = new Map<string, CallRow>();
  const lastAttemptByKey = new Map<string, number>();
  for (const call of outCalls) {
    const key = targetKey(call);
    if (key === null) continue;
    const first = firstByKey.get(key);
    if (first === undefined || startedMs(call) < startedMs(first) || (startedMs(call) === startedMs(first) && call.id < first.id)) firstByKey.set(key, call);
    lastAttemptByKey.set(key, Math.max(lastAttemptByKey.get(key) ?? 0, startedMs(call)));
  }

  const eligible = eligibleCold(ctx);

  // A callback dial is not a cold dial: it counts toward neither side of the 40%.
  const callbackCallIds = new Set(data.callbacks.map((callback) => callback.done_call_id));
  const sessionCalls = outCalls.filter((call) => call.session_id === data.sessionId && !callbackCallIds.has(call.id));
  const newDials = sessionCalls.filter((call) => {
    const key = targetKey(call);
    return key !== null && firstByKey.get(key)?.id === call.id;
  });
  const lastNewDial = newDials.reduce<CallRow | null>((latest, call) => (latest === null || startedMs(call) > startedMs(latest) ? call : latest), null);
  const preferNew = newDials.length * 100 < sessionCalls.length * NEW_SHARE_PERCENT;

  const fresh = eligible.filter((candidate) => !lastAttemptByKey.has(candidate.target.key));
  const retries = eligible
    .filter((candidate) => lastAttemptByKey.has(candidate.target.key))
    .sort((first, second) => (lastAttemptByKey.get(first.target.key) ?? 0) - (lastAttemptByKey.get(second.target.key) ?? 0) || byImportOrder(first, second));

  const triedFirms = new Set(outCalls.flatMap((call) => (call.company_id === null ? [] : [call.company_id])));
  const newPick = pickFresh(fresh, data.icps, data.icpOf, lastNewDial === null ? null : lastNewDial.icp, triedFirms);
  const retryPick = retries[0];
  const asNew = newPick === undefined ? undefined : { candidate: newPick, reason: "new" as const };
  const asRetry = retryPick === undefined ? undefined : { candidate: retryPick, reason: "retry" as const };
  const chosen = preferNew ? (asNew ?? asRetry) : (asRetry ?? asNew);
  if (chosen === undefined) return null;
  return { kind: "call", numberId: chosen.candidate.number.id, personId: chosen.candidate.target.personId, reason: chosen.reason };
}

// The next agreed callback that is not due yet and could still be called (rules 2 and 3).
function nextCallbackAt(ctx: Context): string | null {
  const horizon = ctx.now.getTime() + CALLBACK_LEAD_MS;
  const upcoming = ctx.data.callbacks
    .filter((callback) => {
      if (callback.done_call_id !== null || callback.kind !== "agreed" || Date.parse(callback.due_at) <= horizon) return false;
      const company = ctx.companyById.get(callback.company_id);
      const number = ctx.numberById.get(callback.number_id);
      return company !== undefined && number !== undefined && companyOpen(ctx, company) && numberUsable(ctx, number, company);
    })
    .sort((first, second) => Date.parse(first.due_at) - Date.parse(second.due_at));
  return upcoming.length === 0 ? null : upcoming[0].due_at;
}

// How many calls pickNext could hand out right now: callbacks plus cold targets. 0 exactly when pickNext is empty.
export function countCallable(now: Date, data: PickData): number {
  const ctx = buildContext(now, data);
  return callableCallbacks(ctx, "missed_in").length + callableCallbacks(ctx, "agreed").length + eligibleCold(ctx).length;
}

// Order, first match wins: missed inbound callbacks, agreed callbacks due now, then cold calls.
export function pickNext(now: Date, data: PickData): PickResult {
  const ctx = buildContext(now, data);
  return pickCallback(ctx, "missed_in") ?? pickCallback(ctx, "agreed") ?? pickCold(ctx) ?? { kind: "empty", nextAt: nextCallbackAt(ctx) };
}
