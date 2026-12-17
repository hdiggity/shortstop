// A small JSON Schema checker for the dialect the MCP server uses, for every package's tests. It is written apart
// from readArgs in worker/src/mcp/answer.ts on purpose: a test oracle that shared the code under test would share
// its mistakes. It checks what goes over the wire (the value after a JSON round trip, so an undefined field is
// absent and NaN is null), and it throws on a keyword it does not know, so a schema it cannot judge never passes.
//
//   schemaErrors(value, schema)    every place the value breaks the schema; [] when it conforms
//   conforms(value, schema)        true when it conforms
//   assertSchema(value, schema)    throws an AssertionError listing every break
//   dialectErrors(inputSchema)     every way an inputSchema leaves the small input dialect of PLAN A3

import { AssertionError } from 'node:assert';

export type Schema = { [key: string]: unknown };

const ANNOTATIONS = new Set(['description', 'title', 'default', 'examples', 'format', '$schema', '$id', '$comment', 'readOnly', 'writeOnly', 'deprecated']);
const KEYWORDS = new Set(['type', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'const', 'pattern',
  'minLength', 'maxLength', 'minimum', 'maximum', 'minItems', 'maxItems', ...ANNOTATIONS]);
const TYPES = new Set(['string', 'integer', 'number', 'boolean', 'array', 'object', 'null']);

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function typeOf(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number';
  return typeof value;
}

function hasType(value: unknown, type: string): boolean {
  const actual = typeOf(value);
  return actual === type || (type === 'number' && actual === 'integer');
}

/** JSON's equality, for enum and const. */
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

function walk(value: unknown, schema: unknown, at: string, out: string[]): void {
  if (schema === true || schema === undefined) return;
  if (schema === false) { out.push(`${at}: nothing is allowed here`); return; }
  if (!isObject(schema)) throw new Error(`schema-check: the schema at ${at} is not an object`);
  for (const key of Object.keys(schema)) {
    if (!KEYWORDS.has(key)) throw new Error(`schema-check: unsupported keyword "${key}" at ${at}`);
  }

  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    for (const t of types) if (typeof t !== 'string' || !TYPES.has(t)) throw new Error(`schema-check: unknown type ${JSON.stringify(t)} at ${at}`);
    if (!types.some((t) => hasType(value, t as string))) {
      out.push(`${at}: expected ${types.join(' or ')}, got ${typeOf(value)}`);
      return; // the other keywords say nothing useful about a value of the wrong type
    }
  }
  if (Array.isArray(schema.enum) && !schema.enum.some((option) => same(option, value))) {
    out.push(`${at}: ${JSON.stringify(value)} is not one of ${JSON.stringify(schema.enum)}`);
  }
  if ('const' in schema && !same(schema.const, value)) out.push(`${at}: expected ${JSON.stringify(schema.const)}`);

  if (typeof value === 'string') {
    const length = [...value].length; // JSON Schema counts code points
    if (typeof schema.minLength === 'number' && length < schema.minLength) out.push(`${at}: ${length} characters, fewer than ${schema.minLength}`);
    if (typeof schema.maxLength === 'number' && length > schema.maxLength) out.push(`${at}: ${length} characters, more than ${schema.maxLength}`);
    if (typeof schema.pattern === 'string' && !new RegExp(schema.pattern, 'u').test(value)) out.push(`${at}: does not match ${schema.pattern}`);
  }
  if (typeof value === 'number') {
    if (typeof schema.minimum === 'number' && value < schema.minimum) out.push(`${at}: ${value} is below ${schema.minimum}`);
    if (typeof schema.maximum === 'number' && value > schema.maximum) out.push(`${at}: ${value} is above ${schema.maximum}`);
  }
  if (Array.isArray(value)) {
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) out.push(`${at}: ${value.length} items, fewer than ${schema.minItems}`);
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) out.push(`${at}: ${value.length} items, more than ${schema.maxItems}`);
    if (schema.items !== undefined) value.forEach((item, i) => walk(item, schema.items, `${at}[${i}]`, out));
  }
  if (isObject(value)) {
    const props = isObject(schema.properties) ? schema.properties : {};
    if (Array.isArray(schema.required)) {
      for (const name of schema.required) if (!Object.hasOwn(value, name as string)) out.push(`${at}: missing required "${name}"`);
    }
    for (const [name, inner] of Object.entries(value)) {
      const where = /^[A-Za-z_$][\w$]*$/.test(name) ? `${at}.${name}` : `${at}[${JSON.stringify(name)}]`;
      if (Object.hasOwn(props, name)) walk(inner, props[name], where, out);
      else if (schema.additionalProperties === false) out.push(`${where}: not allowed (additionalProperties is false)`);
      else if (isObject(schema.additionalProperties)) walk(inner, schema.additionalProperties, where, out);
    }
  }
}

/** Every place `value`, as JSON would carry it, breaks `schema`; [] when it conforms. */
export function schemaErrors(value: unknown, schema: Schema): string[] {
  const wire = value === undefined ? undefined : JSON.parse(JSON.stringify(value));
  const out: string[] = [];
  if (wire === undefined) out.push('$: no value');
  else walk(wire, schema, '$', out);
  return out;
}

/** True when `value` conforms to `schema`. */
export function conforms(value: unknown, schema: Schema): boolean {
  return schemaErrors(value, schema).length === 0;
}

/** Throws an AssertionError listing every break, with `what` naming the value in the message. */
export function assertSchema(value: unknown, schema: Schema, what = 'value'): void {
  const errors = schemaErrors(value, schema);
  if (errors.length) {
    throw new AssertionError({ message: `${what} does not fit its schema:\n  ${errors.join('\n  ')}`, actual: value, expected: schema, operator: 'assertSchema' });
  }
}

// ---- The input dialect (PLAN A3) ----

const INPUT_KEYS: Record<string, Set<string>> = {
  string: new Set(['type', 'description', 'enum', 'pattern', 'minLength', 'maxLength']),
  integer: new Set(['type', 'description', 'minimum', 'maximum']),
  boolean: new Set(['type', 'description']),
  array: new Set(['type', 'description', 'items', 'maxItems', 'minItems']),
  object: new Set(['type', 'description', 'properties', 'required', 'additionalProperties']),
};

/**
 * Every way a tool's inputSchema leaves the dialect: an object with additionalProperties false; each property a
 * scalar, a list of strings, a bounded closed object, or a bounded list of closed objects, each named argument
 * with a description; no unions, oneOf or $ref; required names that exist. Nested values remain bounded.
 */
export function dialectErrors(schema: Schema): string[] {
  const out: string[] = [];
  function objectInput(inner: Schema, at: string, depth: number): void {
    if (depth > 4) { out.push(`${at}: at most four nested object levels`); return; }
    if (inner.type !== 'object') out.push(`${at}: type must be "object"`);
    if (inner.additionalProperties !== false) out.push(`${at}: additionalProperties must be false`);
    for (const key of Object.keys(inner)) {
      if (!['type', 'properties', 'required', 'additionalProperties', ...(depth ? ['description'] : [])].includes(key)) out.push(`${at}: keyword "${key}" is outside the dialect`);
    }
    const props = isObject(inner.properties) ? inner.properties : {};
    if (!isObject(inner.properties)) out.push(`${at}: properties must be an object`);
    if (Object.keys(props).length > 64) out.push(`${at}: at most 64 declared properties`);
    for (const [name, prop] of Object.entries(props)) {
      const where = `${at}.properties.${name}`;
      if (!isObject(prop)) { out.push(`${where}: not a schema`); continue; }
      const allowed = typeof prop.type === 'string' ? INPUT_KEYS[prop.type] : undefined;
      if (!allowed) { out.push(`${where}: type must be one of string, integer, boolean, array, object`); continue; }
      if (typeof prop.description !== 'string' || !prop.description.trim()) out.push(`${where}: needs a description`);
      if (prop.type === 'object') { objectInput(prop, where, depth + 1); continue; }
      for (const key of Object.keys(prop)) if (!allowed.has(key)) out.push(`${where}: keyword "${key}" is outside the dialect for ${prop.type}`);
      if (prop.enum !== undefined && (!Array.isArray(prop.enum) || !prop.enum.length || !prop.enum.every((v) => typeof v === 'string'))) out.push(`${where}: enum must be a list of strings`);
      if (prop.pattern !== undefined) {
        try { new RegExp(String(prop.pattern), 'u'); } catch { out.push(`${where}: pattern does not compile`); }
      }
      if (depth && prop.type === 'string' && !(Number.isSafeInteger(prop.maxLength) && (prop.maxLength as number) >= 0) && !Array.isArray(prop.enum)) out.push(`${where}: nested strings need maxLength or enum`);
      if (depth && prop.type === 'integer' && (!Number.isSafeInteger(prop.minimum) || !Number.isSafeInteger(prop.maximum))) out.push(`${where}: nested integers need minimum and maximum`);
      if (prop.type === 'array') {
        const items = prop.items;
        const objectItems = isObject(items) && items.type === 'object';
        if ((objectItems || depth > 0) && !(Number.isSafeInteger(prop.maxItems) && (prop.maxItems as number) >= 0 && (prop.maxItems as number) <= 128)) out.push(`${where}: nested or object arrays need maxItems from 0 to 128`);
        if (objectItems) objectInput(items, `${where}.items`, depth + 1);
        else if (!isObject(items) || items.type !== 'string' || Object.keys(items).some((k) => !INPUT_KEYS.string.has(k))) out.push(`${where}: items must be a string schema or a closed object schema`);
        else if (depth && !(Number.isSafeInteger(items.maxLength) && (items.maxLength as number) >= 0) && !Array.isArray(items.enum)) out.push(`${where}.items: nested strings need maxLength or enum`);
      }
    }
    if (inner.required !== undefined) {
      if (!Array.isArray(inner.required)) out.push(`${at}: required must be a list`);
      else for (const name of inner.required) if (typeof name !== 'string' || !Object.hasOwn(props, name)) out.push(`${at}: required names "${String(name)}", which is not a property`);
    }
  }
  objectInput(schema, '$', 0);
  return out;
}
