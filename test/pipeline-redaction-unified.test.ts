import { describe, it, expect } from 'vitest';
import { Pipeline } from '../src/pipeline/pipeline.js';
import { createRedactProcessor, getRedactedError } from '../src/pipeline/processor.js';
import type { LogEntry } from '../src/types.js';

function entry(overrides: Partial<LogEntry> = {}): LogEntry {
  return {
    level: 30,
    levelName: 'info',
    message: 'test',
    args: [],
    timestamp: 0,
    time: '',
    context: {},
    metadata: {},
    ...overrides,
  } as unknown as LogEntry;
}

/** `Pipeline.process` may drop entries; these helpers narrow to an entry. */
function processed(p: Pipeline, e: LogEntry): LogEntry {
  const out = p.process(e);
  if (out === null) throw new Error('entry dropped unexpectedly');
  return out;
}

describe('Pipeline terminal processor', () => {
  it('runs the terminal processor last in process()', () => {
    const order: string[] = [];
    const p = new Pipeline();
    p.addProcessor(() => {
      order.push('user');
      return entry();
    });
    p.setFinalProcessor(() => {
      order.push('terminal');
      return entry();
    });
    const out = processed(p, entry());
    expect(order).toEqual(['user', 'terminal']);
    expect(out).toBeDefined();
  });

  it('terminal processor receives the result of user processors', () => {
    const p = new Pipeline();
    p.addProcessor((e) => ({ ...e, context: { ...e.context, injected: true } }));
    p.setFinalProcessor((e) => ({ ...e, context: { ...e.context, redacted: true } }));
    const out = processed(p, entry());
    expect(out.context.injected).toBe(true);
    expect(out.context.redacted).toBe(true);
  });

  it('terminal processor can drop the entry (returns null)', () => {
    const p = new Pipeline();
    p.setFinalProcessor(() => null as unknown as LogEntry);
    expect(p.process(entry())).toBeNull();
  });

  it('setFinalProcessor replaces the previous terminal processor', () => {
    const p = new Pipeline();
    p.setFinalProcessor(() => entry({ message: 'first' }));
    p.setFinalProcessor(() => entry({ message: 'second' }));
    const out = processed(p, entry());
    expect(out.message).toBe('second');
  });
});

describe('unified redaction - bare keys (fast path)', () => {
  it('redacts bare key at any depth in context', () => {
    const p = new Pipeline();
    p.setFinalProcessor(createRedactProcessor(['password']));
    const out = processed(
      p,
      entry({ context: { user: { password: 's3cr3t' } } }),
    );
    const ctx = out.context as Record<string, unknown>;
    const user = ctx.user as Record<string, unknown>;
    expect(user.password).toBe('[REDACTED]');
  });

  it('redacts bare key in metadata', () => {
    const p = new Pipeline();
    p.setFinalProcessor(createRedactProcessor(['api_token']));
    const out = processed(p, entry({ metadata: { api_token: 'tok123' } }));
    const meta = out.metadata as Record<string, unknown>;
    expect(meta.api_token).toBe('[REDACTED]');
  });

  it('redacts bare key in args', () => {
    const p = new Pipeline();
    p.setFinalProcessor(createRedactProcessor(['secret']));
    const out = processed(p, entry({ args: [{ secret: 'shh' }] }));
    const args = out.args as Record<string, unknown>[];
    expect(args[0].secret).toBe('[REDACTED]');
  });

  it('returns same reference when nothing matches', () => {
    const p = new Pipeline();
    p.setFinalProcessor(createRedactProcessor(['password']));
    const e = entry({ context: { foo: 'bar' } });
    const out = p.process(e);
    expect(out).toBe(e);
  });

  it('does not mutate the original entry', () => {
    const p = new Pipeline();
    p.setFinalProcessor(createRedactProcessor(['password']));
    const e = entry({ context: { password: 's3cr3t' } });
    p.process(e);
    expect(e.context.password).toBe('s3cr3t');
  });

  it('handles cyclic object without infinite loop', () => {
    const p = new Pipeline();
    p.setFinalProcessor(createRedactProcessor(['password']));
    const cyclic: Record<string, unknown> = { name: 'cycle' };
    cyclic.self = cyclic;
    const out = processed(p, entry({ context: cyclic }));
    expect(out.context.self).toBe(out.context);
    expect(out.context.password).toBeUndefined();
  });

  it('redacts snake_case and kebab_case variants with default keys', () => {
    const p = new Pipeline();
    p.setFinalProcessor(createRedactProcessor());
    const out = processed(
      p,
      entry({
        context: { api_key: 'k1', 'access-token': 't1' },
      }),
    );
    const c = out.context as Record<string, unknown>;
    expect(c.api_key).toBe('[REDACTED]');
    expect(c['access-token']).toBe('[REDACTED]');
  });
});

describe('unified redaction - dotted path specs', () => {
  it('redacts exact dotted path only', () => {
    const p = new Pipeline();
    p.setFinalProcessor(createRedactProcessor(['user.password']));
    const out = processed(
      p,
      entry({
        context: { user: { password: 's3cr3t' }, password: 'other' },
      }),
    );
    const c = out.context as Record<string, unknown>;
    expect((c.user as Record<string, unknown>).password).toBe('[REDACTED]');
    expect(c.password).toBe('other');
  });

  it('supports wildcard at any position', () => {
    const p = new Pipeline();
    p.setFinalProcessor(createRedactProcessor(['*.password']));
    const out = processed(
      p,
      entry({
        context: { a: { password: 'p1' }, b: { c: { password: 'p2' } } },
      }),
    );
    const c = out.context as Record<string, unknown>;
    expect((c.a as Record<string, unknown>).password).toBe('[REDACTED]');
    const b = c.b as Record<string, unknown>;
    expect((b.c as Record<string, unknown>).password).toBe('p2');
  });

  it('matches numeric array indices positionally', () => {
    const p = new Pipeline();
    p.setFinalProcessor(createRedactProcessor(['list.0.id']));
    const out = processed(
      p,
      entry({
        context: { list: [{ id: 'secret1' }, { id: 'secret2' }] },
      }),
    );
    const list = out.context.list as Record<string, unknown>[];
    expect(list[0].id).toBe('[REDACTED]');
    expect(list[1].id).toBe('secret2');
  });
});

describe('unified redaction - Error handling', () => {
  it('redacts sensitive fields on Error objects', () => {
    const p = new Pipeline();
    p.setFinalProcessor(createRedactProcessor(['password']));
    const err = new Error('boom');
    (err as { password?: string }).password = 's3cr3t';
    const out = processed(p, entry({ error: err }));
    const e = out.error as { password?: string };
    expect(e.password).toBe('[REDACTED]');
    expect(out.error).not.toBe(err);
  });

  it('returns original Error when nothing sensitive', () => {
    const p = new Pipeline();
    p.setFinalProcessor(createRedactProcessor(['password']));
    const err = new Error('boom');
    const out = processed(p, entry({ error: err }));
    expect(out.error).toBe(err);
  });

  it('registers redacted error for getRedactedError', () => {
    const p = new Pipeline();
    p.setFinalProcessor(createRedactProcessor(['password']));
    const err = new Error('boom');
    (err as { password?: string }).password = 's3cr3t';
    const out = processed(p, entry({ error: err }));
    const redacted = getRedactedError(out.error);
    expect(redacted).not.toBe(err);
    const e = redacted as { password?: string };
    expect(e.password).toBe('[REDACTED]');
  });
});

describe('unified redaction - Error throw policy', () => {
  it('processor throw is reported and entry continues with last good value', () => {
    const errors: unknown[] = [];
    const p = new Pipeline();
    p.onError = (err) => errors.push(err);
    const throwing = () => {
      throw new Error('boom');
    };
    p.addProcessor(throwing);
    p.setFinalProcessor(() => entry({ message: 'after' }));
    const out = processed(p, entry());
    expect(out.message).toBe('after');
    expect(errors).toHaveLength(1);
    expect((errors[0] as Error).message).toBe('boom');
  });
});

describe('Pipeline version removal', () => {
  it('Pipeline no longer exposes version for external cache invalidation', () => {
    const p = new Pipeline();
    // @ts-expect-error version should be removed from public API
    expect(p.version).toBeUndefined();
  });
});
