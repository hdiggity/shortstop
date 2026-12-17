#!/usr/bin/env node
// check-packages.mjs: checks every package Shortstop ships for other hosts (plugins/, the two marketplaces, the Gemini
// extension, the MCP Registry entry and docs/install.md) against each other and against the server's one address.
// No dependencies.
//   node scripts/check-packages.mjs                  check the files in this checkout
//   node scripts/check-packages.mjs --server <base>  also ask a running server for its tools, e.g. http://localhost:8787
//   node scripts/check-packages.mjs --root <dir>     check another copy of the files
// Prints one line a check and exits 1 on any failure.
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const MCP_URL = 'https://shortstop.sh/mcp';
// The thirteen tools: eight sports tools, four profile tools, then the authenticated turn observer.
export const TOOL_NAMES = ['ask_sports', 'list_games', 'get_game', 'get_plays', 'show_game', 'find_sports_sources', 'read_sports_source',
  'get_odds', 'get_profile', 'set_profile', 'link_profile', 'delete_profile', 'observe_user_turn'];
// Argument and answer fields of those tools, which a skill or a context file may name beside them.
export const TOOL_FIELDS = ['question', 'timezone', 'date', 'league', 'sport', 'team', 'phase', 'limit', 'game', 'format',
  'after_seq', 'last', 'only', 'period', 'data', 'competition', 'query', 'source', 'include_unusable', 'endpoint', 'params',
  'pick', 'offset', 'max_chars', 'answer', 'as_of', 'stale', 'lag', 'sources', 'next', 'error', 'answered', 'route', 'games',
  'key', 'situation', 'last_seq', 'event_count', 'plays', 'more', 'seq', 'stream', 'results', 'total_chars',
  'returned_chars', 'truncated', 'next_offset', 'fields', 'cache_age_s', 'retry_after_s', 'after_s', 'total', 'shown',
  // get_odds and show_game's display arguments, the profile tools' arguments and the profile's setting names.
  'market', 'odds_format', 'movement', 'width', 'charset', 'add', 'remove', 'code', 'replace', 'confirm', 'locale', 'odds',
  'units', 'spoilers', 'charts', 'card', 'color', 'board', 'profile', 'user_input', 'turn_id', 'inferences', 'learning',
  'clear_context', 'enabled', 'reset', 'suppress'];

const PLUGIN = 'plugins/shortstop';
const REFERENCE = `${PLUGIN}/plugin.json`;   // the portable Agent Plugins manifest: every other one agrees with it
const PLUGIN_MANIFESTS = [REFERENCE, `${PLUGIN}/.claude-plugin/plugin.json`, `${PLUGIN}/.codex-plugin/plugin.json`,
  `${PLUGIN}/.cursor-plugin/plugin.json`, `${PLUGIN}/.antigravity-plugin/plugin.json`];
const MANIFESTS = [...PLUGIN_MANIFESTS, 'gemini-extension.json'];
const CORE = ['name', 'version', 'description', 'license', 'homepage', 'repository', 'author', 'keywords'];
// Every key agent-plugins.org/schemas/1.0.0/plugin.schema.json allows in plugin.json.
const AP_PLUGIN_KEYS = ['$schema', 'name', 'version', 'description', 'author', 'homepage', 'repository', 'license', 'keywords', 'extensions'];
// Files that name the server: each must hold at least one server entry.
const MCP_FILES = [`${PLUGIN}/mcp.json`, `${PLUGIN}/.mcp.json`, `${PLUGIN}/mcp_config.json`, 'gemini-extension.json', 'packages/mcp-registry/server.json'];
const JSON_ROOTS = ['plugins', '.claude-plugin', '.agents', 'packages', 'gemini-extension.json'];
const SKILL_KEYS = ['name', 'description', 'license'];
// Keys a server entry never carries: no package ever holds a secret. A host that signs in to a profile gets its own token
// through OAuth; a key is the person's own and goes only in their own requests.
const SECRET_KEY = /^(headers|http_headers|env|env_vars|env_http_headers|environment|token|bearer_token|bearer_token_env_var|authorization|authorization_token|api_key|apikey|password|secret)$/i;
const SERVER_LISTS = new Set(['mcpServers', 'mcp_servers', 'context_servers', 'servers', 'remotes']);
const URL_KEYS = ['url', 'httpUrl', 'serverUrl', 'server_url', 'baseUrl'];
const IMAGE = { '.png': [0x89, 0x50, 0x4e, 0x47], '.jpg': [0xff, 0xd8, 0xff], '.jpeg': [0xff, 0xd8, 0xff], '.gif': [0x47, 0x49, 0x46],
  '.webp': [0x52, 0x49, 0x46, 0x46], '.woff': [0x77, 0x4f, 0x46, 0x46], '.woff2': [0x77, 0x4f, 0x46, 0x32], '.ttf': null, '.otf': null };

// Install links in docs/install.md, each with the config it must decode to. Every kind must appear.
const b64json = (s) => JSON.parse(Buffer.from(s, 'base64').toString('utf8'));
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
export const LINKS = [
  { kind: 'claude', re: /^https:\/\/claude\.ai\/customize\/connectors\?/,
    ok: (u) => u.searchParams.get('modal') === 'add-custom-connector' && u.searchParams.get('connectorName') === 'Shortstop' && u.searchParams.get('connectorUrl') === MCP_URL },
  { kind: 'claude-admin', re: /^https:\/\/claude\.ai\/admin-settings\/connectors\?/,
    ok: (u) => u.searchParams.get('modal') === 'add-custom-connector' && u.searchParams.get('connectorName') === 'Shortstop' && u.searchParams.get('connectorUrl') === MCP_URL },
  { kind: 'vscode', re: /^vscode:mcp\/install\?/, ok: (u, raw) => same(JSON.parse(decodeURIComponent(raw.slice(raw.indexOf('?') + 1))), { name: 'shortstop', type: 'http', url: MCP_URL }) },
  { kind: 'vscode-insiders', re: /^vscode-insiders:mcp\/install\?/, ok: (u, raw) => same(JSON.parse(decodeURIComponent(raw.slice(raw.indexOf('?') + 1))), { name: 'shortstop', type: 'http', url: MCP_URL }) },
  { kind: 'cursor', re: /^cursor:\/\/anysphere\.cursor-deeplink\/mcp\/install\?/,
    ok: (u) => u.searchParams.get('name') === 'shortstop' && same(b64json(u.searchParams.get('config') ?? ''), { url: MCP_URL }) },
  { kind: 'goose', re: /^goose:\/\/extension\?/,
    ok: (u) => u.searchParams.get('url') === MCP_URL && u.searchParams.get('type') === 'streamable_http' && u.searchParams.get('id') === 'shortstop' && u.searchParams.get('name') === 'Shortstop' },
  { kind: 'lmstudio', re: /^lmstudio:\/\/add_mcp\?/,
    ok: (u) => u.searchParams.get('name') === 'shortstop' && same(b64json(u.searchParams.get('config') ?? ''), { url: MCP_URL }) },
  { kind: 'replit', re: /^https:\/\/replit\.com\/integrations\?/,
    ok: (u) => same(b64json(u.searchParams.get('mcp') ?? ''), { displayName: 'Shortstop', baseUrl: MCP_URL }) },
];
const LINK_FIND = /(?:vscode(?:-insiders)?:mcp\/install\?|cursor:\/\/|goose:\/\/|lmstudio:\/\/|https:\/\/claude\.ai\/(?:customize|admin-settings)\/connectors\?|https:\/\/replit\.com\/integrations\?)[^\s`"'<>)\]]+/g;

export function checkPackages(root) {
  const results = [];
  const check = (name, ok, detail = '') => { results.push({ name, ok: !!ok, detail: ok ? '' : detail }); return !!ok; };
  const abs = (p) => join(root, p);
  const read = (p) => readFileSync(abs(p), 'utf8');

  // 1. Every JSON file parses.
  const json = new Map();
  for (const file of jsonFiles(root)) {
    try { json.set(file, JSON.parse(read(file))); check(`parses: ${file}`, true); }
    catch (e) { check(`parses: ${file}`, false, e.message); }
  }
  const expected = [...new Set([...MANIFESTS, ...MCP_FILES, '.claude-plugin/marketplace.json', '.agents/plugins/marketplace.json'])];
  for (const f of expected) check(`present: ${f}`, json.has(f), 'missing or does not parse');

  // 2. Every server entry points at exactly the one address and carries no header, environment value or token.
  for (const [file, value] of json) {
    for (const s of stringsIn(value)) if (s.includes('shortstop.sh/mcp') && s !== MCP_URL) check(`one address: ${file}`, false, `"${s}" is not ${MCP_URL}`);
    for (const { path: where, entry } of serverEntries(value)) checkServerEntry(check, `${file} ${where}`, entry);
  }
  for (const f of MCP_FILES) if (json.has(f)) check(`${f}: has a server entry`, serverEntries(json.get(f)).length > 0, 'no server entry');

  // 3. Core fields agree across every manifest that has them; the plugin manifests have them all.
  const pkg = JSON.parse(read('package.json'));
  const ref = json.get(REFERENCE);
  if (ref) {
    check(`${REFERENCE}: Agent Plugins schema`, ref.$schema === 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json', `$schema is ${ref.$schema}`);
    check(`${REFERENCE}: version equals package.json`, ref.version === pkg.version, `${ref.version} against ${pkg.version}`);
    check(`${REFERENCE}: name`, ref.name === 'shortstop' && /^[a-z0-9]+(-[a-z0-9]+)*$/.test(ref.name), `name ${ref.name}`);
    check(`${REFERENCE}: repository`, typeof ref.repository === 'string' && /^https:\/\/github\.com\/[A-Za-z0-9-]+\/shortstop$/.test(ref.repository), `repository ${ref.repository}`);
    check(`${REFERENCE}: homepage`, ref.homepage === 'https://shortstop.sh', `homepage ${ref.homepage}`);
    check(`${REFERENCE}: license`, ref.license === pkg.license, `${ref.license} against package.json ${pkg.license}`);
    for (const m of MANIFESTS) {
      const v = json.get(m);
      if (!v) continue;
      for (const field of CORE) {
        if (PLUGIN_MANIFESTS.includes(m) && !(field in v)) { check(`${m}: has ${field}`, false, 'missing core field'); continue; }
        if (field in v) check(`${m}: ${field} agrees`, same(v[field], ref[field]), `${JSON.stringify(v[field])} against ${JSON.stringify(ref[field])}`);
      }
    }
  }

  // 4. Each MCP file has the shape its host reads. The Agent Plugins 1.0.0 schemas allow no key beyond their own
  // (additionalProperties: false in plugin.schema.json and mcp.schema.json).
  if (ref) {
    const extra = Object.keys(ref).filter((k) => !AP_PLUGIN_KEYS.includes(k));
    const author = Object.keys(ref.author ?? {}).filter((k) => !['name', 'email', 'url'].includes(k));
    check(`${REFERENCE}: only Agent Plugins keys`, extra.length === 0 && author.length === 0, `not in the schema: ${[...extra, ...author.map((k) => `author.${k}`)].join(', ')}`);
  }
  const mcp = json.get(`${PLUGIN}/mcp.json`);
  if (mcp) {
    check(`${PLUGIN}/mcp.json: Agent Plugins schema`, mcp.$schema === 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json', `$schema is ${mcp.$schema}`);
    check(`${PLUGIN}/mcp.json: streamable-http`, mcp.mcpServers?.shortstop?.type === 'streamable-http', 'mcpServers.shortstop.type must be streamable-http');
    const extra = [...Object.keys(mcp).filter((k) => !['$schema', 'mcpServers'].includes(k)),
      ...Object.values(mcp.mcpServers ?? {}).flatMap((e) => Object.keys(e ?? {}).filter((k) => !['type', 'url'].includes(k)))];
    check(`${PLUGIN}/mcp.json: only Agent Plugins keys`, extra.length === 0, `not in the schema: ${extra.join(', ')}`);
  }
  check(`${PLUGIN}/.mcp.json: http`, json.get(`${PLUGIN}/.mcp.json`)?.mcpServers?.shortstop?.type === 'http', 'mcpServers.shortstop.type must be http');
  check(`${PLUGIN}/mcp_config.json: serverUrl`, json.get(`${PLUGIN}/mcp_config.json`)?.mcpServers?.shortstop?.serverUrl === MCP_URL, 'mcpServers.shortstop.serverUrl must be the address');
  const ag = json.get(`${PLUGIN}/.antigravity-plugin/plugin.json`);
  if (ag) check(`${PLUGIN}/.antigravity-plugin/plugin.json: logo exists`, typeof ag.logo === 'string' && existsSync(join(abs(PLUGIN), ag.logo)), `logo ${ag.logo} not found`);
  const gem = json.get('gemini-extension.json');
  if (gem) {
    const s = gem.mcpServers?.shortstop ?? {};
    check('gemini-extension.json: name is the folder name shortstop', gem.name === 'shortstop', `name ${gem.name}`);
    check('gemini-extension.json: httpUrl (streamable HTTP), not url (SSE)', s.httpUrl === MCP_URL && !('url' in s), 'mcpServers.shortstop needs httpUrl and no url');
    check('gemini-extension.json: context file exists', typeof gem.contextFileName === 'string' && existsSync(abs(gem.contextFileName)), `${gem.contextFileName} not found`);
  }

  // 5. The marketplaces name the plugin and point at its folder.
  const cm = json.get('.claude-plugin/marketplace.json');
  if (cm) {
    check('.claude-plugin/marketplace.json: name and owner', cm.name === 'shortstop' && typeof cm.owner?.name === 'string', 'needs name shortstop and owner.name');
    for (const p of cm.plugins ?? []) {
      const dir = typeof p.source === 'string' && p.source.startsWith('./') ? join(root, p.source) : null;
      const man = dir && existsSync(join(dir, '.claude-plugin/plugin.json')) ? JSON.parse(readFileSync(join(dir, '.claude-plugin/plugin.json'), 'utf8')) : null;
      check(`.claude-plugin/marketplace.json: ${p.name} resolves`, man && man.name === p.name && p.name === ref?.name, `source ${p.source} has no .claude-plugin/plugin.json named ${p.name}`);
    }
    check('.claude-plugin/marketplace.json: lists the plugin', (cm.plugins ?? []).length === 1, 'expected one plugin');
  }
  const am = json.get('.agents/plugins/marketplace.json');
  if (am) {
    for (const p of am.plugins ?? []) {
      const dir = p.source?.source === 'local' && typeof p.source.path === 'string' ? join(root, p.source.path) : null;
      check(`.agents/plugins/marketplace.json: ${p.name} resolves`, dir && existsSync(join(dir, 'plugin.json')) && p.name === ref?.name, `source ${JSON.stringify(p.source)} has no plugin.json`);
    }
    check('.agents/plugins/marketplace.json: lists the plugin', (am.plugins ?? []).length === 1, 'expected one plugin');
  }

  // 6. The MCP Registry entry (schema 2025-12-11).
  const reg = json.get('packages/mcp-registry/server.json');
  if (reg) {
    check('server.json: schema', reg.$schema === 'https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json', `$schema is ${reg.$schema}`);
    check('server.json: name in the sh.shortstop/ namespace', typeof reg.name === 'string' && /^[a-zA-Z0-9.-]+\/[a-zA-Z0-9._-]+$/.test(reg.name) && reg.name.startsWith('sh.shortstop/'), `name ${reg.name}`);
    check('server.json: version equals package.json', reg.version === pkg.version, `${reg.version} against ${pkg.version}`);
    check('server.json: description at most 100 characters', typeof reg.description === 'string' && reg.description.length > 0 && reg.description.length <= 100, `${reg.description?.length} characters`);
    check('server.json: title at most 100 characters', reg.title === undefined || (typeof reg.title === 'string' && reg.title.length <= 100), 'title too long');
    check('server.json: repository', reg.repository?.url === ref?.repository && reg.repository?.source === 'github', `repository ${JSON.stringify(reg.repository)}`);
    check('server.json: websiteUrl', reg.websiteUrl === ref?.homepage, `websiteUrl ${reg.websiteUrl}`);
    check('server.json: one streamable-http remote', Array.isArray(reg.remotes) && reg.remotes.length > 0 && reg.remotes.every((r) => r.type === 'streamable-http' && r.url === MCP_URL), `remotes ${JSON.stringify(reg.remotes)}`);
  }

  // 7. Skills: frontmatter with name, description and license only; the name is the folder's; only the server's tools.
  const skillsDir = abs(`${PLUGIN}/skills`);
  const skills = existsSync(skillsDir) ? readdirSync(skillsDir).filter((d) => lstatSync(join(skillsDir, d)).isDirectory()) : [];
  check('skills present', skills.length >= 2, `${skills.length} skills`);
  for (const dir of skills) {
    const file = `${PLUGIN}/skills/${dir}/SKILL.md`;
    if (!check(`${file}: exists`, existsSync(abs(file)), 'missing')) continue;
    const { meta, body, error } = frontmatter(read(file));
    if (!check(`${file}: frontmatter parses`, !error, error)) continue;
    const keys = Object.keys(meta);
    check(`${file}: only name, description, license`, keys.every((k) => SKILL_KEYS.includes(k)) && 'name' in meta && 'description' in meta, `keys ${keys.join(', ')}`);
    check(`${file}: name equals its folder`, meta.name === dir, `name ${meta.name}`);
    check(`${file}: name form`, /^[a-z0-9]+(-[a-z0-9]+)*$/.test(meta.name ?? '') && (meta.name ?? '').length <= 64, `name ${meta.name}`);
    check(`${file}: no claude or anthropic`, !/claude|anthropic/i.test(`${meta.name} ${meta.description}`), 'reserved word in name or description');
    check(`${file}: description 1 to 1,024 characters, no tags`, (meta.description ?? '').length > 0 && meta.description.length <= 1024 && !/[<>]/.test(meta.description), `${(meta.description ?? '').length} characters`);
    check(`${file}: body under 500 lines`, body.split('\n').length < 500, 'body too long');
    namesOnlyTools(check, file, body, true);
  }

  // 8. Context file and README name every tool and no other.
  for (const f of ['GEMINI.md', `${PLUGIN}/README.md`]) {
    if (!check(`${f}: exists`, existsSync(abs(f)), 'missing')) continue;
    const text = read(f);
    const missing = TOOL_NAMES.filter((t) => !text.includes(t));
    check(`${f}: names every tool`, missing.length === 0, `missing ${missing.join(', ')}`);
    namesOnlyTools(check, f, text, false);
  }
  if (existsSync(abs(`${PLUGIN}/README.md`))) {
    const words = read(`${PLUGIN}/README.md`).replace(/```[\s\S]*?```/g, ' ').split(/\s+/).filter((w) => /[A-Za-z]/.test(w)).length;
    check(`${PLUGIN}/README.md: at least 40 words outside code`, words >= 40, `${words} words`);
  }

  // 9. The plugin folder: a copied LICENSE, an icon and a logo, nothing a directory refuses or holds for review.
  const lic = abs(`${PLUGIN}/LICENSE`);
  check(`${PLUGIN}/LICENSE: a copy of the repository's`, existsSync(lic) && !lstatSync(lic).isSymbolicLink() && existsSync(abs('LICENSE')) && readFileSync(lic).equals(readFileSync(abs('LICENSE'))), 'missing, a link, or not the same text');
  const tree = walk(abs('plugins'));
  check('plugins/: no symlink', tree.links.length === 0, tree.links.map((p) => relative(root, p)).join(', '));
  check('plugins/: no .DS_Store', !tree.files.some((p) => basename(p) === '.DS_Store'), 'a .DS_Store is there');
  check('plugins/: no submodule or .git', !tree.all.some((p) => basename(p) === '.git' || basename(p) === '.gitmodules'), 'a .git entry is there');
  check(`${PLUGIN}: no top-level bin/`, !existsSync(abs(`${PLUGIN}/bin`)), 'bin/ stops claude.ai installs');
  check(`${PLUGIN}: at most 512 files`, tree.files.length <= 512, `${tree.files.length} files`);
  for (const f of tree.files) {
    const rel = relative(root, f);
    const ext = f.slice(f.lastIndexOf('.')).toLowerCase();
    const buf = readFileSync(f);
    const binary = buf.subarray(0, 8192).includes(0);
    if (ext in IMAGE) {
      const magic = IMAGE[ext];
      check(`${rel}: is the format its name says`, !magic || magic.every((b, i) => buf[i] === b), 'magic bytes do not match');
    } else {
      check(`${rel}: text under 256 KiB`, !binary && buf.length <= 262144, binary ? 'binary file that is not an image or a font' : `${buf.length} bytes`);
    }
  }
  const icon = abs(`${PLUGIN}/assets/icon.png`);
  if (check(`${PLUGIN}/assets/icon.png: exists`, existsSync(icon), 'missing')) {
    const b = readFileSync(icon);
    const png = b.length > 24 && b.subarray(12, 16).toString('latin1') === 'IHDR';
    check(`${PLUGIN}/assets/icon.png: 512x512 PNG`, png && b.readUInt32BE(16) === 512 && b.readUInt32BE(20) === 512, png ? `${b.readUInt32BE(16)}x${b.readUInt32BE(20)}` : 'not a PNG');
  }
  const logo = abs(`${PLUGIN}/assets/logo.svg`);
  if (check(`${PLUGIN}/assets/logo.svg: exists`, existsSync(logo), 'missing')) {
    const svg = readFileSync(logo, 'utf8');
    const vb = /viewBox="\s*0\s+0\s+([\d.]+)\s+([\d.]+)\s*"/.exec(svg);
    check(`${PLUGIN}/assets/logo.svg: square`, vb && vb[1] === vb[2], vb ? `viewBox ${vb[1]}x${vb[2]}` : 'no viewBox');
    check(`${PLUGIN}/assets/logo.svg: no script or outside reference`, !/<script|\bon[a-z]+\s*=|href\s*=\s*"(?!#)/i.test(svg), 'script, handler or outside href');
  }

  // 10. docs/install.md: every link decodes to the right config, every snippet names exactly the one address.
  if (check('docs/install.md: exists', existsSync(abs('docs/install.md')), 'missing')) {
    const doc = read('docs/install.md');
    checkDoc(check, doc);
  }

  // 11. No placeholder owner is left anywhere in the packages.
  for (const f of [...json.keys(), 'GEMINI.md', 'docs/install.md', `${PLUGIN}/README.md`, ...skills.map((d) => `${PLUGIN}/skills/${d}/SKILL.md`)]) {
    if (existsSync(abs(f)) && /\bOWNER\b|<owner>/.test(read(f))) check(`${f}: no OWNER placeholder`, false, 'OWNER placeholder left in');
  }
  return results;
}

function checkServerEntry(check, where, entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) { check(`server entry: ${where}`, false, 'not an object'); return; }
  const urls = URL_KEYS.filter((k) => k in entry);
  check(`server entry names the address: ${where}`, urls.length > 0 && urls.every((k) => entry[k] === MCP_URL), `${urls.map((k) => `${k}=${entry[k]}`).join(' ') || 'no url'}`);
  const bad = [];
  (function scan(v, trail) {
    if (Array.isArray(v)) v.forEach((x, i) => scan(x, `${trail}[${i}]`));
    else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) {
      if (SECRET_KEY.test(k)) bad.push(`${trail}.${k}`);
      if (k === 'auth' && !(x && typeof x === 'object' && x.type === 'none' && Object.keys(x).length === 1)) bad.push(`${trail}.auth`);
      scan(x, `${trail}.${k}`);
    } else if (typeof v === 'string' && /^\s*bearer\s|authorization\s*:/i.test(v)) bad.push(trail);
  })(entry, '');
  check(`server entry holds no header, env or token: ${where}`, bad.length === 0, `carries ${bad.join(', ')}`);
}

function checkDoc(check, doc) {
  const found = new Set();
  for (const m of doc.matchAll(LINK_FIND)) {
    const raw = m[0].replace(/[.,;:]+$/, '');
    const link = LINKS.find((l) => l.re.test(raw));
    if (!link) { check(`docs/install.md: link ${raw.slice(0, 60)}`, false, 'an install link of no known kind'); continue; }
    let ok = false, why = 'decodes to the wrong config';
    try { ok = link.ok(new URL(raw), raw); } catch (e) { why = `does not decode: ${e.message}`; }
    check(`docs/install.md: ${link.kind} link decodes to the server`, ok, `${why}: ${raw.slice(0, 80)}`);
    found.add(link.kind);
  }
  for (const l of LINKS) check(`docs/install.md: has the ${l.kind} link`, found.has(l.kind), 'missing');
  // Every plain mention of the endpoint is the exact address: https, no www, no trailing slash, no other path.
  for (const m of doc.matchAll(/[A-Za-z][A-Za-z0-9+.-]*:\/\/(?:www\.)?shortstop\.sh\/mcp[^\s`"'<>)\],]*|(?<![\/\w.])(?:www\.)?shortstop\.sh\/mcp[^\s`"'<>)\],]*/g)) {
    const raw = m[0].replace(/[.;:]+$/, '');
    check(`docs/install.md: endpoint written exactly`, raw === MCP_URL, `"${raw}"`);
  }
  for (const m of doc.matchAll(/https?%3A%2F%2F(?:www\.)?shortstop\.sh%2Fmcp(?:%2F[^&\s`"')\]]*|[A-Za-z0-9_.-]+)?/gi)) {
    check('docs/install.md: encoded endpoint exact', m[0] === 'https%3A%2F%2Fshortstop.sh%2Fmcp', `"${m[0]}"`);
  }
  // JSON snippets parse, and their server entries pass the same rules as the packages'.
  let n = 0;
  for (const m of doc.matchAll(/```json\n([\s\S]*?)```/g)) {
    n++;
    let value;
    try { value = JSON.parse(m[1]); } catch (e) { check(`docs/install.md: JSON snippet ${n} parses`, false, e.message); continue; }
    check(`docs/install.md: JSON snippet ${n} parses`, true);
    for (const { path: where, entry } of serverEntries(value)) checkServerEntry(check, `docs/install.md snippet ${n} ${where}`, entry);
  }
  check('docs/install.md: has JSON snippets', n >= 5, `${n} JSON snippets`);
  check('docs/install.md: no Authorization header for the server', !/authorization_token|Authorization:\s*Bearer/i.test(doc), 'a token or Authorization value is there');
}

// Words that look like tool names (snake_case) must be one of the tools or their fields; with ticks, so must every word
// quoted in backticks.
function namesOnlyTools(check, file, text, ticks) {
  const known = new Set([...TOOL_NAMES, ...TOOL_FIELDS]);
  const plain = text.replace(/https?:\/\/\S+/g, ' ');
  const odd = new Set([...plain.matchAll(/\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/g)].map((m) => m[0]).filter((w) => !known.has(w)));
  if (ticks) for (const m of text.matchAll(/`([^`\n]+)`/g)) if (!known.has(m[1])) odd.add(m[1]);
  check(`${file}: names only the server's tools`, odd.size === 0, `unknown ${[...odd].join(', ')}`);
  if (ticks) check(`${file}: names a tool`, TOOL_NAMES.some((t) => text.includes(t)), 'no tool named');
}

function frontmatter(text) {
  const lines = text.split('\n');
  if (lines[0] !== '---') return { meta: {}, body: text, error: 'does not start with ---' };
  const end = lines.indexOf('---', 1);
  if (end < 0) return { meta: {}, body: text, error: 'no closing ---' };
  const meta = {};
  for (const line of lines.slice(1, end)) {
    if (!line.trim()) continue;
    const m = /^([A-Za-z][\w-]*):\s?(.*)$/.exec(line);
    if (!m) return { meta, body: '', error: `not a key: value line: ${line.slice(0, 40)}` };
    let v = m[2].trim();
    if (/^["'].*["']$/.test(v)) v = v.slice(1, -1);
    if (m[1] in meta) return { meta, body: '', error: `${m[1]} twice` };
    meta[m[1]] = v;
  }
  return { meta, body: lines.slice(end + 1).join('\n'), error: '' };
}

// Server entries: each value of an mcpServers-like map or list, each element of remotes, and any object holding a
// server URL key whose value names the endpoint.
function serverEntries(value) {
  const out = [];
  (function walk(v, trail, parentKey) {
    if (Array.isArray(v)) { v.forEach((x, i) => (SERVER_LISTS.has(parentKey) ? out.push({ path: `${trail}[${i}]`, entry: x }) : walk(x, `${trail}[${i}]`, ''))); return; }
    if (!v || typeof v !== 'object') return;
    if (!SERVER_LISTS.has(parentKey) && URL_KEYS.some((k) => k !== 'url' && k in v)) { out.push({ path: trail || '.', entry: v }); return; }
    if (!SERVER_LISTS.has(parentKey) && typeof v.url === 'string' && /\/mcp\b/.test(v.url)) { out.push({ path: trail || '.', entry: v }); return; }
    for (const [k, x] of Object.entries(v)) {
      if (SERVER_LISTS.has(k) && x && typeof x === 'object' && !Array.isArray(x)) for (const [name, e] of Object.entries(x)) out.push({ path: `${trail}.${k}.${name}`, entry: e });
      else walk(x, `${trail}.${k}`, k);
    }
  })(value, '', '');
  return out;
}

function stringsIn(v, out = []) {
  if (typeof v === 'string') out.push(v);
  else if (Array.isArray(v)) v.forEach((x) => stringsIn(x, out));
  else if (v && typeof v === 'object') Object.values(v).forEach((x) => stringsIn(x, out));
  return out;
}

function jsonFiles(root) {
  const out = [];
  for (const top of JSON_ROOTS) {
    const p = join(root, top);
    if (!existsSync(p)) continue;
    if (top.endsWith('.json')) { out.push(top); continue; }
    for (const f of walk(p).files) if (f.endsWith('.json')) out.push(relative(root, f));
  }
  return out.sort();
}

function walk(dir) {
  const res = { files: [], links: [], all: [] };
  if (!existsSync(dir)) return res;
  (function go(d) {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      const st = lstatSync(p);
      res.all.push(p);
      if (st.isSymbolicLink()) res.links.push(p);
      else if (st.isDirectory()) go(p);
      else if (st.isFile()) res.files.push(p);
    }
  })(dir);
  return res;
}

// Ask a running server for its tools over the legacy flow, which every client of it may use, and compare.
export async function checkServer(base, fetchImpl = fetch) {
  const results = [];
  const check = (name, ok, detail = '') => results.push({ name, ok: !!ok, detail: ok ? '' : detail });
  const url = base.replace(/\/+$/, '') + '/mcp';
  const call = async (id, method, params, version) => {
    const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
    if (version) headers['mcp-protocol-version'] = version;
    const r = await fetchImpl(url, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id, method, params }) });
    return { status: r.status, body: await r.json() };
  };
  try {
    const init = await call(1, 'initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'check-packages', version: '0' } });
    check('server: initialize', init.status === 200 && init.body?.result?.serverInfo?.name === 'shortstop', `status ${init.status}, ${JSON.stringify(init.body).slice(0, 160)}`);
    const list = await call(2, 'tools/list', {}, init.body?.result?.protocolVersion ?? '2025-11-25');
    const names = (list.body?.result?.tools ?? []).map((t) => t.name);
    check('server: tools/list names every tool in order', same(names, TOOL_NAMES), `server has ${names.join(', ') || 'no tools'}`);
  } catch (e) {
    check('server: answers', false, `${url}: ${e.message}`);
  }
  return results;
}

async function main(argv) {
  const at = (flag) => { const i = argv.indexOf(flag); return i >= 0 ? argv[i + 1] : undefined; };
  const root = resolve(at('--root') ?? join(dirname(fileURLToPath(import.meta.url)), '..'));
  const results = checkPackages(root);
  const server = at('--server');
  if (server) results.push(...await checkServer(server));
  for (const r of results) console.log(r.ok ? `ok    ${r.name}` : `FAIL  ${r.name}: ${r.detail}`);
  const failed = results.filter((r) => !r.ok).length;
  console.log(`check-packages: ${results.length} checks, ${failed} failed${server ? '' : ' (the server itself not asked: add --server <base>)'}`);
  return failed ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main(process.argv.slice(2)).then((code) => process.exit(code), (e) => { console.error(e); process.exit(1); });
}
