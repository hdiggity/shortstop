#!/usr/bin/env node
// scripts/oauth-chromium-check.mjs
// Sign-in end to end in a real browser. Registers a client whose redirect is a listener on this computer, opens
// /oauth/authorize in headless Chromium (a self-registered app on loopback always gets the one-click page), clicks
// Allow with a real mouse event, and passes only when the browser arrives at the listener with a code, the state it
// sent and iss = https://shortstop.sh. Chromium enforces the page's CSP, so a form-action that leaves out the redirect's
// origin fails here, on the redirect that follows the POST.
//
//   node scripts/oauth-chromium-check.mjs [base-url]        default http://localhost:8787 (wrangler dev)
//
// Chromium: the CHROMIUM path, else Playwright's headless shell or Chromium from its browser cache
// (npx playwright install chromium-headless-shell). It is driven over a pipe, so it opens no port; the listener takes
// LISTEN_PORT, or a free port. Exit 0 on a pass, 1 on a failure, 2 when no Chromium is found.

import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir, platform, tmpdir } from 'node:os';
import { join } from 'node:path';

const base = (process.argv[2] ?? 'http://localhost:8787').replace(/\/+$/, '');
const ISSUER = 'https://shortstop.sh';
const RESOURCE = 'https://shortstop.sh/mcp';
const WAIT_MS = 20_000;

/** Playwright's cache: its own variable, else the per-platform default. */
function chromium() {
  if (process.env.CHROMIUM) return existsSync(process.env.CHROMIUM) ? process.env.CHROMIUM : null;
  const root = process.env.PLAYWRIGHT_BROWSERS_PATH
    ?? (platform() === 'darwin' ? join(homedir(), 'Library', 'Caches', 'ms-playwright')
      : platform() === 'win32' ? join(homedir(), 'AppData', 'Local', 'ms-playwright')
        : join(homedir(), '.cache', 'ms-playwright'));
  if (!existsSync(root)) return null;
  const inside = [
    ['chrome-headless-shell-mac-arm64', 'chrome-headless-shell'], ['chrome-headless-shell-mac-x64', 'chrome-headless-shell'],
    ['chrome-headless-shell-linux64', 'chrome-headless-shell'], ['chrome-headless-shell-win64', 'chrome-headless-shell.exe'],
    ['chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'], ['chrome-linux', 'chrome'], ['chrome-win', 'chrome.exe'],
  ];
  const dirs = readdirSync(root).filter((d) => /^chromium(_headless_shell)?-\d+$/.test(d)).sort().reverse();
  dirs.sort((a, b) => Number(b.startsWith('chromium_headless_shell')) - Number(a.startsWith('chromium_headless_shell')));
  for (const dir of dirs) {
    for (const parts of inside) {
      const bin = join(root, dir, ...parts);
      if (existsSync(bin)) return bin;
    }
  }
  return null;
}

const b64url = (bytes) => Buffer.from(bytes).toString('base64url');

let browser = null;
let profileDir = null;
let listener = null;
function cleanUp() {
  if (browser && browser.exitCode === null) browser.kill('SIGKILL');
  browser = null;
  if (listener) listener.close();
  listener = null;
  if (profileDir) rmSync(profileDir, { recursive: true, force: true });
  profileDir = null;
}
process.on('exit', cleanUp);
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { cleanUp(); process.exit(1); });

function fail(why, extra = []) {
  console.error(`FAIL ${why}`);
  for (const line of extra) console.error(`     ${line}`);
  cleanUp();
  process.exit(1);
}

/** A listener on 127.0.0.1: resolves with the first callback's query. */
async function listen() {
  let arrived;
  const got = new Promise((resolve) => { arrived = resolve; });
  listener = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
    res.end(url.pathname === '/callback' ? 'Connected. You can close this page.' : 'Not here.');
    if (url.pathname === '/callback') arrived(url.searchParams);
  });
  await new Promise((resolve, reject) => {
    listener.once('error', reject);
    listener.listen(Number(process.env.LISTEN_PORT ?? 0), '127.0.0.1', resolve);
  });
  return { port: listener.address().port, got };
}

/** Chromium over --remote-debugging-pipe: fd 3 takes commands, fd 4 gives replies and events, each ending in NUL. */
function devtools(bin) {
  profileDir = mkdtempSync(join(tmpdir(), 'oauth-check-'));
  browser = spawn(bin, [
    '--headless', '--remote-debugging-pipe', `--user-data-dir=${profileDir}`, '--no-first-run', '--no-default-browser-check',
    '--disable-gpu', '--disable-extensions', '--disable-background-networking', 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'] });
  const toBrowser = browser.stdio[3];
  const fromBrowser = browser.stdio[4];
  let stderr = '';
  browser.stderr.on('data', (d) => { stderr = (stderr + d).slice(-4000); });
  let next = 1;
  const waiting = new Map();
  const listeners = [];
  let buffered = '';
  fromBrowser.on('data', (chunk) => {
    buffered += chunk.toString('utf8');
    let end;
    while ((end = buffered.indexOf('\0')) >= 0) {
      const message = JSON.parse(buffered.slice(0, end));
      buffered = buffered.slice(end + 1);
      if (message.id && waiting.has(message.id)) {
        const { resolve, reject } = waiting.get(message.id);
        waiting.delete(message.id);
        if (message.error) reject(new Error(`${message.error.message} (${message.error.code})`));
        else resolve(message.result);
      } else if (message.method) {
        for (const l of listeners) l(message);
      }
    }
  });
  const exited = new Promise((resolve) => browser.once('exit', resolve));
  return {
    send(method, params = {}, sessionId) {
      const id = next++;
      toBrowser.write(`${JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })}\0`);
      return new Promise((resolve, reject) => {
        waiting.set(id, { resolve, reject });
        setTimeout(() => { if (waiting.delete(id)) reject(new Error(`${method} timed out`)); }, WAIT_MS);
      });
    },
    on(fn) { listeners.push(fn); },
    once(method, sessionId) {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`no ${method} in ${WAIT_MS / 1000} s`)), WAIT_MS);
        listeners.push((m) => {
          if (m.method === method && (!sessionId || m.sessionId === sessionId)) {
            clearTimeout(timer);
            resolve(m.params);
          }
        });
      });
    },
    stderr: () => stderr,
    exited,
  };
}

async function main() {
  const bin = chromium();
  if (!bin) {
    console.error('SKIP no Chromium: set CHROMIUM, or run npx playwright install chromium-headless-shell');
    process.exit(2);
  }
  const { port, got } = await listen();
  const redirect = `http://127.0.0.1:${port}/callback`;

  // Registered without a port: RFC 8252 7.3 lets the loopback redirect match on any port.
  const registered = await fetch(`${base}/oauth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ redirect_uris: ['http://127.0.0.1/callback'], client_name: 'oauth-chromium-check' }),
  });
  const client = await registered.json().catch(() => null);
  if (registered.status !== 201 || typeof client?.client_id !== 'string') fail(`register answered ${registered.status}`, [JSON.stringify(client)]);

  const verifier = b64url(randomBytes(32));
  const challenge = b64url(createHash('sha256').update(verifier).digest());
  const state = b64url(randomBytes(12));
  const authorize = `${base}/oauth/authorize?${new URLSearchParams({
    response_type: 'code', client_id: client.client_id, redirect_uri: redirect, code_challenge: challenge,
    code_challenge_method: 'S256', state, resource: RESOURCE, scope: 'profile',
  })}`;

  const cdp = devtools(bin);
  const problems = [];
  cdp.on((m) => {
    if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') problems.push(m.params.entry.text);
    if (m.method === 'Runtime.exceptionThrown') problems.push(m.params.exceptionDetails.text);
  });
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  await cdp.send('Page.enable', {}, sessionId);
  await cdp.send('Log.enable', {}, sessionId);
  await cdp.send('Runtime.enable', {}, sessionId);
  const loaded = cdp.once('Page.loadEventFired', sessionId);
  await cdp.send('Page.navigate', { url: authorize }, sessionId);
  await loaded;

  const probe = await cdp.send('Runtime.evaluate', {
    returnByValue: true,
    expression: `(() => {
      const b = document.querySelector('form[action="/oauth/approve"] button');
      if (!b) return { title: document.title, text: document.body ? document.body.innerText.slice(0, 300) : '' };
      b.scrollIntoView();
      const r = b.getBoundingClientRect();
      return { title: document.title, x: r.x + r.width / 2, y: r.y + r.height / 2, label: b.textContent.trim(),
        styled: getComputedStyle(b).backgroundColor !== 'rgba(0, 0, 0, 0)' };
    })()`,
  }, sessionId);
  const page = probe.result.value;
  if (typeof page?.x !== 'number') fail('the one-click page did not load', [JSON.stringify(page), ...problems]);
  if (page.label !== 'Allow') fail(`the button says ${JSON.stringify(page.label)}`);
  if (!page.styled) fail('the page loaded without its style block: its CSP hash did not match', problems);

  for (const type of ['mousePressed', 'mouseReleased']) {
    await cdp.send('Input.dispatchMouseEvent', { type, x: page.x, y: page.y, button: 'left', clickCount: 1 }, sessionId);
  }
  const query = await Promise.race([got, new Promise((resolve) => setTimeout(() => resolve(null), WAIT_MS))]);
  if (query === null) fail(`Chromium did not reach the listener in ${WAIT_MS / 1000} s`, problems);
  const code = query.get('code');
  if (!code) fail('the listener got no code', [`error=${query.get('error')}`]);
  if (query.get('iss') !== ISSUER) fail(`iss was ${JSON.stringify(query.get('iss'))}`);
  if (query.get('state') !== state) fail('the state came back changed');

  await cdp.send('Browser.close').catch(() => {});
  await Promise.race([cdp.exited, new Promise((resolve) => setTimeout(resolve, 3000))]);
  console.log(`ok   Chromium clicked Allow on the page from ${base} and reached the listener with a code, the state and iss`);
  cleanUp();
}

main().catch((err) => fail(err instanceof Error ? err.message : String(err)));
