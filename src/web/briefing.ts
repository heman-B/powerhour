import { tipBrief, tipLabel } from "../shared/tip-labels.ts";
import type { BriefingAnswer, Tip } from "../shared/types.ts";

// The text of the briefing screen and of "L listen", and the spoken-turn limit the role-play shares.

export const MAX_TURN_CHARS = 1000; // the server refuses a longer turn (400)
const TIP_LINE_CHARS = 300;

// One spoken turn, cut to what the server takes.
export function clampTurn(spoken: string): string {
  return spoken.trim().slice(0, MAX_TURN_CHARS).trimEnd();
}

function shorten(text: string): string {
  if (text.length <= TIP_LINE_CHARS) return text;
  const cut = text.slice(0, TIP_LINE_CHARS);
  return `${cut.slice(0, Math.max(cut.lastIndexOf(" "), 1))}…`;
}

function lineAfter(label: string, tip: Tip): string | null {
  const found = new RegExp(`^- \\*\\*${label}:\\*\\*\\s*(.+)$`, "m").exec(tip.text);
  return found === null ? null : shorten((found[1] as string).replaceAll("**", "").trim());
}

// A tip's English how-it-works and exact-words lines, 300 characters each: prep.ts's fallback when a tip has no German words (the briefing shows `tipBrief` instead).
export function tipLines(tip: Tip): { how: string | null; words: string | null } {
  return { how: lineAfter("How it works", tip), words: lineAfter("Exact words", tip) };
}

// What "L listen" reads out, one piece per utterance, in German: the tips, their lines and the fix are German, so the voice is too.
export function briefingScript(briefing: BriefingAnswer): string[] {
  const script = [`Ziel heute: ${briefing.goal} ${briefing.goal === 1 ? "Gespräch" : "Gespräche"}.`];
  script.push(briefing.skill === null ? "Heute kein Fix." : `Dein Fix: ${briefing.skill}`);
  if (briefing.personalFix !== null) {
    const { why, tip } = briefing.personalFix;
    script.push(why, tip === null ? "Kein passender Tipp." : `Tipp: ${tipLabel(tip.name)}`);
  }
  if (briefing.ownReminders.length > 0) script.push("Deine Erinnerungen.", ...briefing.ownReminders);
  if (briefing.tips.length > 0) {
    script.push(`${briefing.tips.length} ${briefing.tips.length === 1 ? "Tipp" : "Tipps"}.`);
    for (const tip of briefing.tips) {
      const label = tipLabel(tip.name);
      script.push(/[.!?"“]$/.test(label) ? label : `${label}.`);
      const brief = tipBrief(tip.name);
      if (brief !== null) script.push(brief.how, brief.say);
    }
  }
  return script;
}
