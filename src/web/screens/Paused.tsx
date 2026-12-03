import type { KeyBody, ViewState } from "../../shared/types.ts";
import { formatClock } from "../clock.ts";

export function Paused({ view, now, onKey }: { view: ViewState; now: number; onKey: (body: KeyBody) => void }) {
  const pause = view.pause;
  if (pause === null) return <p className="banner" role="alert">The server sent the paused screen without a reason.</p>;

  return (
    <section className="paused">
      <span className="chip">Paused</span>
      <p className="paused-reason">{pause.reason}</p>
      <p className="paused-time">{formatClock(now - Date.parse(pause.since))}</p>
      <button type="button" className="key key-primary" onClick={() => onKey({ key: "resume" })}>
        <kbd>R</kbd>
        <span>Resume</span>
      </button>
    </section>
  );
}
