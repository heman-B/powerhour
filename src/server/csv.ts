export interface CsvRecord {
  line: number; // 1-based file line the record starts on (a quoted cell may span lines)
  cells: string[];
}

const DELIMITERS = [";", ",", "\t"];

// The header line decides: whichever delimiter it holds most of outside quotes (a tie goes to the earlier one in DELIMITERS).
function pickDelimiter(text: string): string {
  const counts = new Map(DELIMITERS.map((delimiter) => [delimiter, 0]));
  let quoted = false;
  for (const char of text) {
    if (char === '"') quoted = !quoted;
    else if (quoted) continue;
    else if (char === "\n") break;
    else if (counts.has(char)) counts.set(char, (counts.get(char) ?? 0) + 1);
  }
  let best = DELIMITERS[0];
  for (const delimiter of DELIMITERS) if ((counts.get(delimiter) ?? 0) > (counts.get(best) ?? 0)) best = delimiter;
  return best;
}

// Blank lines are dropped. A quote that never closes throws, naming the line it opened on.
export function readCsv(text: string): CsvRecord[] {
  const input = text.startsWith("﻿") ? text.slice(1) : text;
  const delimiter = pickDelimiter(input);
  const records: CsvRecord[] = [];
  let cells: string[] = [];
  let cell = "";
  let quoted = false;
  let quoteLine = 0;
  let line = 1;
  let recordLine = 1;

  for (let index = 0; index < input.length; index += 1) {
    const char = input[index];
    if (char === "\r" && input[index + 1] === "\n") continue;
    if (quoted) {
      if (char !== '"') {
        if (char === "\n") line += 1;
        cell += char;
      } else if (input[index + 1] === '"') {
        cell += '"';
        index += 1;
      } else {
        quoted = false;
      }
    } else if (char === '"' && cell === "") {
      quoted = true;
      quoteLine = line;
    } else if (char === delimiter) {
      cells.push(cell);
      cell = "";
    } else if (char === "\n") {
      if (cells.length > 0 || cell !== "") records.push({ line: recordLine, cells: [...cells, cell] });
      cells = [];
      cell = "";
      line += 1;
      recordLine = line;
    } else {
      cell += char;
    }
  }

  if (quoted) throw new Error(`line ${quoteLine}: a quoted cell is never closed`);
  if (cells.length > 0 || cell !== "") records.push({ line: recordLine, cells: [...cells, cell] });
  return records;
}

function formatCell(cell: string): string {
  // A cell starting = + - @ gets a ' so a spreadsheet never runs it; the importer strips that ' again.
  const guarded = /^[=+\-@]/.test(cell) ? `'${cell}` : cell;
  return /[;"\r\n]/.test(guarded) ? `"${guarded.replaceAll('"', '""')}"` : guarded;
}

// The shape the lead-list export has and Excel opens on a German laptop: ; delimiter, BOM, CRLF.
export function formatCsv(rows: string[][]): string {
  return `﻿${rows.map((cells) => cells.map(formatCell).join(";")).join("\r\n")}\r\n`;
}

export function parseCsv(text: string): string[][] {
  return readCsv(text).map((record) => record.cells);
}
