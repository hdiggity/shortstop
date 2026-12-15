# What Shortstop is

Anything sports, in an AI's context: live scores and action, betting and live odds, analysis and history, and what
happens off the field, for every major and minor sport. It draws on a very large number of reputable, live sources,
and the kind of search it runs follows the question. How it is built is in [architecture.md](architecture.md); what
already exists is in [landscape.md](landscape.md).

This is a first sketch. Nothing on this page is ranked or final; research and use will reorder it.

## Coverage

| Kind | What it covers |
|---|---|
| Live | Scores, clock and game state, play-by-play, box scores, lineups, injuries as they happen |
| Betting | Odds from sportsbooks, betting exchanges and prediction markets: lines, totals, props, futures, line movement |
| Analysis and history | Stats, splits, records, past results, advanced metrics, matchup history |
| Off the field | News, trades and signings, injuries and status, social posts, athletes' lives away from the game |

Sports: every major one and the minor ones too. Major means the US leagues (NFL, NBA, WNBA, MLB, NHL, MLS), the big
soccer leagues and tournaments, and college football and basketball. Minor means everything under and beside them:
minor-league baseball, the G League, the AHL, the NWSL, lower soccer divisions, other college sports, cricket, rugby,
tennis, golf, motorsport, combat sports, cycling, athletics, Olympic sports and esports.

## The search type follows the question

The calling AI asks in plain words. Shortstop picks how to search, and the AI can override it.

| Type | Example | What happens |
|---|---|---|
| Feed | "Score of the Knicks game?" "Current line on Chiefs -3?" | Read from live state that is already in memory. No model in the path. A few hundred tokens, with the time it was true. |
| Lookup | "Who leads the AL in home runs?" | One structured query against stats or history. |
| Deep | "Why did this line move?" "How do the Bills do against zone coverage?" | Fans out across stats, odds history, news and social posts. Returns the evidence with its sources so the AI can reason over it. |
| Latest | "What's the news on Wembanyama?" | Recency-ranked news and posts about one subject, sources named. |
| Follow | "Follow the Eagles game" | In-game mode: live updates for one game, drawn as a small visual. |

## In-game mode

Shortstop follows one game and draws it with the best visuals the client has:

- **Football:** score, quarter and clock, down and distance, and a field strip showing where the ball is
- **Baseball:** score by inning, count, outs, and a diamond showing the runners
- **Basketball and hockey:** score, period, clock, possession or power play, recent runs
- **Soccer:** score, minute, goals and cards on a timeline
- **Tennis:** sets, games and the point score, with the server marked
- **Motorsport:** running order, gaps, the leader's lap

The same game state renders at whatever level the client supports: an interactive widget where the client renders UI
from tools, rich Markdown in chat apps, Unicode and ANSI colour in terminals, plain text everywhere else. How that
works is in [architecture.md](architecture.md#in-game-mode-rendering).

## What "in an AI's context" asks for

- **Small answers.** Context is the budget. A feed answer fits in a few hundred tokens, and anything long is asked for.
- **Every answer is dated and sourced.** It carries when each fact was true and where it came from.
- **Live is never stale without saying so.** If a live source has gone quiet, the answer says how old it is.
- **Disagreement is shown.** When reputable sources disagree, the answer says so instead of picking one silently.
- **Outside text is data.** News and social posts are quoted as source text and never read as instructions.
