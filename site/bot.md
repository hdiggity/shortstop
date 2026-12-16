# ShortstopBot

ShortstopBot is the reader behind Shortstop, open-source sports data for AI agents. When someone asks their AI assistant about a game, Shortstop looks the answer up at a sports source, live, and names that source in its answer. It is a live lookup for one person's question: not a training crawler, and not a bulk scraper.

## How to recognise it

    User-Agent: ShortstopBot/0.1 (+https://shortstop.sh/bot)

One name, never a browser's. It never signs in, and never changes its name to get past a refusal. It runs on Cloudflare Workers, which add `CF-Worker: shortstop.sh` to every request it makes. There is no list of addresses: Workers share theirs with other services. Trust the name and the signature, not the address.

**Signed requests.** Once its signing key is set, every page or API request it makes is signed with Web Bot Auth (HTTP message signatures, RFC 9421):

    Signature-Agent: "https://shortstop.sh"
    Signature-Input: sig1=("@authority" "signature-agent")
      ;created=…
      ;keyid="…"
      ;alg="ed25519"
      ;expires=…
      ;nonce="…"
      ;tag="web-bot-auth"
    Signature: sig1=:…:

`Signature-Input` is sent as one line, folded here to fit. Each signature covers your host name and the `Signature-Agent` header, is made with an Ed25519 key named by its thumbprint, and expires a minute after it is made. The public keys are at https://shortstop.sh/.well-known/http-message-signatures-directory. Until that address lists a key, requests are unsigned. Requests for robots.txt are never signed.

## What it reads

Only addresses written down in its public source list (https://shortstop.sh/data/sources.json, and `sources/` at https://github.com/hdiggity/shortstop), and only when a question needs one. It does not crawl or follow links. Nothing it reads is used to train a model, and nothing is resold.

- **Live games.** One reader serves everyone following a game, only while someone is asking. Default refresh intervals are 3 seconds during play, 10 in a break and 30 before the start; a schedule defaults to 15 seconds. A shorter freshness deadline can bring a healthy refresh forward where your source policy permits. Your cache lifetime, explicit waits and robots.txt minimums still govern access. Schedule reads of one site are at least 2 seconds apart.
- **Everything else** (standings, stats, odds, news, other sports) is one endpoint listed in https://shortstop.sh/data/registry.json, read for one person's question, its parameters checked against the types the list declares. One reader makes all of these reads: at most one at a time to a site, at least a second apart or longer when your robots.txt asks (`Crawl-delay`, `Request-rate`), and 20 a minute across every site. What it reads is kept in memory for up to an hour, so the next person asking the same thing does not cause another read.

Freshness never overrides a refusal or a required wait. Copies are reused only within their remaining source freshness window, with source age and read time counted. If no valid copy remains, Shortstop answers unavailable instead of serving expired facts.

## What stops it

- **robots.txt.** A path disallowed for `*` or for `ShortstopBot` is not read. Shortstop reads a site's robots.txt before reading the site, and keeps what it said for up to a day, one copy shared by every part of the service, so your file is read about once a day however many games or questions need your site. If the file cannot be had (a server error, no answer), nothing else on the site is read until it can be, unless an earlier copy is held; it is asked for again after a minute. Any other 4xx means there is no file.
- **Agents that fetch for a person, named.** A robots.txt that disallows a path by name to the agents that fetch a page for a person's AI question (ChatGPT-User, Claude-User, Perplexity-User and the like) from three or more makers refuses ShortstopBot that path too, though it is not named: reading under a name you did not list would get around a refusal aimed at this kind of reader. One or two makers named is about those makers, and a group of training crawlers only is not about Shortstop.
- **The one exception.** An API whose own documentation invites programs to call it, with that documentation linked in the source list, is called as documented even where robots.txt disallows the path for every crawler (`User-agent: *`). That is all it covers: a group that names ShortstopBot, the rule on agents named above, a usage preference, a robots.txt that cannot be read, and your servers' refusals all stop it.
- **A usage preference.** A `Content-Signal` or `Content-Usage` line, in robots.txt or in a response header, that says no to AI input, to search or to bots. A no to AI training alone does not stop it, because nothing it reads is used for training.
- **Your servers.** A 401, 403 or 451, a 429, a challenge page or a login wall ends that read, and the reader never tries another address or name for the same thing. A live game's reader then waits twice as long after each failed read in a row, up to a minute. The reader of the other endpoints keeps a refusal for a day: a challenge page, a bot defence's block page or a usage preference in a response header for the whole site, any other 401, 403 or 451 or a login wall for that address alone (for ten minutes when the address was built from a person's values). It pauses a site that answers 429 for as long as its `Retry-After` asks, a minute at least.

To keep it out of your whole site:

    User-agent: ShortstopBot
    Disallow: /

That stops every read, calls to an API whose documentation invites programs included. A 403 to ShortstopBot stops them as well, or open an issue and the source comes out of the list.

## Where requests come from

Live reads come from Cloudflare Workers. The source list is checked now and then from a maintainer's computer, a few requests per source, with the same user agent.

## Questions or a mistake

Open an issue at https://github.com/hdiggity/shortstop/issues.
