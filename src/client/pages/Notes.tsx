import { type FormEvent, useRef, useState } from 'react';
import { type Annotation, type PricedRequest, send, type Session } from '../api';
import { Card } from '../charts';
import { into, plural, when } from '../format';
import { go, useDraft } from '../hooks';
import { Sprockets } from '../Recorder';
import { ContextChannel, TapeAxis, useTape } from '../SessionTape';
import { Problem, RequestLink } from '../ui';

const LIMIT = 2000;
const STARTERS = ['What worked', 'What went wrong', 'Next time'];
const nameOf = (request: PricedRequest) => request.summary ?? `${request.method} ${request.route}`;

type Entry = { note: Annotation; request?: PricedRequest };

/** The logbook: what you made of the run, pinned to the moment it is about. */
export function Notes({
  items,
  requests,
  session,
  base,
  about,
  reload,
  draft,
  setDraft,
  onOutcome,
}: {
  items: Annotation[];
  requests: PricedRequest[];
  session: Session;
  base: string;
  /** The request a new note is about, from the address. */
  about: number | null;
  reload: () => Promise<void>;
  /** Kept by the page, so changing tabs does not lose what was typed. */
  draft: string;
  setDraft: (note: string) => void;
  onOutcome: () => void;
}) {
  const tape = useTape(requests);
  const [pointed, setPointed] = useState<number | null>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const target = requests.find((request) => request.sequence === about);
  const pin = (sequence: number | null) =>
    go(`/sessions/${session.id}/notes${sequence === null ? '' : `/${sequence}`}`, {
      replace: true,
    });
  const byId = new Map(requests.map((request) => [request.id, request]));
  // In the order of the run: notes on the whole session, then along the tape.
  const entries: Entry[] = items
    .toReversed()
    .map((note) => ({ note, request: note.requestId ? byId.get(note.requestId) : undefined }))
    .toSorted(
      (a, b) =>
        (a.request?.sequence ?? 0) - (b.request?.sequence ?? 0) ||
        a.note.createdAt.localeCompare(b.note.createdAt),
    );
  const pins = new Map<number, number>();
  for (const { request } of entries)
    if (request) pins.set(request.sequence, (pins.get(request.sequence) ?? 0) + 1);
  const lit = new Set([pointed ?? target?.sequence].filter((value) => value !== undefined));

  return (
    <div className="notes-page">
      <section className="card pinboard" aria-label="Where your notes are">
        <Sprockets />
        <ContextChannel
          tape={tape}
          lit={lit}
          onPick={(sequence) => {
            pin(sequence);
            field.current?.focus();
          }}
          hint="Click a request to write about it"
        >
          {[...pins].map(([sequence, amount]) => {
            const spot = tape.spots.get(sequence);
            if (!spot) return null;
            const x = spot.left + spot.width / 2;
            return (
              <g key={sequence} className="pin" data-lit={lit.has(sequence) || undefined}>
                <line x1={x} x2={x} y1={18} y2={96} />
                <circle cx={x} cy={10} r={9} />
                <text x={x} y={14} textAnchor="middle">
                  {amount}
                </text>
              </g>
            );
          })}
        </ContextChannel>
        <TapeAxis requests={requests} />
        <Sprockets />
      </section>
      <div className="logbook">
        <div className="stack">
          <Composer
            field={field}
            base={base}
            requests={requests}
            target={target}
            pin={pin}
            note={draft}
            setNote={setDraft}
            reload={reload}
          />
          <Card title="Outcome">
            {session.outcome ? (
              <p>{session.outcome}</p>
            ) : (
              <p className="quiet">
                One line on how it ended. It shows under the session's name and when you compare it
              </p>
            )}
            <button type="button" className="link card-link" onClick={onOutcome}>
              {session.outcome ? 'Change the outcome' : 'Write the outcome'}
            </button>
          </Card>
        </div>
        <Card
          title="Logbook"
          aside={
            entries.length > 0 && <span className="quiet">{plural(entries.length, 'note')}</span>
          }
        >
          {entries.length ? (
            <ol className="log">
              {entries.map(({ note, request }) => (
                <Note
                  key={note.id}
                  item={note}
                  request={request}
                  start={requests[0].startedAt}
                  path={`${base}/annotations/${note.id}`}
                  reload={reload}
                  onPoint={(on) => setPointed(on && request ? request.sequence : null)}
                />
              ))}
            </ol>
          ) : (
            <div className="ruled">
              <p>Nothing written yet</p>
              <p>A line on what to change next time is often enough</p>
            </div>
          )}
          <p className="card-note">
            Notes stay on this computer. Exports and reports leave them out
          </p>
        </Card>
      </div>
    </div>
  );
}

function Composer({
  field,
  base,
  requests,
  target,
  pin,
  note,
  setNote,
  reload,
}: {
  field: React.RefObject<HTMLTextAreaElement | null>;
  base: string;
  requests: PricedRequest[];
  target?: PricedRequest;
  pin: (sequence: number | null) => void;
  note: string;
  setNote: (note: string) => void;
  reload: () => Promise<void>;
}) {
  const [error, setError] = useState<Error>();
  const saving = useRef(false);
  async function add(event: FormEvent) {
    event.preventDefault();
    // State updates arrive too late to stop the second half of a double click.
    if (saving.current || !note.trim()) return;
    saving.current = true;
    try {
      await send('POST', `${base}/annotations`, { note, requestId: target?.id ?? null });
      setNote('');
      setError(undefined);
      if (target) pin(null);
      await reload();
    } catch (reason) {
      setError(reason as Error);
    } finally {
      saving.current = false;
    }
  }
  return (
    <Card title="New note">
      <form className="composer" onSubmit={add}>
        <label>
          About
          <select
            value={target?.sequence ?? ''}
            onChange={(event) => pin(event.target.value ? Number(event.target.value) : null)}
          >
            <option value="">The whole session</option>
            {requests.map((request) => (
              <option key={request.id} value={request.sequence}>
                #{request.sequence} {nameOf(request).slice(0, 80)}
              </option>
            ))}
          </select>
        </label>
        <label htmlFor="note">Note</label>
        <textarea
          ref={field}
          id="note"
          rows={5}
          maxLength={LIMIT}
          placeholder={
            target ? `What happened at #${target.sequence}` : 'What you learned from this run'
          }
          value={note}
          onChange={(event) => setNote(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && (event.ctrlKey || event.metaKey))
              event.currentTarget.form?.requestSubmit();
          }}
        />
        {!note.trim() && (
          <div className="starters">
            {STARTERS.map((text) => (
              <button
                key={text}
                type="button"
                className="tag"
                onClick={() => {
                  setNote(`${text}: `);
                  field.current?.focus();
                }}
              >
                {text}
              </button>
            ))}
          </div>
        )}
        {error && <Problem error={error} />}
        <footer>
          <button type="submit" className="button primary" disabled={!note.trim()}>
            Save note
          </button>
          <span className="quiet">
            {note.length > LIMIT - 200 ? (
              `${LIMIT - note.length} characters left`
            ) : (
              <kbd>{/Mac/.test(navigator.platform) ? '⌘ Enter' : 'Ctrl Enter'}</kbd>
            )}
          </span>
        </footer>
      </form>
    </Card>
  );
}

function Note({
  item,
  request,
  start,
  path,
  reload,
  onPoint,
}: {
  item: Annotation;
  request?: PricedRequest;
  start: string;
  path: string;
  reload: () => Promise<void>;
  onPoint: (on: boolean) => void;
}) {
  const [text, setText] = useDraft(item.id);
  const [asked, setAsked] = useState(false);
  const mode = text !== null ? 'edit' : asked ? 'delete' : 'read';
  const [error, setError] = useState<Error>();
  async function change(method: string, body?: unknown) {
    try {
      await send(method, path, body);
      setError(undefined);
      setText(null);
      onPoint(false);
      await reload();
    } catch (reason) {
      setError(reason as Error);
    }
  }
  return (
    <li onMouseEnter={() => onPoint(true)} onMouseLeave={() => onPoint(false)}>
      <div className="stamp">
        {request ? (
          <>
            <RequestLink sessionId={item.sessionId} sequence={request.sequence} />
            <span>{into(start, request.startedAt)}</span>
          </>
        ) : (
          <span>Whole session</span>
        )}
      </div>
      <div className="entry">
        {request && <p className="quiet">{nameOf(request)}</p>}
        {mode === 'edit' ? (
          <form
            onSubmit={(event) => {
              event.preventDefault();
              void change('PATCH', { note: text });
            }}
          >
            <textarea
              aria-label="Edit note"
              rows={4}
              required
              maxLength={LIMIT}
              value={text ?? ''}
              onChange={(event) => setText(event.target.value)}
              autoFocus
              onFocus={({ currentTarget: box }) =>
                box.setSelectionRange(box.value.length, box.value.length)
              }
            />
            <div className="note-actions">
              <button type="submit" className="button primary">
                Save
              </button>
              <button type="button" className="button" onClick={() => setText(null)}>
                Cancel
              </button>
            </div>
          </form>
        ) : (
          <>
            <p className="words">{item.note}</p>
            <div className="note-actions">
              <span className="quiet">{when(item.createdAt)}</span>
              {mode === 'delete' ? (
                <>
                  <span>Delete this note?</span>
                  <button type="button" className="link" onClick={() => void change('DELETE')}>
                    Delete
                  </button>
                  <button type="button" className="link" onClick={() => setAsked(false)}>
                    Keep
                  </button>
                </>
              ) : (
                <>
                  <button type="button" className="link" onClick={() => setText(item.note)}>
                    Edit note
                  </button>
                  <button type="button" className="link" onClick={() => setAsked(true)}>
                    Delete note
                  </button>
                </>
              )}
            </div>
          </>
        )}
        {error && <Problem error={error} />}
      </div>
    </li>
  );
}
