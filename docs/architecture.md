# Architecture

## The bet

A sports search better than anything that exists today can be built. Today's tools each hold one slice: one
provider's scores, one odds feed, or a general web search that finds pages about sports. None of them combines every
reputable live source, reconciles the ones that disagree, and answers each kind of question the way it should be
answered. [landscape.md](landscape.md) has the detail.

"Best" has to be measurable, or the bet can't be tested:

| Measure | Meaning |
|---|---|
| Correct | Agrees with the settled record: final scores, official stats, results |
| Fresh | Seconds behind the fastest reputable source, for anything live |
| Covered | The share of sports and kinds of data (live, betting, history, off the field) it can answer |
| Sourced | Every fact carries its source and the time it was true |
| Fit | The right search type for the question, in as few tokens as the answer needs |
| Fast | Feed answers in well under a second |

[How we'll know](#how-well-know) is the benchmark that tests these against what exists.

## Shape

```
sources --> adapters: stream | poll | crawl | bulk --> observation log --> identity --> fusion
                                                                                          |
       +-------------+----------------+-------------+-----------------+-------------------+
       | live state  | odds & events  | history     | documents       | entity graph      |
       | (memory)    | (time series)  | (columnar)  | (news, posts)   | + source registry |
       +-------------+----------------+-------------+-----------------+-------------------+
                                                     |
                      router: entities, time, question type --> feed | lookup | deep | latest | follow
                                                     |
                      answer contract --> renderers --> MCP | HTTP | live stream
```

## Sources are data, not code

The bet rests on a very large number of sources, so adding one has to be cheap. A source is a manifest. Most run on
a generic adapter; only the largest APIs get code of their own.

```yaml
id: polymarket-sports-ws
kind: stream                 # stream | poll | crawl | bulk
adapter: websocket-json      # generic adapter + field mapping, or a named adapter
mapping: maps/polymarket-sports.yaml
covers: { sports: [all], data: [live] }
tier: market                 # official | licensed | market | editorial | social
auth: none                   # none | key | oauth | license
terms: { commercial: unknown, attribution: required }
cadence: push
cost: free
```

Generic adapters cover most of the web:

| Adapter | Reads |
|---|---|
| rest-json | Any JSON API, through a field mapping |
| websocket-json | Push feeds, with reconnects and backoff built in |
| rss, sitemap | League, team and outlet news |
| schema-org | `SportsEvent` and related JSON-LD on league and team sites |
| html-table | Results and standings pages, the long tail of minor sports |
| document | PDF box scores and stat sheets, extracted by a model and checked against the schema |
| social | Bluesky Jetstream, X, and other networks where access allows |

**Discovery proposes, curation admits.** Wikidata links leagues, teams and athletes to their official sites and
social accounts; governing bodies list their member leagues and clubs; outlet lists cover each sport and region.
Discovery turns these into candidate manifests. A candidate joins only once it is checked: who runs it, what its terms
allow, and whether its data holds up.

**Reputation is measured, not assumed.** A source starts from its tier and then earns its rank for each kind of data:

- accuracy against the settled record (final scores, official box scores)
- latency: how far behind the first reputable report it is
- staleness and uptime against the cadence it promised
- how often it corrects itself

A source whose rank falls stops being used for that kind of data until it recovers. "Reputable" means admitted by
curation and kept by measurement.

## Ingestion

Four lanes, by how data arrives:

- **Stream:** push feeds (prediction-market and exchange sockets, social firehoses, licensed push feeds). They reconnect
  with jitter, and a dropped feed is noticed within its cadence.
- **Poll:** a scheduler whose cadence follows the game and the demand. A live game polls the fastest allowed source
  every few seconds; a game later today, every few minutes; the off-season, daily. A question about something cold
  warms it. Every source has a budget (rate limit and money), and the scheduler spends it where it matters most.
- **Crawl:** news, press releases and long-tail results pages, read through their RSS, sitemaps or pages, then tagged
  with the entities they mention.
- **Bulk:** historical dumps and registers (Retrosheet, Chadwick, open datasets), loaded where their licence allows.

Adapters keep no state, so any of them can run anywhere and scale out.

## Identity: one game, one player, one team

Every source names things its own way. Everything maps to one canonical model:
`sport > competition > season > event > participants (teams, athletes)`, plus venues, officials and markets.

- The crosswalk starts from open registers: Wikidata as the backbone, Chadwick for baseball, REEP for soccer, PRISM
  across sports.
- New IDs are matched by name, team, date of birth and position (people) or by competition, participants and start
  time (events), each match with a confidence.
- A match below the threshold is quarantined rather than guessed. A wrong merge is worse than a missing one.

## Observations and fusion

Every fact from every source is an observation, appended to a log and never edited:
`{source, entity, field, value, source_time, seen_time}`.

Fusion turns the log into current truth:

- **Facts** (a score, a stat, a status): the freshest observation from a source ranked for that kind of data. When
  reputable sources disagree beyond a tolerance, the conflict is kept and shown. Once the official record settles, it
  wins.
- **Prices are not fused.** Each book's or market's price is a fact in its own right. Derived from them: best price,
  consensus, the no-vig fair line, and movement over time.

Because the log keeps everything, any answer can be traced to the observations behind it, and fusion can be rerun
when a source's rank changes.

## Stores

Every store sits behind an interface, so one box can run it all at the start and each part can scale out on its own.

| Store | Holds | Start: one box | Scale |
|---|---|---|---|
| Log | Every observation | Postgres | Redpanda or Kafka, partitioned by competition |
| Live state | Current game state and current prices | In-process memory | Valkey cluster |
| Time series | Odds ticks, play-by-play | DuckDB on Parquet | ClickHouse |
| History | Stats, results, records | DuckDB on Parquet | ClickHouse |
| Documents | News and posts, full text and vectors | Postgres (full text + pgvector) | OpenSearch |
| Graph and registry | Entities, crosswalk, source manifests and ranks | Postgres | Postgres |

## Query: the search type follows the question

1. **Entities:** find the teams, athletes, games and leagues in the question, using an alias index built from the
   graph. Fast, no model.
2. **Time:** anchor "tonight", "last season", "since the trade".
3. **Type:** feed, lookup, deep, latest or follow. Rules decide the clear cases; a small model decides the rest. The
   caller can force a type.
4. **Plan and run:**
   - **Feed** reads live state only, with no model in the path.
   - **Lookup** is one structured query against history or the graph.
   - **Deep** runs several queries at once across stats, odds history, documents and the graph, fetches cold sources on
     demand within a time limit, and returns the evidence for the calling AI to reason over.
   - **Latest** ranks documents and posts about one subject by recency and source rank.
   - **Follow** subscribes to one game and streams changes through the renderers.

## The answer contract

Every answer has the same shape, whichever search type produced it:

```json
{
  "type": "feed",
  "as_of": "2026-12-15T01:02:03Z",
  "answer": "Bills 17, Chiefs 20, 4:12 left in the third. Bills ball, 2nd and 7 at the KC 34.",
  "facts": [{ "field": "score", "value": { "BUF": 17, "KC": 20 }, "source": 0, "seen": "2026-12-15T01:02:01Z" }],
  "sources": [{ "name": "…", "url": "…", "tier": "official" }],
  "stale": false,
  "conflicts": [],
  "view": { "sport": "football", "state": {} }
}
```

`answer` is the short text an AI reads first; the rest is there when it wants more. `view` carries the game state for
the renderers.

## In-game mode rendering

Each sport has one game-state model: football's is the score, clock, possession, down, distance and ball spot;
baseball's is the score by inning, count, outs and runners. Renderers draw that state at the richest level the client
supports:

| Level | Where | How |
|---|---|---|
| Widget | Clients that render UI from MCP servers (MCP Apps, app SDKs built on MCP) | A small live scoreboard and field |
| Markdown | Chat apps | A table and Unicode field |
| Terminal | Terminals and coding harnesses | Unicode with ANSI colour |
| Plain | Everywhere else | One or two lines of text |

The client's level comes from what it declares when it connects, and a `render` hint overrides it. Live updates go
out as MCP resource updates or a server-sent event stream. A client that cannot stream gets a snapshot and the time to
ask again.

Terminal sketches:

```
BUF 17  KC 20   Q3 4:12   BUF ball, 2nd & 7 at KC 34
BUF |  .  .  .  .  .  |  .  .  .  o> .  .  | KC
```

```
NYY 3  BOS 2   Top 7   1 out   2-1
        [x]
     [ ]   [x]
        [H]
```

## Scale

- **Hot and cold.** Only live games and what people are asking about run fast. The long tail sits cold and is fetched
  on demand. Cost follows attention, not catalogue size.
- **Partitions** by competition keep a busy league from slowing a quiet one.
- **Peaks** are planned for, not averaged: big event days can run about 20 times normal volume.
- **Each source has a circuit breaker.** One failing source slows nothing else, and its data is marked stale, never
  silently old.

## Terms, keys and open source

- The code is Apache 2.0. The data belongs to its owners.
- Every manifest carries its source's terms. A deployment declares what it is (personal, research, commercial), and
  sources whose terms don't allow that stay off.
- Licensed sources run on keys the deployment brings. The free, open sources work with no keys at all.
- Answers carry the attribution each source asks for.

## Outside text is data

News and social posts come into an AI's context through Shortstop, so they are a way in for prompt injection.
Outside text is always quoted, labelled with its source, length-capped, and escaped by the renderers. Nothing in it
can trigger an action.

## How we'll know

A public benchmark, built before the search itself:

- Questions across every search type, sport and kind of data, from "score right now" to "why did the line move".
- Ground truth from settled records for lookups, from timestamps on the fastest official feed for live questions, and
  from a rubric for deep answers.
- Shortstop is run against what agents use today: general web search tools, StatMuse, ESPN Search, and the sports MCP
  servers in [landscape.md](landscape.md).
- It is scored on the measures in [The bet](#the-bet). If Shortstop does not win, the bet is wrong or the build is.

## Build order

1. Source registry, the canonical model, the crosswalk and the observation log: the skeleton everything hangs on.
2. The benchmark, so every later step is measured.
3. Feed and follow for a few sports from free, open sources, with the terminal and Markdown renderers.
4. Lookup and history.
5. Odds from markets and exchanges.
6. News and social, behind the outside-text rules.
7. Deep search.
8. Widening the source count through the generic adapters and discovery, measured all the way.
