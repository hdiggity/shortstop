# What Shortstop keeps

Shortstop answers sports questions for AI apps. A connected profile learns which sports content interests you from the original user turns your app sends, and carries recent game or topic context across apps you explicitly link. It also keeps your chosen favourites and settings. Learning starts enabled and you can pause or clear it. This page lists what is kept.

## Without a profile

Your app sends a question or tool call, and Shortstop answers without personal memory. It does not retain the question or your network address. Recent calls are counted by address, or by a hash of it, in memory only, to stop one program crowding out everyone else. These counts are not written to storage or logged.

The source reader also keeps an overall count for the current UTC day and at most 20 recent read times to enforce its shared budget after a restart. These aggregate records have no caller address, tag, question or source address.

## A connected profile

Connecting an app creates a profile without an account form, password or email. Programs can also create one over the HTTP API. Learning is enabled for new and existing connected profiles. Shortstop learns only from turns a host forwards; it cannot read the rest of your chat. It uses the original user input and bounded inferences supported by that input, never assistant replies or source text as evidence. It does not train a model or build a profile shared with other people.

Learned interests are labelled stated or inferred, and tentative or established. An inferred interest is not a favourite you chose. Chosen favourites and settings remain authoritative. A turn can remember its canonical topic, team, league or sport even without a selected game; it invents no source facts or read time. A returned game or source reference keeps that turn's topic. Game/odds context and a returned event sequence can support “and then what?” in another linked app. Each lookup validates source freshness deadlines and cache policy, reusing valid source copies when allowed. Publication lag is named when known and otherwise remains unknown. Memory holds no saved score or answer and cannot know events a source has not published.

## Everything stored

- **Your choices:** favourite teams, leagues and sports; a time zone; a language; settings for odds, units, spoilers, how answers are drawn and usage analytics; and whether the profile was made by connecting an app or through the HTTP API.
- **Sports learning:** whether learning is enabled; up to 64 known team, league, sport or content-topic ids with evidence scores, stated or inferred basis, counts and dates; and up to 64 ids you suppressed. No raw questions, transcripts or player profiles are saved.
- **Recent context:** one typed game, slate, odds, source or topic reference, with relevant canonical topic, team, league or sport ids and any returned source, endpoint or event cursor. A source read time is kept only after a successful lookup; update/expiry times also accompany focus. Automatic continuation is game/odds-only and ignores focus after 24 hours. Last metadata may remain until replaced, cleared, reset or deleted.
- **Control barrier:** the latest time a clear, correction or pause must take precedence over already queued turns. A retained OAuth profile after deletion keeps the deletion-time barrier and the prior learning on/off choice.
- **Duplicate protection:** at most 96 recent hashed opaque turn ids, scoped to an app connection, with recent observation times and counts. Raw turn ids are not saved. Token hashes and turn fingerprints are never included in an export.
- **Connected apps or keys:** a one-way hash (SHA-256) of tokens, never the tokens themselves; an app label or return host; the days connected and last used; and the last successful profile-move time tied to the destination profile. That transition time prevents turns queued before a relink from teaching the new profile.
- **For 10 minutes:** hashes of one-time codes used while connecting or linking an app.
- **Self-registered apps:** their return addresses and the name they gave, until 30 days unused. These describe an app, not you.
- **For 2 hours:** hourly-limit counters under a 16-bit number made from a network address with a key that changes every hour. Many addresses share each number; the address itself is not stored.
- **Service counts:** the day's profile, observation and write counts, and the last clean-up time.

No full question, transcript, email, personal name, network address or payment details are retained in your profile. The current user text is processed to extract bounded sports interests, rather than saved as chat history.

## What the ids are for

Profile and connection ids tie sports memory and preferences to the apps you connected, and let a connection be refreshed or removed. Hourly buckets enforce limits. Opaque turn fingerprints prevent duplicate learning; they are not device fingerprints. Shortstop does not identify you by an address, client name or device, and separate apps must be linked explicitly to share a profile. These records serve sports personalization and the service's operations, not advertising, sale or model training. Apps you link can read and change the same profile; unrelated profiles do not share it.

## Usage analytics

When enabled for this deployment, Shortstop sends bounded usage events to Mixpanel from its server. Events contain a timestamp, random event id, fixed tool, route and host categories, outcome and error category, response duration, source counts, freshness, cache and lag measurements and learning and continuation outcome counts. They contain no question, answer, source prose or URL, token, email, network address, raw profile or connection id, favourites or learned-interest contents. IP-based geolocation, browser autocapture and session replay are disabled. Analytics is separate from sports learning and is not used for advertising or model training.

Anonymous tool/API calls receive a new random id for each event; those counts are requests, not people. Website events use a random id held only in memory for that page load. It is not saved across visits or joined to a connected profile. The browser sends only a fixed page/action category to Shortstop, never directly to Mixpanel. Recorded playback, embedded game streams, ops views and background polling are excluded. Do Not Track and Global Privacy Control suppress collection for that request.

Returning-profile metrics require a separately enabled pseudonym made with a dedicated HMAC key and a random activation generation. Only explicitly linked apps share it. Shortstop stores the pseudonym and its creation time with the profile; Mixpanel receives the pseudonym rather than the local profile id. Linked-profile analytics stays disabled until the vendor erasure credentials and durable privacy workflow are configured. The current private deployment labels its activity internal, not customer usage. Collection starts only after the project credentials and collection flag are configured; missing metrics remain unavailable rather than zero. Event retention follows the connected Mixpanel project's actual retention setting, which must be checked during setup.

Turn off connected usage analytics with `set_profile { "analytics": "off" }` or `PATCH /api/profile` with `{ "analytics": "off" }`. This stops connected usage events, including queued work, and queues vendor erasure for the former pseudonym. Sports learning remains independent. Re-enabling creates a new pseudonym. Profile deletion or removal of the last connection also queues erasure; a retained OAuth connection preserves the opt-out choice. Erasure is asynchronous: the durable job keeps the pseudonym, timestamps, vendor tracking id, bounded error category and status until the vendor confirms success. Completed receipts are removed after 30 days; unresolved jobs retry and remain retained. Profile deletion removes their local profile association immediately. Recovery copies of the store can retain them for 30 days.

`GET /api/profile/export` includes the current pseudonym and local erasure receipts, not Mixpanel's event archive. Contact support for a vendor analytics export using that pseudonym. Website opt-out is stored only as `shortstop-analytics=off` in this browser, with no identifier; Do Not Track or Global Privacy Control takes precedence. An in-memory page id is unavailable after you close the page, so it cannot identify a later visit.

## Logs

Shortstop's server writes one line for each request: the kind of request, the tool or route, an error code if there was one, and how long it took. A line never holds your question, address, token, id, app label, learning evidence or setting value. Cloudflare's own request logs, which would keep addresses, are turned off.

## How long

- **Learned interests and suppression:** until forgotten, reset or profile deletion. Inferred evidence scores decay with a 30-day half-life; this does not automatically delete the underlying metadata.
- **Recent context:** used for automatic game/odds continuation for up to 24 hours, with last stored metadata retained until replaced, cleared, reset or profile deletion.
- **Turn duplicate protection:** bounded to the latest 96 entries and removed when the profile is deleted. Reset keeps these entries; a retry is deduplicated only while its fingerprint remains in that ring.
- **Control barrier:** retained with the profile until full deletion; a retained OAuth connection gets a deletion-time barrier on its fresh profile.
- **Connection transition:** the last profile move, removed when that connection ends.
- **One-time codes:** 10 minutes.
- **A connected app:** until 180 days unused, or until disconnected or profile deletion.
- **An HTTP API key:** until 180 days unused, and at most 180 days after it was made.
- **Self-registered app details:** 30 days after last use.
- **Hourly counters and their key:** 2 hours.
- **The profile:** until you delete it or its last app or key ends; then it is deleted because no one could reach it.

A clean-up runs every hour.

## Seeing, pausing, exporting and deleting

- **See it:** ask “what's my Shortstop profile” (`get_profile`), or use `GET /api/profile`. Interests show their basis and strength separately from favourites. Expired recent focus is hidden from the ordinary view.
- **Export it:** `GET /api/profile/export` downloads preferences, connected apps, public memory and `memoryDetails`: raw bounded interests, retained context, `controlAt` (ISO time or null), the current UTC day's `observationsToday`, and up to 96 `recentTurnTimes`. Each app has `profileChangedAt`: its last relink or retained-OAuth deletion move as an ISO time, or null. There is no lifetime observation total. Token hashes and turn fingerprints are excluded.
- **Pause learning:** ask to pause, or send `{ "learning": { "enabled": false } }` with `set_profile` or `PATCH /api/profile`. This stops new learning and automatic continuation, including in-flight writes. Existing interests remain visible.
- **Forget or suppress:** send a `learning` object with `remove` ids to forget them, `suppress` ids to prevent their relearning, or `clear_context: true` to clear recent focus. Send these controls separately from ordinary favourite or setting changes.
- **Reset learning:** `learning: { reset: true }` clears learned interests, suppressions and recent context, but keeps the enabled/paused choice and bounded duplicate protection. A durable control time prevents already queued turns from restoring older memory after a clear, correction or pause. Your chosen favourites remain.
- **Delete it:** `delete_profile` with confirmation, or `DELETE /api/profile` with a key, deletes preferences, learning and all linked connections. Over MCP, the calling app remains connected to a fresh empty profile; if learning was paused, it stays paused. Over HTTP the calling key is deleted too.
- **Remove the connector too if wanted:** deleting a profile does not remove Shortstop from your app, and the app can reconnect. Remove it in the app's settings to end that connection.

Deleted data leaves the live store at once. The hosting platform keeps a recovery copy of the whole store for 30 days, including deleted profiles; whoever holds deploy rights to Shortstop's Cloudflare account could restore it during that time.

## Linking apps

Separate connections start with separate profiles. A link code (`link_profile`) gives another app the same preferences, learned interests and recent context. Anyone with the code during its 10 minutes gets lasting access to read, change and delete the profile until disconnected, so give it only to your own apps. Replacing a profile that has preferences, learning, context or a paused setting requires explicit replacement. Using a code and `get_profile` list every connected app.

## Where it is kept

Profiles are kept with Cloudflare in one store only Shortstop's server can reach. Connections between your app and Shortstop are encrypted. The code is public: [github.com/hdiggity/shortstop](https://github.com/hdiggity/shortstop).

## Contact

For help or privacy questions, email [support@shortstop.sh](mailto:support@shortstop.sh). You can view, export, pause and delete your profile directly without emailing. No representative in the EU or UK has been appointed yet.

Last changed 2026-12-16. Shortstop is open source under the Apache 2.0 licence.
