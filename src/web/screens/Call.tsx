import type { CallResult, CallView, KeyBody, ViewState } from "../../shared/types.ts";
import { askForLines } from "../ask-for.ts";
import { formatClock } from "../clock.ts";
import { digitsFor } from "../key-feedback.ts";
import type { KeyFeedback } from "../key-feedback.ts";
import { cardFacts, prepPanel } from "../prep.ts";
import type { PrepPanel, SpokenLine } from "../prep.ts";

export interface ScreenProps {
  view: ViewState;
  now: number; // Date.now(), passed in so one tick drives every clock on the page
  onKey: (body: KeyBody) => void;
  onPause: () => void; // opens the reason field
}

const RESULT_TEXT: Record<CallResult, string> = {
  no_answer: "No answer",
  busy: "Busy",
  dead: "Dead number",
  voicemail: "Voicemail",
  talked: "Talked",
  missed_in: "Missed call in",
};

const KEYPAD = ["1", "2", "3", "4", "5", "6", "7", "8", "9", "*", "0", "#"] as const;

// null = talking with no answer time, which the server must never send.
function chipText(talking: boolean, call: CallView, now: number): string | null {
  if (!talking && call.calling) return "Calling…";
  if (!talking) return `Ringing ${Math.max(0, Math.floor((now - Date.parse(call.ringingSince)) / 1000))} s`;
  return call.answeredAt === null ? null : `Talking ${formatClock(now - Date.parse(call.answeredAt))}`;
}

// proofUrl comes from a CSV cell: only a web address becomes a link, never `javascript:` or the like.
export function webAddress(url: string): string | null {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.href : null;
  } catch {
    return null;
  }
}

// "Anna Müller, Geschäftsführerin, Müller GmbH" → the name bright, the rest grey on the same line (two-tone).
// `lead` is grey words before the name ("Note for").
export function TwoTone({ text, className, lead }: { text: string; className: string; lead?: string }) {
  const comma = text.indexOf(", ");
  return (
    <p className={className}>
      {lead === undefined ? null : <span className="tone-2">{lead} </span>}
      {comma === -1 ? text : text.slice(0, comma)}
      {comma === -1 ? null : <span className="tone-2">{text.slice(comma)}</span>}
    </p>
  );
}

// The two server flags that change what the end of this call does; shared by Call and Gap.
export function CallNotices({ view }: { view: ViewState }) {
  return (
    <>
      {view.pendingPause === null ? null : <p className="notice">Pause after this call: {view.pendingPause}</p>}
      {view.hourEndsAfterCall ? <p className="notice">Last call of the hour</p> : null}
    </>
  );
}

// Past calls with this number as hairline rows; shared by Call and Inbound.
export function History({ call }: { call: CallView }) {
  return (
    <>
      <h2>History</h2>
      {call.history.length === 0 ? (
        <p className="muted">First call with this number.</p>
      ) : (
        <ul className="history">
          {call.history.map((entry) => (
            <li key={entry.at}>
              <span className="history-date">{entry.at.slice(0, 10)}</span>
              <span className="history-result">{RESULT_TEXT[entry.result]}</span>
              {entry.summary === null ? null : <span className="history-summary">{entry.summary}</span>}
              {entry.gatekeeper === null ? null : <span className="history-gatekeeper">Gatekeeper: {entry.gatekeeper}</span>}
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

// lit = a state the key switched on and that stays on (mute, pause after this call, both-side recording)
type Lit = "warn" | "rec" | null;

// The flash span is keyed by the press's seq, so a new press restarts its animation.
function KeyButton(props: { letter: string; label: string; note?: string; disabled?: boolean; lit: Lit; flash: number | null; onPress: () => void }) {
  return (
    <button type="button" className={props.lit === null ? "key" : `key key-${props.lit}`} disabled={props.disabled} onClick={props.onPress}>
      {props.flash === null ? null : <span key={props.flash} className="key-flash" aria-hidden="true" />}
      <kbd>{props.letter}</kbd>
      <span>{props.label}</span>
      {props.note === undefined ? null : <small>{props.note}</small>}
    </button>
  );
}

function PrepLine({ label, line }: { label: string; line: SpokenLine }) {
  return (
    <section className="prep-block">
      <h3 className="prep-label">{label}</h3>
      <p className="prep-words">{line.words}</p>
      {line.tip === null ? null : <small className="prep-tip">{line.tip}</small>}
    </section>
  );
}

function Answers({ items, className }: { items: { they: string; you: string; tip: string }[]; className: string }) {
  return (
    <ul className={className}>
      {items.map((item) => (
        <li key={item.they}>
          <p className="prep-they">{item.they}</p>
          <p className="prep-words">{item.you}</p>
          <small className="prep-tip">{item.tip}</small>
        </li>
      ))}
    </ul>
  );
}

// Beside the card while it rings and while I talk; the panel decides what each of the two shows.
// Top to bottom in the order things are said: reception first on a shared line, then the opener; the reason is background.
function PrepAside({ panel, talking }: { panel: PrepPanel; talking: boolean }) {
  return (
    <aside className={talking ? "prep prep-talking" : "prep"} aria-label="Call prep">
      {panel.noPrep ? <p className="prep-nomark">no prep</p> : null}
      {panel.gatekeeper === null ? null : (
        <section className="prep-block">
          <h3 className="prep-label">Gatekeeper</h3>
          <p className="prep-words">{panel.gatekeeper.words}</p>
          {panel.gatekeeper.tip === null ? null : <small className="prep-tip">{panel.gatekeeper.tip}</small>}
          {panel.reception.length === 0 ? null : <Answers items={panel.reception} className="prep-objections prep-reception" />}
        </section>
      )}
      {panel.opener === null ? null : <PrepLine label="Opener" line={panel.opener} />}
      {panel.reason === null ? null : (
        <section className="prep-block">
          <h3 className="prep-label">Reason</h3>
          <p className="prep-words prep-reason">{panel.reason}</p>
        </section>
      )}
      {panel.track.length === 0 ? null : (
        <section className="prep-block">
          <h3 className="prep-label">Talk track</h3>
          <ol className="prep-track">
            {panel.track.map((entry) => (
              <li key={entry.step}>
                <small className="prep-step">{entry.step}</small>
                <p className="prep-words">{entry.words}</p>
              </li>
            ))}
          </ol>
        </section>
      )}
      {panel.objections.length === 0 ? null : (
        <section className="prep-block">
          <h3 className="prep-label">Objections</h3>
          <Answers items={panel.objections} className="prep-objections" />
        </section>
      )}
      {panel.from === null ? null : <p className="prep-date">prep from {panel.from}</p>}
    </aside>
  );
}

export function Call({ view, now, onKey, onPause, feedback }: ScreenProps & { feedback: KeyFeedback }) {
  const call = view.call;
  if (call === null) return <p className="banner" role="alert">The server sent a call screen without a call.</p>;
  const flashOf = (key: KeyBody["key"]): number | null => (feedback.pressed?.key === key ? feedback.pressed.seq : null);
  const sentDigits = digitsFor(feedback, call.id);
  const pressedDigit = feedback.pressed?.key === "digit" ? sentDigits.slice(-1) : null;
  const talking = view.screen === "talking";
  const preview = view.screen === "preview"; // the card is read before the dial: nothing rings, Enter dials
  const chip = chipText(talking, call, now);
  if (chip === null) return <p className="banner" role="alert">The server sent "talking" without an answer time.</p>;
  const proof = call.proofUrl === null ? null : webAddress(call.proofUrl);
  const panel = prepPanel(call, talking);
  const facts = cardFacts(call.card, panel);
  const askFor = askForLines(call);

  return (
    <section className={panel === null ? "call" : "call call-prepped"}>
      <div className="call-main enter">
        {preview ? (
          <p className="dial-countdown">
            Dialing in {call.dialAt === null ? 0 : Math.max(0, Math.ceil((Date.parse(call.dialAt) - now) / 1000))} s · Enter dials now
          </p>
        ) : (
          <div className="chips">
            <span className={talking ? "chip chip-live" : "chip chip-ringing"}>
              <span className={talking ? "live-dot" : "live-dot live-dot-fast"} />
              {chip}
            </span>
            {call.muted ? <span className="chip chip-muted">Muted</span> : null}
            {call.recordingOther ? (
              <span className="chip chip-rec">
                <span className="live-dot" />
                Rec · both sides
              </span>
            ) : null}
          </div>
        )}

        <div className="card">
          {call.card.who === null ? null : <TwoTone className="card-who" text={call.card.who} />}
          {facts.length === 0 ? null : (
            <ul className="card-facts">
              {facts.map((line, index) => (
                <li key={index}>{line}</li>
              ))}
            </ul>
          )}
          {call.card.reason === null ? null : <p className="card-reason">{call.card.reason}</p>}
          {call.card.who === call.e164 && proof === null ? null : (
            <p className="card-number">
              {call.card.who === call.e164 ? null : call.e164}
              {proof === null ? null : (
                <a className="card-proof" href={proof} target="_blank" rel="noopener noreferrer">
                  source
                </a>
              )}
            </p>
          )}
        </div>

        {askFor.length === 0 ? null : (
          <div className="block ask-for">
            <h3>Ask for</h3>
            <ol>
              {askFor.map((line, index) => (
                <li key={index} className="ask-for-person">
                  <span className="ask-for-name">{line.person}</span>
                  {line.role === null ? null : <span className="ask-for-role">{line.role}</span>}
                </li>
              ))}
            </ol>
          </div>
        )}

        <CallNotices view={view} />

        <div className="dock">
          <div className="keys">
            {preview ? (
              <KeyButton letter="Enter" label="Dial now" lit={null} flash={flashOf("next")} onPress={() => onKey({ key: "next" })} />
            ) : (
              <KeyButton letter="H" label="Hang up" lit={null} flash={flashOf("hangup")} onPress={() => onKey({ key: "hangup" })} />
            )}
            <KeyButton
              letter="M"
              label={call.muted ? "Muted · unmute" : "Mute"}
              lit={call.muted ? "warn" : null}
              flash={flashOf("mute")}
              disabled={!talking}
              onPress={() => onKey({ key: "mute" })}
            />
            <KeyButton letter="V" label="Voicemail" lit={null} flash={flashOf("voicemail")} disabled={!talking} onPress={() => onKey({ key: "voicemail" })} />
            <KeyButton
              letter="A"
              label={call.recordingOther ? "Recording both sides" : "They agreed"}
              note={view.bothSides ? undefined : "other side: not enabled today"}
              lit={call.recordingOther ? "rec" : null}
              flash={flashOf("agreed")}
              disabled={!talking}
              onPress={() => onKey({ key: "agreed" })}
            />
            <KeyButton
              letter="P"
              label={view.pendingPause === null ? "Pause" : "Pause after this call"}
              lit={view.pendingPause === null ? null : "warn"}
              flash={flashOf("pause")}
              onPress={onPause}
            />
          </div>

          <div className="keypad" aria-label="Keypad">
            {KEYPAD.map((digit) => (
              <button
                key={digit}
                type="button"
                className="key key-digit"
                disabled={!talking}
                onClick={() => onKey({ key: "digit", value: digit })}
              >
                {pressedDigit === digit ? <span key={feedback.pressed?.seq} className="key-flash" aria-hidden="true" /> : null}
                {digit}
              </button>
            ))}
          </div>
          {sentDigits === "" ? null : (
            <p className="keypad-sent">
              Sent <span>{sentDigits.split("").join(" ")}</span>
            </p>
          )}
        </div>

        <History call={call} />
      </div>
      {panel === null ? null : <PrepAside panel={panel} talking={talking} />}
    </section>
  );
}
