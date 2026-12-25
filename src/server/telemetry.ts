import type { Recorder } from './proxy.js';

/**
 * The Claude desktop app sends its sessions straight to Anthropic, whatever address its settings
 * name. It does follow the telemetry settings of Claude Code, which can report each request and
 * answer in full. This turns those reports, OTLP log records as JSON, into recordings.
 */

type Fields = Record<string, unknown>;
type Pending = {
  id: string;
  at: number;
  source: string;
  clock: { now: number };
  shortened: boolean;
  record: ReturnType<Recorder['start']>;
};
type State = {
  /** Reports are sent again when an acknowledgement is lost. */
  seen: Set<string>;
  pending: Pending[];
  timings: Array<{ source: string; requestId: string; firstMs: number | null }>;
};

const DESKTOP = 'claude-code-desktop';
const UNANSWERED_MS = 15 * 60_000;
const text = (value: unknown) => (typeof value === 'string' ? value : '');

const list = (value: unknown): Fields[] => (Array.isArray(value) ? (value as Fields[]) : []);
/** `[{ key, value: { stringValue } }]` as a plain object. */
function attributes(value: unknown): Fields {
  return Object.fromEntries(
    list(value).map(({ key, value: held }) => [key, Object.values((held ?? {}) as Fields)[0]]),
  );
}

export function desktopEvents(report: unknown): Fields[] {
  return list((report as Fields | null)?.resourceLogs)
    .filter(
      ({ resource }) =>
        attributes((resource as Fields | undefined)?.attributes)['service.name'] === DESKTOP,
    )
    .flatMap(({ scopeLogs }) => list(scopeLogs))
    .flatMap(({ logRecords }) => list(logRecords))
    .map((record) => attributes(record.attributes));
}

export class TelemetryReader {
  private readonly states = new Map<Recorder, State>();

  /** `recorderFor` starts a recording only when `create` is set, and returns null while paused. */
  constructor(
    private readonly recorderFor: (sessionId: string, create: boolean) => Recorder | null,
  ) {}

  read(report: unknown): void {
    for (const event of desktopEvents(report)) this.event(event);
  }

  private event(event: Fields): void {
    const name = text(event['event.name']);
    const session = text(event['session.id']);
    if (!session || !/^api_(request|response|error)/.test(name)) return;
    const starts = name === 'api_request_body';
    const recorder = this.recorderFor(session, starts);
    if (!recorder) return;
    let state = this.states.get(recorder);
    if (!state) this.states.set(recorder, (state = { seen: new Set(), pending: [], timings: [] }));
    const at = Date.parse(text(event['event.timestamp'])) || Date.now();
    const id = text(event.request_body_id);
    const source = `${text(event.query_source)} ${text(event.model)}`;

    if (starts) {
      if (state.seen.has(id)) return;
      state.seen.add(id);
      const clock = { now: at };
      const record = recorder.start('POST', '/v1/messages', undefined, null, () => clock.now);
      record.request.push(Buffer.from(text(event.body)));
      record.requestDone();
      const shortened = String(event.body_truncated) === 'true';
      state.pending.push({ id, at, source, clock, record, shortened });
      return;
    }
    if (name === 'api_request') {
      if (text(event.request_status) === 'cancelled')
        return this.settle(state, this.like(state, source), at, 'interrupted', 'It was cancelled.');
      const firstMs = Number.isFinite(Number(event.ttft_ms)) ? Number(event.ttft_ms) : null;
      state.timings.push({ source, requestId: text(event.request_id), firstMs });
      return;
    }
    if (name === 'api_response_body') {
      const pending = state.pending.find((item) => item.id === id);
      if (!pending) return;
      const requestId = text(event.request_id);
      const index = state.timings.findIndex((item) =>
        requestId && item.requestId ? item.requestId === requestId : item.source === source,
      );
      const [timing] = index < 0 ? [] : state.timings.splice(index, 1);
      const { clock, record } = pending;
      if (timing && timing.firstMs !== null) {
        clock.now = Math.min(pending.at + timing.firstMs, at);
        record.firstByte();
      }
      this.answer(pending, 200, text(event.body));
      const shortened = String(event.body_truncated) === 'true' || pending.shortened;
      return this.settle(state, pending, at, 'completed', shortened ? SHORTENED : null);
    }
    if (name === 'api_error') {
      const pending = this.like(state, source);
      if (!pending) return;
      const message = text(event.error) || 'The request failed';
      const status = Number(event.status_code);
      if (status) this.answer(pending, status, JSON.stringify({ error: { message } }));
      this.settle(state, pending, at, 'failed', status ? null : message);
    }
  }

  /** Errors do not name their request, so this takes the latest one of the same kind. */
  private like(state: State, source: string): Pending | undefined {
    return state.pending.findLast((item) => item.source === source);
  }

  private answer({ record }: Pending, statusCode: number, body: string): void {
    record.headers({ statusCode, headers: { 'content-type': 'application/json' } }, false);
    record.response.push(Buffer.from(body));
  }

  private settle(
    state: State,
    pending: Pending | undefined,
    at: number,
    lifecycle: 'completed' | 'failed' | 'interrupted',
    problem: string | null,
  ): void {
    if (!pending) return;
    state.pending.splice(state.pending.indexOf(pending), 1);
    pending.clock.now = Math.max(at, pending.at);
    pending.record.end(lifecycle, problem);
  }

  /** Gives up on answers that never came, and forgets recordings that have ended. */
  sweep(isOpen: (recorder: Recorder) => boolean): void {
    for (const [recorder, state] of this.states) {
      for (const pending of state.pending.filter(({ at }) => Date.now() - at > UNANSWERED_MS))
        this.settle(state, pending, pending.at, 'interrupted', 'Claude reported no answer.');
      if (!isOpen(recorder)) this.states.delete(recorder);
    }
  }
}

const SHORTENED = 'Claude shortened this request or its answer before reporting it.';
