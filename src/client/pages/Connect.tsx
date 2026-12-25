import { useState } from 'react';
import type { ClientState, Keep } from '../../shared/contracts';
import { type Provider, type Status, send } from '../api';
import { Card } from '../charts';
import { useApi, useTitle } from '../hooks';
import { Command, Dialog, Problem, State } from '../ui';

const STATUS: Record<Provider['status'], string> = {
  tested: 'Protocol tested',
  experimental: 'Experimental',
  unverified: 'Not verified yet',
  unsupported: 'Not supported',
};
const ORDER = ['anthropic', 'openai', 'openrouter', 'ollama', 'lmstudio', 'deepseek'];
const rank = (provider: Provider) => ORDER.indexOf(provider.id) + 1 || ORDER.length + 1;

export function ConnectPage({
  status,
  reload: refresh,
}: {
  status: Status;
  reload: () => Promise<void>;
}) {
  useTitle('Connect');
  const { data, error, reload } = useApi<{ providers: Provider[] }>('/capabilities');
  const [id, setId] = useState('anthropic');
  const [metadata, setMetadata] = useState(false);
  const providers = (data?.providers ?? [])
    .filter((item) => item.status !== 'unsupported')
    .sort((a, b) => rank(a) - rank(b));
  const provider = providers.find((item) => item.id === id);
  const flags = provider
    ? [
        `--provider ${provider.id}`,
        ...(provider.upstream ? [] : ['--upstream https://api.example.com']),
        ...(metadata ? ['--capture metadata'] : []),
      ].join(' ')
    : '';

  return (
    <div className="page connect">
      <header className="page-head">
        <div>
          <h1>Connect a client</h1>
          <p className="quiet">
            PaaLog forwards every request unchanged and keeps a copy on this computer
          </p>
        </div>
      </header>
      <AlwaysOn status={status} refresh={refresh} />
      {status.capture && (
        <section className="card live-capture">
          <h2>
            <State state="streaming" /> <span>through this address</span>
          </h2>
          <Command>{status.capture.clientUrl}</Command>
          <p className="quiet">
            Forwarding to <code>{status.capture.upstream}</code>.{' '}
            <a href={`#/sessions/${status.capture.sessionId}`}>Open the session</a>
          </p>
        </section>
      )}
      <div className="once">
        <h2>Record a single run</h2>
        <p className="quiet">
          For any other client, or when you only want one session. Nothing stays connected
        </p>
      </div>
      {error && <Problem error={error} retry={reload} />}
      {provider && (
        <>
          <ol className="route" aria-label="Where your requests go">
            <li>
              <b>Your client</b>
              <span className="quiet">
                Uses <code>{provider.envVar ?? 'a base URL setting'}</code>
              </span>
            </li>
            <li data-here>
              <b>PaaLog</b>
              <code>{`127.0.0.1:4318${provider.clientPath ?? ''}`}</code>
            </li>
            <li>
              <b>{provider.label}</b>
              <code>{provider.upstream ?? 'the address you give'}</code>
            </li>
          </ol>
          <div className="columns even">
            <div className="stack">
              <Card title="Where does your client send requests?">
                <div className="providers" role="radiogroup" aria-label="Provider">
                  {providers.map((item) => (
                    <label key={item.id}>
                      <input
                        type="radio"
                        name="provider"
                        checked={item.id === id}
                        onChange={() => setId(item.id)}
                      />
                      <span>{item.label}</span>
                    </label>
                  ))}
                </div>
                <p className="card-note">
                  {STATUS[provider.status]}. {provider.note}
                </p>
              </Card>
              <Card title="What to keep">
                <fieldset className="choices">
                  <legend className="sr-only">What to keep</legend>
                  <label>
                    <input
                      type="radio"
                      name="run-capture"
                      checked={!metadata}
                      onChange={() => setMetadata(false)}
                    />
                    <span>
                      Prompts and responses
                      <small>
                        Known credential patterns are removed first. Other private text is kept as
                        sent
                      </small>
                    </span>
                  </label>
                  <label>
                    <input
                      type="radio"
                      name="run-capture"
                      checked={metadata}
                      onChange={() => setMetadata(true)}
                    />
                    <span>
                      Timings and sizes only
                      <small>No text is stored, so tool calls and context cannot be reviewed</small>
                    </span>
                  </label>
                </fieldset>
                <p className="card-note">
                  Stored in <code>{status.dataDir}</code>. PaaLog sends nothing anywhere except your
                  requests to the API you chose
                </p>
              </Card>
            </div>
            <div className="stack">
              <Card title="Run your client through PaaLog">
                <Command>{`paalog run ${flags} -- ${provider.example ?? 'your-command'}`}</Command>
                <p className="card-note">
                  Best for command-line clients. PaaLog sets{' '}
                  <code>{provider.envVar ?? 'the base URL'}</code>, starts the command and stops
                  recording when it exits
                </p>
              </Card>
              <Card title="Or point a running client at PaaLog">
                <Command>{`paalog proxy ${flags}`}</Command>
                <p className="card-note">
                  Best for editors and apps with a base URL setting. Start the proxy, then use the
                  address it prints, usually{' '}
                  <code>{`http://127.0.0.1:4318${provider.clientPath ?? ''}`}</code>
                </p>
              </Card>
            </div>
          </div>
        </>
      )}
    </div>
  );
}

const KEEP: Array<[Keep, string, string]> = [
  ['content', 'Prompts and responses', 'Known credential patterns are removed first'],
  ['metadata', 'Timings and sizes only', 'No text is stored'],
  ['nothing', 'Nothing for now', 'Clients keep working, and nothing is recorded'],
];

/** The clients that stay connected, drawn as the inputs of the recorder. */
function AlwaysOn({ status, refresh }: { status: Status; refresh: () => Promise<void> }) {
  const [asking, setAsking] = useState<ClientState | null>(null);
  const [error, setError] = useState<Error>();
  const [left, setLeft] = useState<string | null>(null);
  const { service } = status;
  const change = async (path: string, body: unknown) => {
    setError(undefined);
    await send('POST', path, body);
    await refresh();
  };
  if (!service)
    return (
      <Card title="Record every session" className="always">
        <p className="quiet">
          Keep PaaLog on and connect Claude Code or Codex once. After that every session appears by
          itself, side by side
        </p>
        <Command>paalog start</Command>
      </Card>
    );
  return (
    <Card title="Record every session" className="always">
      <p className="quiet">Connect a client once. Every session it starts appears by itself</p>
      <ul className="inputs" data-paused={service.keep === 'nothing' || undefined}>
        {service.clients.map((client) => (
          <li key={client.id} data-on={client.connected || undefined}>
            <span className="jack" aria-hidden="true" />
            <div className="who">
              <b>{client.label}</b>
              <span className="quiet">
                {client.connected
                  ? service.keep === 'nothing'
                    ? 'Connected, recording is paused'
                    : 'Connected'
                  : (client.problem ?? 'Not connected')}
              </span>
            </div>
            <i className="cable" aria-hidden="true" />
            <code>{new URL(client.upstream).host}</code>
            {client.connected ? (
              <button
                type="button"
                className="button"
                aria-label={`Disconnect ${client.label}`}
                onClick={() =>
                  change(`/clients/${client.id}`, { connected: false }).then(
                    () => setLeft(client.label),
                    (reason) => setError(reason as Error),
                  )
                }
              >
                Disconnect
              </button>
            ) : (
              <button
                type="button"
                className="button primary"
                aria-label={`Connect ${client.label}`}
                disabled={Boolean(client.problem)}
                onClick={() => {
                  setLeft(null);
                  setAsking(client);
                }}
              >
                Connect
              </button>
            )}
          </li>
        ))}
      </ul>
      {service.clients.map(
        ({ id, limit }) =>
          limit && (
            <p className="card-note" key={id}>
              {limit}
            </p>
          ),
      )}
      {error && <Problem error={error} />}
      {left && (
        <p className="card-note" role="status">
          {left} is disconnected and its settings are back as they were. Restart sessions that are
          still open, because they hold on to the old address
        </p>
      )}
      <fieldset className="keep">
        <legend>What to keep</legend>
        {KEEP.map(([keep, label, note]) => (
          <label key={keep}>
            <input
              type="radio"
              name="keep"
              checked={service.keep === keep}
              onChange={() =>
                change('/service', { keep }).catch((reason) => setError(reason as Error))
              }
            />
            <span>
              {label}
              <small>{note}</small>
            </span>
          </label>
        ))}
      </fieldset>
      {service.clients.some((client) => client.connected) && (
        <p className="card-note">
          {service.startsAtLogin
            ? 'PaaLog starts when you log in, because connected clients need it.'
            : 'Connected clients need PaaLog. After a restart, run paalog start before you use them.'}{' '}
          To turn it off and disconnect everything, run <code>paalog stop</code>
        </p>
      )}
      {asking && (
        <ConnectDialog
          client={asking}
          onClose={() => setAsking(null)}
          connect={() => change(`/clients/${asking.id}`, { connected: true })}
        />
      )}
    </Card>
  );
}

/** Shows the exact change before making it, since the file belongs to another program. */
function ConnectDialog({
  client,
  connect,
  onClose,
}: {
  client: ClientState;
  connect: () => Promise<void>;
  onClose: () => void;
}) {
  const [error, setError] = useState<Error>();
  const [busy, setBusy] = useState(false);
  return (
    <Dialog title={`Connect ${client.label}?`} onClose={onClose}>
      <p>
        PaaLog adds this to <code>{client.file}</code>
      </p>
      <pre className="change">{client.line}</pre>
      <p>
        {client.label} then sends its requests through PaaLog, which forwards them unchanged to{' '}
        <code>{client.upstream}</code>. It cannot work while PaaLog is off, so PaaLog also starts
        when you log in where the system allows it. Disconnect puts the file back
      </p>
      {client.id === 'codex' && <p>Restart Codex sessions that are already open</p>}
      {client.limit && <p>{client.limit}</p>}
      {error && <Problem error={error} />}
      <footer>
        <button type="button" className="button" onClick={onClose}>
          Cancel
        </button>
        <button
          type="button"
          className="button primary"
          disabled={busy}
          onClick={() => {
            setBusy(true);
            connect().then(onClose, (reason) => {
              setError(reason as Error);
              setBusy(false);
            });
          }}
        >
          Connect {client.label}
        </button>
      </footer>
    </Dialog>
  );
}
