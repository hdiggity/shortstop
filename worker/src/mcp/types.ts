// The contracts every part of the MCP server shares: the Worker's bindings as the server sees them, the answer
// every tool returns, a tool and its context, the server's own description, and the source registry as
// scripts/sources.mjs index writes it. Types and three constants only: nothing here runs.

import type { Env } from '../engine.ts';
import type { GameRef } from '../model.ts';

// The engine's Stub.fetch takes one string; the Reader is asked with a POST body, so it gets its own types.
export interface ReaderStub { fetch(input: string, init?: RequestInit): Promise<Response> }
export interface ReaderNamespace { getByName(name: string): ReaderStub }
// The rate-limiting binding as the Worker uses it (claim 19).
export interface RateLimit { limit(options: { key: string }): Promise<{ success: boolean }> }
export interface McpEnv extends Env {
  READER: ReaderNamespace; CALLS?: RateLimit; CALLS_WIDE?: RateLimit; MCP_REGISTRY_AUTH?: string; BOT_SIGNING_JWK?: string;
}
export const GAME_VIEW_URI = 'ui://shortstop/game-v2.html';
export const VIEW_META_KEY = 'shortstop/view';
export const MCP_URL = 'https://shortstop.sh/mcp';

export type JsonSchema = { [key: string]: unknown };
// 'sign-in': the tool needs a connected Shortstop profile (the five profile tools).
export type ErrorCode = 'bad-argument' | 'no-match' | 'not-covered' | 'source-down' | 'busy' | 'refused' | 'sign-in';
export interface SourceCite { id: string; name: string; url: string; tier?: string; read_at?: string }
export interface AnswerLag { basis: 'event-wall' | 'source-stamp' | 'none' | 'cache'; seconds: number | null }
export interface Next { after_s?: number; tool?: string; arguments?: Record<string, unknown>; why: string }
// The contract's own fields. Kept apart from the open Answer type because Omit<> over a type with a string index
// signature keeps only the index signature, which would let a result miss as_of or sources and still compile.
export interface AnswerCore {
  type: 'feed' | 'slate' | 'plays' | 'drawing' | 'sources' | 'read' | 'handoff' | 'error' | 'odds' | 'profile';
  answer: string;               // always equal to content[0].text
  as_of: string;
  stale: boolean;
  lag?: AnswerLag;
  sources: SourceCite[];
  conflicts?: string[];
  next?: Next;
  error?: { code: ErrorCode; message: string; retry_after_s?: number };
}
export type Answer = AnswerCore & { [field: string]: unknown };   // plus the tool's own fields
export interface ToolResult {
  content: [{ type: 'text'; text: string }];
  structuredContent: Answer;
  isError?: true;
  _meta?: Record<string, unknown>;
}
/** Local completion observer. The result stays inside the Worker; analytics project only bounded fields from it. */
export interface ToolUsageCompletion {
  tool: string; started: number; finished: number; status: number; result: ToolResult;
}
// A tool that reads, and one that changes only the caller's own profile (the three profile writes).
export interface ReadAnnotations { title: string; readOnlyHint: true; destructiveHint: false; idempotentHint: true; openWorldHint: boolean }
export interface WriteAnnotations { title: string; readOnlyHint: false; destructiveHint: true; idempotentHint: boolean; openWorldHint: false }
/** Bounded learning writes accompany reads without deleting user data. */
export interface LearningAnnotations { title: string; readOnlyHint: false; destructiveHint: false; idempotentHint: boolean; openWorldHint: boolean }
// How a tool may be called: with no sign-in, or with a token for the profile scope.
export type SecurityScheme = { type: 'noauth' } | { type: 'oauth2'; scopes: string[] };
export interface ToolDef {
  name: string; title: string; description: string;
  inputSchema: JsonSchema; outputSchema: JsonSchema;
  annotations: ReadAnnotations | WriteAnnotations | LearningAnnotations;
  securitySchemes?: readonly SecurityScheme[];   // tools mirror it in _meta.securitySchemes
  _meta?: Record<string, unknown>;
}
export interface ToolContext {
  env: McpEnv; now(): number; registry(): Promise<Registry>;
  admit(tool: string): Promise<boolean>;   // A7's per-client limit; tests pass async () => true
  /** readerTag in limit.ts: the caller the Reader counts a share of its budget for; null or absent, none. */
  client?: string | null;
  /** Called once at the outer response's final validation boundary, never for nested tools or source reads. */
  onUsage?(completion: ToolUsageCompletion): void;
}
export interface Tool { def: ToolDef; run(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> }

export interface ServerInfo { name: string; title: string; version: string; description: string; websiteUrl: string; icons?: Array<{ src: string; mimeType: string; sizes?: string[] }> }
export interface ResourceDef { uri: string; name: string; title: string; description: string; mimeType: string; _meta?: Record<string, unknown> }
export interface ResourceContent { uri: string; mimeType: string; text: string; _meta?: Record<string, unknown> }
export interface McpServer { info: ServerInfo; instructions: string; tools: Tool[]; resources: ResourceDef[]; read(uri: string): ResourceContent | null }

// The registry as site/data/registry.json and site/data/sources.json hold it (written by scripts/sources.mjs index).
export interface RegistryParam { type: 'int' | 'year' | 'date' | 'slug' | 'enum' | 'text'; values?: string[]; format?: string; default?: string | number; example?: string | number; about?: string }
export interface RegistryEndpoint { name: string; url: string; format: string; about: string; cadence_s: number | null; params: Record<string, RegistryParam> }
export interface RegistrySource {
  id: string; category: string; name: string; operator: string; homepage: string; docs: string | null; tier: string; kind: string;
  status: 'verified' | 'needs-key'; sports: string[]; competitions: string[]; data: string[]; auth: string; env: string[];
  basis: 'documented-api' | 'public-page' | 'public-endpoint' | null; limits: unknown; latency_s: number | null;
  crawl_delay_s: number | null; attribution: unknown; endpoints: RegistryEndpoint[];
}
export interface IndexSource {
  id: string; category: string; name: string; operator: string; homepage: string; tier: string; kind: string; status: string;
  sports: string[]; competitions: string[]; data: string[]; auth: string; cost: string; latency_s: number | null;
  robots: string; public_display: string; checked: string | null; basis: string | null; callable: number;
}
export interface Registry {
  built: string; sources: RegistrySource[]; byId: Map<string, RegistrySource>;
  index(): Promise<IndexSource[]>;   // sources.json, fetched on first use (include_unusable), then kept per isolate
}
export type { GameRef };
