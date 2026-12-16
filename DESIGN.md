# Shortstop design

## Overview

Shortstop is sports data for AI agents. The first action is connecting an AI app to the MCP address; the game is a working example of what that connection reads. This advertising surface combines a lit arena with readable source facts. Reading and consent pages stay plain, and the embedded game view follows its host's theme.

The signature is one source event reaching the score, newest-play ribbon, field mark and machine-readable text together. The rink and ballpark are coordinate diagrams of real plays, not decorative pictures. Circle and diamond shapes, position and words distinguish the two teams as well as colour.

The front page uses Arena's scoreboard, field and typography with the earlier agent connection placement tested in Scoresheet. Glass's delayed connection action did not fit the agent-first purpose. A dated recording is always labelled Replay and opens only through an explicit link.

## Colors

The complete advertising palette is in `site/css/arena.css`. Both the system dark preference and the explicit theme button use the same night-game values. Scoreboard devices remain dark and the playing surface remains lit in both modes.

| Token | Light | Dark | Purpose |
|---|---|---|---|
| `stands` | `#e3e6ea` | `#0b0d11` | Page building |
| `concourse` | `#f5f7f9` | `#151920` | Text and input ground |
| `rail` | `#bfc6cf` | `#2c323c` | Dividers and seats |
| `rail-strong` | `#75808f` | `#6e7887` | Control boundary |
| `ink` | `#12151a` | `#eef0f3` | Headings, copy, primary controls |
| `ink-2` | `#3d4652` | `#b7bec9` | Supporting copy |
| `ink-3` | `#5c6673` | `#8c95a3` | Dates and play times |
| `blackout` | `#c5cad2` | `#010102` | Brief goal reaction ground |
| `steel` | `#15181d` | `#040506` | Scoreboard device |
| `steel-2` | `#20242b` | `#0f1216` | Newest play device |
| `steel-edge` | `#30353e` | `#262b34` | Device boundary |
| `lamp` | `#ffc247` | `#ffc247` | Live board figures |
| `lamp-2` | `#d2ac66` | `#d2ac66` | Board labels |
| `lamp-off` | `#3b3324` | `#2a2417` | Unstarted figure |
| `lamp-dead` | `#8a8272` | `#8a8272` | Stopped feed figure |
| `ice` | `#ffffff` | `#f3f7fa` | Rink ground |
| `ice-red` | `#e59a9a` | `#e59a9a` | Rink line |
| `ice-blue` | `#98b3e6` | `#98b3e6` | Rink line |
| `crease` | `#dce8fa` | `#dce8fa` | Goal crease |
| `boards` | `#7b8694` | `#c2cad4` | Rink edge |
| `on-ice` | `#12151a` | `#12151a` | Play annotations |
| `grass` | `#3d9159` | `#2f7a4c` | Field ground |
| `grass-2` | `#368452` | `#2a6f45` | Field zone |
| `clay` | `#c88b56` | `#b77945` | Base paths |
| `chalk` | `#f6f4ea` | `#f6f4ea` | Ballpark labels |
| `chalk-2` | `#c4d3c6` | `#c4d3c6` | Ballpark secondary labels |
| `board-green` | `#17503a` | `#0e3a2a` | Baseball scoreboard |
| `board-slot` | `#0d3324` | `#072418` | Inning number ground |
| `home` | `#1565c0` | `#1565c0` | Home circle mark |
| `away` | `#c2255c` | `#c2255c` | Away diamond mark |
| `home-lamp` | `#5596ee` | `#5596ee` | Home shape on device |
| `away-lamp` | `#f0608f` | `#f0608f` | Away shape on device |
| `home-ground` | `#1565c0` | `#5596ee` | Home shape on page |
| `away-ground` | `#c2255c` | `#f0608f` | Away shape on page |
| `horn` | `#a61c14` | `#a61c14` | Scoring play |
| `horn-off` | `#6b2a24` | `#4d1b16` | Unlit goal lamp |
| `on-horn` | `#fff7f3` | `#fff7f3` | Scoring label |
| `caution` | `#ffd21e` | `#ffd21e` | Stopped feed warning |
| `on-caution` | `#1b1500` | `#1b1500` | Warning text |
| `focus` | `#12151a` | `#ffd98a` | Keyboard focus on page |
| `focus-device` | `#ffd98a` | `#ffd98a` | Focus on device |

`--horn-light` is `#E2322699`, a translucent wash within the scoring end of the field. It carries no text or sole source information. Gradients are limited to this event reaction. The page has no gradient headline or ambient animation.

Reading pages use `site/css/doc.css`. The one-click OAuth page uses the same reading palette and adds an inverted button label. They are intentionally quiet Read and Consent surfaces, distinct from the advertising arena.

| Token | Light | Dark | Purpose |
|---|---|---|---|
| `read-paper` | `#fbfaf7` | `#121312` | paper |
| `read-ink` | `#1d1d1b` | `#e8e6e1` | ink |
| `read-muted` | `#5c5b57` | `#a3a19b` | muted |
| `read-rule` | `#dedcd5` | `#2e2f2d` | rule |
| `read-well` | `#f1efe9` | `#1c1d1b` | well |
| `read-link` | `#0b5c3b` | `#7fd3a8` | link |
| `read-focus` | `#0b5c3b` | `#7fd3a8` | focus |

OAuth `--on-link` equals the reading paper value in each theme. The MCP App's `worker/src/mcp/view.ts` inherits host colours, font and radius. Its fallbacks are reading ink/muted/rule, an accent of `#0b5c3b` / `#7fd3a8`, warning `#8a4b00` / `#f0b35a`, and rink lines `#c8102e` / `#ff6b6b` and `#1d4ed8` / `#6ea8ff`. Only those fallback values can be measured here; the host owns its supplied theme and transparent ground.

Contrast is measured from the actual source tokens. Body copy meets 4.5:1, labels over the goal ribbon meet 7:1, and control boundaries and focus meet 3:1. Team identity also has shapes and words. Gate contracts measure both appearances, the reading pages, OAuth button labels and the MCP host fallbacks.

## Typography

The advertising page uses self-hosted Barlow Semi Condensed at 500 and 700 for headings, copy and controls, and Doto at 900 for the arena's scoreboard and event kind. The only third family is the system monospace stack for addresses, API text and tool identifiers. Three Latin WOFF2 files load from `site/fonts/arena/`; their OFL licenses ship beside them. Doto never sets body copy or actions. Numbers use tabular figures; a game clock is the source clock, not a locally guessed countdown.

The core copy sizes are 13px source metadata, 14px supporting copy, 15px controls and play rows, 16px body and 18px section headings, all expressed in rem. The connection heading is 24px on phone and 30px on desktop. Doto figures are 68px on phone and 100px on desktop; the small-screen layout lowers the score to 60px and moves the game clock below the teams. The existing diagrams, reading pages and host view also use the declared steps 11.5, 12, 17, 19, 20, 21, 22, 26, 28, 32, 34, 36, 40, 44, 48, 76, 88 and 132 where those sources already set them. These roles remain local to their surface; the host view follows a supplied host font.

## Layout

A maximum 85rem frame contains the masthead, connection row, native game selector and flat score device. The MCP address, Copy MCP address and Install action appear before the game on phone and desktop. No fixed overlays compete with them. At 60rem the field and text sit beside each other, then controls and recent plays. Below it they stack in reading order. At 22rem the clock moves below the two teams. The lower connection section lists the actual twelve tools and links to installation, the API and privacy.

Spacing follows 4, 8, 12, 16, 24 and 32px steps, with 16px phone and 24px desktop page padding. Controls have at least 44px height. Long addresses scroll inside their readonly inputs; terminal diagrams scroll within a named, keyboard-focusable preformatted region. The page itself reflows at 320px and 200% text size.

## Elevation and Depth

The page uses three materials: building, dark score device and lit playing field. Borders and space separate content. The rink's three seat outlines belong to that coordinate surface. There are no floating cards, glass panels, fixed action bars or parallax. Inset shadows indicate selected controls and scoreboard cells rather than elevation.

## Shapes

Device edges are 2px, controls 6px and the text well 8px. Native selects retain their keyboard and platform behavior. Home is a circle and away a diamond; filled marks are shots on goal or hits, hollow marks are misses or blocks, and ringed marks are scores. The text key explains each chart. Source coordinates are used without invented tracking paths. Pitch positions use the adapter’s canonical feet, preserve an estimated-location label when supplied, and expand the plot to fit rather than clamping a pitch to an invented edge. Legacy-only recordings show an unavailable-location message instead of a calibration borrowed from another game.

## Motion and Micro-interaction

The character is brisk. A new source scoring event lights its end and the ribbon for 2.4 seconds; the pulse follows a real new event id, never an ordinary re-render or corrected sequence number. A located arriving event gets a 0.9-second expanding ring and a short name indication. Existing score figures change atomically. Text is visible throughout; newest-play copy has no clipping reveal. Buttons shift down 1px on press, and pointer hover strengthens the boundary. No page-load or scroll animation delays reading.

Reduced motion removes transitions, rings and movement and opens the explicitly requested recording paused at a dated score. A static mark still identifies the newest play. Pause live view captures only a currently verified state, closes the stream and labels it a dated snapshot, not current. Play/Pause, pace and restart govern recorded playback. Hidden tabs close EventSource, abort board reads and stop timers; a visible tab opens at most one stream. A new game closes the prior stream first. Only a newer, valid server-reported successful-read timestamp and exact `freshUntil` deadline can renew freshness on a heartbeat; transport alone cannot. Deadline checks continue in still mode and for upcoming, postponed and final games. Failed board reads have a 15-second deadline and a visible retry; source refusals never turn into fabricated examples.

## Voice and Content

Lead with the real utility: sports data for AI agents, a copyable MCP address and installation. Name every source and read time in UTC. Never stale is a serving requirement: current facts need a successful unexpired source check. At expiry, disconnection or unknown/future validity, hide scores, fields, plays and text and show Unavailable with a retry. Upcoming, postponed and final phases cannot bypass validity. Game-list entries expire at their earliest constituent deadline. Known source publication delay remains named or unknown; a fresh check promises no zero-delay venue feed. Loading shows dashes. Empty and failed states keep connection and API actions available and offer reading again or a clearly dated recording.

The field, score and text derive from one state. Corrected event ids replace their old rows; withdrawn ids disappear from all views. A recording keeps its original observed date. Copy game link on live data is labelled Current game API and warns that it updates; on a recording it copies the actual replay position with `still=1`. A blocked clipboard selects the address and explains the device's copy command. No current attendance, users, latency claim, odds, score or endorsement is invented.

## Components

| Component | Source and contract |
|---|---|
| Masthead and early MCP connection | `site/index.html`, `site/css/arena.css`; actual remote MCP address, real install and API links |
| Game selector | `site/js/arena/main.js`; real board, native select, retry and manual recording link |
| Score and ribbon | `site/js/arena/views.js`; one state, explicit freshness and source, no clipped text |
| Rink / ballpark | `site/js/arena/rink.js`, `park.js`; source coordinates, redundant shapes and text key |
| Machine text and copy | `site/js/arena/wire.js`, `main.js`; same facts, labelled current state versus recorded position |
| Stream state | `site/js/arena/state.js`; event-id corrections, withdrawals, ordered bounded history |
| Recording | `site/js/arena/recording.js`, `site/recordings/`; source events, original dates, explicit playback controls |
| Reading, privacy, missing page | `site/css/doc.css`, `site/bot.html`, `privacy.html`, `404.html`; readable document flow |
| OAuth consent, notice and error | `worker/src/profile/page.ts`; one hashed style, clear destination, actual Allow action |
| MCP embedded game | `worker/src/mcp/view.ts`; host theme, inline source facts, visible-only stream and tool fallback |

The embedded game is `ui://shortstop/game-v2.html` with app version 2.0.0, so hosts request the view that enforces deadlines. It withholds expired `_meta` snapshots, clears facts after teardown and ignores delayed or older results. A fresh score-only bridge reply never renews old plays or other absent details. Visible active final results can revalidate on demand without holding a final stream. Network requests bypass earlier browser copies, and polling respects next/retry waits. The published page remains under 30 KiB; source comments/indentation and redundant SVG line markup are omitted without changing controls, text or geometry.

The code-design configuration enrolls every real surface above, both theme paths, the test host fixture and the Markdown/HTML entry points. No real surface is excluded. Its primary token parity compares the complete advertising palette against this table; separate source contracts read and measure the actual reading, OAuth and embedded-host palettes.

## Do and Don't

- Put the connection first and make the game prove what an agent can read.
- Preserve source dates, source refusals and the difference between live and recording.
- Keep state, event identity, diagram and text in agreement.
- Keep a real keyboard path, visible focus, touch targets and reduced motion.
- Do not add metrics, a card grid, a scroll reveal, another source request per view or a decorative blinking state.
- Do not brand consent or embedded host settings as a sports arena.

## Known Gaps

The MCP host may supply arbitrary theme colours; local measurement covers the declared fallbacks, and the host remains responsible for the pair it supplies. The field shows located plays in the current feed window, not an invented full history. It covers hockey and baseball. Other sports are reached through the source registry and agent tools. Source lag is reported only when the feed supplies a measurable basis. Native control names and text regions are checked in the browser accessibility tree, with a real Tab walk and visible focus. A human VoiceOver reading pass has not been performed on this headless host.
