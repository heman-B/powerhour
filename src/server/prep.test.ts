import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import type { CompanyRow, IcpFilter, PrepInput, PrepOutput, ReviewOutput, Tip } from "../shared/types.ts";
import { MAX_PREP_OBJECTIONS, prepSchema } from "./ai-prep.ts";
import { openDb } from "./db.ts";
import { createIcp } from "./icp.ts";
import { selectAll, selectOne } from "./picks.ts";
import {
  PREPS_KEPT_READY, PREP_ASKS, buildPrepInput, currentPrep, enqueuePrepJob, hasPrepFacts, historyOf, icpSection, openerChoices, parseCurrentOpenerBody, prepHash, prepInputOf, readCurrentOpener,
  readIcpLibrary, runPrepJob, saveCurrentOpener, standardOpener, storePrep, testedOpener, topUpPreps,
} from "./prep.ts";
import type { PrepSources } from "./prep.ts";

const NOW = "2026-12-02T09:00:00.000Z"; // Wednesday 10:00 Berlin: a business day inside calling hours
const SATURDAY = "2026-12-05T09:00:00.000Z";

function insert(db: DatabaseSync, table: string, values: Record<string, SQLInputValue>): number {
  const columns = Object.keys(values);
  return Number(db.prepare(`INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`).run(...Object.values(values)).lastInsertRowid);
}

const tip = (file: string, name: string, text = "- **How it works:** Ask first."): Tip => ({ file, name, score: 3.4, text });
const OPENER = tip("openers.md", "Permission opener");
const SOURCES: PrepSources = { tips: [OPENER], library: null, founder: "" };

// An ICP is a filter: no lists and no bounds = it matches every firm.
const ANY: IcpFilter = { employeesMin: null, employeesMax: null, industries: [], states: [], cities: [], countries: [] };
const icp = (db: DatabaseSync, name: string, over: Partial<IcpFilter> = {}): void => void createIcp(db, { name, filter: { ...ANY, ...over }, excluded: [], moveHere: [] }, NOW);
const sessionOver = (db: DatabaseSync, names: string[]): number =>
  insert(db, "session", { started_at: NOW, icps: JSON.stringify(names), both_sides: 0, state: "{}" });

// The ICP every test needs: "Handwerk", matching every firm.
function dbWithHandwerk(): DatabaseSync {
  const db = openDb(":memory:");
  icp(db, "Handwerk");
  return db;
}

const OUTPUT: PrepOutput = {
  glance: [],
  gatekeeper_questions: [],
  reason: "Sie suchen Verstärkung.",
  opener: { words: "Guten Tag.", tip_name: OPENER.name },
  objections: [],
  gatekeeper: { words: "Bitte durchstellen.", tip_name: OPENER.name },
  talk_track: [],
  enough_for_track: false,
  facts_used: [],
};

// A firm with a job ad and one switchboard number; `order` is its place in the import.
function firm(db: DatabaseSync, order: number, over: Record<string, SQLInputValue> = {}): number {
  const companyId = insert(db, "company", { name: `Firma ${order}`, city: "Chemnitz", import_order: order, ad_title: "Elektriker (m/w/d)", ...over });
  insert(db, "number", { company_id: companyId, e164: `+498999998${String(companyId).padStart(3, "0")}`, kind: "switchboard" });
  return companyId;
}

const numberOf = (db: DatabaseSync, companyId: number): number => (selectOne<{ id: number }>(db, "SELECT id FROM number WHERE company_id = ?", companyId) as { id: number }).id;
const queuedFirms = (db: DatabaseSync): number[] => selectAll<{ company_id: number }>(db, "SELECT company_id FROM job WHERE kind = 'prep' ORDER BY id").map((row) => row.company_id);
const range = (first: number, last: number): number[] => Array.from({ length: last - first + 1 }, (_, index) => first + index);

const reviewOutput = (over: Partial<ReviewOutput>): ReviewOutput => ({
  who: "prospect", gatekeeper: null, direct_line: null, email: null, prospect_cares: [], objections: [], signals: [], me_well: [], me_fix: [], next_steps: [],
  decision: "email", reason: "r", callback_at: null, meeting_start: null, email_draft: null, summary: "s", ...over,
});

// A finished call to the firm; with `ai` it also has its review.
function callTo(db: DatabaseSync, companyId: number, startedAt: string, ai: ReviewOutput | null, over: Record<string, SQLInputValue> = {}): number {
  const callId = insert(db, "call", { company_id: companyId, e164: "+493023125002", direction: "out", started_at: startedAt, result: "talked", ...over });
  if (ai !== null) insert(db, "review", { call_id: callId, ai: JSON.stringify(ai), decision: ai.decision, reason: ai.reason });
  return callId;
}

describe("the numbers", () => {
  it("keeps the next 30 firms prepared, and a prep holds at most 3 objections", () => {
    assert.equal(PREPS_KEPT_READY, 30);
    assert.equal(MAX_PREP_OBJECTIONS, 3);
    assert.equal(PREP_ASKS, 2);
  });
});

describe("topUpPreps: which firms", () => {
  it("queues exactly 30 of 40 eligible firms, in pickNext's cold order (import order, not row order)", () => {
    const db = dbWithHandwerk();
    for (let row = 1; row <= 40; row += 1) firm(db, 41 - row); // row 1 is the last in the import, row 40 the first
    topUpPreps(db, NOW, 0, ["Handwerk"], SOURCES);
    assert.deepEqual(queuedFirms(db), range(11, 40).reverse());
  });

  it("skips firms with neither a job ad nor a note, blank ones included, and they use no slot of the 30", () => {
    const db = dbWithHandwerk();
    for (let order = 1; order <= 5; order += 1) firm(db, order, { ad_title: null, note: null });
    for (let order = 6; order <= 10; order += 1) firm(db, order, { ad_title: "  ", note: "" });
    for (let order = 11; order <= 40; order += 1) firm(db, order, order % 2 === 0 ? { ad_title: null, note: "Wir suchen Verstärkung" } : {});
    topUpPreps(db, NOW, 0, ["Handwerk"], SOURCES);
    assert.deepEqual(queuedFirms(db), range(11, 40));
  });

  it("preps a firm whose only reason to call is news, a register change or a note on its person", () => {
    const db = dbWithHandwerk();
    const news = firm(db, 1, { ad_title: null, news_title: "Übernimmt Schlosserei Hahn" });
    const register = firm(db, 2, { ad_title: null, register_change: "Neue Geschäftsführerin eingetragen" });
    const noted = firm(db, 3, { ad_title: null });
    insert(db, "person", { company_id: noted, name: "Martin Kühn", note: "seit September kaufmännischer Leiter" });
    const bare = firm(db, 4, { ad_title: null });
    insert(db, "person", { company_id: bare, name: "Ohne Notiz", note: "  " });
    topUpPreps(db, NOW, 0, ["Handwerk"], SOURCES);
    assert.deepEqual(queuedFirms(db).sort(), [news, register, noted].sort());
  });

  it("skips a firm with a current prep, one with a queued job and one with a running job; old done and failed jobs do not count", () => {
    const db = dbWithHandwerk();
    const [prepared, queued, running, retried, fresh] = [1, 2, 3, 4, 5].map((order) => firm(db, order)) as [number, number, number, number, number];
    storePrep(db, prepared, prepInputOf(db, prepared, SOURCES).hash, OUTPUT, NOW);
    enqueuePrepJob(db, queued, NOW);
    insert(db, "job", { kind: "prep", company_id: running, status: "running", started_at: NOW });
    insert(db, "job", { kind: "prep", company_id: retried, status: "done" });
    insert(db, "job", { kind: "prep", company_id: retried, status: "failed", attempts: 1, error: "x" });
    topUpPreps(db, NOW, 0, ["Handwerk"], SOURCES);
    topUpPreps(db, NOW, 0, ["Handwerk"], SOURCES); // a second top-up queues nothing more
    assert.deepEqual(
      selectAll<{ company_id: number; status: string }>(db, "SELECT company_id, status FROM job ORDER BY id").map((row) => [row.company_id, row.status]),
      [[queued, "queued"], [running, "running"], [retried, "done"], [retried, "failed"], [retried, "queued"], [fresh, "queued"]],
    );
  });

  it("counts a prepared firm inside its 30: the window slides when a firm is dialed, not when it is prepared", () => {
    const db = dbWithHandwerk();
    for (let order = 1; order <= 40; order += 1) firm(db, order);
    storePrep(db, 1, prepInputOf(db, 1, SOURCES).hash, OUTPUT, NOW);
    topUpPreps(db, NOW, 0, ["Handwerk"], SOURCES);
    assert.deepEqual(queuedFirms(db), range(2, 30));

    db.prepare("DELETE FROM job").run();
    callTo(db, 1, "2026-12-02T08:30:00.000Z", null, { number_id: 1, result: "no_answer" }); // dialed today: rule 4 takes it out of the list
    topUpPreps(db, NOW, 0, ["Handwerk"], SOURCES);
    assert.deepEqual(queuedFirms(db), range(2, 31));
  });

  it("puts firms with an open callback first, soonest due first, and re-preps one whose prep was written before the talk", () => {
    const db = dbWithHandwerk();
    for (let order = 1; order <= 3; order += 1) firm(db, order);
    const [later, sooner, done] = [4, 5, 6].map((order) => firm(db, order)) as [number, number, number];
    storePrep(db, sooner, prepInputOf(db, sooner, SOURCES).hash, OUTPUT, NOW); // the card from before the first call
    callTo(db, sooner, "2026-12-01T09:00:00.000Z", reviewOutput({ decision: "callback", summary: "Bitte morgen zurückrufen" }), { number_id: numberOf(db, sooner) });
    insert(db, "callback", { company_id: later, number_id: numberOf(db, later), due_at: "2026-12-04T09:00:00.000Z", kind: "agreed" });
    insert(db, "callback", { company_id: sooner, number_id: numberOf(db, sooner), due_at: "2026-12-03T09:00:00.000Z", kind: "agreed" });
    const doneCall = callTo(db, done, "2026-12-01T10:00:00.000Z", null, { number_id: numberOf(db, done) });
    insert(db, "callback", { company_id: done, number_id: numberOf(db, done), due_at: "2026-12-01T08:00:00.000Z", kind: "agreed", done_call_id: doneCall });
    topUpPreps(db, NOW, 0, ["Handwerk"], SOURCES);
    assert.deepEqual(queuedFirms(db).slice(0, 2), [sooner, later]);
    assert.equal(new Set(queuedFirms(db)).size, queuedFirms(db).length);
  });

  it("queues nothing when no firm can be called now (Saturday), and nothing for a firm only an ICP that was not asked for matches", () => {
    const db = openDb(":memory:");
    icp(db, "Handwerk", { cities: ["Chemnitz"] });
    icp(db, "Steuer", { cities: ["Dresden"] });
    firm(db, 1);
    const other = firm(db, 2, { city: "Dresden" });
    topUpPreps(db, SATURDAY, 0, ["Handwerk", "Steuer"], SOURCES);
    assert.deepEqual(queuedFirms(db), []);
    topUpPreps(db, NOW, 0, ["Steuer"], SOURCES);
    assert.deepEqual(queuedFirms(db), [other]);
  });

  it("orders by the session it runs in: inside one, the 40% rule puts new firms before a retry; outside, a retry comes first", () => {
    const db = dbWithHandwerk();
    for (let order = 1; order <= 30; order += 1) firm(db, order);
    const retry = firm(db, 31);
    callTo(db, retry, "2026-11-20T13:00:00.000Z", null, { number_id: numberOf(db, retry), result: "no_answer", daypart: "late", weekday: 5 });
    const session = insert(db, "session", { started_at: NOW, icps: '["Handwerk"]', both_sides: 0, state: "{}" });
    const dialedToday = firm(db, 99);
    callTo(db, dialedToday, "2026-11-20T13:00:00.000Z", null, { number_id: numberOf(db, dialedToday), result: "no_answer", daypart: "late", weekday: 5 });
    callTo(db, dialedToday, "2026-12-02T08:00:00.000Z", null, { number_id: numberOf(db, dialedToday), session_id: session, result: "no_answer" }); // this session's retry dial

    topUpPreps(db, NOW, 0, ["Handwerk"], SOURCES);
    assert.deepEqual(queuedFirms(db), [retry, ...range(1, 29)]);
    db.prepare("DELETE FROM job").run();
    topUpPreps(db, NOW, session, ["Handwerk"], SOURCES);
    assert.deepEqual(queuedFirms(db), range(1, 30));
  });
});

describe("topUpPreps: when a prep is current", () => {
  // A firm whose current prep is stored and whose jobs are cleared.
  function primed(sources: PrepSources = SOURCES): { db: DatabaseSync; id: number } {
    const db = dbWithHandwerk();
    sessionOver(db, ["Handwerk"]); // the ICP section is the one of the firm's ICP in the newest session
    const id = firm(db, 1, { note: "alte Notiz" });
    storePrep(db, id, prepInputOf(db, id, sources).hash, OUTPUT, NOW);
    return { db, id };
  }

  it("queues nothing for an unchanged input", () => {
    const { db } = primed();
    topUpPreps(db, NOW, 0, ["Handwerk"], SOURCES);
    assert.deepEqual(queuedFirms(db), []);
  });

  it("queues the firm again after its note changed", () => {
    const { db, id } = primed();
    db.prepare("UPDATE company SET note = 'neue Notiz' WHERE id = ?").run(id);
    topUpPreps(db, NOW, 0, ["Handwerk"], SOURCES);
    assert.deepEqual(queuedFirms(db), [id]);
  });

  it("queues the firm again after a new reviewed call, and not for a call without a review", () => {
    const { db, id } = primed();
    callTo(db, id, "2026-12-01T09:00:00.000Z", null);
    topUpPreps(db, NOW, 0, ["Handwerk"], SOURCES);
    assert.deepEqual(queuedFirms(db), []);
    callTo(db, id, "2026-12-01T10:00:00.000Z", reviewOutput({ summary: "Rückruf vereinbart" }));
    topUpPreps(db, NOW, 0, ["Handwerk"], SOURCES);
    assert.deepEqual(queuedFirms(db), [id]);
  });

  it("queues the firm again after the ICP's text changed", () => {
    const { db, id } = primed({ tips: [OPENER], library: "### ICP Handwerk\nWir bieten A.", founder: "" });
    topUpPreps(db, NOW, 0, ["Handwerk"], { tips: [OPENER], library: "### ICP Handwerk\nWir bieten B.", founder: "" });
    assert.deepEqual(queuedFirms(db), [id]);
  });

  it("does not queue the firm again after a tip's text changed or a tip was added", () => {
    const { db } = primed();
    topUpPreps(db, NOW, 0, ["Handwerk"], { tips: [tip("openers.md", OPENER.name, "- **How it works:** rewritten"), tip("openers.md", "Another")], library: null, founder: "" });
    assert.deepEqual(queuedFirms(db), []);
  });

  it("does not ask again for an input whose prep failed twice: the 'no prep' row is current", () => {
    const { db, id } = primed();
    storePrep(db, id, prepInputOf(db, id, SOURCES).hash, null, NOW);
    topUpPreps(db, NOW, 0, ["Handwerk"], SOURCES);
    assert.deepEqual(queuedFirms(db), []);
  });
});

describe("topUpPreps: a 'no prep' row and the session", () => {
  const BEFORE = "2026-12-01T09:00:00.000Z";
  const world = (): { db: DatabaseSync; id: number; session: number; hash: string } => {
    const db = dbWithHandwerk();
    const id = firm(db, 1);
    return { db, id, session: insert(db, "session", { started_at: NOW, icps: '["Handwerk"]', both_sides: 0, state: "{}" }), hash: prepInputOf(db, id, SOURCES).hash };
  };

  it("asks again, once per session, for a 'no prep' row made before the session began", () => {
    const { db, id, session, hash } = world();
    storePrep(db, id, hash, null, BEFORE);
    topUpPreps(db, NOW, session, ["Handwerk"], SOURCES);
    assert.deepEqual(queuedFirms(db), [id]);

    db.prepare("DELETE FROM job").run();
    storePrep(db, id, hash, null, "2026-12-02T09:00:30.000Z"); // this session's own attempt failed too
    topUpPreps(db, NOW, session, ["Handwerk"], SOURCES);
    assert.deepEqual(queuedFirms(db), []);
  });

  it("leaves the 'no prep' row current outside a session, and a real prep from before the session current inside one", () => {
    const { db, id, session, hash } = world();
    storePrep(db, id, hash, null, BEFORE);
    topUpPreps(db, NOW, 0, ["Handwerk"], SOURCES);
    assert.deepEqual(queuedFirms(db), []);
    storePrep(db, id, hash, OUTPUT, BEFORE);
    topUpPreps(db, NOW, session, ["Handwerk"], SOURCES);
    assert.deepEqual(queuedFirms(db), []);
  });

  it("fails loudly for a session that does not exist", () => {
    const { db } = world();
    assert.throws(() => topUpPreps(db, NOW, 99, ["Handwerk"], SOURCES), /session 99 not found/);
  });
});

describe("standardOpener", () => {
  const scored = (file: string, name: string, score: number): Tip => ({ ...tip(file, name), score });

  it("is the highest-scored tip of openers.md, the first of equals, whatever the other files score", () => {
    const tips = [scored("objections.md", "Objection", 4.8), scored("openers.md", "Low", 2.9), scored("openers.md", "Best", 3.9), scored("openers.md", "Tie", 3.9)];
    assert.equal(standardOpener(tips, null)?.name, "Best");
  });

  it("is null when openers.md has no eligible tip", () => {
    assert.equal(standardOpener([scored("objections.md", "Objection", 4.8)], null), null);
    assert.equal(standardOpener([], null), null);
    assert.equal(standardOpener([scored("objections.md", "Objection", 4.8)], "Objection"), null); // a test names openers.md tips only
  });

  const TIPS = [scored("openers.md", "Low", 2.9), scored("openers.md", "Best", 3.9), scored("objections.md", "Objection", 4.8)];

  it("is the opener under test, even when another scores higher", () => {
    assert.equal(standardOpener(TIPS, "Low")?.name, "Low");
  });

  it("is the best-scored tip when the opener under test is no longer an eligible tip", () => {
    assert.equal(standardOpener(TIPS, "Deleted since")?.name, "Best");
  });

  it("is the best-scored tip when no test is set", () => {
    assert.equal(standardOpener(TIPS, null)?.name, "Best");
  });
});

describe("the opener test setting", () => {
  const TIPS = [tip("openers.md", "Permission opener"), tip("openers.md", "Pattern interrupt"), tip("objections.md", "Zu teuer")];

  it("is unset at first, kept by name, replaced by a second save and gone after a save of null", () => {
    const db = dbWithHandwerk();
    assert.equal(readCurrentOpener(db), null);
    saveCurrentOpener(db, "Permission opener");
    assert.equal(readCurrentOpener(db), "Permission opener");
    saveCurrentOpener(db, "Pattern interrupt");
    assert.equal(readCurrentOpener(db), "Pattern interrupt");
    assert.equal(selectAll(db, "SELECT * FROM setting WHERE key = 'current_opener'").length, 1);
    saveCurrentOpener(db, null);
    assert.equal(readCurrentOpener(db), null);
    assert.equal(selectAll(db, "SELECT * FROM setting WHERE key = 'current_opener'").length, 0);
    saveCurrentOpener(db, null); // stopping a test that is not on is no error
  });

  it("offers the names of the eligible openers.md tips, in file order, and no other file's", () => {
    assert.deepEqual(openerChoices(TIPS), ["Permission opener", "Pattern interrupt"]);
    assert.deepEqual(openerChoices([]), []);
  });

  it("is on only while the tip is still an eligible openers.md tip", () => {
    const db = dbWithHandwerk();
    assert.equal(testedOpener(db, TIPS), null);
    saveCurrentOpener(db, "Pattern interrupt");
    assert.equal(testedOpener(db, TIPS), "Pattern interrupt");
    assert.equal(testedOpener(db, [TIPS[0] as Tip]), null); // its tip was removed from the file
    saveCurrentOpener(db, "Zu teuer");
    assert.equal(testedOpener(db, TIPS), null); // an objections.md tip is no opener
  });

  it("parses the route body: an eligible name or null passes, everything else is a reason", () => {
    const choices = openerChoices(TIPS);
    assert.deepEqual(parseCurrentOpenerBody({ name: "Pattern interrupt" }, choices), { name: "Pattern interrupt" });
    assert.deepEqual(parseCurrentOpenerBody({ name: null }, choices), { name: null });
    assert.equal(parseCurrentOpenerBody({ name: "Unknown opener" }, choices), '"Unknown opener" is not an eligible openers.md tip');
    assert.equal(parseCurrentOpenerBody({ name: "Zu teuer" }, choices), '"Zu teuer" is not an eligible openers.md tip');
    assert.equal(parseCurrentOpenerBody({ name: "pattern interrupt" }, choices), '"pattern interrupt" is not an eligible openers.md tip'); // exact, not folded
    assert.equal(parseCurrentOpenerBody({ name: "" }, choices), '"" is not an eligible openers.md tip');
    for (const raw of [{ name: 3 }, { name: true }, {}, { name: ["Pattern interrupt"] }]) {
      assert.match(parseCurrentOpenerBody(raw, choices) as string, /name must be the name of an openers.md tip, or null/);
    }
  });
});

describe("the ICP section", () => {
  const LIBRARY = [
    "# ICP Library", "", "## ICPs", "", "### ICP Handwerk", "| Field | Value |", "| Pain | Büro nach Feierabend |", "",
    "### ICP Handwerk Sachsen", "anders", "", "### ICP Steuer: DE · Kanzlei", "Steuerbüros", "", "### ICP Leer", "", "## Countries", "", "Germany first.", "",
  ].join("\n");

  it("is the heading with its lines up to the next heading", () => {
    assert.equal(icpSection(LIBRARY, "Handwerk"), "### ICP Handwerk\n| Field | Value |\n| Pain | Büro nach Feierabend |");
  });

  it("accepts a description after the name, and stops at a higher heading so the Countries table is no offer", () => {
    assert.equal(icpSection(LIBRARY, "Steuer"), "### ICP Steuer: DE · Kanzlei\nSteuerbüros");
    assert.equal(icpSection(LIBRARY.replace("### ICP Leer\n", ""), "Steuer"), "### ICP Steuer: DE · Kanzlei\nSteuerbüros"); // still ends at ## Countries
  });

  it("is null for a missing section, a name that is only a prefix, an empty section and a missing library", () => {
    assert.equal(icpSection(LIBRARY, "Pflege"), null);
    assert.equal(icpSection(LIBRARY, "Hand"), null);
    assert.equal(icpSection(LIBRARY, "Leer"), null);
    assert.equal(icpSection(null, "Handwerk"), null);
  });

  it("is read from the file; a missing file is null and any other read error is thrown", () => {
    const dir = mkdtempSync(join(tmpdir(), "powerhour-prep-"));
    try {
      writeFileSync(join(dir, "icp-library.md"), LIBRARY);
      assert.equal(readIcpLibrary(join(dir, "icp-library.md")), LIBRARY);
      assert.equal(readIcpLibrary(join(dir, "missing.md")), null);
      assert.throws(() => readIcpLibrary(dir), /EISDIR|illegal operation/);
    } finally {
      rmSync(dir, { recursive: true });
    }
  });
});

describe("buildPrepInput", () => {
  it("takes the record from the company and the person to ask for, blank cells as null, the tips of the four call files only", () => {
    const db = dbWithHandwerk();
    const id = firm(db, 1, {
      city: "Chemnitz", employees: "12", about_company: "Gegründet 1987; Wartung von Heizungsanlagen", ad_since: "2026-11-02", note: "  ", source_url: "https://example.de/job",
      news_title: "Neue Halle", news_since: "2026-10-01", register_change: "Neuer GF eingetragen", register_change_since: "2026-09-01",
    });
    insert(db, "person", { company_id: id, name: "Anna Weber", salutation: "Frau Dr.", role: "Geschäftsführerin", note: "seit 2019 GF", also_at: "Weber Service GmbH" });
    const tips = ["openers.md", "gatekeeper.md", "objections.md", "cold-calls.md", "pricing.md", "discovery.md"].map((file) => tip(file, `Tip from ${file}`));
    const input = buildPrepInput(db, id, "Handwerk", { tips, library: "### ICP Handwerk\nWir bieten A.", founder: "" });
    assert.deepEqual(input.record, {
      company: "Firma 1", city: "Chemnitz", employees: "12", about_company: "Gegründet 1987; Wartung von Heizungsanlagen", ad_title: "Elektriker (m/w/d)", ad_since: "2026-11-02",
      news_title: "Neue Halle", news_since: "2026-10-01", register_change: "Neuer GF eingetragen", register_change_since: "2026-09-01", note: null,
      person_salutation: "Frau Dr.", person_name: "Anna Weber", person_role: "Geschäftsführerin", person_note: "seit 2019 GF", person_also_at: "Weber Service GmbH",
    });
    assert.equal(input.sourceUrl, "https://example.de/job");
    assert.equal(input.icp, "### ICP Handwerk\nWir bieten A.");
    assert.deepEqual(input.tips.map((entry) => entry.file), ["openers.md", "gatekeeper.md", "objections.md", "cold-calls.md"]);
  });

  it("has no person for a firm without people, and no ICP text when the library or its section is missing", () => {
    const db = dbWithHandwerk();
    const id = firm(db, 1);
    const input = buildPrepInput(db, id, null, SOURCES);
    assert.deepEqual([input.record.person_name, input.record.person_role, input.icp, input.sourceUrl, input.history], [null, null, null, null, []]);
    assert.equal(buildPrepInput(db, id, "Handwerk", { tips: [], library: "### ICP Steuer\nx", founder: "" }).icp, null);
  });

  it("reads the ICP section of the name it is given, and none for no name even when the library has sections", () => {
    const db = dbWithHandwerk();
    const id = firm(db, 1);
    const sources = { tips: [], library: "### ICP Handwerk\nWir bieten A.\n\n### ICP Steuer\nWir bieten B.", founder: "" };
    assert.equal(buildPrepInput(db, id, "Steuer", sources).icp, "### ICP Steuer\nWir bieten B.");
    assert.equal(buildPrepInput(db, id, null, sources).icp, null);
  });

  it("asks for whom pickNext dials first: an own line before the shared switchboard, then the lowest id; dead and hard-archived numbers left out", () => {
    const db = dbWithHandwerk();
    const id = firm(db, 1); // the switchboard has no person
    const dead = insert(db, "person", { company_id: id, name: "Dead Line", role: "Chef" });
    const hard = insert(db, "person", { company_id: id, name: "Hard Archived", role: "Chef" });
    insert(db, "number", { company_id: id, person_id: dead, e164: "+493023125801", kind: "direct", dead: 1 });
    insert(db, "number", { company_id: id, person_id: hard, e164: "+493023125802", kind: "direct", archived: "hard", archived_at: NOW });
    db.prepare("UPDATE number SET dead = 1 WHERE company_id = ? AND person_id IS NULL").run(id);
    const alive = insert(db, "person", { company_id: id, name: "Alive", role: "Büro" });
    insert(db, "number", { company_id: id, person_id: alive, e164: "+493023125803", kind: "direct" });
    assert.equal(buildPrepInput(db, id, null, SOURCES).record.person_name, "Alive");

    db.prepare("UPDATE number SET dead = 0 WHERE company_id = ? AND person_id IS NULL").run(id); // the switchboard works again, but Alive's own line skips it
    assert.equal(buildPrepInput(db, id, null, SOURCES).record.person_name, "Alive");
    db.prepare("UPDATE number SET dead = 1 WHERE person_id = ?").run(alive); // only the switchboard is left: it reaches everyone, the first by id first
    assert.equal(buildPrepInput(db, id, null, SOURCES).record.person_name, "Dead Line");
    assert.throws(() => buildPrepInput(db, 999, null, SOURCES), /company 999 not found/);
  });

  it("lists the last 5 reviewed calls of this firm only, newest first, one line each: summary, gatekeeper said, objections heard", () => {
    const db = dbWithHandwerk();
    const id = firm(db, 1);
    const other = firm(db, 2);
    for (let day = 11; day <= 17; day += 1) {
      const full = day === 17 ? { gatekeeper: { name: null, said: "Frau Weber ist auf der Baustelle" }, objections: [{ said: "kein Bedarf", my_answer: "a" }, { said: "zu teuer", my_answer: "b" }] } : {};
      callTo(db, id, `2026-11-${day}T09:00:00.000Z`, reviewOutput({ summary: `Anruf ${day}`, ...full }));
    }
    callTo(db, id, "2026-11-20T09:00:00.000Z", null); // not reviewed
    callTo(db, other, "2026-11-19T09:00:00.000Z", reviewOutput({ summary: "anderes Unternehmen" }));
    assert.deepEqual(buildPrepInput(db, id, null, SOURCES).history, [
      "Anruf 17 · gatekeeper said: Frau Weber ist auf der Baustelle · objections: kein Bedarf; zu teuer",
      "Anruf 16", "Anruf 15", "Anruf 14", "Anruf 13",
    ]);
  });
});

describe("the ICP a prep is written for: the firm's ICP in the newest session", () => {
  const LIBRARY = "### ICP Handwerk\nWir bieten A.\n\n### ICP Steuer\nWir bieten B.\n";
  const withLibrary: PrepSources = { tips: [], library: LIBRARY, founder: "" };

  it("is null with no session: the prep carries no ICP section", () => {
    const db = dbWithHandwerk();
    const id = firm(db, 1);
    assert.equal(prepInputOf(db, id, withLibrary).input.icp, null);
  });

  it("is the section of the first session ICP that matches the firm", () => {
    const db = dbWithHandwerk();
    icp(db, "Steuer");
    const id = firm(db, 1);
    sessionOver(db, ["Steuer", "Handwerk"]);
    assert.equal(prepInputOf(db, id, withLibrary).input.icp, "### ICP Steuer\nWir bieten B.");
  });

  it("is read from the newest session, an ended one included", () => {
    const db = dbWithHandwerk();
    icp(db, "Steuer");
    const id = firm(db, 1);
    sessionOver(db, ["Steuer"]);
    db.prepare("UPDATE session SET ended_at = ?").run(NOW);
    assert.equal(prepInputOf(db, id, withLibrary).input.icp, "### ICP Steuer\nWir bieten B.");
    sessionOver(db, ["Handwerk"]);
    assert.equal(prepInputOf(db, id, withLibrary).input.icp, "### ICP Handwerk\nWir bieten A.");
  });

  it("is null when no ICP of the session matches the firm, and for an ICP without a section in the library", () => {
    const db = dbWithHandwerk();
    icp(db, "Dresden", { cities: ["Dresden"] });
    const id = firm(db, 1);
    sessionOver(db, ["Dresden"]);
    assert.equal(prepInputOf(db, id, withLibrary).input.icp, null);
    sessionOver(db, ["Handwerk"]);
    assert.equal(prepInputOf(db, id, { tips: [], library: "### ICP Steuer\nx", founder: "" }).input.icp, null);
  });

  it("is the same for the job and the top-up: the job's stored prep is current for the next top-up, and no firm is queued twice", async () => {
    const db = dbWithHandwerk();
    const id = firm(db, 1);
    sessionOver(db, ["Handwerk"]);
    topUpPreps(db, NOW, 1, ["Handwerk"], withLibrary);
    assert.deepEqual(queuedFirms(db), [id]);
    const asked: PrepInput[] = [];
    await runPrepJob(db, id, withLibrary, async (input) => (asked.push(input), OUTPUT), () => NOW);
    assert.equal(asked[0]?.icp, "### ICP Handwerk\nWir bieten A.");
    db.prepare("DELETE FROM job").run();
    topUpPreps(db, NOW, 1, ["Handwerk"], withLibrary);
    assert.deepEqual(queuedFirms(db), []);
  });
});

describe("historyOf", () => {
  function sixCalls(): { db: DatabaseSync; id: number; calls: number[] } {
    const db = dbWithHandwerk();
    const id = firm(db, 1);
    const calls = range(11, 16).map((day) => callTo(db, id, `2026-11-${day}T09:00:00.000Z`, reviewOutput({ summary: `Anruf ${day}` })));
    return { db, id, calls };
  }

  it("with no call to leave out it is the last 5 reviewed calls, as buildPrepInput shows them", () => {
    const { db, id } = sixCalls();
    assert.deepEqual(historyOf(db, id, null), ["Anruf 16", "Anruf 15", "Anruf 14", "Anruf 13", "Anruf 12"]);
    assert.deepEqual(historyOf(db, id, null), buildPrepInput(db, id, null, SOURCES).history);
  });

  it("leaves the named call out and still gives 5 calls when 6 exist", () => {
    const { db, id, calls } = sixCalls();
    assert.deepEqual(historyOf(db, id, calls[4] as number), ["Anruf 16", "Anruf 14", "Anruf 13", "Anruf 12", "Anruf 11"]);
  });

  it("a call that is not this firm's leaves the history as it was", () => {
    const { db, id } = sixCalls();
    assert.deepEqual(historyOf(db, id, 999), historyOf(db, id, null));
  });
});

describe("hasPrepFacts", () => {
  const factsOf = (over: Record<string, SQLInputValue>): boolean => {
    const db = dbWithHandwerk();
    const id = firm(db, 1, { ad_title: null, ...over });
    return hasPrepFacts(selectOne<CompanyRow>(db, "SELECT * FROM company WHERE id = ?", id) as CompanyRow, []);
  };

  it("is true for a firm whose only fact is about_company", () => {
    assert.equal(factsOf({ about_company: "Gegründet 1987; Wartung von Heizungsanlagen" }), true);
  });

  it("is false when about_company is blank and nothing else is known", () => {
    assert.equal(factsOf({ about_company: "   " }), false);
  });
});

describe("prepHash", () => {
  const INPUT: PrepInput = {
    founder: "I sell A.", icp: "### ICP Handwerk\nA", sourceUrl: "https://example.de",
    record: {
      company: "F", city: null, employees: null, about_company: null, ad_title: "Job", ad_since: null, news_title: null, news_since: null, register_change: null,
      register_change_since: null, note: null, person_salutation: null, person_name: null, person_role: null, person_note: null, person_also_at: null,
    },
    history: ["Anruf"], tips: [OPENER],
  };

  it("is the sha256 of the JSON of founder, icp, record, history, the opener under test and the output schema: tips and the source link are not in it", () => {
    const expected = createHash("sha256")
      .update(JSON.stringify({ founder: INPUT.founder, icp: INPUT.icp, record: INPUT.record, history: INPUT.history, tested: null, shape: prepSchema }))
      .digest("hex");
    assert.equal(prepHash(INPUT, null), expected);
    assert.equal(prepHash({ ...INPUT, tips: [], sourceUrl: null }, null), expected);
  });

  it("changes with the founder text, the icp, any record field, the history and the opener under test", () => {
    const hashes = new Set([
      prepHash(INPUT, null),
      prepHash({ ...INPUT, founder: "I sell B." }, null),
      prepHash({ ...INPUT, icp: null }, null),
      prepHash({ ...INPUT, record: { ...INPUT.record, note: "neu" } }, null),
      prepHash({ ...INPUT, history: [] }, null),
      prepHash(INPUT, "Permission opener"),
    ]);
    assert.equal(hashes.size, 6);
  });
});

describe("the opener test in the prep", () => {
  const A = tip("openers.md", "Opener A");
  const B = tip("openers.md", "Opener B");
  const OTHERS = [tip("gatekeeper.md", "Gate"), tip("objections.md", "Objection"), tip("cold-calls.md", "Cold call")];
  const withTips = (...tips: Tip[]): PrepSources => ({ tips, library: null, founder: "" });
  const namesOf = (input: PrepInput): string[] => input.tips.map((entry) => `${entry.file} ${entry.name}`);

  it("gives the model only the tip under test from openers.md, and every tip of the other call files", () => {
    const db = dbWithHandwerk();
    const id = firm(db, 1);
    const sources = withTips(A, B, ...OTHERS);
    assert.deepEqual(namesOf(buildPrepInput(db, id, null, sources)), ["openers.md Opener A", "openers.md Opener B", "gatekeeper.md Gate", "objections.md Objection", "cold-calls.md Cold call"]);
    saveCurrentOpener(db, "Opener B");
    assert.deepEqual(namesOf(buildPrepInput(db, id, null, sources)), ["openers.md Opener B", "gatekeeper.md Gate", "objections.md Objection", "cold-calls.md Cold call"]);
    saveCurrentOpener(db, null);
    assert.equal(buildPrepInput(db, id, null, sources).tips.length, 5);
  });

  it("gives all openers.md tips when the setting names a tip that is no longer there", () => {
    const db = dbWithHandwerk();
    const id = firm(db, 1);
    saveCurrentOpener(db, "Opener Z");
    assert.deepEqual(namesOf(buildPrepInput(db, id, null, withTips(A, B))), ["openers.md Opener A", "openers.md Opener B"]);
  });

  it("hashes differently with the test off, on A and on B, and the same again once it is off", () => {
    const db = dbWithHandwerk();
    const id = firm(db, 1);
    const sources = withTips(A, B);
    const off = prepInputOf(db, id, sources).hash;
    saveCurrentOpener(db, "Opener A");
    const onA = prepInputOf(db, id, sources).hash;
    saveCurrentOpener(db, "Opener B");
    const onB = prepInputOf(db, id, sources).hash;
    assert.equal(new Set([off, onA, onB]).size, 3);
    saveCurrentOpener(db, null);
    assert.equal(prepInputOf(db, id, sources).hash, off);
  });

  it("hashes the same when an openers.md tip is added or rewritten with no test on", () => {
    const db = dbWithHandwerk();
    const id = firm(db, 1);
    assert.equal(prepInputOf(db, id, withTips(A)).hash, prepInputOf(db, id, withTips(A, B, tip("openers.md", "Opener A", "- **How it works:** rewritten"))).hash);
  });

  it("hashes like the test were off when the setting names a tip that is gone", () => {
    const db = dbWithHandwerk();
    const id = firm(db, 1);
    const off = prepInputOf(db, id, withTips(A)).hash;
    saveCurrentOpener(db, "Opener Z");
    assert.equal(prepInputOf(db, id, withTips(A)).hash, off);
  });

  it("makes every stored prep stale when the test is set, changed or cleared: the top-up queues the firm again each time", () => {
    const db = dbWithHandwerk();
    const id = firm(db, 1);
    const sources = withTips(A, B);
    const queuedAfterTopUp = (): number[] => {
      db.prepare("DELETE FROM job").run();
      topUpPreps(db, NOW, 0, ["Handwerk"], sources);
      return queuedFirms(db);
    };
    storePrep(db, id, prepInputOf(db, id, sources).hash, OUTPUT, NOW);
    assert.deepEqual(queuedAfterTopUp(), []);

    saveCurrentOpener(db, "Opener A"); // set
    assert.deepEqual(queuedAfterTopUp(), [id]);
    storePrep(db, id, prepInputOf(db, id, sources).hash, OUTPUT, NOW);
    assert.deepEqual(queuedAfterTopUp(), []);

    saveCurrentOpener(db, "Opener B"); // changed
    assert.deepEqual(queuedAfterTopUp(), [id]);
    storePrep(db, id, prepInputOf(db, id, sources).hash, OUTPUT, NOW);
    assert.deepEqual(queuedAfterTopUp(), []);

    saveCurrentOpener(db, null); // cleared
    assert.deepEqual(queuedAfterTopUp(), [id]);
  });

  it("does not queue the firm again when a tip is added to openers.md with no test on", () => {
    const db = dbWithHandwerk();
    const id = firm(db, 1);
    storePrep(db, id, prepInputOf(db, id, withTips(A)).hash, OUTPUT, NOW);
    topUpPreps(db, NOW, 0, ["Handwerk"], withTips(A, B));
    assert.deepEqual(queuedFirms(db), []);
  });

  it("asks the model with the one tip and stores the prep under the test's hash", async () => {
    const db = dbWithHandwerk();
    const id = firm(db, 1);
    const sources = withTips(A, B, ...OTHERS);
    saveCurrentOpener(db, "Opener A");
    const asked: PrepInput[] = [];
    await runPrepJob(db, id, sources, async (input) => (asked.push(input), OUTPUT), () => NOW);
    assert.deepEqual(asked.map(namesOf), [["openers.md Opener A", "gatekeeper.md Gate", "objections.md Objection", "cold-calls.md Cold call"]]);
    assert.equal(currentPrep(db, id)?.input_hash, prepInputOf(db, id, sources).hash);
    saveCurrentOpener(db, "Opener B");
    assert.notEqual(currentPrep(db, id)?.input_hash, prepInputOf(db, id, sources).hash);
  });
});

describe("the store", () => {
  it("keeps one row per firm: a second store replaces the first, and a failed prep is a row with no output", () => {
    const db = dbWithHandwerk();
    const id = firm(db, 1);
    assert.equal(currentPrep(db, id), undefined);
    storePrep(db, id, "hash-1", OUTPUT, NOW);
    storePrep(db, id, "hash-2", null, "2026-12-03T09:00:00.000Z");
    assert.equal(selectAll(db, "SELECT * FROM prep").length, 1);
    assert.deepEqual({ ...currentPrep(db, id) }, { company_id: id, input_hash: "hash-2", output: null, created_at: "2026-12-03T09:00:00.000Z" });
    storePrep(db, id, "hash-3", OUTPUT, NOW);
    assert.deepEqual(JSON.parse(currentPrep(db, id)?.output ?? "null"), OUTPUT);
  });

  it("queues one prep job per firm at a time, and a new one once the earlier is finished", () => {
    const db = dbWithHandwerk();
    const id = firm(db, 1);
    enqueuePrepJob(db, id, NOW);
    enqueuePrepJob(db, id, NOW);
    assert.equal(queuedFirms(db).length, 1);
    db.prepare("UPDATE job SET status = 'done'").run();
    enqueuePrepJob(db, id, NOW);
    assert.equal(queuedFirms(db).length, 2);
  });
});

describe("runPrepJob", () => {
  const world = (): { db: DatabaseSync; id: number; asks: PrepInput[] } => {
    const db = dbWithHandwerk();
    return { db, id: firm(db, 1), asks: [] };
  };

  it("asks once with the firm's input and stores the answer under the input's hash", async () => {
    const { db, id, asks } = world();
    await runPrepJob(db, id, SOURCES, async (input) => (asks.push(input), OUTPUT), () => NOW);
    assert.deepEqual(asks, [buildPrepInput(db, id, null, SOURCES)]);
    const stored = currentPrep(db, id);
    assert.deepEqual([stored?.input_hash, JSON.parse(stored?.output ?? "null"), stored?.created_at], [prepInputOf(db, id, SOURCES).hash, OUTPUT, NOW]);
  });

  it("retries once when the first answer is refused, and stores the second", async () => {
    const { db, id } = world();
    let asked = 0;
    await runPrepJob(db, id, SOURCES, async () => (asked += 1) === 1 ? Promise.reject(new Error('prep output: "Dresden" is not in company')) : OUTPUT, () => NOW);
    assert.equal(asked, 2);
    assert.deepEqual(JSON.parse(currentPrep(db, id)?.output ?? "null"), OUTPUT);
  });

  it("stores the 'no prep' row after the second refusal, asks exactly twice, and throws the last error for the job to keep", async () => {
    const { db, id } = world();
    let asked = 0;
    await assert.rejects(runPrepJob(db, id, SOURCES, async () => Promise.reject(new Error(`refused ${(asked += 1)}`)), () => NOW), /refused 2/);
    assert.equal(asked, 2);
    const stored = currentPrep(db, id);
    assert.deepEqual([stored?.output, stored?.input_hash, stored?.created_at], [null, prepInputOf(db, id, SOURCES).hash, NOW]);
  });

  it("does not ask again for an input that already has its prep (a rerun after a crash)", async () => {
    const { db, id } = world();
    storePrep(db, id, prepInputOf(db, id, SOURCES).hash, OUTPUT, NOW);
    await runPrepJob(db, id, SOURCES, async () => Promise.reject(new Error("must not be asked")), () => NOW);
  });

  it("asks again over a 'no prep' row of the same input: the job is the session's retry topUpPreps queued", async () => {
    const { db, id } = world();
    storePrep(db, id, prepInputOf(db, id, SOURCES).hash, null, "2026-12-01T09:00:00.000Z");
    await runPrepJob(db, id, SOURCES, async () => OUTPUT, () => NOW);
    assert.deepEqual([JSON.parse(currentPrep(db, id)?.output ?? "null"), currentPrep(db, id)?.created_at], [OUTPUT, NOW]);
  });

  it("fails loudly for a firm that does not exist", async () => {
    await assert.rejects(runPrepJob(dbWithHandwerk(), 42, SOURCES, async () => OUTPUT, () => NOW), /company 42 not found/);
  });
});
