import { useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import type { Decision, KeyBody, MeetingAnswer, Review as ReviewCard, ReviewAnswer, ReviewBody, ReviewOutput } from "../../shared/types.ts";
import { getJson, readReason, sendJson } from "../http.ts";
import { keyEventLike } from "../keys.ts";
import { TwoTone } from "./Call.tsx";
import {
  DECISION_OPTIONS,
  POLL_MS,
  berlinStamp,
  briefView,
  changeBody,
  conversationsText,
  decisionLabel,
  icpLine,
  inviteSentText,
  meetingBody,
  moveIndex,
  needsPolling,
  noAnswersText,
  pickUpText,
  previewLines,
  replaceReview,
  reviewKeyAction,
  talkTimeText,
  tippedText,
  transcriptView,
} from "../review.ts";

interface ReviewProps {
  sessionId: number | null; // ViewState.reviewSessionId
  onKey: (body: KeyBody) => void;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function cardId(callId: number): string {
  return `review-card-${callId}`;
}

const STATUS_TEXT = { pending: "Waiting for you", approved: "Approved", changed: "Changed" } as const;

function Lines({ title, items }: { title: string; items: readonly string[] }) {
  if (items.length === 0) return null;
  return (
    <div className="block">
      <h3>{title}</h3>
      <ul>
        {items.map((item, position) => (
          <li key={position}>{item}</li>
        ))}
      </ul>
    </div>
  );
}

function AiReview({ ai }: { ai: ReviewOutput }) {
  return (
    <div className="review-ai">
      {ai.gatekeeper === null ? null : (
        <div className="block">
          <h3>Gatekeeper</h3>
          <p>
            {ai.gatekeeper.name === null ? "" : `${ai.gatekeeper.name}: `}
            {ai.gatekeeper.said}
          </p>
        </div>
      )}
      <Lines title="What they care about" items={ai.prospect_cares} />
      {ai.objections.length === 0 ? null : (
        <div className="block">
          <h3>Objections</h3>
          <ul>
            {ai.objections.map((objection, position) => (
              <li key={position}>
                {objection.said}
                <span className="muted"> — my answer: {objection.my_answer}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
      <Lines title="Buying signals" items={ai.signals} />
      <Lines title="Me, done well" items={ai.me_well.map(tippedText)} />
      <Lines title="Me, to fix" items={ai.me_fix.map(tippedText)} />
      <Lines title="Next steps" items={ai.next_steps} />
    </div>
  );
}

function CopyButton({ text }: { text: string }) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");

  async function copy(): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
      setState("copied");
    } catch {
      setState("failed");
    }
  }

  return (
    <button type="button" className="key" onClick={() => void copy()}>
      {state === "copied" ? "Copied" : state === "failed" ? "Copy failed" : "Copy"}
    </button>
  );
}

function TranscriptBlock({ title, lines }: { title: string; lines: readonly string[] }) {
  const [expanded, setExpanded] = useState(false);
  if (lines.length === 0) return null;
  const { shown, hidden } = previewLines(lines, expanded);
  return (
    <div className="block">
      <h3>{title}</h3>
      <ol className="lines">
        {shown.map((line, position) => (
          <li key={position}>{line}</li>
        ))}
      </ol>
      {hidden === 0 && !expanded ? null : (
        <button type="button" className="link" onClick={() => setExpanded(!expanded)}>
          {expanded ? "show less" : `show all (${hidden} more)`}
        </button>
      )}
    </div>
  );
}

function Transcript({ review }: { review: ReviewCard }) {
  if (review.transcripts === null) return null;
  const view = transcriptView(review.transcripts);
  const empty = view.mine.length === 0 && (view.other === null || view.other.length === 0) && view.note.length === 0;
  return (
    <div className="review-transcript">
      {empty ? <p className="muted">No speech was recognised.</p> : null}
      <TranscriptBlock title="My side" lines={view.mine} />
      {view.other === null ? null : <TranscriptBlock title="Other side" lines={view.other} />}
      <TranscriptBlock title="Spoken note" lines={view.note} />
    </div>
  );
}

// The slot is held already; the invite goes out only on this tap. cal.com's refusal comes back with free slots, and nothing is sent until I pick one.
function MeetingArea({ review }: { review: ReviewCard }) {
  const [emailText, setEmailText] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [answer, setAnswer] = useState<MeetingAnswer | null>(null);

  async function send(start: string | null): Promise<void> {
    const body = meetingBody({ emailText, start });
    if (typeof body === "string") {
      setProblem(body);
      return;
    }
    setBusy(true);
    setProblem(null);
    try {
      const response = await sendJson("POST", `/api/meeting/${review.callId}`, body);
      if (response.ok) setAnswer((await response.json()) as MeetingAnswer);
      else setProblem(await readReason(response));
    } catch (error) {
      setProblem(`Could not reach the server: ${describe(error)}`);
    } finally {
      setBusy(false);
    }
  }

  if (answer !== null && "booked" in answer) {
    return (
      <p className="notice">
        Invite sent to {answer.booked.email} for {berlinStamp(answer.booked.start)}.
      </p>
    );
  }
  const sentText = inviteSentText(review.meeting);
  if (sentText !== null) return <p className="notice">{sentText}</p>;
  const refused = answer;
  const askEmail = review.ai === null || review.ai.email === null || refused !== null;
  return (
    <div className="block review-meeting">
      <h3>Meeting</h3>
      {refused === null ? null : (
        <p className="banner" role="alert">
          {refused.refused}
        </p>
      )}
      {problem === null ? null : (
        <p className="banner" role="alert">
          {problem}
        </p>
      )}
      {askEmail ? (
        <label className="field">
          <span>Email for the invite</span>
          <input
            type="email"
            autoComplete="off"
            value={emailText}
            onChange={(event) => {
              setEmailText(event.target.value);
              setProblem(null);
            }}
          />
        </label>
      ) : null}
      <div className="review-actions">
        <button type="button" className="key" disabled={busy} onClick={() => void send(null)}>
          <span>{busy ? "Sending…" : "Send invite"}</span>
        </button>
      </div>
      {refused === null || refused.freeSlots.length === 0 ? null : (
        <div className="block">
          <p className="muted">Free slots (the invite goes out when you pick one):</p>
          <div className="review-actions">
            {refused.freeSlots.map((slot) => (
              <button key={slot} type="button" className="key" disabled={busy} onClick={() => void send(slot)}>
                <span>{berlinStamp(slot)}</span>
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

// The goal is English (mine to read), the opening and the questions are the German words I say, each with the tip behind it.
function BriefBlock({ brief }: { brief: ReviewCard["brief"] }) {
  const view = briefView(brief);
  if (view === null) return null;
  return (
    <div className="block">
      <h3>Meeting prep</h3>
      <p>{view.goal}</p>
      <div className="block">
        <h3>Opening</h3>
        <p className="prep-words">{view.opening.words}</p>
        <span className="prep-tip">tip: {view.opening.tip}</span>
      </div>
      <div className="block">
        <h3>Questions</h3>
        <ol className="lines">
          {view.questions.map((question) => (
            <li key={question.number}>
              <span className="prep-words">
                {question.number}. {question.words}
              </span>
              <span className="prep-tip">tip: {question.tip}</span>
            </li>
          ))}
        </ol>
      </div>
    </div>
  );
}

interface ChangeFormProps {
  initialDecision: Decision;
  onSubmit: (body: ReviewBody) => void;
  onCancel: () => void;
}

function ChangeForm({ initialDecision, onSubmit, onCancel }: ChangeFormProps) {
  const [decision, setDecision] = useState<Decision>(initialDecision);
  const [callbackLocal, setCallbackLocal] = useState("");
  const [reason, setReason] = useState("");
  const [refused, setRefused] = useState<string | null>(null);

  function submit(event: FormEvent): void {
    event.preventDefault();
    const body = changeBody({ decision, callbackLocal, reason });
    if (typeof body === "string") setRefused(body);
    else onSubmit(body);
  }

  return (
    <form
      className="review-change"
      onSubmit={submit}
      onKeyDown={(event) => {
        if (event.key === "Escape") onCancel();
      }}
    >
      <label className="field">
        <span>Decision</span>
        <select
          autoFocus
          value={decision}
          onChange={(event) => {
            setDecision(event.target.value as Decision);
            setRefused(null);
          }}
        >
          {DECISION_OPTIONS.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
      </label>
      {decision === "callback" ? (
        <label className="field">
          <span>Callback time (Berlin)</span>
          <input
            type="datetime-local"
            value={callbackLocal}
            onChange={(event) => {
              setCallbackLocal(event.target.value);
              setRefused(null);
            }}
          />
        </label>
      ) : null}
      <label className="field">
        <span>Reason</span>
        <input
          type="text"
          autoComplete="off"
          value={reason}
          onChange={(event) => {
            setReason(event.target.value);
            setRefused(null);
          }}
        />
      </label>
      <div className="review-actions">
        <button type="submit" className="key key-primary">
          <span>Save change</span>
        </button>
        <button type="button" className="link" onClick={onCancel}>
          Cancel (Esc)
        </button>
        {refused === null ? null : (
          <span className="pause-refused" role="alert">
            {refused}
          </span>
        )}
      </div>
    </form>
  );
}

interface CardProps {
  review: ReviewCard;
  current: boolean;
  busy: boolean;
  error: string | null;
  editing: boolean;
  onSelect: () => void;
  onApprove: () => void;
  onOpenChange: () => void;
  onCancelChange: () => void;
  onChange: (body: ReviewBody) => void;
  onRetry: (jobId: number) => void;
}

export function Card({ review, current, busy, error, editing, onSelect, onApprove, onOpenChange, onCancelChange, onChange, onRetry }: CardProps) {
  const job = review.job;
  const ai = review.ai;
  return (
    <article id={cardId(review.callId)} className={current ? "review-card review-card-current" : "review-card"} onClick={onSelect}>
      <header>
        <TwoTone className="review-who" text={review.who ?? "Unknown caller"} />
        <p className="review-meta">
          {review.e164} · {review.direction === "in" ? "incoming" : "outgoing"} · talk {talkTimeText(review.talkSeconds)}
        </p>
      </header>

      {job === null || job.status === "done" ? null : job.status === "failed" ? (
        <p className="banner" role="alert">
          not processed: {job.error ?? "no reason given"}{" "}
          <button type="button" className="key" onClick={() => onRetry(job.id)}>
            Retry
          </button>
        </p>
      ) : (
        <p className="review-processing">processing…</p>
      )}

      {review.decision === null ? null : (
        <div className="review-decision">
          <span className="chip chip-decision">{decisionLabel(review.decision)}</span>
          {review.status === null ? null : <span className={`chip review-status-${review.status}`}>{STATUS_TEXT[review.status]}</span>}
          <p className="review-reason">{review.reason}</p>
          {review.callbackAt === null ? null : <p className="muted">Call again {berlinStamp(review.callbackAt)}</p>}
          {ai === null || ai.callback_at === null || ai.callback_at === review.callbackAt ? null : (
            <p className="muted">The AI asked for {berlinStamp(ai.callback_at)}; moved into calling hours.</p>
          )}
          {ai === null || ai.meeting_start === null ? null : <p className="muted">Meeting proposed {berlinStamp(ai.meeting_start)}</p>}
        </div>
      )}
      {review.decision === "meeting" ? <MeetingArea review={review} /> : null}
      <BriefBlock brief={review.brief} />

      {review.blocked ? <p className="notice">Do not call — blocked; change to undo</p> : null}
      {review.noteMissing ? <p className="notice">Spoken note missing</p> : null}
      {review.audioPartial ? <p className="notice">Audio partial: part of the recording is missing</p> : null}

      {error === null ? null : (
        <p className="banner" role="alert">
          {error}
        </p>
      )}

      <div className="review-actions">
        <button type="button" className="key key-primary" disabled={busy} onClick={onApprove}>
          <kbd>Enter</kbd>
          <span>Approve</span>
        </button>
        <button type="button" className="key" disabled={busy} onClick={onOpenChange}>
          <kbd>C</kbd>
          <span>Change</span>
        </button>
      </div>
      {editing ? <ChangeForm initialDecision={review.decision ?? "callback"} onSubmit={onChange} onCancel={onCancelChange} /> : null}

      {ai === null ? null : <AiReview ai={ai} />}
      {ai === null || ai.email_draft === null ? null : (
        <div className="block">
          <h3>Email draft (not sent)</h3>
          <pre className="review-draft">{ai.email_draft}</pre>
          <CopyButton text={ai.email_draft} />
        </div>
      )}

      <Transcript review={review} />
    </article>
  );
}

export function Stats({ answer }: { answer: ReviewAnswer }) {
  const { stats } = answer;
  const noAnswers = noAnswersText(answer.noAnswers);
  return (
    <div className="review-stats">
      <p className="review-headline">{conversationsText(stats)}</p>
      <div className="stat-row">
        <p className="stat">
          <span className="stat-num">{stats.dials}</span>
          <span className="label">dials</span>
        </p>
        <p className="stat">
          <span className="stat-num">{pickUpText(stats.pickUpRate)}</span>
          <span className="label">pick-up rate</span>
        </p>
      </div>
      {stats.perIcp.length === 0 ? null : (
        <ul className="review-list">
          {stats.perIcp.map((row) => (
            <li key={row.icp}>{icpLine(row)}</li>
          ))}
        </ul>
      )}
      {stats.pauses.length === 0 ? null : (
        <ul className="review-list">
          {stats.pauses.map((pause) => (
            <li key={pause.at}>
              Paused {berlinStamp(pause.at)}: {pause.reason}
            </li>
          ))}
        </ul>
      )}
      {stats.blocks.length === 0 ? null : (
        <ul className="review-list">
          {stats.blocks.map((block) => (
            <li key={block.callId}>Do not call: {block.company ?? "unknown company"}</li>
          ))}
        </ul>
      )}
      {noAnswers === null ? null : <p className="muted">{noAnswers}</p>}
    </div>
  );
}

function ReviewSession({ sessionId, onKey }: { sessionId: number; onKey: (body: KeyBody) => void }) {
  const [answer, setAnswer] = useState<ReviewAnswer | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [current, setCurrent] = useState(0);
  const [editing, setEditing] = useState<number | null>(null); // the call whose change form is open
  const [busyCall, setBusyCall] = useState<number | null>(null);
  const [cardErrors, setCardErrors] = useState<Readonly<Record<number, string>>>({});
  const changes = useRef(0); // a poll that started before a local change must not overwrite it

  const conversations = answer === null ? [] : answer.conversations;
  const index = Math.min(current, Math.max(conversations.length - 1, 0));
  const polling = answer !== null && needsPolling(answer);

  async function load(): Promise<void> {
    const started = changes.current;
    try {
      const fetched = await getJson<ReviewAnswer>(`/api/review/${sessionId}`);
      if (changes.current !== started) return;
      setAnswer(fetched);
      setLoadError(null);
    } catch (error) {
      setLoadError(describe(error));
    }
  }

  function setCardError(callId: number, text: string | null): void {
    setCardErrors((known) => {
      const { [callId]: _dropped, ...rest } = known;
      return text === null ? rest : { ...rest, [callId]: text };
    });
  }

  // One POST for a card; null = it did not go through and the card shows why.
  async function post(callId: number, path: string, body: unknown): Promise<Response | null> {
    setBusyCall(callId);
    setCardError(callId, null);
    try {
      const response = await sendJson("POST", path, body);
      if (response.ok) return response;
      setCardError(callId, await readReason(response));
    } catch (error) {
      setCardError(callId, `Could not reach the server: ${describe(error)}`);
    } finally {
      setBusyCall(null);
    }
    return null;
  }

  async function decide(callId: number, body: ReviewBody): Promise<void> {
    const response = await post(callId, `/api/review/${callId}`, body);
    if (response === null) return;
    const updated = (await response.json()) as ReviewCard;
    changes.current += 1;
    setAnswer((known) => (known === null ? known : replaceReview(known, updated)));
    if (body.action === "change") setEditing(null);
  }

  async function retry(callId: number, jobId: number): Promise<void> {
    const response = await post(callId, `/api/retry/${jobId}`, {});
    if (response !== null) await load();
  }

  useEffect(() => {
    void load();
  }, [sessionId]);

  useEffect(() => {
    if (!polling) return;
    const timer = setInterval(() => void load(), POLL_MS);
    return () => clearInterval(timer);
  }, [polling, sessionId]);

  // Registered anew every render so the handler always sees the current card and form.
  useEffect(() => {
    function onKeyDown(event: KeyboardEvent): void {
      const action = reviewKeyAction(
        keyEventLike(event),
        { formOpen: editing !== null, index, count: conversations.length },
      );
      if (action === null) return;
      event.preventDefault();
      const card = conversations[index];
      switch (action) {
        case "approve":
          if (card !== undefined && busyCall === null) void decide(card.callId, { action: "approve" });
          return;
        case "change":
          if (card !== undefined && busyCall === null) setEditing(card.callId);
          return;
        case "down":
        case "up": {
          const target = moveIndex(index, conversations.length, action === "down" ? 1 : -1);
          // A button left focused on the old card would take the next Enter.
          if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
          setCurrent(target);
          const next = conversations[target];
          if (next !== undefined) document.getElementById(cardId(next.callId))?.scrollIntoView({ block: "start" });
          return;
        }
        case "next":
          onKey({ key: "next" });
          return;
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });

  return (
    <section className="review enter">
      <h1>
        Review<span className="tone-2">, card by card</span>
      </h1>
      {loadError === null ? null : (
        <p className="banner" role="alert">
          Could not load the review: {loadError}
        </p>
      )}
      {answer === null && loadError === null ? <p className="muted">Loading the review…</p> : null}
      {answer === null ? null : (
        <>
          <Stats answer={answer} />
          <p className="muted review-keys">Enter approve · C change · ↑ ↓ cards · N replay after the last card</p>
          {conversations.length === 0 ? <p className="muted">No conversation this hour.</p> : null}
          {conversations.map((review, position) => (
            <Card
              key={review.callId}
              review={review}
              current={position === index}
              busy={busyCall !== null}
              error={cardErrors[review.callId] ?? null}
              editing={editing === review.callId}
              onSelect={() => setCurrent(position)}
              onApprove={() => void decide(review.callId, { action: "approve" })}
              onOpenChange={() => setEditing(review.callId)}
              onCancelChange={() => setEditing(null)}
              onChange={(body) => void decide(review.callId, body)}
              onRetry={(jobId) => void retry(review.callId, jobId)}
            />
          ))}
          <button type="button" className="key review-replay" onClick={() => onKey({ key: "next" })}>
            <kbd>N</kbd>
            <span>Replay</span>
          </button>
        </>
      )}
    </section>
  );
}

export function Review({ sessionId, onKey }: ReviewProps) {
  if (sessionId === null) {
    return (
      <p className="banner" role="alert">
        The server sent the review screen without a session.
      </p>
    );
  }
  return <ReviewSession sessionId={sessionId} onKey={onKey} />;
}
