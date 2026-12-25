# How it works

```
your client ──► recorder :4318 ──► your API
                    │
                    ▼
              ~/.paalog (SQLite)
                    ▲
                    │
 your browser ──► dashboard :4317
```

One Node.js process runs both servers. `paalog start` keeps that process in the background, with a recorder on port 4316 that serves every connected client. `paalog open` runs only the dashboard, and can run next to a recording process because SQLite handles the sharing.

## Recording

`src/server/proxy.ts` streams bytes in both directions as they arrive and copies up to 2 MB of each body for later. Three rules shape it:

- **The client comes first.** A storage error is reported once in the terminal, and forwarding continues.
- **The upstream is fixed by you.** Nothing in a request can change where it goes. Connected clients are told apart by the first part of the path, such as `/claude`, and each has its own address.
- **A disconnect travels both ways.** If the client leaves, the upstream request is cancelled, so the provider stops generating.

When a response ends, `decode.ts` decompresses the copy, `adapters.ts` reads the model and usage, and `redact.ts` removes credentials before anything is written.

## Staying on

- `createServiceProxy` in `src/server/proxy.ts` gives each client session its own recorder, by the session ID in the client's headers. It closes one after five quiet minutes and reopens it when the session goes on.
- `src/server/telemetry.ts` reads what the Claude desktop app reports, as OTLP log records in JSON, and turns each request and answer into a recording. The app cannot be pointed at a proxy.
- `src/server/connections.ts` edits the settings of Claude Code and Codex. It replaces a file in one step, follows links, and leaves a file it cannot read alone.
- `src/server/service.ts` starts, finds and stops the background process. `src/server/login-item.ts` writes the file that starts it at login.

## Reading

- `src/shared/conversation.ts` turns the three supported formats into one shape: turns made of parts. Formats it does not know stay visible as raw text.
- `src/server/analysis.ts` holds the rules behind findings. Each rule is deterministic, links to its evidence and states its limits. No model is involved.
- `src/server/pricing.ts` holds list prices and the date they were checked.
- `src/server/insights.ts` adds up requests for the overview, the session list and the session summary. The arithmetic is in `src/shared/insights.ts`, so the server and the dashboard use the same numbers. Nothing is stored: totals are computed when a page asks.
- `src/server/exporter.ts` decides what an export holds, and `src/server/report.ts` draws it as one HTML page without scripts. `src/shared/exchange.ts` checks files that are imported.
- `src/server/storage.ts` owns the database, its migrations and the event log that drives live updates.

## Dashboard

`src/server/dashboard.ts` serves the built client and a JSON API under `/api/v1`, and streams changes as server-sent events. `src/client` is a small React app with hash routes. Charts are drawn as SVG in `charts.tsx`, `Recorder.tsx`, `SessionTape.tsx` and `Flight.tsx`, without a chart library. Hidden tabs close their event stream, since browsers allow only six connections per host.

## Decisions

- **`node:sqlite` instead of a native module.** Nothing to compile during installation. It is why PaaLog needs Node.js 24.
- **A base URL instead of TLS interception.** No certificates to install, and only the client you choose is recorded. The cost is that some clients cannot be recorded.
- **Two runtime dependencies.** `commander` parses the command line and `zod` checks imported files and API input.
