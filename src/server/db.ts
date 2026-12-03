import { DatabaseSync, backup } from "node:sqlite";
import { mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";

export const SCHEMA_VERSION = 8;
export const BACKUPS_KEPT = 14;

const SCHEMA = readFileSync(join(import.meta.dirname, "schema.sql"), "utf8");
const BACKUP_FILE = /^\d{4}-\d{2}-\d{2}\.db$/;

// An empty file gets the schema; any other version is refused (no migrations until real data exists).
export function openDb(path: string): DatabaseSync {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path, { enableForeignKeyConstraints: true });
  db.exec("PRAGMA journal_mode = WAL");
  const { user_version } = db.prepare("PRAGMA user_version").get() as { user_version: number };
  if (user_version === 0) {
    db.exec("BEGIN");
    try {
      db.exec(SCHEMA);
      db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  } else if (user_version !== SCHEMA_VERSION) {
    db.close();
    throw new Error(`${path}: schema version ${user_version}, this code needs ${SCHEMA_VERSION}`);
  }
  return db;
}

// day = the Berlin date "YYYY-MM-DD" (the caller owns the time zone); same day twice overwrites.
export async function backupDb(db: DatabaseSync, dir: string, day: string): Promise<void> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error(`backup day must be YYYY-MM-DD, got ${day}`);
  mkdirSync(dir, { recursive: true });
  await backup(db, join(dir, `${day}.db`));
  const old = readdirSync(dir).filter((f) => BACKUP_FILE.test(f)).sort().slice(0, -BACKUPS_KEPT);
  for (const file of old) rmSync(join(dir, file));
}
