import type { LogEntry } from '../types.js';

/**
 * A Processor transforms a log entry before it is formatted. Processors must
 * return (the same or a new) entry. They are useful for enrichment, redaction
 * or normalization.
 */
export type Processor = (entry: LogEntry) => LogEntry;

/**
 * Default processor: returns the entry unchanged.
 */
export const identityProcessor: Processor = (entry) => entry;

type Matcher = (path: (string | number)[]) => boolean;

const redactedErrors = new WeakMap<object, unknown>();

/** Return the redacted representation of an Error, when redaction was applied. */
export function getRedactedError(error: unknown): unknown {
  return error !== null && typeof error === 'object' ? (redactedErrors.get(error) ?? error) : error;
}

/**
 * Compile a redaction spec into a path matcher.
 *
 * - A bare key (no `.` and no `*`), e.g. `"password"`, matches **any** property
 *   named that way at any depth (the historical behavior — convenient for
 *   common secrets).
 * - A dotted spec, e.g. `"user.password"` or `"*.password"`, matches only the
 *   exact path. `*` matches any single key/array index at that position. Numeric
 *   array indices are matched positionally (`"list.0.id"`).
 */
function compileMatcher(spec: string): Matcher {
  if (!spec.includes('.') && !spec.includes('*')) {
    const key = spec.toLowerCase();
    return (p) => {
      if (p.length === 0 || typeof p[p.length - 1] !== 'string') return false;
      return p[p.length - 1].toString().toLowerCase() === key;
    };
  }
  const segs = spec.split('.');
  return (p) => {
    if (p.length !== segs.length) return false;
    for (let i = 0; i < segs.length; i++) {
      const s = segs[i];
      if (s === '*') continue;
      if (
        typeof p[i] === 'string'
          ? p[i].toString().toLowerCase() !== s.toLowerCase()
          : String(p[i]) !== s
      ) {
        return false;
      }
    }
    return true;
  };
}

/**
 * Fast-path detector for bare-key redaction lists (the built-in defaults and
 * common custom lists). Returns `true` when redaction could change something
 * in `node`'s object graph, without allocating a clone. `seen` guards against
 * cycles and repeated references.
 *
 * Any `Error` counts as a hit because redaction always clones Errors
 * (registering the safe copy for {@link getRedactedError}).
 */
/** Cheap pre-filter before lowercasing a property name for the bare-key set. */
function isBareKey(
  key: string,
  bare: ReadonlySet<string>,
  minKeyLen: number,
  firstChars: ReadonlySet<string>,
): boolean {
  return (
    key.length >= minKeyLen &&
    (firstChars.has(key[0]) || firstChars.has(key[0].toLowerCase())) &&
    bare.has(key.toLowerCase())
  );
}

function containsBareSecret(
  node: unknown,
  bare: ReadonlySet<string>,
  minKeyLen: number,
  firstChars: ReadonlySet<string>,
  stack: object[],
): boolean {
  if (node === null || typeof node !== 'object') return false;
  if (node instanceof Error) return true;
  // Only ancestors can form a cycle; shared sibling references are safe to walk.
  if (stack.includes(node)) return false;
  stack.push(node);
  let hit = false;
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) {
      if (containsBareSecret(node[i], bare, minKeyLen, firstChars, stack)) {
        hit = true;
        break;
      }
    }
  } else if (node instanceof Map) {
    for (const [k, v] of node) {
      if (typeof k === 'string' && isBareKey(k, bare, minKeyLen, firstChars)) {
        hit = true;
        break;
      }
      if (containsBareSecret(v, bare, minKeyLen, firstChars, stack)) {
        hit = true;
        break;
      }
    }
  } else if (node instanceof Set) {
    let i = 0;
    for (const v of node) {
      if (i >= minKeyLen && bare.has(String(i))) {
        hit = true;
        break;
      }
      if (containsBareSecret(v, bare, minKeyLen, firstChars, stack)) {
        hit = true;
        break;
      }
      i++;
    }
  } else {
    const obj = node as Record<string, unknown>;
    for (const k in obj) {
      if (
        isBareKey(k, bare, minKeyLen, firstChars) ||
        containsBareSecret(obj[k], bare, minKeyLen, firstChars, stack)
      ) {
        hit = true;
        break;
      }
    }
  }
  stack.pop();
  return hit;
}

/**
 * Structural redaction for bare-key lists only: mirrors {@link redactNode}
 * without building a path array or invoking per-key matcher closures. Each key
 * is tested with one `Set` lookup instead of walking every compiled matcher.
 */
function redactBareNode(
  node: unknown,
  bare: ReadonlySet<string>,
  replacement: unknown,
  seen: WeakMap<object, unknown>,
): unknown {
  if (node !== null && typeof node === 'object' && seen.has(node)) {
    return seen.get(node);
  }
  if (node instanceof Error) {
    const error = node as Error & { cause?: unknown };
    const out = Object.create(Object.getPrototypeOf(error)) as Error & { cause?: unknown };
    seen.set(error, out);
    redactedErrors.set(error, out);
    let errorChanged = false;
    const copyErrorField = (field: 'name' | 'message' | 'stack' | 'cause'): void => {
      const current = field === 'cause' ? error.cause : error[field];
      const matched = bare.has(field);
      const value = matched
        ? replacement
        : field === 'cause'
          ? redactBareNode(current, bare, replacement, seen)
          : current;
      if (field === 'cause' && current === undefined) return;
      if (value !== current) errorChanged = true;
      Object.defineProperty(out, field, {
        value,
        enumerable: field === 'message' || field === 'cause',
        configurable: true,
        writable: true,
      });
    };
    copyErrorField('name');
    copyErrorField('message');
    if (typeof error.stack === 'string') copyErrorField('stack');
    if ('cause' in error) copyErrorField('cause');
    for (const key of Object.keys(error)) {
      if (key === 'name' || key === 'message' || key === 'stack' || key === 'cause') continue;
      const current = error[key as keyof typeof error];
      const value = bare.has(key.toLowerCase())
        ? replacement
        : redactBareNode(current, bare, replacement, seen);
      if (value !== current) errorChanged = true;
      Object.defineProperty(out, key, {
        value,
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
    if (!errorChanged) return error;
    return out;
  }
  if (Array.isArray(node)) {
    let changed = false;
    const out: unknown[] = new Array(node.length);
    seen.set(node, out);
    for (let i = 0; i < node.length; i++) {
      const r = redactBareNode(node[i], bare, replacement, seen);
      out[i] = r;
      if (r !== node[i]) changed = true;
    }
    return changed ? out : node;
  }
  if (node instanceof Map) {
    let changed = false;
    const out = new Map<unknown, unknown>();
    seen.set(node, out);
    for (const [key, value] of node) {
      const matched = typeof key === 'string' && bare.has(key.toLowerCase());
      const r = matched ? replacement : redactBareNode(value, bare, replacement, seen);
      out.set(key, r);
      if (r !== value) changed = true;
    }
    return changed ? out : node;
  }
  if (node instanceof Set) {
    let changed = false;
    let i = 0;
    const out = new Set<unknown>();
    seen.set(node, out);
    for (const value of node) {
      const matched = bare.has(String(i));
      const r = matched ? replacement : redactBareNode(value, bare, replacement, seen);
      out.add(r);
      if (r !== value) changed = true;
      i++;
    }
    return changed ? out : node;
  }
  if (node !== null && typeof node === 'object') {
    let changed = false;
    const obj = node as Record<string, unknown>;
    const out = Object.create(null) as Record<string, unknown>;
    seen.set(node, out);
    for (const k of Object.keys(obj)) {
      const v = obj[k];
      const r = bare.has(k.toLowerCase())
        ? replacement
        : redactBareNode(v, bare, replacement, seen);
      if (r !== v) changed = true;
      Object.defineProperty(out, k, {
        value: r,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return changed ? out : node;
  }
  return node;
}

/**
 * Recursively walk a value, replacing any node whose path matches one of
 * `matchers` with `replacement`. Returns the original reference when nothing
 * matched (structural equality), so callers can short-circuit without cloning.
 *
 * @param node   The value to walk (array, plain object, or primitive)
 * @param path   Current path accumulator — mutated in place via push/pop
 * @param matchers List of path-matchers; a match triggers replacement
 * @param replacement Value to insert in place of a matched node
 */
function redactNode(
  node: unknown,
  path: (string | number)[],
  matchers: Matcher[],
  replacement: unknown,
  seen: WeakMap<object, unknown>,
): unknown {
  if (node !== null && typeof node === 'object' && seen.has(node)) {
    return seen.get(node);
  }
  if (node instanceof Error) {
    const error = node as Error & { cause?: unknown };
    const out = Object.create(Object.getPrototypeOf(error)) as Error & { cause?: unknown };
    seen.set(error, out);
    redactedErrors.set(error, out);
    let errorChanged = false;
    const copyErrorField = (field: 'name' | 'message' | 'stack' | 'cause'): void => {
      const current = field === 'cause' ? error.cause : error[field];
      path.push(field);
      const matched = matchers.some((m) => m(path));
      const value = matched
        ? replacement
        : field === 'cause'
          ? redactNode(current, path, matchers, replacement, seen)
          : current;
      path.pop();
      if (field === 'cause' && current === undefined) return;
      if (value !== current) errorChanged = true;
      Object.defineProperty(out, field, {
        value,
        enumerable: field === 'message' || field === 'cause',
        configurable: true,
        writable: true,
      });
    };
    copyErrorField('name');
    copyErrorField('message');
    if (typeof error.stack === 'string') copyErrorField('stack');
    if ('cause' in error) copyErrorField('cause');
    for (const key of Object.keys(error)) {
      if (key === 'name' || key === 'message' || key === 'stack' || key === 'cause') continue;
      path.push(key);
      const current = error[key as keyof typeof error];
      const matched = matchers.some((m) => m(path));
      const value = matched ? replacement : redactNode(current, path, matchers, replacement, seen);
      path.pop();
      if (value !== current) errorChanged = true;
      Object.defineProperty(out, key, {
        value,
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
    if (!errorChanged) return error;
    return out;
  }
  if (Array.isArray(node)) {
    let changed = false;
    const out: unknown[] = new Array(node.length);
    seen.set(node, out);
    for (let i = 0; i < node.length; i++) {
      path.push(i);
      if (matchers.some((m) => m(path))) {
        out[i] = replacement;
        changed = true;
      } else {
        const r = redactNode(node[i], path, matchers, replacement, seen);
        out[i] = r;
        if (r !== node[i]) changed = true;
      }
      path.pop();
    }
    const result = changed ? out : node;
    seen.set(node, result);
    return result;
  }
  if (node instanceof Map) {
    let changed = false;
    const out = new Map<unknown, unknown>();
    seen.set(node, out);
    node.forEach((value, key) => {
      const k = key as string;
      path.push(k);
      if (matchers.some((m) => m(path))) {
        out.set(key, replacement);
        changed = true;
      } else {
        const r = redactNode(value, path, matchers, replacement, seen);
        out.set(key, r);
        if (r !== value) changed = true;
      }
      path.pop();
    });
    const result = changed ? out : node;
    seen.set(node, result);
    return result;
  }
  if (node instanceof Set) {
    let changed = false;
    const out = new Set<unknown>();
    seen.set(node, out);
    node.forEach((value, index) => {
      const k = String(index);
      path.push(k);
      if (matchers.some((m) => m(path))) {
        out.add(replacement);
        changed = true;
      } else {
        const r = redactNode(value, path, matchers, replacement, seen);
        out.add(r);
        if (r !== value) changed = true;
      }
      path.pop();
    });
    const result = changed ? out : node;
    seen.set(node, result);
    return result;
  }
  if (node !== null && typeof node === 'object') {
    let changed = false;
    // Use `Object.create(null)` so that keys like `__proto__`, `constructor`
    // or `toString` are stored as *own* properties instead of triggering
    // prototype-chain pollution (the default `{}` target would write to
    // `Object.prototype` when a key is `__proto__`).
    const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    seen.set(node, out);
    for (const k of Object.keys(node as Record<string, unknown>)) {
      path.push(k);
      const v = (node as Record<string, unknown>)[k];
      if (matchers.some((m) => m(path))) {
        // `Object.defineProperty` sidesteps any special-key behaviour that a
        // plain assignment would trigger.
        Object.defineProperty(out, k, {
          value: replacement,
          enumerable: true,
          writable: true,
          configurable: true,
        });
        changed = true;
      } else {
        const r = redactNode(v, path, matchers, replacement, seen);
        if (k === '__proto__') {
          Object.defineProperty(out, k, {
            value: r,
            enumerable: true,
            writable: true,
            configurable: true,
          });
        } else {
          out[k] = r;
        }
        if (r !== v) changed = true;
      }
      path.pop();
    }
    const result = changed ? out : node;
    seen.set(node, result);
    return result;
  }
  return node;
}

/**
 * Create a processor that redacts sensitive data before formatting. It walks
 * `context`, `metadata` and each element of `args`, replacing any value whose
 * path matches one of `keys` with `replacement` (default `"[REDACTED]"`).
 *
 * Matching is **structural** — the original objects are never mutated; only the
 * branches that actually contain a match are cloned. When nothing matches the
 * entry is returned unchanged (same reference), so the common "no secret" case
 * adds no allocation.
 *
 * @example
 * createRedactProcessor(['password'])            // any `password` at any depth
 * createRedactProcessor(['user.password'])       // only `user.password`
 * createRedactProcessor(['*.token', 'user.*'])   // wildcards
 */
/**
 * Common secret / PII key names redacted by {@link createRedactProcessor} when
 * no explicit key list is supplied. Covers passwords, tokens, API keys, auth
 * headers, cookies, private keys and a few PII fields.
 */
/** All canonical forms of this list — the public entry point for `createRedactProcessor`. */
export const DEFAULT_SENSITIVE_KEYS: string[] = [
  // authentication & credentials
  'password',
  'passwd',
  'pwd',
  'secret',
  'token',
  'accessToken',
  'access_token_value',
  'refreshToken',
  'apiKey',
  'api_key_value',
  'authorization',
  'auth',
  'bearer',
  'cookie',
  'setCookie',
  'credentials',
  'credential',
  'privateKey',
  'private_key_value',
  // session & identity
  'sessionId',
  'session',
  'csrfToken',
  'csrf',
  'otp',
  'ssn',
  // API / service keys
  'appKey',
  'appSecret',
  'clientKey',
  'clientSecret',
  'publishableKey',
  'secretKey',
  'webhookSecret',
  'signature',
  // payment
  'cvv',
  'pin',
  // header-style flat names (X- prefixed or well-known auth headers)
  'xApiKey',
  'xApiToken',
  'xAuth',
  'xForwardedFor',
];

/** Snake-case variant of {@link DEFAULT_SENSITIVE_KEYS}. */
export const DEFAULT_SENSITIVE_KEYS_SNAKE: string[] = DEFAULT_SENSITIVE_KEYS.map(toSnakeCase);

/** Kebab-case variant of {@link DEFAULT_SENSITIVE_KEYS}. */
export const DEFAULT_SENSITIVE_KEYS_KEBAB: string[] = DEFAULT_SENSITIVE_KEYS.map(toKebabCase);

/** Convert `camelCase` to `snake_case` (no-op for already-snake or flat words). */
function toSnakeCase(s: string): string {
  return s.replace(/([A-Z])/g, '_$1').toLowerCase();
}

/** Convert `camelCase` to `kebab-case` (no-op for already-kebab or flat words). */
function toKebabCase(s: string): string {
  return s.replace(/([A-Z])/g, '-$1').toLowerCase();
}

export function createRedactProcessor(
  keys: string[] = DEFAULT_SENSITIVE_KEYS,
  replacement: unknown = '[REDACTED]',
): Processor {
  const usingDefaultKeys = arguments.length === 0;
  const effectiveKeys = usingDefaultKeys
    ? [...DEFAULT_SENSITIVE_KEYS, ...DEFAULT_SENSITIVE_KEYS_SNAKE, ...DEFAULT_SENSITIVE_KEYS_KEBAB]
    : keys;
  if (effectiveKeys.length === 0) return identityProcessor;

  // Split bare keys (case-insensitive, any depth) from dotted/wildcard specs.
  // Almost every real list — including the built-in defaults — is all bare
  // keys, which lets the hot path use Set lookups instead of running one
  // closure per key per node.
  let bareSet: Set<string> | undefined;
  const pathSpecs: string[] = [];
  for (const spec of effectiveKeys) {
    if (!spec.includes('.') && !spec.includes('*')) {
      (bareSet ??= new Set<string>()).add(spec.toLowerCase());
    } else {
      pathSpecs.push(spec);
    }
  }

  if (pathSpecs.length === 0 && bareSet !== undefined) {
    const bare = bareSet;
    // Derive cheap key pre-filters from the actual key list (works for custom
    // lists too): no bare secret key can be shorter than `minKeyLen` or start
    // with a character outside `firstChars`.
    let minKeyLen = Infinity;
    const firstChars = new Set<string>();
    for (const key of bare) {
      if (key.length < minKeyLen) minKeyLen = key.length;
      firstChars.add(key[0]);
    }
    return (entry) => {
      // Reused ancestor stack across all roots: no WeakSet allocation per entry.
      const stack: object[] = [];
      let hit = entry.error instanceof Error;
      if (!hit) {
        hit =
          containsBareSecret(entry.context, bare, minKeyLen, firstChars, stack) ||
          containsBareSecret(entry.metadata, bare, minKeyLen, firstChars, stack);
      }
      if (!hit) {
        for (let i = 0; i < entry.args.length; i++) {
          if (containsBareSecret(entry.args[i], bare, minKeyLen, firstChars, stack)) {
            hit = true;
            break;
          }
        }
      }
      // Nothing to redact: return the same entry without allocating.
      if (!hit) return entry;

      const context = redactBareNode(entry.context, bare, replacement, new WeakMap()) as Record<
        string,
        unknown
      >;
      const metadata = redactBareNode(entry.metadata, bare, replacement, new WeakMap()) as Record<
        string,
        unknown
      >;
      let argsChanged = false;
      let args = entry.args;
      for (let i = 0; i < entry.args.length; i++) {
        const a = entry.args[i];
        const r = redactBareNode(a, bare, replacement, new WeakMap());
        if (r !== a) {
          if (!argsChanged) {
            args = entry.args.slice();
            argsChanged = true;
          }
          args[i] = r;
        }
      }
      let errorChanged = false;
      if (entry.error instanceof Error) {
        const redactedError = redactBareNode(entry.error, bare, replacement, new WeakMap());
        if (redactedError !== entry.error) {
          entry.error = redactedError;
          errorChanged = true;
        }
      }
      if (
        context === entry.context &&
        metadata === entry.metadata &&
        !argsChanged &&
        !errorChanged
      ) {
        return entry;
      }
      return { ...entry, context, metadata, args: argsChanged ? args : entry.args };
    };
  }

  const matchers = effectiveKeys.map(compileMatcher);
  return (entry) => {
    const context = redactNode(entry.context, [], matchers, replacement, new WeakMap()) as Record<
      string,
      unknown
    >;
    const metadata = redactNode(entry.metadata, [], matchers, replacement, new WeakMap()) as Record<
      string,
      unknown
    >;
    let argsChanged = false;
    const args = entry.args.map((a) => {
      const r = redactNode(a, [], matchers, replacement, new WeakMap());
      if (r !== a) argsChanged = true;
      return r;
    });
    let errorChanged = false;
    if (entry.error instanceof Error) {
      const seen = new WeakMap<object, unknown>();
      const redactedError = redactNode(entry.error, [], matchers, replacement, seen);
      if (redactedError !== entry.error) {
        entry.error = redactedError;
        errorChanged = true;
      }
    }
    if (context === entry.context && metadata === entry.metadata && !argsChanged && !errorChanged) {
      return entry;
    }
    return { ...entry, context, metadata, args: argsChanged ? args : entry.args };
  };
}

/**
 * A Serializer transforms a single value keyed by `name` before formatting.
 * `entry` is passed for contextual serialization (e.g. capturing the level).
 */
export type Serializer = (value: unknown, entry: LogEntry) => unknown;

function serializeNode(
  node: unknown,
  serializers: Record<string, Serializer>,
  entry: LogEntry,
): unknown {
  if (Array.isArray(node)) {
    let changed = false;
    const out: unknown[] = new Array(node.length);
    for (let i = 0; i < node.length; i++) {
      const r = serializeNode(node[i], serializers, entry);
      out[i] = r;
      if (r !== node[i]) changed = true;
    }
    return changed ? out : node;
  }
  if (node !== null && typeof node === 'object') {
    let changed = false;
    // `Object.create(null)` so attacker keys like `__proto__` cannot pollute
    // `Object.prototype` (same hardening as the redact path above).
    const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (const k of Object.keys(node as Record<string, unknown>)) {
      const v = (node as Record<string, unknown>)[k];
      if (serializers[k]) {
        Object.defineProperty(out, k, {
          value: serializers[k](v, entry),
          enumerable: true,
          writable: true,
          configurable: true,
        });
        changed = true;
      } else {
        const r = serializeNode(v, serializers, entry);
        Object.defineProperty(out, k, {
          value: r,
          enumerable: true,
          writable: true,
          configurable: true,
        });
        if (r !== v) changed = true;
      }
    }
    return changed ? out : node;
  }
  return node;
}

/**
 * Create a processor that normalizes values by key name before formatting. For
 * every property named `key` found in `context`, `metadata`, each element of
 * `args` (and the entry's `error`), the matching serializer replaces the value.
 * Matching is by property name at **any depth** (e.g. a `req` serializer runs on
 * any object that has a `req` property).
 *
 * Transformation is **structural** — only the branches that contain a matching
 * key are cloned; when no serializer fires the entry is returned unchanged (same
 * reference), so the common "no serializer matched" case adds no allocation.
 *
 * @example
 * createSerializeProcessor({
 *   err: (e) => ({ name: e.name, message: e.message, stack: e.stack }),
 *   user: (u) => ({ id: u.id }), // drop the rest of the user object
 * })
 */
export function createSerializeProcessor(serializers: Record<string, Serializer>): Processor {
  if (!serializers || Object.keys(serializers).length === 0) return identityProcessor;
  return (entry) => {
    const context = serializeNode(entry.context, serializers, entry) as Record<string, unknown>;
    const metadata = serializeNode(entry.metadata, serializers, entry) as Record<string, unknown>;
    let argsChanged = false;
    const args = entry.args.map((a) => {
      const r = serializeNode(a, serializers, entry);
      if (r !== a) argsChanged = true;
      return r;
    });
    let error = entry.error;
    let errorChanged = false;
    if (error !== undefined && serializers['error']) {
      const r = serializers['error'](error, entry);
      if (r !== error) {
        error = r;
        errorChanged = true;
      }
    }
    if (context === entry.context && metadata === entry.metadata && !argsChanged && !errorChanged) {
      return entry;
    }
    return {
      ...entry,
      context,
      metadata,
      args: argsChanged ? args : entry.args,
      ...(errorChanged ? { error } : {}),
    };
  };
}

function serializeErrorValue(v: unknown): unknown {
  return v instanceof Error ? { name: v.name, message: v.message, stack: v.stack } : v;
}

function serializeBufferValue(v: unknown): unknown {
  if (typeof Buffer !== 'undefined' && Buffer.isBuffer(v)) return `Buffer(${v.length})`;
  if (v instanceof ArrayBuffer) return `ArrayBuffer(${v.byteLength})`;
  if (ArrayBuffer.isView(v)) {
    return `${v.constructor.name}(${(v as { byteLength: number }).byteLength})`;
  }
  return v;
}

function serializeUrlValue(v: unknown): unknown {
  return v instanceof URL ? v.href : v;
}

function serializeDateValue(v: unknown): unknown {
  return v instanceof Date ? v.toISOString() : v;
}

function serializeRequestValue(v: unknown): unknown {
  if (!v || typeof v !== 'object') return v;
  const r = v as Record<string, unknown>;
  if (!('method' in r) && !('url' in r)) return v;
  return { method: r.method, url: r.url, headers: r.headers };
}

function serializeResponseValue(v: unknown): unknown {
  if (!v || typeof v !== 'object') return v;
  const r = v as Record<string, unknown>;
  if (!('status' in r) && !('statusCode' in r)) return v;
  return { status: r.status ?? r.statusCode, headers: r.headers };
}

/**
 * A preset of common {@link Serializer}s keyed by the property names they match
 * (`error`, `date`, `buffer`, `url`, `req`, `res`). Spread it into your own
 * serializer map to get safe, compact representations of these types out of the
 * box, e.g. `createSerializeProcessor({ ...createDefaultSerializers(), user })`.
 *
 * Matching is by property name at any depth (see {@link createSerializeProcessor}),
 * so any object with a `req`/`res`/`url`/`error` property is normalized.
 */
export function createDefaultSerializers(): Record<string, Serializer> {
  return {
    error: serializeErrorValue,
    date: serializeDateValue,
    buffer: serializeBufferValue,
    url: serializeUrlValue,
    req: serializeRequestValue,
    res: serializeResponseValue,
  };
}
