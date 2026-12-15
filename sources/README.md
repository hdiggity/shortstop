# Source registry

Every place Shortstop can get sports data from is one JSON file here: `sources/<category>/<id>.json`. A source is
data, not code, so adding one is cheap and the list can grow very large.

## Rules

- **One honest user agent.** Shortstop asks as `ShortstopBot/0.1 (+https://shortstop.sh/bot)` and never disguises
  itself as a browser. A source that refuses that agent is `blocked`.
- **robots.txt decides.** A path robots.txt disallows is `blocked`. No robots.txt means no objection. Where the
  file asks for a pace (`Crawl-delay`, `Request-rate`) or for visiting hours (`Visit-time`), the tools keep to it.
- **Logins and keys never appear here.** A manifest names the environment variable a key goes in
  (`access.env`), and a URL shows it as a placeholder such as `{THE_ODDS_API_KEY}`. Values live only in the
  deployer's `.env` (see [SECURITY.md](../SECURITY.md)).
- **Claims are checked.** `verified` means the endpoint answered today, with no login, and returned the fields the
  manifest lists. `node scripts/sources.mjs probe` repeats that check for the whole registry.
- **Blocked and dead sources stay listed,** with the reason, so nobody adds them again.

## Status

| Status | Meaning |
|---|---|
| `verified` | Answered today with no login, robots.txt allows it, and the listed fields were there |
| `needs-key` | A documented source that needs an account or key. Usable once a deployment has one |
| `candidate` | Found, not yet checked |
| `blocked` | robots.txt, the source's edge or its terms refuse automated reading. Never used |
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
| `access` | `auth` (`none`, `key`, `oauth`, `login`, `license`), `env` (variable names), `signup` (URL or `null`), `cost` (`free`, `free-tier`, `paid`, `unknown`), `documented` (does the operator document it?), `limits` |
| `endpoints` | `name`, `url` (https or wss, `{placeholders}` allowed), `format`, optional `cadence_s` |
| `robots` | `url`, `verdict` (`allowed`, `disallowed`, `none`, `unreachable`), `checked`, `note` |
| `terms` | `url`, `summary` (what they allow, in a sentence or two), `public_display` (`yes`, `no`, `unclear`), `attribution`, `checked` |
| `freshness` | `latency_s` behind the event, and its `basis` (`measured`, `documented`, `estimated`, `unknown`) |
| `probe` | The check that was run: `at`, `url`, `status`, `content_type`, `bytes`, `sample_fields` (paths such as `games[].id`). `null` if none |
| `status`, `notes` | See above |

## Tools

```sh
node scripts/sources.mjs validate            # schema, ids, no credentials in any file
node scripts/sources.mjs robots <url>        # what robots.txt says about one URL
node scripts/sources.mjs probe [id|category] # re-run the recorded checks
node scripts/sources.mjs index               # rebuild sources/index.json
node scripts/sources.mjs env                 # rewrite .env.example: the name of every key a manifest asks for
```
