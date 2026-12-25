import { Globe, Laptop, Router } from 'lucide-react';
import { Fragment, useState } from 'react';
import {
  destinations,
  hostOf,
  phases,
  type Place,
  placeOf,
  placeOfRequest,
  urlOf,
} from '../../shared/network';
import type { PricedRequest, Session } from '../api';
import { Card } from '../charts';
import { bytes, duration, into, isLive, plural } from '../format';
import { go, useConnected } from '../hooks';
import { Sprockets } from '../Recorder';
import { CopyButton, ICON, RequestLink, State } from '../ui';

const PAGE = 100;
const PLACES: Record<Place, typeof Globe> = {
  'This computer': Laptop,
  'Your network': Router,
  Internet: Globe,
};

/** The endpoints that model requests went to, and how each one got there. */
export function Endpoints({
  requests,
  session,
  picked,
}: {
  requests: PricedRequest[];
  session: Session;
  /** The request in the address. */
  picked: number | null;
}) {
  const [address, setAddress] = useState<string | null>(null);
  const [all, setAll] = useState(false);
  const places = destinations(requests, session);
  // A filter for an address that is gone, such as after switching sessions, shows everything.
  const group = places.find(({ url }) => url === address);
  const listed = (group?.requests ?? requests).toReversed();
  const chosen = listed.find((request) => request.sequence === picked);
  const longest = Math.max(1, ...requests.map((request) => request.durationMs ?? 0));
  const limit = all || (chosen && listed.indexOf(chosen) >= PAGE) ? Infinity : PAGE;
  const open = (sequence: number | null) =>
    go(`/sessions/${session.id}/endpoints${sequence === null ? '' : `/${sequence}`}`, {
      replace: true,
    });
  const pick = (url: string | null) => {
    setAddress(url);
    if (chosen) open(null);
  };
  return (
    <div className="endpoints-page">
      <Path request={chosen ?? listed[0]} session={session} latest={!chosen} />
      <div className="logbook">
        <div className="stack">
          <Card title="Endpoints" aside={<span className="quiet">{places.length}</span>}>
            <ul className="found places">
              {places.length > 1 && (
                <li>
                  <button
                    type="button"
                    aria-current={!group || undefined}
                    onClick={() => pick(null)}
                  >
                    <b>All endpoints</b>
                    <small>{plural(requests.length, 'request')}</small>
                  </button>
                </li>
              )}
              {places.map(({ url, methods, requests: sent }) => {
                const failures = sent.filter(({ lifecycle }) => lifecycle === 'failed').length;
                const place = placeOfRequest(sent.at(-1)!, session);
                const Icon = PLACES[place];
                return (
                  <li key={url}>
                    <button
                      type="button"
                      aria-current={places.length === 1 || group?.url === url || undefined}
                      onClick={() => pick(url)}
                    >
                      <Icon {...ICON} />
                      <b>{url}</b>
                      <small>
                        {place}, {plural(sent.length, `${methods.join(' and ')} request`)}
                        {failures > 0 && <span className="bad">, {failures} failed</span>}
                      </small>
                    </button>
                  </li>
                );
              })}
            </ul>
          </Card>
          <Card title="What this covers">
            <p className="quiet">
              The endpoints your client calls to reach a model. Websites and servers that its tools
              visit are not listed
            </p>
          </Card>
        </div>
        <Card
          title="Requests"
          className="traffic"
          aside={
            <ul className="phase-key" aria-label="Colors">
              <li data-phase="connecting">Connecting</li>
              <li data-phase="waiting">Waiting</li>
              <li data-phase="receiving">Receiving</li>
            </ul>
          }
        >
          <ol>
            {listed.slice(0, limit).map((request) => (
              <Row
                key={request.id}
                request={request}
                session={session}
                start={requests[0].startedAt}
                longest={longest}
                open={request === chosen}
                onToggle={() => open(request === chosen ? null : request.sequence)}
              />
            ))}
          </ol>
          {listed.length > limit && (
            <button type="button" className="link more" onClick={() => setAll(true)}>
              Show all {listed.length}
            </button>
          )}
        </Card>
      </div>
    </div>
  );
}

/** Client, recorder and provider, with the real address of each. */
function Path({
  request,
  session,
  latest,
}: {
  request: PricedRequest;
  session: Session;
  latest: boolean;
}) {
  const connected = useConnected();
  const { network } = request;
  const moving = isLive(request.lifecycle) && connected;
  const host = hostOf(request, session);
  const place = placeOfRequest(request, session);
  const unreached = network && !network.server;
  // The app sends its requests itself and tells PaaLog about them afterwards.
  const reported = session.client === 'claude-desktop';
  const route = [
    {
      name: 'Your client',
      address: network?.client ?? 'Address not recorded',
      note: network?.client ? placeOf(network.client) : 'This computer',
    },
    {
      name: 'PaaLog',
      address: network?.listener ?? 'Address not recorded',
      note: network?.listener ? placeOf(network.listener) : 'This computer',
    },
    {
      name: host,
      address:
        network?.server ??
        (!network ? 'Address not recorded' : moving ? 'Connecting' : 'Never connected'),
      note: place,
    },
  ];
  const stops = reported
    ? [
        { name: 'Claude desktop app', address: 'Sends requests itself', note: 'This computer' },
        { name: host, address: 'Address not reported', note: place },
      ]
    : route;
  const secure = network?.origin.startsWith('https:');
  const legs = [
    ...(reported ? [{ label: 'Direct', detail: 'PaaLog gets a copy' }] : []),
    { label: network && 'HTTP', detail: 'Stays on this computer' },
    {
      label: network && (network.tls?.replace('TLSv', 'TLS ') ?? (secure ? 'HTTPS' : 'HTTP')),
      detail: !network
        ? null
        : unreached
          ? null
          : secure
            ? 'Encrypted'
            : place === 'This computer'
              ? 'Stays on this computer'
              : 'Not encrypted',
    },
  ];
  return (
    <section
      className="card wiring"
      aria-label="Route"
      data-moving={moving || undefined}
      data-broken={(unreached && !moving) || undefined}
    >
      <Sprockets />
      <header>
        <p>
          {latest && 'Latest: '}request {request.sequence}
        </p>
        <State state={request.lifecycle} kind="request" />
        {!isLive(request.lifecycle) && (
          <span className="quiet">
            {bytes(request.requestBytes)} sent, {bytes(request.responseBytes)} received
          </span>
        )}
      </header>
      <ol className="stations" data-reported={reported || undefined}>
        {stops.map((stop, index) => (
          <Fragment key={index}>
            <li className="station">
              <b>{stop.name}</b>
              <code>{stop.address}</code>
              <small>{stop.note}</small>
            </li>
            {index < stops.length - 1 && (
              <li className="wire">
                <span>{legs[index].label}</span>
                <i aria-hidden="true" />
                <small>{legs[index].detail}</small>
              </li>
            )}
          </Fragment>
        ))}
      </ol>
      <Sprockets />
    </section>
  );
}

function Row({
  request,
  session,
  start,
  longest,
  open,
  onToggle,
}: {
  request: PricedRequest;
  session: Session;
  start: string;
  longest: number;
  open: boolean;
  onToggle: () => void;
}) {
  const url = urlOf(request, session);
  const time = phases(request);
  const { network } = request;
  const facts: Array<[string, string | null | undefined]> = [
    ['Started', into(start, request.startedAt)],
    ['From', network?.client],
    ['Through', network?.listener],
    ['To', network && (network.server ?? 'Never connected')],
    [
      'Connection',
      network?.server &&
        (network.reused
          ? 'Already open, used again'
          : `New, ready in ${duration(network.connectMs)}`),
    ],
    ['Waiting', time && request.firstContentMs !== null ? duration(time.waiting) : null],
    ['Receiving', time && request.firstContentMs !== null ? duration(time.receiving) : null],
    ['Sent', isLive(request.lifecycle) ? null : bytes(request.requestBytes)],
    ['Received', isLive(request.lifecycle) ? null : bytes(request.responseBytes)],
  ];
  return (
    <li data-open={open || undefined} data-state={request.lifecycle}>
      <button type="button" aria-expanded={open} onClick={onToggle}>
        <span className="sequence">{request.sequence}</span>
        <span className="url">
          <b>{request.method}</b> {url}
        </span>
        <span className="status">
          {request.statusCode ?? <State state={request.lifecycle} kind="request" />}
        </span>
        <span className="phases" aria-hidden="true">
          {time &&
            (['connecting', 'waiting', 'receiving'] as const).map((phase) => (
              <i
                key={phase}
                data-phase={phase}
                style={{ width: `${(time[phase] / longest) * 100}%` }}
              />
            ))}
        </span>
        <span className="took">{duration(request.durationMs)}</span>
      </button>
      {open && (
        <div className="hop">
          <p className="full-url">
            <code>{url}</code>
            <CopyButton text={url} label="Copy address" />
          </p>
          <dl>
            {facts.map(
              ([label, value]) =>
                value && (
                  <div key={label}>
                    <dt>{label}</dt>
                    <dd>{value}</dd>
                  </div>
                ),
            )}
          </dl>
          {request.captureWarning && <p className="bad">{request.captureWarning}</p>}
          <p>
            Read what was sent in <RequestLink sessionId={session.id} sequence={request.sequence} />
          </p>
        </div>
      )}
    </li>
  );
}
