#!/usr/bin/env node
// botkey.mjs: the Ed25519 key ShortstopBot signs its requests with (Web Bot Auth, worker/src/sign.ts).
// The private key lives only in the env file (mode 600) and, once pushed, as the Worker secret BOT_SIGNING_JWK.
// Nothing here prints it: only the public half (x) and its thumbprint (kid).
//   node scripts/botkey.mjs [new] [ENV_FILE]   make a key; refuses when one is already set
//   node scripts/botkey.mjs rotate [ENV_FILE]  a new key signs; the old one stays published beside it
//   node scripts/botkey.mjs retire [ENV_FILE]  a day after rotate: keep only the newest key
//   node scripts/botkey.mjs public [ENV_FILE]  print each key's x and kid
//   node scripts/botkey.mjs check [ENV_FILE]   sign one GET to Cloudflare's test page and print its status
// ENV_FILE defaults to $SHORTSTOP_ENV_FILE, else .env at the repository root. After new, rotate or retire:
//   scripts/secret.sh push BOT_SIGNING_JWK
import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { signatureHeaders, thumbprint } from '../worker/src/sign.ts';

const NAME = 'BOT_SIGNING_JWK';
const CHECK_URL = 'https://crawltest.com/cdn-cgi/web-bot-auth';
const COMMANDS = ['new', 'rotate', 'retire', 'public', 'check'];

const args = process.argv.slice(2);
const command = COMMANDS.includes(args[0] ?? '') ? args.shift() : 'new';
const envFile = args[0] ?? process.env.SHORTSTOP_ENV_FILE ?? join(dirname(fileURLToPath(import.meta.url)), '..', '.env');
// A word that is neither a command nor a path (a mistyped command) must not become a new key file.
if (args.length > 1 || (args[0] ?? '').startsWith('-') || (args[0] !== undefined && !/[./]/.test(args[0]))) {
  console.error(readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(4, 9).map((l) => l.replace(/^\/\/ ?/, '')).join('\n'));
  process.exit(2);
}

const fail = (message) => {
  console.error(`botkey: ${message}`);
  process.exit(1);
};

/** The env file's lines, and the keys BOT_SIGNING_JWK holds now (newest first), or none. */
function readKeys() {
  const lines = existsSync(envFile) ? readFileSync(envFile, 'utf8').split('\n') : [];
  const line = lines.findLast((l) => l.startsWith(`${NAME}=`));
  if (line === undefined) return { lines, keys: [] };
  try {
    const parsed = JSON.parse(atob(line.slice(NAME.length + 1).trim()));
    return { lines, keys: Array.isArray(parsed) ? parsed : [parsed] };
  } catch {
    fail(`${NAME} in ${envFile} is not base64 of a JWK. Remove that line, then run: node scripts/botkey.mjs new`);
  }
}

/** Writes the keys back in place of the old line, the rest of the file untouched, mode 600 throughout. */
function writeKeys(lines, keys) {
  const value = btoa(JSON.stringify(keys.length === 1 ? keys[0] : keys));
  const kept = lines.filter((l) => !l.startsWith(`${NAME}=`));
  while (kept.length && kept.at(-1) === '') kept.pop();
  kept.push(`${NAME}=${value}`, '');
  const tmp = `${envFile}.${process.pid}.tmp`;
  writeFileSync(tmp, kept.join('\n'), { mode: 0o600, flag: 'wx' });
  renameSync(tmp, envFile);
  chmodSync(envFile, 0o600);
}

async function newKey() {
  const pair = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
  const { kty, crv, x, d } = await crypto.subtle.exportKey('jwk', pair.privateKey);
  return { kty, crv, x, d };
}

async function show(keys) {
  for (const [i, { x }] of keys.entries()) {
    console.log(`${i === 0 ? 'signs   ' : 'listed  '} x=${x} kid=${await thumbprint(x)}`);
  }
}

const { lines, keys } = readKeys();
if (command === 'new') {
  if (keys.length) fail(`${NAME} is already set in ${envFile}. To replace it: node scripts/botkey.mjs rotate`);
  const key = await newKey();
  writeKeys(lines, [key]);
  console.log(`${NAME} written to ${envFile} (mode 600).`);
  await show([key]);
  console.log(`Next: scripts/secret.sh push ${NAME}`);
} else if (command === 'rotate') {
  if (!keys.length) fail(`no ${NAME} in ${envFile} yet: node scripts/botkey.mjs new`);
  const next = [await newKey(), keys[0]];
  writeKeys(lines, next);
  console.log(`${NAME} rotated in ${envFile}: the new key signs, the old one stays published.`);
  await show(next);
  console.log(`Next: scripts/secret.sh push ${NAME}; a day later, node scripts/botkey.mjs retire and push again.`);
} else if (command === 'retire') {
  if (keys.length < 2) fail(`${NAME} holds one key or none: nothing to retire`);
  writeKeys(lines, keys.slice(0, 1));
  console.log(`${NAME} in ${envFile} now holds only the newest key.`);
  await show(keys.slice(0, 1));
  console.log(`Next: scripts/secret.sh push ${NAME}`);
} else if (command === 'public') {
  if (!keys.length) fail(`no ${NAME} in ${envFile}`);
  await show(keys);
} else if (command === 'check') {
  if (!keys.length) fail(`no ${NAME} in ${envFile}`);
  // The same code the Worker signs with. 401: the signature is well formed but the key is not known to Cloudflare
  // yet (its directory is not read until the bot is verified); 200: verified. Anything else: a malformed signature.
  const url = new URL(CHECK_URL);
  const secret = btoa(JSON.stringify(keys.length === 1 ? keys[0] : keys));
  const res = await fetch(url, {
    headers: { 'user-agent': 'ShortstopBot/0.1 (+https://shortstop.sh/bot)', ...(await signatureHeaders(url, secret)) },
    redirect: 'manual',
  });
  await res.body?.cancel();
  console.log(`${CHECK_URL} answered ${res.status}`);
  process.exit(res.status === 200 || res.status === 401 ? 0 : 1);
}
