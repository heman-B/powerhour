import { useEffect, useState } from "react";
import type { FormEvent } from "react";
import type { Check, EventTypesAnswer, ImportBody, ImportResult, SessionBody, StartAnswer, ViewState } from "../../shared/types.ts";
import { decodeFile } from "../decode.ts";
import type { DecodedFile } from "../decode.ts";
import { checkHeadset } from "../mic.ts";
import { getJson, readReason, sendJson } from "../http.ts";
import { countFirms } from "../icp.ts";
import { IcpEditor } from "./IcpEditor.tsx";

interface StartProps {
  view: ViewState;
  begin: (body: SessionBody) => Promise<string | null>; // null = started, text = why not
  importCsv: (body: ImportBody) => Promise<ImportResult | string>; // text = the server's reason for refusing
}

interface PickedFile {
  name: string;
  decoded: DecodedFile;
}

const STATUS_TEXT: Record<Check["status"], string> = { ok: "OK", warn: "Warning", fail: "Failed" };

function loadStart(): Promise<StartAnswer> {
  return getJson<StartAnswer>("/api/start");
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function ImportReport({ result }: { result: ImportResult }) {
  return (
    <div className="import-report">
      <p className="import-totals">
        Added {result.added} · Updated {result.updated} · Kept blocked {result.keptBlocked}
      </p>
      {result.missingColumns.length === 0 ? null : (
        <p className="notice">Not in this file: {result.missingColumns.join(", ")}</p>
      )}
      {result.merged.length === 0 ? null : (
        <ul className="import-lines">
          {result.merged.map((line) => (
            <li key={`merged-${line.line}`}>
              Line {line.line} merged into {line.into}
            </li>
          ))}
        </ul>
      )}
      {result.droppedNumbers.length === 0 ? null : (
        <ul className="import-lines">
          {result.droppedNumbers.map((dropped) => (
            <li key={`dropped-${dropped.line}-${dropped.value}`}>
              Line {dropped.line}: number “{dropped.value}” dropped ({dropped.reason})
            </li>
          ))}
        </ul>
      )}
      {result.rejected.length === 0 ? null : (
        <ul className="import-lines import-errors">
          {result.rejected.map((rejected) => (
            <li key={`rejected-${rejected.line}`}>
              Line {rejected.line}: {rejected.reason}
            </li>
          ))}
        </ul>
      )}
      {result.rejectedFile === null ? null : (
        <p className="notice">
          {result.rejected.length} rejected {result.rejected.length === 1 ? "line" : "lines"} saved to {result.rejectedFile}
        </p>
      )}
    </div>
  );
}

interface ImportPanelProps {
  disabled: boolean;
  importCsv: StartProps["importCsv"];
  onImported: () => void;
}

function ImportPanel({ disabled, importCsv, onImported }: ImportPanelProps) {
  const [file, setFile] = useState<PickedFile | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  const [result, setResult] = useState<ImportResult | null>(null);

  const canImport = !disabled && !busy && file !== null;

  async function pickFile(picked: File | undefined): Promise<void> {
    setFile(null);
    setFileError(null);
    setResult(null);
    if (picked === undefined) return;
    try {
      setFile({ name: picked.name, decoded: decodeFile(new Uint8Array(await picked.arrayBuffer())) });
    } catch (error) {
      setFileError(`Could not read ${picked.name}: ${describe(error)}`);
    }
  }

  async function submit(event: FormEvent): Promise<void> {
    event.preventDefault();
    if (!canImport || file === null) return;
    setBusy(true);
    setRefusal(null);
    setResult(null);
    const answer = await importCsv({ csv: file.decoded.text });
    if (typeof answer === "string") {
      setRefusal(answer);
    } else {
      setResult(answer);
      onImported();
    }
    setBusy(false);
  }

  return (
    <form className="import" onSubmit={submit}>
      <div className="import-row">
        <label className="field">
          <span>CSV file</span>
          <input
            type="file"
            accept=".csv,.txt,text/csv"
            disabled={disabled}
            onChange={(event) => void pickFile(event.target.files?.[0])}
          />
        </label>
        <button type="submit" className="key" disabled={!canImport}>
          {busy ? "Importing…" : "Import"}
        </button>
      </div>
      {file === null ? null : (
        <p className="muted">
          {file.name}
          {file.decoded.note === null ? null : ` — ${file.decoded.note}`}
        </p>
      )}
      {fileError === null ? null : (
        <p className="banner" role="alert">
          {fileError}
        </p>
      )}
      {refusal === null ? null : (
        <p className="banner" role="alert">
          {refusal}
        </p>
      )}
      {result === null ? null : <ImportReport result={result} />}
    </form>
  );
}

// The meeting type cal.com books, picked once; the server keeps it in the `setting` table.
function EventTypePicker({ disabled, onChanged }: { disabled: boolean; onChanged: () => void }) {
  const [answer, setAnswer] = useState<EventTypesAnswer | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  async function load(): Promise<void> {
    try {
      setAnswer(await getJson<EventTypesAnswer>("/api/calcom/event-types"));
      setProblem(null);
    } catch (error) {
      setProblem(describe(error));
    }
  }
  useEffect(() => {
    void load();
  }, []);

  async function choose(id: number): Promise<void> {
    try {
      const response = await sendJson("POST", "/api/setting/calcom-event-type", { id });
      if (!response.ok) throw new Error(await readReason(response));
      setAnswer((known) => (known === null ? known : { ...known, selected: id }));
      setProblem(null);
      onChanged();
    } catch (error) {
      setProblem(describe(error));
    }
  }

  return (
    <div className="event-type">
      {problem === null ? null : <p className="notice">cal.com meetings: {problem}</p>}
      {answer === null ? null : (
        <label className="field">
          <span>Meeting type</span>
          <select
            value={answer.selected === null ? "" : String(answer.selected)}
            disabled={disabled}
            onChange={(event) => void choose(Number(event.target.value))}
          >
            {answer.selected === null ? <option value="">Pick an event type…</option> : null}
            {answer.eventTypes.map((eventType) => (
              <option key={eventType.id} value={String(eventType.id)}>
                {eventType.title} ({eventType.lengthInMinutes} min)
              </option>
            ))}
          </select>
        </label>
      )}
    </div>
  );
}

// Enter belongs to a focused text field, select, button or link, and to everything in the ICP editor (its own form
// saves on Enter); anywhere else on this page it starts the session.
function enterIsStart(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return true;
  if (target.closest("button, a, select, textarea, .icp-editor") !== null) return false;
  return !(target instanceof HTMLInputElement && (target.type === "text" || target.type === "file"));
}

export function Start({ view, begin, importCsv }: StartProps) {
  const [start, setStart] = useState<StartAnswer | null>(null);
  const [serverError, setServerError] = useState<string | null>(null);
  const [headset, setHeadset] = useState<Check | null>(null);
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const [bothSides, setBothSides] = useState(false);
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState<string | null>(null);

  function reloadStart(): void {
    setServerError(null);
    loadStart().then(setStart, (error: unknown) => setServerError(describe(error)));
  }

  function refresh(): void {
    setStart(null);
    setHeadset(null);
    reloadStart();
    checkHeadset().then(setHeadset, (error: unknown) =>
      setHeadset({ name: "Headset", status: "fail", text: describe(error) }),
    );
  }
  useEffect(refresh, []);

  const checking = view.screen === "checking";
  const icps = start === null ? [] : start.icps;
  const shown = [...(checking ? view.checks : (start?.checks ?? [])), ...(headset === null ? [] : [headset])];
  const loaded = checking || (start !== null && headset !== null);
  const chosen = icps.filter((entry) => picked.has(entry.name)).map((entry) => entry.name); // list order = rotation order
  const canStart = loaded && !busy && !checking && chosen.length > 0 && shown.every((check) => check.status !== "fail");

  function toggle(name: string): void {
    setPicked((known) => {
      const next = new Set(known);
      if (!next.delete(name)) next.add(name);
      return next;
    });
  }

  async function submit(event?: FormEvent): Promise<void> {
    event?.preventDefault();
    if (!canStart) return;
    setBusy(true);
    setRefused(null);
    const reason = await begin({ icps: chosen, bothSides });
    setRefused(reason);
    setBusy(false);
  }

  // Registered anew every render so the handler always sees the current ticks and checks.
  useEffect(() => {
    function onKeyDown(event: KeyboardEvent): void {
      if (event.key !== "Enter" || event.repeat || event.ctrlKey || event.metaKey || event.altKey) return;
      if (!enterIsStart(event.target)) return;
      event.preventDefault(); // a focused tick must not also submit the form natively
      void submit();
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });

  return (
    <section className="start enter">
      <h1>
        Start<span className="tone-2">, pick who gets called</span>
      </h1>
      <div className="start-grid">
        <div className="start-main">
          <form onSubmit={submit}>
            <fieldset className="icp-list" disabled={checking}>
              <legend className="label">ICPs for this session</legend>
              {start === null ? <p className="muted">Loading the ICPs…</p> : null}
              {start !== null && icps.length === 0 ? <p className="muted">No ICP yet: make one under ICPs.</p> : null}
              {icps.map((entry) => (
                <label key={entry.name} className="tick icp-row">
                  <input type="checkbox" checked={picked.has(entry.name)} onChange={() => toggle(entry.name)} />
                  <span className="icp-name">{entry.name}</span>
                  <span className="icp-ready">
                    {countFirms(entry.firms)} · {entry.ready} ready now
                  </span>
                </label>
              ))}
            </fieldset>
            {start === null || start.unmatched.length === 0 ? null : (
              <details className="icp-unmatched">
                <summary>
                  {start.unmatched.length} {start.unmatched.length === 1 ? "firm matches" : "firms match"} no ICP
                </summary>
                <ul>
                  {start.unmatched.map((firm) => (
                    <li key={firm.id}>
                      {firm.name ?? "No name"}
                      <span>
                        {firm.city ?? "no city"} · {firm.employees === null ? "no size" : `${firm.employees} employees`}
                      </span>
                    </li>
                  ))}
                </ul>
              </details>
            )}
            <label className="tick">
              <input
                type="checkbox"
                checked={bothSides}
                disabled={checking}
                onChange={(event) => setBothSides(event.target.checked)}
              />
              <span>Both-side recording possible today</span>
            </label>
            <div className="start-actions">
              <button type="submit" className="key key-primary" disabled={!canStart}>
                <kbd>Enter</kbd>
                <span>{checking ? "Checking…" : "Start"}</span>
              </button>
              <button type="button" className="link" disabled={checking || busy} onClick={refresh}>
                Check again
              </button>
            </div>
            {refused === null ? null : (
              <p className="banner" role="alert">
                {refused}
              </p>
            )}
          </form>

          <h2>ICPs</h2>
          {start === null ? <p className="muted">Loading the ICPs…</p> : <IcpEditor answer={start} disabled={checking} onChanged={reloadStart} />}

          <h2>Import</h2>
          <ImportPanel disabled={checking} importCsv={importCsv} onImported={reloadStart} />

          <h2>Meetings</h2>
          <EventTypePicker disabled={checking} onChanged={reloadStart} />
        </div>

        <aside className="checks-aside" aria-label="Checks">
          <h2>Checks</h2>
          {serverError === null ? null : (
            <p className="banner" role="alert">
              Could not load the ICPs and checks: {serverError}
            </p>
          )}
          {loaded ? null : <p className="muted">Checking the phone and the microphone…</p>}
          <ul className="checks">
            {shown.map((check) => (
              <li key={check.name} className={`check check-${check.status}`}>
                <span className="check-status">{STATUS_TEXT[check.status]}</span>
                <span className="check-name">{check.name}</span>
                <span className="check-text">{check.text}</span>
              </li>
            ))}
          </ul>
        </aside>
      </div>
    </section>
  );
}
