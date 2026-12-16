# Shortstop

Open-source sports search for AI agents. Live games, odds, stats and news, read from the source while you ask, with the source named in every answer.

The full site is on its way. What already answers:

- [`/api/board`](https://shortstop.sh/api/board): today's games, as JSON.
- `/api/game/<key>`: one game, live. Add `?format=text`, `line` or `md` for text an AI can read, `/events` for every play, `/stream` to follow it as it happens.
- [`/data/sources.json`](https://shortstop.sh/data/sources.json): the sources it reads.
- [ShortstopBot](https://shortstop.sh/bot.md): what reads those sources, and how a site keeps it out.

## For AI agents

- MCP server: `https://shortstop.sh/mcp` (Streamable HTTP). Twelve tools: eight sports tools, including `get_odds`, need no sign-in; four optional profile tools keep your favourites and settings across apps.
- HTTP API: [`/openapi.json`](https://shortstop.sh/openapi.json).
- An index of all of it: [`/llms.txt`](https://shortstop.sh/llms.txt).

[What a profile keeps](https://shortstop.sh/privacy) · [Profile and sign-in guide](https://github.com/hdiggity/shortstop/blob/main/docs/profiles.md).

Apache 2.0, on [GitHub](https://github.com/hdiggity/shortstop).
