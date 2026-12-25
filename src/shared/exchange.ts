import { createHash } from 'node:crypto';
import { z } from 'zod';
import { DiagnosticSchema, RequestSchema, SessionSchema } from './contracts.js';

export const MAX_EXCHANGE_BYTES = 64 * 1024 * 1024;

const timestamp = z.string().datetime({ offset: true });
const short = z.string().max(400);

// Imported documents come from other people, so bound everything the dashboard will render.
const ImportedSessionSchema = SessionSchema.extend({
  id: z.string().min(1).max(200),
  name: short.min(1),
  title: short.nullable().optional(),
  provider: short,
  model: short.nullable(),
  tags: z.array(z.string().max(40)).max(50),
  outcome: short.nullable(),
  createdAt: timestamp,
  endedAt: timestamp.nullable(),
});
const ImportedRequestSchema = RequestSchema.omit({ network: true }).extend({
  id: z.string().min(1).max(200),
  method: z.string().max(20),
  route: z.string().max(2000),
  protocol: z.string().max(80),
  model: short.nullable(),
  startedAt: timestamp,
  completedAt: timestamp.nullable(),
  captureWarning: z.string().max(2000).nullable(),
  summary: short.nullable().optional(),
});
const ImportedDiagnosticSchema = DiagnosticSchema.extend({
  ruleId: z.string().max(200),
  title: short,
  explanation: z.string().max(4000),
  evidence: z.array(z.string().max(1000)).max(200),
  limitation: z.string().max(2000),
});

const ImportedContentSchema = z.object({
  requestId: z.string().min(1).max(200),
  direction: z.enum(['request', 'response']),
  role: z.string().min(1).max(80),
  kind: z.string().min(1).max(80),
  text: z.string().max(4 * 1024 * 1024),
  bytes: z.number().int().nonnegative(),
});

export const ExchangeSchema = z
  .object({
    schema: z.literal('paalog.exchange/v1'),
    generator: z.string().min(1).max(200),
    exportedAt: z.string().datetime({ offset: true }),
    profile: z.enum(['summary', 'content']),
    session: ImportedSessionSchema,
    requests: z.array(ImportedRequestSchema).max(20_000),
    diagnostics: z.array(ImportedDiagnosticSchema).max(10_000),
    content: z.array(ImportedContentSchema).max(40_000).optional(),
  })
  .superRefine((exchange, context) => {
    const requestIds = new Set(exchange.requests.map((request) => request.id));
    if (requestIds.size !== exchange.requests.length)
      context.addIssue({
        code: 'custom',
        path: ['requests'],
        message: 'Request IDs must be unique',
      });
    if (
      new Set(exchange.requests.map((request) => request.sequence)).size !==
      exchange.requests.length
    )
      context.addIssue({
        code: 'custom',
        path: ['requests'],
        message: 'Request sequence values must be unique',
      });
    if (exchange.requests.some((request) => request.sessionId !== exchange.session.id)) {
      context.addIssue({
        code: 'custom',
        path: ['requests'],
        message: 'Every request must belong to the exported session',
      });
    }
    if (exchange.diagnostics.some((diagnostic) => diagnostic.sessionId !== exchange.session.id)) {
      context.addIssue({
        code: 'custom',
        path: ['diagnostics'],
        message: 'Every diagnostic must belong to the exported session',
      });
    }
    if (
      exchange.diagnostics.some(
        (diagnostic) => diagnostic.requestId !== null && !requestIds.has(diagnostic.requestId),
      )
    ) {
      context.addIssue({
        code: 'custom',
        path: ['diagnostics'],
        message: 'Diagnostics cannot reference an unknown request',
      });
    }
    for (const [index, content] of (exchange.content ?? []).entries()) {
      if (!requestIds.has(content.requestId))
        context.addIssue({
          code: 'custom',
          path: ['content', index, 'requestId'],
          message: 'Content references an unknown request',
        });
    }
    if (exchange.profile === 'content' && !exchange.content) {
      context.addIssue({
        code: 'custom',
        path: ['content'],
        message: 'Content profile must include retained content',
      });
    }
  });

export type Exchange = z.infer<typeof ExchangeSchema>;

export function parseExchange(input: unknown): Exchange {
  return ExchangeSchema.parse(input);
}

export function exchangeHash(exchange: Exchange): string {
  return createHash('sha256').update(JSON.stringify(exchange)).digest('hex');
}

export function exchangeSummary(exchange: Exchange) {
  return {
    originalSessionId: exchange.session.id,
    name: exchange.session.name,
    source: exchange.session.source,
    requestCount: exchange.requests.length,
    diagnosticCount: exchange.diagnostics.length,
    contentBlockCount: exchange.content?.length ?? 0,
    profile: exchange.profile,
  };
}
