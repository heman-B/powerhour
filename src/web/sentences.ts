// Turns a streamed reply into finished sentences, so the voice can start on the first one.

export interface SplitReply {
  sentences: string[]; // finished: a closing mark followed by whitespace
  rest: string; // the unfinished end, kept for the next piece
}

// A dot after one of these does not end the sentence. Leaning toward "not an end" is deliberate: a merged pair is
// only spoken a little later, a wrong cut leaves "z." hanging alone.
const ABBREVIATIONS: readonly string[] = [
  "dr", "prof", "hr", "fr", "nr", "str", "tel", "ca", "bzw", "evtl", "ggf", "ggfs", "inkl", "zzgl", "usw", "etc", "vgl", "sog", "bspw", "mio", "mrd",
];

const BOUNDARY = /([.!?…]+)(["'“”„«»)\]]*)\s+/g;

// The dot ends a sentence unless the word before it is an initial or a "z. B." half, a number ("am 3. Dezember"),
// a dotted abbreviation ("u.a.", "d.h.") or a listed abbreviation.
function dotEndsSentence(wordBefore: string): boolean {
  const word = wordBefore.replace(/^["'“”„«»(\[]+/, "").toLowerCase();
  if (word.length <= 1) return false;
  if (/^\d+$/.test(word)) return false;
  if (word.includes(".")) return false;
  return !ABBREVIATIONS.includes(word);
}

export function splitFinished(text: string): SplitReply {
  const sentences: string[] = [];
  let cut = 0;
  for (const match of text.matchAll(BOUNDARY)) {
    const marks = match[1] as string;
    const closers = match[2] as string;
    const markStart = match.index;
    if (marks === ".") {
      const wordBefore = /(\S*)$/.exec(text.slice(cut, markStart))?.[1] ?? "";
      if (!dotEndsSentence(wordBefore)) continue;
    }
    const sentenceEnd = markStart + marks.length + closers.length;
    sentences.push(text.slice(cut, sentenceEnd).trim());
    cut = markStart + match[0].length;
  }
  return { sentences, rest: text.slice(cut) };
}

export interface ReplyStep {
  received: string; // everything that has arrived so far
  sentences: string[]; // the sentences this piece finished (the last step also carries the unfinished tail)
}

// One step per piece that arrived, plus a last step with the tail once the stream ends. A stream that breaks throws
// after the steps for what did arrive, so the caller has already shown it.
export async function* streamSentences(deltas: AsyncIterable<string>): AsyncGenerator<ReplyStep> {
  let received = "";
  let rest = "";
  for await (const delta of deltas) {
    received += delta;
    const split = splitFinished(rest + delta);
    rest = split.rest;
    yield { received, sentences: split.sentences };
  }
  const tail = rest.trim();
  if (tail !== "") yield { received, sentences: [tail] };
}

// The body of a fetch as text pieces. One decoder with `stream: true`, so an "ü" cut between two chunks stays whole.
export async function* textDeltas(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const text = decoder.decode(value, { stream: true });
      if (text !== "") yield text;
    }
    const tail = decoder.decode();
    if (tail !== "") yield tail;
  } finally {
    reader.releaseLock();
  }
}
