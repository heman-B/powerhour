import { useEffect, useState } from "react";
import type { CoachOutput, KeyBody, ReviewAnswer, RoleplayBody, RoleplaySetup, SpeechIn, SpeechInAnswer, ViewState, WorstOutput } from "../../shared/types.ts";
import { PRACTICE_MS } from "../../server/session.ts";
import { tipLabel } from "../../shared/tip-labels.ts";
import { clampTurn } from "../briefing.ts";
import { formatClock } from "../clock.ts";
import { getJson, readReason, sendJson } from "../http.ts";
import { keyAction, keyEventLike } from "../keys.ts";
import { createWhisperListener } from "../listen-whisper.ts";
import { streamSentences, textDeltas } from "../sentences.ts";
import { NO_RECOGNIZER, createListener, createSpeaker, pickListener } from "../speech.ts";
import type { Listener, Speaker } from "../speech.ts";
import { LevelMeter } from "./Gap.tsx";
import { Ready } from "./Ready.tsx";
import { Review } from "./Review.tsx";

const PROSPECT_VOICE = "de-DE";

type Mode = RoleplaySetup["mode"];

// What the coaching request answered; it outlives the practice screen, because the server leaves practice on E and on the timer.
export type Coaching = { state: "waiting" } | { state: "failed"; reason: string } | { state: "done"; output: CoachOutput };

interface Turn {
  speaker: "me" | "them";
  text: string;
}

type Phase = "starting" | "listening" | "answering" | "stopped";

const PHASE_TEXT: Record<Phase, string> = {
  starting: "Getting the voice and the microphone ready…",
  listening: "Your turn. Speak German; the prospect answers by voice.",
  answering: "The prospect is answering…",
  stopped: "Listening stopped; the message below says why.",
};

const EAR_TEXT: Record<SpeechIn, string> = {
  edge: "Speech in: Edge (Microsoft's online service)",
  whisper: "Speech in: local whisper",
};

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function postRoleplay(body: RoleplayBody, signal?: AbortSignal): Promise<Response> {
  return sendJson("POST", "/api/roleplay", body, signal);
}

async function askCoaching(mode: Mode): Promise<Coaching> {
  try {
    const response = await postRoleplay({ mode, end: true });
    if (!response.ok) return { state: "failed", reason: await readReason(response) };
    return { state: "done", output: (await response.json()) as CoachOutput };
  } catch (error) {
    return { state: "failed", reason: `could not reach the server: ${describe(error)}` };
  }
}

// Where the replay starts: read when the replay opens, because the `worst` job can finish after the review's last poll.
type ReplayFrom = { state: "loading" } | { state: "failed"; reason: string } | { state: "done"; worst: WorstOutput | null };

function ReplayMoment({ from }: { from: ReplayFrom }) {
  if (from.state === "loading") return <p className="muted">Reading the moment to replay…</p>;
  if (from.state === "failed") {
    return (
      <p className="banner" role="alert">
        Could not read the moment to replay: {from.reason}
      </p>
    );
  }
  if (from.worst === null) return <p className="muted">The worst moment is not picked yet, so the prospect will not answer: its AI job is still running or failed.</p>;
  return (
    <div className="block">
      <h3>The moment</h3>
      <p className="moment-words">„{from.worst.moment}“</p>
      <p className="muted">They play: {from.worst.persona}</p>
      <p className="muted">{from.worst.tip_name === null ? "(no tip)" : `Tip: ${tipLabel(from.worst.tip_name)}`}</p>
    </div>
  );
}

interface PracticeProps {
  replayFrom: ReplayFrom | null; // null = the practice before the hour (with a timer); ReviewStage below opens the replay
  now: number;
  level: number; // the mic level from the app's capture, 0..1
  onKey: (body: KeyBody) => void;
  onCoaching: (coaching: Coaching) => void;
}

export function Practice({ replayFrom, now, level, onKey, onCoaching }: PracticeProps) {
  const mode: Mode = replayFrom === null ? "practice" : "replay";
  const [startedAt] = useState(() => Date.now());
  const [turns, setTurns] = useState<Turn[]>([]);
  const [phase, setPhase] = useState<Phase>("starting");
  const [problems, setProblems] = useState<string[]>([]);
  const [ear, setEar] = useState<SpeechIn | null>(null); // the speech-in in use, which a fallback can change

  useEffect(() => {
    const abort = new AbortController();
    let speaker: Speaker | null = null;
    let listener: Listener | null = null;
    let completedTurns = 0;
    let answering = false;

    function report(problem: string): void {
      setProblems((known) => (known.includes(problem) ? known : [...known, problem]));
    }

    async function takeTurn(spoken: string, voice: Speaker): Promise<void> {
      if (answering) return;
      answering = true;
      const text = clampTurn(spoken);
      setPhase("answering");
      setTurns((known) => [...known, { speaker: "me", text }, { speaker: "them", text: "" }]);
      let received = "";
      try {
        const response = await postRoleplay({ mode, text }, abort.signal);
        if (!response.ok) {
          report(`The prospect did not answer: ${await readReason(response)}`);
        } else if (response.body === null) {
          report("The prospect's answer came without a body.");
        } else {
          for await (const step of streamSentences(textDeltas(response.body))) {
            received = step.received;
            setTurns((known) => [...known.slice(0, -1), { speaker: "them", text: received }]);
            for (const sentence of step.sentences) voice.say(sentence);
          }
          completedTurns += 1;
        }
      } catch (error) {
        if (abort.signal.aborted) return;
        report(received === "" ? `The prospect did not answer: ${describe(error)}` : "Connection cut: the reply stopped here.");
      }
      if (received === "") setTurns((known) => known.slice(0, -1));
      await voice.idle();
      answering = false;
      if (abort.signal.aborted) return;
      setPhase("listening");
      listener?.start(); // the current one: Edge may have failed over to whisper during this turn
    }

    async function start(): Promise<void> {
      try {
        const voice = await createSpeaker(PROSPECT_VOICE, report);
        const { speechIn } = await getJson<SpeechInAnswer>("/api/speech-in", abort.signal).catch((error: unknown) => {
          throw new Error(`Could not read the speech-in setting: ${describe(error)}`);
        });
        if (abort.signal.aborted) return;
        speaker = voice;
        const onText = (spoken: string): void => void takeTurn(spoken, voice);
        const stopListening = (problem: string): void => {
          report(problem);
          setPhase("stopped");
        };

        function useWhisper(): void {
          setEar("whisper");
          listener = createWhisperListener(onText, stopListening);
        }

        // Edge failed: true = switched to whisper (the Edge reason stays on screen), false = stopped as for a microphone problem.
        function leaveEdge(problem: string, code: string): boolean {
          if (pickListener(speechIn, code) !== "whisper") {
            stopListening(problem);
            return false;
          }
          report(`${problem} Switched to local whisper speech-in.`);
          listener?.stop();
          useWhisper();
          return true;
        }

        function useEdge(): void {
          setEar("edge");
          listener = createListener(onText, (problem, code) => {
            if (leaveEdge(problem, code) && !answering) {
              setPhase("listening");
              listener?.start();
            }
          });
        }

        if (pickListener(speechIn, null) === "whisper") {
          useWhisper();
        } else {
          try {
            useEdge();
          } catch (error) {
            if (!leaveEdge(describe(error), NO_RECOGNIZER)) return;
          }
        }
        setPhase("listening");
        listener?.start();
      } catch (error) {
        report(describe(error));
        setPhase("stopped");
      }
    }

    void start();
    return () => {
      abort.abort();
      listener?.stop();
      speaker?.stop();
      if (completedTurns > 0) {
        onCoaching({ state: "waiting" });
        void askCoaching(mode).then(onCoaching);
      }
    };
  }, []);

  return (
    <section className="step enter">
      <h1>{mode === "practice" ? "Practice" : "Replay"}</h1>
      {replayFrom === null ? null : <ReplayMoment from={replayFrom} />}
      <div className="practice-live">
        {mode === "practice" ? (
          <p className="stat">
            <span className="stat-num">{formatClock(PRACTICE_MS - (now - startedAt))}</span>
            <span className="label">left</span>
          </p>
        ) : null}
        <LevelMeter level={level} />
      </div>
      <p className="practice-phase">{PHASE_TEXT[phase]}</p>
      {ear === null ? null : <p className="practice-ear">{EAR_TEXT[ear]}</p>}
      {problems.map((problem) => (
        <p key={problem} className="banner" role="alert">
          {problem}
        </p>
      ))}
      {turns.length === 0 ? null : (
        <div className="block">
          <h3>Turns</h3>
          <ol className="lines">
            {turns.map((turn, position) => (
              <li key={position} className={turn.speaker === "me" ? "turn-me" : "turn-them"}>
                <span className="who-said">{turn.speaker === "me" ? "Me" : "Prospect"}</span>
                {turn.text}
              </li>
            ))}
          </ol>
        </div>
      )}
      <div className="step-keys">
        <button type="button" className="key key-primary" onClick={() => onKey({ key: "next" })}>
          <kbd>E</kbd>
          <span>End {mode === "practice" ? "practice" : "replay"}</span>
        </button>
      </div>
    </section>
  );
}

// One line: the first thing to fix (else the first thing done well), with the first tip beside it.
export function CoachingNote({ coaching }: { coaching: Coaching }) {
  if (coaching.state === "failed") {
    return (
      <p className="banner" role="alert">
        The coaching line could not be made: {coaching.reason}
      </p>
    );
  }
  const top = coaching.state === "waiting" ? undefined : (coaching.output.fix[0] ?? coaching.output.went_well[0]);
  const verdict = coaching.state === "done" ? coaching.output.verdict : null;
  const body =
    coaching.state === "waiting" ? (
      <p className="muted">The coaching line is on its way…</p>
    ) : top === undefined ? (
      <p>The coach had nothing to add.</p>
    ) : (
      <>
        <p className="coaching-line">{top.line}</p>
        <p className="muted">{top.tip_name === null ? "(no tip)" : `Tip: ${tipLabel(top.tip_name)}`}</p>
      </>
    );
  return (
    <>
      {verdict === null ? null : (
        <div className="block">
          <h3>Against the real call</h3>
          <p className={verdict.better ? "verdict verdict-better" : "verdict verdict-same"}>{verdict.better ? "Better than the real call" : "Not past the real call yet"}</p>
          <p className="verdict-line">{verdict.line}</p>
        </div>
      )}
      <div className="block">
        <h3>Coaching</h3>
        {body}
      </div>
    </>
  );
}

type ReplayPhase = "review" | "replay" | "coaching";

// The review, then the replay of the worst moment, then its coaching line. The server stays in `review` until the last key
// (the screen has no replay of its own), so a reload lands back on the review, and Review's only key, N, opens the replay here.
export function ReviewStage({ sessionId, now, level, onKey }: { sessionId: number | null; now: number; level: number; onKey: (body: KeyBody) => void }) {
  const [phase, setPhase] = useState<ReplayPhase>("review");
  const [coaching, setCoaching] = useState<Coaching | null>(null);
  const [replayFrom, setReplayFrom] = useState<ReplayFrom>({ state: "loading" });

  useEffect(() => {
    if (phase !== "replay") return;
    getJson<ReviewAnswer>(`/api/review/${sessionId}`).then(
      (answer) => setReplayFrom({ state: "done", worst: answer.worst }),
      (error: unknown) => setReplayFrom({ state: "failed", reason: describe(error) }),
    );
  }, [phase]);

  // The window keys of the practice screen (E or Enter ends the replay) and of the over screen (Enter finishes); Review has its own.
  useEffect(() => {
    if (phase === "review") return;
    const keyScreen = phase === "replay" ? "practice" : "over";
    function onKeyDown(event: KeyboardEvent): void {
      if (keyAction(keyEventLike(event), keyScreen) === null) return;
      event.preventDefault();
      if (phase === "replay") setPhase("coaching");
      else onKey({ key: "next" });
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [phase]);

  if (phase === "review") return <Review sessionId={sessionId} onKey={() => setPhase("replay")} />;
  if (phase === "replay") return <Practice replayFrom={replayFrom} now={now} level={level} onKey={() => setPhase("coaching")} onCoaching={setCoaching} />;
  return (
    <section className="step enter">
      <h1>Replay done</h1>
      {coaching === null ? null : <CoachingNote coaching={coaching} />}
      <div className="step-keys">
        <button type="button" className="key key-primary" onClick={() => onKey({ key: "next" })}>
          <kbd>Enter</kbd>
          <span>Finish the session</span>
        </button>
      </div>
    </section>
  );
}

// Practice, and the ready screen after it with the coaching line, in one component: the state outlives the screen change.
export function PracticeStage({ view, now, level, onKey }: { view: ViewState; now: number; level: number; onKey: (body: KeyBody) => void }) {
  const [coaching, setCoaching] = useState<Coaching | null>(null);
  if (view.screen === "practice") return <Practice replayFrom={null} now={now} level={level} onKey={onKey} onCoaching={setCoaching} />;
  return (
    <>
      <Ready view={view} onKey={onKey} />
      {coaching === null ? null : <CoachingNote coaching={coaching} />}
    </>
  );
}
