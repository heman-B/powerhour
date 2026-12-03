import type { ViewState } from "../../shared/types.ts";
import { History, TwoTone, webAddress } from "./Call.tsx";

// A withheld number reaches the screen as "".
const numberText = (e164: string): string => (e164 === "" ? "Number withheld" : e164);

// A call rings in on the phone: nothing is pressed here, it is answered in Phone Link's pop-up.
export function Inbound({ view, now }: { view: ViewState; now: number }) {
  const call = view.call;
  if (call === null) return <p className="banner" role="alert">The server sent the incoming-call screen without a call.</p>;
  const proof = call.proofUrl === null ? null : webAddress(call.proofUrl);
  const ringingSeconds = Math.max(0, Math.floor((now - Date.parse(call.ringingSince)) / 1000));
  const who = call.known ? call.card.who : null; // an unknown number has no card
  const named = who !== null;

  return (
    <section className="call">
      <div className="call-main enter">
        <div className="chips">
          <span className="chip chip-ringing">
            <span className="live-dot live-dot-fast" />
            Ringing in {ringingSeconds} s
          </span>
          {call.known ? <span className="chip">Callback</span> : null}
        </div>

        <div className="card">
          {who !== null ? (
            <TwoTone className="card-who" text={who} />
          ) : (
            <p className="card-who">{call.known ? numberText(call.e164) : "Unknown number"}</p>
          )}
          {call.card.fact === null ? null : <p className="card-fact">{call.card.fact}</p>}
          {call.card.reason === null ? null : <p className="card-reason">{call.card.reason}</p>}
          {!named && call.known && proof === null ? null : (
            <p className="card-number">
              {!named && call.known ? null : numberText(call.e164)}
              {proof === null ? null : (
                <a className="card-proof" href={proof} target="_blank" rel="noopener noreferrer">
                  source
                </a>
              )}
            </p>
          )}
        </div>

        <p className="inbound-answer">
          <span className="label">Answer in</span>
          <span>Phone Link</span>
        </p>

        {call.known ? <History call={call} /> : null}
      </div>
    </section>
  );
}
