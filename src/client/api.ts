import type {
  Annotation,
  CostEstimate,
  Diagnostic,
  Request,
  Session,
  Status,
  ToolCall,
} from '../shared/contracts';
import type { RequestView, ResponseView } from '../shared/conversation';
import type { CostParts, Story, ToolStat } from '../shared/insights';

export type { Annotation, CostEstimate, Diagnostic, Request, Session, Status, ToolCall };
export type {
  CostParts,
  Overview,
  SessionCard,
  SessionList,
  StorageUsage,
  Story,
  ToolStat,
} from '../shared/insights';
export type { Part, RequestView, ResponseView, Turn } from '../shared/conversation';

export type PricedRequest = Request & { costMicros: number | null; cost: CostParts | null };
export type ContentBlock = {
  direction: string;
  role: string;
  kind: string;
  text: string;
  bytes: number;
};
export type RequestDetail = {
  request: Request;
  content: ContentBlock[];
  view: { request: RequestView | null; response: ResponseView | null };
  continues: { requestId: string; sequence: number; turns: number } | null;
};
export type ComparedSide = {
  session: Session;
  requests: PricedRequest[];
  cost: CostEstimate;
  tools: ToolStat[];
  findings: Diagnostic[];
  story: Story;
};
export type Comparison = { left: ComparedSide; right: ComparedSide; caveats: string[] };
export type Provider = {
  id: string;
  label: string;
  upstream?: string;
  envVar?: string;
  clientPath?: string;
  example?: string;
  local: boolean;
  status: 'tested' | 'experimental' | 'unverified' | 'unsupported';
  note: string;
};
export type ImportPreview = {
  hash: string;
  bytes: number;
  existing: Session | null;
  summary: {
    name: string;
    requestCount: number;
    diagnosticCount: number;
    contentBlockCount: number;
  };
};

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export const LOCKED = 'paalog:locked';

export async function fetchApi(path: string, init?: RequestInit): Promise<Response> {
  let response: Response;
  try {
    response = await fetch(`/api/v1${path}`, init);
  } catch (error) {
    if ((error as Error).name === 'AbortError') throw error;
    throw new ApiError(0, 'PaaLog is not running. Start it again from your terminal');
  }
  if (response.ok) return response;
  if (response.status === 401) window.dispatchEvent(new Event(LOCKED));
  const body = await response.json().catch(() => null);
  throw new ApiError(response.status, body?.error ?? `Request failed (${response.status})`);
}

export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  return (await fetchApi(path, init)).json();
}

export const send = <T>(method: string, path: string, body?: unknown) =>
  api<T>(path, { method, body: body === undefined ? undefined : JSON.stringify(body) });

/** Trades the token in the printed link for a cookie, then replaces it with the real route. */
export async function unlock(): Promise<void> {
  const params = new URLSearchParams(location.hash.slice(1));
  const token = params.get('paalog_token');
  if (!token) return;
  const next = params.get('next') ?? '/';
  history.replaceState(null, '', `#${next.startsWith('/') ? next : '/'}`);
  try {
    await fetchApi('/auth/bootstrap', {
      method: 'POST',
      headers: { 'x-paalog-bootstrap-token': token },
    });
  } catch {
    // The first real request reports the same problem with somewhere to show it.
  }
}

export async function download(path: string, filename: string): Promise<void> {
  const url = URL.createObjectURL(await (await fetchApi(path)).blob());
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
