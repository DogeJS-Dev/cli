import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { COMMANDS } from '../src/commands/index.js';
import { EXIT } from '../src/types.js';
import { withEnv } from './helpers.js';

describe('--help', () => {
  it('top level help is stable', async () => {
    await withEnv(async (env) => {
      const r = await env.run('--help');
      expect(r.code).toBe(0);
      expect(r.out).toMatchSnapshot();
      expect((await env.run('help')).out).toBe(r.out);
      expect((await env.run('-h')).out).toBe(r.out);
    });
  });

  for (const c of COMMANDS) {
    it(`dogejs ${c.name} --help`, async () => {
      await withEnv(async (env) => {
        const r = await env.run(...c.name.split(' '), '--help');
        expect(r.code).toBe(0);
        expect(r.err).toBe('');
        expect(r.out).toMatchSnapshot();
        // every command documents --json and says what it does
        expect(r.out).toContain('--json');
        expect(r.out).toContain(`dogejs ${c.name}:`);
      });
    });
  }

  it('shows group help, version, and rejects unknown commands and options with exit 2', async () => {
    await withEnv(async (env) => {
      const g = await env.run('key');
      expect(g.code).toBe(2);
      expect(g.err).toContain('key new');
      expect((await env.run('key', '--help')).code).toBe(0);
      expect((await env.run('--version')).out).toMatch(/^\d+\.\d+\.\d+/);
      expect((await env.run()).code).toBe(2);
      const u = await env.run('frobnicate', '--json');
      expect(u.code).toBe(2);
      expect(u.json.error.code).toBe('USAGE');
      expect((await env.run('balance', '--nope')).code).toBe(2);
      expect((await env.run('address', 'check')).code).toBe(2);
      expect((await env.run('address', 'check', 'a', 'b')).code).toBe(2);
    });
  });

  it('the exit codes in the README and in the top-level help are the ones the code uses', async () => {
    const readme = readFileSync(new URL('../docs/REFERENCE.md', import.meta.url), 'utf8');
    const para = /Exit codes:[\s\S]*?\n\n/.exec(readme)?.[0] ?? '';
    const documented = [...para.matchAll(/(?:^|[\s,:])(\d) (?:ok|failed|usage|refused|invalid|`watch`|`payout`)/g)].map((m) => Number(m[1]));
    expect(documented).toEqual(Object.values(EXIT));
    await withEnv(async (env) => {
      const help = (await env.run('--help')).out;
      for (const code of Object.values(EXIT)) expect(help).toContain(`${code} `);
    });
  });

  it('help text states the safety defaults', async () => {
    await withEnv(async (env) => {
      const r = await env.run('--help');
      expect(r.out).toContain('See the README for project status.');
      expect(r.out).not.toMatch(/NOT AUDITED|EXPERIMENTAL/);
      expect(r.out).toMatch(/testnet/);
      expect(r.out).toMatch(/dry run/);
      expect(r.out).toMatch(/Secrets are never read from the command line/);
    });
  });
});
