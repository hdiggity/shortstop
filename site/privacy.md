# What Shortstop keeps

Shortstop answers sports questions for AI apps, and needs nothing from you to do it. If you choose to keep a Shortstop profile, it stores the favourite teams and settings you chose and the apps you connected to it. This page lists everything it keeps, exactly.

## Without a profile

Your app sends Shortstop a question or a tool call, and Shortstop answers it. It stores nothing from it: not the question, not your network address. So that one program in a loop cannot crowd out everyone else, recent calls are counted by address, or by a hash of it, in memory only, never written to storage or logged. Nothing is ever learned from what you ask, with a profile or without one.

The source reader also keeps an overall count for the current UTC day and at most 20 recent read times to enforce its shared budget after a restart. These aggregate records have no caller address, tag, question or source address.

## A profile

You get one when an app you use connects to Shortstop: the first time you ask it to remember something, the app asks you to connect, with one click and no account, password or email. A program can also ask for one over Shortstop's HTTP API. A profile holds only what you gave or chose.

## Everything stored

- **Your choices:** favourite teams, leagues and sports; a time zone; a language; and eight settings for odds, units, spoilers and how answers are drawn. Also whether the profile was made by connecting an app or by asking over the HTTP API.
- **For each app or key connected to it:** a one-way hash (SHA-256) of its tokens, never the tokens themselves; a label ("Claude", "ChatGPT", "Claude Code", "API key", or the web host the app chose to return to); and the days it was connected and last used.
- **For 10 minutes:** hashes of the one-time codes used while connecting or linking an app.
- **Apps that registered themselves:** the addresses they return to and the name they gave, until 30 days unused. These describe an app, not you.
- **For 2 hours:** counters for the hourly limits, each filed under a 16-bit number made from a network address with a key that changes every hour. About 65,000 IPv4 addresses share each number, so it names no one, and the address itself is never stored.
- **Counts:** the day's number of new profiles and of changes written, and when the last clean-up ran.

Nothing else: no question, no email, no name, no address, no payment details.

## What the ids are for

Shortstop keeps a profile id, an id for each app's connection, and the hourly counters' numbers for the internal operations of the service only: to tie your choices to the apps you connected, to let one app be refused, refreshed or disconnected, and to stop one network from crowding out everyone else. They are not used for advertising or to build a picture of you, and nothing is sold or shared.

## Logs

Shortstop's server writes one line for each request: the kind of request, the tool or route, an error code if there was one, and how long it took. A line never holds your question, your address, a token, an id, an app's label or a setting. Cloudflare's own request logs, which would keep addresses, are turned off.

## How long

- **One-time codes:** 10 minutes.
- **A connected app:** until it goes unused for 180 days, or until you disconnect it or delete the profile.
- **A key made over the HTTP API:** until it goes unused for 180 days, and never more than 180 days after it was made.
- **A self-registered app's details:** 30 days after it was last used.
- **Hourly counters and their key:** 2 hours.
- **A profile:** until you delete it, or until its last app or key is gone. It is deleted then, since no one could reach it any more.

A clean-up runs every hour.

## Seeing, exporting and deleting

You never need to ask anyone: each of these is yours to do.

- **See it:** ask your AI app "what's my Shortstop profile" (`get_profile`). Over the HTTP API, `GET /api/profile`, or `GET /api/profile/export` for a file of everything held.
- **Change it:** ask (`set_profile`), or `PATCH /api/profile`.
- **Delete it:** ask (`delete_profile`; your app asks you to confirm), or `DELETE /api/profile` with your key. Deleting through an AI app removes your favourites, your settings and every other app's connection, and the app you asked from stays connected to a new, empty profile, so its sports answers keep working. Deleting over the HTTP API removes the key you used as well.
- **Deleting a profile does not remove Shortstop from your app.** The app can connect again and get a new, empty profile. To stop that, remove Shortstop in the app's settings.

Deleted data leaves Shortstop's live store at once. The hosting platform keeps a recovery copy of the whole store for 30 days, deleted profiles included, and whoever holds the deploy rights to Shortstop's Cloudflare account could restore it during that time. After 30 days it is gone.

## Linking apps

A link code (`link_profile`) lets another app use the same profile. Anyone who has the code within its 10 minutes gets lasting access to read, change and delete your profile until you disconnect them, so give it only to your own apps. Whenever a code is used, and in `get_profile`, Shortstop lists every app sharing your profile.

## Where it is kept

Profiles are kept with Cloudflare, which runs Shortstop, in one store that only Shortstop's own server can reach. Every connection between your app and Shortstop is encrypted. The code is public: [github.com/hdiggity/shortstop](https://github.com/hdiggity/shortstop).

## Not yet in place

- No representative in the EU or the UK has been appointed yet.
- There is no contact address yet. Until there is, ask a question by opening an issue at [github.com/hdiggity/shortstop/issues](https://github.com/hdiggity/shortstop/issues), and keep anything personal out of it: everything above can be seen, exported and deleted without asking anyone.

Last changed 2026-12-16. Shortstop is open source under the Apache 2.0 licence.
