# Usage analytics

`/ops` is the owner operations view. It uses `GET /api/ops` to query Mixpanel from the Worker; the browser never receives
vendor credentials or loads a vendor SDK. The existing owner access policy protects the page, assets and report route.
The report route also verifies owner access. Analytics does not create a public route or replace the site's access policy.

Collection and connected-profile measurement are disabled by default. During private access, traffic is labelled
`internal`; the dashboard selects that scope first. It does not imply customer use. A deployed report page does not
mean a Mixpanel account, saved funnel or dashboard has been created or connected.

## What a count means

Three identity scopes stay separate:

| Scope | Counted unit | Limits |
| --- | --- | --- |
| Server requests | One completed top-level tool or HTTP mirror request, including errors | An anonymous request ID is fresh for that request. It is never a person, session, active user or retention identity. |
| Website page sessions | One ephemeral, in-memory page instance with explicitly enabled collection | No cookie or stored browser ID; navigation starts another instance. It is never joined to a profile or another device. |
| Connected profiles | One eligible pseudonymous profile generation across its linked apps | Requires separate profile analytics, identity key and verified erasure setup. Reactivation after opt-out starts a new generation. It does not prove one unique human. |

Background board/game polls, SSE, recorded playback, static assets, health checks, ops, tests and internal diagnostic
requests do not inflate product request counts. Scope `production` excludes internal activity; `all` includes production
and internal, never test events. Retries of an event use its insertion ID for vendor deduplication. A user's deliberate
new tool request remains a new request.

## Report definitions

The 7-day and 30-day selectors use UTC calendar days, including the partial current day. The report states its actual
query range and query timestamp. Source compute time and its age stay unavailable if the vendor does not provide a
compute timestamp; a retrieval time is not evidence of source freshness. A report cache expires after five minutes, and
a failed query never renews that deadline. Refresh is explicit; the page does not continuously poll Mixpanel.

| Measurement | Numerator / value | Denominator and caveats |
| --- | --- | --- |
| Requests and daily volume | Completed qualifying requests | Counts, including errors; not people. Daily totals come from the bounded outcome query. |
| Successful requests | Requests with `outcome=success` | All qualifying completed requests. Zero requests produces an unavailable percentage. |
| Errors and refusals | Outcomes `error`, `refused`, `busy` or `sign-in` | A count. Error rate can be assessed against the same completed request total. |
| Mean response time | Daily duration means weighted by each day's completed requests | All completed requests with a valid reported duration; includes source fetching. This is a mean, not p95. Missing duration buckets remain unavailable. |
| Identity scope | Actual request counts grouped by request-scoped versus profile-linked identity | Request-scoped includes unlinked calls and connected calls when stable profile analytics is disabled. It is not an anonymous-person estimate. |
| Profile actions | Successful create, connect, link, learn, recall, clear, pause, resume and export actions | Counts observed actions, not people or an ordered funnel; privacy suppression and best-effort delivery can omit events. |
| Active connected profiles | Distinct eligible profile generations over the full selected range | Anonymous requests and website sessions are excluded. Daily unique counts are never summed to invent a range unique count. |
| Tool, API surface, host and outcome mix | Completed requests with the named allowed property | Categories are bounded. An unknown host remains unknown; it is not assigned to a guessed app. |
| Fresh result coverage | Results explicitly classified `fresh` | Results classified `fresh`, `expired` or `unavailable`. Static/profile replies marked `not_applicable` are excluded. This measures final-answer classification, not upstream publication speed. |
| Expired final results | Results classified `expired` after the freshness guard | A count. Zero does not prove complete source coverage. |
| Partial answers | Results explicitly annotated `partial=true` | Results with an explicit true/false partial annotation. |
| Shared context continued | Final memory metadata confirms actual prior context continuation | A count. Merely connecting a profile does not count as context use. |
| Context continuation rate | Confirmed continued requests | Requests explicitly reporting `continued=true` or `false`. Missing annotations are excluded. |
| Context updates | Final memory metadata confirms a context update | A count, without saved questions, entities or inferred interests. |
| Website activation | Ordered configured website-funnel steps | First-step page sessions. No navigation, cross-device or profile stitching. Requires an actual saved funnel ID. |
| Connected-profile activation | Ordered configured profile-funnel steps | First-step eligible profile generations. Requires an actual saved funnel ID and the profile privacy gate. |
| Day 1 / 7 / 30 return | Eligible profile generations returning with a successful sports-tool request in the vendor's exact return bucket | The connected-profile birth cohort's size; profile-control requests are excluded. Immature or absent buckets are unavailable. The cohort lookback extends 32 days before the selected range to allow mature Day 30 comparisons. |
| Delivery health | Persisted evidence of event delivery, when implemented | A successful reporting query is not a delivery receipt. Until delivery evidence is stored, the section is explicitly unavailable. |

Null values are dashes with an explanation, not zero. Each report section has its own readiness state. Empty observations,
incomplete setup, a query failure, a partial report and a real zero have different presentations. The daily chart starts
at zero, preserves absent observations as gaps and includes exact values in a table. No simulated trend is shipped.

The current report does not estimate revenue, unique anonymous visitors, cross-device website conversion, p95 latency,
sport/source identity mix or unsupplied source publication lag. Bounded source counts describe coverage volume, not
which sport or publisher was used. A metric is added only when its event fields, identity scope and denominator are
supported. Saved Mixpanel funnels are optional and remain unconfigured until real report IDs have been supplied.

## Event privacy and controls

The Worker rebuilds every event from typed, bounded fields. It does not spread a request, answer or profile into a
vendor payload. Allowed facts include a tool enum, client-host category, API surface, outcome, bounded duration,
freshness classification, counts and booleans confirming context use. Source names and prose, source URLs, questions,
tokens, profile IDs, team/player interests, email addresses, IP addresses and arbitrary event properties are excluded.
Server ingestion suppresses vendor IP enrichment. Pseudonymous profile IDs use a server-held keyed derivation.

The website helper first requests `GET /api/analytics/config`; it sends nothing when collection is disabled or incomplete.
Only explicit allowed actions go to the same-origin `POST /api/analytics/events`. It sends a page enum and action enum
with an ephemeral page-session UUID, never the URL, referrer, page text or form values. Ops, recorded playback, test and
diagnostic paths are excluded. No vendor script, autocapture, session replay or persistent browser tracking is used.

The privacy page's website analytics switch saves only `shortstop-analytics=off` in local storage. That is a preference,
not an identifier. Turning it off blocks subsequent events immediately, including when durable storage is unavailable.
Global Privacy Control and Do Not Track override the switch and keep collection off. Browser automation is excluded.

Connected profiles have a separate usage-analytics preference. It is independent of sports learning: pausing learning
and opting out of analytics are different controls. Opt-out stops further profile-linked events and queues erasure of
the previous pseudonym. Profile deletion also queues erasure. A later opt-in receives a new generation, preventing a
past erasure from removing newly consented events.

Vendor deletion is asynchronous. A durable local queue submits and checks deletion jobs, retries failures with bounded
backoff, and retains unresolved work. A local deletion or queued job is not a completed vendor deletion. Local profile
export contains Shortstop's local records; it does not pretend to include the vendor's historical event archive. A
vendor archive/export request needs the documented support/privacy process and the configured privacy API.

## Configure a deployment

Keep secrets in the existing secret-management path. `.env.example` lists names without values. Never place credentials
in HTML, JavaScript, browser URLs, logs, screenshots, tests or committed configuration. Test transports use fixtures and never
call the live vendor.

1. Verify the Worker zone enforces hybrid-only outbound TLS (`origin_tls_compliance_modes` includes `pqh`), and check active source destinations before changing a zone-wide policy. Endpoint support or a preferred key share does not enforce it. Set `MIXPANEL_TRANSPORT_READY=true` only after this check. Without it, vendor ingestion, reports, privacy jobs and remote operator signing-key reads stay off.
2. Select an existing Mixpanel project and its actual residency region (`us`, `eu` or `in`). Confirm that the project's
   timezone is UTC before setting `MIXPANEL_PROJECT_TIMEZONE=UTC`; do not relabel a non-UTC project. Record its real
   `MIXPANEL_PROJECT_ID` and optional `MIXPANEL_WORKSPACE_ID`.
3. Prefer the project's ingestion token in `MIXPANEL_PROJECT_TOKEN`. The server uses it as the Import API Basic username
   with an empty password and omits the service-account-only project parameter. The supported fallback is a scoped
   ingestion account in `MIXPANEL_INGEST_USERNAME` and `MIXPANEL_INGEST_SECRET`; it needs greater project permissions.
   Configure a separate read/reporting account using `MIXPANEL_QUERY_USERNAME` and `MIXPANEL_QUERY_SECRET`. Reporting
   and ingestion readiness are independent. Keep `ANALYTICS_ENABLED` off until deployment checks are complete.
4. Keep `ANALYTICS_TRAFFIC=internal` during private access. Set `ANALYTICS_ENABLED=true` only when collection is intended.
   The browser still requires explicit enabled server configuration and respects its local preference/privacy signals.
5. Before enabling profile analytics, configure `MIXPANEL_PROJECT_TOKEN`, scoped `MIXPANEL_GDPR_TOKEN` and a high-entropy
   `ANALYTICS_ID_KEY` (an independent random 32-byte base64 key). Verify the durable dispatch/erasure workflow, then set `ANALYTICS_PRIVACY_READY=true` and
   `ANALYTICS_PROFILE_ENABLED=true`. Missing any gate keeps profile-linked measurement off.
6. Optionally create and verify real ordered funnels in that project. A website funnel uses `shortstop_web` actions
   `page_view` → `copy_mcp` → `install_open` within the same page session. A profile funnel uses an eligible connection,
   first successful request and confirmed shared-context continuation, within its configured conversion window. Supply
   the actual saved report IDs in `MIXPANEL_WEBSITE_FUNNEL_ID` and `MIXPANEL_PROFILE_FUNNEL_ID`. No IDs are guessed or
   created by the ops page. Native Mixpanel links appear only from configured project information.
7. Inspect `/ops` through owner access. Confirm the selected traffic scope, query range, missing setup, separate funnel
   identities and null/zero behavior. Verify collection and deletion with authorized disposable identities before using
   real profile-linked analytics. Keep public access restrictions intact.

Regional endpoints are fixed in `worker/src/analytics/mixpanel.ts`, not supplied by API callers. Queries use official
bounded APIs, a per-isolate query budget, a response size limit and timeouts. Erasure uses the matching regional
privacy endpoint. Browser payloads cannot choose a vendor host, credentials, traffic class, timestamp or report ID.

Implementation references: [server-side Import API](https://docs.mixpanel.com/reference/import-events),
[query authentication](https://docs.mixpanel.com/reference/query-api-authentication),
[event deduplication](https://docs.mixpanel.com/reference/event-deduplication),
[retention queries](https://docs.mixpanel.com/reference/retention-query),
[saved funnel queries](https://docs.mixpanel.com/reference/funnels-query) and
[asynchronous retrieval/deletion jobs](https://docs.mixpanel.com/reference/gdpr-api).

Delivery is best effort and bounded: up to eight connected telemetry tasks may be queued per profile-store instance; excess telemetry is suppressed. One coalesced privacy flush has a reserved place after in-flight sends. This does not block normal profile changes or sports replies, and it is not a durable event-delivery receipt.
