import type { DatabaseSync } from "node:sqlite";
import type {
  CallResult, CoachOutput, Daypart, Decision, NumberKind, ReportAnswer, ReportCounts, ReportGroup, ReportObjection, ReportRankGroup, ReportSpamDay, ReportTone, ReportWeak, ReportWeakSpot, ReportWeakWeek,
  ReportPeriod, ReportWhere, ReportWriteAnswer, ReportWriteBody, ReviewOutput, Segment, Tip, TippedLine, Who,
} from "../shared/types.ts";
import { REPORT_PERIODS } from "../shared/types.ts";
import { addDays, berlinTime } from "./days.ts";
import { areaOf } from "./icp.ts";
import { writeFieldLine, writeResultsRow } from "./knowledge.ts";
import { selectAll, selectOne } from "./picks.ts";
import { openerChoices, testedOpener } from "./prep.ts";

// The report's numbers read from `call` + `review` + `person`: no table of their own.

export const OPENER_MARK_MS = 30_000; // opener test: an answered call counts when the talk is longer than this
export const WEEK_DAYS = 7;
export const TONE_DAYS = WEEK_DAYS; // tone reads every call's recording: a longer period would read hundreds of files per opening
export const SPAM_BASELINE_DAYS = 7; // a day is judged against the 7 days before it, and needs 7 days of line history
export const SPAM_FRACTION = 0.5; // pick-up rate below this share of the baseline = flagged
export const WEAK_WEEKS = 4; // weak spots: this many 7-day windows, the newest ends today
export const MAX_GAP_LINES = 10; // the newest tipless fix lines shown: what the founder's missing-knowledge list needs next
export const WHERE_MIN_DAYS = WEAK_WEEKS * WEEK_DAYS; // "where it works": a week holds too few dials per industry, city or size
export const RANK_MIN_DIALS = 30; // under this a group's rates are noise: listed, never ranked
// Upper bounds of the employee bands, smallest first; the last band is open.
export const SIZE_BANDS: readonly { name: string; max: number }[] = [
  { name: "1–49", max: 49 },
  { name: "50–99", max: 99 },
  { name: "100–249", max: 249 },
  { name: "250–499", max: 499 },
  { name: "500+", max: Number.POSITIVE_INFINITY },
];
export const LINE_NAMES: Readonly<Record<NumberKind, string>> = {
  direct: "direct line",
  mobile: "mobile",
  switchboard: "switchboard",
  other: "other number",
  learned: "learned on a call",
};

const DAYPARTS: readonly string[] = ["early", "midday", "late"];

interface ReportCall {
  id: number;
  session_id: number | null;
  session_started_at: string | null;
  started_at: string;
  answered_at: string | null;
  ended_at: string | null;
  result: CallResult;
  icp: string | null;
  daypart: Daypart | null;
  opener: string | null;
  transcript_mic: string | null; // JSON Segment[]
  role: string | null;
  who: Who | null;
  decision: Decision | null;
  ai: string | null; // JSON ReviewOutput
  industry: string | null;
  metro: string | null;
  city: string | null;
  employees_min: number | null;
  employees_max: number | null;
  line: NumberKind | null; // the dialed number's kind
}

const talkedOf = (call: ReportCall): boolean => call.result === "talked";
const dateOf = (call: ReportCall): string => berlinTime(new Date(call.started_at)).date;

function pastMark(call: ReportCall): boolean {
  if (!talkedOf(call) || call.answered_at === null || call.ended_at === null) return false;
  return Date.parse(call.ended_at) - Date.parse(call.answered_at) > OPENER_MARK_MS;
}

// --- the numbers ---

function countsOf(calls: ReportCall[]): ReportCounts {
  const count = (test: (call: ReportCall) => boolean): number => calls.filter(test).length;
  return {
    dials: calls.length,
    answered: count(talkedOf),
    pastMark: count(pastMark),
    conversations: count((call) => talkedOf(call) && (call.who === "prospect" || call.who === "both")),
    meetings: count((call) => call.decision === "meeting"),
    doNotCall: count((call) => call.decision === "do_not_call"),
  };
}

// Names sorted (or in `fixedOrder`), the group without a name last.
function groupsBy(calls: ReportCall[], keyOf: (call: ReportCall) => string | null, fixedOrder?: readonly string[]): ReportGroup[] {
  const present = [...new Set(calls.map(keyOf))];
  const named = present.filter((name): name is string => name !== null);
  const ordered: (string | null)[] = fixedOrder === undefined ? named.sort() : fixedOrder.filter((name) => named.includes(name));
  if (present.includes(null)) ordered.push(null);
  return ordered.map((name) => ({ name, ...countsOf(calls.filter((call) => keyOf(call) === name)) }));
}

// --- where it works ---

// The rate a group can claim at 95% (Wilson lower bound): the same rate on fewer dials ranks lower.
export function wilsonLow(hits: number, tries: number): number {
  if (tries === 0) return 0;
  const z = 1.96;
  const rate = hits / tries;
  const spread = z * Math.sqrt((rate * (1 - rate)) / tries + (z * z) / (4 * tries * tries));
  return (rate + (z * z) / (2 * tries) - spread) / (1 + (z * z) / tries);
}

// Meetings decide; while they are too few to differ, conversations do.
function byWhereRank(a: ReportGroup, b: ReportGroup): number {
  return (
    wilsonLow(b.meetings, b.dials) - wilsonLow(a.meetings, a.dials) ||
    wilsonLow(b.conversations, b.dials) - wilsonLow(a.conversations, a.dials) ||
    (a.name ?? "").localeCompare(b.name ?? "", "de")
  );
}

export function rankGroups(groups: ReportGroup[]): ReportRankGroup[] {
  const named = groups.filter((group) => group.name !== null);
  const ranked = named.filter((group) => group.dials >= RANK_MIN_DIALS).sort(byWhereRank);
  const few = named.filter((group) => group.dials < RANK_MIN_DIALS).sort((a, b) => b.dials - a.dials || (a.name ?? "").localeCompare(b.name ?? "", "de"));
  return [
    ...ranked.map((group, index) => ({ ...group, rank: index + 1 })),
    ...[...few, ...groups.filter((group) => group.name === null)].map((group) => ({ ...group, rank: null })),
  ];
}

// The band of the midpoint of the firm's min–max; one side given = that side.
export function sizeBand(min: number | null, max: number | null): string | null {
  const low = min ?? max;
  const high = max ?? min;
  if (low === null || high === null) return null;
  const middle = (low + high) / 2;
  return SIZE_BANDS.find((band) => middle <= band.max)?.name ?? null;
}

const industryOf = (call: ReportCall): string | null => (call.industry === null || call.industry.trim() === "" ? null : call.industry.trim());

function whereOf(calls: ReportCall[], from: string, to: string): ReportWhere {
  const window = calls.filter((call) => dateOf(call) >= from && dateOf(call) <= to);
  return {
    from,
    to,
    minDials: RANK_MIN_DIALS,
    perIndustry: rankGroups(groupsBy(window, industryOf)),
    perArea: rankGroups(groupsBy(window, areaOf)),
    perSize: rankGroups(groupsBy(window, (call) => sizeBand(call.employees_min, call.employees_max))),
    perLine: rankGroups(groupsBy(window, (call) => (call.line === null ? null : LINE_NAMES[call.line]))),
  };
}

// Case, spacing, quote marks and a closing . ! ? … do not make a different objection.
function folded(text: string): string {
  return text
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/^[\s"'„“”‚‘’«»]+/u, "")
    .replace(/[\s.!?…"'„“”‚‘’«»]+$/u, "");
}

// One entry per objection + answer pair, in the order first heard; the shown words are the first ones heard.
function objectionsOf(calls: ReportCall[]): ReportObjection[] {
  const groups = new Map<string, ReportObjection>();
  for (const call of calls) {
    if (call.ai === null) continue;
    const { objections } = JSON.parse(call.ai) as Pick<ReviewOutput, "objections">;
    const countedInCall = new Set<string>();
    for (const objection of objections) {
      const key = JSON.stringify([folded(objection.said), folded(objection.my_answer)]);
      if (countedInCall.has(key)) continue;
      countedInCall.add(key);
      const group = groups.get(key) ?? { said: objection.said, myAnswer: objection.my_answer, times: 0, meetings: 0 };
      group.times += 1;
      group.meetings += call.decision === "meeting" ? 1 : 0;
      groups.set(key, group);
    }
  }
  return [...groups.values()];
}

// --- spam watch ---

// `dials` = every dial of the days in play; firstDialDate = the line's first dial ever. Only days with dials are listed.
export function spamDays(dials: { date: string; pickedUp: boolean }[], from: string, to: string, firstDialDate: string | null): ReportSpamDay[] {
  const tally = new Map<string, { dials: number; pickedUp: number }>();
  for (const dial of dials) {
    const day = tally.get(dial.date) ?? { dials: 0, pickedUp: 0 };
    day.dials += 1;
    day.pickedUp += dial.pickedUp ? 1 : 0;
    tally.set(dial.date, day);
  }
  const days: ReportSpamDay[] = [];
  for (let date = from; date <= to; date = addDays(date, 1)) {
    const today = tally.get(date);
    if (today === undefined) continue;
    const rate = today.pickedUp / today.dials;
    days.push({ date, dials: today.dials, pickedUp: today.pickedUp, rate, baseline: baselineOf(tally, date, firstDialDate), flagged: false });
  }
  return days.map((day) => ({ ...day, flagged: day.baseline !== null && day.rate < day.baseline * SPAM_FRACTION }));
}

function baselineOf(tally: Map<string, { dials: number; pickedUp: number }>, date: string, firstDialDate: string | null): number | null {
  if (firstDialDate === null || firstDialDate > addDays(date, -SPAM_BASELINE_DAYS)) return null;
  let dials = 0;
  let pickedUp = 0;
  for (let back = 1; back <= SPAM_BASELINE_DAYS; back += 1) {
    const earlier = tally.get(addDays(date, -back));
    dials += earlier?.dials ?? 0;
    pickedUp += earlier?.pickedUp ?? 0;
  }
  return dials === 0 ? null : pickedUp / dials;
}

// --- down-tone per session ---

// down/total of one call's sentence ends on its mic recording (seconds); null = the call has no mic WAV.
export type MicTone = (callId: number, segmentEnds: number[]) => Promise<{ down: number; total: number } | null>;

async function toneOf(calls: ReportCall[], micTone: MicTone): Promise<ReportTone[]> {
  const sessions = new Map<number, ReportTone>();
  for (const call of calls) {
    if (call.session_id === null || call.session_started_at === null || !talkedOf(call) || call.transcript_mic === null) continue;
    const ends = (JSON.parse(call.transcript_mic) as Segment[]).map((segment) => segment.end);
    if (ends.length === 0) continue;
    const session = sessions.get(call.session_id) ?? { sessionId: call.session_id, startedAt: call.session_started_at, down: 0, total: 0, callsMissingAudio: 0 };
    sessions.set(call.session_id, session);
    const tone = await micTone(call.id, ends);
    if (tone === null) {
      session.callsMissingAudio += 1;
    } else {
      session.down += tone.down;
      session.total += tone.total;
    }
  }
  return [...sessions.values()].sort((a, b) => a.startedAt.localeCompare(b.startedAt) || a.sessionId - b.sessionId);
}

// --- weak spots per week ---

// One source row: when it happened and its JSON column (review.ai or roleplay.coaching).
interface FixRow {
  started_at: string;
  json: string;
}

// Windows oldest first; the newest ends today.
function weakWindows(today: string): ReportWeakWeek[] {
  return Array.from({ length: WEAK_WEEKS }, (_, index) => {
    const to = addDays(today, -WEEK_DAYS * (WEAK_WEEKS - 1 - index));
    return { from: addDays(to, 1 - WEEK_DAYS), to, calls: 0, roleplays: 0 };
  });
}

// Adds each row to its window's `source` count and each of its lines to the tip's count in that window. A tip is grouped exactly as stored; null is its own key,
// and its lines also go to `gaps` with their moment.
function tallyFixLines(
  rows: FixRow[],
  weeks: ReportWeakWeek[],
  source: "calls" | "roleplays",
  linesOf: (json: string) => TippedLine[],
  perTip: Map<string | null, number[]>,
  gaps: { at: string; line: string }[],
): void {
  for (const row of rows) {
    const date = berlinTime(new Date(row.started_at)).date;
    const windowIndex = weeks.findIndex((week) => date >= week.from && date <= week.to);
    if (windowIndex === -1) continue;
    (weeks[windowIndex] as ReportWeakWeek)[source] += 1;
    for (const line of linesOf(row.json)) {
      const counts = perTip.get(line.tip_name) ?? weeks.map(() => 0);
      counts[windowIndex] = (counts[windowIndex] as number) + 1;
      perTip.set(line.tip_name, counts);
      if (line.tip_name === null) gaps.push({ at: row.started_at, line: line.line });
    }
  }
}

// Most lines first, then most in the newest window, then by name; the null tip loses a full tie.
function bySpotOrder(a: ReportWeakSpot, b: ReportWeakSpot): number {
  const newest = (spot: ReportWeakSpot): number => spot.perWeek[WEAK_WEEKS - 1] as number;
  const byName = a.tip === null ? 1 : b.tip === null ? -1 : a.tip.localeCompare(b.tip, "de");
  return b.total - a.total || newest(b) - newest(a) || byName;
}

// Closed outbound calls with a review (me_fix, dated by the call) and coached role-plays (fix, dated by the role-play).
function readWeak(db: DatabaseSync, now: string): ReportWeak {
  const weeks = weakWindows(berlinTime(new Date(now)).date);
  const since = `${addDays((weeks[0] as ReportWeakWeek).from, -1)}T00:00:00.000Z`; // a day wider than Berlin midnight needs, the dates decide
  const calls = selectAll<FixRow>(
    db,
    `SELECT call.started_at, review.ai AS json
     FROM call JOIN review ON review.call_id = call.id
     WHERE call.direction = 'out' AND call.result IS NOT NULL AND call.started_at >= ?`,
    since,
  );
  const roleplays = selectAll<FixRow>(db, "SELECT started_at, coaching AS json FROM roleplay WHERE coaching IS NOT NULL AND started_at >= ?", since);
  const perTip = new Map<string | null, number[]>();
  const gaps: { at: string; line: string }[] = [];
  tallyFixLines(calls, weeks, "calls", (json) => (JSON.parse(json) as Pick<ReviewOutput, "me_fix">).me_fix, perTip, gaps);
  tallyFixLines(roleplays, weeks, "roleplays", (json) => (JSON.parse(json) as Pick<CoachOutput, "fix">).fix, perTip, gaps);
  const spots = [...perTip].map(([tip, perWeek]): ReportWeakSpot => ({ tip, perWeek, total: perWeek.reduce((sum, count) => sum + count, 0) }));
  const newestFirst = gaps.sort((a, b) => b.at.localeCompare(a.at)).map((gap) => gap.line);
  return { weeks, spots: spots.sort(bySpotOrder), gaps: [...new Set(newestFirst)].slice(0, MAX_GAP_LINES) };
}

// --- reading the window ---

interface Window {
  from: string;
  to: string;
  inWindow: ReportCall[]; // the period's dials
  dials: ReportCall[]; // from the earliest day any part needs (spam: the window and the 7 days before it; where it works: whereFrom on)
  whereFrom: string;
  firstDialDate: string | null;
}

// Closed outbound calls only: an inbound call is no dial and an open call has no result yet.
function readWindow(db: DatabaseSync, now: string, period: ReportPeriod): Window {
  const days = REPORT_PERIODS[period];
  const to = berlinTime(new Date(now)).date;
  const from = addDays(to, 1 - days);
  const whereFrom = addDays(to, 1 - Math.max(days, WHERE_MIN_DAYS));
  const earliest = whereFrom < addDays(from, -SPAM_BASELINE_DAYS) ? whereFrom : addDays(from, -SPAM_BASELINE_DAYS);
  const since = `${addDays(earliest, -1)}T00:00:00.000Z`; // a day wider than Berlin midnight needs, the dates below decide
  const dials = selectAll<ReportCall>(
    db,
    `SELECT call.id, call.session_id, session.started_at AS session_started_at, call.started_at, call.answered_at, call.ended_at, call.result, call.icp, call.daypart,
            call.opener, call.transcript_mic, person.role, review.who, review.decision, review.ai,
            company.industry, company.metro, company.city, company.employees_min, company.employees_max, number.kind AS line
     FROM call
     LEFT JOIN session ON session.id = call.session_id
     LEFT JOIN number ON number.id = call.number_id
     LEFT JOIN person ON person.id = call.person_id
     LEFT JOIN company ON company.id = call.company_id
     LEFT JOIN review ON review.call_id = call.id
     WHERE call.direction = 'out' AND call.result IS NOT NULL AND call.started_at >= ?
     ORDER BY call.id`,
    since,
  );
  const first = selectOne<{ started_at: string | null }>(db, "SELECT min(started_at) AS started_at FROM call WHERE direction = 'out' AND result IS NOT NULL");
  const inWindow = dials.filter((call) => dateOf(call) >= from && dateOf(call) <= to);
  const firstStartedAt = first?.started_at ?? null;
  return { from, to, inWindow, dials, whereFrom, firstDialDate: firstStartedAt === null ? null : berlinTime(new Date(firstStartedAt)).date };
}

// tips = the sales folder's eligible tips: the opener picker offers the openers.md ones.
export async function reportAnswer(db: DatabaseSync, now: string, period: ReportPeriod, micTone: MicTone, tips: Tip[]): Promise<ReportAnswer> {
  const { from, to, inWindow, dials, whereFrom, firstDialDate } = readWindow(db, now, period);
  const toneFrom = addDays(to, 1 - TONE_DAYS);
  return {
    from,
    to,
    total: countsOf(inWindow),
    perIcp: groupsBy(inWindow, (call) => call.icp),
    perDaypart: groupsBy(inWindow, (call) => call.daypart, DAYPARTS),
    perRole: groupsBy(inWindow, (call) => call.role),
    perOpener: groupsBy(inWindow, (call) => call.opener),
    objections: objectionsOf(inWindow),
    spam: spamDays(dials.map((call) => ({ date: dateOf(call), pickedUp: talkedOf(call) })), from, to, firstDialDate),
    tone: await toneOf(dials.filter((call) => dateOf(call) >= toneFrom && dateOf(call) <= to), micTone),
    opener: { current: testedOpener(db, tips), choices: openerChoices(tips) },
    weak: readWeak(db, now),
    where: whereOf(dials, whereFrom, to),
  };
}

// --- the write buttons ---

export interface ReportFiles {
  openersFile: string; // knowledge folder / openers.md
  icpLibraryFile: string;
}

const percent = (part: number, whole: number): number => Math.round((part / whole) * 100);

// "2026-12-01 to 12-07": the year is said once.
const rangeText = (from: string, to: string): string => `${from} to ${from.slice(0, 4) === to.slice(0, 4) ? to.slice(5) : to}`;

export function openerLine(counts: ReportCounts, from: string, to: string): string {
  const past = `${counts.pastMark} past ${OPENER_MARK_MS / 1000} s${counts.answered === 0 ? "" : ` (${percent(counts.pastMark, counts.answered)}%)`}`;
  return `${counts.answered} answered, ${past}, ${rangeText(from, to)} (powerhour)`;
}

export function icpLine(counts: ReportCounts, from: string, to: string): string {
  return `dials ${counts.dials}, answered ${counts.answered}, conversations ${counts.conversations}, meetings ${counts.meetings}, do not call ${counts.doNotCall}, ${rangeText(from, to)} (powerhour)`;
}

// Only on the route call. The line is the period's numbers of that opener / ICP; no call for the name in the window, or no exact heading or line in the file: notFound, nothing written.
export function writeReportResult(db: DatabaseSync, files: ReportFiles, body: ReportWriteBody, now: string): ReportWriteAnswer {
  const { from, to, inWindow } = readWindow(db, now, body.period);
  const mine = inWindow.filter((call) => (body.target === "opener" ? call.opener : call.icp) === body.name);
  if (mine.length === 0) return { notFound: true };
  const counts = countsOf(mine);
  const outcome =
    body.target === "opener"
      ? writeFieldLine(files.openersFile, body.name, openerLine(counts, from, to))
      : writeResultsRow(files.icpLibraryFile, body.name, icpLine(counts, from, to));
  return outcome === "written" ? { written: true } : { notFound: true };
}
