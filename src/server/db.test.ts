import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BACKUPS_KEPT, SCHEMA_VERSION, backupDb, openDb } from "./db.ts";

const TABLES = ["call", "callback", "company", "icp", "job", "number", "pause", "person", "prep", "review", "roleplay", "session", "setting"];
const temp = mkdtempSync(join(tmpdir(), "powerhour-db-"));
after(() => rmSync(temp, { recursive: true }));

function addCompany(db: DatabaseSync, name = "Muster GmbH"): number {
  const row = db
    .prepare("INSERT INTO company (name, city, import_order) VALUES (?, 'Chemnitz', 1) RETURNING id")
    .get(name) as { id: number };
  return row.id;
}

const count = (db: DatabaseSync) => (db.prepare("SELECT count(*) AS n FROM company").get() as { n: number }).n;

describe("db", () => {
  it("creates every table on an empty file and sets version 1", () => {
    const db = openDb(":memory:");
    const names = (db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name").all() as { name: string }[]).map((r) => r.name);
    assert.deepEqual(names, TABLES);
    assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, SCHEMA_VERSION);
    assert.equal(SCHEMA_VERSION, 8);
  });

  it("reopening a file keeps its rows (schema runs once)", () => {
    const path = join(temp, "keep", "powerhour.db");
    const first = openDb(path);
    addCompany(first);
    first.close();
    const again = openDb(path);
    assert.equal(count(again), 1);
    again.close();
  });

  it("refuses a file with another schema version", () => {
    const path = join(temp, "old.db");
    const raw = new DatabaseSync(path);
    raw.exec("PRAGMA user_version = 7");
    raw.close();
    assert.throws(() => openDb(path), /schema version 7, this code needs 8/);
  });

  it("enforces foreign keys", () => {
    const db = openDb(":memory:");
    assert.throws(() => db.prepare("INSERT INTO person (company_id, name) VALUES (999, 'X')").run(), /FOREIGN KEY/);
  });

  it("rejects a call result outside the list", () => {
    const db = openDb(":memory:");
    assert.throws(
      () => db.prepare("INSERT INTO call (e164, direction, started_at, result) VALUES ('+493023125010', 'out', '2026-12-01T08:00:00Z', 'maybe')").run(),
      /CHECK/,
    );
  });

  it("a stored register_id cannot exist twice, while many companies may have none", () => {
    const db = openDb(":memory:");
    addCompany(db, "A");
    addCompany(db, "B");
    db.prepare("UPDATE company SET register_id = 'HRB 1' WHERE name = 'A'").run();
    assert.throws(() => db.prepare("UPDATE company SET register_id = 'HRB 1' WHERE name = 'B'").run(), /UNIQUE/);
  });

  it("a job belongs to exactly one call or one session", () => {
    const db = openDb(":memory:");
    assert.throws(() => db.prepare("INSERT INTO job (kind) VALUES ('fix')").run(), /CHECK/);
  });

  it("backup writes a readable copy and keeps the newest 14", async () => {
    const dir = join(temp, "backup");
    const db = openDb(join(temp, "live.db"));
    addCompany(db);
    await backupDb(db, dir, "2026-11-01");
    for (let day = 2; day <= 15; day++) writeFileSync(join(dir, `2026-11-${String(day).padStart(2, "0")}.db`), "");
    writeFileSync(join(dir, "notes.txt"), "not a backup");
    await backupDb(db, dir, "2026-11-16");
    const left = readdirSync(dir).filter((f) => f.endsWith(".db")).sort();
    assert.equal(BACKUPS_KEPT, 14);
    assert.equal(left.length, 14);
    assert.equal(left[0], "2026-11-03.db");
    assert.ok(readdirSync(dir).includes("notes.txt"));
    const copy = new DatabaseSync(join(dir, "2026-11-16.db"));
    assert.equal(count(copy), 1);
    copy.close();
    db.close();
  });

  it("backup refuses a day that is not YYYY-MM-DD", async () => {
    await assert.rejects(backupDb(openDb(":memory:"), join(temp, "x"), "1.12.2026"), /YYYY-MM-DD/);
  });
});
