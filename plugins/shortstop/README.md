# Shortstop

Live sports data for AI agents. Shortstop answers sports questions from the sources themselves while you ask:
scores, game state, schedules and play by play for the leagues it follows live, and a registry of hundreds of
sports data sources for everything else, such as standings, stats, odds, injuries and news. Every answer says when it
was true, how far behind the play it is, and the source's name and address. It states facts only: no picks or
predictions.

This plugin connects your app to the Shortstop MCP server at `https://shortstop.sh/mcp` and adds two skills,
`live-game` and `sports-lookup`, that tell the model when to use it.

## Tools

- `ask_sports`: a plain sports question, answered in one to three lines with its source and time.
- `list_games`: one day's games for the leagues followed live, with the game key the other game tools take.
- `get_game`: one game as it stands now: score, period, clock, the sport's situation and the newest plays.
- `get_plays`: the plays of one game in order, or only the plays since the last answer.
- `show_game`: the scoreboard and the field as a 72-column text picture, and a live scoreboard in apps that display MCP App views.
- `find_sports_sources`: which sources in the registry cover a sport, competition or kind of data.
- `read_sports_source`: reads one endpoint a registry source lists, with typed parameters only.

## Install

Claude Code:

```sh
claude plugin marketplace add hdiggity/shortstop
claude plugin install shortstop@shortstop
```

Codex: `codex plugin marketplace add hdiggity/shortstop`, then `/plugins` to install it.

VS Code and GitHub Copilot, and every other app: the install links and config blocks are in
[docs/install.md](https://github.com/hdiggity/shortstop/blob/main/docs/install.md). Any app that takes a remote MCP
server needs only the address `https://shortstop.sh/mcp`, with no sign-in.

## What it sends

Each tool call sends its arguments to `https://shortstop.sh/mcp`, and nothing else from your machine or conversation.
There is no account, no key and no cookie, and the plugin holds no secret. The server logs only the method, the tool
name, an error code and the time taken: never the arguments, a question's words or an address.

## License

Apache 2.0. See [LICENSE](LICENSE).
