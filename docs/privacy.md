# Privacy and security

## What is stored

| Recorded                                                        | `--capture content`  | `--capture metadata` |
| --------------------------------------------------------------- | -------------------- | -------------------- |
| Time, duration, status, method, path without its query          | Yes                  | Yes                  |
| Address of the provider, IP addresses and ports of both ends    | Yes                  | Yes                  |
| Model name, token counts, body sizes                            | Yes                  | Yes                  |
| Prompts, responses, tool calls and results, up to 2 MB per body | Yes, after redaction | No                   |
| Session title, one-line request summaries and text for search   | Yes, after redaction | No                   |
| Request and response headers                                    | No                   | No                   |

Sessions live in an SQLite database in `~/.paalog`, which only your user account can read. It is not encrypted. `paalog sessions delete` and `paalog prune` remove sessions. To remove everything, delete the folder.

## Files PaaLog changes

`paalog run` and `paalog proxy` change nothing outside the data folder. Connecting a client changes these files, and disconnecting undoes it:

- The client's settings file, by the entries PaaLog shows you before it adds them. [Connecting clients](clients.md#stay-connected) names the files.
- `~/.config/systemd/user/paalog.service` on Linux, with a link in `default.target.wants`, or `~/Library/LaunchAgents/paalog.plist` on macOS. They start PaaLog when you log in.

Lists in Claude's settings that were on one line can come back spread over several. PaaLog remembers the previous address and nothing else from those settings. To show where Codex sends its requests, it looks at which kind of login `auth.json` holds. It never stores or shows the values.

## Redaction

Before a body is saved, PaaLog removes values under keys such as `password` and `api_key`, and text that matches common credential formats: API keys, bearer tokens, private keys, JWTs, cloud keys and passwords in URLs. A value under a key named `token` is removed when it looks like a credential.

Redaction is a safety net. It cannot recognize a password written in a sentence, a customer name or private source code. The request that goes to your provider is not changed.

## Sharing a session

`paalog export` and the Export button leave out prompts, responses, the automatic title and request summaries by default. The IP addresses and ports of connections are left out. The provider's host name is included, and so is its port if you gave one. The session name, tags, outcome and findings are included, and findings can name the tools your agent called. Your notes are never included. A full export asks for confirmation. Read the file before you send it to anyone.

## Network

- The recorder and the dashboard listen on `127.0.0.1` only.
- `paalog run` and `paalog proxy` forward to one address, fixed when they start. With `paalog start`, each connected client has an address of its own that a request cannot change. Codex has two, one for API keys and one for ChatGPT sign-ins. PaaLog is not an open proxy. It does not follow redirects, retry requests or intercept TLS.
- While Claude Code is connected, its telemetry goes to PaaLog on your computer. It holds your prompts and Claude's answers. PaaLog keeps what the desktop app reports, by the rules above, and discards the rest.
- Both reject requests from web pages on other sites, and requests with an unexpected `Host` header.
- The dashboard opens through a link with a one-time secret, which it trades for a cookie. The link works until you stop PaaLog, so do not share it. While PaaLog stays on, the secret is also in `service.json` in the data folder, which only your user account can read.
- The dashboard loads no fonts, scripts or images from other hosts.

These limits do not protect you from software running under your own user account. It can read the database directly, as it can any other file of yours.

On a computer you share, two more limits apply. Other accounts cannot read your recordings, but the recorder's ports ask for no password, so a program under another account can send requests through them and add recordings. It would still need its own credentials. And while a client is connected and PaaLog is off, another program could take port 4316 and receive what the client sends, including its credentials. Disconnect clients when you turn PaaLog off for long. `paalog stop` does that for you.

Report a vulnerability as described in [SECURITY.md](../SECURITY.md).
