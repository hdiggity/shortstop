# Profiles

A Shortstop profile keeps a person's favourite teams and settings, so answers put their teams first, print start times
in their time zone and prices in their odds format, in every app they connect to it and over plain HTTP. It is
optional: the eight sports tools answer anyone, and only `get_profile`, `set_profile`, `link_profile` and
`delete_profile` need one.

A profile appears without a step the first time an app connects ("silently": an empty profile, no form to fill), or
when someone asks for one over HTTP ("explicitly"). It holds only what its owner gave or chose. Nothing is learned
from the questions a person asks, and nothing is sold or shared. Seeing it, changing it, exporting it and deleting it
are tools over MCP and routes over HTTP. The page a person reads is [shortstop.sh/privacy](https://shortstop.sh/privacy);
this page is for whoever builds a client or runs the server.

- [What a profile holds](#what-a-profile-holds) and [everything stored](#everything-stored)
- [Connecting an app](#connecting-an-app): sign-in over OAuth, for `/mcp`
- [The HTTP API](#the-http-api): keys, for programs
- [Linking apps](#linking-apps), [deleting](#deleting) and [how long things are kept](#how-long-things-are-kept)
- [Limits](#limits), [what is logged](#what-is-logged) and [running it yourself](#running-it-yourself)

## What a profile holds

- **Favourites:** teams, leagues and sports, kept as ids: `team:<adapter>.<league>.<CODE>` (`team:nhl.nhl.BOS`,
  `team:mlb.1.BOS`), `league:<adapter>.<league>` (`league:nhl.nhl`) and `sport:<id>` (`sport:ice-hockey`). At most 25
  teams, 10 leagues and 10 sports. Teams are known for the NHL, MLB, NFL, NBA, WNBA, MLS and the Premier League. Player
  favourites have a place (at most 25) but no names yet, so a player's name is refused for now.
- **A time zone** (IANA, checked) and **a language** (`language[-Script][-REGION]` only, at most 35 characters).
- **Eight settings:**

| Setting | Values | What it changes |
|---|---|---|
| `odds` | `american`, `decimal`, `fractional`, `probability`, `off` | How prices print. `off` keeps prices out of the answers Shortstop writes for other questions; `get_odds` still answers when called |
| `units` | `imperial`, `metric` | Kept; no answer converts units yet |
| `spoilers` | `show`, `hide-favorites`, `hide-all` | Hides scores in lists of games: the favourite teams' games, or every game. One game asked for shows its score |
| `charts` | `auto`, `off`, `always` | Pictures: when they help, never, or from 2 points, rows or sides |
| `card` | `auto`, `off` | `off` keeps the text picture even where a live card can show |
| `width` | `auto`, `narrow`, `wide` | Pictures 34 columns wide or 72 |
| `charset` | `unicode`, `ascii` | The pictures' characters |
| `color` | `auto`, `off` | Kept; answers carry no colour yet |

With no odds format set, the format follows the region of the app's or the profile's language: fractional in GB and
IE, American in US and CA, decimal elsewhere, and American when there is none. That choice is never stored. Which
value wins when a call, the app and the profile disagree is in [mcp.md](mcp.md#display).

## Everything stored

The whole list:

- Each profile's choices above, and whether it was made silently or explicitly.
- For each connected app or key: the SHA-256 of its tokens, a label ("Claude", "ChatGPT", "Claude Code", "API key",
  or the host of the address the app chose to return to), and the days it was made and last used.
- Hashes of sign-in, approval and link codes, for their 10 minutes.
- Apps that registered themselves: their return addresses and the name they gave, until 30 days unused.
- Per-hour counters, keyed by a 16-bit bucket of a keyed hash of the network address (an IPv4 address, or an IPv6
  /48; about 65,000 IPv4 addresses share a bucket), or by a connection for wrong link codes. They are kept with their
  hourly key for 2 hours.
- The day's count of new profiles and of rows written, and the time of the last clean-up.

What each id is for: a profile id ties its choices and its apps together, a connection id names one app's connection
so it can be refused, refreshed or removed, and a bucket only counts requests for the hourly limits. They serve
Shortstop's own working and nothing else: no advertising, no profiling, no sale, no sharing.

Outside the store there are two more things. The Worker writes a console line for each request: the method, the route
or tool, an error code and the time, never an address, token, id, label or setting value ([what is logged](#what-is-logged)).
And the platform keeps a point-in-time recovery copy of the whole store for 30 days, deleted profiles included, which
whoever holds the Cloudflare account's deploy rights could restore. Nothing else is kept: no question, no email, no
name, no address.

## Connecting an app

Shortstop is its own OAuth 2.1 authorization server, with no login page and no account. Apps find it from `/mcp`'s 401
([mcp.md](mcp.md#sign-in)) or from its documents:

- `GET /.well-known/oauth-protected-resource/mcp`, also at `/.well-known/oauth-protected-resource` (RFC 9728):
  `{ "resource": "https://shortstop.sh/mcp", "authorization_servers": ["https://shortstop.sh"], "scopes_supported":
  ["profile"], "bearer_methods_supported": ["header"], "resource_name": "Shortstop" }`.
- `GET /.well-known/oauth-authorization-server` (RFC 8414): the issuer `https://shortstop.sh`, the endpoints below,
  `response_types_supported ["code"]`, `grant_types_supported ["authorization_code", "refresh_token"]`,
  `code_challenge_methods_supported ["S256"]`, `token_endpoint_auth_methods_supported ["none"]`, `scopes_supported
  ["profile"]`, `client_id_metadata_document_supported: true` and `authorization_response_iss_parameter_supported:
  true`. Both documents are cached 5 minutes.

The endpoints:

| Endpoint | Takes | Does |
|---|---|---|
| `GET /oauth/authorize` | `response_type=code`, `client_id`, `redirect_uri`, `code_challenge` with `code_challenge_method=S256`, `state`, `scope`, `resource` | Checks the app and its return address, then returns a code, or shows the one-click page |
| `POST /oauth/approve` | the form the one-click page posts | Turns the person's Allow into a code, once |
| `POST /oauth/token` | a form: `grant_type=authorization_code` with `code`, `code_verifier`, `redirect_uri`, `client_id`, `resource`; or `grant_type=refresh_token` with `refresh_token`, `client_id` | Tokens. The first exchange makes an empty profile |
| `POST /oauth/register` | JSON: `redirect_uris`, `client_name` | Registers an app that has no client document (dynamic registration) |
| `POST /oauth/revoke` | a form: `token` | Ends that connection; answers 200 whatever it was |

- **Which app.** A `client_id` is either an id `/oauth/register` gave (`cli_...`) or the address of the app's own
  client metadata document: `https`, with a path, and no query, fragment, user, port, `.` or `..` segment or IP
  address. That document is fetched with Shortstop's user agent, from public addresses only, with no redirects, at
  most 5,120 bytes in 5 seconds, 10 times an hour per address bucket, and kept an hour. Its `client_id` must be its own
  address, and its `redirect_uris` must hold the return address. An app with a public client document is taken (its
  method `none`, or `none` among the methods it lists); a client assertion sent to the token endpoint is ignored,
  because PKCE and the exact return address bind the code.
- **No page for known apps.** Claude (`https://claude.ai/api/mcp/auth_callback`), ChatGPT
  (`https://chatgpt.com/connector_platform_oauth_redirect` and `https://chatgpt.com/connector/oauth/{id}`), Cursor's
  web agents (`https://www.cursor.com/agents/mcp/oauth/callback`), and a loopback address (`localhost`, `127.0.0.1`
  or `[::1]`, any port) from Claude Code's or ChatGPT's client document get a redirect straight back with the code,
  and every error goes back the same way, with `state` and `iss=https://shortstop.sh`. The person already chose to
  connect in their app.
- **One click for every other app.** Its return address gets Shortstop's page instead: who asks (the host it returns
  to, never a name the app gave itself), what connecting keeps, a link to the privacy page, and one Allow button. No
  cookie, no login, `frame-ancestors 'none'`, and a content security policy whose `form-action` names Shortstop and
  that one return address. Every error, and every refusal for the hourly limits, stays on a Shortstop page with a
  plain link back carrying the error, never an automatic redirect: a return address no one vouches for is no reason
  to send a browser there. `http` is taken only on loopback.
- **Tokens.** An access token (`sst_a_`, 60 characters) lasts an hour and works only on `/mcp`, for the resource
  `https://shortstop.sh/mcp`. A refresh token (`sst_r_`) gives a new pair, and the one it replaces keeps working only
  until the new one is first used, which covers a lost reply; an old one used after that ends the connection. Tokens
  carry a MAC under `TOKEN_MAC_KEY`, checked before any lookup, and the store keeps only their SHA-256. Retired
  refresh hashes stay linked to the connection until it ends, so replaying an earlier generation ends it too. Errors are RFC
  6749 JSON with `Cache-Control: no-store`. A token in an address is refused (400 `token_in_url`) and revocation is
  attempted. If the store is busy or the bounded revocation limit is reached, the response says some may remain usable.

## The HTTP API

For programs, and for people who want their profile without an AI app. JSON only (`Content-Type: application/json`,
else 415), no cross-site permission, `Cache-Control: no-store`, every error `{ "error": <code>, "message": <words> }`,
and bodies over 4,096 bytes refused unread (413). Every route but `POST /api/profile` and `POST /api/profile/claim`
needs a key in the `Authorization` header, as `Bearer sst_k_...`; an OAuth token is refused here, so a token an app
holds for `/mcp` cannot export or delete over HTTP. A refused key answers 401 with `WWW-Authenticate: Bearer
error="invalid_token"`. Every route asks the per-minute limit first.

| Route | Does | Success |
|---|---|---|
| `POST /api/profile` | Makes a profile and a key | 201 `{ "profile": ..., "key": "sst_k_..." }`; the key is shown this once |
| `GET /api/profile` | Reads the profile | 200, the profile with its apps |
| `PATCH /api/profile` | Changes it: the same body as `set_profile`'s arguments | 200, the profile as saved |
| `DELETE /api/profile` | Deletes everything, the calling key included | 204 |
| `GET /api/profile/export` | Everything held, as a download | 200, `Content-Disposition: attachment; filename="shortstop-profile.json"` |
| `POST /api/profile/link` | A link code for another app | 201 `{ "code": "EP9K-WAFV", "expires_in": 600 }` |
| `POST /api/profile/claim` | `{ "code": ... }` from another app: a key on that code's profile | 201 `{ "profile": ..., "key": "sst_k_..." }` |
| `DELETE /api/profile/apps/{id}` | Disconnects one app or key, by the id the profile's app list gives | 204 |

A key also shapes `/api/ask` the way a connection shapes `/mcp`: send the same header there. Keep a key like a
password: in the header only, never in an address (one there is refused and revocation is attempted) and never pasted into a chat.

```sh
curl -s -X POST https://shortstop.sh/api/profile -H 'content-type: application/json' -d '{}'
export SHORTSTOP_KEY=sst_k_...
curl -s -X PATCH https://shortstop.sh/api/profile -H "authorization: Bearer $SHORTSTOP_KEY" \
  -H 'content-type: application/json' -d '{"add":["Bruins"],"timezone":"America/New_York"}'
curl -s 'https://shortstop.sh/api/ask?q=did+my+team+win' -H "authorization: Bearer $SHORTSTOP_KEY"
curl -s -OJ https://shortstop.sh/api/profile/export -H "authorization: Bearer $SHORTSTOP_KEY"
```

## Linking apps

Connecting a second app makes a second, empty profile. To use one profile in both, make a code in the first and use
it in the second, with `link_profile` over MCP or `POST /api/profile/link` and `POST /api/profile/claim` over HTTP. A
code such as `EP9K-WAFV` is 40 bits, good for 10 minutes and one use, and is read forgivingly (`ep9k wafv` works).
Whoever uses it gets lasting access to read, change and delete the profile until they are disconnected, and both the
code's answer and the answer to using it say so: the second lists every app now sharing the profile, so an unexpected
one shows. Using a code moves the app's connection to the code's profile. If the app's own profile holds settings,
`link_profile` refuses unless `replace` is true, and a profile left with no app is deleted.

## Deleting

- **Over MCP,** `delete_profile` with `confirm: true` deletes the profile, its settings, its codes and every other
  app's connection and key. The app that asked stays connected to a new, empty profile, so its sports answers keep
  working; removing Shortstop in that app's settings ends that too.
- **Over HTTP,** `DELETE /api/profile` deletes the same, and the calling key with it.
- **Removing the connector in an app** does not delete the profile, and adding it again starts a new, empty one. The
  old one is reached with a link code from another app still connected to it, or goes when its last connection ends.

Deleted data leaves the live store at once. The platform's recovery copy keeps the whole store, deleted profiles
included, for 30 days, and whoever holds the Cloudflare account's deploy rights could restore it.

## How long things are kept

| What | Kept |
|---|---|
| Sign-in, approval and link codes | 10 minutes |
| A connection (an app's tokens) | until 180 days unused, or until revoked or deleted |
| A key | until 180 days unused, and at most 180 days after it was made |
| An app that registered itself | until 30 days unused |
| Per-hour counters and their hourly key | 2 hours |
| A profile | until its last connection or key ends, or until it is deleted |
| The recovery copy of the store | 30 days |

A clean-up runs every hour. A profile with no connection left is deleted at once, in the same step that ends its last
one, because no one could read, export or delete it any more.

## Limits

- 20 sign-ins an hour per address bucket, 20 new profiles over HTTP, 60 app registrations and 10 fetches of app
  documents; 2,000 new profiles and 2,000 registrations a day in all.
- Wrong link codes: 5 an hour per connection, 20 per bucket, 2,000 a day in all.
- 200 changes a day per profile, and 2,048 bytes of settings.
- Past three quarters of a daily cap, each bucket's hourly allowance for that step falls to 2. Past the store's own
  ceiling of rows written a day, new sign-ins, profiles, codes and changes answer `busy`; connections already made
  keep working, and refreshing and deleting never stop.

## What is logged

Sign-in, the gate on `/mcp`, the store and the HTTP API write one line a step: the step or route, the error code and
the time. No line holds a token, a code, a profile, connection or app id, an app's label or address, a setting's
value, or a network address. Cloudflare's invocation logs are off ([mcp.md](mcp.md#what-is-logged)).

## Running it yourself

Profiles live in one SQLite-backed Durable Object, `Profiles`, reached only through its binding; nothing outside the
Worker can call it. Sign-in needs one secret, `TOKEN_MAC_KEY`, base64 of 32 random bytes. In production
`scripts/deploy.sh` makes it once, straight into the Worker, and it is kept in no file; losing or replacing it signs
every app out and touches no profile. Locally, put `TOKEN_MAC_KEY=` and the output of `openssl rand -base64 32` in
`.dev.vars`, which git ignores. `GET /api/health` reports how long ago the last clean-up ran and how many rows were
written today.
