import type { KeyBody, ViewState } from "../../shared/types.ts";

export function Ready({ view, onKey }: { view: ViewState; onKey: (body: KeyBody) => void }) {
  const ready = view.ready;
  if (ready === null) return <p className="banner" role="alert">The server sent the ready screen without its numbers.</p>;

  return (
    <section className="step enter">
      <h1>
        Start the hour<span className="tone-2">, one call at a time</span>
      </h1>
      <div className="stat-row">
        <p className="stat">
          <span className="stat-num">{ready.callable}</span>
          <span className="label">{ready.callable === 1 ? "number" : "numbers"} to call</span>
        </p>
        <p className="stat">
          <span className="stat-num">{ready.callbacksDue}</span>
          <span className="label">{ready.callbacksDue === 1 ? "callback" : "callbacks"} due</span>
        </p>
      </div>
      <button type="button" className="key key-primary" onClick={() => onKey({ key: "next" })}>
        <kbd>Enter</kbd>
        <span>Start the hour</span>
      </button>
      <button type="button" className="key" onClick={() => onKey({ key: "back" })}>
        <kbd>Esc</kbd>
        <span>Back to start</span>
      </button>
    </section>
  );
}
