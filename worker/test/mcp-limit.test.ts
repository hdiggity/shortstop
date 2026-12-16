// The per-client limit on its own: which addresses are Anthropic's, what one client is counted by, the isolate's
// own count, and the admission check with and without the CALLS binding. The Worker end to end, with the same
// limit in front of /mcp and /api/, is in mcp-server.test.ts.

import assert from 'node:assert/strict';
import { beforeEach, mock, test } from 'node:test';
import { ANTHROPIC_RANGES, CallCounts, LIMIT, MAX_KEYS, WIDE_LIMIT, WINDOW_MS, clientKey, clientTag, inRanges, makeAdmit, readerTag, resetCounts, wideKey } from '../src/mcp/limit.ts';
import type { McpEnv } from '../src/mcp/types.ts';

const T0 = Date.parse('2026-12-15T02:00:00Z');
const from = (ip?: string): Request => new Request('https://shortstop.sh/mcp', { method: 'POST', headers: ip === undefined ? {} : { 'cf-connecting-ip': ip } });

/** A rate-limiting binding that records each key and answers as told: true, false, a throw, or a malformed answer. */
function limiter(answer: boolean | 'throw' | 'malformed' = true) {
  const keys: string[] = [];
  return {
    keys,
    async limit({ key }: { key: string }): Promise<{ success: boolean }> {
      keys.push(key);
      if (answer === 'throw') throw new Error('binding down');
      if (answer === 'malformed') return {} as { success: boolean };
      return { success: answer };
    },
  };
}

/** A CALLS binding alone, recording its keys. */
function binding(answer: boolean | 'throw' | 'malformed' = true) {
  const CALLS = limiter(answer);
  return { keys: CALLS.keys, env: { CALLS } as unknown as McpEnv };
}

const NO_BINDING = {} as unknown as McpEnv;

beforeEach(() => resetCounts());

test('the limit is 60 calls a minute, and Anthropic\'s two published ranges are exempt', () => {
  assert.equal(LIMIT, 60);
  assert.equal(WINDOW_MS, 60_000);
  assert.equal(MAX_KEYS, 10_000);
  assert.deepEqual([...ANTHROPIC_RANGES], ['160.79.104.0/21', '153.61.208.0/20']);
  assert.ok(Object.isFrozen(ANTHROPIC_RANGES));
});

test('inRanges: IPv4 CIDR membership at both edges of each range, IPv4 written as IPv6, and nothing else', () => {
  const inside = ['160.79.104.0', '160.79.104.10', '160.79.111.255', '153.61.208.0', '153.61.216.5', '153.61.223.255',
    '::ffff:160.79.104.10', '0:0:0:0:0:ffff:a04f:680a', ' 160.79.104.10 '];
  const outside = ['160.79.103.255', '160.79.112.0', '153.61.207.255', '153.61.224.0', '203.0.113.7', '2001:db8::1',
    'not an address', '', '160.79.104.256', '160.79.104', '160.79.104.10.1', '0160.79.104.10'];
  for (const ip of inside) assert.ok(inRanges(ip, ANTHROPIC_RANGES), ip);
  for (const ip of outside) assert.ok(!inRanges(ip, ANTHROPIC_RANGES), ip);
  assert.ok(inRanges('8.8.8.8', ['0.0.0.0/0']));
  assert.ok(inRanges('192.0.2.1', ['192.0.2.1/32']) && !inRanges('192.0.2.2', ['192.0.2.1/32']));
  assert.ok(!inRanges('192.0.2.1', ['192.0.2.1/33', 'garbage', '192.0.2.0/x']), 'a malformed range matches nothing');
});

test('clientKey: IPv4 whole, IPv6 cut to its /64 in any spelling, IPv4 written as IPv6 as IPv4, absent as null', () => {
  assert.equal(clientKey(null), null);
  assert.equal(clientKey(''), null);
  assert.equal(clientKey('   '), null);
  assert.equal(clientKey('203.0.113.7'), '203.0.113.7');
  assert.equal(clientKey(' 203.0.113.7 '), '203.0.113.7');
  assert.equal(clientKey('::ffff:203.0.113.7'), '203.0.113.7');
  assert.equal(clientKey('0:0:0:0:0:ffff:cb00:7107'), '203.0.113.7');
  const a = clientKey('2001:db8:1:2:aaaa:bbbb:cccc:dddd');
  assert.equal(a, '2001:db8:1:2::/64');
  assert.equal(clientKey('2001:DB8:1:2::1'), a, 'case and :: do not make another client');
  assert.equal(clientKey('2001:0db8:0001:0002:0:0:0:ffff'), a, 'leading zeros do not either');
  assert.notEqual(clientKey('2001:db8:1:3::1'), a, 'the next /64 is another client');
  assert.equal(clientKey('2001:db8::'), '2001:db8:0:0::/64');
  assert.equal(clientKey('::'), '0:0:0:0::/64');
  assert.equal(clientKey('fe80::1%en0'), 'fe80:0:0:0::/64');
  assert.equal(clientKey('64:ff9b::192.0.2.33'), '64:ff9b:0:0::/64');
  // What is not an address is still counted, as sent, so it cannot step around the limit.
  assert.equal(clientKey('Not-An-Address'), 'not-an-address');
  assert.equal(clientKey('x'.repeat(500))?.length, 64);
  for (const odd of ['1:2:3:4:5:6:7:8:9', '1::2::3', '12345::1', '1.2.3.4::1', '1:2:3:4:5:6:7']) {
    assert.equal(clientKey(odd), odd.toLowerCase(), `${odd} is not an address`);
  }
});

test('wideKey: an IPv6 address\'s /48 in any spelling; IPv4, IPv4 written as IPv6, what is not an address, and none are null', () => {
  assert.equal(wideKey('2001:db8:1:2:aaaa:bbbb:cccc:dddd'), '2001:db8:1::/48');
  assert.equal(wideKey('2001:DB8:1:ffff::1'), '2001:db8:1::/48', 'another /64 in the same /48');
  assert.equal(wideKey('2001:0db8:0001::'), '2001:db8:1::/48');
  assert.notEqual(wideKey('2001:db8:2::1'), wideKey('2001:db8:1::1'), 'the next /48');
  assert.equal(wideKey('::'), '0:0:0::/48');
  assert.equal(wideKey('fe80::1%en0'), 'fe80:0:0::/48');
  for (const none of [null, '', '  ', '203.0.113.7', '::ffff:203.0.113.7', '0:0:0:0:0:ffff:cb00:7107', 'Not-An-Address', '1::2::3']) {
    assert.equal(wideKey(none), null, String(none));
  }
});

test('clientTag: one client is one tag of 16 hex characters, with no address in it; no address is null', async () => {
  const one = await clientTag(from('203.0.113.77'));
  assert.match(one ?? '', /^[0-9a-f]{16}$/);
  assert.equal(await clientTag(from('203.0.113.77')), one);
  assert.notEqual(await clientTag(from('203.0.113.78')), one);
  assert.equal(await clientTag(from('2001:db8:1:2::a')), await clientTag(from('2001:db8:1:2:ffff::b'))); // one /64
  assert.notEqual(await clientTag(from('2001:db8:1:3::a')), await clientTag(from('2001:db8:1:2::a')));
  assert.equal(await clientTag(from()), null);
});

test('clientTag: an IPv6 client\'s tag adds its /48 after a dash, the same for every /64 in it and holding no address', async () => {
  const one = await clientTag(from('2001:db8:1:2::a'));
  const sibling = await clientTag(from('2001:db8:1:7::b'));
  const stranger = await clientTag(from('2001:db8:9:2::a'));
  for (const tag of [one, sibling, stranger]) assert.match(tag ?? '', /^[0-9a-f]{16}-[0-9a-f]{16}$/);
  const [own, wide] = (one ?? '').split('-');
  const [siblingOwn, siblingWide] = (sibling ?? '').split('-');
  assert.notEqual(siblingOwn, own, 'another /64 is another client');
  assert.equal(siblingWide, wide, 'in the same /48');
  assert.notEqual((stranger ?? '').split('-')[1], wide, 'another /48');
  assert.doesNotMatch(one ?? '', /2001|db8/);
  assert.match((await clientTag(from('::ffff:203.0.113.7'))) ?? '', /^[0-9a-f]{16}$/, 'IPv4 written as IPv6 is IPv4: no /48');
});

test('readerTag: the client\'s tag, but none for Anthropic\'s shared addresses or for no address', async () => {
  for (const ip of ['203.0.113.7', '2001:db8:1:2::a']) assert.equal(await readerTag(from(ip)), await clientTag(from(ip)), ip);
  for (const ip of ['160.79.104.1', '153.61.208.9', '::ffff:160.79.111.254']) assert.equal(await readerTag(from(ip)), null, ip);
  assert.equal(await readerTag(from()), null);
});

test('CallCounts: 60 calls in a window, the 61st refused, a new window after a minute, each key on its own', () => {
  const counts = new CallCounts();
  for (let i = 0; i < 60; i++) assert.ok(counts.admit('a', T0 + i * 100), `call ${i + 1}`);
  assert.equal(counts.admit('a', T0 + 6_000), false, 'the 61st call in the minute');
  assert.ok(counts.admit('b', T0 + 6_000), 'another key has its own count');
  assert.equal(counts.admit('a', T0 + 59_999), false, 'still inside the window');
  assert.ok(counts.admit('a', T0 + 60_000), 'a minute after its first call, a new window');
  assert.ok(counts.admit('a', T0 - 1_000), 'a clock that went back starts a new window instead of refusing forever');
});

test('CallCounts holds at most its limit of keys: ended windows go first, then the oldest', () => {
  const counts = new CallCounts(2, 1_000, 3);
  counts.admit('a', T0);
  counts.admit('b', T0 + 100);
  counts.admit('c', T0 + 200);
  assert.equal(counts.size, 3);
  counts.admit('d', T0 + 1_050); // a's window has ended: it goes, and b's (950 ms old) stays
  assert.equal(counts.size, 3);
  assert.ok(counts.admit('b', T0 + 1_060), 'b keeps its window: its second call');
  assert.equal(counts.admit('b', T0 + 1_070), false, 'b keeps its count: a third call is refused');
  counts.admit('e', T0 + 1_080); // nothing has ended: the oldest window, b's, goes
  assert.equal(counts.size, 3);
  assert.ok(counts.admit('b', T0 + 1_090), 'b was dropped, so it starts again');
  // A full table of the real size is bounded too.
  const big = new CallCounts();
  for (let i = 0; i < MAX_KEYS + 50; i++) big.admit(`k${i}`, T0);
  assert.equal(big.size, MAX_KEYS);
});

test('makeAdmit: no client address (a local run) is admitted without asking the binding', async () => {
  const { keys, env } = binding(false);
  const admit = makeAdmit(env, from(), () => T0);
  assert.equal(await admit('get_game'), true);
  assert.equal(await makeAdmit(env, from(''), () => T0)('get_game'), true);
  assert.deepEqual(keys, []);
});

test('makeAdmit: an Anthropic address never reaches the binding, whatever it would say', async () => {
  const { keys, env } = binding(false);
  for (const ip of ['160.79.104.10', '153.61.216.20', '::ffff:160.79.104.10']) {
    assert.equal(await makeAdmit(env, from(ip), () => T0)('ask_sports'), true, ip);
  }
  assert.deepEqual(keys, []);
});

test('makeAdmit: the binding decides by the client key; two addresses in one /64 are one client', async () => {
  const yes = binding(true);
  assert.equal(await makeAdmit(yes.env, from('203.0.113.7'), () => T0)('list_games'), true);
  const no = binding(false);
  assert.equal(await makeAdmit(no.env, from('2001:db8:1:2::10'), () => T0)('list_games'), false);
  assert.equal(await makeAdmit(no.env, from('2001:db8:1:2:ffff::99'), () => T0)('get_game'), false);
  assert.deepEqual(yes.keys, ['203.0.113.7']);
  assert.deepEqual(no.keys, ['2001:db8:1:2::/64', '2001:db8:1:2::/64']);
});

test('makeAdmit: with no binding, the isolate counts 60 a minute per client and admits again a minute later', async () => {
  let now = T0;
  const admit = makeAdmit(NO_BINDING, from('198.51.100.4'), () => now);
  for (let i = 0; i < 60; i++) assert.equal(await admit('get_game'), true, `call ${i + 1}`);
  assert.equal(await admit('get_game'), false, 'the 61st call in a minute');
  assert.equal(await makeAdmit(NO_BINDING, from('198.51.100.5'), () => now)('get_game'), true, 'another address');
  // A new request from the same address shares the count: it is per client, not per request.
  assert.equal(await makeAdmit(NO_BINDING, from('198.51.100.4'), () => now)('list_games'), false);
  now += 60_000;
  assert.equal(await admit('get_game'), true);
});

test('makeAdmit: a binding that throws or answers nonsense falls back to the count, logging one line without the key', async () => {
  const lines: string[] = [];
  const warn = mock.method(console, 'warn', (...args: unknown[]) => void lines.push(args.map(String).join(' ')));
  const broken = binding('throw');
  try {
    const admit = makeAdmit(broken.env, from('192.0.2.44'), () => T0);
    for (let i = 0; i < 60; i++) assert.equal(await admit('get_plays'), true);
    assert.equal(await admit('get_plays'), false, 'the count still limits');
    const odd = binding('malformed');
    assert.equal(await makeAdmit(odd.env, from('192.0.2.45'), () => T0)('get_plays'), true);
    assert.equal(odd.keys.length, 1);
  } finally {
    warn.mock.restore();
  }
  assert.equal(lines.length, 1, 'one line, not one per call');
  assert.ok(!lines[0].includes('192.0.2'), 'the line holds no address');
  assert.equal(broken.keys.length, 61, 'the binding is asked every time, in case it recovers');
});

test('makeAdmit: with no binding, one IPv6 /48 is admitted 240 calls a minute across its /64s, each /64 still 60', async () => {
  assert.equal(WIDE_LIMIT, 240);
  let now = T0;
  const inside = (n: number) => makeAdmit(NO_BINDING, from(`2001:db8:5:${n.toString(16)}::1`), () => now);
  for (let n = 0; n < WIDE_LIMIT / LIMIT; n++) {
    const admit = inside(n);
    for (let i = 0; i < LIMIT; i++) assert.equal(await admit('get_game'), true, `/64 ${n}, call ${i + 1}`);
    assert.equal(await admit('get_game'), false, `/64 ${n}: its own 61st call`);
  }
  assert.equal(await inside(99)('get_game'), false, 'a fresh /64 in a /48 that has spent its minute');
  assert.equal(await makeAdmit(NO_BINDING, from('2001:db8:6::1'), () => now)('get_game'), true, 'another /48');
  assert.equal(await makeAdmit(NO_BINDING, from('198.51.100.9'), () => now)('get_game'), true, 'an IPv4 client');
  now += WINDOW_MS;
  assert.equal(await inside(99)('get_game'), true, 'a minute later the /48 is admitted again');
});

test('makeAdmit: a call refused to its own /64 does not spend its /48\'s count', async () => {
  const now = T0;
  const loud = makeAdmit(NO_BINDING, from('2001:db8:7:1::1'), () => now);
  for (let i = 0; i < 500; i++) await loud('get_game'); // 60 admitted, 440 refused
  for (let n = 2; n < 2 + (WIDE_LIMIT - LIMIT) / LIMIT; n++) {
    const admit = makeAdmit(NO_BINDING, from(`2001:db8:7:${n}::1`), () => now);
    for (let i = 0; i < LIMIT; i++) assert.equal(await admit('get_game'), true, `/64 ${n}, call ${i + 1}`);
  }
});

test('makeAdmit: with both bindings, CALLS counts the /64 and CALLS_WIDE the /48; IPv4 never reaches CALLS_WIDE', async () => {
  const CALLS = limiter(true);
  const CALLS_WIDE = limiter(false);
  const env = { CALLS, CALLS_WIDE } as unknown as McpEnv;
  assert.equal(await makeAdmit(env, from('2001:db8:1:2::10'), () => T0)('list_games'), false, 'the /48 refuses');
  assert.equal(await makeAdmit(env, from('203.0.113.7'), () => T0)('list_games'), true);
  assert.deepEqual(CALLS.keys, ['2001:db8:1:2::/64', '203.0.113.7']);
  assert.deepEqual(CALLS_WIDE.keys, ['2001:db8:1::/48']);
  const narrowNo = limiter(false);
  const wideYes = limiter(true);
  const refused = { CALLS: narrowNo, CALLS_WIDE: wideYes } as unknown as McpEnv;
  assert.equal(await makeAdmit(refused, from('2001:db8:1:2::10'), () => T0)('list_games'), false);
  assert.deepEqual(wideYes.keys, [], 'a call its /64 refuses never asks the /48');
  // A broken CALLS_WIDE falls back to the isolate's /48 count, which admits.
  const broken = { CALLS: limiter(true), CALLS_WIDE: limiter('throw') } as unknown as McpEnv;
  const warn = mock.method(console, 'warn', () => {});
  try {
    assert.equal(await makeAdmit(broken, from('2001:db8:3::1'), () => T0)('list_games'), true);
    assert.equal(warn.mock.callCount(), 1);
    assert.doesNotMatch(String(warn.mock.calls[0]?.arguments[0]), /2001|db8/);
  } finally {
    warn.mock.restore();
  }
});
