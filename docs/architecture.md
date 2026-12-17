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

### Never stale

A current answer requires an actual successful source read under an unexpired deadline. Missing, malformed, future
or expired freshness metadata fails closed, including replies from an older deployment. Partial answers contain
only fresh sources and identify unavailable coverage. A source catalogue's dated checks describe the catalogue;
they do not prove an endpoint is available now.

Engine game, slate, patch and successful-read ping data carry `observed` and `freshUntil`, at most 60 seconds apart.
The Reader instead carries exact `readAt`, `expiresAt` and `reusable` metadata, with source-dependent reuse capped
at an hour. Source `Date`, `Age` and body-read time consume that window. A just-validated zero-TTL response may
answer its own request once and is never held for another call. Retry timing, backoff, pings, cache insertion,
edge hits and object eviction never move an older successful read's deadline.

Final results also revalidate on demand after expiry; archiving is not permanent freshness. Source refusals and
mandatory pauses still apply, so current data can be unavailable while another read is forbidden. Reuse within a
valid window avoids unnecessary reads. Publication lag may be unknown: this is neither a zero-lag nor a zero-cache
promise. Freshly checked historical queries remain valid, while explicit paused snapshots and replays stay dated.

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
   - **Feed** reads validated, unexpired live state, revalidating when needed; no model is in the path.
   - **Lookup** is one structured query against history or the graph.
   - **Deep** runs several queries at once across stats, odds history, documents and the graph, fetches cold sources on
     demand within a time limit, and returns the evidence for the calling AI to reason over.
   - **Latest** ranks documents and posts about one subject by recency and source rank.
   - **Follow** keeps one game live: a view that draws it opens the game's event stream itself, and a tool call
     returns a snapshot and when to ask again.

## The answer contract

Every answer has the same shape, whichever search type produced it. This is a dated, illustrative `get_game` shape,
not a current game response:

```json
{
  "type": "feed",
  "answer": "LIVE: FLA 1 at PHI 3, 2nd 08:34. 5v5. Shots FLA 13, PHI 14. Last: \"Faceoff won by Noel Acciari against Ale...\". NHL, feed written 00:49:56Z. Address: https://www.nhl.com/.",
  "as_of": "2026-12-15T00:49:58Z",
  "fresh_until": "2026-12-15T00:50:01Z",
  "stale": false,
  "lag": { "basis": "source-stamp", "seconds": 2 },
  "sources": [{ "id": "nhl-api-web", "name": "NHL", "url": "https://www.nhl.com/", "read_at": "2026-12-15T00:49:58Z" }],
  "next": { "after_s": 10, "tool": "get_plays", "arguments": { "game": "nhl.nhl.2026020532", "after_seq": 153 }, "why": "live" },
  "key": "nhl.nhl.2026020532",
  "last_seq": 153
}
```

| Field | Present | Meaning |
|---|---|---|
| `type` | always | `feed`, `slate`, `plays`, `drawing`, `sources`, `read`, `handoff` (another tool can answer it; `next` names the call) or `error` |
| `answer` | always | The whole quotable answer, source and time included. Over MCP it is identical to the result's `content[0].text`, so a client that reads only one of the two still gets all of it |
| `as_of` | always | ISO 8601 UTC source-read time for successful sports data; catalogue/error/profile answers use their labelled build, reply or store-read time |
| `stale` | always | Compatibility marker. Current-data successes are false and also require valid freshness metadata; marked-stale or expired facts become unavailable errors |
| `fresh_until` | current sports data | Immutable source deadline. Engine game/slate answers use at most 60 seconds from the actual read; registry reads use the Reader's source-dependent bound, at most an hour |
| `reusable` | registry reads and composed reads | Whether the validated source response may be held. False means the current bounded RPC only, with `fresh_until` equal to its read time |
| `sources` | always | Who said it: `id`, `name` and `url`, with `tier` and `read_at` where known. For a registry read, `url` is the exact address read. For a game, it is the address the engine names for the source (`https://www.nhl.com/`), because the engine never exposes the feed address it read |
| `lag` | when known | `{ basis, seconds }`: how far behind the play the answer is, with `event-wall`, `source-stamp` and `none` as [live.md](live.md#how-far-behind) defines them, and `cache` for a registry read answered from a held copy (`seconds` is the copy's age) |
| `next` | when there is one | The call to make next and when: `{ after_s, tool, arguments, why }`, every part but `why` optional. A live game says to ask again in 10 seconds; a finished one has none |
| `error` | on errors | `{ code, message, retry_after_s }`, with `code` one of `bad-argument`, `no-match`, `not-covered`, `source-down`, `busy`, `refused` |
| `conflicts` | when sources disagree | What reputable sources disagree on, in words |
| `facts` | not yet | Per-fact rows (`field`, `value`, `source`, `seen`) once fusion produces them. Until then each tool returns its own fields beside the contract instead: `games` for a slate, `plays`, `results` for sources |

`answer` is the text an AI reads first and can quote as it stands; the rest is there when it wants more. The game state a
live view draws from is not in the contract: it travels in the MCP tool result's `_meta["shortstop/view"]`. Claude Code
hands its model `structuredContent` whole, and ChatGPT keeps a result's `_meta` from the model and gives it to the view,
so the bulky state costs the model no tokens. The tools and their own fields are in [mcp.md](mcp.md).

## In-game mode rendering

Each sport has one game-state model: football's is the score, clock, possession, down, distance and ball spot;
baseball's is the score by inning, count, outs and runners. Renderers draw that state at the richest level the client
supports:

| Level | Where | How |
|---|---|---|
| Widget | Clients that draw MCP App views (Claude on the web, desktop and phone, ChatGPT, VS Code inline) | `show_game` links the view `ui://shortstop/game-v2.html`: a small live scoreboard and field |
| Markdown | Chat apps | `format: "md"`: a table and the situation as a list |
| Terminal | Terminals and coding harnesses | `format: "text"`: a 72-column block with the rink or the diamond |
| Plain | Everywhere else | `format: "line"`: one line of text |

The transport keeps no session, so a client's level is not what it declared when it connected: it is the
`format` argument it passes (`line`, the default, `md` or `text`), and a host that draws MCP App views draws the
widget from `show_game`'s result. Live updates go out on the game's HTTP event stream, `/api/game/{key}/stream`
([live.md](live.md#the-stream)), which the view opens itself. A tool call returns a snapshot and `next.after_s`, the
time to ask again: Claude does not support MCP resource subscriptions, and the MCP transport is stateless. Connected profile memory is stored separately.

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
- **Each source has a circuit breaker.** One failing source slows nothing else; its expired facts are withheld,
  rather than served with a warning.

## Terms, keys and open source

- The code is Apache 2.0. The data belongs to its owners.
- A source says whether it may be read through its robots.txt, its usage preferences (`Content-Signal`,
  `Content-Usage`) and its own servers' answers; those decide. Every manifest also records what the source's written
  terms say, as a record only: that wording changes no status ([sources/README.md](../sources/README.md)).
- Licensed sources run on keys the deployment brings, read only inside Shortstop's own tools; their answers are
  reshaped, never passed on. The free, open sources work with no keys at all.
- Answers carry the attribution each source asks for.

## Outside text is data

News and social posts come into an AI's context through Shortstop, so they are a way in for prompt injection.
Outside text is always quoted, labelled with its source, length-capped, and escaped by the renderers. Nothing in it
can trigger an action. A body read from a registry source sits between two marker lines that carry a random value
made for that one answer, so the source cannot write a fake end marker and step outside the quote
([mcp.md](mcp.md#outside-text)).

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

## Connected sports memory

A connected profile has bounded learning state beside its explicit preferences. Original relayed user input and
evidence-linked hints resolve only to known team, league, sport and content-topic ids. The supporting user phrase
must identify the entity or a fixed content-topic concept; arbitrary substrings cannot support an unrelated id.
Ambiguous everyday team aliases are ignored without sports context. The store retains scores,
stated/inferred basis, counts, dates and suppressed ids; it never retains raw questions or transcripts. Inferred
evidence decays with a 30-day half-life. Explicit favourites stay authoritative. Learning defaults on and can be
paused, reset or selectively forgotten. There is no shared cross-user profile or model training.

The same profile also holds a typed recent focus. Observed turns can retain canonical topic/team/league/sport
references even without a selected game, with `kind: "topic"`; no source facts or read time are invented. Returned
game/source focus keeps that turn's topic, and an actual returned event cursor when available. Linked connections
share this state; separate profiles are never joined by network or device identity. Automatic continuation remains
game/odds-only and ignores focus after 24 hours. A follow-up validates source-specific deadlines and cache policy,
then looks up plays after the saved cursor, handling sequence resets. It may reuse valid source copies and never
serves scores from profile memory. Upstream publication lag remains named or unknown.

The eight outer MCP sports tools accept original `user_input` and an opaque logical `turn_id`, and can update memory
for a connected caller. `observe_user_turn` supplies the turn when no sports read is needed. A bounded ring of 96
app-scoped hashed turn ids prevents duplicate learning while those ids remain in the ring; evicted ids can be learned
again. Durable control times prevent already queued turns from undoing a clearing/correction/pause control, including
a retained-OAuth deletion. Each connection's profile-transition time rejects pre-relink observations without blocking
other apps already on the destination profile. These times are exported as `memoryDetails.controlAt` and
`apps[].profileChangedAt` (ISO or null), and end with their profile or connection respectively.
Key-authenticated HTTP uses `POST /api/profile/observe`; ordinary sports `GET`/`HEAD` requests remain read-only.
Observation limits or store failures do not authorize stale facts and must not block otherwise valid sports answers.
See [profiles.md](profiles.md) for the exact retained state, caps, controls and export.
