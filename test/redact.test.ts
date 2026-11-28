import { describe, expect, it } from 'vitest';
import { makeRunCtx, redact, registerSecret } from '../src/io.js';
import { rejectSecretsOnArgv } from '../src/args.js';

describe('redaction', () => {
  it('replaces every registered secret and each line of a multi-line secret in all output', () => {
    const out: string[] = [];
    const err: string[] = [];
    const ctx = makeRunCtx({
      argv: [], stdin: { isTTY: false, readAll: async () => '' }, stdout: { write: (s) => void out.push(s) }, stderr: { write: (s) => void err.push(s) },
      env: {}, fs: {} as never, fetch: (async () => new Response()) as never, now: () => 0, prompt: { ask: async () => null },
    });
    registerSecret(ctx, 'first-line-secret\nsecond-line-secret');
    ctx.stdout.write('a first-line-secret b second-line-secret c\n');
    ctx.stderr.write('whole: first-line-secret\nsecond-line-secret');
    expect(out.join('')).toBe('a [redacted] b [redacted] c\n');
    expect(err.join('')).toBe('whole: [redacted]');
    expect(redact('nothing here', ['abcdefgh'])).toBe('nothing here');
  });

  it('argv guard messages never include the offending value', () => {
    let message = '';
    try {
      rejectSecretsOnArgv(['--password', 'hunter2hunter2']);
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toContain('--password');
    expect(message).not.toContain('hunter2');
  });
});
