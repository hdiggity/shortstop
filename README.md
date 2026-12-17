# Shortstop

Live sports data for AI agents. Shortstop answers sports questions from the sources themselves while you ask: scores,
game state, schedules and play by play for the leagues it follows live, and a registry of hundreds of sports data
sources for everything else, such as standings, stats, odds, injuries and news. Every answer says when it was true, how
far behind the play it is, and the source's name and address. It states facts only: no picks or predictions.

It is one MCP server, `https://shortstop.sh/mcp`. Sports tools need no sign-in or key. A connected profile learns sports
interests from the user turns your app sends and remembers recent game or topic context across linked apps, alongside
chosen favourites and display settings. Five profile tools need a connection.
Sports reads and profile controls are also available over plain HTTP; key clients observe turns explicitly.

**Never stale.** Current sports answers require a successful source check and an unexpired freshness deadline.
If freshness is expired, unknown or invalid, Shortstop returns a safe unavailable answer instead of old facts.
Partial answers contain only fresh sources and name missing coverage. Reuse within the deadline is allowed;
this does not promise zero publication lag, which may be unknown. Historical records can be freshly checked,
and explicit paused snapshots and dated replays are labelled historical, never current.

## Connect

Any app that takes a remote MCP server needs only the address. In Claude Code:

```sh
claude mcp add --transport http shortstop https://shortstop.sh/mcp
```

Claude, ChatGPT, VS Code and Copilot, Codex, Gemini CLI, the MCP Registry, other editors and agents, and the model
APIs: [docs/install.md](docs/install.md). The plugin in [plugins/shortstop](plugins/shortstop) also adds two skills
that tell the model when to use it.

## Tools

Thirteen tools. Eight answer sports questions:

- `ask_sports`: a plain sports question, answered inline with its source and time. News explains source-supported
  events and labels historical features, analysis and uncertainty; a headline alone is insufficient.
- `list_games`: one day's games for the leagues followed live, with the game key the other game tools take.
- `get_game`: one game as it stands now: score, period, clock, the sport's situation and the newest plays.
- `get_plays`: the plays of one game in order, or only the plays since the last answer.
- `show_game`: the scoreboard and the field as a 72-column text picture, and a live scoreboard in apps that display
  MCP App views.
- `find_sports_sources`: which sources in the registry cover a sport, competition or kind of data.
- `read_sports_source`: reads one endpoint a registry source lists, with typed parameters only.
- `get_odds`: moneyline prices for one game from named books and prediction markets, with optional movement.

Five work with the connected person’s profile: `get_profile`, `set_profile`, `link_profile`, `delete_profile` and
`observe_user_turn`. Learning is enabled when connected, can be paused or cleared, and keeps bounded sports interests
and recent focus references rather than raw questions or transcripts. Explicit favourites stay authoritative.
A follow-up such as “and then what?” can use the same profile’s recent game and event cursor in another linked app,
with a fresh lookup that validates source deadlines and cache policy. Valid source copies can be reused; upstream
publication lag may remain unknown. Shortstop cannot learn turns the host does not send. [What is kept](https://shortstop.sh/privacy),
[connecting and managing a profile](docs/profiles.md).

Followed live today: the NHL, and baseball on MLB's feed. Everything else comes through the registry.

## HTTP

```sh
curl 'https://shortstop.sh/api/ask?q=Bruins%20score&tz=America/New_York'
curl https://shortstop.sh/api/board
```

`/api/board` lists today's games. `/api/game/<key>`, with a key from the board, is one game: add `?format=text` for
text a model can read, `/events` for every play, or `/stream` to follow it as it happens. `/api/ask`, `/api/sources`
and `/api/source/<id>/<endpoint>` are three of the tools. Every route is in [docs/live.md](docs/live.md#api) and
[openapi.json](https://shortstop.sh/openapi.json).

## How it reads sources

As `ShortstopBot` ([shortstop.sh/bot](https://shortstop.sh/bot)), with every request signed (Web Bot Auth), and only
what a question or a followed game needs: never a crawl. robots.txt and a source's stated usage preferences decide
what is read, and a refusal is kept, never retried around. A source that needs a key is read only by the server, and
the key never leaves it. How each source was judged is in [sources/](sources/README.md).

## Usage analytics

The private owner view at `/ops` reports usage through server-side Mixpanel queries: request volume, tool and client
mix, freshness, failures, response time and shared-context use. Website page sessions and eligible connected-profile
cohorts are measured separately; anonymous requests are counts, never people. Missing setup and failed queries remain
unavailable rather than becoming zeros. The private phase defaults to clearly labelled internal traffic.

Collection and connected-profile analytics are off by default. Events use a closed property allowlist, without raw
questions, inferred interests, source text, email addresses or IP addresses. Browser analytics honor the privacy-page
switch and browser privacy signals. Connected-profile analytics have their own opt-out and durable vendor-erasure
workflow. [Setup, measurement definitions and limits](docs/analytics.md).

## More

- [The MCP server](docs/mcp.md): the protocol, each tool, sizes, limits and what is logged.
- [Live games](docs/live.md): the data shape, the HTTP API and the stream.
- [What it is meant to cover](docs/product.md), [how it is built](docs/architecture.md) and
  [what already exists](docs/landscape.md).
- [Contributing](CONTRIBUTING.md): issues and pull requests are welcome; the maintainer puts every change live.
- [Security](SECURITY.md): report a vulnerability privately.

## License

Apache 2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
