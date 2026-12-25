# Contributing

Thanks for helping. For anything larger than a fix, please open an issue first so we can agree on the approach.

## Set up

You need Node.js 24 or newer.

```bash
npm install
npm run dev
```

`npm run dev` starts the dashboard server on port 4317 and Vite on 4173. The server prints a link. Open it with the port changed to 4173 to get live reloading.

To work with sample data, run `npm run paalog -- demo` once, then `PAALOG_DATA_DIR=~/.paalog/demo npm run dev`.

## Check your change

| Command                 | What it covers                                                        |
| ----------------------- | --------------------------------------------------------------------- |
| `npm run check`         | Types, unit tests, lint, formatting and the build                     |
| `npm run test:browser`  | The built dashboard in Chrome or Chromium, including a live recording |
| `npm run test:pack`     | Installs the packed tarball and records a request with it             |
| `npm run release:check` | All of the above, plus an audit of runtime dependencies               |

Add a test when you change behavior. Tests use fake servers and invented data. Never commit API keys or real recordings.

## License

PaaLog is under the [GNU AGPL, version 3 only](LICENSE), and so is what you contribute. Send only work that you may license that way.

## Good first contributions

- Confirm that a client works with a provider preset, and update [docs/clients.md](docs/clients.md)
- Update list prices in `src/server/pricing.ts`, along with the revision date
- Add a finding. It needs evidence, a stated limit and a test for the case where it stays quiet

## Out of scope

TLS interception, open proxying, automatic retries, storing credentials and sending data to a hosted service. These would break the promises in [docs/privacy.md](docs/privacy.md).

Report security problems privately, as described in [SECURITY.md](SECURITY.md).
