# Shortstop design

The approved titanium/silver/navy/electric-blue identity uses Studio as the default composition. Field and Rail are structural variants within the same system.

## Identity and variation

One original folded-S mark, one outlined wordmark, one type family and one semantic role map. The same source event still agrees in score, play, field position and agent answer. Studio, Field and Rail vary composition; owned reading and permission pages vary density. Shape, colour meaning, font, source disclosure and control behaviour stay consistent.

The public site, hockey/baseball, connection section, missing page, bot information, privacy, OAuth consent/notice/error, connector/plugin icon and embedded fallback belong to the rollout. Raw JSON/API responses and GitHub-rendered documents keep their host's presentation. The actual embedded MCP view must respect its host's supplied font, colours and radius, retain its self-contained30KiB budget and keep the current freshness/lifecycle guarantees. The deployed embedded view uses the same fallback roles while preserving host-supplied presentation.

## Colour

The single source is `site/css/tokens.css`. The static owned UI imports that file; OAuth projects its roles into its hashed style. Primary roles are:

| Token | Light | Dark | Purpose |
|---|---|---|---|
| `page` | `#F1F4F9` | `#080C14` | page |
| `surface` | `#FFFFFF` | `#111824` | surface |
| `surface-raised` | `#E8EEF6` | `#182334` | surface raised |
| `surface-shine` | `#F8FAFE` | `#202C41` | surface shine |
| `text` | `#102036` | `#F1F6FF` | text |
| `muted` | `#46566E` | `#AAB9CE` | muted |
| `subtle` | `#53647C` | `#95A7C1` | subtle |
| `line` | `#D0D9E6` | `#2A384D` | line |
| `control-line` | `#7B8A9F` | `#687D9B` | control line |
| `accent` | `#164BC1` | `#83B1FF` | accent |
| `accent-ink` | `#FFFFFF` | `#102036` | accent ink |
| `warning` | `#785300` | `#F5CE82` | warning |
| `warning-surface` | `#FFF6E3` | `#2B241A` | warning surface |
| `danger` | `#AC2E47` | `#FFA4B5` | Unavailable status |
| `success` | `#176B52` | `#8AE0BF` | success |
| `sheen` | `#FFFFFF` | `#364966` | sheen |
| `ice` | `#EEF4FC` | `#101F33` | ice |
| `ice-red` | `#AD5B7E` | `#B68EA5` | ice red |
| `ice-blue` | `#4C70A8` | `#7498CF` | ice blue |
| `crease` | `#D4E3F7` | `#1D3B5F` | crease |
| `boards` | `#657B96` | `#7A95B8` | boards |
| `on-ice` | `#102036` | `#F1F6FF` | on ice |
| `home` | `#164BC1` | `#91BFFF` | home |
| `away` | `#AA2E65` | `#F2B1D0` | away |
| `grass` | `#D8EAE3` | `#18382F` | grass |
| `grass-2` | `#C9DFD6` | `#1C4136` | grass 2 |
| `clay` | `#CBB8A4` | `#6B5C4B` | clay |
| `chalk` | `#15392D` | `#E4F4EB` | chalk |

Titanium and silver carry structure. Blue identifies the principal action, links, focus and selection. Goal/event success, unavailable warnings and failures have separate named roles and words. The accent never certifies freshness. Home and away have independent data colours plus circles/diamonds and explicit team labels. The field is a data plane with source coordinates, not decoration or player tracking.

The design gate recomputes 48 intended opaque pairs from actual tokens, including both endpoints of the satin surface. All pass the declared WCAG thresholds. This measures declared pairs, not arbitrary host-supplied colours. The host owns its supplied theme. No APCA or human colour-vision pass is claimed.

## Typeface

The face is Mona Sans VF2.027, locally subset and internally renamed **Shortstop Sans** to respect the upstream Reserved Font Name. Its full SIL Open Font License is at `site/fonts/OFL.txt`. The original is the OFL-licensed Mona Sans from the upstream Mona Sans repository. This subset preserves the license and changes the internal font name.

One148,328-byte WOFF2 contains weights400–600, widths100–112.5 and optical sizes12–72. The UI uses400 and600; large marketing copy uses500. Controls use normal width, the display and outlined wordmark a small width expansion. Numeric scores, clocks and comparable figures use tabular lining numbers. System mono is reserved for code, URLs and tool identifiers. Owned body and inputs use16px; source/output roles use14px. Fonts are self-hosted and preloaded, with no runtime third-party font request.

The lockup is real vector outlines with a265.9288×64 viewBox, not a runtime font. Every rendering keeps that aspect ratio. The mark keeps its8..56 ink bounds in a64×64 master. Vector masters and PNG/ICO exports ship in `site/assets/`; native OS presentation and trademark clearance are not claimed.

## Material and geometry

The page is flat titanium. The single game shell uses a bounded satin gradient and a slight inset edge reflection. Text remains on neutral tones measured at the lightest and darkest endpoint. Inputs, controls and utility surfaces are quiet; there is no ambient glow, moving shine or glass stack. The material is strongest in the game shell, where it helps the sports example feel like one object.

The shared radius ladder is10px controls,16px modules and24px shell. A phone shell uses20px with16px padding. All controls retain at least44px height, primary connection fields/actions48px. Space uses a4px base with8/12/16/20/24/32/40/48/64 zones. The original article copy remains readable in one column; wide reading screens gain an on-page index without turning the document into a dashboard.

## Responsive and states

Connection appears before the game. Replay-only introductory repetition is reduced; actual recording and read dates remain. Loading, unavailable, partial-data, explicit replay and actual score/field/play states retain their original semantics. Expired current facts stay withheld. A pitch location that was never reported remains unavailable rather than receiving a fabricated strike zone.

Score and play-list containers use computed-font em queries, so enlarged text changes composition when necessary: one team per row, clock/strength below, timestamp above each full-width play. Tabs and principal actions wrap by their content. Long machine identifiers can wrap without losing characters. Inning tables keep a named, focusable scroll region and a visible narrow-screen cue.

The reading title uses a compact1.25rem role only when its actual reading container is narrower than12em. This preserves the full ShortstopBot name and a headline larger than body copy at320px with200% text. It does not reduce all text or break the brand name into letters.

## Interaction and truth

Buttons give120ms feedback; actual data-event rings retain a static counterpart. No delayed entrance, simulated activity, ticker or guessed game countdown is introduced. Reduced motion leaves all information and actions usable. A theme switch names its new state/destination. Blocked copying selects the whole MCP address and explains how to copy it.

OAuth pages retain the actual destination, same-origin form protections, no-script consent flow and recomputed CSP style hash when the approved styling changes. Privacy retains its actual current data-handling and contact wording.

## Components and contracts

`site/index.html` retains the real game control IDs, source modules and agent connection routes. `site/css/arena.css` is generated from shared tokens, UI, game and layout rules by `node scripts/build-design.mjs`. `site/css/doc.css` imports the same tokens/UI and reading rules for bot, privacy and missing pages. `site/js/theme.js` shares the saved explicit theme with the game. OAuth in `worker/src/profile/page.ts` has one hashed style, the same role values, self-hosted font and inline original mark; it retains no-script consent and exact form origins. The MCP view keeps transparent host-owned presentation and its self-contained 30 KiB limit. Connector PNG and plugin PNG use the approved folded S at 96 and 512 pixels respectively.

## Typography scale

Owned body and controls are 16px, supporting copy 14px, reading headings 32px, permission headings 26px, display 72px and scores 88px (56px on phones). Existing diagram/host roles retain the declared steps 11.5, 12, 13, 15, 17, 18, 19, 20, 21, 22, 24, 28, 30, 34, 36, 40, 44, 48, 60, 68, 76, 100 and 132 where used. UI weights are 400/600, display 500. Code uses system mono; host UI uses its supplied sans.

## Known gaps

Host-supplied colours and fonts remain host-owned. A human VoiceOver and physical-device pass cannot be performed on the headless server. Raw API responses and GitHub documents keep their hosts' presentation. Owner-only Access remains required on both hostnames; rendering under authenticated owner access is separate from artifact and unauthenticated denial verification.

Section anchors use native smooth scrolling only without reduced motion. The live summary reserves two lines on desktop and three on phones; longer text remains fully visible. Agent output has a stable 16rem viewport with internal scrolling across formats. Play rows retain their event identity through updates so unchanged text selection and browser scroll anchors survive; corrections and withdrawals still update immediately.

## Owner operations

`site/ops.html` is a Measure/Control surface in the approved identity. It imports `tokens.css` and `ui.css`, uses tabular numbers and the same original lockup, and retains both themes and 44px controls. Counts carry UTC date ranges, traffic scope, denominators and immutable query/cache times. Anonymous requests, ephemeral website sessions and linked profiles remain distinct. Internal traffic is the default during the private phase. Missing capabilities, empty data, partial errors, expiry and failures have explicit states; no fixture values reach the deployed page. Tables scroll within a named focusable region at narrow widths. Ops data additionally validates the signed owner Access assertion, issuer and application audience.

Privacy uses a native, labelled browser analytics control with a consent-only local preference; DNT/GPC overrides it. This adds no identity, palette or material variant.
