import type { DatabaseSync } from "node:sqlite";
import type { BriefInput, BriefOutput, CallRow, ReviewOutput, ReviewRow } from "../shared/types.ts";
import { selectOne } from "./picks.ts";
import { buildPrepInput, historyOf } from "./prep.ts";
import type { PrepSources } from "./prep.ts";

// The data side of the `brief` job: what it reads, and where its answer is kept (review.brief, JSON BriefOutput).

// sources.tips = the meeting tips; prep's own tip list (phone files) is not used.
export function buildBriefInput(db: DatabaseSync, callId: number, sources: PrepSources): BriefInput {
  const call = selectOne<CallRow>(db, "SELECT * FROM call WHERE id = ?", callId);
  if (call === undefined) throw new Error(`call ${callId} not found`);
  if (call.company_id === null) throw new Error(`call ${callId} has no company: a meeting call always has one`);
  const review = selectOne<{ ai: string }>(db, "SELECT ai FROM review WHERE call_id = ?", callId);
  if (review === undefined) throw new Error(`call ${callId} has no review`);
  const prep = buildPrepInput(db, call.company_id, call.icp, sources);
  return {
    founder: prep.founder,
    icp: prep.icp,
    record: prep.record,
    history: historyOf(db, call.company_id, callId), // the brief reads the call itself in `review`
    review: JSON.parse(review.ai) as ReviewOutput, // only ever stored after runReview checked it
    tips: sources.tips,
  };
}

// A rerun after a crash between the row and the job's `done` keeps the answer it already stored.
export async function runBriefJob(db: DatabaseSync, callId: number, sources: PrepSources, ask: (input: BriefInput) => Promise<BriefOutput>): Promise<void> {
  const stored = selectOne<ReviewRow>(db, "SELECT * FROM review WHERE call_id = ?", callId);
  if (stored === undefined) throw new Error(`call ${callId} has no review`);
  if (stored.brief !== null) return;
  const output = await ask(buildBriefInput(db, callId, sources));
  db.prepare("UPDATE review SET brief = ? WHERE call_id = ?").run(JSON.stringify(output), callId);
}
