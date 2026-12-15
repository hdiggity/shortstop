# ShortstopBot

ShortstopBot is the reader behind Shortstop, open-source sports search for AI agents. When someone asks their AI assistant about a game, Shortstop looks the answer up at a sports source, live, and names that source in its answer.

## How to recognise it

    User-Agent: ShortstopBot/0.1 (+https://shortstop.sh/bot)

One name, never a browser's. It never signs in, and never changes its name to get past a refusal. It runs on Cloudflare Workers, which add `CF-Worker: shortstop.sh` to every request it makes. There is no list of addresses: Workers share theirs with other services. Signed requests are planned and will be described here when they start.

## What it reads

Only the pages and API addresses written down in its public source list (https://shortstop.sh/data/sources.json, and `sources/` at https://github.com/hdiggity/shortstop), and only when a question needs one. It does not crawl, follow links or keep copies of pages. Nothing it reads is used to train a model, and nothing is resold.

A game is read by one reader however many people follow it, and only while someone is asking: every few seconds, never faster than every 3 seconds, and waiting at least as long between reads as your cache headers or your robots.txt ask. A day's schedule is read at most once every 15 seconds.

## What stops it

- **robots.txt.** A path disallowed for `*` or for `ShortstopBot` is not read. Shortstop reads a site's robots.txt before reading the site, and keeps it for up to a day.
- **A usage preference.** A `Content-Signal` or `Content-Usage` line, in robots.txt or in a response header, that says no to AI input, to search or to bots. A no to AI training alone does not stop it, because nothing it reads is used for training.
- **Your servers.** A 403, a 429, a challenge page or a login wall ends that read. It is not retried around, and each refusal in a row doubles the wait before the next read, up to a minute.

To keep it out of your whole site:

    User-agent: ShortstopBot
    Disallow: /

## Where requests come from

Live reads come from Cloudflare Workers. The source list is checked now and then from a maintainer's computer, a few requests per source.

## Questions or a mistake

Open an issue at https://github.com/hdiggity/shortstop/issues.
