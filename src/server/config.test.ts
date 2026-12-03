import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { loadConfig } from "./config.ts";

const REAL = join(import.meta.dirname, "..", "..", "powerhour.config.json");
const temp = mkdtempSync(join(tmpdir(), "powerhour-config-"));
after(() => rmSync(temp, { recursive: true }));

function withChange(change: (o: Record<string, unknown>) => void): string {
  const o = JSON.parse(readFileSync(REAL, "utf8")) as Record<string, unknown>;
  change(o);
  const file = join(temp, `c-${Math.random()}.json`);
  writeFileSync(file, JSON.stringify(o));
  return file;
}

describe("config", () => {
  it("the repo's powerhour.config.json loads, relative paths resolved against its folder", () => {
    const config = loadConfig(REAL);
    assert.equal(config.adb, join(import.meta.dirname, "..", "..", ".tools", "platform-tools", "adb.exe"));
    assert.equal(config.models.review, "claude-sonnet-5-5");
    assert.equal(config.speechIn, "edge");
  });

  it("a missing setting refuses, naming it", () => {
    assert.throws(() => loadConfig(withChange((o) => delete o.voice)), /"voice" is missing/);
  });

  it("an unknown setting refuses, naming it (catches typos)", () => {
    assert.throws(() => loadConfig(withChange((o) => (o.vocie = "x"))), /"vocie" is not a known setting/);
  });

  it("an empty path refuses", () => {
    assert.throws(() => loadConfig(withChange((o) => (o.adb = " "))), /"adb" must be a non-empty string/);
  });

  it("speechIn outside edge|whisper refuses", () => {
    assert.throws(() => loadConfig(withChange((o) => (o.speechIn = "azure"))), /"speechIn" must be "edge" or "whisper"/);
  });

  it("a job without a model refuses, naming the job", () => {
    assert.throws(() => loadConfig(withChange((o) => delete (o.models as Record<string, unknown>).worst)), /"models.worst" must be/);
  });

  it("an unknown model job refuses", () => {
    assert.throws(() => loadConfig(withChange((o) => ((o.models as Record<string, unknown>).summary = "x"))), /"models.summary" is not a known job/);
  });

  it("CSV header names are trimmed and lower-cased", () => {
    const config = loadConfig(withChange((o) => ((o.csvColumns as Record<string, unknown>).city = [" Ort ", "City"])));
    assert.deepEqual(config.csvColumns.city, ["ort", "city"]);
  });

  it("a CSV field without header names refuses, naming it", () => {
    assert.throws(() => loadConfig(withChange((o) => ((o.csvColumns as Record<string, unknown>).name = []))), /"csvColumns.name" must be a non-empty list/);
  });

  it("a config without csvColumns.salutation refuses, naming it", () => {
    assert.throws(() => loadConfig(withChange((o) => delete (o.csvColumns as Record<string, unknown>).salutation)), /"csvColumns.salutation" must be a non-empty list of header names/);
  });

  it("a config without csvColumns.about_company refuses, naming it", () => {
    assert.throws(() => loadConfig(withChange((o) => delete (o.csvColumns as Record<string, unknown>).about_company)), /"csvColumns.about_company" must be a non-empty list of header names/);
  });

  it("an unknown CSV field refuses", () => {
    assert.throws(() => loadConfig(withChange((o) => ((o.csvColumns as Record<string, unknown>).fax = ["fax"]))), /"csvColumns.fax" is not a known field/);
  });

  it("one header name for two CSV fields refuses", () => {
    assert.throws(() => loadConfig(withChange((o) => ((o.csvColumns as Record<string, unknown>).role = ["Name"]))), /header "name" is already used by name/);
  });

  it("the repo's config carries a sample carrier id (users set their own SIM's)", () => {
    assert.equal(loadConfig(REAL).callSimCarrierId, 9101);
  });

  it("callSimCarrierId as text refuses, naming the key", () => {
    assert.throws(() => loadConfig(withChange((o) => (o.callSimCarrierId = "9101"))), /"callSimCarrierId" must be a positive integer/);
  });

  it("callSimCarrierId of zero refuses", () => {
    assert.throws(() => loadConfig(withChange((o) => (o.callSimCarrierId = 0))), /"callSimCarrierId" must be a positive integer/);
  });

  it("a negative callSimCarrierId refuses", () => {
    assert.throws(() => loadConfig(withChange((o) => (o.callSimCarrierId = -1))), /"callSimCarrierId" must be a positive integer/);
  });

  it("a fractional callSimCarrierId refuses", () => {
    assert.throws(() => loadConfig(withChange((o) => (o.callSimCarrierId = 91.5))), /"callSimCarrierId" must be a positive integer/);
  });

  it("a missing callSimCarrierId refuses, naming the key", () => {
    assert.throws(() => loadConfig(withChange((o) => delete o.callSimCarrierId)), /"callSimCarrierId" is missing/);
  });

  it("the old callSimIccidEnd key is refused as unknown", () => {
    assert.throws(() => loadConfig(withChange((o) => (o.callSimIccidEnd = "3210"))), /"callSimIccidEnd" is not a known setting/);
  });

  it("an absolute path stays as written", () => {
    const abs = join(temp, "tips");
    assert.equal(loadConfig(withChange((o) => (o.knowledge = abs))).knowledge, abs);
  });

  it("the repo's config names the ICP library", () => {
    assert.equal(basename(loadConfig(REAL).icpLibrary), "icp-library.md");
  });

  it("icpLibrary is required, not empty, and a relative one resolves against the config's folder", () => {
    assert.throws(() => loadConfig(withChange((o) => delete o.icpLibrary)), /"icpLibrary" is missing/);
    assert.throws(() => loadConfig(withChange((o) => (o.icpLibrary = " "))), /"icpLibrary" must be a non-empty string/);
    assert.equal(loadConfig(withChange((o) => (o.icpLibrary = "sales/icp-library.md"))).icpLibrary, join(temp, "sales", "icp-library.md"));
    const abs = join(temp, "icp-library.md");
    assert.equal(loadConfig(withChange((o) => (o.icpLibrary = abs))).icpLibrary, abs);
  });
});
