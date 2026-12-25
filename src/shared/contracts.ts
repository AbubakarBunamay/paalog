import { z } from 'zod';

export const LifecycleSchema = z.enum([
  'pending',
  'streaming',
  'completed',
  'failed',
  'interrupted',
]);

export const SessionSourceSchema = z.enum(['capture', 'demo', 'import']);

export const CaptureModeSchema = z.enum(['content', 'metadata']);
export type CaptureMode = z.infer<typeof CaptureModeSchema>;

export const SessionSchema = z.object({
  id: z.string(),
  name: z.string(),
  /** Taken from the first prompt until someone renames the session. Body-derived. */
  title: z.string().nullable().optional(),
  source: SessionSourceSchema,
  state: LifecycleSchema,
  provider: z.string(),
  model: z.string().nullable(),
  captureMode: CaptureModeSchema,
  /** The connected client that sent it, such as `claude`. Absent for one-off recordings. */
  client: z.string().max(40).nullable().optional(),
  tags: z.array(z.string()),
  outcome: z.string().nullable(),
  createdAt: z.string(),
  endedAt: z.string().nullable(),
  requestCount: z.number().int().nonnegative(),
  errorCount: z.number().int().nonnegative(),
  durationMs: z.number().int().nonnegative().nullable(),
  usageCoverage: z.object({
    known: z.number().int().nonnegative(),
    total: z.number().int().nonnegative(),
  }),
  tokens: z
    .object({
      input: z.number().int().nonnegative(),
      output: z.number().int().nonnegative(),
    })
    .nullable()
    .optional(),
});
export type Session = z.infer<typeof SessionSchema>;

const counter = z.number().int().nonnegative().nullable();
export const UsageSchema = z.object({
  /** All prompt tokens, including any read from or written to a prompt cache. */
  input: counter,
  output: counter,
  cacheRead: counter.optional(),
  /** Tokens written to the short-lived cache. */
  cacheWrite: counter.optional(),
  /** Tokens written to the one-hour cache, which providers bill at a higher rate. */
  cacheWriteLong: counter.optional(),
});
export type Usage = z.infer<typeof UsageSchema>;

/** Both ends of a forwarded request, as seen by the recorder. Never holds a query string. */
export const NetworkSchema = z.object({
  /** Scheme, host and port that the request was forwarded to. */
  origin: z.string(),
  /** Where the client connected from, and the address it connected to. */
  client: z.string().nullable(),
  listener: z.string().nullable(),
  /** The address that answered. Null until a connection is made. */
  server: z.string().nullable(),
  tls: z.string().nullable(),
  /** True when the request used a connection that was already open. */
  reused: z.boolean(),
  /** Milliseconds to look up the name, connect and encrypt. */
  connectMs: z.number().int().nonnegative().nullable(),
});
export type Network = z.infer<typeof NetworkSchema>;

export const RequestSchema = z.object({
  id: z.string(),
  sessionId: z.string(),
  sequence: z.number().int().positive(),
  method: z.string(),
  route: z.string(),
  protocol: z.string(),
  model: z.string().nullable(),
  statusCode: z.number().int().nullable(),
  lifecycle: LifecycleSchema,
  startedAt: z.string(),
  completedAt: z.string().nullable(),
  timeToHeadersMs: z.number().int().nonnegative().nullable(),
  firstContentMs: z.number().int().nonnegative().nullable(),
  durationMs: z.number().int().nonnegative().nullable(),
  requestBytes: z.number().int().nonnegative(),
  responseBytes: z.number().int().nonnegative(),
  captureComplete: z.boolean(),
  captureWarning: z.string().nullable(),
  usage: UsageSchema.nullable(),
  /** One line describing the response. Body-derived, so absent in metadata mode. */
  summary: z.string().nullable().optional(),
  /** Absent in exports and in sessions recorded before PaaLog kept addresses. */
  network: NetworkSchema.nullable().optional(),
});
export type Request = z.infer<typeof RequestSchema>;

export const DiagnosticSchema = z.object({
  id: z.string(),
  sessionId: z.string(),
  requestId: z.string().nullable(),
  ruleId: z.string(),
  severity: z.enum(['info', 'warning', 'critical']),
  title: z.string(),
  explanation: z.string(),
  evidence: z.array(z.string()),
  limitation: z.string(),
});
export type Diagnostic = z.infer<typeof DiagnosticSchema>;

const noteText = z
  .string()
  .trim()
  .min(1, 'Write something in the note first')
  .max(2000, 'A note can have at most 2,000 characters');
export const NoteUpdateSchema = z.object({ note: noteText });
export const AnnotationInputSchema = z.object({
  note: noteText,
  outcome: z.string().trim().max(240).nullable().optional(),
  requestId: z.string().nullable().optional(),
});

export const AnnotationSchema = z.object({
  id: z.string(),
  sessionId: z.string(),
  requestId: z.string().nullable(),
  note: z.string().max(2000),
  outcome: z.string().max(240).nullable(),
  createdAt: z.string(),
});
export type Annotation = z.infer<typeof AnnotationSchema>;

export const EventSchema = z.object({
  id: z.number().int().positive(),
  kind: z.string(),
  sessionId: z.string().nullable(),
  payload: z.record(z.string(), z.unknown()),
  createdAt: z.string(),
});
export type PaaLogEvent = z.infer<typeof EventSchema>;

export const SessionUpdateSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1, 'Enter a name')
    .max(120, 'A name can have at most 120 characters')
    .optional(),
  tags: z
    .array(
      z
        .string()
        .trim()
        .min(1, 'A tag cannot be empty')
        .max(40, 'A tag can have at most 40 characters'),
    )
    // "Bug" and "bug" are one tag. The first spelling wins.
    .transform((tags) => {
      const known = tags.map((tag) => tag.toLowerCase());
      return tags.filter((_, index) => known.indexOf(known[index]) === index);
    })
    .refine((tags) => tags.length <= 50, 'Use at most 50 tags')
    .optional(),
  outcome: z
    .string()
    .trim()
    .max(240, 'An outcome can have at most 240 characters')
    .nullable()
    .optional(),
});

export type ToolCall = {
  id: string;
  name: string;
  callId: string | null;
  /** `orphan` results answered a call that was never observed. */
  certainty: 'explicit' | 'uncertain' | 'orphan';
  argumentsText: string | null;
  resultText: string | null;
  resultBytes: number | null;
  isError: boolean;
  requestId: string | null;
  resultRequestId: string | null;
};

export type CostEstimate = {
  currency: 'USD';
  /** Null when no request could be priced. Never zero-filled. */
  amountMicros: number | null;
  knownRequests: number;
  totalRequests: number;
  pricingRevision: string;
  unknownModels: string[];
};

export type Health = {
  ok: true;
  name: 'paalog';
  version: string;
  node: string;
  storage: 'ready' | 'error';
  /** Tells one PaaLog from another that took over its port. */
  pid: number;
};

/** What this dashboard process is attached to. */
export type Status = {
  version: string;
  mode: 'history' | 'demo' | 'capture' | 'always';
  dataDir: string;
  capture: {
    sessionId: string;
    provider: string;
    upstream: string;
    proxyUrl: string;
    clientUrl: string;
    captureMode: CaptureMode;
  } | null;
  /** Set while PaaLog stays on and records every client that is connected to it. */
  service: ServiceState | null;
};

/** Clients that can stay connected, by the names people know them by. */
export const CLIENT_NAMES: Record<string, string> = {
  claude: 'Claude Code',
  'claude-desktop': 'Claude desktop app',
  codex: 'Codex',
};
export const clientName = (id: string) => CLIENT_NAMES[id] ?? id;

/** What the service keeps from the traffic it forwards. */
export const KeepSchema = z.enum(['content', 'metadata', 'nothing']);
export type Keep = z.infer<typeof KeepSchema>;

export type ClientState = {
  id: string;
  label: string;
  connected: boolean;
  /** The settings file that points the client at PaaLog, and what is added to it. */
  file: string;
  line: string;
  /** Where its requests go after PaaLog. */
  upstream: string;
  /** What a connection covers and what it does not. */
  limit: string | null;
  /** Why it cannot be connected. */
  problem: string | null;
};
export type ServiceState = {
  keep: Keep;
  clients: ClientState[];
  /** Sessions with recent traffic. */
  live: number;
  /** False when nothing would start PaaLog again after a restart. */
  startsAtLogin: boolean;
};
