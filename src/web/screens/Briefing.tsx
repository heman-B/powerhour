import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import type { BriefingAnswer, KeyBody, Tip } from "../../shared/types.ts";
import { tipBrief, tipLabel } from "../../shared/tip-labels.ts";
import { briefingScript } from "../briefing.ts";
import { getJson } from "../http.ts";
import type { ReadingAction } from "../keys.ts";
import { createSpeaker } from "../speech.ts";
import type { Speaker } from "../speech.ts";

const BRIEFING_VOICE = "de-DE"; // briefingScript is German

// The latest L or S press, counted so that a second L is a new press; main.tsx's one key handler sets it.
export interface ReadingPress {
  action: ReadingAction;
  count: number;
}

type Loaded = { state: "loading" } | { state: "failed"; reason: string } | { state: "ready"; briefing: BriefingAnswer };

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="block">
      <h3>{title}</h3>
      {children}
    </div>
  );
}

function TipItem({ tip }: { tip: Tip }) {
  const brief = tipBrief(tip.name);
  return (
    <li>
      <span className="tip-name">{tipLabel(tip.name)}</span>
      {brief === null ? null : <p className="tip-how">{brief.how}</p>}
      {brief === null ? null : <p className="tip-say">{brief.say}</p>}
    </li>
  );
}

function BriefingBody({ briefing }: { briefing: BriefingAnswer }) {
  const fix = briefing.personalFix;
  return (
    <>
      <div className="stat-row">
        <p className="stat">
          <span className="stat-num">{briefing.goal}</span>
          <span className="label">{briefing.goal === 1 ? "conversation" : "conversations"} this hour</span>
        </p>
      </div>
      <Section title="Skill: today's fix">
        {briefing.skill === null && fix === null ? <p className="muted">No fix today.</p> : null}
        {briefing.skill === null ? null : <p className="briefing-skill">{briefing.skill}</p>}
        {fix === null ? null : <p className="muted">{fix.why}</p>}
        {fix === null ? null : <p>{fix.tip === null ? "No matching tip." : `Tip: ${tipLabel(fix.tip.name)}`}</p>}
      </Section>
      {briefing.ownReminders.length === 0 ? null : (
        <Section title="My reminders">
          <ul>
            {briefing.ownReminders.map((reminder) => (
              <li key={reminder}>{reminder}</li>
            ))}
          </ul>
        </Section>
      )}
      <Section title="Tips">
        {briefing.tips.length === 0 ? (
          <p className="muted">No tips: the sales-knowledge folder has none for the phone.</p>
        ) : (
          <ul className="tips">
            {briefing.tips.map((tip) => (
              <TipItem key={`${tip.file}/${tip.name}`} tip={tip} />
            ))}
          </ul>
        )}
      </Section>
    </>
  );
}

export function Briefing({ onKey, press }: { onKey: (body: KeyBody) => void; press: ReadingPress | null }) {
  const [loaded, setLoaded] = useState<Loaded>({ state: "loading" });
  const [listening, setListening] = useState(false);
  const [voiceProblem, setVoiceProblem] = useState<string | null>(null);
  const speaker = useRef<Speaker | null>(null);
  const reading = useRef(0); // counts L and S presses, so a reading that was stopped while its voice loaded does not start

  function stopListening(): void {
    reading.current += 1;
    speaker.current?.stop();
    speaker.current = null;
    setListening(false);
  }

  async function listen(briefing: BriefingAnswer): Promise<void> {
    stopListening();
    const mine = reading.current;
    setVoiceProblem(null);
    try {
      const voice = await createSpeaker(BRIEFING_VOICE, setVoiceProblem);
      if (reading.current !== mine) return;
      speaker.current = voice;
      setListening(true);
      for (const piece of briefingScript(briefing)) voice.say(piece);
      await voice.idle();
      if (reading.current === mine) stopListening();
    } catch (error) {
      setVoiceProblem(describe(error));
    }
  }

  useEffect(() => {
    const abort = new AbortController();
    getJson<BriefingAnswer>("/api/briefing", abort.signal).then(
      (briefing) => setLoaded({ state: "ready", briefing }),
      (error: unknown) => {
        if (!abort.signal.aborted) setLoaded({ state: "failed", reason: describe(error) });
      },
    );
    return () => abort.abort();
  }, []);

  useEffect(() => stopListening, []); // leaving the screen (Enter) silences it

  const handled = useRef(press?.count ?? 0); // a press from before this screen opened is not for it
  useEffect(() => {
    if (press === null || press.count === handled.current) return;
    handled.current = press.count;
    if (press.action === "skipReading") stopListening();
    else if (loaded.state === "ready") void listen(loaded.briefing);
  }, [press]);

  return (
    <section className="step enter">
      <h1>
        Briefing<span className="tone-2">, then the hour</span>
      </h1>
      {loaded.state === "loading" ? <p className="muted">Loading the briefing…</p> : null}
      {loaded.state === "failed" ? (
        <p className="banner" role="alert">
          The briefing could not be loaded ({loaded.reason}). You can still continue.
        </p>
      ) : null}
      {loaded.state === "ready" ? <BriefingBody briefing={loaded.briefing} /> : null}
      {voiceProblem === null ? null : (
        <p className="banner" role="alert">
          {voiceProblem}
        </p>
      )}
      <div className="step-keys">
        <button
          type="button"
          className="key"
          disabled={loaded.state !== "ready"}
          onClick={() => {
            if (loaded.state === "ready") void listen(loaded.briefing);
          }}
        >
          <kbd>L</kbd>
          <span>{listening ? "Listen again" : "Listen"}</span>
        </button>
        <button type="button" className="key" disabled={!listening} onClick={stopListening}>
          <kbd>S</kbd>
          <span>Skip the reading</span>
        </button>
        <button type="button" className="key key-primary" onClick={() => onKey({ key: "next" })}>
          <kbd>Enter</kbd>
          <span>Continue</span>
        </button>
      </div>
    </section>
  );
}
