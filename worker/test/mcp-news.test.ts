import assert from 'node:assert/strict';
import { test } from 'node:test';
import { articleCall, feedNews, newsDetail, newsKind, newsPriority } from '../src/mcp/news.ts';
import type { RegistrySource } from '../src/mcp/types.ts';
import { registryFixture } from './route-fixtures.ts';

const source = structuredClone(registryFixture().byId.get('mlb-news-rss')!) as RegistrySource;
source.endpoints.push(
  { name: 'article', about: 'Article detail', cadence_s: null, url: 'https://www.mlb.com/news/{slug}', format: 'html', params: { slug: { type: 'slug', example: 'example-story' } } },
  { name: 'team-article', about: 'Team article detail', cadence_s: null, url: 'https://www.mlb.com/{club}/news/{slug}', format: 'html', params: {
    club: { type: 'enum', values: ['redsox', 'yankees'], example: 'redsox' }, slug: { type: 'slug', example: 'example-story' },
  } },
);

test('feed news preserves reported details and publication time separately from the headline', () => {
  const detail = 'The Boston Red Sox signed Example Pitcher to a one-year contract on Monday. He joins the bullpen.';
  const [item] = feedNews(`Red Sox News\nA new arm arrives · Mon, 14 Dec 2026 18:00:00 GMT · https://www.mlb.com/redsox/news/new-arm · Summary: ${detail}`);
  assert.equal(item.summary, detail);
  assert.equal(item.published_at, '2026-12-14T18:00:00.000Z');
  assert.equal(newsDetail(item.summary, item.headline), detail);
  assert.equal(feedNews('No story URL here').length, 0);
});

test('a retrospective cannot become a new uniform change; conditional reports retain their language', () => {
  assert.equal(newsKind("Pullovers, polyester and pennants: Boston's bold '70s look"), 'historical');
  const old = 'The Red Sox wore pullover jerseys from 1972 through 1978. This feature revisits that period.';
  assert.equal(newsDetail(old, 'Boston uniforms'), old);
  assert.equal(newsKind('A possible addition', 'Boston could sign a pitcher if talks succeed.'), 'rumor');
  assert.equal(newsKind('Red Sox sign the largest deal in franchise history', 'Boston announced the agreement on Monday.'), 'report');
  assert.equal(newsKind('The youngest ranked pitching prospect in each farm system'), 'analysis');
  assert.equal(newsKind('Boston makes a bold change', 'In 1972, Boston introduced pullover jerseys for the coming season.'), 'historical');
  const conditional = 'Boston agreed to acquire Example Pitcher from another team. The move adds bullpen depth. The deal remains subject to a physical.';
  assert.equal(newsDetail(conditional, 'An addition for Boston'), conditional);
  assert.equal(newsKind('An addition for Boston', conditional), 'rumor');
});

test('a title, a menu or generic site boilerplate is not an article summary', () => {
  const headline = 'Boston announces the next major move in its offseason';
  assert.equal(newsDetail(headline, headline), null);
  assert.equal(newsDetail(`${headline} | MLB.com\nTickets | Scores | Schedule\nThe official website of the Boston Red Sox includes the latest scores, tickets and schedules.`, headline), null);
  assert.equal(newsDetail('Get the latest Boston Red Sox tickets, scores, schedule, roster and stats.', headline), null);
  assert.equal(newsDetail('Explore MLB.TV packages and watch your favorite team throughout the entire baseball season.', headline), null);
  const lead = 'The club has not announced a new uniform design. This article describes uniforms worn during the 1970s.';
  assert.equal(newsDetail(`${headline} | MLB.com\nTickets | Scores | Schedule\n${lead}`, headline), lead);
});

test('only exact registered article paths produce typed reads', () => {
  assert.deepEqual(articleCall(source, 'https://www.mlb.com/redsox/news/new-arm'), {
    source: 'mlb-news-rss', endpoint: 'team-article', params: ['club=redsox', 'slug=new-arm'], max_chars: 12000,
  });
  assert.equal(articleCall(source, 'https://www.mlb.com/news/new-arm')?.endpoint, 'article');
  for (const url of [
    'http://www.mlb.com/news/new-arm', 'https://evil.example/news/new-arm',
    'https://www.mlb.com.evil.example/news/new-arm', 'https://user@www.mlb.com/news/new-arm',
    'https://www.mlb.com:444/news/new-arm', 'https://www.mlb.com/news/new-arm?token=x',
    'https://www.mlb.com/news/new-arm#x', 'https://www.mlb.com/unknown/news/new-arm',
    'https://www.mlb.com/news/../admin', 'https://www.mlb.com/news/%2e%2e',
    'https://www.mlb.com/news/a%2fb', 'https://www.mlb.com/news/' + 'a'.repeat(81),
    'https://www.mlb.com/other/new-arm', 'https://www.mlb.com/news/new-arm/more',
  ]) assert.equal(articleCall(source, url), null, url);
});

test('current reporting ranks before analysis, historical features and old publication dates', () => {
  const now = Date.parse('2026-12-17T00:00:00Z');
  const item = (kind: 'report' | 'historical' | 'analysis', published_at = '2026-12-16T00:00:00Z') =>
    ({ headline: 'fixture', url: 'https://example.org/story', summary: '', kind, published_at });
  assert.ok(newsPriority(item('report'), now) < newsPriority(item('historical'), now));
  assert.ok(newsPriority(item('report'), now) < newsPriority(item('analysis'), now));
  assert.ok(newsPriority(item('analysis'), now) < newsPriority(item('report', '2026-01-01T00:00:00Z'), now));
});

test('article detail selects the actual event sentence over a clipped introduction', () => {
  const text = [
    'Example Batter hits walk-off grand slam in Boston 1998 home opener',
    'BOSTON – Example Batter provided some foreshadowing for what fans would see years later. He was an imposing hitter in the middle of the',
    'Boston Red Sox', 'Tickets', 'Schedule',
    "Example Batter smashed a walk-off grand slam to complete Boston's comeback, turning a late deficit into a 9-7 win in the 1998 home opener.",
  ].join('\n');
  const detail = newsDetail(text, 'A monster rally ends with a walk-off slam')!;
  assert.match(detail, /grand slam.*9-7 win/);
  assert.doesNotMatch(detail, /middle of the$/);
  assert.equal(newsKind(text.split('\n')[0], detail), 'historical');
});
