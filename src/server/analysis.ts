import { createHash } from 'node:crypto';
import type { Diagnostic, Request, ToolCall } from '../shared/contracts.js';
import {
  parseRequest,
  parseResponse,
  type Part,
  type RequestView,
  type ResponseView,
} from '../shared/conversation.js';

const LARGE_RESULT = 20 * 1024;
const SLOW_MS = 5000;
const GROWTH_BYTES = 8 * 1024;
const REPEATS = 3;
const PREVIEW = 4000;

const kib = (bytes: number) => `${(bytes / 1024).toFixed(1)} KiB`;
const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? '' : 's'}`;
const evidence = (items: string[]) =>
  items.length > 12 ? [...items.slice(0, 12), `and ${items.length - 12} more`] : items;

/** Rules that need only request metadata, so they work in every capture mode. */
export function diagnose(requests: Request[]): Diagnostic[] {
  if (!requests.length) return [];
  const findings: Diagnostic[] = [];
  const sessionId = requests[0].sessionId;
  const add = (finding: Omit<Diagnostic, 'id' | 'sessionId'>) =>
    findings.push({ id: `diag_${findings.length}`, sessionId, ...finding });

  const groups = new Map<string, Request[]>();
  for (const request of requests) {
    if (request.lifecycle !== 'failed' && (request.statusCode ?? 0) < 400) continue;
    const key = `${request.model}|${request.route}|${request.statusCode}`;
    groups.set(key, [...(groups.get(key) ?? []), request]);
  }
  for (const group of groups.values()) {
    if (group.length < REPEATS) continue;
    const status = group[0].statusCode;
    add({
      requestId: group.at(-1)!.id,
      ruleId: 'repeated-request-failure/v1',
      severity: 'critical',
      title: `${group.length} requests failed the same way`,
      explanation: `${group.length} similar requests to ${group[0].route} ${status ? `returned ${status}` : 'got no response'}. This may be a client retrying.`,
      evidence: evidence(group.map((r) => `#${r.sequence} · ${r.statusCode ?? 'no status'}`)),
      limitation: 'Routed traffic cannot prove why a client sent a request again.',
    });
  }

  const slow = requests.filter((r) => r.firstContentMs !== null && r.firstContentMs > SLOW_MS);
  if (slow.length) {
    const worst = slow.reduce((a, b) => (b.firstContentMs! > a.firstContentMs! ? b : a));
    add({
      requestId: worst.id,
      ruleId: 'slow-first-content/v1',
      severity: 'info',
      title: `${plural(slow.length, 'slow response')}`,
      explanation: `The slowest took ${(worst.firstContentMs! / 1000).toFixed(1)} s to send its first byte. The threshold is ${SLOW_MS / 1000} s.`,
      evidence: evidence(
        slow.map((r) => `#${r.sequence} · ${(r.firstContentMs! / 1000).toFixed(1)} s`),
      ),
      limitation: 'Includes network time and provider queueing, not only model time.',
    });
  }

  const silent = requests.filter(
    (r) => r.lifecycle === 'completed' && r.usage === null && r.protocol !== 'unknown',
  );
  if (silent.length)
    add({
      requestId: silent[0].id,
      ruleId: 'missing-usage/v1',
      severity: 'info',
      title: `Token counts missing on ${plural(silent.length, 'request')}`,
      explanation:
        'The provider did not report usage, so token and cost totals leave these requests out. OpenAI-compatible streams only report usage when the client asks for it.',
      evidence: evidence(silent.map((r) => `#${r.sequence}`)),
      limitation: 'A missing counter means unknown, not zero.',
    });

  const partial = requests.filter((r) => !r.captureComplete);
  if (partial.length)
    add({
      requestId: partial[0].id,
      ruleId: 'incomplete-capture/v1',
      severity: 'warning',
      title: `${plural(partial.length, 'request')} captured only in part`,
      explanation: 'Some of the exchange is missing from the record. Forwarding was not affected.',
      evidence: evidence(
        partial.map((r) => `#${r.sequence} · ${r.captureWarning ?? 'reason not recorded'}`),
      ),
      limitation: 'Comparisons that involve these requests may be incomplete.',
    });
  return findings;
}

const digest = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 32);

type TrackedCall = ToolCall & { fingerprint: string; sequence: number };

/** The tracker lives as long as a recording, so it must never hold on to a request's bodies. */
type RequestRef = Pick<Request, 'id' | 'sequence'>;

/** Copies the start of a text. A plain slice would keep the whole original in memory. */
const preview = (text: string) => Buffer.from(text.slice(0, PREVIEW)).toString();

/**
 * Follows one session's content request by request. Clients resend the whole conversation every
 * time, so calls are keyed by provider ID and history is never counted as new activity.
 */
export class ContentTracker {
  private calls = new Map<string, TrackedCall>();
  private inclusions = new Map<string, { name: string; bytes: number; requests: RequestRef[] }>();
  private sizes = new Map<string, { size: number; request: RequestRef }>();
  private growth: Array<{ from: RequestRef; to: RequestRef; before: number; after: number }> = [];

  observe(request: Request, sent: RequestView | null, received: ResponseView | null): void {
    if (sent) {
      for (const turn of sent.turns) for (const part of turn.parts) this.part(request, part);
      this.measure(request, sent);
    }
    for (const part of received?.parts ?? []) this.part(request, part);
  }

  private part(request: Request, part: Part): void {
    if (part.kind === 'tool_call') {
      const key = part.callId ?? digest(`${part.name}|${part.text}|${request.id}`);
      if (this.calls.has(key)) return;
      this.calls.set(key, {
        id: key,
        name: part.name ?? 'unknown tool',
        callId: part.callId ?? null,
        certainty: part.callId ? 'explicit' : 'uncertain',
        argumentsText: preview(part.text),
        resultText: null,
        resultBytes: null,
        isError: false,
        requestId: request.id,
        resultRequestId: null,
        fingerprint: digest(`${part.name}|${part.text}`),
        sequence: request.sequence,
      });
    } else if (part.kind === 'tool_result') {
      const key = part.callId ?? digest(`result|${request.id}|${part.text}`);
      let call = this.calls.get(key);
      if (!call) {
        call = {
          id: key,
          name: 'unknown tool',
          callId: part.callId ?? null,
          certainty: 'orphan',
          argumentsText: null,
          resultText: null,
          resultBytes: null,
          isError: false,
          requestId: null,
          resultRequestId: null,
          fingerprint: key,
          sequence: request.sequence,
        };
        this.calls.set(key, call);
      }
      const bytes = Buffer.byteLength(part.text);
      if (call.resultRequestId === null) {
        call.resultText = preview(part.text);
        call.resultBytes = bytes;
        call.isError = part.isError ?? false;
        call.resultRequestId = request.id;
      }
      if (bytes > LARGE_RESULT) {
        const seen = this.inclusions.get(key) ?? { name: call.name, bytes, requests: [] };
        if (seen.requests.at(-1)?.id !== request.id)
          seen.requests.push({ id: request.id, sequence: request.sequence });
        this.inclusions.set(key, seen);
      }
    }
  }

  private measure(request: Request, sent: RequestView): void {
    // Same opening turn means the same conversation; interleaved side requests stay separate.
    const key = createHash('sha256')
      .update(`${request.protocol}|${sent.tools.length}|${JSON.stringify(sent.turns[0] ?? null)}`)
      .digest('hex');
    const size = Buffer.byteLength(JSON.stringify([sent.system, sent.turns]));
    const ref = { id: request.id, sequence: request.sequence };
    const previous = this.sizes.get(key);
    if (previous && size - previous.size >= GROWTH_BYTES && size > previous.size * 1.25)
      this.growth.push({ from: previous.request, to: ref, before: previous.size, after: size });
    this.sizes.set(key, { size, request: ref });
  }

  toolCalls(): ToolCall[] {
    return [...this.calls.values()].map((tracked) => {
      const { fingerprint, sequence, ...call } = tracked;
      void [fingerprint, sequence];
      return call;
    });
  }

  findings(sessionId: string): Diagnostic[] {
    const findings: Diagnostic[] = [];
    const add = (finding: Omit<Diagnostic, 'id' | 'sessionId'>) =>
      findings.push({ id: `diag_content_${findings.length}`, sessionId, ...finding });
    const calls = [...this.calls.values()];

    const repeated = new Map<string, TrackedCall[]>();
    for (const call of calls)
      if (call.certainty === 'explicit')
        repeated.set(call.fingerprint, [...(repeated.get(call.fingerprint) ?? []), call]);
    for (const group of repeated.values())
      if (group.length >= REPEATS)
        add({
          requestId: group.at(-1)!.requestId,
          ruleId: 'repeated-tool-call/v1',
          severity: 'warning',
          title: `${group[0].name} called ${group.length} times with the same arguments`,
          explanation: `The model asked for ${group[0].name} with identical arguments ${group.length} times. Check whether the results changed in between.`,
          evidence: evidence(group.map((call) => `#${call.sequence}`)),
          limitation: 'A repeated call can be intentional. This is a pattern, not proof of a loop.',
        });

    const failed = calls.filter((call) => call.isError);
    if (failed.length)
      add({
        requestId: failed[0].resultRequestId,
        ruleId: 'tool-error/v1',
        severity: 'info',
        title: `${plural(failed.length, 'tool call')} returned an error`,
        explanation: 'The client marked these tool results as errors before sending them back.',
        evidence: evidence(failed.map((call) => `#${call.sequence} · ${call.name}`)),
        limitation: 'PaaLog sees the reported result, not how the tool ran.',
      });

    for (const { name, bytes, requests } of this.inclusions.values()) {
      const resent = requests.length >= REPEATS;
      add({
        requestId: requests[0].id,
        ruleId: resent ? 'repeated-large-context/v1' : 'large-tool-result/v1',
        severity: resent ? 'warning' : 'info',
        title: resent
          ? `A ${kib(bytes)} ${name} result was sent ${requests.length} times`
          : `Large ${name} result (${kib(bytes)})`,
        explanation: resent
          ? 'This result stays in the conversation, so every later request carries it again.'
          : `Results over ${kib(LARGE_RESULT)} take up context in every request that follows.`,
        evidence: evidence(requests.map((request) => `#${request.sequence}`)),
        limitation: 'Size alone does not show that the result was unnecessary.',
      });
    }

    if (this.growth.length) {
      const largest = this.growth.reduce((a, b) =>
        b.after - b.before > a.after - a.before ? b : a,
      );
      add({
        requestId: largest.to.id,
        ruleId: 'context-growth/v1',
        severity: 'info',
        title: `Context jumped by ${kib(largest.after - largest.before)}`,
        explanation: `Between #${largest.from.sequence} and #${largest.to.sequence} the conversation grew from ${kib(largest.before)} to ${kib(largest.after)}.`,
        evidence: evidence(
          this.growth.map(
            (step) => `#${step.to.sequence} · ${kib(step.before)} to ${kib(step.after)}`,
          ),
        ),
        limitation: 'Measured in bytes of retained text, not provider tokens.',
      });
    }
    return findings;
  }
}

type RetainedBlock = { requestId: string; direction: string; kind: string; text: string };

/** The parsed form of a request's retained bodies. */
export function viewsOf(protocol: string, blocks: RetainedBlock[]) {
  const sent = blocks.find((block) => block.direction === 'request');
  const received = blocks.find((block) => block.direction === 'response');
  return {
    request: sent ? parseRequest(protocol, sent.text) : null,
    response: received
      ? parseResponse(protocol, received.kind === 'sse' ? 'text/event-stream' : '', received.text)
      : null,
  };
}

/** Replays a stored session through the same rules used during live capture. */
export function analyzeSession(requests: Request[], blocks: RetainedBlock[]) {
  const byRequest = new Map<string, RetainedBlock[]>();
  for (const block of blocks)
    byRequest.set(block.requestId, [...(byRequest.get(block.requestId) ?? []), block]);
  const tracker = new ContentTracker();
  for (const request of requests) {
    const views = viewsOf(request.protocol, byRequest.get(request.id) ?? []);
    tracker.observe(request, views.request, views.response);
  }
  return {
    toolCalls: tracker.toolCalls(),
    findings: requests.length
      ? [...diagnose(requests), ...tracker.findings(requests[0].sessionId)]
      : [],
  };
}
