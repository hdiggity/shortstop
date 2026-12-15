# What exists (checked 2026-12-15)

A map of the sources and products around Shortstop, from public pages read on 2026-12-15. Much of it comes from vendor
blogs and directories rather than first-party documentation; those claims are marked *reported*. Check a source's own
terms before wiring it in.

## Who holds official data

League data rights decide who has the fastest, most authoritative live feed. Two companies hold most of them.

- **Genius Sports:** the NFL's exclusive official data partner, renewed in January 2026 with an equity stake
  (*reported*). Non-exclusive NBA and WNBA betting-data rights, extended January 2026. The Premier League's live data
  through 2028-29 (*reported*). 18 European Leagues members. Prediction-market deals with Kalshi and Polymarket US.
- **Sportradar:** non-exclusive NBA and WNBA rights, extended January 2026. NHL and MLB (*reported*: MLB exclusive and
  global). Euroleague through 2031. An official data deal with Kalshi. It distributes AP news, photos, headshots and
  recaps across 23 sports.
- **Stats Perform (Opta):** a long partnership with AP that bundles Opta data with AP journalism (extended 2023).

What follows for Shortstop: official, fastest-in-class live data for the biggest leagues is licensed and expensive.
Shortstop is built to use it when a deployment has a key, and to work without it from everything else.

## Scores, stats and history

| Source | Covers | Access |
|---|---|---|
| API-Sports | 35+ APIs: soccer, basketball, baseball, hockey, rugby, MMA, tennis, F1 | Free plan, about 100 calls a day (*reported*); paid tiers |
| Sportmonks | Soccer in depth: live scores, lineups, odds, predictions | Thin free plan; paid |
| SportsDataIO | US leagues, golf, tennis, MMA, esports | Free tier is last season only, not for redistribution; about $99 a month and up (*reported*) |
| Highlightly | Scores and highlights | 100 requests a day free; from $5.99 a month (*reported*) |
| football-data.org | Soccer, 12 competitions free | Free tier; paid |
| TheSportsDB | Teams, players, logos, artwork | Free and paid |
| BALLDONTLIE | NBA and others | 5 requests a minute free; $9.99 a month for 60 |
| MySportsFeeds | MLB, NBA, NFL, NHL | Free for non-commercial use |
| MLB Stats API (statsapi.mlb.com) | MLB and MiLB, live and historical | No key, but responses carry MLB Advanced Media's notice: personal, non-commercial use unless licensed |
| NHL API (api-web.nhle.com) | NHL | No key; terms not found |
| OpenF1 | F1 live timing, telemetry, positions, 2023 on | Free, open source, no key; unofficial |
| Jolpica | F1 results and standings, Ergast's replacement | Free API; database dumps free for non-commercial use only |
| Cricket Data (CricAPI), Entity Sports | Cricket: internationals, IPL, BBL, PSL and domestic | Paid, from $5.99 a month (*reported*) |
| PandaScore | Esports stats and odds | Paid |
| Rolling Insights DataFeeds | NCAA football and basketball, PGA | Paid |
| Sports Reference | Deep history across US sports and soccer | Website, with a data-use policy that limits bulk reading |

## Odds and markets

| Source | What it is | Access |
|---|---|---|
| The Odds API | About 40 bookmakers, no sharp books (*reported*) | Credit-based, 500 credits a month free |
| SportsGameOdds | Odds across many books, line history; its own MCP server with 26 tools | 2,500 objects a month free; from $99 a month (*reported*) |
| OpticOdds, OddsJam | 100 to 200+ books, streaming, historical (*reported*) | Sales-gated; both owned by Gambling.com Group since January 2025 (*reported*) |
| TheRundown | Odds and scores; offers an MCP server | Paid |
| Odds-API.io, OddsPapi, SharpAPI | Odds resellers, including Betfair and Pinnacle lines | Free tiers to $399 a month (*reported*) |
| Betfair Exchange API | Exchange prices and matched volume | On by default for Exchange accounts; selling an app built on it adds commercial fees |
| Pinnacle | The sharp market benchmark | Public API closed (*reported*); lines now only through resellers |
| Polymarket | Prediction markets, many of them sports | Free public sports-results WebSocket (no auth); market data channel |
| Kalshi | Prediction markets, many of them sports | REST plus an authenticated WebSocket; about 10 requests a second (*reported*) |

Prediction markets and exchanges matter more than their size suggests: their prices are public, live, and a fair
read of where the market sits.

## News

- **AP** is licensed through Sportradar and Stats Perform for sports, and through TollBit's marketplace (API and MCP)
  for AI use.
- **Yahoo Fantasy Sports API** needs an application and is read-only.
- League, team and outlet RSS and sitemaps are the free route. Their terms vary by publisher and were not checked
  here.

## Social

| Network | Access |
|---|---|
| Bluesky | Free. The firehose and Jetstream (filtered JSON over one WebSocket) need no auth. |
| X | Pay per use since 2026: $0.005 per post read, $0.010 per user read. Reported cap of 3 million post reads a month before Enterprise. |
| Reddit, Meta (Instagram, Threads, Facebook), TikTok, YouTube | Need app review or approval (*reported*). Prices not found. |

## Identity: matching one player across sources

| Register | Sport | Terms |
|---|---|---|
| Chadwick Register | Baseball, about 500,000 people, IDs across major systems | ODC Attribution; the fuller version is by subscription |
| REEP | Soccer: players, teams and coaches across Transfermarkt, FBref, UEFA and more | CC0, rebuilt weekly from Wikidata |
| PRISM | Several sports, stable IDs only | Free |
| Wikidata | Every sport: stable IDs that link provider IDs, and often social handles | CC0 |

## Products and servers doing part of this

| Product | What it does |
|---|---|
| StatMuse | Natural-language answers on sports stats, since 2014 |
| ESPN Search (beta) | AI search over ESPN's articles, video and stats. Limited US beta since August 2026, built with Microsoft. |
| Fox Sports AI and Cleatus AI | Conversational scores, news, stats and betting data, built on Databricks |
| SportsGameOdds MCP | Odds, +EV detection, results, box scores, line history |
| TheRundown MCP | Odds and scores |
| ESPN-based and Apify-hosted MCP servers | Scores, standings, rosters, news, from ESPN's unofficial endpoints |
| Lumify Sports Intelligence | Schedules, scores, odds, betting splits |
| An open aggregator of 41 sports APIs in one MCP process | Small: about 15 GitHub stars |
| Sportradar MCP | Documentation only, no live data |

A 5W PR study of 288 AI answers found Wikipedia, Yahoo Sports, ESPN and StatMuse were the sources AIs cited most for
sports.

**The gap:** every server above covers one slice: odds, scores, or one provider's feed. None covers all four kinds
(live, betting, history, off the field) across major and minor sports, picks the search type from the question,
reconciles sources that disagree, or draws the game for the client.

## Architecture patterns seen

- Kafka (or a managed equivalent) as the internal log, a cache holding current match state, and WebSocket or SSE at the
  edge. Kafka does not speak WebSocket, so a gateway fans out to clients (Hawk-Eye on AWS, Gravitee, Confluent).
- Volume can spike about 20 times on big event days, so partitions and consumers are sized for the peak (*reported*).
- Push connections drop, so reconnection is part of the design, not an edge case.

## Sources read

- [Sportradar 6-K, FY2026](https://www.sec.gov/Archives/edgar/data/0001836470/000110465926089457/tm2621599d1_ex99-1.htm)
- [Sportradar vs Genius Sports, LSports](https://www.lsports.eu/blog/sportradar-vs-genius-sports)
- [NBA extends Genius and Sportradar, SportsPro](https://smartseries.sportspromedia.com/news/nba-genius-sports-sportradar-betting-data-deals-extension-wnba)
- [Genius Sports prediction-market deals, DeFi Rate](https://defirate.com/news/genius-sports-prediction-market-kalshi-polymarket-deals/)
- [Sportradar Euroleague through 2031, gaming.net](https://www.gaming.net/sportradar-locks-in-euroleague-basketball-betting-data-rights-through-2031/)
- [Free sports APIs and their limits, Activepieces](https://www.activepieces.com/blog/free-sports-api-4-options-and-their-limits-2026.md)
- [Free sports data APIs, DEV Community](https://dev.to/checklive/navigating-the-challenges-of-free-sports-data-apis-football-basketball-and-baseball-insights-3gok)
- [API-Sports](https://api-sports.io) · [SportsDataIO developers](https://sportsdata.io/developers/getting-started) · [Sportmonks free plan](https://www.sportmonks.com/football-api/free-plan)
- [MLB Stats API listing](https://freeapihub.com/apis/mlb-stats-api) · [MLB terms of use](https://mlb.com/tou) · [Sports Reference data use](https://www.sports-reference.com/data_use.html)
- [OpenF1](https://github.com/br-g/openf1) · [Jolpica F1](https://raw.githubusercontent.com/jolpica/jolpica-f1/main/README.md)
- [Best sports data APIs 2026, iSports](https://www.isportsapi.com/en/blog/others-2180-best-sports-data-apis-in-2026.html)
- [Odds API pricing compared, OddsPapi](https://oddspapi.io/blog/best-odds-apis-2026-comparison) · [Odds providers compared, SportsGameOdds](https://sportsgameodds.com/blog/comparing-odds-api-providers)
- [Pinnacle API shutdown, Odds-API.io](https://odds-api.io/blog/pinnacle-api-shutdown-alternatives) · [Pinnacle killed its public API, DEV](https://dev.to/ryankr/pinnacle-killed-its-public-api-heres-how-to-get-pinnacle-odds-in-2026-with-code-39pe)
- [Betfair API resources](https://betfair-datascientists.github.io/api/apiResources)
- [Polymarket sports WebSocket](https://docs.polymarket.com/market-data/websocket/sports) · [Prediction market APIs, SportsGameOdds](https://sportsgameodds.com/blog/aggregator-apis-advanced-developer-guide)
- [AP via Sportradar editorial](https://developer.sportradar.com/images-and-editorials/reference/editorial-news) · [Stats Perform and AP](https://www.statsperform.com/press/stats-perform-and-the-associated-press-extend-partnership-for-one-stop-sports-content-shop) · [AP on TollBit](https://tollbit.com/marketplace/ap-news/) · [Yahoo developer access](https://sports.yahoo.com/developer/access/)
- [Bluesky Firehose vs Jetstream](https://getskyscraper.com/blog/bluesky-firehose-vs-jetstream-2026) · [Bluesky API pricing](https://datacircle.dev/best-bluesky-api) · [X API pricing](https://docs.x.com/x-api/getting-started/pricing) · [Social APIs 2026, Unified](https://unified.to/blog/12_social_media_apis_to_integrate_with_in_2026_meta_linkedin_x_tiktok_and_unified_social_apis)
- [Chadwick Register](https://github.com/chadwickbureau/register) · [REEP](https://github.com/withqwerty/reep) · [PRISM](https://github.com/statsvine/prism)
- [Sports MCP servers, Glama](https://glama.ai/mcp/categories/sports) · [SportsGameOdds MCP](https://mcpservers.org/servers/sportsgameodds-com-docs-info-ai-vibe-coding) · [TheRundown MCP](https://therundown.io/compare/oddsjam) · [Sportradar MCP](https://developer.sportradar.com/getting-started/docs/mcp-server) · [Lumify](https://glama.ai/mcp/servers/lumifyai/lumify) · [ESPN MCP on Apify](https://apify.com/mrbridge/espn-mcp-server)
- [StatMuse](https://www.statmuse.com/company/about) · [ESPN Search beta](https://thenextweb.com/news/disney-espn-ai-search-discovery-beta) · [Fox Sports AI](https://www.foxsports.com/about-sports-ai) · [5W PR sports retrieval index](https://www.5wpr.com/research/retrieval-index/sports/)
- [Hawk-Eye on Amazon MSK](https://aws.amazon.com/blogs/media/hawk-eye-innovations-powers-real-time-sports-data-with-flink-and-amazon-msk) · [Real-time odds pipeline, DEV](https://dev.to/predzone/building-a-real-time-odds-pipeline-from-websocket-to-your-database-in-under-100ms-1h66) · [Kafka and WebSockets, Confluent](https://www.confluent.io/fr-fr/blog/real-time-gaming-infrastructure-kafka-ksqldb-websockets/) · [Gravitee sports case study](https://www.gravitee.io/case_studies/how-a-global-sports-leader-scored-with-gravitees-kafka-integration)
