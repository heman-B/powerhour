// Each AI job's prompt, schema and output check.
import type { Decision, ReviewInput, ReviewOutput, Segment, Tip, Transcripts, Who } from "../shared/types.ts";
import { isObject, outputCheck, tipBlock, tippedLineList } from "./ai-check.ts";

// claude.ts's ask with its process edge already bound: the structured result, or a throw.
export type Ask = (model: string, prompt: string, schema: object) => Promise<unknown>;

const DECISIONS: readonly Decision[] = ["callback", "email", "meeting", "not_interested", "do_not_call"];
const WHO: readonly Who[] = ["gatekeeper", "prospect", "both"];

const text = { type: "string" } as const;
const textOrNull = { type: ["string", "null"] } as const;
const texts = { type: "array", items: text } as const;
const TIP_CHARS = 300; // judging a call against a tip needs its gist; the email tips likewise

export const reviewSchema: object = {
  type: "object",
  additionalProperties: false,
  required: [
    "who", "gatekeeper", "direct_line", "email", "prospect_cares", "objections", "signals", "me_well", "me_fix",
    "next_steps", "decision", "reason", "callback_at", "meeting_start", "email_draft", "summary",
  ],
  properties: {
    who: { type: ["string", "null"], enum: [...WHO, null] },
    gatekeeper: {
      type: ["object", "null"],
      additionalProperties: false,
      required: ["name", "said"],
      properties: { name: textOrNull, said: text },
    },
    direct_line: textOrNull,
    email: textOrNull,
    prospect_cares: texts,
    objections: {
      type: "array",
      items: { type: "object", additionalProperties: false, required: ["said", "my_answer"], properties: { said: text, my_answer: text } },
    },
    signals: texts,
    me_well: tippedLineList,
    me_fix: tippedLineList,
    next_steps: texts,
    decision: { type: "string", enum: DECISIONS },
    reason: text,
    callback_at: textOrNull,
    meeting_start: textOrNull,
    email_draft: textOrNull,
    summary: text,
  },
};

// --- the prompt ---

const BERLIN = "Europe/Berlin";
const WEEKDAYS_DE = ["Sonntag", "Montag", "Dienstag", "Mittwoch", "Donnerstag", "Freitag", "Samstag"];

function berlinParts(at: Date): { date: string; time: string; weekday: number; offset: string } {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", {
      timeZone: BERLIN, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
      hourCycle: "h23", weekday: "short", timeZoneName: "longOffset",
    }).formatToParts(at).map((part) => [part.type, part.value]),
  );
  const weekday = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(parts.weekday ?? "");
  const offset = (parts.timeZoneName ?? "GMT").replace("GMT", "") || "+00:00";
  return { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}`, weekday, offset };
}

// The model gets the dates as a table, never as arithmetic: "Donnerstag" is a lookup.
export function dayTable(now: string): string {
  const lines: string[] = [];
  for (let day = 0; day < 14; day += 1) {
    const at = berlinParts(new Date(Date.parse(now) + day * 86_400_000));
    const label = day === 0 ? " (heute)" : day === 1 ? " (morgen)" : "";
    lines.push(`${WEEKDAYS_DE[at.weekday]} ${at.date}, UTC offset ${at.offset}${label}`);
  }
  return lines.join("\n");
}

const clock = (seconds: number): string => {
  const whole = Math.max(0, Math.floor(seconds));
  return `${String(Math.floor(whole / 60)).padStart(2, "0")}:${String(whole % 60).padStart(2, "0")}`;
};

const trackText = (segments: Segment[]): string =>
  segments.length === 0 ? "(nothing)" : segments.map((segment) => `[${clock(segment.start)}] ${segment.text.trim()}`).join("\n");

export function transcriptBlock(transcripts: Transcripts): string {
  const other = transcripts.other === null
    ? "<other_side>\nNot recorded. You hear only my side: work out what they said from my words and my note.\n</other_side>"
    : `<other_side>\n${trackText(transcripts.other)}\n</other_side>`;
  return [
    `<my_side>\n${trackText(transcripts.mic)}\n</my_side>`,
    other,
    `<my_note>\n${trackText(transcripts.note)}\n</my_note>`,
  ].join("\n\n");
}

export function reviewPrompt(input: ReviewInput): string {
  const now = berlinParts(new Date(input.now));
  const card = [input.card.who, input.card.fact, input.card.reason].filter((line) => line !== null).join("\n") || "(no card details)";
  const history = input.history.length === 0 ? "(first conversation with this company)" : input.history.map((line) => `- ${line}`).join("\n");
  // Same for every call first (me, tips), the call last: the shared prefix stays identical across reviews.
  return `You review one German B2B cold call I (the caller) just made for my company. Your JSON is read by my program, and the decision is shown to me for approval after my calling hour. Transcripts are speech-to-text and contain recognition errors.

<me>
${input.founder.trim()}
</me>

${tipBlock(input.tips, TIP_CHARS)}

${tipBlock(input.emailTips, TIP_CHARS, "email_tips")}

<call>
Direction: ${input.direction === "out" ? "I called them" : "they called me"}
Talk time: ${clock(input.talkSeconds)}
Opener I used: ${input.opener ?? "(not recorded)"}
Company card:
${card}
Earlier conversations, newest first:
${history}
</call>

<transcripts>
${transcriptBlock(input.transcripts)}
</transcripts>

My note is what I said to myself right after hanging up. When it and the transcript disagree about what was agreed, the note wins: I heard the other side, the microphone did not.

Now: ${WEEKDAYS_DE[now.weekday]} ${now.date} ${now.time} in Germany (UTC offset ${now.offset}).
Calendar for resolving days the call names:
${dayTable(input.now)}

Pick exactly one decision:
- "do_not_call": they said not to call them again ("rufen Sie nicht mehr an", "nehmen Sie uns aus der Liste"). This blocks the company forever, so a plain "kein Interesse" is never do_not_call. Instead: "not_interested".
- "meeting": a meeting with a date and time was agreed. meeting_start = that time.
- "callback": a time to call again was named (also by a gatekeeper: "Donnerstag um neun ist er da"), or the person was not reached. callback_at = that time; no time named → the next business day, at another time of day than this call.
- "email": they asked me to send an email or information. email_draft = that email.
- "not_interested": they declined.
When several fit, the first in this list wins.

A mailbox or answering machine is not a person: who = null, decision "callback", never "meeting" or "email".

Fields:
- who: "gatekeeper" (I reached only reception/an assistant), "prospect" (the decision maker), "both", or null (nobody).
- gatekeeper: their name if said (else null) and what they said, or null when no gatekeeper.
- direct_line / email: only when spoken in the call or my note, exactly as said (spelled email addresses joined: "m punkt weber at example punkt com" → "m.weber@example.com"); else null. Never guess one.
- prospect_cares, objections (their words + how I answered), signals (buying signals), next_steps: short German lines; quotes stay as said. Empty list when there is nothing.
- me_well, me_fix: what I did well and what I should fix in my calling, judged by <tips>: they are the sales knowledge I work from, so leave your own ideas of good selling out. They judge how I handled the people on the line and any message I left on a mailbox; when nobody was there to talk to and I left no message, both are empty lists, because there was no call to judge. Each item: line = one short German line about this call, carrying the tip's meaning in your own words (never its English words translated one by one); tip_name = the tip it follows, copied exactly from a heading in <tips> (the text after "### "). Where no tip covers what you saw, tip_name = null and the line is your own view: I add those to my list of missing sales knowledge. Empty list when there is nothing.
- reason: one German sentence on why this decision, citing what was said.
- callback_at, meeting_start: ISO 8601 with the UTC offset from the calendar above, e.g. 2026-12-03T09:00:00+01:00; null when not this decision.
- email_draft: German, "Sie", from me, written the way <email_tips> teach (their meaning, never their English words translated one by one), with facts only from the call and <me>; null unless decision is "email".
- summary: one German line for this company's history (who I reached, what came of it).
I read these fields after my calling hour: write them to me as "du" ("deine Notiz sagt …"), never "ich" or "mein".
Every fact about them comes from the call, my note or the card; about me, from <me>. Nothing said → null or an empty list, never an invented name, number, date or promise.`;
}

// --- the output check: repairs what is safe to repair, throws on the rest (the queue retries) ---

const { fail, str, strOrNull, list, tipped } = outputCheck("review");

// An ISO time with an explicit offset; a bare local time would be read as UTC and land an hour off.
function when(value: unknown, field: string): string | null {
  const raw = strOrNull(value, field);
  if (raw === null) return null;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(raw) || Number.isNaN(Date.parse(raw))) {
    return fail(`${field} must be ISO 8601 with an offset, got "${raw}"`);
  }
  return new Date(raw).toISOString();
}

export function parseReviewOutput(raw: unknown, tips: Tip[]): ReviewOutput {
  if (!isObject(raw)) return fail("not an object");
  const decision = raw.decision;
  if (typeof decision !== "string" || !DECISIONS.includes(decision as Decision)) return fail(`decision must be one of ${DECISIONS.join(", ")}`);
  const who = raw.who === null || raw.who === undefined ? null : raw.who;
  if (who !== null && (typeof who !== "string" || !WHO.includes(who as Who))) return fail("who must be gatekeeper, prospect, both or null");

  const gk = raw.gatekeeper;
  if (gk !== null && gk !== undefined && !isObject(gk)) return fail("gatekeeper must be an object or null");
  const gatekeeper = isObject(gk) ? { name: strOrNull(gk.name, "gatekeeper.name"), said: str(gk.said, "gatekeeper.said") } : null;

  if (!Array.isArray(raw.objections)) return fail("objections must be a list");
  const objections = raw.objections.map((item, index) => {
    if (!isObject(item)) return fail(`objections[${index}] must be an object`);
    return { said: str(item.said, `objections[${index}].said`), my_answer: str(item.my_answer, `objections[${index}].my_answer`) };
  });

  const callbackAt = when(raw.callback_at, "callback_at");
  const meetingStart = when(raw.meeting_start, "meeting_start");
  const emailDraft = strOrNull(raw.email_draft, "email_draft");
  if (decision === "callback" && callbackAt === null) fail("decision callback needs callback_at");
  if (decision === "meeting" && meetingStart === null) fail("decision meeting needs meeting_start");
  if (decision === "email" && emailDraft === null) fail("decision email needs email_draft");
  if (who === null && (decision === "meeting" || decision === "email")) fail(`nobody was reached, so no ${decision}`);

  return {
    who: who as Who | null,
    gatekeeper,
    direct_line: strOrNull(raw.direct_line, "direct_line"),
    email: strOrNull(raw.email, "email"),
    prospect_cares: list(raw.prospect_cares, "prospect_cares"),
    objections,
    signals: list(raw.signals, "signals"),
    me_well: tipped(raw.me_well, "me_well", tips),
    me_fix: tipped(raw.me_fix, "me_fix", tips),
    next_steps: list(raw.next_steps, "next_steps"),
    decision: decision as Decision,
    reason: str(raw.reason, "reason"),
    // A time or draft beside another decision is dropped: the decision's own effects read only its own field.
    callback_at: decision === "callback" ? callbackAt : null,
    meeting_start: decision === "meeting" ? meetingStart : null,
    email_draft: decision === "email" ? emailDraft : null,
    summary: str(raw.summary, "summary"),
  };
}

// Throws when the model's answer is not a valid ReviewOutput.
export async function runReview(ask: Ask, model: string, input: ReviewInput): Promise<ReviewOutput> {
  return parseReviewOutput(await ask(model, reviewPrompt(input), reviewSchema), input.tips);
}
