import type { DatabaseSync } from "node:sqlite";
import type { CallRow, CoachOutput, ReviewOutput, RoleplaySetup, RoleplayTurn, SessionRow, WorstOutput } from "../shared/types.ts";
import { fold } from "./ai-check.ts";
import type { Chat } from "./claude.ts";
import { selectOne } from "./picks.ts";
import { transcriptsOf } from "./review.ts";

// A role-play: what the AI plays, the chat with it, what was said, the coaching at the end.

export const MAX_SITUATIONS = 10;

// --- the setup ---

// The objections the founder heard, newest conversation first, without repeats.
function heardObjections(db: DatabaseSync): string[] {
  const heard: string[] = [];
  const seen = new Set<string>();
  const reviews = db
    .prepare("SELECT review.ai FROM review JOIN call ON call.id = review.call_id ORDER BY call.started_at DESC, call.id DESC")
    .iterate() as Iterable<{ ai: string }>;
  for (const { ai } of reviews) {
    for (const objection of (JSON.parse(ai) as ReviewOutput).objections) {
      if (seen.has(fold(objection.said))) continue;
      seen.add(fold(objection.said));
      heard.push(objection.said);
      if (heard.length === MAX_SITUATIONS) return heard;
    }
  }
  return heard;
}

// The chat a role-play turn belongs to. `key` tells a running chat whether the session or the mode changed.
export interface RoleplayTarget {
  key: string;
  sessionId: number;
  setup: RoleplaySetup;
}

// The role-play belongs to the newest session.
export function roleplaySetup(db: DatabaseSync, mode: RoleplaySetup["mode"]): RoleplayTarget | { refused: string } {
  const session = selectOne<SessionRow>(db, "SELECT * FROM session ORDER BY id DESC LIMIT 1");
  if (session === undefined) return { refused: "no session yet: start one first" };
  const key = `${session.id}:${mode}`;
  if (mode === "practice") return { key, sessionId: session.id, setup: { mode, persona: "", situations: heardObjections(db), moment: null, real: null } };
  if (session.worst === null) return { refused: "the replay is not ready: the worst moment is picked once the review is done" };
  const worst = JSON.parse(session.worst) as WorstOutput;
  // The worst job only picks from transcribed calls (buildWorstInput), so a missing transcript is our own bug.
  const call = selectOne<CallRow>(db, "SELECT * FROM call WHERE id = ?", worst.call_id);
  const real = call === undefined ? null : transcriptsOf(call);
  if (real === null) throw new Error(`the worst moment's call ${worst.call_id} has no transcript`);
  return { key, sessionId: session.id, setup: { mode, persona: worst.persona, situations: [], moment: worst.moment, real } };
}

// --- every role-play is kept: the row of a chat, rewritten as it goes ---

export interface KeptRoleplay {
  sessionId: number;
  startedAt: string;
  setup: RoleplaySetup;
  turns: RoleplayTurn[];
}

export function insertRoleplay(db: DatabaseSync, kept: KeptRoleplay): number {
  const result = db
    .prepare("INSERT INTO roleplay (session_id, mode, started_at, setup, turns) VALUES (?, ?, ?, ?, ?)")
    .run(kept.sessionId, kept.setup.mode, kept.startedAt, JSON.stringify(kept.setup), JSON.stringify(kept.turns));
  return Number(result.lastInsertRowid);
}

export function saveRoleplayTurns(db: DatabaseSync, id: number, turns: RoleplayTurn[]): void {
  db.prepare("UPDATE roleplay SET turns = ? WHERE id = ?").run(JSON.stringify(turns), id);
}

export function endRoleplay(db: DatabaseSync, id: number, coaching: CoachOutput, endedAt: string): void {
  db.prepare("UPDATE roleplay SET coaching = ?, ended_at = ? WHERE id = ?").run(JSON.stringify(coaching), endedAt, id);
}

// --- the role-play itself: the chat, what was said, the coaching at its end ---

export interface RoleplayDeps {
  // `key` names the session and mode: the same key goes on with the running chat, another one starts a new chat.
  setupFor(mode: RoleplaySetup["mode"]): RoleplayTarget | { refused: string };
  open(setup: RoleplaySetup): Chat;
  coach(setup: RoleplaySetup, turns: RoleplayTurn[]): Promise<CoachOutput>;
  insert(kept: KeptRoleplay): number;
  saveTurns(id: number, turns: RoleplayTurn[]): void;
  finish(id: number, coaching: CoachOutput, endedAt: string): void;
  now(): string;
}

export interface Roleplay {
  turn(mode: RoleplaySetup["mode"], text: string, onText: (delta: string) => void): Promise<{ reply: string } | { refused: string }>;
  end(mode: RoleplaySetup["mode"]): Promise<{ coaching: CoachOutput } | { refused: string }>;
}

export function createRoleplay(deps: RoleplayDeps): Roleplay {
  // `rowId` stays null until the first answered turn has been kept (or its keeping failed: the next call tries again).
  let current: { key: string; sessionId: number; setup: RoleplaySetup; chat: Chat; turns: RoleplayTurn[]; rowId: number | null } | null = null;

  const insertRow = (running: NonNullable<typeof current>): number =>
    deps.insert({ sessionId: running.sessionId, startedAt: deps.now(), setup: running.setup, turns: running.turns });

  return {
    async turn(mode, text, onText) {
      const target = deps.setupFor(mode);
      if ("refused" in target) return target;
      if (current === null || current.key !== target.key) {
        current?.chat.close();
        current = { key: target.key, sessionId: target.sessionId, setup: target.setup, chat: deps.open(target.setup), turns: [], rowId: null };
      }
      const running = current;
      const reply = await running.chat.reply(text, onText);
      running.turns.push({ speaker: "me", text }, { speaker: "them", text: reply });
      if (running.rowId === null) running.rowId = insertRow(running);
      else deps.saveTurns(running.rowId, running.turns);
      return { reply };
    },

    // The turns stay until the coaching has come back, so a failed one can be asked for again.
    async end(mode) {
      const target = deps.setupFor(mode);
      if ("refused" in target) return target;
      if (current === null || current.key !== target.key) return { refused: "no role-play is running" };
      if (current.turns.length === 0) return { refused: "nothing was said yet" };
      const ended = current;
      const coaching = await deps.coach(ended.setup, ended.turns);
      deps.finish(ended.rowId ?? insertRow(ended), coaching, deps.now());
      ended.chat.close();
      current = null;
      return { coaching };
    },
  };
}
