# Contributing

Anyone can open an issue or a pull request. Only the maintainer changes `main`, and only the maintainer puts a change
live.

## Issues

- **A wrong or missing answer:** the question or tool call, what came back (the answer's `as_of` time helps), and what
  you expected.
- **A source to add:** its address, its documentation if it has any, and what it covers. Shortstop reads only what a
  source's robots.txt and usage preferences allow, with its own name ([/bot](https://shortstop.sh/bot)), so a source
  that refuses it stays out.
- **A security problem:** report it privately with **Report a vulnerability** on the repository's Security tab, not in
  a public issue.

## Pull requests

Welcome. Before you open one:

- `npm test` and `npx tsc --noEmit -p tsconfig.json` pass.
- A new source is one manifest under `sources/` that passes `node scripts/sources.mjs validate`
  ([sources/README.md](sources/README.md)).
- No keys, logins or tokens anywhere in the change. A source that needs a key names it as a `{PLACEHOLDER}`
  ([SECURITY.md](SECURITY.md)).

GitHub Actions on a pull request from outside run only after the maintainer approves them.

## How a change goes live

Nothing deploys from GitHub. The maintainer reviews and merges a pull request, then deploys shortstop.sh from their own
machine; the site, the API and the MCP server change only then. Rules on the repository let only the maintainer update
`main` or make a tag, so the AI app packages that install from this repository also change only when the maintainer
merges.
