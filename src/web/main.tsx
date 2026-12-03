import { useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { createRoot } from "react-dom/client";
import type { ImportBody, ImportResult, KeyBody, SessionBody, Track, ViewState } from "../shared/types.ts";
import { formatClock } from "./clock.ts";
import { readReason, sendJson } from "./http.ts";
import { accepted } from "./key-feedback.ts";
import type { KeyFeedback } from "./key-feedback.ts";
import { keyAction, keyEventLike, pauseBody } from "./keys.ts";
import { shareSystemAudio, startCapture, stopStream } from "./mic.ts";
import type { Capture } from "./mic.ts";
import { Briefing } from "./screens/Briefing.tsx";
import type { ReadingPress } from "./screens/Briefing.tsx";
import { Call } from "./screens/Call.tsx";
import { Gap } from "./screens/Gap.tsx";
import { Inbound } from "./screens/Inbound.tsx";
import { Over } from "./screens/Over.tsx";
import { Paused } from "./screens/Paused.tsx";
import { PracticeStage, ReviewStage } from "./screens/Practice.tsx";
import { Report } from "./screens/Report.tsx";
import { Start } from "./screens/Start.tsx";
import "./style.css";

const KEY_ERROR_MS = 5000;

async function postChunk(callId: number, track: Track, seq: number, pcm: Int16Array<ArrayBuffer>): Promise<void> {
  const response = await fetch(`/api/audio/${callId}/${track}?seq=${seq}`, {
    method: "POST",
    headers: { "content-type": "application/octet-stream" },
    body: pcm,
  });
  if (response.status !== 204) throw new Error(await readReason(response));
}

function useNow(): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(timer);
  }, []);
  return now;
}

// leftMs is what was left at runningSince; null runningSince = the clock is stopped.
function hourText(hour: ViewState["hour"], now: number): string {
  if (hour === null) return "No hour running";
  if (hour.runningSince === null) return `Hour ${formatClock(hour.leftMs)} (stopped)`;
  return `Hour ${formatClock(hour.leftMs - (now - Date.parse(hour.runningSince)))}`;
}

function Header({ view, connected, now, onReport }: { view: ViewState | null; connected: boolean; now: number; onReport: (() => void) | null }) {
  return (
    <header className="header">
      <span className="header-hour">{view === null ? "" : hourText(view.hour, now)}</span>
      {onReport === null ? null : (
        <button type="button" className="link" onClick={onReport}>
          Report
        </button>
      )}
      {view === null ? null : (
        <span className={view.phone.ok ? "header-phone" : "header-phone header-bad"}>Phone: {view.phone.text}</span>
      )}
      {view === null || view.stats === null ? null : (
        <span className="header-stats">
          Dials {view.stats.dials} · Conversations {view.stats.conversations}
        </span>
      )}
      {view === null || view.offlineJobs === 0 ? null : (
        <span className="header-offline">
          offline: {view.offlineJobs} {view.offlineJobs === 1 ? "job" : "jobs"} waiting
        </span>
      )}
      {connected ? null : <span className="header-bad">Server connection lost, reconnecting…</span>}
    </header>
  );
}

// P opens this; it blocks nothing, so the call and the gap's mic go on while the reason is typed.
function PauseBar({ onSend, onCancel }: { onSend: (body: KeyBody) => void; onCancel: () => void }) {
  const [reason, setReason] = useState("");
  const [refused, setRefused] = useState(false);

  function submit(event: FormEvent): void {
    event.preventDefault();
    const body = pauseBody(reason);
    if (body === null) setRefused(true);
    else onSend(body);
  }

  return (
    <form className="pause-bar" onSubmit={submit}>
      <label htmlFor="pause-reason">Why pause?</label>
      <input
        id="pause-reason"
        type="text"
        autoComplete="off"
        autoFocus
        placeholder="A reason is required"
        value={reason}
        onChange={(event) => {
          setReason(event.target.value);
          setRefused(false);
        }}
        onKeyDown={(event) => {
          if (event.key === "Escape") onCancel();
        }}
      />
      <span className="muted">Enter sends · Esc cancels</span>
      {refused ? <span className="pause-refused">A reason is required.</span> : null}
    </form>
  );
}

function App() {
  const [view, setView] = useState<ViewState | null>(null);
  const [connected, setConnected] = useState(false);
  const [problems, setProblems] = useState<string[]>([]);
  const [keyError, setKeyError] = useState<string | null>(null);
  const [keyFeedback, setKeyFeedback] = useState<KeyFeedback>({ pressed: null, digits: { callId: null, sent: "" } });
  const [level, setLevel] = useState(0);
  const [pausing, setPausing] = useState(false); // the inline reason field is open
  const [readingPress, setReadingPress] = useState<ReadingPress | null>(null); // the briefing's L / S
  const [reportOpen, setReportOpen] = useState(false); // only on the start screen: no call or hour is hidden behind it
  const now = useNow();
  const latestView = useRef<ViewState | null>(null);
  const capture = useRef<Capture | null>(null);
  const captureAttempted = useRef(false); // one start per session, so a failure shows once instead of retrying on every message

  function report(problem: string): void {
    setProblems((known) => (known.includes(problem) ? known : [...known, problem]));
  }

  async function sendKey(body: KeyBody): Promise<void> {
    try {
      const response = await sendJson("POST", "/api/key", body);
      if (response.status === 204) {
        setKeyFeedback((known) => accepted(known, body, latestView.current?.call?.id ?? null));
        return;
      }
      setKeyError(`Key ${body.key} refused: ${await readReason(response)}`);
    } catch (error) {
      setKeyError(`Key ${body.key} not sent: ${String(error)}`);
    }
    setTimeout(() => setKeyError(null), KEY_ERROR_MS);
  }

  function sendPause(body: KeyBody): void {
    setPausing(false);
    void sendKey(body);
  }

  async function openCapture(share: MediaStream | null): Promise<void> {
    captureAttempted.current = true;
    if (share === null && latestView.current?.bothSides === true) {
      report("The audio share is gone after the reload: the other side is not recorded.");
    }
    try {
      const started = await startCapture({ share, post: postChunk, onProblem: report, onLevel: setLevel });
      capture.current = started;
      if (latestView.current !== null) started.follow(latestView.current);
    } catch (error) {
      report(`Recording could not start: ${String(error)}. The call goes on without it.`);
      if (share !== null) stopStream(share);
    }
  }

  // Returns null when the session started, else the reason it did not.
  async function begin(body: SessionBody): Promise<string | null> {
    captureAttempted.current = true; // reserved before the POST: its first SSE message must not start a second capture
    let share: MediaStream | null = null;
    if (body.bothSides) {
      try {
        share = await shareSystemAudio();
      } catch (error) {
        captureAttempted.current = false;
        return `Both-side recording needs the audio share (${String(error)}). Untick it to start without.`;
      }
    }
    let refusal: string | null = null;
    try {
      const response = await sendJson("POST", "/api/session", body);
      if (!response.ok) refusal = await readReason(response);
    } catch (error) {
      refusal = `Could not reach the server: ${String(error)}`;
    }
    if (refusal !== null) {
      captureAttempted.current = false;
      if (share !== null) stopStream(share);
      return refusal;
    }
    await openCapture(share);
    return null;
  }

  // A string is the reason the server refused the file (400); anything else is the import's full answer.
  async function importCsv(body: ImportBody): Promise<ImportResult | string> {
    try {
      const response = await sendJson("POST", "/api/import", body);
      if (!response.ok) return await readReason(response);
      return (await response.json()) as ImportResult;
    } catch (error) {
      return `Could not reach the server: ${String(error)}`;
    }
  }

  useEffect(() => {
    const events = new EventSource("/api/events");
    events.onopen = () => setConnected(true);
    events.onerror = () => setConnected(false);
    events.onmessage = (message: MessageEvent<string>) => {
      const next = JSON.parse(message.data) as ViewState;
      latestView.current = next;
      setView(next);
    };
    return () => events.close();
  }, []);

  useEffect(() => {
    if (view === null) return;
    if (view.screen === "paused" || view.screen === "start" || view.screen === "checking") setPausing(false);
    if (view.screen !== "start") setReportOpen(false);
    if (view.screen === "start") {
      // Only a finished session resets this: while begin() runs there is no capture yet, and its flag must hold.
      if (capture.current !== null) {
        capture.current.stop();
        capture.current = null;
        captureAttempted.current = false;
      }
      setProblems((known) => (known.length === 0 ? known : []));
    } else if (capture.current !== null) {
      capture.current.follow(view);
    } else if (view.screen !== "checking" && !captureAttempted.current) {
      void openCapture(null); // the page was reloaded inside a session
    }
  }, [view]);

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent): void {
      if (latestView.current === null) return;
      const action = keyAction(keyEventLike(event), latestView.current.screen);
      if (action === null) return;
      event.preventDefault(); // so the letter does not land in the reason field that P opens
      if (action === "askPause") setPausing(true);
      else if (action === "listen" || action === "skipReading") setReadingPress((known) => ({ action, count: (known?.count ?? 0) + 1 }));
      else void sendKey(action);
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  function screenFor(current: ViewState) {
    const onKey = (body: KeyBody): void => void sendKey(body);
    switch (current.screen) {
      case "start":
      case "checking":
        return <Start view={current} begin={begin} importCsv={importCsv} />;
      case "briefing":
        return <Briefing onKey={onKey} press={readingPress} />;
      case "practice":
      case "ready":
        return <PracticeStage view={current} now={now} level={level} onKey={onKey} />;
      case "picking":
        return <p className="muted picking">{current.preparing === null ? "Next call…" : `Writing the card for ${current.preparing}…`}</p>;
      case "preview":
      case "ringing":
      case "talking":
        return <Call view={current} now={now} onKey={onKey} onPause={() => setPausing(true)} feedback={keyFeedback} />;
      case "gap":
        return <Gap view={current} now={now} level={level} onPause={() => setPausing(true)} />;
      case "inbound":
        return <Inbound view={current} now={now} />;
      case "paused":
        return <Paused view={current} now={now} onKey={onKey} />;
      case "over":
        return <Over view={current} onKey={onKey} />;
      case "review":
        return <ReviewStage sessionId={current.reviewSessionId} now={now} level={level} onKey={onKey} />;
    }
  }

  const canOpenReport = view !== null && view.screen === "start";

  const serverAlert = view === null || view.alert === null ? [] : [view.alert];
  const banners = new Set([...serverAlert, ...problems, ...(keyError === null ? [] : [keyError])]);

  return (
    <>
      <Header view={view} connected={connected} now={now} onReport={canOpenReport && !reportOpen ? () => setReportOpen(true) : null} />
      {[...banners].map((text) => (
        <p key={text} className="banner banner-top" role="alert">
          {text}
        </p>
      ))}
      {pausing ? <PauseBar onSend={sendPause} onCancel={() => setPausing(false)} /> : null}
      <main>
        {view === null ? (
          <p className="muted">Connecting to the server…</p>
        ) : reportOpen && canOpenReport ? (
          <Report onClose={() => setReportOpen(false)} />
        ) : (
          screenFor(view)
        )}
      </main>
    </>
  );
}

const root = document.getElementById("root");
if (root === null) throw new Error("page has no #root");
createRoot(root).render(<App />);
