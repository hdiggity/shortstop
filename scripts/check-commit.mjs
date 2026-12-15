#!/usr/bin/env node
// check-commit.mjs: refuses a commit that would publish a secret or a private file.
// Run by the pre-commit hook (scripts/install-hooks.sh). No dependencies.
//   node scripts/check-commit.mjs          check what is staged
//   node scripts/check-commit.mjs --all    check every file git would track
// A line that has to hold something secret-shaped on purpose can end with: secret-scan:ok
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';

const all = process.argv.includes('--all');
const git = (...a) => execFileSync('git', a, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
const files = (all ? git('ls-files', '-co', '--exclude-standard', '-z') : git('diff', '--cached', '--name-only', '--diff-filter=ACMR', '-z'))
  .split('\0').filter(Boolean);

// Files that belong to one person or one machine. .gitignore keeps them out; this catches a forced add.
const PRIVATE = [/(^|\/)\.env$/, /(^|\/)\.env\.(?!example$)[^/]+$/, /(^|\/)\.dev\.vars$/, /^ROADMAP\.md$/, /^NOTES\.md$/, /^AGENTS\.md$/,
  /^CLAUDE(\.local)?\.md$/, /^\.claude\//, /^private\//, /^wip\//, /\.pem$/, /(^|\/)id_(rsa|ed25519|ecdsa)(\.pub)?$/];

const PLACEHOLDER = /[{<$]|example|placeholder|changeme|redacted|xxxx|\.\.\.|your[_-]/i;
const RULES = [
  ['private key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['AWS access key', /\bAKIA[0-9A-Z]{16}\b/],
  ['GitHub token', /\b(gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{40,})\b/],
  ['Slack token', /\bxox[abprs]-[A-Za-z0-9-]{10,}/],
  ['Stripe key', /\b[sr]k_live_[A-Za-z0-9]{16,}/],
  ['Cloudflare token', /\bcf(ut|at|k)_[A-Za-z0-9]{30,}\b/],
  ['Google API key', /\bAIza[0-9A-Za-z_-]{35}\b/],
  ['API key', /\bsk-[A-Za-z0-9_-]{24,}/],
  ['JSON web token', /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{6,}/],
  ['login in a URL', /[a-z][a-z0-9+.-]*:\/\/[^\s/:@'"]+:[^\s/@'"]{3,}@[^\s/'"]+/i, (m) => !PLACEHOLDER.test(m)],
  ['key in a URL', /[?&](?:api_?key|apikey|key|token|access_token|auth|secret|signature|sig|password|pwd)=([^&\s"'`)]{8,})/i, (m, g) => !PLACEHOLDER.test(g)],
  ['bearer token', /\bbearer\s+([A-Za-z0-9._~+/-]{20,}=*)/i, (m, g) => !PLACEHOLDER.test(g)],
  ['secret assigned in code', /\b[A-Za-z0-9_]*(?:api[_-]?key|secret|token|passwd|password|private[_-]?key)[A-Za-z0-9_]*["']?\s*[:=]\s*["'`]([^"'`\s]{16,})["'`]/i, (m, g) => !PLACEHOLDER.test(g) && /[0-9]/.test(g) && /[A-Za-z]/.test(g)],
  ['home-directory path', /(?:\/Users\/|\/home\/|[A-Z]:\\Users\\)[A-Za-z0-9._-]+[\/\\]/, (m) => !/\/(Users|home)\/(runner|user|you|me|name|example)\//.test(m)],
];

// Extra words that must never be published from this machine: one regular expression per line in
// .git/info/private-words (that file is local and never committed).
let privateWords = [];
try {
  const p = git('rev-parse', '--git-path', 'info/private-words').trim();
  if (existsSync(p)) privateWords = readFileSync(p, 'utf8').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#')).map((l) => new RegExp(l));
} catch { /* not a git repository: nothing to add */ }

const show = (s) => (s.length <= 8 ? s[0] + '…' : s.slice(0, 4) + '…(' + s.length + ' chars)');
const found = [];
for (const f of files) {
  if (PRIVATE.some((r) => r.test(f))) { found.push(`${f}: private file, never committed`); continue; }
  let text;
  try { text = all ? readFileSync(f, 'utf8') : git('show', ':' + f); } catch { continue; }
  if (text.length > 4 * 1024 * 1024 || text.includes('\u0000')) continue; // large or binary
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.length > 20000 || /secret-scan:ok\s*$/.test(line)) continue;
    for (const [name, re, ok] of RULES) {
      const m = re.exec(line);
      if (m && (!ok || ok(m[0], m[1] ?? ''))) found.push(`${f}:${i + 1}: ${name}: ${show(m[1] ?? m[0])}`);
    }
    for (const re of privateWords) if (re.test(line)) found.push(`${f}:${i + 1}: private word (${re.source.slice(0, 3)}…)`);
  }
}

let failed = false;
if (found.length) {
  failed = true;
  console.error('check-commit: REFUSED. These must not be published:\n  ' + found.slice(0, 40).join('\n  ') + (found.length > 40 ? `\n  … and ${found.length - 40} more` : ''));
  console.error('Keys live in .env (scripts/secret.sh), never in a tracked file. See SECURITY.md.');
}

// A second opinion when gitleaks is installed.
if (!all && spawnSync('gitleaks', ['version'], { stdio: 'ignore' }).status === 0) {
  const r = spawnSync('gitleaks', ['git', '--pre-commit', '--staged', '--redact', '--no-banner', '--log-level', 'error'], { stdio: 'inherit' });
  if (r.status !== 0) { failed = true; console.error('check-commit: REFUSED by gitleaks (above).'); }
}

// Source manifests are checked whenever one is part of the commit.
if (files.some((f) => f.startsWith('sources/'))) {
  const r = spawnSync(process.execPath, ['scripts/sources.mjs', 'validate'], { encoding: 'utf8' });
  if (r.status !== 0) { failed = true; console.error('check-commit: REFUSED. Source manifests fail their check:\n' + (r.stdout + r.stderr).split('\n').slice(-15).join('\n')); }
}

process.exit(failed ? 1 : 0);
