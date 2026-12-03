import type { BriefOutput, Decision, MeetingBody, Review, ReviewAnswer, ReviewBody, ReviewStats, TippedLine, Transcripts } from "../shared/types.ts";
import { EMAIL_SHAPE } from "../shared/email.ts";
import { tipLabel } from "../shared/tip-labels.ts";
import { berlinTime } from "../server/days.ts";
import { formatClock } from "./clock.ts";
import { isActivatable, isTextField } from "./keys.ts";
import type { KeyEventLike } from "./keys.ts";

export const POLL_MS = 5000;
export const PREVIEW_LINES = 6;

export const DECISION_OPTIONS: readonly { value: Decision; label: string }[] = [
  { value: "callback", label: "Call again" },
  { value: "email", label: "Email" },
  { value: "meeting", label: "Book a meeting" },
  { value: "not_interested", label: "Not interested" },
  { value: "do_not_call", label: "Do not call" },
];

export function decisionLabel(decision: Decision): string {
  const option = DECISION_OPTIONS.find((entry) => entry.value === decision);
  if (option === undefined) throw new Error(`unknown decision "${decision}"`);
  return option.label;
}

// --- data ---

export function needsPolling(answer: ReviewAnswer): boolean {
  return answer.conversations.some((review) => review.job?.status === "queued" || review.job?.status === "running");
}

// The server owns the order; a changed card keeps its place.
export function replaceReview(answer: ReviewAnswer, updated: Review): ReviewAnswer {
  return { ...answer, conversations: answer.conversations.map((review) => (review.callId === updated.callId ? updated : review)) };
}

// --- the change form ---

export interface ChangeInput {
  decision: Decision;
  callbackLocal: string; // the datetime-local value, "" when empty
  reason: string;
}

const LOCAL_DATETIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/;
const BERLIN_OFFSETS_MIN = [120, 60]; // summer first, so an ambiguous autumn hour reads as the earlier one

// A datetime-local value is a wall-clock time; it means Berlin. null = no such Berlin time (malformed, 30 Feb, the skipped spring hour).
export function berlinLocalToIso(local: string): string | null {
  const match = LOCAL_DATETIME.exec(local);
  if (match === null) return null;
  const [, year, month, day, hour, minute] = match;
  const wanted = Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute));
  for (const offsetMinutes of BERLIN_OFFSETS_MIN) {
    const candidate = new Date(wanted - offsetMinutes * 60_000);
    const berlin = berlinTime(candidate);
    if (berlin.date === `${year}-${month}-${day}` && berlin.minutes === Number(hour) * 60 + Number(minute)) {
      return candidate.toISOString();
    }
  }
  return null;
}

// A string is the reason the change is refused; nothing is sent then.
export function changeBody(input: ChangeInput): ReviewBody | string {
  const reason = input.reason.trim();
  if (reason === "") return "A reason is required.";
  if (input.decision !== "callback") return { action: "change", decision: input.decision, reason };
  if (input.callbackLocal === "") return "A callback needs a time.";
  const callbackAt = berlinLocalToIso(input.callbackLocal);
  if (callbackAt === null) return "That is not a valid Berlin time.";
  return { action: "change", decision: input.decision, callbackAt, reason };
}

// --- the meeting area ---

export interface MeetingInput {
  emailText: string; // the field, "" when empty: the server then uses the stored or spoken address
  start: string | null; // a free slot I picked; null = the agreed time
}

// A string is the reason nothing is sent.
export function meetingBody(input: MeetingInput): MeetingBody | string {
  const email = input.emailText.trim();
  if (email !== "" && !EMAIL_SHAPE.test(email)) return "That is not an email address.";
  return { ...(email === "" ? {} : { email }), ...(input.start === null ? {} : { start: input.start }) };
}

// null = no invite went out yet, so the card offers the button.
export function inviteSentText(meeting: Review["meeting"]): string | null {
  if (meeting === null || meeting.inviteSentAt === null) return null;
  return `Invite sent ${berlinStamp(meeting.inviteSentAt)} for ${berlinStamp(meeting.start)}`;
}

// --- text ---

export function conversationsText(stats: Pick<ReviewStats, "conversations" | "goal">): string {
  const count = `${stats.conversations} ${stats.conversations === 1 ? "conversation" : "conversations"}`;
  return stats.goal === null ? count : `${count} · goal ${stats.goal}`;
}

export function pickUpText(rate: number | null): string {
  return rate === null ? "–" : `${Math.round(rate * 100)}%`;
}

export function noAnswersText(count: number): string | null {
  if (count === 0) return null;
  return `${count} other ${count === 1 ? "call" : "calls"}, retries planned`;
}

export function icpLine(row: ReviewStats["perIcp"][number]): string {
  return `${row.icp}: ${row.dials} ${row.dials === 1 ? "dial" : "dials"} · ${row.conversations} ${row.conversations === 1 ? "conversation" : "conversations"}`;
}

export function talkTimeText(seconds: number): string {
  return formatClock(seconds * 1000);
}

// A line with no tip behind it is the model's own view: shown as such, it marks missing sales knowledge.
export const tippedText = (item: TippedLine): string => (item.tip_name === null ? `${item.line} (no tip)` : `${item.line} · tip: ${tipLabel(item.tip_name)}`);

export interface BriefView {
  goal: string;
  opening: { words: string; tip: string };
  questions: { number: number; words: string; tip: string }[];
}

// null = no brief yet: the card's job line says whether it is queued, running or failed.
export function briefView(brief: BriefOutput | null): BriefView | null {
  if (brief === null) return null;
  return {
    goal: brief.goal,
    opening: { words: brief.opening.words, tip: tipLabel(brief.opening.tip_name) },
    questions: brief.questions.map((question, index) => ({ number: index + 1, words: question.words, tip: tipLabel(question.tip_name) })),
  };
}

const BERLIN_STAMP = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Europe/Berlin",
  weekday: "short",
  day: "numeric",
  month: "short",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

export function berlinStamp(iso: string): string {
  return `${BERLIN_STAMP.format(new Date(iso))} (Berlin)`;
}

// --- transcripts ---

export interface TranscriptView {
  mine: string[];
  other: string[] | null; // null = the other side was not recorded
  note: string[];
}

// The tracks start at different moments (the other side's recording starts at "agreed"), so each keeps its own clock and is never interleaved.
export function transcriptView(transcripts: Transcripts): TranscriptView {
  const lines = (segments: Transcripts["mic"]): string[] =>
    segments.filter((segment) => segment.text.trim() !== "").map((segment) => `${formatClock(segment.start * 1000)}  ${segment.text.trim()}`);
  return {
    mine: lines(transcripts.mic),
    other: transcripts.other === null ? null : lines(transcripts.other),
    note: lines(transcripts.note),
  };
}

export function previewLines(lines: readonly string[], expanded: boolean): { shown: readonly string[]; hidden: number } {
  if (expanded || lines.length <= PREVIEW_LINES) return { shown: lines, hidden: 0 };
  return { shown: lines.slice(0, PREVIEW_LINES), hidden: lines.length - PREVIEW_LINES };
}

// --- keys: Enter approve · C change · ↓ ↑ cards · N replay after the last card ---

export type ReviewKeyAction = "approve" | "change" | "down" | "up" | "next";

export interface ReviewKeyContext {
  formOpen: boolean; // the change form is open: it owns the keyboard
  index: number; // the current card
  count: number; // cards
}

export function moveIndex(index: number, count: number, step: 1 | -1): number {
  return Math.min(Math.max(index + step, 0), Math.max(count - 1, 0));
}

export function reviewKeyAction(event: KeyEventLike, context: ReviewKeyContext): ReviewKeyAction | null {
  if (event.repeat || event.ctrlKey || event.metaKey || event.altKey) return null;
  if (context.formOpen || isTextField(event.target)) return null;
  const key = event.key.toLowerCase();
  // A focused button or link activates itself on Enter; acting here too would act twice.
  if (key === "enter") return isActivatable(event.target) || context.count === 0 ? null : "approve";
  if (key === "c") return context.count === 0 ? null : "change";
  if (key === "arrowdown") return "down";
  if (key === "arrowup") return "up";
  if (key === "n") return context.index >= context.count - 1 ? "next" : null;
  return null;
}
