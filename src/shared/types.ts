// Every shape that crosses a boundary: db rows, browser <-> server, rules input/output.
// Row interfaces mirror schema.sql column for column; 0/1 columns are SQLite booleans.

export type CallResult = "no_answer" | "busy" | "dead" | "voicemail" | "talked" | "missed_in";
export type Daypart = "early" | "midday" | "late";
export type NumberKind = "direct" | "mobile" | "other" | "switchboard" | "learned";
export type Archived = "none" | "soft" | "hard";
export type Track = "mic" | "note" | "other";

export interface CompanyRow {
  id: number;
  register_id: string | null;
  domain: string | null;
  name_city: string | null; // set only when both name and city are known
  name: string | null; // a CSV row only must carry a phone number
  city: string | null; // the firm's own town (lookups, dedup, prep)
  metro: string | null; // the big city it belongs to (Großstadt list): what the ICP city filter reads, the town when null
  employees: string | null; // as the source wrote it; a leading ~ = the Scout's estimate (prep reads this one)
  employees_min: number | null; // parsed from employees at import; both null = size unknown
  employees_max: number | null;
  industry: string | null;
  about_company: string | null; // what the firm's own pages say that helps a sales call, "; "-separated facts (Scout v33)
  state: string | null;
  country: string | null;
  ad_title: string | null;
  ad_since: string | null;
  ad_source: string | null;
  news_title: string | null;
  news_since: string | null;
  register_change: string | null; // one line, e.g. a new managing director entered
  register_change_since: string | null;
  note: string | null;
  source_url: string | null;
  import_order: number;
  blocked_at: string | null;
  blocked_reason: string | null;
  blocked_call_id: number | null;
  not_interested_at: string | null;
}

export interface PersonRow {
  id: number;
  company_id: number;
  name: string;
  salutation: string | null; // "Herr", "Frau Dr." as Scout found it; null = no source showed it (never guessed)
  role: string | null;
  email: string | null;
  contact_no: string | null;
  also_at: string | null;
  note: string | null; // business facts about the person (in role since, previous firm, press quote)
}

export interface NumberRow {
  id: number;
  company_id: number;
  person_id: number | null; // null = reaches the company, not a named person
  e164: string;
  kind: NumberKind;
  no_answers: number;
  archived: Archived;
  archived_at: string | null;
  came_back: 0 | 1;
  dead: 0 | 1;
}

export interface SessionRow {
  id: number;
  started_at: string;
  ended_at: string | null;
  icps: string; // JSON string[]
  both_sides: 0 | 1;
  state: string; // JSON, owned by server/session.ts
  goal_conversations: number | null;
  skill: string | null; // today's fix sentence
  fix: string | null; // JSON FixOutput, set by the `fix` job
  worst: string | null; // JSON WorstOutput, set by the `worst` job
}

export interface CallRow {
  id: number;
  session_id: number | null; // null = inbound outside a session
  e164: string;
  number_id: number | null; // null = unknown caller (spec: rings through as "unknown")
  company_id: number | null;
  person_id: number | null;
  icp: string | null;
  direction: "out" | "in";
  started_at: string;
  answered_at: string | null;
  ended_at: string | null;
  result: CallResult | null; // null while the call is open
  daypart: Daypart | null;
  weekday: number | null; // 1 = Monday … 7 = Sunday, Berlin
  audio_partial: 0 | 1;
  note_missing: 0 | 1;
  transcript_mic: string | null;
  transcript_note: string | null;
  transcript_other: string | null;
  opener: string | null;
}

export interface CallbackRow {
  id: number;
  company_id: number;
  person_id: number | null;
  number_id: number;
  due_at: string;
  kind: "agreed" | "missed_in";
  done_call_id: number | null;
}

// --- rules.ts: pickNext(now, data) ---

export interface PickData {
  sessionId: number;
  icps: string[]; // the session's chosen ICPs, in rotation order
  icpOf: Record<number, string>; // company id → the first session ICP (rotation order) whose filter it matches; every company in `companies` has one
  callingHours: Record<string, { from: string; to: string }>; // "HH:MM" Berlin; ICP missing = 08:00–18:00
  companies: CompanyRow[]; // only those matching at least one session ICP
  people: PersonRow[];
  numbers: NumberRow[];
  calls: CallRow[]; // every earlier call to these numbers, this session's included
  callbacks: CallbackRow[]; // open ones + those done by a call in `calls` (done_call_id tells callback dials from cold ones)
}

export type PickReason = "missed_in" | "callback" | "new" | "retry";

export type PickResult =
  | { kind: "call"; numberId: number; personId: number | null; reason: PickReason }
  | { kind: "empty"; nextAt: string | null }; // nextAt = next due callback, null if none

// --- routes ---

export interface Check {
  name: string;
  status: "ok" | "warn" | "fail";
  text: string;
}

// An empty list or a null bound = any value. Text values compare trimmed + case-insensitive; a firm without the value
// fails a restricted list. Employees: the firm's min–max overlaps the filter's; unknown size passes.
export interface IcpFilter {
  employeesMin: number | null;
  employeesMax: number | null;
  industries: string[];
  states: string[];
  cities: string[];
  countries: string[];
}

export interface IcpRow {
  name: string;
  employees_min: number | null;
  employees_max: number | null;
  industries: string; // JSON string[]
  states: string; // JSON string[]
  cities: string; // JSON string[]
  countries: string; // JSON string[]
  excluded: string; // JSON number[]: company ids this ICP leaves to another ICP
  created_at: string;
}

// POST /api/icp creates (409 if the name exists) · PUT /api/icp replaces filter + excluded (404 if unknown).
// moveHere is applied in the same write: every OTHER stored ICP that takes one of those firms adds it to its excluded.
export interface IcpBody {
  name: string; // trimmed, not empty
  filter: IcpFilter;
  excluded: number[]; // company ids this ICP leaves out ("leave out" + the ones still left out from before)
  moveHere: number[]; // company ids the other ICPs give up to this one; never also in excluded
}

// POST /api/icp/overlap with an IcpBody (name new or stored): the firms the ICP would take that another ICP takes too.
// Writes nothing. Firms sorted by name (no name last), icps in created order.
export interface IcpOverlap {
  firms: { id: number; name: string | null; city: string | null; icps: string[] }[];
}

// DELETE /api/icp (409 while the open session uses it).
export interface IcpDeleteBody {
  name: string;
}

export interface FilterValue {
  value: string; // as stored on the firms
  firms: number;
}

export interface StartAnswer {
  // created order; firms = firms it takes, ready = people/numbers callable now, unknownSize = taken firms with no size,
  // leftOut = firms its filter matches that it leaves to another ICP right now (by name, no name last)
  icps: { name: string; filter: IcpFilter; firms: number; ready: number; unknownSize: number; leftOut: { id: number; name: string | null; city: string | null }[] }[];
  values: {
    industries: FilterValue[];
    states: FilterValue[];
    cities: FilterValue[];
    countries: FilterValue[];
    missing: { industry: number; state: number; city: number; country: number; employees: number }; // firms without that value
  };
  unmatched: { id: number; name: string | null; city: string | null; employees: string | null }[]; // firms no ICP matches, import order
  checks: Check[];
}

export interface SessionBody {
  icps: string[]; // at least one, each a stored ICP that matches at least one firm
  bothSides: boolean;
}

export interface ImportBody {
  csv: string; // the file's text, already decoded by the browser
}

export type Digit = "0" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "*" | "#";

export type KeyBody =
  | { key: "hangup" | "mute" | "voicemail" | "agreed" | "resume" | "next" | "back" } // back: ready → start, while testing (founder 2026-11-30)
  | { key: "digit"; value: Digit }
  | { key: "pause"; value: string }; // the reason, required

export interface ImportResult {
  added: number;
  updated: number;
  keptBlocked: number;
  merged: { line: number; into: string }[]; // into = the stored company's name
  rejected: { line: number; reason: string }[]; // lines with no usable phone number; saved to rejectedFile, the rest imports
  rejectedFile: string | null; // the rejected lines under the file's own header + reject_reason, re-importable; null = none
  missingColumns: string[]; // config fields whose header the file lacks; shown, never refused
  droppedNumbers: { line: number; value: string; reason: string }[]; // unusable or premium cells; the row still imports
}

// --- server -> browser, one full ViewState per SSE message ---

export type Screen = "start" | "checking" | "briefing" | "practice" | "ready" | "picking" | "preview" | "ringing" | "talking" | "gap" | "paused" | "over" | "review" | "inbound";

export interface HistoryEntry {
  at: string;
  result: CallResult;
  summary: string | null;
  gatekeeper: string | null;
}

export interface CallView {
  id: number;
  e164: string;
  known: boolean; // false = the number is in no list (inbound shows "unknown number")
  card: { who: string | null; basics: string | null; fact: string | null; reason: string | null }; // null lines are hidden; basics = size, industry, place from the record; fact = a trigger title, never a note
  proofUrl: string | null; // company.source_url
  history: HistoryEntry[];
  calling: boolean; // Phone Link has not pressed Call yet: nothing rings
  ringingSince: string; // from the moment Call was pressed
  answeredAt: string | null;
  gapEndsAt: string | null;
  dialAt: string | null; // preview only: when the call dials by itself; null = not in preview
  muted: boolean;
  recordingOther: boolean;
  prep: { card: PrepOutput | null; at: string } | null; // null = the firm has none; card null = it failed: "no prep"
  openerTip: Tip | null; // the standard opener, for every firm prepped or not: the best eligible openers.md tip; null = none exists
  askFor: AskFor[]; // the firm's people: the call's person first, then the others in import order; [] = no firm
  sharedLine: boolean; // the dialed number is no one person's own (switchboard): reception answers, so the screen lists askFor
}

export interface AskFor {
  salutation: string | null;
  name: string;
  role: string | null;
}

export interface ViewState {
  screen: Screen;
  checks: Check[]; // the last start check, shown on start/checking
  hour: { leftMs: number; runningSince: string | null } | null; // leftMs = left at runningSince; runningSince null = stopped; hour null = none
  phone: { ok: boolean; text: string };
  call: CallView | null;
  pause: { reason: string; since: string } | null;
  pendingPause: string | null; // pause pressed in talking/gap: its reason, until paused after the gap
  hourEndsAfterCall: boolean; // hour ran out mid-call: this call + gap finish, then over
  preparing: string | null; // picking only: the firm whose call card is still being written, the dial waits for it; null = not waiting
  stats: { dials: number; conversations: number } | null; // this session; null outside a session
  ready: { callable: number; callbacksDue: number } | null; // ready screen only
  over: { reason: string; nextAt: string | null } | null; // over screen only; nextAt = next due callback
  reviewSessionId: number | null; // review screen only: the session GET /api/review/:sessionId reads
  bothSides: boolean;
  alert: string | null; // server-side red banner (disk write failed)
  offlineJobs: number; // > 0 → header "offline: N jobs waiting"
}

// --- AI jobs and the review screen ---

export type Decision = "callback" | "email" | "meeting" | "not_interested" | "do_not_call";
export type JobKind = "transcribe" | "review" | "fix" | "worst" | "prep" | "brief"; // fix and worst belong to a session, prep to a company, the others to a call
export type JobStatus = "queued" | "running" | "done" | "failed";
export type ReviewStatus = "pending" | "approved" | "changed";
export type Who = "gatekeeper" | "prospect" | "both";

export interface Segment {
  start: number; // seconds from the start of the call's recording of that track
  end: number;
  text: string;
}

// Stored as JSON in call.transcript_mic / _note / _other.
export interface Transcripts {
  mic: Segment[];
  note: Segment[]; // [] when the note is missing
  other: Segment[] | null; // null = the other side was not recorded
}

export interface ReviewInput {
  now: string; // when the review runs; "Donnerstag um neun" is resolved from it (Europe/Berlin)
  card: { who: string | null; fact: string | null; reason: null }; // fact = a trigger, else Scout's note (the screen card never shows notes)
  founder: string; // founder.md
  tips: Tip[]; // the phone tips: me_well/me_fix are judged by them
  emailTips: Tip[]; // email-writing.md's email tips: the email_draft follows them
  history: string[]; // summaries of the company's last 5 earlier reviewed calls, newest first
  direction: "out" | "in";
  talkSeconds: number;
  opener: string | null;
  transcripts: Transcripts;
}

// A judgement of my calling and the tip behind it; null = no tip covers it (the model's own view: a knowledge gap).
export interface TippedLine {
  line: string;
  tip_name: string | null;
}

// The `review` job's JSON. Field names are the model's, hence snake_case.
export interface ReviewOutput {
  who: Who | null; // null = no person (a mailbox)
  gatekeeper: { name: string | null; said: string } | null;
  direct_line: string | null; // as said; code normalises it to E.164 or drops it
  email: string | null;
  prospect_cares: string[];
  objections: { said: string; my_answer: string }[];
  signals: string[];
  me_well: TippedLine[];
  me_fix: TippedLine[];
  next_steps: string[];
  decision: Decision;
  reason: string;
  callback_at: string | null; // ISO 8601 with offset; set exactly when decision = "callback"
  meeting_start: string | null; // ISO 8601 with offset; only with decision = "meeting"
  email_draft: string | null; // German; set exactly when decision = "email"
  summary: string; // one line for the history
}

export interface ReviewRow {
  call_id: number;
  ai: string; // JSON ReviewOutput, as the model gave it
  decision: Decision; // current: the AI's until changed
  reason: string;
  callback_at: string | null; // current, after days.ts moved it into calling hours
  who: Who | null;
  status: ReviewStatus;
  change: string | null; // JSON ReviewChange, set when status = "changed"
  reservation_uid: string | null; // cal.com reservation
  meeting_start: string | null; // cal.com reservation
  invite_sent_at: string | null; // cal.com invite
  brief: string | null; // JSON BriefOutput, set by the brief job
}

export interface JobRow {
  id: number;
  kind: JobKind;
  call_id: number | null;
  session_id: number | null;
  company_id: number | null;
  status: JobStatus;
  attempts: number;
  next_at: string | null;
  started_at: string | null;
  error: string | null;
}

export type ReviewBody =
  | { action: "approve" }
  | { action: "change"; decision: Decision; callbackAt?: string; reason: string }; // callbackAt required exactly for "callback"

export interface ReviewChange {
  decision: Decision;
  callbackAt: string | null;
  reason: string;
  at: string;
}

// One conversation (result "talked") on the review screen.
export interface Review {
  callId: number;
  startedAt: string;
  who: string | null; // the card's who line
  e164: string;
  direction: "out" | "in";
  talkSeconds: number;
  noteMissing: boolean;
  audioPartial: boolean;
  transcripts: Transcripts | null; // null until transcribed
  ai: ReviewOutput | null; // null until reviewed
  decision: Decision | null; // current; null until reviewed
  reason: string | null;
  callbackAt: string | null;
  status: ReviewStatus | null; // null until reviewed
  blocked: boolean; // the company is blocked by this call's "do not call"; a change undoes it
  job: { id: number; kind: JobKind; status: JobStatus; error: string | null } | null; // the call's newest job not done; null = all done
  meeting: { start: string; inviteSentAt: string | null; held: boolean } | null; // null = no slot held and no invite sent; start = UTC ISO; held = a cal.com reservation exists
  brief: BriefOutput | null; // the meeting prep (`brief` job, queued when the invite is sent); null = none yet. Its job state is in `job`.
}

// --- cal.com meetings ---

export interface MeetingBody {
  email?: string; // typed by me; wins over a stored or spoken address
  start?: string; // a free slot I picked; else the agreed time
}

export type MeetingAnswer = { booked: { start: string; email: string } } | { refused: string; freeSlots: string[] };

export interface EventTypeChoice {
  id: number;
  title: string;
  lengthInMinutes: number;
}

export interface EventTypesAnswer {
  eventTypes: EventTypeChoice[];
  selected: number | null;
}

export interface ReviewStats {
  goal: number | null; // session.goal_conversations; null until set
  conversations: number;
  dials: number;
  pickUpRate: number | null; // answered dials / dials, 0..1; null at 0 dials
  pauses: { at: string; reason: string }[];
  blocks: { callId: number; company: string | null }[]; // "do not call" set by this session's calls
  perIcp: { icp: string; dials: number; conversations: number }[]; // session ICP order
}

export interface ReviewAnswer {
  stats: ReviewStats;
  conversations: Review[]; // call order
  noAnswers: number; // the session's dials that were not conversations
  worst: WorstOutput | null; // the moment the replay starts from; null until the `worst` job is done
}

// --- sales-knowledge tips and the coaching jobs `fix`, `worst`, `prep`, role-play ---

// One `### <name> — <score>/5` item of a sales-knowledge file; knowledge.ts hands out eligible ones only.
export interface Tip {
  file: string; // "openers.md"
  name: string; // the heading text before " — <score>/5", exactly; tip_name fields must equal it
  score: number;
  text: string; // the item's lines under its heading
}

export interface FixInput {
  founder: string; // founder.md
  meFix: string[]; // the me_fix lines of yesterday's reviews
  tips: Tip[];
}

export interface FixOutput {
  fix: string; // one English sentence: the one thing to change today
  tip_name: string | null; // null = no tip fits; an unknown name is set to null by the output check
  why: string;
}

export interface WorstCall {
  callId: number;
  review: ReviewOutput;
  transcripts: Transcripts;
}

export interface WorstInput {
  founder: string; // founder.md
  calls: WorstCall[]; // the session's reviewed conversations
  tips: Tip[];
}

export interface WorstOutput {
  call_id: number; // one of the input's callIds
  moment: string; // quoted from that call's transcripts (the check folds case and whitespace)
  persona: string; // English: who the role-play AI plays in the replay
  tip_name: string | null; // null = no tip fits; an unknown name is set to null by the output check
}

// The record fields a prep may quote, plus "history" (any of the history lines).
export type PrepField =
  | "company" | "city" | "employees" | "about_company" | "ad_title" | "ad_since" | "news_title" | "news_since" | "register_change" | "register_change_since" | "note"
  | "person_salutation" | "person_name" | "person_role" | "person_note" | "person_also_at";

export interface PrepInput {
  founder: string; // founder.md: who I am, what I sell, who gets called
  icp: string | null; // the firm's `### ICP <name>` section of icp-library.md (who, pains, what I offer); null = none written yet
  record: Record<PrepField, string | null>; // null = not known; never quoted
  sourceUrl: string | null; // shown to the model as provenance, never quoted
  history: string[]; // last 5 calls, newest first: summary, gatekeeper said, objections heard
  tips: Tip[];
}

export interface PrepOutput {
  glance: { line: string; field: PrepField | "history"; quote: string }[]; // ≤ 3 short facts for the ringing card, each grounded like facts_used
  reason: string; // German, one line: the answer to "Worum geht's?"
  opener: { words: string; tip_name: string };
  objections: { likely: string; answer: string; tip_name: string }[]; // ≤ 3
  gatekeeper: { words: string; tip_name: string };
  gatekeeper_questions: { likely: string; answer: string; tip_name: string }[]; // ≤ 3: what reception asks before putting me through
  talk_track: { step: string; words: string }[]; // [] when enough_for_track is false
  enough_for_track: boolean;
  facts_used: { field: PrepField | "history"; quote: string }[];
}

// The firm's stored prep; output = JSON PrepOutput, null = the prep failed twice ("no prep").
export interface PrepRow {
  company_id: number;
  input_hash: string;
  output: string | null;
  created_at: string;
}

// The `brief` job: the prep for a booked meeting. The review card already shows the call's cares,
// objections and next steps, so the model writes only what takes thinking: the goal, the opening, the questions.
export type BriefField = PrepField | "history" | "prospect_cares" | "objections" | "signals" | "next_steps" | "summary";

export interface BriefInput {
  founder: string; // as PrepInput.founder
  icp: string | null; // as PrepInput.icp
  record: Record<PrepField, string | null>; // as PrepInput.record
  history: string[]; // the firm's earlier calls, newest first, as PrepInput.history
  review: ReviewOutput; // the call that booked the meeting
  tips: Tip[]; // the tips tagged `meeting`
}

export interface BriefOutput {
  goal: string; // English, one line: what the meeting must end with
  opening: { words: string; tip_name: string }; // German, "Sie": my first minute in the meeting
  questions: { words: string; tip_name: string }[]; // German, as many as the tips give, ≤ MAX_BRIEF_QUESTIONS (screen)
  facts_used: { field: BriefField; quote: string }[];
}

export interface RoleplaySetup {
  mode: "practice" | "replay";
  persona: string; // ICP persona text, or the `worst` job's persona; "" = someone who decides at one of the firms founder.md says I call
  situations: string[]; // objections heard in real calls (German), newest first
  moment: string | null; // replay only: the worst job's moment
  real: Transcripts | null; // replay only: the real call the moment is from, so the AI replays it and the coach compares against it
}

export interface RoleplayTurn {
  speaker: "me" | "them";
  text: string;
}

export interface CoachOutput {
  went_well: TippedLine[];
  fix: TippedLine[]; // tip_name null = the coach's own view, no tip behind it (a knowledge gap)
  verdict: ReplayVerdict | null; // replay only: the second try against the real call; null after a practice
}

export interface ReplayVerdict {
  better: boolean; // the second try handled the moment better than the real call did, judged by the tips
  line: string; // English, one sentence comparing the two
}

// GET /api/briefing
export interface BriefingAnswer {
  goal: number; // conversations: median of the last 5 finished sessions, 3 with none
  skill: string | null; // today's fix sentence; null = no fix today
  ownReminders: string[]; // briefing.md
  tips: Tip[]; // up to 3, one per call stage; the fix's own tip first
  personalFix: { why: string; tip: Tip | null } | null; // tip null = "no matching tip"; null = no fix today
}

// POST /api/roleplay: a turn answers with the reply as streamed text; `end` answers with the coaching as JSON CoachOutput.
export type RoleplayBody = { mode: RoleplaySetup["mode"]; text: string } | { mode: RoleplaySetup["mode"]; end: true };

// GET /api/speech-in: the config's `speechIn`, which listener practice starts with. POST /api/speech-in (one WAV utterance) answers { text }.
export type SpeechIn = "edge" | "whisper";
export interface SpeechInAnswer {
  speechIn: SpeechIn;
}
export interface SpeechInText {
  text: string; // trimmed; "" = nothing heard
}

// --- the weekly report ---

// Outbound dials of a group; inbound calls are not dials and are left out of the whole report.
export interface ReportCounts {
  dials: number; // closed outbound calls (result set)
  answered: number; // result "talked": a person picked up; a mailbox is not a pick-up
  pastMark: number; // answered calls whose talk time (ended_at - answered_at) is over 30 s: the opener test's result
  conversations: number; // answered calls whose review says who = prospect or both; a gatekeeper-only or not-yet-reviewed call is not one
  meetings: number; // reviews whose current decision is "meeting"
  doNotCall: number; // reviews whose current decision is "do_not_call"
}

// One row of a per-ICP / daypart / role / opener table. name null = the call has none (no person role, no opener stored).
export interface ReportGroup extends ReportCounts {
  name: string | null;
}

// A day (Berlin) with dials; baseline = the pooled pick-up rate of the 7 days before it, null when the line has under 7 days of history or no dial in those days.
export interface ReportSpamDay {
  date: string; // YYYY-MM-DD
  dials: number;
  pickedUp: number;
  rate: number; // pickedUp / dials, 0..1
  baseline: number | null;
  flagged: boolean; // baseline is set and rate is below half of it: the screen links to tellows
}

// One objection + my answer, the same pair heard in several calls once (first wording shown); times = calls that heard it, meetings = of those, calls whose decision is "meeting".
export interface ReportObjection {
  said: string;
  myAnswer: string;
  times: number;
  meetings: number;
}

// Down-tone of one session in the window, over the sentence ends of its conversations' mic recordings.
export interface ReportTone {
  sessionId: number;
  startedAt: string; // UTC ISO
  down: number; // measurable sentence ends whose pitch falls over the last 400 ms
  total: number; // measurable sentence ends; down / total = % down, null on screen at 0
  callsMissingAudio: number; // conversations of the session with no mic WAV (swept or never recorded), not in the numbers
}

// The report's window: this many Berlin days up to and including today.
export const REPORT_PERIODS = { week: 7, month: 30, year: 365 } as const;
export type ReportPeriod = keyof typeof REPORT_PERIODS;

// GET /api/report?period=<ReportPeriod>: the period's window, except tone (always the last 7 days: it reads every call's recording) and weak spots (their own 4 weeks).
export interface ReportAnswer {
  from: string; // YYYY-MM-DD, Berlin
  to: string; // YYYY-MM-DD, Berlin = today
  total: ReportCounts;
  perIcp: ReportGroup[]; // by name
  perDaypart: ReportGroup[]; // early, midday, late
  perRole: ReportGroup[]; // person.role of the person asked for; name null = unknown
  perOpener: ReportGroup[]; // call.opener (a tip name); name null = none stored
  objections: ReportObjection[]; // every objection the window's reviews heard, call order
  spam: ReportSpamDay[]; // only days with dials, oldest first
  tone: ReportTone[]; // sessions of the last 7 days with at least one conversation, oldest first
  opener: { current: string | null; choices: string[] }; // the opener under test (setting `current_opener`; null = none picked) and the eligible openers.md tip names, file order
  weak: ReportWeak;
  where: ReportWhere;
}

// Where calling works: the period's window, at least WEAK_WEEKS × 7 Berlin days (a week is too few dials per group), per firm fact of the called company and per kind of line dialed.
export interface ReportWhere {
  from: string; // YYYY-MM-DD
  to: string; // = today
  minDials: number; // RANK_MIN_DIALS: the screen says why a row has no rank
  perIndustry: ReportRankGroup[]; // company.industry as stored (trimmed); name null = none
  perArea: ReportRankGroup[]; // the ICP's city: metro, else the firm's town (icp.ts areaOf)
  perSize: ReportRankGroup[]; // SIZE_BANDS name of the firm's employees midpoint; null = size unknown
  perLine: ReportRankGroup[]; // LINE_NAMES of the dialed number's kind: does a direct line or mobile reach more than the switchboard; null = no number stored
}

// rank 1 = best: ranked rows first (meetings per dial, then conversations per dial, each by its Wilson lower bound), then rows under
// RANK_MIN_DIALS dials (rank null, most dials first), then the group without a name (rank null).
export interface ReportRankGroup extends ReportGroup {
  rank: number | null;
}

// Weak spots: the tips my fix lines name, per 7-day window (Berlin), the last WEAK_WEEKS windows, oldest first; the newest ends today.
// Sources: review.ai me_fix of closed outbound calls (dated by call.started_at) + roleplay.coaching fix (dated by roleplay.started_at).
export interface ReportWeak {
  weeks: ReportWeakWeek[]; // length WEAK_WEEKS, oldest first
  spots: ReportWeakSpot[]; // every tip named at least once in the windows; most lines first, then most in the newest window, then by name (null last)
  gaps: string[]; // the (no tip) lines themselves, newest first, each once, at most MAX_GAP_LINES: the sales knowledge still missing
}

export interface ReportWeakWeek {
  from: string; // YYYY-MM-DD
  to: string;
  calls: number; // closed outbound calls with a review: the me_fix source
  roleplays: number; // role-plays with coaching: the fix source
}

export interface ReportWeakSpot {
  tip: string | null; // the tip_name as stored; null = fix lines with no tip behind them (the screen shows "(no tip)")
  perWeek: number[]; // fix lines naming it, per window, same order as weeks
  total: number;
}

// POST /api/setting/current-opener: name = one of ReportAnswer.opener.choices, exactly; null = stop the test (the best-scored tip is shown again).
export interface CurrentOpenerBody {
  name: string | null;
}

// POST /api/report/write: target "opener" = the `Field` line of the openers.md tip called `name`; "icp" = the `| Results |` row under `### ICP <name>`. Both get the period's numbers of that opener / ICP, as on screen.
export interface ReportWriteBody {
  target: "opener" | "icp";
  name: string; // non-empty
  period: ReportPeriod;
}

// notFound = nothing was written: the heading or the line is not there exactly once, the file is missing, or the window has no call for that name.
export type ReportWriteAnswer = { written: true } | { notFound: true };
