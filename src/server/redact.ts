const MARK = '[REDACTED]';
const KEY_NAMES =
  'authorization|cookie|set-cookie|api[-_]?key|access[-_]?key|access[-_]?token|refresh[-_]?token|auth[-_]?token|client[-_]?secret|secret|secret[-_]?key|private[-_]?key|password|passwd';
/** Key names whose values are always removed, with any prefix: DB_PASSWORD, x-api-key, dbpassword. */
const SECRET_KEY = new RegExp(
  `^(?:(?:[A-Za-z0-9_.-]{0,64}[_.-])?(?:${KEY_NAMES})|[A-Za-z0-9_.-]{0,64}(?:api[-_]?key|password|passwd))$`,
  'i',
);

/**
 * A key named "token" is often a cursor or a word, as in paging and log probabilities, so the
 * value must look like a credential too.
 */
const TOKEN_KEY = /^(?:[A-Za-z0-9_.-]{0,64}[_.-])?token$/i;
const CURSOR = '(?:page|next|continuation|cursor|sync)';
const CURSOR_KEY = new RegExp(`${CURSOR}[_.-]?token$`, 'i');
const TOKEN_VALUE = /^(?=[^\s"]*\d)(?=[^\s"]*[a-z])[^\s"]{16,}$/i;

/** Splits camelCase, so dbPassword and awsSecretAccessKey read like their snake_case forms. */
function keyKind(key: string): 'secret' | 'token' | null {
  if (key.length > 128) return null;
  const name = key.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/([A-Z])([A-Z][a-z])/g, '$1_$2');
  if (SECRET_KEY.test(name)) return 'secret';
  return TOKEN_KEY.test(name) && !CURSOR_KEY.test(name) ? 'token' : null;
}

/** What follows a secret name in source code when it is a type or a lookup, not the secret. */
const CODE =
  '(?:string|str|number|int|bool|boolean|bytes|any|unknown|null|none|nil|undefined|true|false)(?=[\\s,;)|\\]}?=]|$)|(?:process\\.env|import\\.meta\\.env|os\\.environ|os\\.getenv)\\b';

/*
 * This runs on the thread that forwards traffic, over text an outsider can influence, so every
 * repeated group either has a fixed upper bound or can only start at the edge of a token.
 */
const PATTERNS: Array<[RegExp, string]> = [
  [
    /-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]{0,40}PRIVATE KEY-----|$)/g,
    MARK,
  ],
  // "password": "value" where the surrounding JSON could not be parsed, such as a truncated body
  [
    new RegExp(
      `("[A-Za-z0-9_.-]{0,64}(?:${KEY_NAMES})"\\s{0,20}:\\s{0,20}")(?:[^"\\\\]|\\\\[\\s\\S])+`,
      'gi',
    ),
    `$1${MARK}`,
  ],
  // The same inside a JSON string, where the quotes are escaped
  [
    new RegExp(
      `(\\\\{1,8}"[A-Za-z0-9_.-]{0,64}(?:${KEY_NAMES})\\\\{1,8}"\\s{0,20}:\\s{0,20}\\\\{1,8}")[^"\\\\]+`,
      'gi',
    ),
    `$1${MARK}`,
  ],
  // A list under a secret name, up to its end or the end of the text
  [
    new RegExp(
      `("[A-Za-z0-9_.-]{0,64}(?:${KEY_NAMES})\\\\{0,8}"\\s{0,20}:\\s{0,20}\\[)\\s{0,20}\\\\{0,8}"[^\\]]*`,
      'gi',
    ),
    `$1${MARK}`,
  ],
  [
    /(authorization(?:\\{0,8}["'])?\s{0,20}[:=]\s{0,20}(?:\\{0,8}["'])?(?:bearer|basic)\s{1,20})[^\s"'\\,;<>${}]{3,}/gi,
    `$1${MARK}`,
  ],
  // Without that header name, "basic" and "bearer" are also words, so the value must not be one.
  [/\b(bearer)\s{1,20}(?=[A-Za-z._~+/=-]{0,512}\d)[A-Za-z0-9._~+/=-]{8,}/gi, `$1 ${MARK}`],
  [
    /\b(bearer|basic)\s{1,20}(?=[A-Za-z._~+/=-]{0,512}\d|[A-Za-z0-9._~+/-]{0,512}=|[A-Za-z0-9]{24})[A-Za-z0-9._~+/=-]{16,}/gi,
    `$1 ${MARK}`,
  ],
  [/\bsk-[A-Za-z0-9_-]{12,}/g, '[REDACTED_API_KEY]'],
  // Hugging Face, Groq, xAI, Perplexity, Replicate, Stripe
  [/\b(?:hf|gsk|r8)_[A-Za-z0-9]{20,}/g, MARK],
  [/\b(?:xai|pplx)-[A-Za-z0-9]{20,}/g, MARK],
  [/\b(?:[sr]k_(?:live|test)|whsec)_[A-Za-z0-9]{16,}/g, MARK],
  // "token": "value", under the same rule as TOKEN_KEY
  [
    new RegExp(
      `("(?![A-Za-z0-9_.-]{0,64}${CURSOR}[_.-]?token)[A-Za-z0-9_.-]{0,64}token\\\\{0,8}"\\s{0,20}:\\s{0,20}\\\\{0,8}")(?=[^"\\\\\\s]{0,512}\\d)[^"\\\\\\s]{16,}`,
      'gi',
    ),
    `$1${MARK}`,
  ],
  // HF_TOKEN=value. The digit keeps code such as TOKEN=process.env.OTHER_NAME readable.
  [
    /((?<![A-Za-z0-9_])[A-Z0-9_]{0,64}TOKEN(?:\\?["'])?\s{0,20}[:=]\s{0,20}(?:\\?["'])?)(?=[A-Za-z_./+=-]{0,200}\d)[A-Za-z0-9_./+=-]{16,}/g,
    `$1${MARK}`,
  ],
  [/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g, MARK],
  [/\bglpat-[A-Za-z0-9_-]{16,}/g, MARK],
  [/\bxox[abeoprs]-[A-Za-z0-9-]{10,}/g, MARK],
  [/\bnpm_[A-Za-z0-9]{30,}/g, MARK],
  [/\bAIza[A-Za-z0-9_-]{30,}/g, MARK],
  [/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, MARK],
  [/(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, MARK],
  // user:password@host inside URLs
  [
    /((?<![A-Za-z0-9])[a-z][a-z0-9+.-]{0,30}:\/\/[^\s/:@"']{0,256}:)[^\s/@"']{1,512}@/gi,
    `$1${MARK}@`,
  ],
  // KEY=value and key: value, including env-style names such as AWS_SECRET_ACCESS_KEY
  [
    new RegExp(
      `((?<![A-Za-z0-9_-])[A-Za-z0-9_-]{0,64}(?:api[-_]?key|access[-_]?key|access[-_]?token|refresh[-_]?token|auth[-_]?token|client[-_]?secret|secret[-_]?key|private[-_]?key|passwd|password|authorization)(?:\\\\?["'])?\\s{0,20}[:=]\\s{0,20})(?!\\\\?["']?(?:\\[{1,2}REDACTED|bearer\\b|basic\\b)|${CODE})(\\\\?["'](?=[^"'\\\\\\n]{3}))?(?:(?<=["'])[^"'\\\\\\n]+|[^\\s,"'\\\\}\\]&;]{3,})`,
      'gi',
    ),
    `$1$2${MARK}`,
  ],
];

function redactString(value: string): string {
  // Tool arguments are JSON inside a string. Reading them properly beats matching around escapes.
  if (/^\s*[[{]/.test(value)) {
    const read = structured(value);
    // Keep the original spelling when nothing was removed.
    if (read) return read.after === read.before ? value : read.after;
  }
  let result = value;
  for (const [pattern, replacement] of PATTERNS) result = result.replace(pattern, replacement);
  return result;
}

function redactValue(value: unknown): unknown {
  if (typeof value === 'string') return redactString(value);
  if (Array.isArray(value)) return value.map(redactValue);
  if (value && typeof value === 'object' && !isRawNumber(value))
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, redactEntry(key, item)]),
    );
  return value;
}

function redactEntry(key: string, item: unknown): unknown {
  const kind = keyKind(key);
  if (kind === 'secret') {
    // Objects are left to redactValue, because tool schemas describe parameters with these names.
    const hide = (value: unknown) =>
      (typeof value === 'string' && value) || typeof value === 'number' || isRawNumber(value)
        ? MARK
        : redactValue(value);
    return Array.isArray(item) ? item.map(hide) : hide(item);
  }
  if (kind === 'token' && typeof item === 'string' && TOKEN_VALUE.test(item)) return MARK;
  return redactValue(item);
}

/** Redacts JSON value by value. Anything nested too deeply to walk is left to the patterns. */
function structured(text: string): { before: string; after: string } | null {
  const value = parse(text);
  if (value === undefined) return null;
  try {
    return { before: JSON.stringify(value), after: JSON.stringify(redactValue(value)) };
  } catch {
    return null;
  }
}

/** TypeScript does not describe these yet. Node.js has had them since version 21. */
const Json = JSON as typeof JSON & {
  rawJSON(text: string): object;
  isRawJSON(value: unknown): boolean;
};
const isRawNumber = (value: unknown) => Json.isRawJSON(value);

/** Integers too large for a JavaScript number keep their digits. */
const exact = (_key: string, value: unknown, context?: { source?: string }) =>
  typeof value === 'number' &&
  /^-?\d{16,}$/.test(context?.source ?? '') &&
  String(value) !== context!.source
    ? Json.rawJSON(context!.source!)
    : value;

function parse(text: string): unknown {
  try {
    return /\d{16}/.test(text) ? JSON.parse(text, exact) : JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Fields in which providers stream text a fragment at a time. */
const FRAGMENTS = new Set([
  'text',
  'thinking',
  'partial_json',
  'content',
  'reasoning_content',
  'reasoning',
  'refusal',
  'arguments',
  'delta',
]);
type Fragment = { owner: Record<string, unknown>; key: string };

/** Groups fragments that continue each other, by their path and the `index` fields along it. */
function collect(value: unknown, path: string, channels: Map<string, Fragment[]>): void {
  if (Array.isArray(value)) {
    value.forEach((item, position) =>
      collect(item, `${path}/${item?.index ?? position}`, channels),
    );
    return;
  }
  if (!value || typeof value !== 'object') return;
  const owner = value as Record<string, unknown>;
  for (const [key, item] of Object.entries(owner))
    if (typeof item !== 'string') collect(item, `${path}/${key}`, channels);
    else if (FRAGMENTS.has(key)) {
      const channel = `${path}/${key}`;
      const list = channels.get(channel);
      if (list) list.push({ owner, key });
      else channels.set(channel, [{ owner, key }]);
    }
}

/**
 * A credential is usually split across several events, where no single piece matches a pattern.
 * Each streamed text is therefore joined and checked whole. If something is removed, the result
 * moves into the first event and the rest are emptied, so the stream still reads the same way.
 */
function redactStream(text: string): string {
  const channels = new Map<string, Fragment[]>();
  const lines = text.split('\n').map((line) => {
    const match = /^(data:\s?)(.*?)(\r?)$/.exec(line);
    const event = match && /^\s*[[{]/.test(match[2]) ? parse(match[2]) : undefined;
    if (!match || event === undefined) return () => redactString(line);
    const { type, index, output_index: item, content_index: part } = (event ?? {}) as any;
    collect(event, [type, index, item, part].join('|'), channels);
    return () => `${match[1]}${JSON.stringify(redactValue(event))}${match[3]}`;
  });
  for (const fragments of channels.values()) {
    if (fragments.length < 2) continue;
    const joined = fragments.map(({ owner, key }) => owner[key]).join('');
    const clean = redactString(joined);
    if (clean === joined) continue;
    fragments.forEach(({ owner, key }, position) => (owner[key] = position ? '' : clean));
  }
  return lines.map((line) => line()).join('\n');
}

/**
 * Best-effort credential removal for text about to be stored. JSON and event streams are
 * redacted value by value so the result still parses; anything else falls back to patterns.
 */
export function redactText(text: string): string {
  if (/^\s*[[{]/.test(text)) {
    const read = structured(text);
    if (read) return read.after;
  }
  if (/^\s*(event|data|id|:)/.test(text) && /^data:/m.test(text)) return redactStream(text);
  return redactString(text);
}
