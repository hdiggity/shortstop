# What Shortstop is

Anything sports, in an AI's context: live scores and action, betting and live odds, analysis and history, and what
happens off the field, for every major and minor sport. It draws on a very large number of reputable, live sources,
and the kind of search it runs follows the question. How it is built is in [architecture.md](architecture.md); what
already exists is in [landscape.md](landscape.md).

The coverage below is a first sketch. It is not ranked or final; research and use will reorder it.

## Select what is relevant and new to the person

The model serving the answer supplies the reasoning. Shortstop should supply content selected for that person:
relevant to their interests, fresh for the question, and likely to be new and exciting to them. Selection should use
what the person has discussed and the content already supplied to estimate what they are familiar with and find
useful updates, meaningful changes and discoveries.

Personalization should work hands-off. People should be able to ask about sports naturally without filling out
preference forms, choosing favourites or maintaining a profile. Infer interests from their questions, follow-ups,
recurring topics and corrections as those inputs arrive. Start with tentative inferences, strengthen or revise them
with evidence, and adapt as interests change. Explicit preferences remain optional controls for steering or
correcting selection; useful personalization must not depend on people stating everything they want.

Novelty is personal. A newly published item can repeat something the person already knows; an older fact can be a
new discovery for them when its historical context is clear. Keep content supplied, confirmed viewing and inferred
familiarity distinct. Missing exposure evidence remains unknown, and supplying content alone does not prove it was
read or understood. Use only evidence available from the connected host and permitted profile memory, with explicit
preferences and corrections authoritative. This selection principle does not extend source freshness deadlines.

## Never stale

Current answers require an actual successful source check and an unexpired freshness deadline. An expired,
unknown, invalid or future read cannot stand in for current data: Shortstop returns a safe unavailable answer.
Partial answers include only fresh sources and name unavailable coverage. Retries, backoff, heartbeats, cache
insertion and object eviction never renew the deadline of an older successful read.

Fresh copies can be reused within their window, so this is not a promise of zero caching or zero publication lag.
A source can publish late or give no measurable publication time; the source, actual read time and known or unknown
lag remain explicit. Historical event dates are valid when their source is freshly checked. Explicit paused
snapshots and dated replays remain historical material and are never called current or live.

## Learn the question, carry the context

A connected Shortstop profile learns which sports content a person wants from each original user turn the host
sends, including bounded inferences grounded in that input. It keeps known team, league, sport and content-topic ids,
with stated or inferred evidence and tentative or established interest. It never treats an inferred interest as a
chosen favourite. Explicit favourites and settings stay authoritative, and learning can be paused, forgotten or reset.
Inferred evidence fades with a 30-day half-life. There is no model training or shared profile across people.

Recent context travels with that same profile across linked app connections. After a question about a game, “and then
what?” in another linked app can use its game reference and the last returned event sequence to ask the source for
what followed. Turns without a selected game still retain a bounded topic/team/league/sport reference, without
inventing a source read time. A successful game or source lookup keeps that turn's topic alongside its returned
reference. Automatic continuation remains game/odds-only and ignores focus after 24 hours. Each lookup validates
source deadlines and cache policy, reusing valid source copies when allowed. Context is never a saved score or
answer: if a source has not published the event yet, Shortstop cannot know it. Separate connections
must be linked explicitly; network addresses, device fingerprints and app labels never identify a person.

This depends on client delivery. Hosts forward the current original user message and a stable opaque logical turn id,
reuse that id across tools and retries, and call `observe_user_turn` when there is no sports read. Shortstop cannot see
turns a host does not relay. It saves bounded canonical evidence and focus metadata, not raw questions or transcripts.
The exact fields and controls are in [profiles.md](profiles.md).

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
| Feed | "Score of the Knicks game?" "Current line on Chiefs -3?" | Use a successfully checked, unexpired source copy, or revalidate it. No model in the path. A few hundred tokens with source and time; unavailable when current facts cannot be verified. |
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
- **Never stale.** Expired current facts are withheld, with a safe unavailable answer; a warning does not authorize serving them.
- **Disagreement is shown.** When reputable sources disagree, the answer says so instead of picking one silently.
- **Outside text is data.** News and social posts are quoted as source text and never read as instructions.
