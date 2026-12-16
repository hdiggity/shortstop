// Odds as get_odds prints them. Decimal odds are the one stored form (OddsBook keeps them, OddsQuote carries them);
// everything else is a view of a decimal price: American, fractional, or the probability it implies. Pure functions.

import type { OddsFormat } from '../mcp/contracts.ts';

export const FORMATS: readonly OddsFormat[] = Object.freeze(['american', 'decimal', 'fractional', 'probability']);

/** A decimal price a person can be shown: a finite number above 1 (evens is 2.00) and below a million. */
export const priced = (decimal: unknown): decimal is number =>
  typeof decimal === 'number' && Number.isFinite(decimal) && decimal > 1 && decimal < 1_000_000;

/**
 * One price in a format: '-163' or '+140' American, '1.61' decimal, '8/13' fractional, '62%' probability.
 * American is -100 / (d - 1) rounded below evens and +100 * (d - 1) rounded at evens and above; probability is
 * 1 / d as a whole percent. A value that is not a price gives ''.
 */
export function price(decimal: number, format: OddsFormat): string {
  if (!priced(decimal)) return '';
  if (format === 'decimal') return decimal.toFixed(2);
  if (format === 'fractional') return fraction(decimal);
  if (format === 'probability') {
    const pct = 100 / decimal;
    if (pct < 0.5) return '<1%';
    if (pct > 99.5) return '>99%';
    return `${Math.round(pct)}%`;
  }
  if (decimal < 2) return `-${Math.round(100 / (decimal - 1))}`;
  return `+${Math.round(100 * (decimal - 1))}`;
}

/** Decimal odds from American: +140 is 2.40, -110 is 1.909. A value between -100 and +100 is not American: NaN. */
export function fromAmerican(a: number): number {
  if (typeof a !== 'number' || !Number.isFinite(a)) return NaN;
  if (a >= 100) return 1 + a / 100;
  if (a <= -100) return 1 + 100 / -a;
  return NaN;
}

/** Decimal odds from a probability or a market price between 0 and 1: 0.62 is 1.613. Anything else: NaN. */
export function fromProbability(p: number): number {
  if (typeof p !== 'number' || !Number.isFinite(p) || p <= 0 || p >= 1) return NaN;
  return 1 / p;
}

const MOST_BELOW = 20; // the largest denominator a fraction gets
const NEAR = 0.005; // how close a simpler fraction must be to win: half a percent of the fractional value

/**
 * Fractional odds, d - 1 as a fraction whose denominator is 20 or less. The plan's rule (the closest such fraction)
 * and its own example (8/13 for a 62-cent price, 1.613) disagree: 11/18 is closer. So the simplest fraction within
 * half a percent wins (the smallest denominator), else the closest: 1.613 is 8/13, 2.5 is 3/2, 1.909 is 10/11.
 */
function fraction(decimal: number): string {
  const value = decimal - 1;
  let best = { num: 1, den: 1, off: Infinity };
  for (let den = 1; den <= MOST_BELOW; den++) {
    const num = Math.max(1, Math.round(value * den));
    const off = Math.abs(num / den - value);
    if (off <= value * NEAR) return reduced(num, den);
    if (off < best.off) best = { num, den, off };
  }
  return reduced(best.num, best.den);
}

function reduced(num: number, den: number): string {
  const g = gcd(num, den);
  return `${num / g}/${den / g}`;
}

function gcd(a: number, b: number): number {
  return b === 0 ? a : gcd(b, a % b);
}

/**
 * The format a price is printed in when neither the call nor the profile names one, by the region of the language
 * resolved for the call (the host's hint, else the profile's): fractional in GB and IE, American in US and CA,
 * decimal in any other region, and American with no region at all. Never stored.
 */
export function defaultFormat(region: string | null): OddsFormat {
  if (typeof region !== 'string' || !region) return 'american';
  const r = region.toUpperCase();
  if (r === 'GB' || r === 'IE' || r === 'UK') return 'fractional';
  if (r === 'US' || r === 'CA') return 'american';
  return 'decimal';
}

/** The region of a language tag: 'en-GB' is GB, 'zh-Hant-TW' TW, 'es-419' 419, 'en' none. */
export function regionOf(locale: unknown): string | null {
  if (typeof locale !== 'string' || locale.length > 35) return null;
  const parts = locale.split(/[-_]/).slice(1);
  const region = parts.find((p) => /^[A-Za-z]{2}$/.test(p) || /^\d{3}$/.test(p));
  return region ? region.toUpperCase() : null;
}
