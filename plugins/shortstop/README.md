# Shortstop

Live sports data for AI agents. Shortstop answers sports questions from the sources themselves while you ask:
scores, game state, schedules and play by play for the leagues it follows live, odds and prediction-market prices for
one game, and a registry of hundreds of sports data sources for everything else, such as standings, stats, injuries and
news. Every answer says when it was true, how far behind the play it is, and the source's name and address. It states
facts only: no picks or predictions.

A connected Shortstop profile learns sports interests from the original user turns the host forwards, and remembers
recent game or topic references across apps you link to the same profile. Chosen favourites and display settings stay
authoritative. Learning starts enabled and can be paused or cleared; no raw questions or transcripts are retained.

This plugin connects your app to the Shortstop MCP server at `https://shortstop.sh/mcp` and adds two skills,
`live-game` and `sports-lookup`, that tell the model when to use it.

## Tools

- `ask_sports`: a plain sports question, answered inline with its source and time. News explains source-supported
  events and labels historical features, analysis and uncertainty; a headline alone is insufficient.
- `list_games`: one day's games for the leagues followed live, with the game key the other game tools take.
- `get_game`: one game as it stands now: score, period, clock, the sport's situation and the newest plays.
- `get_plays`: the plays of one game in order, or only the plays since the last answer.
- `show_game`: the scoreboard and the field as a text picture, 34 columns for chat apps or 72 for terminals, and a live scoreboard in apps that display MCP App views.
- `find_sports_sources`: which sources in the registry cover a sport, competition or kind of data.
- `read_sports_source`: reads one endpoint a registry source lists, with typed parameters only.
- `get_odds`: one game's moneyline from sportsbooks and prediction markets that publish prices openly, each with its source and the time it was read. Spread and total markets are not covered yet. Prices only, no picks.
- `get_profile`: everything your Shortstop profile keeps, and the apps connected to it.
- `set_profile`: change chosen favourites and settings, or separately pause, reset, forget or suppress learned interests and clear recent context.
- `link_profile`: one profile in several apps: a one-use code made in one app and used in the other.
- `delete_profile`: deletes the profile, its preferences, learning memory and every other app's connection to it.
- `observe_user_turn`: learn from the current original user input with a stable opaque logical turn id, without needing a sports read.

The eight sports tools need no sign-in. The five profile tools need your app connected to a profile: the first time,
your app shows its own sign-in, one click, with no account and no password, and connecting makes an empty profile.

## Install

Claude Code:

```sh
claude plugin marketplace add hdiggity/shortstop
claude plugin install shortstop@shortstop
```

Codex: `codex plugin marketplace add hdiggity/shortstop`, then `/plugins` to install it.

VS Code and GitHub Copilot, and every other app: the install links and config blocks are in
[docs/install.md](https://github.com/hdiggity/shortstop/blob/main/docs/install.md). Any app that takes a remote MCP
server needs only the address `https://shortstop.sh/mcp`. Where an app asks how to sign in, choose the option that
allows sign-in when needed, so the profile tools can connect later.

## What it sends

Each tool call sends its arguments to `https://shortstop.sh/mcp`. For learning, the skills forward the current original
user message and an opaque logical turn id, reused for tools and retries on that turn. Deduplication lasts while the
app-scoped fingerprint remains in the latest 96 entries. Inference evidence must identify the canonical entity or
fixed content-topic concept; arbitrary substrings and ambiguous everyday team aliases without sports context are
insufficient. The skills do not send the full
conversation, assistant replies or source text as evidence. Hosts must relay turns; Shortstop cannot see turns they
withhold. When a turn has no sports read, the host calls `observe_user_turn` once. A linked profile can supply the
recent subject and event cursor for “and then what?”. Topic-only turns keep canonical references without source
facts or an invented read time. Automatic continuation remains game/odds-only. Each lookup validates source
deadlines and cache policy, reusing valid source copies when allowed; publication lag can still be unknown.
The plugin holds no secret. Once you connect a profile, your app keeps the token Shortstop gave it and sends it with
each call; Shortstop keeps only a hash of it. The server logs only the method, the route, the tool name, an error code
and the time taken: never the arguments, a question's words, a token or an address. Everything a profile keeps, and
for how long: [shortstop.sh/privacy](https://shortstop.sh/privacy).

## License

Apache 2.0. See [LICENSE](LICENSE).
