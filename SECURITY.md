# Security policy

PaaLog handles prompts, responses and API traffic, so security reports are taken seriously.

## Reporting a vulnerability

Please do not open a public issue. Use **Report a vulnerability** on the repository's Security tab, which opens a private conversation with the maintainer.

Include the PaaLog version, your operating system, the steps to reproduce it and what an attacker gains. Use invented data. Do not send real recordings or keys.

Fixes go into the latest release. Older versions are not patched.

## What counts

- Reading, changing or deleting recordings from a web page or another user account
- Making the recorder send traffic anywhere other than its configured API
- Running scripts in the dashboard or an HTML report through recorded content
- Credentials in request headers reaching storage or an export

A credential format that redaction misses is a bug. Please report it as a normal issue, with an invented example. [Privacy and security](docs/privacy.md) describes the known limits.
