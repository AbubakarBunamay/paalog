import type { ReactNode } from 'react';
import { CLIENT_NAMES } from '../shared/contracts';
import type { SessionCard, Status } from './api';
import { Card, Strip } from './charts';
import { titleOf } from './format';
import { Sprockets } from './Recorder';
import { Command } from './ui';

/** x, width, height and whether it failed, on a tape that is 176 px high. */
type Bar = readonly [number, number, number, boolean?];
const FLOOR = 148;
const RUN: Bar[] = [
  [0, 34, 40],
  [38, 22, 52],
  [64, 46, 58],
  [114, 18, 60],
  [168, 40, 66],
  [212, 26, 72],
  [242, 52, 78],
  [298, 20, 80],
];
/** The same outline over and over, for tape that runs past the edge of the window. */
const LONG = Array.from({ length: 5 }, (_, turn) =>
  RUN.map(([x, width, height]): Bar => [x + turn * 360, width, height]),
).flat();
const between = (from: number, to: number) =>
  LONG.filter(([x, width]) => x >= from && x + width <= to);

const Bars = ({ bars }: { bars: readonly Bar[] }) =>
  bars.map(([x, width, height, failed]) => (
    <rect
      key={x}
      className="ghost"
      data-failed={failed || undefined}
      x={x}
      y={FLOOR - height}
      width={width}
      height={height}
    />
  ));
const Floor = ({ from = 0, to = 1800 }: { from?: number; to?: number }) => (
  <line className="floor" x1={from} x2={to} y1={FLOOR + 0.5} y2={FLOOR + 0.5} />
);
/** The recorder's pen. Lifted, it writes nothing. */
const Pen = ({ x, lifted }: { x: number; lifted?: boolean }) => (
  <g className="pen" transform={`translate(${x} ${lifted ? -34 : 0})`}>
    <path d={`M0 -20V${FLOOR - 24}`} />
    <path
      className="nib"
      d={`M-9 ${FLOOR - 40}H9V${FLOOR - 18}L0 ${FLOOR - 2}L-9 ${FLOOR - 18}Z`}
    />
  </g>
);
const Stripes = ({ from, to }: { from: number; to: number }) => {
  const stripes = Array.from({ length: Math.ceil((to - from + 176) / 44) }, (_, at) => at * 44);
  return (
    <svg x={from} width={to - from} height={176}>
      <rect className="leader" width={to - from} height={176} />
      {stripes.map((x) => (
        <path key={x} className="stripe" d={`M${x} 0h22l-88 176h-22Z`} />
      ))}
    </svg>
  );
};

const ART = {
  /** New tape with its leader threaded, and the pen at the start. */
  loaded: (
    <>
      <Stripes from={0} to={176} />
      <Floor from={176} />
      <Pen x={216} />
    </>
  ),
  /** The recording ended and left nothing. */
  ended: (
    <>
      <Floor to={216} />
      <Pen x={216} lifted />
    </>
  ),
  /** Plenty of tape, and nothing under the finder. */
  search: (
    <>
      <Bars bars={[...between(0, 112), ...between(268, 1800)]} />
      <Floor />
      <path
        className="sight"
        d="M136 24h-16v16M244 24h16v16M136 160h-16v-16M244 160h16v-16M180 92h20M190 82v20"
      />
    </>
  ),
  /** What was recorded lies before the part being looked at. */
  earlier: (
    <>
      <Bars bars={between(0, 135)} />
      <Floor />
      <rect className="span" x={168} y={0} width={1700} height={176} />
      <path className="sight" d="M168 0V176" />
    </>
  ),
  /** A piece of tape is gone. */
  torn: (
    <>
      <Bars bars={LONG} />
      <Floor />
      <path
        className="gap"
        d="M128 0l12 22-12 22 12 22-12 22 12 22-12 22 12 22-12 22H272l12-22-12-22 12-22-12-22 12-22-12-22 12-22-12-22Z"
      />
    </>
  ),
  /** The window is covered. */
  shut: <Stripes from={0} to={1800} />,
  /** Requests on the tape, and an empty tool under each one. */
  tools: (
    <>
      <Bars bars={LONG.map(([x, width, height]) => [x, width, height] as const)} />
      <Floor />
      {LONG.map(([x, width]) => (
        <circle key={x} className="hollow" cx={x + width / 2} cy={162} r={4} />
      ))}
    </>
  ),
};

/** A page or panel with nothing to show, as the piece of tape that explains why. */
export function Empty({
  title,
  art,
  running,
  page,
  aside,
  children,
}: {
  title: string;
  art: keyof typeof ART;
  /** Moves the paper, for a recorder that is waiting. */
  running?: boolean;
  /** This is the whole page, so it brings the page's heading and margins. */
  page?: boolean;
  aside?: ReactNode;
  children?: ReactNode;
}) {
  const Heading = page ? 'h1' : 'h2';
  const card = (
    <section className="card blank" data-running={running || undefined}>
      <Sprockets />
      <div className="blank-tape">
        <svg width={1800} height={176} aria-hidden="true">
          {ART[art]}
        </svg>
      </div>
      <Sprockets />
      <div className="blank-body">
        <div className="blank-text">
          <Heading>{title}</Heading>
          {children}
        </div>
        {aside}
      </div>
    </section>
  );
  return page ? <div className="page">{card}</div> : card;
}

type Step = { title: string; done?: boolean; body?: ReactNode };

/** What is left to do. The first step that is not done is the one to act on. */
function Steps({ steps }: { steps: Step[] }) {
  const now = steps.findIndex((step) => !step.done);
  return (
    <ol className="todo">
      {steps.map(({ title, done, body }, index) => (
        <li key={title} data-step={done ? 'done' : index === now ? 'now' : 'later'}>
          <b>
            {title}
            {done && <span className="sr-only">, done</span>}
          </b>
          {body && !done && <div>{body}</div>}
        </li>
      ))}
    </ol>
  );
}

/** A single run that is on, before its first request. */
export function WaitingForRequest({
  capture,
  linked,
}: {
  capture: NonNullable<Status['capture']>;
  linked?: boolean;
}) {
  return (
    <Empty
      title="Waiting for the first request"
      art="loaded"
      running
      aside={
        <ol className="todo">
          <li data-step="now">
            <b>Your client sends a request</b>
            <div>
              <p>Requests appear here as they happen</p>
            </div>
          </li>
          <li data-step="later">
            <b>PaaLog forwards it unchanged</b>
            <div>
              <p>
                To <code>{capture.upstream}</code>
              </p>
            </div>
          </li>
          <li data-step="later">
            <b>The answer comes back and a copy stays here</b>
          </li>
        </ol>
      }
    >
      <p>Your client needs this address as its base URL. With paalog run it is already set</p>
      <Command>{capture.clientUrl}</Command>
      {linked && (
        <a className="button" href={`#/sessions/${capture.sessionId}`}>
          Open the session
        </a>
      )}
    </Empty>
  );
}

/** Nothing recorded on this computer yet: what is done, what is next, and what it leads to. */
export function FirstRun({ status, children }: { status: Status; children: ReactNode }) {
  const { service, capture } = status;
  const connected = service?.clients.filter((client) => client.connected) ?? [];
  const paused = service?.keep === 'nothing';
  const names = connected.map(({ label }) => label).join(' and ');
  const waiting = connected.length > 0 && !paused;
  if (capture)
    return (
      <>
        <WaitingForRequest capture={capture} linked />
        {children}
      </>
    );
  const steps: Step[] = [
    {
      title: service ? 'PaaLog is on' : 'Turn PaaLog on',
      done: Boolean(service),
      body: (
        <>
          <p>It stays on in the background, also after you close the terminal</p>
          <Command>paalog start</Command>
        </>
      ),
    },
    ...(paused
      ? [
          {
            title: 'Turn recording back on',
            body: (
              <>
                <p>It is paused, so nothing is kept</p>
                <a className="button primary" href="#/connect">
                  Choose what to keep
                </a>
              </>
            ),
          },
        ]
      : []),
    {
      title: connected.length
        ? `${names} ${connected.length > 1 ? 'are' : 'is'} connected`
        : `Connect ${CLIENT_NAMES.claude} or ${CLIENT_NAMES.codex}`,
      done: connected.length > 0,
      body: (
        <>
          <p>Once is enough. You see every change to your settings before it is made</p>
          {service && !paused && (
            <a className="button primary" href="#/connect">
              Connect a client
            </a>
          )}
        </>
      ),
    },
    {
      title: 'Send a message',
      body: (
        <>
          <p>Use your agent as you always do. The session appears here by itself</p>
          {connected.some(({ id }) => id === 'codex') && (
            <p>Restart Codex sessions that are already open</p>
          )}
          {connected.map(({ id, limit }) => limit && <p key={id}>{limit}</p>)}
        </>
      ),
    },
  ];
  return (
    <>
      <Empty
        title={waiting ? 'Waiting for the first message' : 'Record your first session'}
        art="loaded"
        running={waiting}
        aside={<Steps steps={steps} />}
      >
        <p>
          {waiting
            ? 'The tape is loaded and PaaLog is listening. It starts with the next message you send'
            : paused
              ? 'The tape is loaded, and recording is paused. Turn it back on and your sessions appear here'
              : 'The tape is loaded. PaaLog keeps every request your agent sends, on this computer only'}
        </p>
        <p>
          Only one run, or another client? <a href="#/connect">Get the command for your client</a>
        </p>
        {!waiting && (
          <p>
            Rather look around first? <code>paalog demo</code> opens made-up sessions
          </p>
        )}
      </Empty>
      {children}
    </>
  );
}

// prettier-ignore
const CHANNELS: Array<[string, string, number[]]> = [
  ['Estimated cost', 'What each day cost, and which model it went to', [3, 5, 4, 8, 6, 2, 1, 5, 7, 9, 6, 8, 3, 2, 6, 10, 7, 5]],
  ['Sessions', 'How often you used your agents', [2, 3, 3, 5, 4, 1, 1, 3, 4, 6, 5, 5, 2, 1, 4, 6, 5, 4]],
  ['Failed requests', 'Errors and rate limits, on the day they happened', [0, 0, 0, 0, 3, 0, 0, 0, 0, 0, 0, 6, 0, 0, 0, 0, 0, 0]],
  ['First response', 'How long you waited for the first word', [4, 4, 5, 4, 7, 4, 4, 5, 4, 5, 6, 9, 5, 4, 4, 5, 4, 4]],
  ['Read from cache', 'Input that cost a fraction of the full price', [5, 6, 6, 8, 8, 7, 7, 8, 9, 9, 8, 9, 9, 8, 9, 10, 9, 9]],
];

/** The overview's channels before there is anything in them. */
export const ChannelPreview = () => (
  <Card
    title="What this page will show"
    className="preview"
    aside={<span className="quiet">Example shapes</span>}
  >
    <dl>
      {CHANNELS.map(([name, text, values]) => (
        <div key={name}>
          <dt>{name}</dt>
          <dd>{text}</dd>
          <dd className="shape" aria-hidden="true">
            {values.map((value, index) => (
              <i key={index} style={{ height: `${value * 10}%` }} />
            ))}
          </dd>
        </div>
      ))}
    </dl>
  </Card>
);

const SPECIMEN: Bar[] = [
  [0, 44, 44],
  [48, 30, 62],
  [82, 62, 70],
  [236, 40, 78],
  [280, 24, 82, true],
  [308, 58, 86],
  [370, 30, 108],
];

/** How to read the outline every session gets. */
export const TapeKey = () => (
  <Card
    title="How to read a session"
    className="tape-key"
    aside={<span className="quiet">Example</span>}
  >
    <div>
      <svg viewBox="0 0 402 176" aria-hidden="true">
        <Bars bars={SPECIMEN} />
        <Floor to={402} />
        <path className="ruler" d={`M82.5 156v8h62v-8M190 156v8M388.5 34v-6`} />
        {(
          [
            [113, 168, 1],
            [385, 24, 2],
            [190, 168, 3],
            [292, 50, 4],
          ] as const
        ).map(([x, y, label]) => (
          <g key={label} transform={`translate(${x} ${y - 6})`}>
            <circle r={9} />
            <text y={4} textAnchor="middle">
              {label}
            </text>
          </g>
        ))}
      </svg>
      <ol>
        <li>
          <b>Every bar is a request</b>
          <span>The wider it is, the longer the answer took</span>
        </li>
        <li>
          <b>Height is context</b>
          <span>Bars that keep growing mean your agent carries more along each time</span>
        </li>
        <li>
          <b>Gaps are the time between</b>
          <span>Your agent ran a tool, or waited for you</span>
        </li>
        <li>
          <b>Red failed</b>
          <span>Open the session to see the error your client saw</span>
        </li>
      </ol>
    </div>
  </Card>
);

/** The two sides of a comparison, with the ones that are missing left open. */
export function ComparePreview({ session }: { session?: SessionCard }) {
  return (
    <>
      <div className="pickers">
        <div className="picker" data-side="a" data-open={!session || undefined}>
          <b>{session ? titleOf(session) : 'First session'}</b>
          <Strip marks={session?.strip ?? []} />
          <p className="quiet">
            {session ? (
              <a href={`#/sessions/${session.id}`}>Open session</a>
            ) : (
              'The way you do it now'
            )}
          </p>
        </div>
        <div className="picker" data-side="b" data-open>
          <b>Second session</b>
          <Strip marks={[]} />
          <p className="quiet">The same task, with one thing changed</p>
        </div>
      </div>
      <section className="card blank">
        <div className="blank-body">
          <div className="blank-text">
            <h2>{session ? 'One more session to compare' : 'Comparing needs two sessions'}</h2>
            <p>
              Give your agent the same task twice and change one thing in between. Then you know
              what made the difference
            </p>
            <a className="button primary" href="#/connect">
              Record a session
            </a>
          </div>
          <dl className="ideas">
            <div>
              <dt>Another model</dt>
              <dd>Is the larger one worth its price for this task?</dd>
            </div>
            <div>
              <dt>Another prompt</dt>
              <dd>Does naming the file save the search for it?</dd>
            </div>
            <div>
              <dt>Fewer tools</dt>
              <dd>How much context do their descriptions take up?</dd>
            </div>
          </dl>
        </div>
      </section>
    </>
  );
}
