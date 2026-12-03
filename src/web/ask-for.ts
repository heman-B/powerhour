import type { AskFor, CallView } from "../shared/types.ts";

// How the call screen names the firm's people.

// "Hans von Berg" → "von Berg": from the first lowercase particle after the first word to the end, else the last word.
export function surnameOf(name: string): string {
  const words = name.trim().split(/\s+/);
  const particleAt = words.findIndex((word, index) => index > 0 && /^\p{Ll}/u.test(word));
  return particleAt === -1 ? (words[words.length - 1] ?? "") : words.slice(particleAt).join(" ");
}

// "Herr Dr. Krause"; null when the salutation is unknown, because Herr/Frau is never guessed from a name.
export function addressOf(person: AskFor): string | null {
  return person.salutation === null ? null : `${person.salutation} ${surnameOf(person.name)}`;
}

// The "Ask for" list: only on a shared line (reception answers), in the order the call gives.
export function askForLines(call: Pick<CallView, "askFor" | "sharedLine">): { person: string; role: string | null }[] {
  if (!call.sharedLine) return [];
  return call.askFor.map((entry) => ({
    person: entry.salutation === null ? entry.name : `${entry.salutation} ${entry.name}`,
    role: entry.role,
  }));
}
