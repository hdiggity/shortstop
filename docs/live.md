# Live games: the data shape and the API

How a live game gets from a source to a screen or an AI's context, and how the HTTP API answers. The types are in
[`worker/src/model.ts`](../worker/src/model.ts); this page says what they mean and what the server promises. Where
this page and the code disagree, the code is wrong or this page is: either is a bug. The MCP server
([mcp.md](mcp.md)) answers from the same objects, and its tools answer over plain HTTP too ([the tool
routes](#the-tool-routes)).

```
source --> adapter --> room (one per game) --> stream --> site and MCP App view: drawn surface, play-by-play, lag meter
                         |                 \-> snapshot --> text for an AI: one line, terminal, Markdown
                         \-> one read of the source per wait, however many people watch

registry source --> reader (one for every registry source) --> one endpoint's answer, quoted, for one question
```

## Never stale

A current answer requires a successful source read and an unexpired source-specific deadline. Unknown, malformed,
future or expired freshness metadata returns a safe unavailable/busy/source-down answer, without old score, play or
price facts. Partial answers contain only fresh coverage and name unavailable sources. A warning never authorizes
serving expired data. The same checks apply after asynchronous work and at the public response boundary.

Fresh reuse is allowed. Source publication lag may be measurable or unknown; this is not a promise of zero lag or
zero caching. Historical records can be freshly checked, and explicit paused snapshots and dated replays are
historical, never current. A source catalogue's dated checks do not guarantee an endpoint is available now.

## One shape for every sport

- **`GameRef`**: a game as a list shows it. Teams, score, phase (`pre`, `live`, `break`, `final`, `postponed`,
  `unknown`), display clock and period, the source it came from and when Shortstop read it (`observed`), plus the
  immutable `freshUntil` deadline, at most 60 seconds after that successful read.
- **`GameState`**: a `GameRef` plus the `situation` (the sport's own snapshot: count, outs, runners, batter, pitcher,
  last pitch and runs by inning in baseball; strength, power play, empty net and shots in hockey), the newest 80
  `events`, `eventCount`, the `lag` and whether the data is `stale`.
- **`GameEvent`**: one thing that happened: a pitch, a shot, a goal. It has an `id`, a `seq`, a type, plain text, the
  period, the game clock, the wall-clock time when the source gives one, and where on the surface it happened.
- **Where things happen (`Spot`)** uses one frame for the whole game: `x` runs 0 to 1 along the length from the end
  the home team defends to the end it attacks, `y` runs 0 to 1 across. Teams changing ends between periods is
  already removed, so the home team's shots always cluster toward `x = 1`. Baseball uses the spray-chart frame with
  home plate near `(0.5, 0.82)`.
- **Game keys** are `<adapter>.<league>.<source game id>`, for example `nhl.nhl.2026020536` or `mlb.17.869914`.
  Baseball's league segment is the level: `1` MLB, `11` Triple-A, `12` Double-A, `13` High-A, `14` Single-A,
  `16` Rookie, `17` the winter leagues. A game is shown under its own competition's name ("Liga Venezuela Beisbol
  Profesional"), the majors as "MLB".

### What the fields mean where it is not obvious

- **Event text** is plain text: the source's own sentence where it has one (baseball), otherwise written in English by
  the adapter from the event's fields (hockey has no sentence per play). Names in it are the source's. Untrusted.
- **The clock** is the game clock: time left in the period. `clockRunning` says whether the source says it is running;
  a client may count down from `clockSeconds` only while it is, and must mark that as its own estimate.
- **A break** (an intermission, the gap between half-innings) has no game clock: `clock` and `clockSeconds` are null and
  `clockRunning` false. Where the source counts the break down (hockey intermissions), `breakSeconds` is the time left in
  the break at `observed`. It is only present in the `break` phase.
- **Hockey strength** is skaters on the ice, home first: `5v4` is the home team with five. A goalie pulled for an
  extra attacker counts (`6v5`). `powerPlay` is the side with more skaters not counting that extra attacker.
  `emptyNet` is the side whose own net is empty; when both are, it reads null. Shots are shots on goal as the league
  counts them, never a shootout attempt. Never add up scoring events to get a score: a shootout's winning goal is on
  no play, only in the score.
- **The last pitch**: `px` is feet from the middle of the plate (catcher's view), `pz` feet above the ground, `type`
  the kind of pitch, `mph` its speed, `call` how it was called in the source's words. Each is null when the source does
  not give it. A pitch the source only plots (no tracking) is placed from the plotted point where the league's frame
  was measured (MLB, the Venezuelan league), marked `pxEstimated` on the event, and given no place elsewhere.
- **Start**: the scheduled start. A start the source has not fixed yet is not flagged; it is whatever time the source
  carries, and the game reads `pre`.

## Events are kept by the source's id

A source's list of plays is not only added to at the end. The NHL's play list is not append-only: plays are
inserted, removed and reordered after they first appear (a recorded game's 336 plays use order numbers 8 to 907, and
114 have a lower id than the play before them; a goal taken back on review is a removal). So:

- **`id`** is the source's own id for the event, unique in the game and the same on every read. It is the key. A
  client holds events by `id`.
- **`seq`** is the event's place in the source's order as of the newest read: 1, 2, 3 ... with no gaps. The room sets
  it. The same event can have another `seq` on a later read. Order by `seq`; never tell events apart by it.
- Each read, the room compares the source's list with the one before, id by id. An id not seen before **arrived**. An
  event that differs in any field, its `seq` included, **changed**. An id that is gone was **withdrawn**. If a source
  lists an id twice, the first is kept.
- **`seen`** is the moment Shortstop first read an event. It belongs to the id, so it stays on the right play when
  others move around it. Events already in the feed when the room started watching, or that arrived while nobody was
  watching, have none. An event withdrawn and later restored counts as arriving again.

Baseball's ids are the feed's own positions (`"8"` is the ninth plate appearance's result, `"8.4"` its fifth entry,
`"top-3"` a half-inning's start, `"end"` the game's end). They stay the same as long as the feed only adds entries,
which is all it was seen to do.

## How far behind

Every answer says how old it is, and never claims more than the source supports (`lag.basis`):

| Basis | Meaning | What can be said |
|---|---|---|
| `event-wall` | The source stamps each event with the time it happened | "That pitch was 9 seconds ago" |
| `source-stamp` | The source stamps its whole response (its cache `Age`) | "The feed was written 4 seconds ago" |
| `none` | The source gives no time | Only "checked 2 seconds ago" |

With `event-wall`, `lag.seconds` is `seen` minus `wall` for the newest event that arrived while the room was
watching, and null until one has. Baseball is `event-wall`. Hockey stamps no play with a time of day, so it is
`source-stamp` when the response carries an `Age` and `none` when it does not; that can change from read to read.

Current responses require `observed <= now < freshUntil`, with a valid deadline no more than 60 seconds after
`observed`. This applies to live, pre-game, postponed and final states alike. `stale` remains a compatibility field;
marked-stale or expired states are withheld, not rendered as old facts. A failed read changes when retrying is allowed,
never the successful read's deadline.

## API

All routes are `GET` or `HEAD`, public, read-only, and send `Access-Control-Allow-Origin: *` and
`X-Content-Type-Options: nosniff`. No answer sets a cookie. Any other method is `405` with `Allow: GET, HEAD`. A
`HEAD` gets the headers and no body, and never opens a stream.

| Route | Returns | Cache-Control |
|---|---|---|
| `/api/board` | `{ observed, freshUntil, date, games: GameRef[], missing: string[], stale: string[] }`: only fresh source lists, live and in a break first, then not started, finished, postponed and unknown; within each, by start. `missing` names excluded/unavailable adapters, so partial coverage is not a quiet day. `stale` is empty on current successes. `observed` is the oldest included check and `freshUntil` the earliest included deadline; each game also carries its own metadata | Up to `public, max-age=5, must-revalidate`, bounded by remaining freshness |
| `/api/board?date=YYYY-MM-DD` | The same for that slate. The date must be a real day within seven days of the current slate, else `400 bad_date` | As above |
| `/api/game/{key}` | Fresh `GameState` with the newest 80 events, or an unavailable error; final games revalidate too | Up to `public, max-age=2, must-revalidate`, bounded by remaining freshness |
| `/api/game/{key}?format=line`, `text` or `md` | The same moment as plain text for an AI (below), `text/plain; charset=utf-8`. Any other format is `400 bad_format` | as above |
| `/api/game/{key}/events` | `{ key, observed, freshUntil, events: GameEvent[] }`: every event so far, in `seq` order, from a fresh source check | as above |
| `/api/game/{key}/stream` | Server-sent events (below) | `no-store` |
| `/api/health` | `{ ok, time, adapters: [{ id, ok, checked }], profiles: { sweep_age_s, rows_today } }`: each source's last slate read and the profile store's sweep/write counters. Profile values are never included | `no-store` |
| `/data/sources.json` | The source registry index (a static file) | |

Public board, game and event snapshots may be reused at the same Cloudflare location for the lifetime above. A cache
hit still spends the per-client admission and keeps the original observation time and deadline; `Age` counts against
the original cache lifetime, which is never renewed. `x-shortstop-observed` and `x-shortstop-fresh-until` carry the same
metadata for text and other current routes. Less than one whole second of freshness means `no-store`; final status
never grants a day of reuse. Authentication headers, cookies and unrecognized query options bypass this cache. Streams, health,
profiles, questions and registry reads are not cached here. Cache eviction falls back to the normal object request.

**The slate date** is the UTC date of "now minus ten hours", so a night game stays on its evening's slate. A slate is
the source's own game day for that date, which runs past midnight UTC: the NHL's 2026-12-14 slate holds games
starting from 19:00 UTC that day to 03:00 UTC on the 15th.

**A game key is taken** only when it has the shape `<adapter>.<league>.<id>`, the adapter and league exist, the
adapter accepts the id (NHL: `20` and eight digits; baseball: five to seven digits, no leading zero), and a board has
listed the key on some date. A key nobody has listed gets one look at the current slate, at the board's usual pace.
Anything else is `404 not_found` before any room is made or any source is asked.

**Errors** from the routes above are JSON `{ error, message }` in fixed words, `no-store`. Nothing from a source, no
address and no stack trace is ever in one. The tool routes answer differently ([below](#the-tool-routes)).

| Status | `error` | When |
|---|---|---|
| 400 | `bad_date`, `bad_format` | As above |
| 404 | `not_found` | No such route, a key that is not taken, or a game the source says it does not have |
| 405 | `method_not_allowed` | Not `GET` or `HEAD` |
| 502 | `source_down` | No successfully checked, unexpired source copy is available |
| 503 | `busy` | A game already has 200 listeners, or 3 from this client (`Retry-After: 30`), or a slate could not be had and two callers already wait for it (`Retry-After: 15`) |
| 503 | `unavailable` | Shortstop itself could not answer |

### The tool routes

Four routes run the MCP tools ([mcp.md](mcp.md)) for programs that do not speak MCP. Each answers JSON: the tool's
answer, exactly what the MCP result carries as `structuredContent` ([the answer
contract](architecture.md#the-answer-contract)), whose `answer` field is the quotable text with its source and time.
They answer `GET` and `HEAD`, with `Cache-Control: no-store`. A query parameter left empty counts as left out.

| Route | Tool | Query |
|---|---|---|
| `/api/ask` | `ask_sports` | `q`: the question, 3 to 400 characters (required). `tz`: the person's IANA time zone, for "tonight" and printed times; default UTC |
| `/api/sources` | `find_sports_sources` | `sport`, `data`, `competition`, `query` (at least one), `unusable` (`true` or `1` also lists sources that cannot be read now, with the reason), `limit` (1 to 25, default 10) |
| `/api/sources/{id}` | `find_sports_sources` | None: the source `{id}` in full, with each endpoint and its typed parameters |
| `/api/source/{id}/{endpoint}` | `read_sports_source` | The endpoint's own parameters as `name=value`, then `pick`, `offset` and `max_chars` as the tool takes them. An endpoint parameter named like one of those three goes as `params=<name>=<value>` |

For example, `/api/ask?q=Flyers%20score&tz=America/New_York`, `/api/sources?sport=cricket&data=live`,
`/api/sources/nhl-api-web` and `/api/source/nhl-api-web/scoreboard?date=2026-12-14&pick=games[].id`.

| Status | When |
|---|---|
| 200 | An answer, including a `handoff` to another tool |
| 400 | `bad-argument`: a parameter missing, of the wrong type or out of range |
| 403 | `refused`: an address in a parameter, or a source that cannot be read (its robots.txt, a usage preference, its own refusal, or a key it needs) |
| 404 | `no-match` (no such game, team or source) or `not-covered` (outside what Shortstop reads) |
| 429 | Over the per-client limit below, with `Retry-After: 60` |
| 502 | `source-down`: the source did not answer |
| 503 | `busy`, with `Retry-After`: a source's pace or the reader's budget is spent for now |

An error body is the same contract with `type: "error"` and `error: { code, message, retry_after_s }`, and its
`answer` says what was wrong, what is accepted and the exact call to make instead. Unlike the routes above, it may
quote the request back, cleaned (`No game on the current slate matches "Leafs"`), but never a web address, a stack
trace or a key.

**The per-client limit.** Each tool route asks the limit first, and so does every MCP tool call: 60 calls a minute
from one client address. An IPv4 address counts whole and an IPv6 address by its first 64 bits, and the count is
kept by each Cloudflare location for itself. Calls from Anthropic's published outbound ranges (`160.79.104.0/21` and
`153.61.208.0/20`) are not counted per address, because every Claude user's calls come from them. Over the limit a
tool route answers `429` with `Retry-After: 60`; MCP answers a `busy` tool result with `retry_after_s: 60` instead
([mcp.md](mcp.md#limits)). The limit spares the game rooms, the reader and the sources; the Worker has already run
when it says no. The routes in the first table are not limited.

### The text formats

All three are made from the same `GameState` by pure functions in [`worker/src/text.ts`](../worker/src/text.ts): the
same state always gives the same text, and no clock is read. Feed text in them is cleaned: control and invisible
characters removed, links removed (the only address shown is the source's own page), and Markdown marks escaped.

| Format | What it is |
|---|---|
| `line` | One line of at most 139 characters: the phase in capitals, the score, the period and clock (or the break's time left), then as much of the situation and the newest play as fits, then the source and how old its newest fact is |
| `text` | A block at most 72 columns wide for a terminal or a code block: the teams and score, the rink with the newest shots and goals marked, or the diamond with the runners, count, batter, pitcher and last pitch, the line score by inning, the newest five plays quoted, and the source |
| `md` | Markdown for a chat app: the status, a score table (shots on goal in hockey, runs by inning in baseball), the situation as a list, the newest eight plays as a quotation, and the source as a link |

Public current-data routes do not render an expired state with an old-data warning: they return an unavailable error.
Explicit recorded or paused views stay dated and labelled historical.

Every render lists the visiting team first, as the score does ("FLA 3 at PHI 3"). Hockey strength is the one field
the model orders the other way (home first), so the renders name uneven counts by team in the visitors-first order
(`Skaters FLA 4, PHI 5`) and keep `5v5` only for even strength, which cannot be read backwards. A strength that is not
a count of skaters is not shown.

### The stream

| Event | Data | When |
|---|---|---|
| `state` | Fresh `GameState`, including `observed` and `freshUntil` | On connect, and full fresh recovery after unavailability |
| `patch` | Fresh `Patch`, including `observed` and `freshUntil` | Whenever source facts changed |
| `ping` | `{ observed, freshUntil }` from the actual successful read | Immediately after a successful read, even when facts did not change; also after 15 seconds with no other message, retaining the same deadline |
| `unavailable` | Fixed error/message/retry metadata, no game facts | Current state cannot be verified or its successful-read deadline expires |
| `end` | `{ observed }` | Once the game is over for good (below). The stream closes right after it, and the event carries `retry: 3600000`, so a browser's `EventSource` left open waits an hour before it connects again. A stream opened on a game already over is the `state` and the `end`, closed at once |

A **patch** carries every game field again (`observed`, `freshUntil`, `phase`, `clock`, `clockSeconds`, `clockRunning`,
`breakSeconds`, `period`, `score`, `situation`, `eventCount`, `lag`, `stale`) and the events only as far as they
changed:

- `events`: every event that arrived or changed since the last message, in `seq` order. That includes an event
  whose `seq` moved because the source inserted, removed or reordered events before it.
- `withdrawn`: the ids of events the source has taken back.

A client applies a patch by removing the `withdrawn` ids, putting each event in place of the one it holds with the
same `id` (or adding it), and ordering by `seq`. A client that holds only the 80 events of the `state` may be sent
older events that moved; it can add them or drop them. A client that reconnects gets a fresh `state` and should
replace what it held with it (and fetch `/events` if it needs the older ones).

A successful unchanged read sends a `ping` with its actual observation and deadline. A timer-only heartbeat repeats
those values; transport activity never invents a successful read. When no valid current copy remains, the stream sends
fact-free `unavailable`, never a stale full patch. A failed read cannot extend the old deadline. Recovery sends a full fresh `state` so a client cannot combine new validity
with old plays, scores or situations. Clients hide expired facts even if no further event arrives.

Limits: 200 listeners per game, 3 from one client (one address, or one IPv6 /64) and 12 from one IPv6 /48, then
`503 busy`. A listener that falls 32 messages behind is closed; it can connect again. A stream is held 15 minutes at
most: then a `ping` carrying `retry: 2000` comes last and the stream closes, and a browser's `EventSource` connects
again two seconds later and gets a fresh `state`. A game more than 15 minutes from its start is not held at all: its
stream is the `state`, with a `retry:` that brings the client back 10 minutes before the start (an hour at most), then
the stream closes; a postponed game's `retry:` is an hour. Nothing holds a stream open once the game is over: an open
stream keeps the game's room awake, and an awake room is billed by the second. The live view that `show_game` opens in a
chat app holds its stream only while it is on screen, the game is under way or about to start, and someone touched the
view in the last 15 minutes ([mcp.md](mcp.md#the-live-view)); a client of your own should be as sparing.

A heartbeat goes to every listener after 15 seconds in which they were sent nothing, only while its underlying state
is still fresh. It retains the successful read's original deadline. A new listener's `state` goes to that listener
only, so it does not put off the others' heartbeat.

## What is read when

- **The board** ordinarily checks an adapter's slate for a date every 15 seconds, adjusted to source pace and the
  successful copy's freshness deadline, at most a minute. A healthy check can run sooner when that deadline is shorter;
  mandatory source pauses still apply. Reads of one adapter run one at a time, at least 2 seconds apart
  whatever their dates, so last night's slate asked a moment after today's is read 2 seconds later, not 15. A list
  read within its gap is answered at once. An older one is read again when the adapter's turn is free (the caller
  waits for that read) and answered only if still fresh after the wait. A date with nothing usable waits its turn, with at
  most two callers in line; a third is answered `busy` with the seconds until the line clears. A failed read doubles
  retry timing, up to a minute, without extending an earlier success. Only unexpired lists are included; unavailable
  adapters go in `missing`. If none is fresh, the board returns an error rather than old entries or a misleading empty
  slate. `/api/health` and the check of a key nobody has listed use the same source pace.
- **A game's room** reads its source only while someone listens to the stream, or when a snapshot (`/api/game/{key}`,
  its `/events`, a text format) is asked for and what it holds is older than its wait. The wait is the adapter's cadence
  for the phase or the source's own pace, bounded to 3–60 seconds for successful-copy freshness. Retry timing is
  separate: failures back off and mandatory source/robots pauses can outlast freshness, leaving data unavailable.
  A healthy scheduled read may run at a shorter freshness deadline; it never overrides a mandatory pause.
  Both adapters' cadences:
  3 s live, 10 s in a break, 30 s before the start, 300 s otherwise (so 60 s, the most a room waits).
- **Baseball's push channel.** While a room has stream listeners, it also listens on
  [MLB's Gameday channel](wss://ws.statsapi.mlb.com/api/v1/game/push/subscribe/gameday/{gamePk}). A message names a feed
  timestamp; the room reads `feed/live?timecode={timeStamp}` for that moment instead of waiting for its next poll. Messages arriving
  together are combined into one read of the newest timestamp, at most once every 3 seconds, or less often when
  robots.txt asks for a longer gap. A read already under way finishes first. A poll returning a copy older than the
  newest pushed read cannot take its place. Polling goes on at its usual pace if the channel stops answering.
  One channel serves every viewer of a game and closes when its last viewer leaves or the final correction window
  ends. Network failures and a closed channel reconnect after 5 seconds, doubling to 5 minutes. A challenge, usage
  preference, sign-in page or `401`, `403` or `451` is held for the whole push host for a day in the shared Reader,
  across every game and through eviction. A `429` pauses that host for its `Retry-After`, a minute at least,
  including valid pauses longer than a day. Every connection checks that hold before contacting the source. An open channel checks
  it before using a message, and a queued pushed read checks again before its turn; a newly held refusal closes the
  channel and drops the queued read. A missing shared outcome stops push access and leaves polling as the fallback.
  A refusal of one game's channel alone, such as a `404`, is kept for that game. Every
  handshake checks its own fixed host, robots.txt and usage preferences, sends the declared bot identity and signature,
  follows no redirect, and ends within 8 seconds. A non-upgrade body's first 32 KiB are checked for a bot block or
  sign-in page within the same deadline. The channel is listened to only; nothing is sent on it.
- **After the final**: a score or a play can still be corrected after the horn (the NHL calls a game `OVER`, then
  `FINAL`, then `OFF`; all three read `final`). So the room goes on reading for **ten minutes after the first final
  read**, once a minute while it is asked, and sends any correction as a patch. A read that is no longer final starts
  the ten minutes again. A game first read as final twelve hours or more after its scheduled start is long over and
  ends at once. When the game is over for good the room stores it (its state, and its events in rows of 200), sends
  `end`, and releases the held stream and push channel. The archive preserves history, not permanent freshness:
  requests after its deadline revalidate on demand, with at most a 60-second successful-copy window and the same
  mandatory source pauses. There is no forever-fresh final or 24-hour final API cache.
- **A registry read** (`read_sports_source`, and `/api/source/{id}/{endpoint}`) reads one endpoint that the
  registry lists (`https://shortstop.sh/data/registry.json`, written from [`sources/`](../sources/README.md)), its
  address built from typed parameters, never taken from a caller. Every one goes through one reader object, so its
  pace and budget hold for every caller at once:
  - **A held copy first.** The source's `s-maxage` (else `max-age`), less its upstream `Age` or apparent age from
    `Date`, is a hard freshness bound. With no explicit lifetime, the default is the longest of 30 seconds, the
    endpoint's cadence and the robots.txt crawl delay, capped at an hour; upstream age consumes that default too.
    Body-read time consumes freshness rather than restarting it. An `Expires` header applies when no explicit max-age
    is present. Invalid/future timestamps or already-aged-out responses fail closed. `no-store`, `no-cache`, `private`
    and cookie responses are not reused. A freshly validated zero-TTL response may answer its own bounded request once.
    Internal replies carry exact `readAt`, `expiresAt` and `reusable`; MCP exposes `as_of`, `fresh_until` and `reusable`.
    Each reusable answer keeps its original read time and age (`lag.basis` `cache`).
    The reader holds at most 200 copies and 24 MiB of weighted text/JSON in memory, dropping the least recently used.
    Public source copies may also survive an idle Reader's eviction in the Cache API at that Cloudflare data center;
    addresses built from caller values stay in memory only. This is best-effort caching: eviction or a different
    data center can still miss. Restoring a copy never extends its lifetime, and rechecks refusals and robots rules
    at every redirect hop. Read copies never enter Durable Object storage; robots, refusals, host pauses and aggregate admission counts do.
  - **One read at a time to a host**, at least a second apart, or longer when the site's robots.txt asks
    (`Crawl-delay`, `Request-rate`) or the registry lists a crawl delay for the source. A wait of up to five seconds is
    waited out; a longer one is answered `busy` with how long. No expired copy is substituted.
  - **A budget for every host together:** at most 20 reads a minute and 10,000 a day, counted from 00:00 UTC, its
    robots.txt reads included. The aggregate day count and bounded rolling-minute timestamps survive Reader eviction;
    they contain no caller identifier. A storage failure stops new upstream reads. When the budget is spent the
    answer is an already-fresh reusable copy, else `busy`. Backoff, a failed read or eviction cannot renew it.
  - **Visiting hours.** Outside a robots.txt `Visit-time` window nothing is read: `busy` until the window opens.
  - **Refusals are kept a day, as wide as they were meant.** A challenge page, or a usage preference in a response
    header, holds the whole host and source for 24 hours. A `401`, `403` or `451`, or a sign-in page or redirect, holds
    only the address that answered it: for 24 hours, or 10 minutes when the address was built from a caller's values.
    A host that answered `429` is left alone for as long as its `Retry-After` asks, a minute at least. The pause is
    stored through eviction and checked before other paths or robots.txt can contact that host. Valid delays have
    no one-day cap; a delay beyond the runtime's representable date range becomes a bounded hold that never expires
    within that range.
  - **robots.txt outcomes for the whole Worker.** The reader keeps each origin's outcome in storage for a day (a
    file that could not be read for a minute), and every Room and the Board ask it before reading a robots.txt
    themselves (`POST https://reader/robots`, inside the Worker only), so one origin's file is read about once a day
    however many objects wake. When the reader cannot answer (its budget spent), an object reads the file itself and
    keeps it for the day.
Within one Reader instance, one caller (an address, or an IPv6 /64) gets 6 reads a minute and 1,500 a day, and one
IPv6 /48 gets 10 and 3,000. These caller shares stay in memory and restart on eviction; they are best-effort daily
shares, while the global budget survives eviction. Anthropic's shared addresses count only in the whole. No caller
address or address-derived tag is written to the Reader's store.

## What the server promises a source

- **One reader.** A game's room reads its source once per wait no matter how many people are watching, or once for
  the newest change named by its push channel (at least 3 seconds between reads), and only while someone is watching
  or asking. Nobody watching and nobody asking means no reads or held source channel.
- **The source sets mandatory limits.** Cache hints guide normal polling, and a healthy check can revalidate at a
  shorter freshness deadline. A change its own push channel names can supersede a cache lifetime; neither path
  overrides robots.txt delays, source refusals or mandatory retry pauses.
- **One honest user agent**, `ShortstopBot/0.1 (+https://shortstop.sh/bot)`, and only hosts that the
  [registry](../sources/README.md) lists as usable: `https` on the default port, no credentials in the address, and
  every redirect held to the same list (at most three). The reader of registry endpoints holds each read to the
  hosts of that one source, and checks each redirect's own robots.txt.
- **Signed requests,** once the deployment's signing key is set (`BOT_SIGNING_JWK`): every request for a page or an
  API is signed with Web Bot Auth, `Signature-Agent: "https://shortstop.sh"`, a new signature for each hop of a
  redirect, with the public keys at `https://shortstop.sh/.well-known/http-message-signatures-directory`. Requests
  for robots.txt are not signed. Without the key nothing is signed ([the bot page](https://shortstop.sh/bot)).
- **robots.txt and usage preferences decide.** A path disallowed for `*` or `ShortstopBot` is not read. Nor is a path
  that robots.txt disallows by name to the agents that fetch for a person's AI question (`ChatGPT-User`,
  `Claude-User`, `Perplexity-User` and the like) from three or more makers: reading under a name the site did not list
  would get around a refusal aimed at this kind of reader. One or two makers named is about those makers. The one
  exception is a registry read of an API whose own documentation invites programs and is linked in the registry
  (`basis: "documented-api"`), and only past a disallow in the `*` group. A group that names `ShortstopBot`, the
  three-makers rule, a robots.txt that cannot be read, and a `Content-Signal` or `Content-Usage` preference (in
  robots.txt or a response header) that says no to AI input, to search or to bots are aimed at this reader and stop a
  documented API too. The Reader and the game feeds apply these rules at read time, as `scripts/sources.mjs` does
  when it sets a source's status.
- **A refusal is an answer.** Nothing retries a failed read early, and nothing changes a header to get past one. A read
  that fails waits twice as long before the next. A registry read that a source refuses (401, 403, 451, a challenge or
  a sign-in page) is not asked again for a day, at the width above.
  Live-game feed reads share that refusal memory with the registry Reader: a plain `401`, `403` or `451`, sign-in
  page or sign-in redirect holds only the original URL; a bot challenge or usage refusal holds its host. A `429`
  pauses the host for the full `Retry-After`. Private binding checks admit only the compiled NHL and MLB hosts and
  bounded canonical HTTPS addresses; URL hold identities are hashes, including long MLB field queries. A missing
  refusal outcome stops access. Cached reads, redirect destinations and robots.txt lookups consult the same holds.
- **Bounded reads.** Eight seconds for the whole read, redirects and body included; at most 6 MB of body for a game's
  feed, 2 MiB for a registry endpoint, whose HTML, XML and feeds are converted from their first 512 KiB only.

## What the server promises a reader

- **Source text is untrusted.** Event text, player names and team names come from outside. Adapters strip terminal
  escape sequences whole, then control and invisible characters, and cap the length; the text renders clean them
  again; the site sets them as text, never as HTML.
- **No tracking.** No cookies, no analytics, no third-party requests.
- **Only fixed hosts.** A game id is checked against its adapter's format before it goes into a URL, and the server
  fetches from the adapter's own hosts only.
- **No keys in reach.** Feeds that need a login are read by the server with keys held as encrypted secrets
  ([SECURITY.md](../SECURITY.md)); a response never carries one.

## For code inside the Worker

[`worker/src/engine.ts`](../worker/src/engine.ts) gives the same answers as data, with the same checks and the same
Durable Objects, and no HTTP request to the Worker itself: `getBoard(env, date?)`, `getGame(env, key)`,
`getGameText(env, key, format)`, `getEvents(env, key)` and `getHealth(env)`. A refusal or failure is thrown as an
`EngineError` with the HTTP status and the error word above. `roomOf(env, key)` gives the room of a key that is taken,
for its stream (`https://room/stream?key=...`). The game tools of the MCP server (`list_games`, `get_game`,
`get_plays`, `show_game`) read only through these functions, so they ask the same board and rooms as the routes above
and no source is read twice for the same moment.

## Decisions on what the hockey adapter asked of the engine

1. **Events keyed by position.** Done: the room keys events by the source's `id`, numbers them itself, sends changed
   events again and withdraws removed ones (above). Tested on a recorded game whose second read inserts, removes and
   swaps plays ([`worker/test/core-events.test.ts`](../worker/test/core-events.test.ts)).
2. **The clock in an intermission.** Done: `breakSeconds`, the break's own time, in the `break` phase only. The game
   clock stays null there, and the text renders say "12:31 left in the break" and never show a game clock in a break.
3. **Reading after the first final read.** Done: the correction window, then archiving and on-demand revalidation
   (above). Final snapshots use at most two seconds of API reuse within the original freshness deadline, never a day.
4. **Event text that the adapter writes.** Done: `GameEvent.text` says it is the source's sentence where there is
   one, else written by the adapter from the source's fields.
5. **Strength and empty net.** Done: written down in `model.ts` and above (home first, extra attacker counted, the
   side whose own net is empty, both empty reads null).
6. **What `board(date)` means.** Done: the source's own slate for that date, which runs past midnight UTC.
7. **What the fetcher throws.** Done: `NotFound` for a 404, `SourceDown` for every other failure; written on `Fetcher`.
8. **A start time to be decided.** Not done: no flag. Neither feed's marker for it has been recorded, so a flag could
   not be set from evidence. A game the source marks that way reads `pre` with whatever start the source carries.
   Revisit when one is recorded.
