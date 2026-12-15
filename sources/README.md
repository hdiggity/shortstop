# Source registry

Every place Shortstop can get sports data from is one JSON file here: `sources/<category>/<id>.json`. A source is
data, not code, so adding one is cheap and the list can grow very large.

## What reads a source

One kind of request: a person asks their AI agent a sports question, and Shortstop reads the one response that
answers it. It does not walk a site, copy a site, or keep a copy to train a model on. Each rule below follows
from that.

## Rules

- **One honest user agent.** Shortstop asks as `ShortstopBot/0.1 (+https://shortstop.sh/bot)` and never disguises
  itself as a browser. A source that refuses that agent (a 403, a challenge page, a login wall) is `blocked`, and
  nothing is tried to get around it.
- **robots.txt decides for pages.** A path robots.txt disallows, for `*` or for `ShortstopBot`, is `blocked`. No
  robots.txt means no objection. Where the file asks for a pace (`Crawl-delay`, `Request-rate`) or for visiting
  hours (`Visit-time`), the tools keep to it.
- **Usage preferences are read for what they say.** robots.txt and response headers can now say what content may be
  used for (`Content-Signal`, `Content-Usage`). A "no" to AI input, or a "no" to search or to bots with nothing
  said about AI input, refuses this reader, and the source is `blocked`. A "no" to training alone does not: nothing
  read here trains a model.
- **A documented API answers to its own documentation.** Some operators publish an API for outside programs and
  also keep crawlers off its host in robots.txt. A program calling that API by name, the way its documentation
  describes, is what the operator asked for. Such a source may be used: its manifest says
  `access.basis: "documented-api"`, names the documentation in `docs`, and still records what robots.txt says.
- **Terms are recorded, not guessed.** Each manifest says, in a sentence, what the source's terms allow, and sorts
  it into `terms.automation`:
  - `permitted`: programs are invited (an API with terms of its own, an open licence).
  - `silent`: the terms say nothing about automated reading.
  - `restricted`: the terms bar automated collection in general words (robots, spiders, scrapers, crawling, data
    mining, bulk copying) or bar AI training. Those clauses describe a crawler or a training set, which this
    reader is not.
  - `barred`: the terms name what this reader does and refuse it: reading by an AI agent or assistant, or use of
    the content in AI answers.

  `terms.public_display` says whether a public page may show the data. A deployment chooses how far to go with
  `SOURCE_POLICY`: `standard` (the default) uses every source that robots.txt and the source's own servers allow,
  except `barred` ones; `open` uses those too; `strict` also leaves out `restricted`. Where two sources hold the
  same fact, the one with the more permissive terms is asked first.
- **Logins and keys never appear here.** A manifest names the environment variable a key goes in
  (`access.env`), and a URL shows it as a placeholder such as `{THE_ODDS_API_KEY}`. Values live only in the
  deployer's `.env` (see [SECURITY.md](../SECURITY.md)).
- **Only listed endpoints are read.** An endpoint with `params` can be read through Shortstop. Every
  `{placeholder}` in its URL is either one of those typed parameters or the name of a key. A caller's value is
  checked against the type before it goes into the URL, so the reader cannot be pointed at anything else.
- **Claims are checked.** `verified` means the endpoint answered today, with no login, and returned the fields the
  manifest lists. `node scripts/sources.mjs probe` repeats that check for the whole registry.
- **Blocked and dead sources stay listed,** with the reason, so nobody adds them again.

## Status

| Status | Meaning |
|---|---|
| `verified` | Answered the declared agent today with no login, nothing above refuses it, and the listed fields were there |
| `needs-key` | A documented source that needs an account or key. Usable once a deployment has one |
| `candidate` | Found, not yet checked |
| `blocked` | robots.txt, a usage preference or the source's own servers refuse this reader. Never used |
| `dead` | Gone |

## Fields

| Field | What it holds |
|---|---|
| `id` | kebab-case, unique, the same as the file name |
| `name`, `operator`, `homepage`, `docs` | What it is, who runs it, where it lives. `docs` may be `null` |
| `kind` | How data arrives: `stream` (push), `poll`, `crawl` (pages), `bulk` (downloads), `search` |
| `tier` | `official` (the league or body itself), `licensed`, `market` (books, exchanges, prediction markets), `aggregator`, `editorial`, `community`, `social`, `search` |
| `covers.sports` | kebab-case sports, or `["all"]` |
| `covers.competitions` | Leagues and tournaments by name |
| `covers.data` | Any of: `live`, `play-by-play`, `scores`, `schedule`, `stats`, `history`, `odds`, `markets`, `news`, `injuries`, `transactions`, `social`, `video`, `identity`, `venues`, `weather`, `officials`, `tickets`, `rankings`, `search` |
| `access` | `auth` (`none`, `key`, `oauth`, `login`, `license`), `env` (variable names), `signup` (URL or `null`), `cost` (`free`, `free-tier`, `paid`, `unknown`), `documented` (does the operator document it?), `limits`, and optionally `basis`: `documented-api`, `public-page` or `public-endpoint` (one the operator serves but does not document) |
| `endpoints` | `name`, `url` (https or wss, `{placeholders}` allowed), `format`, optional `cadence_s` and `about` (one line an agent reads to choose it). An endpoint with `params` is callable: see below |
| `robots` | `url`, `verdict` (`allowed`, `disallowed`, `none`, `unreachable`), `checked`, `note`, and where the file states them `crawl_delay_s` and `signals` (its usage preferences, such as `search=yes, ai-train=no`) |
| `terms` | `url`, `summary` (what they allow, in a sentence or two), `automation` (`permitted`, `silent`, `restricted`, `barred`: see Rules), `public_display` (`yes`, `no`, `unclear`), `attribution`, `checked` |
| `freshness` | `latency_s` behind the event, and its `basis` (`measured`, `documented`, `estimated`, `unknown`) |
| `probe` | The check that was run: `at`, `url`, `status`, `content_type`, `bytes`, `sample_fields` (paths such as `games[].id`). `null` if none |
| `status`, `notes` | See above |

### Callable endpoints

`params` maps each `{placeholder}` in the URL to what it accepts. An endpoint whose URL takes none has
`"params": {}`.

```json
{
  "name": "scoreboard",
  "about": "Every game on one date, with score, period and clock",
  "url": "https://api.example.com/v1/scoreboard/{date}?league={league}",
  "format": "json",
  "params": {
    "date": { "type": "date", "example": "2026-01-15", "about": "The day, in the league's local time" },
    "league": { "type": "enum", "values": ["nhl", "ahl"], "default": "nhl", "example": "nhl" }
  }
}
```

| Type | Accepts |
|---|---|
| `int` | Digits only |
| `year` | A four-digit year |
| `date` | `YYYY-MM-DD` from the caller, written into the URL in `format` (`YYYYMMDD`, `MM/DD/YYYY` and so on) |
| `slug` | Letters, digits, `.`, `_`, `~`, `-`. No slash, no query |
| `enum` | One of `values` |
| `text` | Words for a search box: letters, digits, spaces and light punctuation, percent-encoded |

Each parameter carries an `example` that passes its own type and that the endpoint answers. A parameter with no
`default` must be given.

## Tools

```sh
node scripts/sources.mjs validate            # schema, ids, no credentials in any file
node scripts/sources.mjs robots <url>        # what robots.txt says about one URL
node scripts/sources.mjs probe [id|category] # re-run the recorded checks
node scripts/sources.mjs index               # rebuild sources/index.json and the callable registry the server reads
node scripts/sources.mjs env                 # rewrite .env.example: the name of every key a manifest asks for
node scripts/sources.mjs call <id> <endpoint> [name=value ...]   # read one callable endpoint and print its shape
```
