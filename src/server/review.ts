import type { DatabaseSync } from "node:sqlite";
import type {
  BriefOutput, CallRow, CompanyRow, JobRow, Review, ReviewAnswer, ReviewBody, ReviewChange, ReviewInput, ReviewOutput, ReviewRow, ReviewStats, SessionRow, Transcripts, WorstOutput,
} from "../shared/types.ts";
import { EMAIL_SHAPE } from "../shared/email.ts";
import { nextCallingMoment } from "./days.ts";
import { normalizePhone } from "./import.ts";
import { callCard, reviewCard, selectAll, selectOne, sessionStats } from "./picks.ts";

// What a review does to the data and what the review screen reads.

const HISTORY_CALLS = 5;

const requireCall = (db: DatabaseSync, callId: number): CallRow => {
  const call = selectOne<CallRow>(db, "SELECT * FROM call WHERE id = ?", callId);
  if (call === undefined) throw new Error(`call ${callId} not found`);
  return call;
};

const parseAi = (json: string): ReviewOutput => JSON.parse(json) as ReviewOutput; // only ever stored after runReview checked it

export function transcriptsOf(call: CallRow): Transcripts | null {
  if (call.transcript_mic === null || call.transcript_note === null) return null;
  return {
    mic: JSON.parse(call.transcript_mic),
    note: JSON.parse(call.transcript_note),
    other: call.transcript_other === null ? null : JSON.parse(call.transcript_other),
  };
}

const talkSecondsOf = (call: CallRow): number =>
  call.answered_at === null || call.ended_at === null ? 0 : Math.round((Date.parse(call.ended_at) - Date.parse(call.answered_at)) / 1000);

// --- the review job: input in, row + effects out ---

// What the files say, read by the caller when the job runs: founder.md, the phone tips, the email tips.
export type ReviewSources = Pick<ReviewInput, "founder" | "tips" | "emailTips">;

export function buildReviewInput(db: DatabaseSync, callId: number, now: string, sources: ReviewSources): ReviewInput {
  const call = requireCall(db, callId);
  const transcripts = transcriptsOf(call);
  if (transcripts === null) throw new Error(`call ${callId} is not transcribed yet`);
  if (call.answered_at === null || call.ended_at === null) throw new Error(`call ${callId} was never answered or never ended`);
  const history =
    call.company_id === null
      ? []
      : selectAll<{ ai: string }>(
          db,
          `SELECT review.ai FROM review JOIN call ON call.id = review.call_id
           WHERE call.company_id = ? AND call.id != ? AND call.started_at < ?
           ORDER BY call.started_at DESC, call.id DESC LIMIT ${HISTORY_CALLS}`,
          call.company_id,
          call.id,
          call.started_at,
        ).map((row) => parseAi(row.ai).summary);
  return {
    now,
    card: reviewCard(db, call),
    ...sources,
    history,
    direction: call.direction,
    talkSeconds: talkSecondsOf(call),
    opener: call.opener,
    transcripts,
  };
}

// An agreed time outside calling hours moves to the next opening; anything unreadable is the model's fault and fails the job.
function movedCallback(callbackAt: string): string {
  const at = new Date(callbackAt);
  if (Number.isNaN(at.getTime())) throw new Error(`callback time "${callbackAt}" is not a date`);
  return nextCallingMoment(at).toISOString();
}

// A company already blocked keeps its first block (and the call that set it).
function blockCompany(db: DatabaseSync, call: CallRow, reason: string, now: string): void {
  if (call.company_id === null) return;
  db.prepare("UPDATE company SET blocked_at = ?, blocked_reason = ?, blocked_call_id = ? WHERE id = ? AND blocked_at IS NULL").run(now, reason, call.id, call.company_id);
}

// Live at once: the rules read an open callback row the moment it exists.
function addCallback(db: DatabaseSync, call: CallRow, dueAt: string): void {
  if (call.company_id === null || call.number_id === null) return;
  db.prepare("INSERT INTO callback (company_id, person_id, number_id, due_at, kind) VALUES (?, ?, ?, ?, 'agreed')").run(call.company_id, call.person_id, call.number_id, dueAt);
}

function learnDirectLine(db: DatabaseSync, call: CallRow, said: string): void {
  if (call.company_id === null) return;
  const phone = normalizePhone(said);
  if ("reason" in phone) return; // not a number, or premium: dropped
  db.prepare("INSERT OR IGNORE INTO number (company_id, person_id, e164, kind) VALUES (?, ?, ?, 'learned')").run(call.company_id, call.person_id, phone.e164);
}

function learnEmail(db: DatabaseSync, call: CallRow, spoken: string): void {
  const email = spoken.trim();
  if (call.person_id === null || !EMAIL_SHAPE.test(email)) return;
  db.prepare("UPDATE person SET email = ? WHERE id = ? AND (email IS NULL OR trim(email) = '')").run(email, call.person_id);
}

function inTransaction(db: DatabaseSync, work: () => void): void {
  db.exec("BEGIN");
  try {
    work();
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export const hasReview = (db: DatabaseSync, callId: number): boolean => selectOne<ReviewRow>(db, "SELECT * FROM review WHERE call_id = ?", callId) !== undefined;

function requireCallbackTime(output: ReviewOutput): string {
  if (output.callback_at === null) throw new Error("the review decided on a callback but gave no callback_at");
  return output.callback_at;
}

// One row per call, with every effect in the same transaction: a rerun after a crash finds the row and does nothing.
export function storeReview(db: DatabaseSync, callId: number, output: ReviewOutput, now: string): void {
  if (hasReview(db, callId)) return;
  const call = requireCall(db, callId);
  const callbackAt = output.decision === "callback" ? movedCallback(requireCallbackTime(output)) : null;
  inTransaction(db, () => {
    db.prepare("INSERT INTO review (call_id, ai, decision, reason, callback_at, who) VALUES (?, ?, ?, ?, ?, ?)").run(
      callId, JSON.stringify(output), output.decision, output.reason, callbackAt, output.who,
    );
    if (output.decision === "do_not_call") blockCompany(db, call, output.reason, now);
    if (callbackAt !== null) addCallback(db, call, callbackAt);
    if (output.direct_line !== null) learnDirectLine(db, call, output.direct_line);
    if (output.email !== null) learnEmail(db, call, output.email);
  });
}

// --- approve / change ---

function undoDecision(db: DatabaseSync, call: CallRow, review: ReviewRow): void {
  if (call.company_id === null) return;
  if (review.decision === "do_not_call") {
    db.prepare("UPDATE company SET blocked_at = NULL, blocked_reason = NULL, blocked_call_id = NULL WHERE id = ? AND blocked_call_id = ?").run(call.company_id, call.id);
  } else if (review.decision === "callback" && call.number_id !== null && review.callback_at !== null) {
    db.prepare(
      `DELETE FROM callback WHERE id = (SELECT id FROM callback
         WHERE company_id = ? AND number_id = ? AND due_at = ? AND kind = 'agreed' AND done_call_id IS NULL LIMIT 1)`,
    ).run(call.company_id, call.number_id, review.callback_at);
  } else if (review.decision === "not_interested" && review.status !== "pending") {
    db.prepare("UPDATE company SET not_interested_at = NULL WHERE id = ?").run(call.company_id);
  }
}

const markNotInterested = (db: DatabaseSync, call: CallRow, now: string): void => {
  if (call.company_id !== null) db.prepare("UPDATE company SET not_interested_at = COALESCE(not_interested_at, ?) WHERE id = ?").run(now, call.company_id);
};

function approve(db: DatabaseSync, call: CallRow, review: ReviewRow, now: string): void {
  if (review.decision === "not_interested") markNotInterested(db, call, now);
  db.prepare("UPDATE review SET status = 'approved' WHERE call_id = ?").run(call.id);
}

function change(db: DatabaseSync, call: CallRow, review: ReviewRow, body: Extract<ReviewBody, { action: "change" }>, now: string): void {
  let callbackAt: string | null = null;
  if (body.decision === "callback") {
    if (body.callbackAt === undefined) throw new Error("a change to a callback needs callbackAt");
    callbackAt = movedCallback(body.callbackAt);
  }
  undoDecision(db, call, review);
  if (body.decision === "do_not_call") blockCompany(db, call, body.reason, now);
  if (callbackAt !== null) addCallback(db, call, callbackAt);
  if (body.decision === "not_interested") markNotInterested(db, call, now);
  const record: ReviewChange = { decision: body.decision, callbackAt, reason: body.reason, at: now };
  db.prepare("UPDATE review SET decision = ?, reason = ?, callback_at = ?, status = 'changed', change = ? WHERE call_id = ?").run(
    body.decision, body.reason, callbackAt, JSON.stringify(record), call.id,
  );
}

// null = unknown call, or no review row yet. The body was checked at the route.
export function applyReview(db: DatabaseSync, callId: number, body: ReviewBody, now: string): Review | null {
  const call = selectOne<CallRow>(db, "SELECT * FROM call WHERE id = ?", callId);
  const review = selectOne<ReviewRow>(db, "SELECT * FROM review WHERE call_id = ?", callId);
  if (call === undefined || review === undefined) return null;
  inTransaction(db, () => (body.action === "approve" ? approve(db, call, review, now) : change(db, call, review, body, now)));
  return reviewOf(db, requireCall(db, callId));
}

// --- the review screen's reads ---

function reviewOf(db: DatabaseSync, call: CallRow): Review {
  const review = selectOne<ReviewRow>(db, "SELECT * FROM review WHERE call_id = ?", call.id);
  const company = call.company_id === null ? undefined : selectOne<CompanyRow>(db, "SELECT * FROM company WHERE id = ?", call.company_id);
  const job = selectOne<JobRow>(db, "SELECT * FROM job WHERE call_id = ? AND status != 'done' ORDER BY id DESC LIMIT 1", call.id);
  return {
    callId: call.id,
    startedAt: call.started_at,
    who: callCard(db, call).card.who,
    e164: call.e164,
    direction: call.direction,
    talkSeconds: talkSecondsOf(call),
    noteMissing: call.note_missing === 1,
    audioPartial: call.audio_partial === 1,
    transcripts: transcriptsOf(call),
    ai: review === undefined ? null : parseAi(review.ai),
    decision: review?.decision ?? null,
    reason: review?.reason ?? null,
    callbackAt: review?.callback_at ?? null,
    status: review?.status ?? null,
    blocked: company !== undefined && company.blocked_call_id === call.id,
    job: job === undefined ? null : { id: job.id, kind: job.kind, status: job.status, error: job.error },
    meeting: review === undefined || review.meeting_start === null ? null : { start: review.meeting_start, inviteSentAt: review.invite_sent_at, held: review.reservation_uid !== null },
    brief: review === undefined || review.brief === null ? null : (JSON.parse(review.brief) as BriefOutput), // only ever stored after parseBriefOutput checked it
  };
}

function statsOf(db: DatabaseSync, session: SessionRow, conversations: number): ReviewStats {
  const { dials, conversations: answered } = sessionStats(db, session.id);
  const perIcp = (JSON.parse(session.icps) as string[]).map((icp) => {
    const row = selectOne<{ dials: number; conversations: number }>(
      db,
      "SELECT count(*) AS dials, COALESCE(SUM(result = 'talked'), 0) AS conversations FROM call WHERE session_id = ? AND direction = 'out' AND icp = ?",
      session.id,
      icp,
    );
    return { icp, dials: row?.dials ?? 0, conversations: row?.conversations ?? 0 };
  });
  return {
    goal: session.goal_conversations,
    conversations,
    dials,
    pickUpRate: dials === 0 ? null : answered / dials, // a voicemail box is not a pick-up
    pauses: selectAll<{ at: string; reason: string }>(db, "SELECT at, reason FROM pause WHERE session_id = ? ORDER BY id", session.id).map(({ at, reason }) => ({ at, reason })),
    blocks: selectAll<{ callId: number; company: string | null }>(
      db,
      "SELECT call.id AS callId, company.name AS company FROM company JOIN call ON call.id = company.blocked_call_id WHERE call.session_id = ? ORDER BY call.id",
      session.id,
    ).map(({ callId, company }) => ({ callId, company })),
    perIcp,
  };
}

// null = unknown session.
export function reviewAnswer(db: DatabaseSync, sessionId: number): ReviewAnswer | null {
  const session = selectOne<SessionRow>(db, "SELECT * FROM session WHERE id = ?", sessionId);
  if (session === undefined) return null;
  const talked = selectAll<CallRow>(db, "SELECT * FROM call WHERE session_id = ? AND result = 'talked' ORDER BY id", sessionId);
  const closedOthers = selectOne<{ n: number }>(db, "SELECT count(*) AS n FROM call WHERE session_id = ? AND result IS NOT NULL AND result != 'talked'", sessionId);
  return {
    stats: statsOf(db, session, talked.length),
    conversations: talked.map((call) => reviewOf(db, call)),
    noAnswers: closedOthers?.n ?? 0,
    worst: session.worst === null ? null : (JSON.parse(session.worst) as WorstOutput),
  };
}
