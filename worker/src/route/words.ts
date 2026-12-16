// The question router's words: which of the fifteen question types a sports question is, which kind of search
// answers it, and whether a picture may help. Rules only, first match wins, ordered narrow to broad, because broad
// words ('tonight', 'won', 'score') appear in nearly every kind of question. No model, no clock, no I/O.

import type { QuestionType, SearchKind } from '../mcp/contracts.ts';

// Championships and awards a futures question names: '<event> odds', 'odds to win the <event>'.
const EVENTS =
  "super ?bowl|stanley cup|world series|nba (?:finals|title|championship)|finals|mvp|cy young|heisman|pennant|golden boot|ballon d.?or|" +
  'rookie of the year|norris|vezina|hart trophy|art ross|presidents.? trophy|conn smythe|green jacket|grand national|the masters';
const TITLES = `${EVENTS}|title|championship|division|conference|league|premiership|cup|trophy`;

/** Futures words: they make a question about a season-long price, never one game (second pass A17). */
export const FUTURES = new RegExp(
  `\\bto win (?:the|it all|a)\\b|\\b(?:${TITLES})\\b(?: [\\w']+){0,3}? (?:odds|winner|winners|favou?rites?|futures?|prices?|betting|market)\\b|` +
  `\\b(?:odds|price|prices|favou?rites?|market) (?:to|for|on) (?:win )?(?:the )?(?:${EVENTS})\\b|\\bfutures?\\b|\\boutrights?\\b|` +
  `\\b(?:got|for|on) (?:the )?(?:${EVENTS})\\b(?! game)`,
  'i',
);

/** A result asked with a day: 'who won tonight' is a live question, not a schedule one. */
const RESULT_WITH_DAY = /\b(?:who won|final score|final|score|result|results)\b.*\b(?:today|tonight|last night|yesterday)\b|\b(?:today|tonight|last night|yesterday)\b.*\b(?:who won|final score|result|results)\b/i;

// Each rule: [type, pattern]. The order is the logic: fantasy, rules, weather, markets, (futures), odds, injuries,
// news, venue, social, box, history, (a result with a day), standings, compare, stats, schedule, live. Weather and
// rules words come before odds words, because "will the wind hit the total" is a weather question; history words
// come before live and schedule words, because "who won the 2004 world series" is history.
export const RULES: ReadonlyArray<readonly [QuestionType | 'futures' | 'result' | 'weather', RegExp]> = Object.freeze([
  ['fantasy', /\bfantasy\b|\bstart\b.+\bor\b|\b(?:start|sit) (?:or|vs\.?) (?:start|sit)\b|should i (?:start|sit)\b|\bsit (?:him|her|them)\b|waivers?|pick up|\badp\b|\bdfs\b|handcuff|streaming|stream (?:pitchers?|defen[cs]es?|qbs?|week)|worth streaming|trade value|top \d+ (?:tight end|te|rb|wr|qb|running back|receiver)|\bfpl\b|captain(?:cy)?\b|dynasty|keeper|my league|projection|price rises|\bppr\b|superflex|\bto stream\b|streamers?\b|\d+[- ]?cat\b|pitch count|gets? the saves|closer\b|\bdraft (?:pick|sleeper)s?\b|sleepers?\b|\bflex\b/i],
  ['rules', /\brules?\b|what('?s| is) (?:icing|a balk|offside|a let|lbw|a two[- ]point|a safety)\b|^\s*what('?s| is) \w+\s*\??\s*$|^\s*what(?:'?s| is) (?:a|an) [\w -]+?(?: in [\w -]+)?\s*\??$|^\s*why (?:can'?t|cannot|can|is(?:n'?t)?|are(?:n'?t)?) (?:the |a |an )?[\w' -]+ (?:allowed|play|touch|use|go|be|do|have|get)\b|\bchallenge (?:a|an|the) [\w -]*call\b|how (?:do|does) .+ work|infield fly|challenges? does|allowed to|what does .+ mean|why was (?:that|it|the) .*(?:called|waved off|overturned|allowed|disallowed|reviewed|not)|what happens (?:if|when)|\bdead heat\b|void(?:ed)?\b|push\b.*\b(?:refund|parlay|kill|count)|each[- ]way terms|how many places|places (?:is|are) .{0,20}paying|\bdoes an? \w+ (?:kill|void|count)/i],
  ['weather', /weather|\brain\b(?! ?(?:delay|out))|\bwind\b|\bwindy\b|\bsnow|temperature|\broof\b|forecast/i],
  ['markets', /kalshi|polymarket|prediction market|novig|prophetx|smarkets|betfair|matched on|\bcontracts?\b|\d+ ?cents?\b|traders? (?:think|give)|\bmarket (?:price|prices|odds)\b/i],
  // Counting past results against a total is a stats lookup, not the current game's price.
  ['stats', /\b(?:how often|how many (?:times|games)|which (?:[\w-]+ ){0,3}teams)\b[^?]{0,160}\b(?:gone|went|go|finished) (?:over|under)\b[^?]{0,120}\b(?:this|last) (?:season|year)\b/i],
  ['futures', FUTURES],
  ['odds', /\bodds\b|win probability|chances? (?:of|to) win|\blines?\b|spread|money ?line|over ?\/? ?under|\bo\/u\b|\btotal\b|favou?red|favou?rite|\bfav\b|underdog|\bprops?\b|anytime|\bprice\b|paying|\bpay for\b|\bats\b|against the spread|\bcover(?:ed|s)?\b|\bjuice\b|\bvig\b|parlay|teaser|\bacca\b|accumulator|\bbets?\b|betting|sharp|public on|handicap|shortened|drifted|opener|closing|\bclose[sd]? at\b|\bclv\b|the number|sportsbook|bookies?|\bbooks?\b|each[- ]way|outright|to win the|the (?:under|over)\b|\b(?:over|under) \d/i],
  ['injuries', /injur|\bhurt\b|\bhealthy\b|\bstatus (?:for|on|ahead of) (?:sunday|monday|tuesday|wednesday|thursday|friday|saturday|tonight|today|tomorrow|the game|this week|week \d+)\b|\bout (?:tonight|this week|today|for)\b|is \w+ out\b|questionable|doubtful|is [\w .'-]+ playing\b|playing (?:tonight|today|sunday|monday|tuesday|wednesday|thursday|friday|saturday)|lineup|line-up|starting (?:in goal|pitcher|lineup|xi|eleven|qb|goalie)|who'?s starting|scratch|inactive|day-to-day|\bil\b|injured list|probable|when is .+ (?:back|coming back)|coming back|warm-?ups/i],
  ['news', /\btrades?\b|traded|\bsign(?:ed|s|ing)?\b|waived|released|transfer|rumou?r|news|fired|hired?\b|deadline|contract|extension|free agen|suspen(?:d|sion)|lockout|\bstrike\b|labou?r deal|\bcba\b|commissioner|announce|expansion|latest on|\bmake (?:any )?moves\b|\bmade (?:any )?moves\b|\bhead coach\b|\bnew (?:head )?coach\b|\bmanager (?:sacked|fired|hired)\b/i],
  ['venue', /how many (?:people|fans|seats) (?:does|can) .+ hold|\b(?:field|stadium|arena|park) hold\b|stadium|arena|ballpark|capacity|where (?:is|are) .+ (?:played|playing)|venue|altitude|pitch conditions|how far is/i],
  ['social', /tweet|twitter|posted|\bposts?\b|posting|viral|\bclips\b|instagram|tiktok|reddit|bluesky|social media|said about|what did .+ say|press conference|presser|interview|highlights?|video|\bclip\b|dating|arrest|podcast|reacting|reaction/i],
  ['box', /box ?score|play[- ]by[- ]play|every (?:goal|play|run|touchdown|basket|point)|scoring plays|\brecap\b|what (?:just )?happened|drive chart|shot chart|game log|line ?score|last play/i],
  ['history', /\b(?:19\d{2}|20[01]\d)\b(?![-/]\d)|\b20[2-9]\d\b(?! season)(?![-/]\d)|all[- ]time|\bever\b|history|historic|record for|most \w+ in (?:a|an|one|nhl|nba|nfl|mlb)\b|last time|first time|longest|how many (?:rings|titles|championships|cups|majors|slams|world series|super bowls|stanley cups)|career|hall of fame|greatest|has anyone|anyone ever|no[- ]hitters?|\blast (?:won|win|winning)\b|\bwon the (?:stanley cup|world series|super bowl|series|title|championship|trophy|pennant|cup|league|premier league|finals)\b|miracle on ice|most championships|how long since|\blast time\b|\bsince .+ (?:last )?(?:won|made|reached)\b/i],
  ['result', RESULT_WITH_DAY],
  ['standings', /standings?|\btable\b|top of the|bottom of the|bottom (?:three|four|two|\d)\b|bracket|\bseeds?\b|seeding|playoff (?:picture|spot|race|line)|wild ?card|magic number|games? (?:back|behind)|points? (?:back|behind|clear)|clinch|eliminat|relegat|rankings?\b|ranked|\bpoll\b|ladder|qualif|in the (?:east|west)\b|where (?:are|is) the|first round|(?:is|are) leading the (?:\w+ )?(?:east|west|north|south|central|division|conference|league)|leading the (?:afc|nfc|al|nl) |\b(?:afc|nfc|al|nl) (?:east|west|north|south|central)\b/i],
  ['compare', /\bvs\.?\b|\bv\b|versus|compare|comparison|better than|head[- ]to[- ]head|\bh2h\b|who('?s| is) better/i],
  ['stats', /\bstats?\b|statistics|how many (?:points|goals|yards|assists|rebounds|hits|home runs|homers|strikeouts|touchdowns|tds|shots|saves|wickets|runs|aces)|leads? the|\bled\b|leaders?\b|top scorers?|averag|hitting|batting|\bera\b|ppg|points per game|\bxg\b|per (?:game|90)|last \d+ games|most [\w-]+ (?:doubles|this (?:year|season))|most (?:this|last) (?:year|season)|\b(?:points|goals|assists|rebounds|yards|touchdowns|homers|saves) (?:this|last|in the|today|tonight)|passing|rushing|save percentage|\bwar\b|strike rate|\bfg%|\b(?:this|last|20\d\d) season\b|gone over \d|plus[- ]minus|\+\/-|\b(?:this|last) year\b/i],
  ['schedule', /when (?:is|do|does|are|s)\b|when'?s\b|what time|schedule|fixtures?|next (?:game|match|race|fight|start|card)|this weekend|on tv|channel|watch|stream|broadcast|kick ?off|tip ?off|first pitch|who (?:do|does) .+ play|games? (?:today|tonight|on)|is there (?:a|an|any)\b|is there [\w ]+ on\b|\bon (?:tomorrow|tonight|today)\b|postponed|games? are on|thanksgiving|christmas day|boxing day|new year|play (?:sunday|monday|tuesday|wednesday|thursday|friday|saturday|tonight|tomorrow|next)|season start/i],
  ['live', /score|winning|losing|who won|\bwin\b|\bwon\b|final|\blive\b|right now|happening|inning|period|quarter|half|time left|just scored|\bleading\b|up by|down by|update|overtime|results?\b|delay(?:ed)?\b|rain(?:ed)? out|how did .+ do|how'?d .+ do|how (?:are|is) .+ doing|\b(?:game|match)(?:es|s)? (?:still )?going\b|still going/i],
]);

/** The kind of search each type takes before FOLLOW, WHY and MOVE adjust it. */
export const MODE: Readonly<Record<QuestionType, SearchKind>> = Object.freeze({
  live: 'feed', schedule: 'feed', box: 'lookup', standings: 'lookup', stats: 'lookup', history: 'lookup', compare: 'deep',
  odds: 'feed', markets: 'feed', injuries: 'latest', news: 'latest', fantasy: 'deep', rules: 'lookup', venue: 'lookup', social: 'latest',
});

/** Keep up with a game: show_game's card, or get_plays again with after_seq. */
export const FOLLOW = /\b(?:follow|track|keep me (?:posted|updated)|tell me when|alert me|show (?:me )?(?:the )?(?:[\w'-]+ ){0,5}(?:game|rink|diamond|field|pitch)|draw|watch along|in-game|live view)\b/i;
/** How a price has moved: get_odds with movement: true. */
export const MOVE = /moved|movement|since (?:this morning|yesterday|the open|opening|last week|the autumn|monday)|shortened|drifted|\bopener\b|trend|over the (?:week|season|month)|history of the (?:line|price)|line history|chart/i;
export const WINPROB = /win probability|chance(?:s)? (?:of|to) win|how likely/i;
export const LEADERS = /\bleaders?\b|leads the|top \d+|top scorers?|best \w+ (?:in|this)|worst/i;
export const WHY = /^\s*why\b|explain|analy[sz]e|breakdown|deep dive/i;
/** 'how are the Bruins doing': live when the team is playing, else standings (Part E review A5). */
export const HOW_DOING = /\bhow (?:are|is|s) (?:the )?[\w .'-]+ doing\b|\bhow'?s (?:the )?[\w .'-]+ doing\b/i;
/** The next game a team plays: the next route. */
export const NEXT = /\bnext (?:game|match|one|start|fixture)\b|\bplay next\b|\bplaying next\b|\bnext\b.*\b(?:play|game|match)\b|\bwhen (?:is|s|do|does|are) (?:the |our |my )?[\w .'-]*(?:play|game|match)\b/i;
/** Words that ask about a whole slate or schedule, not one team's game: the favourite fill leaves these as asked. */
export const SLATE_ASK = /\b(?:games|matches|scores|slate|schedule|fixtures|anyone|everyone|who (?:plays|is playing|'?s playing|won|is winning|wins|else)|what'?s on)\b/i;
/** A request for a pick or a prediction, which Shortstop never gives: a price or a fact asked for is not one. */
export const PICK = /\bpicks?\b|\bbest bets?\b|\bshould i (?:bet|take|pick|back)\b|\bbet on\b|\bwho(?:'ll| will| is going to| is gonna|'s going to|'s gonna| wins)\b|\bwill (?:the )?[\w .'-]{2,30}? (?:win|beat|lose)\b|\b(?:going|gonna) (?:to )?win\b|\bpredict(?:ion|ions|ed|s)?\b|\block of the\b/i;
/** Words that ask for a comparison itself; 'vs' alone between two teams is a game, between two players a comparison. */
export const COMPARE_WORDS = /compare|comparison|better than|head[- ]to[- ]head|\bh2h\b|who('?s| is) better|\bbetter\b/i;
/** A question about the asker's own team: the favourite fill (second pass A11). */
export const OURS = /\b(?:we|us|our|my team|my teams)\b/i;

/** Whether a picture may help this answer: a series or a side-by-side, never one number. draw() still decides. */
export function pictureHint(type: QuestionType | 'unknown', q: string, kind: SearchKind): boolean {
  if (kind === 'follow') return true;
  if ((type === 'odds' || type === 'markets') && MOVE.test(q)) return true;
  if (WINPROB.test(q)) return true;
  if (type === 'compare' || type === 'standings') return true;
  if ((type === 'stats' || type === 'odds') && LEADERS.test(q)) return true;
  return type === 'box' && /every|all the|list/i.test(q);
}
