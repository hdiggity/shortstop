// get_odds' conversions (worker/src/odds/convert.ts): decimal is the stored form, and each format is printed from it.
// The plan's own examples first, then every whole American price from 100 to 1,000 each way round-trips, and the
// default format follows the region of the language resolved.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FORMATS, defaultFormat, fromAmerican, fromProbability, price, priced, regionOf } from '../src/odds/convert.ts';

test("the plan's examples: 0.62 prints -163, +140 is 2.40, -110 prints 1.91, 2.5 prints 3/2, 1.61 prints 62%", () => {
  assert.equal(price(fromProbability(0.62), 'american'), '-163');
  assert.equal(fromAmerican(140), 2.4);
  assert.equal(price(fromAmerican(140), 'decimal'), '2.40');
  assert.equal(price(fromAmerican(140), 'american'), '+140');
  assert.equal(price(fromAmerican(-110), 'decimal'), '1.91');
  assert.equal(price(2.5, 'fractional'), '3/2');
  assert.equal(price(1.61, 'probability'), '62%');
  assert.equal(price(fromProbability(0.62), 'fractional'), '8/13');
});

test('American odds: below 2 is -100 / (d - 1), from 2 is +100 * (d - 1), each rounded; evens is +100', () => {
  assert.equal(price(2, 'american'), '+100');
  assert.equal(price(1.5, 'american'), '-200');
  assert.equal(price(3.55, 'american'), '+255');
  assert.equal(price(1.26, 'american'), '-385');
  assert.equal(price(100, 'american'), '+9900');
  for (let a = 100; a <= 1000; a++) {
    assert.equal(price(fromAmerican(a), 'american'), `+${a}`, `+${a}`);
    if (a > 100) assert.equal(price(fromAmerican(-a), 'american'), `-${a}`, `-${a}`);
  }
});

test('fractional: the closest fraction with a denominator of 20 or less, reduced', () => {
  assert.equal(price(2, 'fractional'), '1/1');
  assert.equal(price(3, 'fractional'), '2/1');
  assert.equal(price(1.5, 'fractional'), '1/2');
  assert.equal(price(1.909, 'fractional'), '10/11');
  assert.equal(price(11, 'fractional'), '10/1');
  for (const d of [1.01, 1.12, 1.26, 1.54, 2.74, 3.55, 6.4, 12.5, 101]) {
    const [n, m] = price(d, 'fractional').split('/').map(Number);
    assert.ok(Number.isInteger(n) && Number.isInteger(m) && m >= 1 && m <= 20, `${d} prints ${n}/${m}`);
    const gcd = (x: number, y: number): number => (y ? gcd(y, x % y) : x);
    assert.equal(gcd(n, m), 1, `${n}/${m} is reduced`);
  }
});

test('probability: 1 / d as a whole percent, with the ends said as <1% and >99%', () => {
  assert.equal(price(2, 'probability'), '50%');
  assert.equal(price(1.575, 'probability'), '63%');
  assert.equal(price(1000, 'probability'), '<1%');
  assert.equal(price(1.001, 'probability'), '>99%');
});

test('decimal prints two places; anything that is not a price prints nothing and converts to NaN', () => {
  assert.equal(price(2.4, 'decimal'), '2.40');
  assert.equal(price(12.5, 'decimal'), '12.50');
  for (const bad of [NaN, Infinity, 1, 0.5, -3, 1e7]) {
    for (const f of FORMATS) assert.equal(price(bad, f), '', `${bad} as ${f}`);
    assert.equal(priced(bad), false);
  }
  assert.ok(Number.isNaN(fromAmerican(50)));
  assert.ok(Number.isNaN(fromAmerican(-99)));
  assert.ok(Number.isNaN(fromAmerican(NaN)));
  assert.ok(Number.isNaN(fromProbability(0)));
  assert.ok(Number.isNaN(fromProbability(1)));
  assert.ok(Number.isNaN(fromProbability(-0.2)));
});

test('the default format by region: GB and IE fractional, US and CA American, any other decimal, none American', () => {
  assert.equal(defaultFormat(regionOf('en-GB')), 'fractional');
  assert.equal(defaultFormat(regionOf('en-IE')), 'fractional');
  assert.equal(defaultFormat(regionOf('de-DE')), 'decimal');
  assert.equal(defaultFormat(regionOf('fr-CA')), 'american');
  assert.equal(defaultFormat(regionOf('en-US')), 'american');
  assert.equal(defaultFormat(regionOf('es-419')), 'decimal');
  assert.equal(defaultFormat(regionOf('zh-Hant-TW')), 'decimal');
  assert.equal(defaultFormat(regionOf('en')), 'american');
  assert.equal(defaultFormat(regionOf(undefined)), 'american');
  assert.equal(defaultFormat(regionOf('not a locale at all')), 'american');
  assert.equal(defaultFormat(null), 'american');
});
