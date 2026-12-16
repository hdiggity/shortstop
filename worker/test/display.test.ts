// chooseForm, one case per row of E4's table and each step beating the next, over MCP and over plain HTTP; acceptQ;
// and the Markdown escaping every form's words rely on. Pure functions: no environment, no clock.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { acceptQ, chooseForm } from '../src/display.ts';
import { EMPTY_PREFS, NARROW, NO_SURFACE, WIDE } from '../src/mcp/contracts.ts';
import type { Form, FormRequest, Prefs, Surface } from '../src/mcp/contracts.ts';
import type { GameState } from '../src/model.ts';
import { md, renderMarkdown } from '../src/text.ts';

const SHOW: FormRequest = { tool: 'show_game', forms: ['narrow', 'text'], card: true };
const GAME: FormRequest = { tool: 'get_game', forms: ['narrow', 'text', 'line', 'md'] };
const API_GAME: FormRequest = { tool: 'game', forms: ['json', 'line', 'text', 'narrow', 'md'] };

const mcp = (over: Partial<Surface> = {}): Surface => ({ ...NO_SURFACE, era: 'modern', ...over });
const legacy = (over: Partial<Surface> = {}): Surface => ({ ...NO_SURFACE, era: 'legacy', ...over });
const api = (accept: string | null, over: Partial<Surface> = {}): Surface => ({ ...NO_SURFACE, route: 'api', accept, ...over });
const prefs = (over: Partial<Prefs>): Prefs => ({ ...structuredClone(EMPTY_PREFS), ...over });
const form = (req: FormRequest, p: Prefs | null, s: Surface) => chooseForm(req, p, s).form;

/** What every form holds, whatever decided it. */
function sound(f: Form) {
  assert.equal(f.color, false, 'no colour in this build');
  assert.equal(f.columns, f.form === 'narrow' ? NARROW : f.form === 'text' ? WIDE : 0);
  if (f.form === 'narrow') assert.equal(f.charset, 'ascii', 'the narrow form is ASCII');
  if (f.card) assert.equal(f.form, 'line', 'a card means no drawing in the text');
  assert.ok(f.reason.length > 0);
}

test('acceptQ(): every range with its weight, highest first, q=0 kept as a refusal, a bad weight ignored', () => {
  assert.deepEqual(acceptQ(null), []);
  assert.deepEqual(acceptQ(''), []);
  assert.deepEqual(acceptQ('text/markdown;q=0.9, application/json;q=0.8'), [
    { type: 'text/markdown', q: 0.9 },
    { type: 'application/json', q: 0.8 },
  ]);
  assert.deepEqual(acceptQ('application/json;q=0.8, TEXT/Markdown;Q=0.9'), [
    { type: 'text/markdown', q: 0.9 },
    { type: 'application/json', q: 0.8 },
  ]);
  assert.deepEqual(acceptQ('text/markdown;q=0, */*'), [{ type: '*/*', q: 1 }, { type: 'text/markdown', q: 0 }]);
  assert.deepEqual(acceptQ('text/markdown;q=2'), [{ type: 'text/markdown', q: 1 }], 'a weight out of range is ignored');
  assert.deepEqual(acceptQ('text/markdown;q=x;charset=utf-8'), [{ type: 'text/markdown', q: 1 }]);
  assert.deepEqual(acceptQ('nonsense, text/plain, /, a/b/c'), [{ type: 'text/plain', q: 1 }], 'what is not a range is skipped');
  assert.deepEqual(acceptQ('text/plain, text/markdown').map((r) => r.type), ['text/plain', 'text/markdown'], 'equal weights keep their order');
  assert.ok(acceptQ(Array.from({ length: 200 }, (_, i) => `x/y${i}`).join(',')).length <= 32, 'a long header is read only so far');
});

test('E4 step 1, the call: an explicit format fixes the form and its width; width and charset shape a drawing', () => {
  for (const s of [mcp(), mcp({ client: 'claude-code' }), mcp({ ui: true }), api('application/json')]) {
    const narrow = chooseForm({ ...GAME, format: 'narrow', width: 'wide', charset: 'unicode' }, prefs({ width: 'wide' }), s);
    sound(narrow);
    assert.equal(narrow.form, 'narrow');
    assert.equal(narrow.charset, 'ascii', 'narrow is 34 columns of ASCII whatever charset says');
    const text = chooseForm({ ...GAME, format: 'text', width: 'narrow' }, null, s);
    assert.equal(text.form, 'text', 'an explicit format fixes the width');
    assert.equal(text.columns, WIDE);
    assert.equal(text.charset, 'unicode');
    assert.equal(form({ ...GAME, format: 'md' }, null, s), 'md');
    assert.equal(form({ ...GAME, format: 'line' }, prefs({ charts: 'always' }), s), 'line');
  }
  assert.equal(chooseForm({ ...GAME, format: 'text', charset: 'ascii' }, prefs({ charset: 'unicode' }), mcp()).charset, 'ascii', "the call's charset beats the profile's");
  assert.equal(form({ ...GAME, width: 'wide' }, prefs({ width: 'narrow' }), mcp()), 'text', "the call's width beats the profile's");
  assert.equal(form({ ...GAME, width: 'narrow' }, null, mcp({ client: 'claude-code' })), 'narrow', "the call's width beats a terminal client");
  assert.equal(form({ ...GAME, format: 'md' }, null, mcp({ ui: true })), 'md');
  const beside = chooseForm({ ...SHOW, format: 'text' }, null, mcp({ ui: true }));
  assert.equal(beside.form, 'text', 'asked for a picture: it goes in the text beside the card');
  assert.equal(beside.card, false);
  assert.equal(form({ ...GAME, format: 'json' }, null, mcp()), 'narrow', 'a format this answer cannot take is not a format');
  assert.deepEqual(chooseForm({ ...API_GAME, format: 'md' }, null, api('application/json')).vary, [], 'an explicit format depends on no header');
});

test('E4 step 2, the profile: width, charset, charts and card where the call said nothing', () => {
  assert.equal(form(GAME, prefs({ width: 'wide' }), mcp({ client: 'claude-ai' })), 'text', 'what the person chose beats the guess');
  assert.equal(form(GAME, prefs({ width: 'narrow' }), mcp({ client: 'claude-code' })), 'narrow', 'and beats a terminal client');
  assert.equal(form(GAME, prefs({ width: 'auto' }), mcp({ client: 'claude-code' })), 'text', "'auto' leaves it to the request");
  const ascii = chooseForm(GAME, prefs({ width: 'wide', charset: 'ascii' }), mcp());
  assert.equal(ascii.form, 'text');
  assert.equal(ascii.charset, 'ascii');
  const off = chooseForm(GAME, prefs({ charts: 'off' }), mcp({ client: 'claude-code' }));
  sound(off);
  assert.equal(off.form, 'line', 'pictures turned off: the words alone');
  assert.equal(off.charts, 'off');
  assert.equal(form({ ...GAME, width: 'wide' }, prefs({ charts: 'off' }), mcp()), 'line', 'a width only sizes a picture, it never asks for one');
  const kept = chooseForm(SHOW, prefs({ card: 'off' }), mcp({ ui: true }));
  sound(kept);
  assert.equal(kept.card, false, 'card: off keeps the drawing in the text even when a card draws');
  assert.equal(kept.form, 'narrow');
  assert.equal(chooseForm(SHOW, prefs({ card: 'off' }), mcp({ chatgpt: true })).form, 'narrow');
  assert.equal(chooseForm(GAME, prefs({ charts: 'always' }), mcp()).charts, 'always');
  assert.equal(chooseForm(GAME, null, mcp()).charts, 'auto');
  assert.equal(chooseForm(GAME, prefs({ color: 'auto' }), mcp()).color, false);
});

test('E4 step 3, the request over MCP: a card that will draw, then ChatGPT, then a terminal client', () => {
  const card = chooseForm(SHOW, null, mcp({ ui: true, client: 'claude-ai' }));
  sound(card);
  assert.equal(card.card, true);
  assert.equal(card.form, 'line', 'the card is the drawing: no second one in the text');
  assert.equal(card.columns, 0);
  assert.equal(chooseForm(SHOW, null, mcp({ ui: true, client: 'claude-code' })).card, true, 'a card beats a terminal client');
  assert.equal(chooseForm({ ...SHOW, width: 'narrow' }, null, mcp({ ui: true })).card, true, 'a width passed by habit cannot add a second picture');
  assert.equal(chooseForm(SHOW, prefs({ width: 'wide' }), mcp({ ui: true })).card, true);
  assert.equal(chooseForm(SHOW, prefs({ charts: 'off' }), mcp({ ui: true })).card, true);
  const gpt = chooseForm(SHOW, null, mcp({ chatgpt: true, client: 'openai-mcp' }));
  sound(gpt);
  assert.equal(gpt.card, true, "a ChatGPT call to a card-linking tool: ChatGPT draws the card on every call");
  assert.equal(gpt.form, 'line');
  const inside = chooseForm({ ...SHOW, card: false }, null, mcp({ chatgpt: true, client: 'openai-mcp' }));
  assert.equal(inside.card, false, 'the show_game ask_sports runs inside itself links no card');
  assert.equal(inside.form, 'narrow');
  assert.equal(chooseForm(GAME, null, mcp({ ui: true })).card, false, 'a tool that links no card gets no card');
  assert.equal(form(GAME, null, mcp({ ui: true })), 'narrow');
  assert.equal(form(SHOW, null, mcp({ ui: false })), 'narrow');
  const unseen = chooseForm(SHOW, null, legacy());
  assert.equal(unseen.form, 'narrow', 'capability not seen (a stateless legacy call): keep the drawing');
  assert.equal(unseen.card, false);
  for (const client of ['claude-code', 'gemini-cli-mcp-client', 'codex-mcp-client']) {
    const wide = chooseForm(GAME, null, mcp({ client }));
    sound(wide);
    assert.equal(wide.form, 'text', `${client} is a terminal: wide`);
    assert.equal(wide.columns, WIDE);
  }
  assert.equal(form(GAME, null, mcp({ client: 'goose' })), 'narrow', 'Goose has a desktop app: not a terminal hint');
  assert.equal(form(GAME, null, mcp({ client: 'claude-ai' })), 'narrow', 'a chat app may be a phone');
  assert.equal(form(GAME, null, mcp({ client: 'Claude-Code' })), 'narrow', 'the names are exact');
  assert.deepEqual(chooseForm(GAME, null, mcp({ client: 'claude-code' })).vary, [], 'MCP answers vary on no header');
});

test('E4 step 4, the default: MCP narrow and ASCII, a legacy call too', () => {
  for (const s of [mcp(), legacy(), mcp({ client: null }), NO_SURFACE]) {
    const f = chooseForm(GAME, null, s);
    sound(f);
    assert.equal(f.form, 'narrow');
    assert.equal(f.charset, 'ascii');
    assert.equal(f.columns, NARROW);
  }
  assert.equal(form(SHOW, null, legacy({ client: 'claude-code' })), 'text', 'a terminal name still widens it');
  // An answer that cannot draw narrow draws wide; one that cannot draw takes its own default.
  assert.equal(form({ tool: 'x', forms: ['text', 'line'] }, null, mcp()), 'text');
  assert.equal(form({ tool: 'x', forms: ['line', 'md'] }, null, mcp()), 'line');
});

test('E4 steps 3 and 4 over HTTP: Accept by weight, then JSON', () => {
  const f = (accept: string | null, over: Partial<Surface> = {}, p: Prefs | null = null) => chooseForm(API_GAME, p, api(accept, over));
  for (const accept of [null, '*/*', 'application/json', 'text/html,application/xhtml+xml,*/*;q=0.8', 'image/png']) {
    const json = f(accept);
    sound(json);
    assert.equal(json.form, 'json', `${accept}: the API default`);
    assert.deepEqual(json.vary, ['Accept'], 'the answer depends on Accept, so a cache must key on it');
  }
  assert.equal(f('*/*', { userAgent: 'curl/8.11.1' }).form, 'json', 'the API answers JSON to curl');
  assert.equal(f('text/markdown;q=0.9, application/json;q=0.8').form, 'md', 'Markdown ranked above JSON');
  assert.equal(f('text/markdown').form, 'md');
  assert.equal(f('text/markdown, text/html, */*').form, 'md', 'an agent that names Markdown beside HTML');
  assert.equal(f('text/markdown;q=0.5, application/json').form, 'json', 'the higher weight wins');
  assert.equal(f('text/markdown, application/json').form, 'json', 'a tie keeps the API default');
  assert.equal(f('text/markdown;q=0').form, 'json', 'q=0 refuses Markdown');
  assert.equal(f('text/markdown;q=0.1, */*').form, 'json', 'JSON at 1 through */* beats Markdown at 0.1');
  const plain = f('text/plain');
  sound(plain);
  assert.equal(plain.form, 'text', 'plain text ranked first: the wide picture');
  assert.equal(f('text/plain', {}, prefs({ width: 'narrow' })).form, 'narrow');
  assert.equal(f('text/plain', {}, prefs({ charset: 'ascii' })).charset, 'ascii');
  assert.equal(f('text/plain', {}, prefs({ charts: 'off' })).form, 'line', 'no picture when the profile turns them off');
  assert.equal(f('application/json', {}, prefs({ charts: 'off' })).form, 'json', 'JSON holds no picture to turn off');
  assert.equal(f('text/*').form, 'md', 'text/* names both: Markdown first');
  assert.equal(chooseForm({ ...API_GAME, card: true }, null, api('*/*', { ui: true, chatgpt: true })).card, false, 'no card over HTTP');
  assert.equal(chooseForm({ ...API_GAME, format: 'narrow' }, null, api('*/*')).charset, 'ascii');
});

test("the words every form keeps escape Markdown and math as Part A's text does", () => {
  assert.equal(md('$9.5M and $8M'), '\\$9.5M and \\$8M');
  assert.equal(md('a*b_c[d]|e'), 'a\\*b\\_c\\[d\\]\\|e');
  assert.equal(md('<b>&amp;'), '&lt;b&gt;&amp;amp;');
  const s = JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures', 'narrow', 'mlb-feed-869914-live.json'), 'utf8')) as GameState;
  s.events[s.events.length - 1].text = 'Fan wins $500 for the catch, $1000 for the homer';
  const markdown = renderMarkdown(s);
  assert.match(markdown, /\\\$500/);
  assert.match(markdown, /\\\$1000/);
  assert.doesNotMatch(markdown, /(?<!\\)\$\d/);
});
