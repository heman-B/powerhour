// Live run of one job's evals on the subscription: node src/server/ai.eval.run.ts <review|fix|worst|coach|prep|brief> [repeats] [case-substring|another]
// EVAL_TIPS=real (fix, worst, coach, prep): the cases get config.knowledge's tips as production reads them, not the shortened fixed copy.
// EVAL_MODEL=<id>: run on that model instead of the job's production one (the floor model first, a stronger one only to diagnose).
// Writes every raw answer to data/evals/ so a miss is read before it is believed.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runJobEval } from "./ai-jobs.eval.ts";
import type { Job } from "./ai-jobs.eval.ts";
import { runEval } from "./ai.eval.ts";
import { claudeSpawn, createAsk } from "./claude.ts";
import { loadConfig } from "./config.ts";
import { readTips } from "./knowledge.ts";

const JOBS = ["review", "fix", "worst", "coach", "prep", "brief"] as const;
const job = process.argv[2];
if (!JOBS.includes(job as (typeof JOBS)[number])) throw new Error(`first argument must be one of ${JOBS.join(", ")}, got "${job}"`);

const root = join(import.meta.dirname, "..", "..");
const config = loadConfig(join(root, "powerhour.config.json"));
const models = config.models;
const REAL_TIPS_JOBS = ["fix", "worst", "coach", "prep"];
if (process.env.EVAL_TIPS === "real" && !REAL_TIPS_JOBS.includes(job)) throw new Error(`EVAL_TIPS=real is built for ${REAL_TIPS_JOBS.join(", ")} only, not ${job}`);
const realTips = process.env.EVAL_TIPS === "real" ? readTips(config.knowledge) : undefined;
const productionModel = job === "coach" ? models.roleplay : models[job as Exclude<(typeof JOBS)[number], "coach">]; // production coaches on the role-play model (main.ts)
const model = process.env.EVAL_MODEL?.trim() || productionModel;
const repeats = Number(process.argv[3] ?? "1");
const ask = createAsk(claudeSpawn(), process.env);
const verdicts = job === "review" ? await runEval(ask, model, repeats, process.argv[4]) : await runJobEval(job as Job, ask, model, repeats, process.argv[4], realTips);

const dir = join(root, "data", "evals");
mkdirSync(dir, { recursive: true });
const file = join(dir, `${job}-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
writeFileSync(file, JSON.stringify({ job, model, repeats, tips: realTips === undefined ? "fixed" : `real (${realTips.length})`, verdicts }, null, 2));

for (const verdict of verdicts) console.log(`${verdict.bucket.padEnd(11)} ${verdict.case} #${verdict.run}${verdict.misses.length ? " — " + verdict.misses.join("; ") : ""}`);
const count = (bucket: string) => verdicts.filter((verdict) => verdict.bucket === bucket).length;
console.log(`${job} on ${model}: correct ${count("correct")} · wrong ${count("wrong")} · unparseable ${count("unparseable")} of ${verdicts.length} · raw: ${file}`);
