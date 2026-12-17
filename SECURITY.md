# Security

Shortstop's code is public. The logins and keys for the data feeds it reads are not, and never enter this
repository. Neither does anything of a person's: a Shortstop profile lives only in the deployed store, and what it
holds is listed on [the privacy page](https://shortstop.sh/privacy).

## Where keys live

- **In the repo: names only.** A source manifest names the environment variable its key goes in
  (`access.env`), and a URL shows it as a placeholder such as `{THE_ODDS_API_KEY}`. `.env.example` lists the names.
- **On the machine that deploys:** `.env`, mode 600, ignored by git. Values are typed in hidden with
  `scripts/secret.sh set NAME` and are never passed on a command line.
- **On the deployed site:** encrypted Worker secrets, sent with `scripts/secret.sh push`. They can be replaced but
  not read back.
- **`TOKEN_MAC_KEY`, which signs sign-in tokens:** made by `scripts/deploy.sh` straight into the Worker, the first time
  only, and kept in no file; `scripts/secret.sh` refuses it. Losing or replacing it signs every connected app out and
  touches no profile.
- **Never in:** source files, manifests, tests, recorded fixtures, logs, error messages, commit messages, issues,
  or anything the site sends to a browser.

## How the server uses them

- Only the server calls a feed that needs a login. The browser never does, and never receives a key or a URL that
  holds one.
- A response from a keyed feed is turned into Shortstop's own shape before it is sent on. Nothing is passed
  through raw, and upstream errors are reported as "source not answering", never echoed.
- The server fetches only from the hosts its adapters and its registry name. Anything from a request that goes into
  an upstream URL is checked against a strict format first. One fetch is aimed by a visitor: an app signing in may
  name its own client metadata document, which is fetched only over https from a public address, with no redirects,
  at most 5,120 bytes in 5 seconds, 10 times an hour per address bucket, under the same user agent. A visitor can make
  Shortstop fetch that one small document from a host they name, never a source.
- A key is scoped to one feed and one job, and is rotated if it is ever exposed.

## Profiles and sign-in

Of thirteen MCP tools, eight sports tools allow anonymous calls and five profile tools require a connection.
HTTP profile operations use keys, except creation and claiming a link code. Connected sports calls may learn or
update recent context; bare sports HTTP GET/HEAD requests remain read-only. A deployment access gate can restrict
every route independently of this application authentication. Shortstop is its own OAuth 2.1 server, without an
account form, password or cookie.

- **Tokens.** Access tokens (`sst_a_`, an hour), refresh tokens (`sst_r_`) and HTTP API keys (`sst_k_`) carry a MAC
  under `TOKEN_MAC_KEY`, checked before any lookup, so a made-up token costs no store read. The store keeps only each
  token's SHA-256. Refresh tokens rotate, with one retry for a lost reply until the successor is used; replay beyond
  that grace ends the connection. Retired refresh hashes remain linked until the connection ends. The HTTP API takes keys
  only, so a token an app holds for `/mcp` cannot export or delete a profile over HTTP. Connections and keys end after
  180 days unused, and keys also 180 days after they were made.
- **Leaks.** A token in an address (a query value named `access_token`, `key` or `token`, or anything shaped like a
  token) is refused and revocation is attempted, since addresses end up in histories and logs. A token pasted into a
  tool's arguments is also refused. Each additional revocation spends an admission, and at most eight candidates are
  handled per request. A busy store, a limit or a larger batch gets an explicit partial result, never an assurance that
  every token was revoked. The answer says never to paste one into a chat.
- **The flow.** PKCE with S256 only, every token bound to the resource `https://shortstop.sh/mcp`, `iss` in the
  redirect, and redirects matched exactly except a loopback port. Only the redirects of known apps get an automatic
  redirect; any other app's gets the one-click page, under a content security policy that names that one redirect,
  and every error there stays on a Shortstop page rather than redirecting.
- **Writes.** The eight connected sports tools declare non-destructive memory side effects and are not read-only
  or idempotent. `observe_user_turn` declares an idempotent, non-destructive store write: retries are deduplicated
  while their app-scoped hash remains in the latest 96 entries. The three manual tools `set_profile`, `link_profile`
  and `delete_profile` retain destructive hints. `delete_profile` needs `confirm: true`; `link_profile` never drops
  existing preferences, learned interests, suppression, context or a paused choice without `replace: true`. Its
  answers say that a code gives lasting access and list every app sharing the profile. A link code is 40 bits, good for 10 minutes and one use, and wrong codes are capped (5 per connection and
  20 per address bucket an hour). The Skills tell a model to use a code only when the person asked for one.
- **Sports memory.** Learning defaults on for connected profiles and can be paused, cleared or selectively
  suppressed. Only original relayed user words count as evidence; hints require supporting text that identifies the
  canonical entity or a fixed sports-content concept. An arbitrary substring does not support an unrelated id, and
  ambiguous everyday team aliases are ignored without sports context. No full questions or transcripts are retained,
  and interests are not used for model training. Recent focus is a typed reference and event cursor, never an old
  answer; automatic continuation requires fresh sources and expires after 24 hours. Only explicitly linked apps share a profile,
  never apps joined by address or device fingerprint. [profiles.md](docs/profiles.md) lists exact bounds and controls.
- **Counting without addresses.** Per-hour limits count a 16-bit bucket of a keyed hash of the address (IPv4, or an
  IPv6 /48), never the address; the key is new every hour, and both go after 2 hours.
- **The HTTP API** takes JSON only, gives no cross-site permission (no `Access-Control-Allow-Origin`), and answers
  `Cache-Control: no-store`.
- **The recovery copy.** The store's platform keeps a point-in-time recovery copy of the whole store for 30 days,
  deleted profiles included. Whoever holds the Cloudflare account's deploy rights could restore it, so those rights
  are guarded as personal data.

## What is checked

- `node scripts/sources.mjs validate` fails if any manifest has a credential written into a URL.
- A pre-commit hook scans staged changes for secrets and refuses a commit that contains one, or that stages a
  file from the private list in `.gitignore`.
- GitHub secret scanning and push protection are on for the repository.

## Running your own

Shortstop works with no keys at all on the free, open sources. To add a feed that needs an account, create the
account yourself, then `scripts/secret.sh set NAME` with the variable its manifest names.

## Who can change it

Anyone can open an issue or a pull request. Only the maintainer updates `main` or makes a tag, and only the maintainer
deploys. Nothing deploys from GitHub: the maintainer merges a pull request, then deploys shortstop.sh from their own
machine, so the site, the API, the MCP server and the packages that install from this repository change only then.
GitHub Actions on a pull request from outside run only after the maintainer approves them. See
[CONTRIBUTING.md](CONTRIBUTING.md).

## Reporting a problem

Use GitHub's private vulnerability reporting on this repository ("Security" tab, "Report a vulnerability").
Please don't open a public issue for a security problem.
