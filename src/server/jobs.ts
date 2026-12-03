import type { DatabaseSync } from "node:sqlite";
import type {
  BriefInput, BriefOutput, CallRow, FixInput, FixOutput, JobKind, JobRow, PrepInput, PrepOutput, ReviewInput, ReviewOutput, SessionRow, Tip, Transcripts, WorstCall, WorstInput,
  WorstOutput,
} from "../shared/types.ts";
import { runBriefJob } from "./brief.ts";
import { reserveMeeting } from "./calcom.ts";
import type { Calcom } from "./calcom.ts";
import { berlinTime } from "./days.ts";
import { goalConversations } from "./briefing.ts";
import { selectAll, selectOne } from "./picks.ts";
import { runPrepJob } from "./prep.ts";
import { buildReviewInput, hasReview, storeReview, transcriptsOf } from "./review.ts";
import { transcribeCall } from "./whisper.ts";
import type { WhisperRun } from "./whisper.ts";

// Queue: a job runs, fails, retries after 1, 5, 30 min, then is `failed` until the retry button. One at a time.
// A `prep` job is the exception: its handler retries once itself, so its first failure is final. `brief` takes the normal ladder.

export const RETRY_DELAYS_MINUTES = [1, 5, 30] as const;
export const STALE_RUNNING_MS = 10 * 60_000;
const MINUTE_MS = 60_000;

const plusMs = (iso: string, ms: number): string => new Date(Date.parse(iso) + ms).toISOString();

// A job of this kind for this call is queued once, however often something asks (a rerun after a crash asks again).
export function enqueueJob(db: DatabaseSync, kind: JobKind, callId: number, now: string): void {
  if (selectOne<JobRow>(db, "SELECT * FROM job WHERE kind = ? AND call_id = ?", kind, callId) !== undefined) return;
  db.prepare("INSERT INTO job (kind, call_id, next_at) VALUES (?, ?, ?)").run(kind, callId, now);
}

// The same for a job of a session (`fix`, `worst`): once per session, however often something asks.
export function enqueueSessionJob(db: DatabaseSync, kind: Extract<JobKind, "fix" | "worst">, sessionId: number, now: string): void {
  if (selectOne<JobRow>(db, "SELECT * FROM job WHERE kind = ? AND session_id = ?", kind, sessionId) !== undefined) return;
  db.prepare("INSERT INTO job (kind, session_id, next_at) VALUES (?, ?, ?)").run(kind, sessionId, now);
}

// Every conversation of a session gets its transcribe job, whichever way the call was closed (gap end, call log, restart).
// A call outside a session was never recorded, so there is nothing to transcribe.
export function enqueueTalkedCalls(db: DatabaseSync, now: string): void {
  db.prepare(
    `INSERT INTO job (kind, call_id, next_at)
     SELECT 'transcribe', id, ? FROM call
     WHERE result = 'talked' AND session_id IS NOT NULL AND id NOT IN (SELECT call_id FROM job WHERE kind = 'transcribe' AND call_id IS NOT NULL)
     ORDER BY id`,
  ).run(now);
}

// A job `running` since before a restart is not running any more.
export function requeueStaleJobs(db: DatabaseSync, now: string): void {
  db.prepare("UPDATE job SET status = 'queued' WHERE status = 'running' AND started_at < ?").run(plusMs(now, -STALE_RUNNING_MS));
}

// The header's "offline: N jobs waiting": jobs that failed at least once and wait for their retry.
export function offlineJobs(db: DatabaseSync): number {
  return selectOne<{ n: number }>(db, "SELECT count(*) AS n FROM job WHERE status = 'queued' AND attempts > 0")?.n ?? 0;
}

export type RetryOutcome = "queued" | "unknown" | "not_failed";

export function retryJob(db: DatabaseSync, jobId: number, now: string): RetryOutcome {
  const job = selectOne<JobRow>(db, "SELECT * FROM job WHERE id = ?", jobId);
  if (job === undefined) return "unknown";
  if (job.status !== "failed") return "not_failed";
  db.prepare("UPDATE job SET status = 'queued', attempts = 0, next_at = ?, error = NULL WHERE id = ?").run(now, jobId);
  return "queued";
}

export interface JobHandlers {
  transcribe(callId: number): Promise<void>;
  review(callId: number): Promise<void>;
  fix(sessionId: number): Promise<void>;
  worst(sessionId: number): Promise<void>;
  prep(companyId: number): Promise<void>;
  brief(callId: number): Promise<void>;
}

// A handler throws to fail its job. The id is never null for its kinds: a job without one is a broken row and fails loudly.
const callIdOf = (job: JobRow): number => {
  if (job.call_id === null) throw new Error(`job ${job.id} (${job.kind}) has no call`);
  return job.call_id;
};

const sessionIdOf = (job: JobRow): number => {
  if (job.session_id === null) throw new Error(`job ${job.id} (${job.kind}) has no session`);
  return job.session_id;
};

const companyIdOf = (job: JobRow): number => {
  if (job.company_id === null) throw new Error(`job ${job.id} (${job.kind}) has no company`);
  return job.company_id;
};

function runHandler(handlers: JobHandlers, job: JobRow): Promise<void> {
  switch (job.kind) {
    case "transcribe":
      return handlers.transcribe(callIdOf(job));
    case "review":
      return handlers.review(callIdOf(job));
    case "fix":
      return handlers.fix(sessionIdOf(job));
    case "worst":
      return handlers.worst(sessionIdOf(job));
    case "prep":
      return handlers.prep(companyIdOf(job));
    case "brief":
      return handlers.brief(callIdOf(job));
  }
}

function failJob(db: DatabaseSync, job: JobRow, error: unknown, now: string): void {
  const attempts = job.attempts + 1;
  const delayMinutes = job.kind === "prep" ? undefined : RETRY_DELAYS_MINUTES[attempts - 1];
  const message = error instanceof Error ? error.message : String(error);
  if (delayMinutes === undefined) {
    db.prepare("UPDATE job SET status = 'failed', attempts = ?, next_at = NULL, error = ? WHERE id = ?").run(attempts, message, job.id);
  } else {
    db.prepare("UPDATE job SET status = 'queued', attempts = ?, next_at = ?, error = ? WHERE id = ?").run(attempts, plusMs(now, delayMinutes * MINUTE_MS), message, job.id);
  }
}

// Runs the next job that is due, preps first (a dial waits for its firm's card; the rest is read after the hour), then oldest; false = none was due.
export async function runNextJob(db: DatabaseSync, handlers: JobHandlers, now: () => string): Promise<boolean> {
  const job = selectOne<JobRow>(db, "SELECT * FROM job WHERE status = 'queued' AND (next_at IS NULL OR next_at <= ?) ORDER BY (kind = 'prep') DESC, id LIMIT 1", now());
  if (job === undefined) return false;
  db.prepare("UPDATE job SET status = 'running', started_at = ? WHERE id = ?").run(now(), job.id);
  try {
    await runHandler(handlers, job);
    db.prepare("UPDATE job SET status = 'done', next_at = NULL, error = NULL WHERE id = ?").run(job.id);
  } catch (error) {
    failJob(db, job, error, now());
  }
  return true;
}

export async function runDueJobs(db: DatabaseSync, handlers: JobHandlers, now: () => string): Promise<void> {
  while (await runNextJob(db, handlers, now));
}

// --- the coaching jobs of a session: when they are queued and what they read ---

// The me_fix lines of the latest earlier session day that has any (Berlin days): the day before, or the last day worked after a weekend.
export function meFixNotes(db: DatabaseSync, sessionId: number): string[] {
  const reviews = db
    .prepare(
      `SELECT session.started_at, review.ai FROM review JOIN call ON call.id = review.call_id JOIN session ON session.id = call.session_id
       WHERE session.id < ? ORDER BY session.id DESC, call.id`,
    )
    .iterate(sessionId) as Iterable<{ started_at: string; ai: string }>;
  const notes: string[] = [];
  let day: string | null = null;
  for (const review of reviews) {
    const reviewDay = berlinTime(new Date(review.started_at)).date;
    if (day !== null && reviewDay !== day) break;
    const lines = (JSON.parse(review.ai) as ReviewOutput).me_fix;
    if (lines.length === 0) continue;
    day = reviewDay;
    notes.push(...lines.map((item) => item.line));
  }
  return notes;
}

// The goal is fixed when the session starts. `fix` runs on the day's first session, and only when an earlier day left notes: runFix has nothing to pick from otherwise.
export function startSessionJobs(db: DatabaseSync, sessionId: number, now: string): void {
  db.prepare("UPDATE session SET goal_conversations = ? WHERE id = ?").run(goalConversations(db), sessionId);
  const previous = selectOne<{ started_at: string }>(db, "SELECT started_at FROM session WHERE id < ? ORDER BY id DESC LIMIT 1", sessionId);
  const firstOfDay = previous === undefined || berlinTime(new Date(previous.started_at)).date !== berlinTime(new Date(now)).date;
  if (firstOfDay && meFixNotes(db, sessionId).length > 0) enqueueSessionJob(db, "fix", sessionId, now);
}

// `worst` waits until the session's reviews are all in and none is pending (every card approved or changed): a replay of the worst
// moment from half the conversations would pick the wrong one. A review whose job failed does not hold it back.
export function enqueueWorstWhenReviewed(db: DatabaseSync, callId: number, now: string): void {
  const call = selectOne<CallRow>(db, "SELECT * FROM call WHERE id = ?", callId);
  if (call === undefined || call.session_id === null) return;
  const counts = selectOne<{ reviewed: number; pending: number; unfinished: number }>(
    db,
    `SELECT
       (SELECT count(*) FROM review JOIN call ON call.id = review.call_id WHERE call.session_id = ?) AS reviewed,
       (SELECT count(*) FROM review JOIN call ON call.id = review.call_id WHERE call.session_id = ? AND review.status = 'pending') AS pending,
       (SELECT count(*) FROM job JOIN call ON call.id = job.call_id
          WHERE call.session_id = ? AND job.kind IN ('transcribe', 'review') AND job.status IN ('queued', 'running')) AS unfinished`,
    call.session_id,
    call.session_id,
    call.session_id,
  );
  if (counts !== undefined && counts.reviewed > 0 && counts.pending === 0 && counts.unfinished === 0) enqueueSessionJob(db, "worst", call.session_id, now);
}

export const buildFixInput = (db: DatabaseSync, sessionId: number, tips: Tip[], founder: string): FixInput => ({ founder, meFix: meFixNotes(db, sessionId), tips });

// The session's reviewed conversations with their transcripts; one that is not transcribed has nothing to quote and is left out.
export function buildWorstInput(db: DatabaseSync, sessionId: number, tips: Tip[], founder: string): WorstInput {
  const rows = selectAll<CallRow & { ai: string }>(
    db,
    "SELECT call.*, review.ai FROM call JOIN review ON review.call_id = call.id WHERE call.session_id = ? ORDER BY call.id",
    sessionId,
  );
  const calls = rows.flatMap((row): WorstCall[] => {
    const transcripts = transcriptsOf(row);
    return transcripts === null ? [] : [{ callId: row.id, review: JSON.parse(row.ai) as ReviewOutput, transcripts }];
  });
  return { founder, calls, tips };
}

// --- the handlers ---

export interface HandlerDeps {
  db: DatabaseSync;
  now: () => string;
  audioDir: string;
  whisper: WhisperRun;
  whisperModel: string;
  review: (input: ReviewInput) => Promise<ReviewOutput>; // ai.ts runReview with its model and ask already bound
  calcom: Calcom; // the review job holds the agreed slot; it never books
  fix: (input: FixInput) => Promise<FixOutput>; // ai-coach.ts runFix, likewise
  worst: (input: WorstInput) => Promise<WorstOutput>; // runWorst, likewise
  tips: () => Tip[]; // the eligible tips of the sales-knowledge folder, read when the job runs
  prep: (input: PrepInput) => Promise<PrepOutput>; // ai-prep.ts runPrep, likewise
  icpLibrary: () => string | null; // icp-library.md as text, null = the file is missing; read when the job runs
  founder: () => string; // founder.md as text, read when the job runs
  emailTips: () => Tip[]; // the eligible email tips of email-writing.md, read when the job runs
  brief: (input: BriefInput) => Promise<BriefOutput>; // ai-brief.ts runBrief, likewise
  meetingTips: () => Tip[]; // the eligible meeting tips of discovery.md, read when the job runs
}

const requireSession = (db: DatabaseSync, sessionId: number): SessionRow => {
  const session = selectOne<SessionRow>(db, "SELECT * FROM session WHERE id = ?", sessionId);
  if (session === undefined) throw new Error(`session ${sessionId} not found`);
  return session;
};

function saveTranscripts(db: DatabaseSync, callId: number, transcripts: Transcripts): void {
  db.prepare("UPDATE call SET transcript_mic = ?, transcript_note = ?, transcript_other = ? WHERE id = ?").run(
    JSON.stringify(transcripts.mic),
    JSON.stringify(transcripts.note),
    transcripts.other === null ? null : JSON.stringify(transcripts.other),
    callId,
  );
}

export function createJobHandlers(deps: HandlerDeps): JobHandlers {
  const { db } = deps;
  return {
    async transcribe(callId) {
      saveTranscripts(db, callId, await transcribeCall(deps.whisper, deps.whisperModel, deps.audioDir, callId));
      enqueueJob(db, "review", callId, deps.now());
    },

    async review(callId) {
      // A rerun after a crash between the row and the job's `done` skips the model; it still tries a reservation that failed before.
      if (!hasReview(db, callId)) {
        const sources = { founder: deps.founder(), tips: deps.tips(), emailTips: deps.emailTips() };
        storeReview(db, callId, await deps.review(buildReviewInput(db, callId, deps.now(), sources)), deps.now());
      }
      await reserveMeeting(db, deps.calcom, callId);
    },

    // A rerun after a crash between the row and the job's `done` keeps the answer it already stored.
    async fix(sessionId) {
      if (requireSession(db, sessionId).fix !== null) return;
      const output = await deps.fix(buildFixInput(db, sessionId, deps.tips(), deps.founder()));
      db.prepare("UPDATE session SET fix = ?, skill = ? WHERE id = ?").run(JSON.stringify(output), output.fix, sessionId);
    },

    async worst(sessionId) {
      if (requireSession(db, sessionId).worst !== null) return;
      const output = await deps.worst(buildWorstInput(db, sessionId, deps.tips(), deps.founder()));
      db.prepare("UPDATE session SET worst = ? WHERE id = ?").run(JSON.stringify(output), sessionId);
    },

    prep: (companyId) => runPrepJob(db, companyId, { tips: deps.tips(), library: deps.icpLibrary(), founder: deps.founder() }, deps.prep, deps.now),

    brief: (callId) => runBriefJob(db, callId, { tips: deps.meetingTips(), library: deps.icpLibrary(), founder: deps.founder() }, deps.brief),
  };
}
