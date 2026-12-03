import { useEffect, useState } from "react";
import type { ReportAnswer, ReportGroup, ReportPeriod, ReportRankGroup, ReportWeak, ReportWhere, ReportWriteBody } from "../../shared/types.ts";
import { tipLabel } from "../../shared/tip-labels.ts";
import { getJson, sendJson } from "../http.ts";
import { COUNT_LABELS, countCells, flaggedSpam, objectionNote, objectionOrder, openerPicker, setOpener, spamText, toneText, weakTipLabel, weekLabel, writeResult } from "../report.ts";
import type { CountCell } from "../report.ts";

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function postReport(path: string, body: unknown): Promise<Response> {
  return sendJson("POST", path, body);
}

const PERIOD_LABELS: Readonly<Record<ReportPeriod, string>> = { week: "Week", month: "Month", year: "Year" };

// What a write button names; the screen adds the period shown.
type WriteTarget = Omit<ReportWriteBody, "period">;

interface TableProps {
  title: string;
  groups: readonly (ReportGroup | ReportRankGroup)[];
  noneLabel: string;
  write: ReportWriteBody["target"] | null; // a write button per named row; null = none
  written: Readonly<Record<string, string>>;
  onWrite: (body: WriteTarget) => void;
}

function writeKey(body: WriteTarget): string {
  return `${body.target}:${body.name}`;
}

// A number with its share in small grey beside it.
function Count({ cell }: { cell: CountCell }) {
  return (
    <>
      {cell.value}
      {cell.share === null ? null : <small className="share">{cell.share}</small>}
    </>
  );
}

function Table({ title, groups, noneLabel, write, written, onWrite }: TableProps) {
  if (groups.length === 0) return null;
  return (
    <div className="block">
      <h3>{title}</h3>
      <table className="report-table">
        <thead>
          <tr>
            <th scope="col" />
            {COUNT_LABELS.map((label) => (
              <th key={label} scope="col">
                {label}
              </th>
            ))}
            <th scope="col" className="report-write" />
          </tr>
        </thead>
        <tbody>
          {groups.map((group) => {
            const body: WriteTarget | null = write === null || group.name === null ? null : { target: write, name: group.name };
            const unranked = "rank" in group && group.rank === null;
            return (
              <tr key={group.name ?? noneLabel}>
                <th scope="row" className={group.name === null ? "report-none" : unranked ? "report-few" : undefined}>
                  {/* an unranked row keeps the empty rank slot, so every name in a ranked table starts at one edge */}
                  {"rank" in group ? <span className="report-rank">{group.rank}</span> : null}
                  {group.name === null ? noneLabel : write === "opener" ? tipLabel(group.name) : group.name}
                </th>
                {countCells(group).map((cell, position) => (
                  <td key={COUNT_LABELS[position]}>
                    <Count cell={cell} />
                  </td>
                ))}
                {/* every table keeps this column, so the columns line up from table to table */}
                <td className="report-write">
                  {body === null ? null : (
                    <>
                      <span className="muted">{written[writeKey(body)]}</span>
                      <button type="button" className="key" onClick={() => onWrite(body)}>
                        Write result
                      </button>
                    </>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

// A tip heading reads as its name, then what it says: the name carries the row, the rest stays quiet.
function WeakTip({ label }: { label: string }) {
  const cut = label.indexOf(": ");
  if (cut === -1) return <span className="weak-tip">{label}</span>;
  return (
    <>
      <span className="weak-tip">{label.slice(0, cut)}</span>
      <span className="weak-tip-rest">{label.slice(cut + 2)}</span>
    </>
  );
}

function WeakSpots({ weak }: { weak: ReportWeak }) {
  if (weak.spots.length === 0) return null;
  const sourced = weak.weeks.map((week) => week.calls + week.roleplays);
  return (
    <div className="block">
      <h3>Weak spots</h3>
      <table className="report-table report-weak">
        <thead>
          <tr>
            <th scope="col" />
            {weak.weeks.map((week) => (
              <th key={week.from} scope="col">
                {weekLabel(week)}
              </th>
            ))}
            <th scope="col">Total</th>
          </tr>
        </thead>
        <tbody>
          {weak.spots.map((spot) => (
            <tr key={weakTipLabel(spot.tip)}>
              <th scope="row" className={spot.tip === null ? "report-none" : undefined}>
                <WeakTip label={weakTipLabel(spot.tip)} />
              </th>
              {spot.perWeek.map((count, position) => (
                <td key={weak.weeks[position]?.from} className={count === 0 ? "weak-zero" : undefined}>
                  {count}
                </td>
              ))}
              <td className="weak-total">{spot.total}</td>
            </tr>
          ))}
          <tr className="weak-sources">
            <th scope="row">Calls + role-plays</th>
            {sourced.map((count, position) => (
              <td key={weak.weeks[position]?.from}>{count}</td>
            ))}
            <td>{sourced.reduce((sum, count) => sum + count, 0)}</td>
          </tr>
        </tbody>
      </table>
      {weak.gaps.length === 0 ? null : (
        <div className="block weak-gaps">
          <h3>No tip covers these yet</h3>
          <p className="weak-gaps-note">A call transcript that teaches one of these fills the gap.</p>
          <ul className="rows">
            {weak.gaps.map((gap) => (
              <li key={gap}>{gap}</li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

interface ReportViewProps {
  answer: ReportAnswer;
  written: Readonly<Record<string, string>>;
  openerError: string | null;
  onWrite: (body: WriteTarget) => void;
  onPick: (name: string | null) => void;
}

// At least four weeks per firm fact and line: a week holds too few dials per industry, city, size or line to compare.
function Where({ where, written, onWrite }: { where: ReportWhere; written: Readonly<Record<string, string>>; onWrite: (body: WriteTarget) => void }) {
  const empty = where.perIndustry.length === 0;
  return (
    <>
      <div className="block where-head">
        <h3>Where it works</h3>
        <p className="muted">
          {where.from} – {where.to}
          {empty ? " · no dials yet" : ` · ranked by meetings, then conversations per dial; under ${where.minDials} dials not ranked yet`}
        </p>
      </div>
      <Table title="Per industry" groups={where.perIndustry} noneLabel="industry unknown" write={null} written={written} onWrite={onWrite} />
      <Table title="Per city" groups={where.perArea} noneLabel="city unknown" write={null} written={written} onWrite={onWrite} />
      <Table title="Per size (employees)" groups={where.perSize} noneLabel="size unknown" write={null} written={written} onWrite={onWrite} />
      <Table title="Per line dialed" groups={where.perLine} noneLabel="number unknown" write={null} written={written} onWrite={onWrite} />
    </>
  );
}

// Everything on the screen once the numbers are in; Report below only fetches and sends.
export function ReportView({ answer, written, openerError, onWrite, onPick }: ReportViewProps) {
  const picker = openerPicker(answer.opener);
  const flagged = flaggedSpam(answer.spam);
  return (
    <>
      <p className="label report-range">
        {answer.from} – {answer.to}
      </p>
      <div className="stat-row">
        {countCells(answer.total).map((cell, position) => (
          <p key={COUNT_LABELS[position]} className="stat">
            <span className="stat-num">
              <Count cell={cell} />
            </span>
            <span className="label">{COUNT_LABELS[position]}</span>
          </p>
        ))}
      </div>

      <WeakSpots weak={answer.weak} />

      <div className="block">
        <h3>Opener under test</h3>
        {picker.emptyText === null ? (
          <div className="openers">
            {picker.choices.map((choice) => (
              <button key={choice.name} type="button" className={choice.current ? "opener opener-current" : "opener"} onClick={() => onPick(choice.name)}>
                <span>{tipLabel(choice.name)}</span>
                {choice.current ? <small className="opener-tag">testing now</small> : null}
              </button>
            ))}
          </div>
        ) : (
          <p className="muted">{picker.emptyText}</p>
        )}
        {picker.canStop ? (
          <p className="openers-stop">
            <button type="button" className="link" onClick={() => onPick(null)}>
              Stop the test
            </button>
          </p>
        ) : null}
        {openerError === null ? null : (
          <p className="banner" role="alert">
            {openerError}
          </p>
        )}
      </div>

      <Table title="Per ICP" groups={answer.perIcp} noneLabel="no ICP" write="icp" written={written} onWrite={onWrite} />
      <Table title="Per time of day" groups={answer.perDaypart} noneLabel="unknown" write={null} written={written} onWrite={onWrite} />
      <Table title="Per role" groups={answer.perRole} noneLabel="unknown role" write={null} written={written} onWrite={onWrite} />
      <Table title="Per opener" groups={answer.perOpener} noneLabel="no opener stored" write="opener" written={written} onWrite={onWrite} />

      <Where where={answer.where} written={written} onWrite={onWrite} />

      {answer.objections.length === 0 ? null : (
        <div className="block">
          <h3>Objections heard</h3>
          <ul className="rows">
            {objectionOrder(answer.objections).map((objection, position) => (
              <li key={position}>
                <span className="objection-said">{objection.said}</span>
                <span className="muted">{objectionNote(objection)}</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {flagged.length === 0 ? null : (
        <div className="block">
          <h3>Pick-up rate dropped</h3>
          <ul className="rows">
            {flagged.map((day) => (
              <li key={day.date}>{spamText(day)}</li>
            ))}
          </ul>
        </div>
      )}

      {answer.tone.length === 0 ? null : (
        <div className="block">
          <h3>Down-tone per session</h3>
          <p className="muted">last 7 days</p>
          <ul className="rows">
            {answer.tone.map((tone) => (
              <li key={tone.sessionId}>{toneText(tone)}</li>
            ))}
          </ul>
        </div>
      )}
    </>
  );
}

export function Report({ onClose }: { onClose: () => void }) {
  const [answer, setAnswer] = useState<ReportAnswer | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [openerError, setOpenerError] = useState<string | null>(null);
  const [written, setWritten] = useState<Readonly<Record<string, string>>>({});
  const [period, setPeriod] = useState<ReportPeriod>("week");

  async function load(): Promise<void> {
    try {
      setAnswer(await getJson<ReportAnswer>(`/api/report?period=${period}`));
      setLoadError(null);
    } catch (error) {
      setLoadError(describe(error));
    }
  }

  async function pick(name: string | null): Promise<void> {
    const problem = await setOpener(postReport, name);
    setOpenerError(problem);
    if (problem === null) await load();
  }

  async function write(body: WriteTarget): Promise<void> {
    const text = await writeResult(postReport, { ...body, period });
    setWritten((known) => ({ ...known, [writeKey(body)]: text }));
  }

  useEffect(() => {
    setWritten({}); // a note said "written" for the other period's numbers
    void load();
  }, [period]);

  return (
    <section className="report enter">
      <header className="report-head">
        <h1>Report</h1>
        <div className="periods" role="group" aria-label="Period">
          {(Object.keys(PERIOD_LABELS) as ReportPeriod[]).map((choice) => (
            <button key={choice} type="button" className={choice === period ? "period period-current" : "period"} aria-pressed={choice === period} onClick={() => setPeriod(choice)}>
              {PERIOD_LABELS[choice]}
            </button>
          ))}
        </div>
        <button type="button" className="link" onClick={onClose}>
          Back
        </button>
      </header>
      {loadError === null ? null : (
        <p className="banner" role="alert">
          Could not load the report: {loadError}
        </p>
      )}
      {answer === null && loadError === null ? <p className="muted">Loading the report…</p> : null}
      {answer === null ? null : <ReportView answer={answer} written={written} openerError={openerError} onWrite={(body) => void write(body)} onPick={(name) => void pick(name)} />}
    </section>
  );
}
