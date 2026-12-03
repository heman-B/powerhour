import type { ViewState } from "../../shared/types.ts";
import { CallNotices, TwoTone } from "./Call.tsx";

interface GapProps {
  view: ViewState;
  now: number;
  level: number;
  onPause: () => void; // opens the reason field
}

// The mic level bar (level 0..1), on the gap and the practice screens.
export function LevelMeter({ level }: { level: number }) {
  // Square root: quiet speech peaks near 0.05 and would barely move a linear bar.
  const fill = Math.round(Math.sqrt(level) * 100);
  return (
    <div className="meter" role="meter" aria-label="Microphone level" aria-valuemin={0} aria-valuemax={100} aria-valuenow={fill}>
      <div className="meter-fill" style={{ width: `${fill}%` }} />
    </div>
  );
}

export function Gap({ view, now, level, onPause }: GapProps) {
  const call = view.call;
  if (call === null || call.gapEndsAt === null) {
    return <p className="banner" role="alert">The server sent the gap screen without a call or an end time.</p>;
  }
  const secondsLeft = Math.max(0, Math.ceil((Date.parse(call.gapEndsAt) - now) / 1000));
  return (
    <section className="gap">
      <span className="chip chip-live">
        <span className="live-dot" />
        Speak your note
      </span>
      <p className="gap-count" aria-live="off">
        {secondsLeft}
      </p>
      <LevelMeter level={level} />
      {call.card.who === null ? null : <TwoTone className="gap-who" lead="Note for" text={call.card.who} />}
      <CallNotices view={view} />
      <button type="button" className="key gap-pause" onClick={onPause}>
        <kbd>P</kbd>
        <span>Pause</span>
      </button>
    </section>
  );
}
