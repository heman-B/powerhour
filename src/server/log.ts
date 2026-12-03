import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { format } from "node:util";

const berlinNow = (): string => new Date().toLocaleString("sv-SE", { timeZone: "Europe/Berlin" });

// The terminal's lines are gone once the server stops: every console line and a crash also go to the file.
export function logToFile(file: string): void {
  mkdirSync(dirname(file), { recursive: true });
  for (const level of ["log", "warn", "error"] as const) {
    const toTerminal = console[level].bind(console);
    console[level] = (...args: unknown[]) => {
      toTerminal(...args);
      appendFileSync(file, `${berlinNow()} ${level} ${format(...args)}\n`);
    };
  }
  // A monitor sees the crash without changing it: node still prints the error and exits.
  process.on("uncaughtExceptionMonitor", (error, origin) => appendFileSync(file, `${berlinNow()} crash (${origin}) ${error.stack ?? String(error)}\n`));
}
