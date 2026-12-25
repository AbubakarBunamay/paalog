# Connecting clients

PaaLog records a client when two things are true: the client lets you change its API base URL, and it speaks HTTP to that address.

## Stay connected

Claude Code and Codex can stay connected, so that every session is recorded.

```bash
paalog connect claude
```

| Client      | File                                                  | What is added                                                                       |
| ----------- | ----------------------------------------------------- | ----------------------------------------------------------------------------------- |
| Claude Code | `~/.claude/settings.json`, or in `$CLAUDE_CONFIG_DIR` | `ANTHROPIC_BASE_URL` and the [telemetry settings](#claude-desktop-app), under `env` |
| Codex       | `~/.codex/config.toml`, or in `$CODEX_HOME`           | `openai_base_url`                                                                   |

PaaLog shows the change and asks before making it. If an address was already set, PaaLog forwards to that address, and puts it back when you disconnect. An address, telemetry or cloud provider that only your shell sets would be lost, so PaaLog asks you to move it into the settings file first.

- **PaaLog has to be on.** While connected, the client cannot reach a model without it. PaaLog therefore starts when you log in, through a systemd user unit on Linux or a launch agent on macOS. Elsewhere, run `paalog start` after a restart.
- **Open sessions.** Claude Code sessions that are already open appear from their next message. Restart open Codex sessions. After disconnecting, restart open sessions of either one, because they hold on to the old address.
- **One session, one recording.** Requests are grouped by the session ID the client sends. A recording ends after five quiet minutes and continues if you resume the session.
- **What to keep.** Choose prompts and responses, timings only, or nothing for now on the Connect page, or with `paalog start --capture <mode>`. It applies at once to every connected client.
- **Single runs still work.** `paalog run` keeps its own recording while the client is connected.
- **Codex sign-ins.** An API key and a ChatGPT sign-in both work. PaaLog sends each to the address Codex itself would use: `api.openai.com` or `chatgpt.com`. It refuses to connect Codex when `config.toml` sets its own `model_provider`.
- **Claude Code** turns off a few features, such as Remote Control, while it uses another address. Bedrock, Vertex and Foundry setups cannot be connected.
- **Restarting.** `paalog restart` turns PaaLog off and on again and keeps clients connected. An answer that is still arriving is cut off. `paalog stop` followed by `paalog start` leaves every client disconnected.

Connected clients use port 4316. If something else needs it, `paalog start --port <number>` moves PaaLog and reconnects the clients. It refuses a port that another program uses, because clients send their credentials there.

The Claude Code extension for VS Code uses the same settings file, so connecting Claude Code covers it too. This was confirmed with version 2.1.337 of the extension on Linux.

### Claude desktop app

Code sessions in the Claude desktop app send their requests straight to Anthropic, whatever address the settings name. PaaLog records them another way. Claude Code can report each request and answer through its telemetry, and connecting points those reports at PaaLog on your computer.

- Start a new session in the app after connecting. To pick up a conversation that is already open, quit the app and open it again.
- These sessions keep working while PaaLog is off, and are not recorded then.
- PaaLog does not see their connection, so the Endpoints tab shows no IP address or encryption. Anthropic leaves the text of Claude's thinking out of the reports.
- If your Claude settings already send telemetry somewhere else, PaaLog leaves them alone and does not record the desktop app.
- Ordinary chats in the app are not covered. Neither is the ChatGPT desktop app.

This was confirmed on Linux with the desktop app and a real account. Nobody has confirmed it on macOS or Windows yet.

## Record a single run

**Run the client through PaaLog.** Best for command-line clients.

```bash
paalog run --provider anthropic -- claude
```

PaaLog sets the client's base URL variable for that one process. It changes no configuration files. Everything after `--` is your command. The exit code is passed on.

**Point the client at PaaLog.** Best for editors and long-running apps.

```bash
paalog proxy --provider openai
```

Enter the printed client URL as the base URL in your client. OpenAI-style clients expect it to end in `/v1`, and the printed address includes that.

## Providers

| Preset                 | Base URL variable    | Status          |
| ---------------------- | -------------------- | --------------- |
| `anthropic`            | `ANTHROPIC_BASE_URL` | Experimental    |
| `openai`               | `OPENAI_BASE_URL`    | Experimental    |
| `anthropic-compatible` | `ANTHROPIC_BASE_URL` | Protocol tested |
| `openai-compatible`    | `OPENAI_BASE_URL`    | Protocol tested |
| `hermes-proxy`         | `OPENAI_BASE_URL`    | Experimental    |
| `openclaw`             | `OPENAI_BASE_URL`    | Experimental    |
| `openrouter`           | `OPENAI_BASE_URL`    | Unverified      |
| `deepseek`             | `DEEPSEEK_BASE_URL`  | Unverified      |
| `ollama`               | `OPENAI_BASE_URL`    | Unverified      |
| `lmstudio`             | `OPENAI_BASE_URL`    | Unverified      |

- **Protocol tested** means automated tests cover the request and response format against a fake server. It says nothing about a particular client.
- **Experimental** means the setup is implemented but has not been checked across real clients and accounts.
- **Unverified** means it should work from the provider's documentation, and nobody has confirmed it.

If you confirm one, please open an issue with the client name and version.

The `-compatible` presets and `openclaw` need an address:

```bash
paalog run --provider openai-compatible --upstream https://api.example.com/v1 -- my-agent
```

If your client reads a different variable, name it with `--env-var`. PaaLog also sets `PAALOG_PROXY_URL` in every command it runs.

## Codex

Codex ignores `OPENAI_BASE_URL`, so PaaLog gives it the address another way:

```bash
paalog run --provider openai -- codex
```

PaaLog adds a provider named `paalog` with Codex's `-c` option, for that run only. Your `config.toml` is not changed. It steps aside when your command already sets `model_provider`, `openai_base_url` or `--oss`.

- Sign in with ChatGPT, save an API key with `codex login`, or set `OPENAI_API_KEY`.
- Codex keeps a separate history for each provider, so `codex resume` lists these runs under `paalog`.
- When a script or package runner starts Codex, PaaLog cannot see it. Start Codex directly.

## Tested with

These clients were recorded against a fake API on Linux in December 2026: Claude Code, Codex, OpenCode and Aider.

With real accounts on Linux, these were confirmed: the Claude Code extension for VS Code, Code sessions in the Claude desktop app, and Codex with a ChatGPT sign-in.

## What is understood

PaaLog reads the Anthropic Messages, OpenAI Chat Completions and OpenAI Responses formats, streamed or not. Other HTTP requests are forwarded and recorded with their raw bodies.

## What cannot be recorded

- WebSocket connections. PaaLog answers them with 426, and clients that support HTTP usually fall back to it.
- Logins that send traffic to a fixed address.
- Networks that only allow connections through a company proxy. PaaLog connects to the provider itself and does not use `HTTPS_PROXY`. If `HTTP_PROXY` is set, add `127.0.0.1` to `NO_PROXY` so that clients can reach PaaLog.
- Claude Code with Amazon Bedrock, Google Vertex AI or Microsoft Foundry.
- Clients with no base URL setting. PaaLog does not intercept TLS.
- Anything the client does locally, unless it appears in a request.
