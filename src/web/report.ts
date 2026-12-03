import type {
  CurrentOpenerBody,
  ReportAnswer,
  ReportCounts,
  ReportObjection,
  ReportSpamDay,
  ReportTone,
  ReportWeakWeek,
  ReportWriteAnswer,
  ReportWriteBody,
} from "../shared/types.ts";
import { tipLabel } from "../shared/tip-labels.ts";
import { berlinTime } from "../server/days.ts";
import { readReason } from "./http.ts";

// A POST through sendJson from http.ts; handed in so a test hands in a fake.
export type PostJson = (path: string, body: unknown) => Promise<Response>;

export const NOT_FOUND_TEXT = "not found, nothing written";
export const NO_OPENERS_TEXT = "no openers in openers.md";

const plural = (count: number, one: string, many: string): string => `${count} ${count === 1 ? one : many}`;
const percent = (part: number, whole: number): string => `${Math.round((part / whole) * 100)}%`;

// --- the tables ---

// One number of a report row; share = the funnel step it came from (answered of dials, conversations of answered, meetings of
// conversations; past 30 s of answered), null for a plain count or nothing to divide by.
export interface CountCell {
  value: number;
  share: string | null;
}

// The columns of countCells, in its order; "30 s" is the opener mark of the server's OPENER_MARK_MS.
export const COUNT_LABELS = ["Dials", "Answered", "Past 30 s", "Conversations", "Meetings", "Do not call"] as const;

export function countCells(counts: ReportCounts): CountCell[] {
  const share = (part: number, whole: number): string | null => (whole === 0 ? null : percent(part, whole));
  return [
    { value: counts.dials, share: null },
    { value: counts.answered, share: share(counts.answered, counts.dials) },
    { value: counts.pastMark, share: share(counts.pastMark, counts.answered) },
    { value: counts.conversations, share: share(counts.conversations, counts.answered) },
    { value: counts.meetings, share: share(counts.meetings, counts.conversations) },
    { value: counts.doNotCall, share: null },
  ];
}

// Most meetings first, then most heard; equal rows keep the server's order (first heard first).
export function objectionOrder(objections: readonly ReportObjection[]): ReportObjection[] {
  return [...objections].sort((a, b) => b.meetings - a.meetings || b.times - a.times);
}

// "kein Bedarf ×6 — my answer: … · 2 led to a meeting": ×N only when heard more than once, the meeting part only when there is one.
export function objectionNote(objection: ReportObjection): string {
  const times = objection.times > 1 ? ` ×${objection.times}` : "";
  const meetings = objection.meetings > 0 ? ` · ${objection.meetings} led to a meeting` : "";
  return `${times} — my answer: ${objection.myAnswer}${meetings}`;
}

export function toneText(tone: ReportTone): string {
  const date = berlinTime(new Date(tone.startedAt)).date;
  const missing = tone.callsMissingAudio === 0 ? "" : ` · ${plural(tone.callsMissingAudio, "call", "calls")} without audio`;
  if (tone.total === 0) return `${date}: no measurable sentence ends${missing}`;
  return `${date}: ${percent(tone.down, tone.total)} down (${tone.down} of ${tone.total} sentence ends)${missing}`;
}

export const flaggedSpam = (days: readonly ReportSpamDay[]): ReportSpamDay[] => days.filter((day) => day.flagged);

// A flagged day always has a baseline (types.ts); the line's number is looked up on tellows by hand.
export function spamText(day: ReportSpamDay): string {
  const usual = day.baseline === null ? "" : `, usually ${Math.round(day.baseline * 100)}%`;
  return `${day.date}: ${day.pickedUp} of ${plural(day.dials, "dial", "dials")} picked up (${Math.round(day.rate * 100)}%${usual}). Look the number up on tellows.`;
}

// --- weak spots ---

export const weakTipLabel = (tip: string | null): string => (tip === null ? "(no tip)" : tipLabel(tip));

// "11-24": the window's first day without the year.
export const weekLabel = (week: ReportWeakWeek): string => week.from.slice(5);

// --- the opener under test ---

export interface OpenerPicker {
  choices: { name: string; current: boolean }[];
  emptyText: string | null; // set when there is nothing to pick: no picker is shown
  canStop: boolean;
}

export function openerPicker(opener: ReportAnswer["opener"]): OpenerPicker {
  return {
    choices: opener.choices.map((name) => ({ name, current: name === opener.current })),
    emptyText: opener.choices.length === 0 ? NO_OPENERS_TEXT : null,
    canStop: opener.current !== null,
  };
}

// A string is what went wrong: the screen shows it as it came.
async function send(post: PostJson, path: string, body: unknown): Promise<Response | string> {
  try {
    return await post(path, body);
  } catch (error) {
    return `Could not reach the server: ${error instanceof Error ? error.message : String(error)}`;
  }
}

// null = stored (204); a string = the server's reason (400) or why it was not reached. name null = stop the test.
export async function setOpener(post: PostJson, name: string | null): Promise<string | null> {
  const body: CurrentOpenerBody = { name };
  const response = await send(post, "/api/setting/current-opener", body);
  if (typeof response === "string") return response;
  return response.status === 204 ? null : await readReason(response);
}

// The line the screen shows beside a write button.
export async function writeResult(post: PostJson, body: ReportWriteBody): Promise<string> {
  const response = await send(post, "/api/report/write", body);
  if (typeof response === "string") return response;
  if (!response.ok) return await readReason(response);
  const answer = (await response.json()) as ReportWriteAnswer;
  return "written" in answer ? "written" : NOT_FOUND_TEXT;
}
