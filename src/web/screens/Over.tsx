import type { KeyBody, ViewState } from "../../shared/types.ts";

const BERLIN_TIME = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Europe/Berlin",
  weekday: "short",
  day: "numeric",
  month: "short",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

export function Over({ view, onKey }: { view: ViewState; onKey: (body: KeyBody) => void }) {
  const over = view.over;
  if (over === null) return <p className="banner" role="alert">The server sent the over screen without a reason.</p>;

  return (
    <section className="step enter">
      <h1>Hour over</h1>
      <p className="step-sub">{over.reason}</p>
      {view.stats === null ? null : (
        <div className="stat-row">
          <p className="stat">
            <span className="stat-num">{view.stats.dials}</span>
            <span className="label">{view.stats.dials === 1 ? "dial" : "dials"}</span>
          </p>
          <p className="stat">
            <span className="stat-num">{view.stats.conversations}</span>
            <span className="label">{view.stats.conversations === 1 ? "conversation" : "conversations"}</span>
          </p>
        </div>
      )}
      {over.nextAt === null ? null : (
        <p className="step-meta">
          <span className="label">Next callback due</span>
          <span>{BERLIN_TIME.format(new Date(over.nextAt))} (Berlin)</span>
        </p>
      )}
      <div className="step-keys">
        <button type="button" className="key key-primary" onClick={() => onKey({ key: "next" })}>
          <kbd>Enter</kbd>
          <span>Review</span>
        </button>
      </div>
    </section>
  );
}
