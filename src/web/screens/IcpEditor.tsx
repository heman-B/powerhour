import { useState } from "react";
import type { FormEvent } from "react";
import type { FilterValue, IcpBody, IcpDeleteBody, IcpOverlap, StartAnswer } from "../../shared/types.ts";
import { readReason, sendJson } from "../http.ts";
import { DIMENSIONS, allPicked, bodyFrom, chooseAll, countFirms, draftFrom, optionsOf, summary, toggleAll, withChoices } from "../icp.ts";
import type { DimensionInfo, IcpDraft, OverlapChoice } from "../icp.ts";

interface IcpEditorProps {
  answer: StartAnswer;
  disabled: boolean;
  onChanged: () => void; // a save or a delete went through: the caller reloads the start answer
}

type LeftOutFirm = StartAnswer["icps"][number]["leftOut"][number];

interface FormState {
  draft: IcpDraft;
  editing: boolean; // true = a stored ICP (PUT, name fixed), false = a new one (POST)
  leftOut: readonly LeftOutFirm[]; // the firms this ICP leaves out when the form opened; the draft holds which of them stay left out
}

// The overlap step: the body that is about to be saved, the firms another ICP also takes, and the pick per firm.
interface OverlapStep {
  body: IcpBody;
  firms: IcpOverlap["firms"];
  choices: ReadonlyMap<number, OverlapChoice>;
}

const CHOICE_LABELS: readonly { choice: OverlapChoice; button: string; radio: string }[] = [
  { choice: "leave", button: "Leave out", radio: "Leave out" },
  { choice: "move", button: "Move here", radio: "Move here" },
  { choice: "both", button: "Keep both", radio: "Keep both" },
];

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function firmLabel(firm: { name: string | null; city: string | null }): string {
  const name = firm.name ?? "(no name)";
  return firm.city === null ? name : `${name} (${firm.city})`;
}

interface ValueGroupProps {
  dimension: DimensionInfo;
  options: readonly FilterValue[];
  picked: ReadonlySet<string>;
  missing: number;
  onPick: (picked: Set<string>) => void;
}

function ValueGroup({ dimension, options, picked, missing, onPick }: ValueGroupProps) {
  function toggle(value: string): void {
    const next = new Set(picked);
    if (!next.delete(value)) next.add(value);
    onPick(next);
  }
  return (
    <fieldset className="icp-group">
      <legend>{dimension.heading}</legend>
      {options.length === 0 ? (
        <p className="muted icp-none">none in the data yet</p>
      ) : (
        <>
          <button type="button" className="link icp-toggle" onClick={() => onPick(toggleAll(options, picked))}>
            {allPicked(options, picked) ? "None" : "All"}
          </button>
          <ul className="icp-values">
            {options.map((option) => (
              <li key={option.value} className="icp-value">
                <label className="tick">
                  <input type="checkbox" checked={picked.has(option.value)} onChange={() => toggle(option.value)} />
                  <span>
                    {option.value} ({option.firms})
                  </span>
                </label>
              </li>
            ))}
          </ul>
        </>
      )}
      {missing > 0 && options.length > 0 ? (
        <p className="muted icp-missing">
          {countFirms(missing)} without {dimension.without}
        </p>
      ) : null}
    </fieldset>
  );
}

interface LeftOutGroupProps {
  firms: readonly LeftOutFirm[];
  excluded: ReadonlySet<number>;
  onChange: (excluded: Set<number>) => void;
}

// Ticked = still left out; unticking puts the firm back into this ICP.
function LeftOutGroup({ firms, excluded, onChange }: LeftOutGroupProps) {
  function toggle(id: number): void {
    const next = new Set(excluded);
    if (!next.delete(id)) next.add(id);
    onChange(next);
  }
  return (
    <fieldset className="icp-group icp-left-out-group">
      <legend>Left out of this ICP</legend>
      <ul className="icp-values">
        {firms.map((firm) => (
          <li key={firm.id} className="icp-value">
            <label className="tick">
              <input type="checkbox" checked={excluded.has(firm.id)} onChange={() => toggle(firm.id)} />
              <span>{firmLabel(firm)}</span>
            </label>
          </li>
        ))}
      </ul>
    </fieldset>
  );
}

interface OverlapPanelProps {
  step: OverlapStep;
  onChoices: (choices: ReadonlyMap<number, OverlapChoice>) => void;
  onSave: () => void;
  onBack: () => void;
}

function OverlapPanel({ step, onChoices, onSave, onBack }: OverlapPanelProps) {
  function choose(id: number, choice: OverlapChoice): void {
    onChoices(new Map(step.choices).set(id, choice));
  }
  return (
    <section className="icp-overlap">
      <h3 className="icp-overlap-title">{countFirms(step.firms.length)} already in another ICP</h3>
      <p className="icp-overlap-note">Leave out: this ICP skips the firm. Move here: the other ICP gives it up. Keep both: in both, still called once.</p>
      <div className="icp-overlap-all">
        <span>All:</span>
        {CHOICE_LABELS.map((label) => (
          <button key={label.choice} type="button" className="link" onClick={() => onChoices(chooseAll(step.firms, label.choice))}>
            {label.button}
          </button>
        ))}
      </div>
      <ul className="icp-overlap-list">
        {step.firms.map((firm) => (
          <li key={firm.id} className="icp-overlap-firm">
            <span className="icp-overlap-name">{firm.name ?? "(no name)"}</span>
            {firm.city === null ? null : <span className="icp-overlap-city">{firm.city}</span>}
            <span className="icp-overlap-icps">in {firm.icps.join(", ")}</span>
            <span className="icp-overlap-choices">
              {CHOICE_LABELS.map((label) => (
                <label key={label.choice} className="tick">
                  <input
                    type="radio"
                    name={`overlap-${firm.id}`}
                    checked={step.choices.get(firm.id) === label.choice}
                    onChange={() => choose(firm.id, label.choice)}
                  />
                  <span>{label.radio}</span>
                </label>
              ))}
            </span>
          </li>
        ))}
      </ul>
      <div className="icp-overlap-actions">
        <button type="button" className="key" onClick={onSave}>
          Save
        </button>
        <button type="button" className="link" onClick={onBack}>
          Back
        </button>
      </div>
    </section>
  );
}

export function IcpEditor({ answer, disabled, onChanged }: IcpEditorProps) {
  const [form, setForm] = useState<FormState | null>(null);
  const [overlap, setOverlap] = useState<OverlapStep | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  const noIcp = answer.icps.length === 0;
  // With no ICP stored the editor opens on a new form; typing moves it into `form`.
  const shown: FormState | null = form ?? (noIcp ? { draft: draftFrom(null), editing: false, leftOut: [] } : null);

  function change(draft: IcpDraft): void {
    if (shown !== null) setForm({ ...shown, draft });
  }

  function open(next: FormState | null): void {
    setProblem(null);
    setOverlap(null);
    setForm(next);
  }

  // Accepted: the parsed answer. Refused: null, and the server's reason (or the network error) shows under the form.
  async function send<T>(
    method: "POST" | "PUT" | "DELETE",
    path: "/api/icp" | "/api/icp/overlap",
    body: IcpBody | IcpDeleteBody,
    read: (response: Response) => Promise<T>,
  ): Promise<{ value: T } | null> {
    setBusy(true);
    setProblem(null);
    try {
      const response = await sendJson(method, path, body);
      if (response.ok) return { value: await read(response) };
      setProblem(await readReason(response));
    } catch (error) {
      setProblem(`Could not reach the server: ${describe(error)}`);
    } finally {
      setBusy(false);
    }
    return null;
  }

  async function write(method: "POST" | "PUT" | "DELETE", body: IcpBody | IcpDeleteBody): Promise<void> {
    if ((await send(method, "/api/icp", body, async () => undefined)) !== null) {
      open(null);
      onChanged();
    }
  }

  // Every save asks for the overlap first (nothing is written); an empty overlap saves at once.
  async function save(event: FormEvent): Promise<void> {
    event.preventDefault();
    if (shown === null || busy) return;
    const body = bodyFrom(shown.draft, answer.values);
    if (typeof body === "string") {
      setProblem(body);
      return;
    }
    const checked = await send("POST", "/api/icp/overlap", body, async (response) => (await response.json()) as IcpOverlap);
    if (checked === null) return;
    if (checked.value.firms.length === 0) await write(shown.editing ? "PUT" : "POST", body);
    else setOverlap({ body, firms: checked.value.firms, choices: new Map() });
  }

  async function saveWithChoices(): Promise<void> {
    if (shown === null || overlap === null || busy) return;
    const body = withChoices(overlap.body, overlap.firms, overlap.choices);
    if (typeof body === "string") {
      setProblem(body);
      return;
    }
    await write(shown.editing ? "PUT" : "POST", body);
  }

  async function remove(name: string): Promise<void> {
    if (!window.confirm(`Delete the ICP "${name}"?`)) return;
    await write("DELETE", { name });
  }

  return (
    <div className="icp-editor">
      <fieldset className="icp-fieldset" disabled={disabled || busy}>
        <ul className="icp-entries">
          {answer.icps.map((entry) => (
            <li key={entry.name} className="icp-entry">
              <span className="icp-entry-name">{entry.name}</span>
              <span className="icp-summary">{summary(entry.filter)}</span>
              <span className="icp-counts">
                {countFirms(entry.firms)} · {entry.ready} ready now
              </span>
              {entry.unknownSize > 0 ? <span className="icp-unknown">{countFirms(entry.unknownSize)} without a size</span> : null}
              {entry.leftOut.length > 0 ? <span className="icp-left-out">{countFirms(entry.leftOut.length)} left out</span> : null}
              <span className="icp-entry-actions">
                <button type="button" className="link" onClick={() => open({ draft: draftFrom(entry), editing: true, leftOut: entry.leftOut })}>
                  Edit
                </button>
                <button type="button" className="link" onClick={() => void remove(entry.name)}>
                  Delete
                </button>
              </span>
            </li>
          ))}
        </ul>
        {shown === null ? (
          <button type="button" className="link icp-new" onClick={() => open({ draft: draftFrom(null), editing: false, leftOut: [] })}>
            New ICP
          </button>
        ) : (
          <form className="icp-form" onSubmit={(event) => void save(event)}>
            <fieldset className="icp-form-fields" disabled={overlap !== null}>
              <h3 className="icp-form-title">{shown.editing ? `Edit ${shown.draft.name}` : "New ICP"}</h3>
              <label className="field">
                <span>Name</span>
                <input
                  type="text"
                  value={shown.draft.name}
                  readOnly={shown.editing}
                  onChange={(event) => change({ ...shown.draft, name: event.target.value })}
                />
              </label>
              <div className="icp-employees">
                <label className="field">
                  <span>Employees from</span>
                  <input
                    type="number"
                    min={0}
                    step={1}
                    value={shown.draft.employeesMin}
                    onChange={(event) => change({ ...shown.draft, employeesMin: event.target.value })}
                  />
                </label>
                <label className="field">
                  <span>to</span>
                  <input
                    type="number"
                    min={0}
                    step={1}
                    value={shown.draft.employeesMax}
                    onChange={(event) => change({ ...shown.draft, employeesMax: event.target.value })}
                  />
                </label>
              </div>
              {DIMENSIONS.map((dimension) => (
                <ValueGroup
                  key={dimension.key}
                  dimension={dimension}
                  options={optionsOf(answer.values[dimension.key], shown.draft[dimension.key])}
                  picked={shown.draft[dimension.key]}
                  missing={answer.values.missing[dimension.one]}
                  onPick={(picked) => change({ ...shown.draft, [dimension.key]: picked })}
                />
              ))}
              {shown.editing && shown.leftOut.length > 0 ? (
                <LeftOutGroup firms={shown.leftOut} excluded={shown.draft.excluded} onChange={(excluded) => change({ ...shown.draft, excluded })} />
              ) : null}
              <div className="icp-form-actions">
                <button type="submit" className="key">
                  {busy ? "Saving…" : "Save"}
                </button>
                {noIcp ? null : (
                  <button type="button" className="link" onClick={() => open(null)}>
                    Cancel
                  </button>
                )}
              </div>
            </fieldset>
          </form>
        )}
        {overlap === null ? null : (
          <OverlapPanel
            step={overlap}
            onChoices={(choices) => setOverlap({ ...overlap, choices })}
            onSave={() => void saveWithChoices()}
            onBack={() => {
              setProblem(null);
              setOverlap(null);
            }}
          />
        )}
        {problem === null ? null : (
          <p className="banner icp-problem" role="alert">
            {problem}
          </p>
        )}
      </fieldset>
    </div>
  );
}
