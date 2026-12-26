<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="public/paalog-wordmark-light.svg">
    <img src="public/paalog-wordmark.svg" alt="PaaLog" width="320">
  </picture>
</p>

<p align="center">See what your AI agent costs, which steps it repeats, and what it really sends.</p>

<p align="center"><a href="https://paalog.abubunamay.com">Website</a> · <a href="https://paalog.abubunamay.com/guide.html">Guide</a> · <a href="https://paalog.abubunamay.com/docs.html">Documentation</a> · <a href="https://www.npmjs.com/package/paalog">npm</a></p>

PaaLog is a flight recorder for AI agents. It sits between a client such as Claude Code and its API, forwards every request, and keeps a copy on your computer. You read that copy in a local dashboard. There is no account, no cloud and no telemetry.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/overview-dark.png">
  <img src="docs/images/overview-light.png" alt="The overview: a recording of the last 30 days with cost by model, sessions, failures, response time and cache use on one time axis, beside a sidebar with recent sessions as a tape">
</picture>

## What it shows you

- **What it all costs.** The overview adds up cost, tokens, speed and failures by day and by model, for any period from a day to all time. Point at a day to read every measure at once, or click it to open its sessions.
- **Patterns worth a look.** Repeated tool calls, repeated failures, oversized results that stay in context, and slow first responses. Each finding links to the requests behind it, shows where in the session it happened, suggests what to try and says what it cannot prove.
- **What happened in a session.** The summary has what you asked, the last answer, where the money and time went, what filled the context and what to look at first.
- **What is new in each request.** Agents resend the whole conversation every time. PaaLog folds away what an earlier request already carried.
- **Where the time and tokens went.** A flight recording draws context size, cache use, waiting time and tool calls over one time axis.
- **Where your prompts go.** The Endpoints tab shows the exact address behind each model request, live: a local model or a provider online, its IP, and whether the connection is encrypted.
- **How two runs differ.** Compare cost, time, context, tools, findings and answers side by side, request by request.
- **What you made of it.** Pin a note to the request it is about, and keep a logbook of what to change next time.
- **What to show someone else.** Export a session as one HTML page with the recording, costs and findings. It needs no PaaLog and no internet connection to read.

<img src="docs/images/findings.png" alt="A finding in a session: the requests behind it pinned on the timeline, a list of findings, and a report with what to try and the time, tokens and cost involved">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/session-dark.png">
  <img src="docs/images/session-light.png" alt="A session summary: cost, duration and cache figures, a flight recording of eight requests, the prompt and answer, and cost and time breakdowns">
</picture>

## Try it

You need [Node.js](https://nodejs.org) 24 or newer. The automated tests pass on Linux, macOS and Windows. With real clients and accounts, PaaLog has been confirmed on Linux only, so please [tell us](https://github.com/AbubakarBunamay/paalog/issues) how it goes on macOS and [Windows](docs/troubleshooting.md#windows).

```bash
npm install -g paalog
paalog demo
```

The demo opens sample sessions and contacts no provider.

To run it from a clone instead:

```bash
git clone https://github.com/AbubakarBunamay/paalog.git
cd paalog
npm install
npm run build
npm link
```

## Record every session

Turn PaaLog on, then connect the clients you use:

```bash
paalog start
```

The dashboard opens on its **Connect** page. Press **Connect** next to Claude Code or Codex, or do the same from a terminal with `paalog connect claude`. From then on, every session appears by itself, several at a time and side by side. For Claude that covers any terminal, the VS Code extension and Code sessions in the Claude desktop app. Codex works with an API key or a ChatGPT sign-in. A session you resume continues its recording.

Connecting adds a few lines to the client's own settings file, and PaaLog shows you them first. A connected client needs PaaLog to be on, so PaaLog also starts when you log in. `paalog disconnect claude` puts the file back, and `paalog stop` disconnects everything and turns PaaLog off. To turn it off and on again without disconnecting, use `paalog restart`. [Connecting clients](docs/clients.md#stay-connected) has the details.

## Record one session

To record a single run, or a client that cannot stay connected, put PaaLog in front of the command you already use:

```bash
paalog run --provider anthropic -- claude
```

PaaLog starts the command with its base URL pointed at the recorder, opens the dashboard and stops recording when the command exits. The dashboard stays open so you can read the result, until you press Ctrl+C. In scripts, or with `--no-open` or `--no-keep-open`, PaaLog exits with the command.

For an editor or app with a base URL setting, start the recorder on its own and enter the address it prints:

```bash
paalog proxy --provider ollama
```

The **Connect** page builds these commands for you. [Connecting clients](docs/clients.md) lists every provider preset and how far each has been tested. PaaLog cannot see traffic that does not pass through it.

## Commands

| Command                             | What it does                                          |
| ----------------------------------- | ----------------------------------------------------- |
| `paalog demo`                       | Open sample sessions                                  |
| `paalog start`                      | Stay on in the background and open the dashboard      |
| `paalog connect <claude or codex>`  | Record every session of a client                      |
| `paalog disconnect [client]`        | Put back a client's settings, or all of them          |
| `paalog status`                     | Show whether PaaLog is on and what is connected       |
| `paalog restart`                    | Turn PaaLog off and on again; clients stay connected  |
| `paalog stop`                       | Disconnect everything and turn PaaLog off             |
| `paalog run [options] -- <command>` | Run a command and record its API traffic              |
| `paalog proxy [options]`            | Record any client you point at the printed address    |
| `paalog open [session-id]`          | Review saved sessions                                 |
| `paalog sessions`                   | List sessions                                         |
| `paalog sessions show <id>`         | List the requests in a session, with their IDs        |
| `paalog sessions delete <id>`       | Delete a session                                      |
| `paalog export <id> --out <file>`   | Save a session without prompts or responses           |
| `paalog import <file>`              | Check an exported session, then add it with `--yes`   |
| `paalog compare <id> <id>`          | Compare two sessions                                  |
| `paalog diff <request> <request>`   | Show what changed in the context between two requests |
| `paalog prune --older-than <days>`  | List old sessions, then delete them with `--yes`      |
| `paalog providers`                  | List provider presets                                 |
| `paalog doctor`                     | Check that this computer can run PaaLog               |

The start of an ID is enough when it is unique. For `diff`, a request can also be a session ID and a number, such as `'ses_1a2b3c4d#3'`.

Run `paalog <command> --help` for the options. Commands that list, compare or import accept `--json`.

## Privacy

Prompts and responses can contain anything your agent can read, so treat recordings as sensitive.

- Recordings stay in `~/.paalog` on your computer. PaaLog connects only to the API you choose.
- Request headers, including API keys, are forwarded and never stored.
- Known credential patterns are removed from prompts and responses before they are saved. This catches common formats, not every secret.
- PaaLog changes another program's settings only when you connect it, and shows the change first.
- `--capture metadata` stores timings, sizes and token counts, and no text.
- Exports leave out prompts and responses unless you ask for them.

[Privacy and security](docs/privacy.md) covers the details and the limits.

## Settings

| Variable                | Default                  | Purpose                      |
| ----------------------- | ------------------------ | ---------------------------- |
| `PAALOG_DATA_DIR`       | `~/.paalog`              | Where sessions are stored    |
| `PAALOG_DASHBOARD_PORT` | 4317, or the next free   | Dashboard port               |
| `PAALOG_PROXY_PORT`     | 4318, or the next free   | Port your client connects to |
| `PAALOG_UPSTREAM`       | from the provider preset | API address to forward to    |

Costs use published list prices. Add or correct a model in `~/.paalog/pricing.json`, in US dollars per million tokens:

```json
{ "my-model": { "input": 0.5, "output": 1.5, "cacheRead": 0.05 } }
```

## Documentation

- [Connecting clients](docs/clients.md)
- [Privacy and security](docs/privacy.md)
- [Troubleshooting](docs/troubleshooting.md)
- [How it works](docs/architecture.md)
- [Contributing](CONTRIBUTING.md)

## License

Copyright (C) 2026 Abubakar Bunamay. PaaLog is free software under the [GNU Affero General Public License, version 3 only](LICENSE).

Use it for anything, at work too, and change it as you like. If you pass on a changed version, or let people use one over a network, you have to give them its source under the same license. That is deliberate. PaaLog is built in the open, so what grows out of it should be open as well: no closed clones, and improvements that everyone can see and use.

What you record and export is yours. The license covers the tool, not your data.

The dashboard bundles React, Lucide icons, Zod and IBM Plex. Their licenses ship in `dist/THIRD_PARTY_LICENSES.txt`.
