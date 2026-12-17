# Install Shortstop

Shortstop is one MCP server at `https://shortstop.sh/mcp`, and every app below connects to that same address. Write
it exactly so, with no `www` and no trailing slash: apps that draw MCP App views tie them to the exact address, and
another spelling of it is another origin.

It has thirteen tools. Eight answer sports questions: `ask_sports`, `list_games`, `get_game`, `get_plays`,
`show_game`, `find_sports_sources`, `read_sports_source` and `get_odds`. When connected, these can also learn from a
relayed user turn and remember recent focus. Five work with a profile: `get_profile`, `set_profile`, `link_profile`,
`delete_profile` and `observe_user_turn`. What each answers is in
[plugins/shortstop/README.md](../plugins/shortstop/README.md).

Sign-in is optional for sports answers; the five profile tools need the app connected. Where an app asks how to sign
in, choose OAuth with sign-in when needed. Connecting creates a profile with learning enabled, without an account
form or password. No app needs a key or token pasted into its settings. An app configured with no sign-in keeps
sports tools and has no personal memory; programs can use a profile key over HTTP. Everything kept, its controls
and retention:
[shortstop.sh/privacy](https://shortstop.sh/privacy).

Apps move their settings pages from time to time; if a step below has moved, the address is all any of them needs.

- [Claude](#claude): claude.ai, Desktop, iOS, Android and Cowork
- [ChatGPT](#chatgpt) and OpenAI's APIs
- [Claude Code](#claude-code) and its plugin
- [VS Code and GitHub Copilot](#vs-code-and-github-copilot)
- [Grok Build](#grok-build-formerly-cursor), formerly Cursor
- [Codex](#codex) and ChatGPT plugins
- [Gemini CLI](#gemini-cli)
- [The MCP Registry](#the-mcp-registry)
- [Other editors and agents](#other-editors-and-agents)
- [APIs and SDKs](#apis-and-sdks)
- [Antigravity](#antigravity)
- [Skills on their own](#skills-on-their-own)
- [Not packaged](#not-packaged)


### Forwarding turns and continuing across apps

For a connected profile to learn each turn, the host must send only the current original user message as
`user_input`, together with an opaque stable logical `turn_id`. All eight sports tools accept these fields;
`ask_sports` uses its question when `user_input` is omitted. Reuse one id across multiple tools and retries on that
turn; do not use an RPC id or question hash. When no sports read is needed, call `observe_user_turn` once. Its optional
inferences must cite evidence in the original user input that identifies the canonical entity or fixed content-topic
concept, never assistant or source text. Arbitrary substrings and ambiguous everyday team aliases without sports
context are insufficient. Retry deduplication lasts only while the app-scoped hash remains in the latest 96 entries.
Shortstop cannot learn turns the host does not forward. See [the client contract](profiles.md#client-delivery) for field bounds.

Learned interests stay separate from chosen favourites. Give a brief actual profile summary when relevant or asked;
do not interrupt each inference with a “remember this?” prompt. Explicit favourite/settings changes, linking,
learning controls and deletion still follow the person's instruction or confirmation. Recent context is shared only
between connections explicitly linked to the same profile. A follow-up such as “and then what?” can read fresh plays
after the saved sequence. Topic-only turns retain canonical references without inventing source facts or read times;
automatic continuation remains game/odds-only. It expires after 24 hours. A lookup validates source deadlines and
cache policy, reusing valid copies when allowed. Source publication lag can still be unknown. For key-authenticated HTTP clients, observe with `POST /api/profile/observe`
separately; sports `GET` and `HEAD` routes remain read-only.

## Claude

claude.ai, Claude Desktop, the iOS and Android apps and Cowork take Shortstop as a custom connector, on any plan (a
Free plan holds one custom connector).

[Add Shortstop to Claude](https://claude.ai/customize/connectors?modal=add-custom-connector&connectorName=Shortstop&connectorUrl=https%3A%2F%2Fshortstop.sh%2Fmcp):
the link fills in the form, and you confirm it. Organization owners add it for everyone with the same link on the
admin page:
[https://claude.ai/admin-settings/connectors?modal=add-custom-connector&connectorName=Shortstop&connectorUrl=https%3A%2F%2Fshortstop.sh%2Fmcp](https://claude.ai/admin-settings/connectors?modal=add-custom-connector&connectorName=Shortstop&connectorUrl=https%3A%2F%2Fshortstop.sh%2Fmcp).

By hand: Customize, Connectors, Add, Add custom connector, paste `https://shortstop.sh/mcp`, Continue. Keep **OAuth**
and **Claude's OAuth client (CIMD)**. Under **Other options**, open the three-dot menu and turn on **Sign in when needed**,
then Add ([Claude's current setup steps](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp)).
Changing the connector's details requires removing and adding it again: a connector added with
**No sign-in** keeps the sports tools but can never connect a profile, and has to be removed and added again.

The first time a connected profile tool is called, Claude shows a Connect card. One click
connects, with no Shortstop page, account or password, and makes an empty profile; the call then runs.

`show_game` draws a live scoreboard and field in the web app, Desktop, the phone apps and Cowork. Until Shortstop is
listed in Claude's directory, Claude marks that view Unverified.

## ChatGPT

ChatGPT takes Shortstop as a custom MCP server: ChatGPT Plugins (`chatgpt.com/plugins`), the plus button, **Add
custom MCP server**, the address `https://shortstop.sh/mcp`, the authentication option that allows both OAuth and none
(**OAuth or no authentication**), accept the risk warning, then **Create as a plugin**. On Business and Enterprise
plans, only admins and the members they allow can create one. With **No authentication** the sports tools work, but
ChatGPT can never connect a profile. The first time a profile tool is called, ChatGPT shows its own prompt to connect.

OpenAI's Responses API takes it as a tool:

```json
{ "type": "mcp", "server_label": "shortstop", "server_url": "https://shortstop.sh/mcp", "require_approval": "never" }
```

The OpenAI Agents SDK:

```ts
import { Agent, hostedMcpTool } from '@openai/agents';
const agent = new Agent({ name: 'Sports', tools: [hostedMcpTool({ serverLabel: 'shortstop', serverUrl: 'https://shortstop.sh/mcp' })] });
```

## Claude Code

The CLI, the IDE extensions and the desktop app:

```sh
claude mcp add --transport http shortstop https://shortstop.sh/mcp
```

Add `--scope user` to have it in every project. A project shares it with a `.mcp.json` at its root:

```json
{ "mcpServers": { "shortstop": { "type": "http", "url": "https://shortstop.sh/mcp" } } }
```

The plugin adds the server and two skills, `live-game` and `sports-lookup`:

```sh
claude plugin marketplace add hdiggity/shortstop && claude plugin install shortstop@shortstop
```

In a session: `/plugin marketplace add hdiggity/shortstop`, then `/plugin install shortstop@shortstop`. A marketplace
like this one does not update itself: `claude plugin update shortstop@shortstop` moves to a new version. claude.ai and
Cowork take the same plugin from Customize, Plugins, Add, with this repository's address as a marketplace.

## VS Code and GitHub Copilot

Open the first link (the second is for VS Code Insiders). VS Code shows the server's details for review before it
installs:

```text
vscode:mcp/install?%7B%22name%22%3A%22shortstop%22%2C%22type%22%3A%22http%22%2C%22url%22%3A%22https%3A%2F%2Fshortstop.sh%2Fmcp%22%7D
vscode-insiders:mcp/install?%7B%22name%22%3A%22shortstop%22%2C%22type%22%3A%22http%22%2C%22url%22%3A%22https%3A%2F%2Fshortstop.sh%2Fmcp%22%7D
```

Or a `.mcp.json` at the workspace root. The Copilot cloud agent takes the same block in the repository's Settings,
Copilot, MCP servers, where `tools` is required:

```json
{ "mcpServers": { "shortstop": { "type": "http", "url": "https://shortstop.sh/mcp", "tools": ["*"] } } }
```

The Copilot CLI:

```sh
copilot mcp add --transport http shortstop https://shortstop.sh/mcp
```

The folder `plugins/shortstop` is also an agent plugin for VS Code and Copilot (its `plugin.json` and `mcp.json`).
VS Code draws the live view inline only.

## Grok Build (formerly Cursor)

Open this link; Grok Build asks before it installs:

```text
cursor://anysphere.cursor-deeplink/mcp/install?name=shortstop&config=eyJ1cmwiOiJodHRwczovL3Nob3J0c3RvcC5zaC9tY3AifQ%3D%3D
```

Or `.cursor/mcp.json` in a project:

```json
{ "mcpServers": { "shortstop": { "url": "https://shortstop.sh/mcp" } } }
```

The plugin folder carries `.cursor-plugin/plugin.json` for its marketplace.

## Codex

The Codex CLI, IDE extension and desktop app share `~/.codex/config.toml`:

```toml
[mcp_servers.shortstop]
url = "https://shortstop.sh/mcp"
```

`codex mcp list` shows it. The plugin, with both skills:

```sh
codex plugin marketplace add hdiggity/shortstop
```

then `/plugins` in the CLI to install it.

## Gemini CLI

The extension adds the server and a `GEMINI.md` that tells the model to answer scores and schedules from the tools:

```sh
gemini extensions install https://github.com/hdiggity/shortstop
```

Or the server alone:

```sh
gemini mcp add --transport http shortstop https://shortstop.sh/mcp
```

## The MCP Registry

Shortstop's entry in the official MCP Registry is [packages/mcp-registry/server.json](../packages/mcp-registry/server.json),
named `sh.shortstop/shortstop`. Apps whose galleries read the registry list it once it is published there.

## Other editors and agents

| App | Setup |
|---|---|
| Windsurf (Devin Desktop), Devin CLI | `.devin/mcp_config.json`: `{ "mcpServers": { "shortstop": { "url": "https://shortstop.sh/mcp", "transport": "http" } } }`, or `devin mcp add` |
| Zed | settings: `{ "context_servers": { "shortstop": { "url": "https://shortstop.sh/mcp" } } }` |
| Goose | the link below (Goose Desktop draws MCP App views, as an experiment) |
| LM Studio | the link below, or `mcp.json`: `{ "mcpServers": { "shortstop": { "url": "https://shortstop.sh/mcp" } } }` |
| Cline | `cline_mcp_settings.json`, under `mcpServers`: `"shortstop": { "type": "streamableHttp", "url": "https://shortstop.sh/mcp" }` |
| Kilo Code | `kilo.jsonc`: `"mcp": { "shortstop": { "type": "remote", "url": "https://shortstop.sh/mcp" } }` |
| opencode | `opencode.json`: an entry with `"type": "remote"` and `"url": "https://shortstop.sh/mcp"`, or `opencode mcp add` |
| Amp | `amp mcp add shortstop https://shortstop.sh/mcp`; the skills with `amp skill add` |
| Warp | `.warp/.mcp.json`: `{ "shortstop": { "url": "https://shortstop.sh/mcp" } }` |
| Continue | `.continue/mcpServers/shortstop.yaml`: `type: streamable-http` and `url: https://shortstop.sh/mcp` |
| Factory (Droid) | `.factory/mcp.json`: `"type": "http"` and `"url": "https://shortstop.sh/mcp"`, or `droid mcp add` |
| JetBrains AI Assistant, Junie | `.junie/mcp/mcp.json`: `{ "mcpServers": { "shortstop": { "url": "https://shortstop.sh/mcp" } } }`, no `type` |
| Kiro | `.kiro/settings/mcp.json`, under `mcpServers`: `"shortstop": { "url": "https://shortstop.sh/mcp" }` |
| Replit Agent | the link below |
| Raycast, AnythingLLM, LibreChat, Msty, v0, Lovable, Bolt | the address `https://shortstop.sh/mcp` in the app's MCP form, with no authentication, or OAuth where the form offers it (for the profile tools) |

Goose:

```text
goose://extension?url=https%3A%2F%2Fshortstop.sh%2Fmcp&type=streamable_http&id=shortstop&name=Shortstop&description=Live%20sports%20data%20for%20AI%20agents
```

LM Studio:

```text
lmstudio://add_mcp?name=shortstop&config=eyJ1cmwiOiJodHRwczovL3Nob3J0c3RvcC5zaC9tY3AifQ%3D%3D
```

Replit Agent:

```text
https://replit.com/integrations?mcp=eyJkaXNwbGF5TmFtZSI6IlNob3J0c3RvcCIsImJhc2VVcmwiOiJodHRwczovL3Nob3J0c3RvcC5zaC9tY3AifQ%3D%3D
```

## APIs and SDKs

These call tools only; no API draws the live view.

The Claude Messages API, with the header `anthropic-beta: mcp-client-2025-11-20`, takes these two fields beside the
usual `model`, `max_tokens` and `messages`:

```json
{
  "mcp_servers": [{ "type": "url", "url": "https://shortstop.sh/mcp", "name": "shortstop" }],
  "tools": [{ "type": "mcp_toolset", "mcp_server_name": "shortstop" }]
}
```

The Claude Agent SDK, which refuses MCP tools until `allowedTools` names them:

```ts
import { query } from '@anthropic-ai/claude-agent-sdk';
for await (const message of query({
  prompt: "Who won last night's Rangers game?",
  options: {
    mcpServers: { shortstop: { type: 'http', url: 'https://shortstop.sh/mcp' } },
    allowedTools: ['mcp__shortstop__*'],
  },
})) {
  if (message.type === 'result' && message.subtype === 'success') console.log(message.result);
}
```

OpenAI's Responses API and Agents SDK are under [ChatGPT](#chatgpt).

With no sign-in, an API reaches the eight sports tools, and the profile tools answer that sign-in is needed. A program
that keeps a profile uses the HTTP API with a key, sent only in its own requests and never in a config file shared
with anyone ([docs/profiles.md](profiles.md)).

## Antigravity

```sh
agy mcp add --type http shortstop https://shortstop.sh/mcp
```

Or this block in `~/.gemini/config/mcp_config.json` (every project) or `.agents/mcp_config.json` (one workspace);
Antigravity takes `serverUrl`, not `httpUrl`:

```json
{ "mcpServers": { "shortstop": { "serverUrl": "https://shortstop.sh/mcp" } } }
```

The plugin folder carries `.antigravity-plugin/plugin.json` and `mcp_config.json`: from a checkout of this repository,
`agy plugin install ./plugins/shortstop`.

## Skills on their own

claude.ai takes each skill as a zip, on paid plans with code execution on: Customize, Skills, Add, Upload skill.
From a checkout of this repository, this writes the two zips at its top, outside the plugin folder:

```sh
cd plugins/shortstop/skills && zip -r ../../../live-game.zip live-game/ && zip -r ../../../sports-lookup.zip sports-lookup/
```

A skill uploaded alone still needs the connector ([Claude](#claude)) for the tools it names.

## Not packaged

- A desktop extension (`.mcpb`): it packs a local server only, and Claude's directory no longer takes them. Claude
  Desktop takes the connector instead.
- Roo Code is shut down, and Aider has no MCP.
