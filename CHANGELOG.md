# Changelog

This project follows [semantic versioning](https://semver.org).

## 1.0.1 - 2026-12-26

- Show the cost of requests over 2 MB. PaaLog could not read their model name, so totals left them out. It now takes the name from the answer. Requests recorded before this version stay without a cost
- Start at login after Node.js was updated or moved, by looking for another Node.js 24 or newer. If PaaLog was already set to start at login, run `paalog start` once after updating
- Show how much space recordings take on the Sessions page, with a notice above 1 GB. Sort sessions by size, and see how much a deletion removes
- Link to the website from the npm page, and to the npm page from the README

## 1.0.0 - 2026-12-25

First public release, under the GNU AGPL v3. From here on, commands, options and exported files stay compatible throughout 1.x. The dashboard's own API is internal and can change.

- Record Anthropic Messages, OpenAI Chat Completions and OpenAI Responses traffic, streamed or not, with `paalog run` or `paalog proxy`
- Stay on with `paalog start` and connect Claude Code and Codex once, so that every session is recorded by itself, side by side. This covers terminals, the Claude Code extension for VS Code, Code sessions in the Claude desktop app, and Codex with an API key or a ChatGPT sign-in
- Turn PaaLog off and on again with `paalog restart`, which keeps clients connected
- See cost, tokens, speed, failures, tools and findings across every session on one time axis, and open any day
- Find any session from any page with Ctrl K or ⌘K
- Review a session in a local dashboard: a summary, a timeline of context, time and tools, what is new in each request, tool calls, findings with advice, and notes
- Read each finding as a report: where in the session it happened, what to try and what those requests cost
- Pin a note to the request it is about
- See the endpoint each model request went to, local or online, and how it connected
- Compare two sessions by cost, time, context, tools, findings and answers
- Codex is given its address directly, because it ignores `OPENAI_BASE_URL`
- Empty pages that show what is set up, what to do next and how to read what will appear
- Search across prompts, responses, tools, names and tags, and within one session
- Token counts with cache reads and writes, and cost estimates from list prices that you can override
- Credential redaction before storage, and a metadata mode that stores no text
- Export as a PaaLog file, or as a report in one HTML page with the recording, costs, findings and, if you choose, the conversation. Prompts and responses are left out by default
