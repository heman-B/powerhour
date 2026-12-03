import { readFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import type { BriefingAnswer, FixOutput, ReviewOutput, SessionRow, Tip } from "../shared/types.ts";
import { berlinTime } from "./days.ts";
import { selectAll, selectOne } from "./picks.ts";

// What the briefing shows: the day's fix, the founder's own reminders, up to 3 tips (one per call stage) and the session goal.

export const DEFAULT_GOAL = 3;
export const GOAL_SESSIONS = 5;
const CITED_REVIEWS = 20;
// The files about the call itself (the briefing's stages are these four): a discovery or pricing tip is for later in the conversation.
export const CALL_FILES: readonly string[] = ["cold-calls.md", "openers.md", "gatekeeper.md", "objections.md"];
// Tips whose tags name a situation the founder is not in (no customers, no earlier talk, no LinkedIn step): never filler, still in prep, review and coaching.
export const BRIEFING_LEFT_OUT: readonly string[] = [
  "Opener for existing customers: name a colleague and the shared problem",
  "Reviving a lost deal: bring up the last conversation, name their old problem, ask for a call-back",
  'Name, pause, then "I am calling to book a short meeting." — read the mood, then pitch or talk',
];
// The call in order: reception, the opener, what comes after the opener. One tip per stage; the last stage also takes a fix tip from any other file.
const STAGE_FILES: readonly (readonly string[])[] = [["gatekeeper.md"], ["openers.md"], ["cold-calls.md", "objections.md"]];

// --- the founder's own reminders (briefing.md): one per line starting with "- " ---

export function readReminders(file: string): string[] {
  return readFileSync(file, "utf8")
    .split(/\r?\n/)
    .filter((line) => line.startsWith("- "))
    .map((line) => line.slice(2).trim())
    .filter((reminder) => reminder !== "");
}

// --- the tips ---

// A stage rotates through the tips the recent reviews cited (most cited first, ties in folder order); with none cited, through its whole pool.
function stageTip(pool: Tip[], sessionCount: number, cited: string[]): Tip | undefined {
  const timesCited = (tip: Tip): number => cited.filter((name) => name === tip.name).length;
  const citedTips = pool.filter((tip) => timesCited(tip) > 0).sort((a, b) => timesCited(b) - timesCited(a));
  const rotation = citedTips.length > 0 ? citedTips : pool;
  return rotation[sessionCount % rotation.length];
}

function stageOfFix(fixTip: Tip): number {
  const own = STAGE_FILES.findIndex((files) => files.includes(fixTip.file));
  return own === -1 ? STAGE_FILES.length - 1 : own;
}

// The fix's own tip first and in place of its stage's tip; then one tip per stage in call order, each rotating by session (`sessionCount` = started sessions).
// `cited` = the tip names of the recent reviews' me_fix lines, one entry per citation.
export function briefingTips(tips: Tip[], fixTip: Tip | null, sessionCount: number, cited: string[]): Tip[] {
  const fixedStage = fixTip === null ? -1 : stageOfFix(fixTip);
  const stageTips = STAGE_FILES.flatMap((files, stage) => {
    if (stage === fixedStage) return [];
    const pool = files.flatMap((file) => tips.filter((tip) => tip.file === file && tip !== fixTip && !BRIEFING_LEFT_OUT.includes(tip.name)));
    const picked = stageTip(pool, sessionCount, cited);
    return picked === undefined ? [] : [picked];
  });
  return fixTip === null ? stageTips : [fixTip, ...stageTips];
}

// --- the session goal ---

// Median of the finished sessions' conversation counts; two middle values average up, none = the default.
export function medianGoal(counts: number[]): number {
  if (counts.length === 0) return DEFAULT_GOAL;
  const sorted = [...counts].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[middle] as number;
  return Math.ceil(((sorted[middle - 1] as number) + (sorted[middle] as number)) / 2);
}

// A session counts when it was finished and dialled at least once: a start that failed its checks is no session.
export function goalConversations(db: DatabaseSync): number {
  const counts = selectAll<{ conversations: number }>(
    db,
    `SELECT (SELECT count(*) FROM call WHERE call.session_id = session.id AND call.direction = 'out' AND call.result = 'talked') AS conversations
     FROM session
     WHERE session.ended_at IS NOT NULL AND EXISTS (SELECT 1 FROM call WHERE call.session_id = session.id AND call.direction = 'out')
     ORDER BY session.id DESC LIMIT ${GOAL_SESSIONS}`,
  );
  return medianGoal(counts.map((row) => row.conversations));
}

// --- GET /api/briefing ---

// The newest fix of today (Berlin): a second session of the day shows the first one's.
function todaysFix(db: DatabaseSync, today: string): { skill: string | null; fix: FixOutput } | null {
  const row = selectOne<SessionRow>(db, "SELECT * FROM session WHERE fix IS NOT NULL ORDER BY id DESC LIMIT 1");
  if (row === undefined || row.fix === null) return null;
  if (berlinTime(new Date(row.started_at)).date !== today) return null;
  return { skill: row.skill, fix: JSON.parse(row.fix) as FixOutput };
}

// Every session row counts, so each new start shows new tips.
function startedSessions(db: DatabaseSync): number {
  return (selectOne<{ total: number }>(db, "SELECT count(*) AS total FROM session") as { total: number }).total;
}

// The tip names on the me_fix lines of the newest reviews (newest = highest call id), one entry per citation.
function recentlyCitedTips(db: DatabaseSync): string[] {
  const reviews = selectAll<{ ai: string }>(db, `SELECT ai FROM review ORDER BY call_id DESC LIMIT ${CITED_REVIEWS}`);
  return reviews.flatMap((review) => (JSON.parse(review.ai) as Pick<ReviewOutput, "me_fix">).me_fix.flatMap((line) => (line.tip_name === null ? [] : [line.tip_name])));
}

export function briefingAnswer(db: DatabaseSync, tips: Tip[], ownReminders: string[], now: string): BriefingAnswer {
  const today = berlinTime(new Date(now)).date;
  const fix = todaysFix(db, today);
  const fixTipName = fix?.fix.tip_name ?? null;
  const fixTip = fixTipName === null ? null : (tips.find((tip) => tip.name === fixTipName) ?? null);
  return {
    goal: goalConversations(db),
    skill: fix?.skill ?? null,
    ownReminders,
    tips: briefingTips(tips, fixTip, startedSessions(db), recentlyCitedTips(db)),
    personalFix: fix === null ? null : { why: fix.fix.why, tip: fixTip },
  };
}
