// Live prep on real firms, production's own path (prepInputOf → runPrep, PREP_ASKS tries), the root DB opened read-only: nothing is stored.
// node src/server/prep.probe.run.ts <company ids, comma-separated>   EVAL_MODEL=<id> overrides config.models.prep.
// Writes every card with its input record to data/evals/prep-probe-*.json, to be read by hand before any number is believed.
import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { GLANCE_MAX_CHARS, gradeOpener } from "./ai-jobs.eval.ts";
import { runPrep } from "./ai-prep.ts";
import { claudeSpawn, createAsk } from "./claude.ts";
import { loadConfig } from "./config.ts";
import { readTips } from "./knowledge.ts";
import { PREP_ASKS, prepInputOf, readIcpLibrary } from "./prep.ts";

const ids = (process.argv[2] ?? "").split(",").filter((part) => part.trim() !== "").map(Number);
if (ids.length === 0 || ids.some((id) => !Number.isInteger(id))) throw new Error(`first argument = company ids, comma-separated, got "${process.argv[2] ?? ""}"`);

const root = join(import.meta.dirname, "..", "..");
const config = loadConfig(join(root, "powerhour.config.json"));
const model = process.env.EVAL_MODEL?.trim() || config.models.prep;
const db = new DatabaseSync(join(root, "data", "powerhour.db"), { readOnly: true });
const sources = { tips: readTips(config.knowledge), library: readIcpLibrary(config.icpLibrary), founder: readFileSync(join(root, "founder.md"), "utf8") };
const ask = createAsk(claudeSpawn(), process.env);

const cards = [];
for (const id of ids) {
  const { input } = prepInputOf(db, id, sources);
  const errors: string[] = [];
  let output = null;
  for (let attempt = 0; attempt < PREP_ASKS && output === null; attempt += 1) {
    try {
      output = await runPrep(ask, model, input);
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
    }
  }
  const misses = output === null ? ["no prep"] : [...gradeOpener(output), ...output.glance.filter((item) => item.line.length > GLANCE_MAX_CHARS).map((item) => `glance ${item.line.length} chars`)];
  console.log(`${String(id).padStart(3)} ${(input.record.company ?? "").slice(0, 30).padEnd(30)} tries ${errors.length + (output === null ? 0 : 1)} ${misses.length === 0 ? "ok" : misses.join("; ")}`);
  cards.push({ id, record: input.record, history: input.history, icp: input.icp !== null, errors, output, misses });
}

const dir = join(root, "data", "evals");
mkdirSync(dir, { recursive: true });
const file = join(dir, `prep-probe-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
writeFileSync(file, JSON.stringify({ model, ids, cards }, null, 2));
console.log(`prep probe on ${model}: ${cards.filter((card) => card.output !== null).length}/${cards.length} cards · raw: ${file}`);
