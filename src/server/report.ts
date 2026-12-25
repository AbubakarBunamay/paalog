import type { Diagnostic, Request, Session, Usage } from '../shared/contracts.js';
import {
  type Part,
  type RequestView,
  sharedTurns,
  splitInjected,
  type Turn,
} from '../shared/conversation.js';
import type { Exchange } from '../shared/exchange.js';
import { failed, layoutFlight } from '../shared/flight.js';
import { bytes, count, duration, money, NONE, plural, share } from '../shared/format.js';
import {
  addCost,
  type CostParts,
  bySeverity,
  noCost,
  RULES,
  type Severity,
  splitTime,
  tokenParts,
} from '../shared/insights.js';
import { WORDMARK } from '../shared/wordmark.js';
import { viewsOf } from './analysis.js';
import { type PriceTable, requestCostParts } from './pricing.js';
import { escapeHtml } from './report-utils.js';

type Report = Pick<
  Exchange,
  'generator' | 'exportedAt' | 'profile' | 'session' | 'requests' | 'diagnostics' | 'content'
> & { snapshotHash?: string };
type Sent = Report['requests'][number];

const STYLES = `:root{color-scheme:light dark;--bg:#ebecee;--card:#fff;--text:#171717;--quiet:#525252;--line:#1717171a;--hole:#cfd1d5;--accent:#c2410c;--bad:#c92a2f;--good:#15803d;--c1:#257de0;--c2:#00b894;--c3:#f2a600;--c4:#6a4ce2;--wait:#c6c6ca;--stream:#8e8e93;--idle:#ececee;--said:#f5f6f7}
@media(prefers-color-scheme:dark){:root{--bg:#0c0c0d;--card:#161618;--text:#ededed;--quiet:#a6a6ab;--line:#ededed17;--hole:#050506;--accent:#f2703f;--bad:#f0676b;--good:#4cc38a;--c1:#338ced;--c2:#00a888;--c3:#d28e05;--c4:#9887ef;--wait:#3f3f44;--stream:#6a6a70;--idle:#29292c;--said:#1e1e20}}
*{box-sizing:border-box}html{scroll-behavior:smooth}
body{margin:0;background:var(--bg);color:var(--text);font:15px/23px "IBM Plex Sans",system-ui,sans-serif;font-variant-numeric:tabular-nums}
h1,h2,h3,h4,p,dl,dd,ol,ul,figure{margin:0;padding:0}ol,ul{list-style:none}a{color:inherit}a:focus-visible,summary:focus-visible{outline:2px solid var(--accent);outline-offset:3px}
.quiet,small,th,dt{color:var(--quiet)}.bad{color:var(--bad)}small{font-size:13px;line-height:18px}code,pre,.mono{font-family:"IBM Plex Mono",ui-monospace,monospace}
.wrap{width:min(1080px,100% - 40px);margin:0 auto}
.cover{position:relative;overflow:hidden;background:#f2703f;color:#17120f}
.cover .wrap{position:relative;padding:32px 0 104px}.cover svg.logo{display:block;width:124px}
.hazard{position:absolute;right:0;top:0;width:168px;height:92px;background:repeating-linear-gradient(115deg,#17120f 0 14px,transparent 14px 32px)}
h1{max-width:20ch;margin:56px 0 16px;font-size:clamp(32px,5.4vw,60px);line-height:1.02;font-weight:600;letter-spacing:-.035em;overflow-wrap:anywhere}
.facts{display:flex;flex-wrap:wrap;gap:4px 24px;font-weight:500}.outcome{max-width:62ch;margin-top:16px}
.stamp{display:inline-block;margin-top:24px;padding:6px 12px;border:2px solid #17120f;border-radius:6px;font-weight:600}
.card{margin-bottom:20px;border-radius:16px;background:var(--card);overflow:hidden}
.tape{margin-top:-64px;position:relative}.tape::before,.tape::after{content:"";display:block;height:18px;background:radial-gradient(circle,var(--hole) 4px,transparent 4.5px) 0 0/20px 18px}
.readings{display:grid;grid-template-columns:repeat(5,1fr);border-block:1px solid var(--line)}.readings div{padding:16px 20px}.readings div+div{border-left:1px solid var(--line)}
.readings dd{font:500 26px/34px "IBM Plex Mono",ui-monospace,monospace;letter-spacing:-.03em}.readings dt,.readings small{display:block;font-size:13px;line-height:18px}
.scroll{overflow-x:auto}.plot{display:block;min-width:720px;width:100%;height:auto}.plot text{fill:var(--quiet);font:12px "IBM Plex Mono",ui-monospace,monospace}.plot a:hover rect{opacity:.7}.plot a:focus-visible{outline:2px solid var(--accent)}
.legend{display:flex;flex-wrap:wrap;gap:4px 20px;padding:12px 20px;font-size:13px;color:var(--quiet)}.legend i,.parts i{display:inline-block;width:10px;height:10px;margin-right:7px;border-radius:3px}
.two{display:grid;grid-template-columns:1fr 1fr;gap:20px}.two>:only-child{grid-column:1/-1}.pad{padding:24px}h2{margin:44px 0 16px;font-size:24px;line-height:32px;font-weight:600;letter-spacing:-.02em}h3{font-size:16px;line-height:24px;font-weight:600}
.share{display:flex;gap:2px;height:14px;margin:16px 0;border-radius:4px;overflow:hidden}.parts li{display:flex;align-items:baseline;gap:12px;padding:5px 0}.parts span{flex:1}
.finding{position:relative;padding:22px 24px 22px 52px;display:grid;grid-template-columns:minmax(0,1fr) 280px;gap:0 40px}.finding>*{grid-column:1}.finding>.where{grid-column:2;grid-row:1/9;align-content:start}.finding::before{content:"";position:absolute;left:24px;top:28px;width:12px;height:12px;border-radius:50%;background:var(--lamp)}.finding p{max-width:76ch;margin-top:6px}
.finding .try{margin-top:14px;padding-left:14px;border-left:3px solid var(--accent)}.where{display:flex;flex-wrap:wrap;gap:6px;margin-top:4px}.where li{padding:2px 10px;border-radius:6px;background:var(--said);font-size:13px;overflow-wrap:anywhere}
table{width:100%;border-collapse:collapse}th,td{padding:11px 10px;border-bottom:1px solid var(--line);text-align:left;vertical-align:top}th{font-size:13px;font-weight:400}tr:last-child td{border-bottom:0}th:first-child,td:first-child{padding-left:24px}th:last-child,td:last-child{padding-right:24px}.n{text-align:right;white-space:nowrap}td small{display:block}td.what{overflow-wrap:anywhere;min-width:220px}
:target{scroll-margin-top:16px}tr:target td,article:target{background:color-mix(in srgb,#f2703f 16%,var(--card))}
.turns>*{margin-top:16px}.turn{display:grid;grid-template-columns:112px minmax(0,1fr);gap:20px}.turn>b{font-weight:500;font-size:13px;color:var(--quiet)}.words{white-space:pre-wrap;overflow-wrap:anywhere}.turn[data-from=you] .words{padding:10px 14px;border-radius:10px;background:var(--said)}
.exchange header{display:flex;flex-wrap:wrap;gap:4px 16px;align-items:baseline;padding-bottom:12px;border-bottom:1px solid var(--line)}
pre{margin:8px 0 0;padding:12px 14px;border-radius:10px;background:var(--said);font-size:13px;line-height:20px;white-space:pre-wrap;overflow-wrap:anywhere}summary{cursor:pointer;overflow-wrap:anywhere}
footer{margin:44px auto 56px}footer p{max-width:80ch;margin-bottom:8px}
@media(max-width:760px){.readings{grid-template-columns:1fr 1fr}.readings div+div{border-left:0}.readings div{border-bottom:1px solid var(--line)}.readings div:last-child{grid-column:1/-1;border-bottom:0}.two{grid-template-columns:1fr}.finding{display:block}.where{margin-top:14px}.turn{grid-template-columns:1fr;gap:4px}.hazard{width:96px;height:64px}}
@media print{:root{color-scheme:light;--bg:#fff;--card:#fff;--text:#171717;--quiet:#525252;--line:#17171726;--hole:#cfd1d5;--said:#f5f6f7;--accent:#c2410c;--bad:#c92a2f}body{font-size:12px;line-height:18px}*{print-color-adjust:exact;-webkit-print-color-adjust:exact}.card{border:1px solid var(--line);break-inside:auto}.finding,tr,.two>*{break-inside:avoid}.scroll{overflow:visible}.plot{min-width:0}}`;

const SEVERITY: Record<Severity, [name: string, color: string]> = {
  critical: ['Problem', 'var(--bad)'],
  warning: ['Worth a look', '#f2703f'],
  info: ['Good to know', 'var(--c1)'],
};
const STATES: Partial<Record<Session['state'], string>> = {
  completed: 'Completed',
  failed: 'Failed',
  interrupted: 'Interrupted',
};
const list = (items: Array<string | false | null | undefined>) => items.filter(Boolean).join('');
/** In UTC, because whoever opens the file may be anywhere. */
const at = (time: string) =>
  `${new Date(time).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' })} UTC`;
const link = (request: Sent, inner: string, full: boolean) =>
  `<a href="#${full ? 'read' : 'r'}${request.sequence}">${inner}</a>`;
const nameOf = (request: Sent) => request.summary ?? `${request.method} ${request.route}`;

// ---------------------------------------------------------------- the tape

const WIDTH = 1040;
const LEFT = 20;
const TOP = 28;
const FLOOR = 188;

/** Every request over time, as tall as its context. Drawn once, so it needs no script. */
function flight(requests: Sent[], full: boolean): string {
  const plan = layoutFlight(requests);
  const scale = WIDTH - 2 * LEFT;
  const x = (time: number) => LEFT + (time / plan.total) * scale;
  let labelled = -Infinity;
  const bars = plan.marks.map(({ request, start, first, end, size }) => {
    const [from, to] = [x(start), Math.max(x(end), x(start) + 3)];
    const middle = Math.min(Math.max(x(first), from), to);
    const wide = Math.max(to - from - 1.5, 1.5);
    const height = Math.max(2, (size / plan.peak) * (FLOOR - TOP));
    const tokens = tokenParts([request.usage]);
    const input = tokens.fresh + tokens.cacheRead + tokens.cacheWrite;
    const parts: Array<[number, string]> = failed(request)
      ? [[1, 'var(--bad)']]
      : plan.byTokens && input
        ? [
            [tokens.cacheRead / input, 'var(--c2)'],
            [tokens.cacheWrite / input, 'var(--c3)'],
            [tokens.fresh / input, 'var(--c1)'],
          ]
        : [[1, 'var(--stream)']];
    let y = FLOOR;
    const column = parts.map(([part, color]) => {
      y -= part * height;
      return part
        ? `<rect x="${from.toFixed(1)}" y="${y.toFixed(1)}" width="${wide.toFixed(1)}" height="${(part * height).toFixed(1)}" fill="${color}"/>`
        : '';
    });
    const text = String(request.sequence);
    const center = (from + to) / 2;
    const fits = center - text.length * 4 > labelled + 6;
    if (fits) labelled = center + text.length * 4;
    const title = `#${request.sequence} ${nameOf(request)}, ${duration(request.durationMs)}${request.usage?.input != null ? `, ${count(request.usage.input)} tokens in` : ''}`;
    return link(
      request,
      `<title>${escapeHtml(title)}</title>${column.join('')}<rect x="${from.toFixed(1)}" y="196" width="${Math.max(middle - from, 0).toFixed(1)}" height="8" fill="var(--wait)"/><rect x="${middle.toFixed(1)}" y="196" width="${Math.max(to - middle, 0).toFixed(1)}" height="8" fill="var(--stream)"/>${fits ? `<text x="${center.toFixed(1)}" y="222" text-anchor="middle">${text}</text>` : ''}`,
      full,
    );
  });
  const breaks = plan.breaks.map(
    ({ at: time, ms }) =>
      `<path d="M${x(time).toFixed(1)} ${TOP}V204" stroke="var(--line)" stroke-width="2" stroke-dasharray="3 5"/><text x="${x(time).toFixed(1)}" y="16" text-anchor="middle">${duration(ms)} idle</text>`,
  );
  const cached = requests.some((item) => item.usage?.cacheRead || item.usage?.cacheWrite);
  const key = (color: string, label: string) =>
    `<span><i style="background:${color}"></i>${label}</span>`;
  return `<div class="scroll"><svg class="plot" viewBox="0 0 ${WIDTH} 232" role="group" aria-label="Requests over time, as tall as their context">${breaks.join('')}<path d="M${LEFT} ${FLOOR}.5H${WIDTH - LEFT}" stroke="var(--line)"/>${bars.join('')}</svg></div>
<p class="legend">${list([
    cached && key('var(--c2)', 'Cache reads') + key('var(--c3)', 'Cache writes'),
    plan.byTokens
      ? key('var(--c1)', 'Uncached input')
      : !requests.every(failed) && key('var(--stream)', 'Bytes sent'),
    key('var(--wait)', 'Waiting'),
    key('var(--stream)', 'Responding'),
    requests.some(failed) && key('var(--bad)', 'Failed or interrupted'),
  ])}</p>`;
}

function shares(
  title: string,
  parts: Array<[string, string, number]>,
  show: (n: number) => string,
) {
  const whole = parts.reduce((sum, [, , value]) => sum + value, 0);
  const known = parts.filter(([, , value]) => value > 0);
  return `<section class="card pad"><h3>${title}</h3><div class="share" aria-hidden="true">${known.map(([, color, value]) => `<i style="flex:${(value / whole).toFixed(4)};background:${color}"></i>`).join('')}</div><ul class="parts">${known.map(([label, color, value]) => `<li><span><i style="background:${color}"></i>${label}</span>${show(value)} <small>${share(value, whole)}</small></li>`).join('')}</ul></section>`;
}

// ---------------------------------------------------------------- what was said

const LONG = 1200;
const block = (label: string, text: string) =>
  `<details${text.length <= LONG ? ' open' : ''}><summary>${label} <small>${bytes(Buffer.byteLength(text))}</small></summary><pre>${escapeHtml(text)}</pre></details>`;

function said(part: Part): string {
  const name = part.name ? ` <code>${escapeHtml(part.name)}</code>` : '';
  if (part.kind === 'tool_call') return block(`Called${name}`, part.text);
  if (part.kind === 'tool_result')
    return block(part.isError ? '<span class="bad">Tool error</span>' : 'Tool result', part.text);
  if (part.kind === 'thinking') return part.text ? block('Thinking', part.text) : '';
  if (part.kind === 'image') return '<p class="quiet">An image</p>';
  if (part.kind === 'other') return block('Other content', part.text);
  const { injected, rest } = splitInjected(part.text);
  return list([
    rest.trim() && `<p class="words">${escapeHtml(rest.trim())}</p>`,
    injected.length > 0 && block('Added by the client', injected.join('\n\n')),
  ]);
}
const spoken = ({ role, parts }: Turn): string => {
  const results = parts.length > 0 && parts.every((part) => part.kind === 'tool_result');
  const [from, name] = results
    ? ['tool', 'Tools']
    : role === 'user'
      ? ['you', 'You']
      : role === 'assistant'
        ? ['model', 'Model']
        : ['other', escapeHtml(role)];
  const words = parts.map(said).join('');
  return words && `<div class="turn" data-from="${from}"><b>${name}</b><div>${words}</div></div>`;
};

const wordsOf = (parts: Part[]) =>
  parts
    .filter((part) => part.kind !== 'thinking')
    .map((part) => `${part.name ?? ''}${part.text}`.replace(/\s+/g, ''))
    .join('');

/** Conversations to remember, since agents and their helpers take turns. */
const CONVERSATIONS = 40;

/** The conversation, with what an earlier request already carried left out. */
function transcript(report: Report): string {
  const blocks = Map.groupBy(report.content ?? [], (item) => item.requestId);
  // The newest request of each conversation, latest first, with the answer it got.
  let recent: Array<{ sent: RequestView; answer: string }> = [];
  return report.requests
    .map((request) => {
      const own = blocks.get(request.id) ?? [];
      const { request: sent, response } = viewsOf(request.protocol, own);
      let same = 0;
      let continued: (typeof recent)[number] | undefined;
      for (const earlier of sent ? recent : []) {
        const shared = sharedTurns(earlier.sent.turns, sent!.turns);
        if (shared > same) [same, continued] = [shared, earlier];
      }
      // The answer it got comes back as the next message.
      const next = sent?.turns[same];
      const whole = same === continued?.sent.turns.length;
      if (whole && next?.role === 'assistant' && wordsOf(next.parts) === continued?.answer)
        same += 1;
      const known = recent;
      if (sent)
        recent = [
          { sent, answer: wordsOf(response?.parts ?? []) },
          ...recent.filter((earlier) => !whole || earlier !== continued),
        ].slice(0, CONVERSATIONS);
      const tools = (view: RequestView) => view.tools.map(({ name }) => name).join();
      const raw = (direction: string, label: string) =>
        own
          .filter((item) => item.direction === direction && item.text)
          .map((item) => block(label, item.text));
      return `<article class="card pad exchange" id="read${request.sequence}"><header><h3>#${request.sequence}</h3><span>${escapeHtml(request.model ?? request.route)}</span><small>${duration(request.durationMs)}${request.usage?.input != null ? `, ${count(request.usage.input)} tokens in` : ''}</small></header><div class="turns">${
        list([
          same > 0 && `<p class="quiet">${plural(same, 'earlier message')} sent again</p>`,
          sent?.system &&
            known.every((earlier) => earlier.sent.system !== sent.system) &&
            block('Instructions', sent.system),
          sent &&
            sent.tools.length > 0 &&
            known.every((earlier) => tools(earlier.sent) !== tools(sent)) &&
            block(
              'Tools offered',
              sent.tools.map((tool) => `${tool.name}  ${tool.description}`).join('\n'),
            ),
          // Bodies that are not a known conversation are shown as they were.
          ...(sent ? sent.turns.slice(same).map(spoken) : raw('request', 'Request body')),
          ...(response && !response.malformed && (response.parts.length || response.error)
            ? [
                spoken({ role: 'assistant', parts: response.parts }),
                response.error && `<p class="bad">${escapeHtml(response.error)}</p>`,
              ]
            : raw('response', 'Response body')),
        ]) || '<p class="quiet">No text was recorded</p>'
      }</div></article>`;
    })
    .join('');
}

// ---------------------------------------------------------------- the page

const evidence = (finding: Diagnostic, requests: Sent[], full: boolean) =>
  finding.evidence
    .map((line) => {
      const [, sequence, rest] = /^#(\d+)(?:\s*·)?\s*(.*)$/s.exec(line) ?? [];
      const request = requests.find((item) => item.sequence === Number(sequence));
      return `<li>${request ? link(request, `#${sequence}`, full) + (rest ? ` ${escapeHtml(rest)}` : '') : escapeHtml(line)}</li>`;
    })
    .join('');

/** One HTML file with no scripts and no external resources. Every recorded value is escaped. */
export function renderHtmlReport(report: Report, prices?: PriceTable): string {
  const { session, diagnostics } = report;
  const requests = report.requests.toSorted((a, b) => a.sequence - b.sequence);
  const full = report.profile === 'content' && Boolean(report.content?.length);
  const title = escapeHtml(session.title || session.name);
  const costs = new Map(
    requests.map((item) => [item.id, requestCostParts(item.model, item.usage as Usage, prices)]),
  );
  const costOf = (request: Sent) => {
    const parts = costs.get(request.id);
    return parts ? parts.fresh + parts.cacheRead + parts.cacheWrite + parts.output : null;
  };
  const spent = [...costs.values()].reduce<CostParts>(
    (sum, parts) => addCost(sum, parts),
    noCost(),
  );
  const priced = [...costs.values()].filter(Boolean).length;
  const total = spent.fresh + spent.cacheRead + spent.cacheWrite + spent.output;
  const tokens = tokenParts(requests.map((request) => request.usage as Usage));
  const input = tokens.fresh + tokens.cacheRead + tokens.cacheWrite;
  const time = splitTime(requests as Request[]);
  const peak = requests.reduce<Sent | null>(
    (most, item) => ((item.usage?.input ?? 0) > (most?.usage?.input ?? 0) ? item : most),
    null,
  );
  const readings: Array<[string, string, string]> = [
    [
      'Estimated cost',
      priced ? money(total) : NONE,
      priced === requests.length ? 'at list prices' : `known for ${priced} of ${requests.length}`,
    ],
    [
      'Duration',
      duration(session.durationMs),
      `${duration(time.waiting + time.responding)} in the model`,
    ],
    [
      'Requests',
      count(requests.length),
      session.errorCount
        ? `<span class="bad">${count(session.errorCount)} failed</span>`
        : 'none failed',
    ],
    [
      'Largest context',
      count(peak?.usage?.input),
      peak ? `tokens, at request ${peak.sequence}` : 'no token counts',
    ],
    [
      'Read from cache',
      input ? share(tokens.cacheRead, input) : NONE,
      input ? `of ${count(input)} tokens in` : 'no token counts',
    ],
  ];
  const rows = requests.map(
    (request) =>
      `<tr id="r${request.sequence}"><td>${full ? link(request, String(request.sequence), true) : request.sequence}</td><td class="what">${escapeHtml(nameOf(request))}<small>${list([escapeHtml(request.model ?? ''), failed(request) && ` <span class="bad">${escapeHtml(request.lifecycle)}${request.statusCode === null ? '' : ` ${request.statusCode}`}</span>`, request.captureWarning && ` ${escapeHtml(request.captureWarning)}`])}</small></td><td class="n">${duration(request.durationMs)}</td><td class="n">${count(request.usage?.input)}</td><td class="n">${count(request.usage?.output)}</td><td class="n">${money(costOf(request))}</td></tr>`,
  );
  const findings = diagnostics.toSorted(bySeverity).map((finding) => {
    const [name, color] = SEVERITY[finding.severity];
    const advice = RULES[finding.ruleId]?.advice;
    return `<article class="card finding" style="--lamp:${color}"><small>${name}</small><h3>${escapeHtml(finding.title)}</h3><p>${escapeHtml(finding.explanation)}</p>${advice ? `<p class="try"><b>What to try.</b> ${escapeHtml(advice)}</p>` : ''}${finding.evidence.length ? `<ul class="where">${evidence(finding as Diagnostic, requests, full)}</ul>` : ''}<p><small>${escapeHtml(finding.limitation)}</small></p></article>`;
  });
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${title} · PaaLog</title><style>${STYLES}</style></head><body>
<header class="cover"><div class="hazard"></div><div class="wrap"><svg class="logo" viewBox="48 36 804 230" fill="currentColor" role="img" aria-label="PaaLog"><path d="${WORDMARK}"/></svg>
<h1>${title}</h1><p class="facts">${[STATES[session.state] ?? 'Still recording when exported', escapeHtml(session.model ?? session.provider), at(session.createdAt), ...session.tags.map(escapeHtml)].map((fact) => `<span>${fact}</span>`).join('')}</p>${session.outcome ? `<p class="outcome">${escapeHtml(session.outcome)}</p>` : ''}
<p class="stamp">${full ? 'Contains prompts and responses' : 'Prompts and responses left out'}</p></div></header>
<main class="wrap">
<section class="card tape" aria-label="The recording"><dl class="readings">${readings.map(([label, value, note]) => `<div><dt>${label}</dt><dd>${value}</dd><small>${note}</small></div>`).join('')}</dl>${requests.length ? flight(requests, full) : '<p class="pad quiet">No requests</p>'}</section>
<div class="two">${list([
    total > 0 &&
      shares(
        'What the cost paid for',
        [
          ['Uncached input', 'var(--c1)', spent.fresh],
          ['Cache reads', 'var(--c2)', spent.cacheRead],
          ['Cache writes', 'var(--c3)', spent.cacheWrite],
          ['Output', 'var(--c4)', spent.output],
        ],
        money,
      ),
    time.waiting + time.responding > 0 &&
      shares(
        'Where the time went',
        [
          ['Waiting for a response', 'var(--wait)', time.waiting],
          ['Model responding', 'var(--stream)', time.responding],
          ['Tools, you and idle time', 'var(--idle)', time.between],
        ],
        duration,
      ),
  ])}</div>
<h2>Findings</h2>${findings.join('') || '<p class="card pad quiet">Nothing stood out</p>'}
${requests.length ? `<h2>Requests</h2><div class="card scroll"><table><thead><tr><th scope="col">#</th><th scope="col">Request</th><th scope="col" class="n">Time</th><th scope="col" class="n">Tokens in</th><th scope="col" class="n">Tokens out</th><th scope="col" class="n">Cost</th></tr></thead><tbody>${rows.join('')}</tbody></table></div>` : ''}
${full ? `<h2>What was said</h2>${transcript({ ...report, requests })}` : ''}
</main>
<footer class="wrap quiet"><p>${full ? 'This report holds recorded prompts and responses. PaaLog removed known credential patterns, which is not everything private.' : 'Prompts, responses, the automatic title and request summaries were left out.'} It shows recorded traffic, not whether an answer was correct. Costs are estimates from list prices.</p><p><small>Made by ${escapeHtml(report.generator)}, ${at(report.exportedAt)}${report.snapshotHash ? `. Snapshot <span class="mono">${escapeHtml(report.snapshotHash.slice(0, 16))}</span>` : ''}</small></p></footer>
</body></html>`;
}
