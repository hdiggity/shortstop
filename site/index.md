# Shortstop

Every moment. In your AI.

Open-source sports search for AI agents. Live games, odds, stats and news, read from the source while you ask, with the source named in every answer.

Give your AI this MCP server address:

```text
https://shortstop.sh/mcp
```

[Installation for your app](https://github.com/hdiggity/shortstop/blob/main/docs/install.md).
Eight sports tools need no sign-in. Five connected profile tools learn sports interests and carry recent context across linked apps.

**Never stale.** Current answers need a successful, unexpired source check. Expired or unverified facts are withheld,
and partial answers contain only fresh coverage. This allows fresh cache reuse; source publication lag can still be
unknown. Historical records can be freshly checked without changing their original event dates.

The [front page](https://shortstop.sh/) follows one real game at a time. It names the source and read time, withholds expired facts, and identifies unavailable feeds and finished games. A paused snapshot is explicitly historical. The [recorded hockey](https://shortstop.sh/?replay=hockey) and [recorded baseball](https://shortstop.sh/?replay=baseball) examples are dated playback, separate from the live feeds. A copied replay link opens that recorded position; a live game's API link requests a verified current state or an unavailable answer.

What answers over HTTP:

- [`/api/board`](https://shortstop.sh/api/board): today's games, as JSON.
- `/api/game/<key>`: a game's current state. Add `?format=text`, `line` or `md` for text an AI can read, `/events` for every play, `/stream` to follow it as it happens.
- [`/data/sources.json`](https://shortstop.sh/data/sources.json): the sources it reads.
- [ShortstopBot](https://shortstop.sh/bot.md): what reads those sources, and how a site keeps it out.

## Tools

- `ask_sports`: a sports question in your own words.
- `list_games`: a day's games and their keys.
- `get_game`, `get_plays`, `show_game`: the score, plays and an inline view.
- `get_odds`: current prices, with sources and times; no picks.
- `find_sports_sources`, `read_sports_source`: find a source and read its listed endpoint.
- `get_profile`, `set_profile`, `link_profile`, `delete_profile`, `observe_user_turn`: learn sports interests, share recent context across linked apps, control or delete memory.

## Connection

- MCP server: `https://shortstop.sh/mcp` (Streamable HTTP; eight sports tools need no sign-in, five connected profile tools learn sports interests and share recent context).
- HTTP API: [`/openapi.json`](https://shortstop.sh/openapi.json).
- An index of all of it: [`/llms.txt`](https://shortstop.sh/llms.txt).

Sports answers are inline, with text drawings when they help. Profiles work across apps and plain HTTP.
[What a profile keeps](https://shortstop.sh/privacy.md).

Apache 2.0, on [GitHub](https://github.com/hdiggity/shortstop).
