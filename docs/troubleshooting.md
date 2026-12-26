# Troubleshooting

Start with `paalog doctor`. It checks Node.js, storage and ports, and contacts no provider.

## A connected client cannot reach its API

It needs PaaLog while it is connected. Check with `paalog status`, then turn PaaLog on:

```bash
paalog start
```

Or put the client's settings back with `paalog disconnect`, and restart sessions that are still open. If PaaLog does not start, the reason is in `~/.paalog/service.log`. At login, PaaLog looks for Node.js 24 or newer where it was when you connected. If you moved it, or your version manager removed PaaLog along with an old version, install what is missing and run `paalog start` once.

## Every request fails with 502

PaaLog could not reach the provider. The dashboard shows the reason. On a network that requires a company proxy, PaaLog cannot connect, because it does not use `HTTPS_PROXY`. Put the client back with `paalog disconnect`.

## Nothing is recorded any more

Check with `paalog status`. `paalog stop` disconnects every client, and `paalog start` does not connect them again. Connect them with `paalog connect claude` or `paalog connect codex`. Next time, use `paalog restart`, which keeps them connected.

## Uninstalling

Run `paalog stop` first. It puts back the settings of connected clients, which would otherwise keep looking for PaaLog. Then:

```bash
npm uninstall -g paalog
```

Your recordings stay in `~/.paalog` until you delete that folder.

## No requests appear

1. Check that your client uses the client URL PaaLog printed. A setting inside the client often overrides the environment variable.
2. Check how the client signs in. Some logins use a fixed address. Use an API key instead.
3. Check that the client reads the variable PaaLog sets. If it reads another one, pass `--env-var NAME`.
4. If you use the Claude desktop app, connect Claude Code with `paalog connect claude`, then start a new Code session. If the Connect page says the app is not recorded yet, disconnect and connect again.
5. If you use Codex, start it directly with `paalog run`. See [Codex](clients.md#codex).
6. Send a request yourself. This works without a valid key, and the failed request should show up in the dashboard:

   ```bash
   curl http://127.0.0.1:4318/v1/models
   ```

## The dashboard says "This tab is locked"

Open the full link from your terminal, including the part after `#`. Each start prints a new link. If you lost it, run `paalog open`, which finds a PaaLog that is already on.

## The dashboard says PaaLog has stopped

The process behind the page has ended. Your recordings are saved. Run the command shown on the page to open them again.

## The API returns 404

The `/v1` part is probably missing or in the wrong place. Copy the client URL exactly as printed. If you use `--upstream`, copy the base URL from the provider's documentation. PaaLog does not repeat `/v1` when both addresses have it.

## A port is in use

By default PaaLog moves to the next free port and prints it. If you chose a port yourself, it stops with an error instead. The port for connected clients, 4316, never moves by itself, because it is in their settings. Choose another with `paalog start --port`. For the others, use `--dashboard-port` or `--proxy-port` (`--port` for `open` and `demo`).

## Tokens or cost show a dash

The response had no usage data, or PaaLog has no price for that model. Unknown values stay unknown and are never counted as zero. Add a price in [`pricing.json`](../README.md#settings). Some OpenAI-compatible clients report usage for streamed responses only when `stream_options.include_usage` is on.

## A request says "Incomplete recording"

PaaLog keeps up to 2 MB of each body. Your client still received everything. Tokens and cost are still counted when the answer reports them.

## The database is getting large

Agents resend the conversation with every request, so long sessions add up. The Sessions page shows how much space recordings take, and PaaLog tells you when it is more than 1 GB. Sort the list by **Largest** to find what to delete, or do it by age from a terminal. List what would be deleted, then add `--yes`:

```bash
paalog prune --older-than 14
```

The space is reused. Above 200 MB the file itself only shrinks when you delete from the terminal while PaaLog is off, since that takes a while.

Use `--capture metadata` when you do not need the text.

## An exported session cannot be imported

Imports are limited to 64 MB, and exports with prompts and responses to 256 MB. Export a summary instead, or keep the HTML report.

## Search does not find a session

Search reads the first 20,000 characters that each request added, and the same amount of each response. It does not cover text that was redacted, context that the client added, or sessions recorded with `--capture metadata`.

## Windows

The automated tests pass on Windows, and nobody has confirmed PaaLog there with a real client yet. It does not start at login, so run `paalog start` after a restart. `paalog run` may not find commands that npm installed, because those are `.cmd` files. Start `paalog proxy` instead and set the printed address in your client. Please report what you find.
