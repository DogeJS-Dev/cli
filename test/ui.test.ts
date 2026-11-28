/** Terminal output: colour, symbols, tables, boxes and widths. Piped output is plain and stable. */
import { describe, expect, it } from 'vitest';
import { Ui, visibleLength, type UiEnv } from '../src/ui.js';
import { BACKEND, DOGE, makeKey, withEnv } from './helpers.js';

const mk = (o: Partial<UiEnv> = {}): Ui => new Ui({ env: { LANG: 'en_US.UTF-8', TERM: 'xterm-256color' }, stdoutTTY: true, stderrTTY: true, columns: 100, noColorFlag: false, asciiFlag: false, ...o });
// eslint-disable-next-line no-control-regex
const ESC = /\u001b/;

describe('Ui settings', () => {
  it('uses colour and unicode only on a terminal, and NO_COLOR, --no-color, TERM=dumb, --ascii turn them off', () => {
    expect(mk().color).toBe(true);
    expect(mk().unicode).toBe(true);
    expect(mk({ stdoutTTY: false }).color).toBe(false);
    expect(mk({ stdoutTTY: false }).unicode).toBe(false);
    expect(mk({ env: { NO_COLOR: '1', LANG: 'en_US.UTF-8' } }).color).toBe(false);
    expect(mk({ env: { NO_COLOR: '', LANG: 'en_US.UTF-8' } }).color).toBe(true); // an empty NO_COLOR does not count (no-color.org)
    expect(mk({ noColorFlag: true }).color).toBe(false);
    expect(mk({ env: { TERM: 'dumb', LANG: 'en_US.UTF-8' } }).color).toBe(false);
    expect(mk({ env: { TERM: 'dumb', LANG: 'en_US.UTF-8' } }).unicode).toBe(false);
    expect(mk({ asciiFlag: true }).unicode).toBe(false);
    expect(mk({ env: { TERM: 'xterm', LANG: 'C' } }).unicode).toBe(false); // not a UTF-8 locale
    // NO_COLOR keeps unicode: they are separate switches
    expect(mk({ env: { NO_COLOR: '1', LANG: 'en_US.UTF-8', TERM: 'xterm' } }).unicode).toBe(true);
  });

  it('width follows the terminal (40..120); a pipe has no limit', () => {
    expect(mk({ columns: 100 }).width).toBe(100);
    expect(mk({ columns: 20 }).width).toBe(40);
    expect(mk({ columns: 300 }).width).toBe(120);
    expect(mk({ stdoutTTY: false }).width).toBe(Number.POSITIVE_INFINITY);
  });

  it('status words get a colour, others stay plain; plain mode adds nothing', () => {
    const c = mk();
    expect(c.status('signed')).toBe('\u001b[32msigned\u001b[39m');
    expect(c.status('partial')).toBe('\u001b[33mpartial\u001b[39m');
    expect(c.status('failed')).toBe('\u001b[31mfailed\u001b[39m');
    expect(c.status('whatever')).toBe('whatever');
    const p = mk({ stdoutTTY: false });
    expect(p.status('signed')).toBe('signed');
    expect(p.mark('ok')).toBe('[ok]');
    expect(c.mark('ok')).toContain('✓');
    expect(p.sym.arrow).toBe('->');
  });
});

describe('tables', () => {
  const cols = [{ header: '#', align: 'right' as const, fixed: true }, { header: 'DOGE', align: 'right' as const, fixed: true }, { header: 'To', min: 10 }];
  it('aligns columns and right-aligns numbers', () => {
    const t = mk({ stdoutTTY: false }).table(cols, [['1', '5.00', 'nAAAA'], ['12', '1234.50', 'nBBBBBBBB']]);
    expect(t).toEqual([
      ' #     DOGE  To',
      '--  -------  ---------',
      ' 1     5.00  nAAAA',
      '12  1234.50  nBBBBBBBB',
    ]);
  });

  it('shortens only a shrinkable column, in the middle, to fit a narrow terminal', () => {
    const ui = mk({ columns: 40, env: { LANG: 'C', TERM: 'xterm' } });
    const long = 'n' + 'abcdefghij'.repeat(4);
    const t = ui.table(cols, [['1', '5.00', long]]);
    for (const l of t) expect(l.length).toBeLessThanOrEqual(40);
    expect(t[2]).toContain('...');
    expect(t[2]).toContain('n'); // starts of the address kept
    expect(t[2]?.endsWith(long.slice(-5))).toBe(true); // end of the address kept
    // a fixed column is never cut, even if the line is then too wide
    const fixed = ui.table([{ header: 'A', fixed: true }], [[long]]);
    expect(fixed[2]).toBe(long);
    // piped: no shortening at all
    expect(mk({ stdoutTTY: false }).table(cols, [['1', '5.00', long]])[2]).toContain(long);
  });

  it('ignores colour codes when measuring', () => {
    const ui = mk();
    const t = ui.table([{ header: 'S', status: true }, { header: 'N', align: 'right' }], [['signed', '1'], ['failed', '22']]);
    expect(visibleLength(t[2] as string)).toBe(visibleLength(t[3] as string));
    expect(t[2]).toContain('\u001b[32m');
  });
});

describe('boxes', () => {
  it('draws an ASCII box when piped and a unicode box on a UTF-8 terminal', () => {
    const rows = ['Network:  testnet', 'Fee:      0.01 DOGE'];
    const a = mk({ stdoutTTY: false }).box('Title', rows);
    expect(a[0]).toMatch(/^\+- Title -+\+$/);
    expect(a[1]).toBe('| Network:  testnet   |');
    expect(a[2]).toBe('| Fee:      0.01 DOGE |');
    expect(new Set(a.map((l) => l.length)).size).toBe(1); // every line has the same width
    const u = mk().box('Title', rows);
    expect(u[0]?.startsWith('┌')).toBe(true);
    expect(u.at(-1)?.startsWith('└')).toBe(true);
    expect(new Set(u.map((l) => visibleLength(l))).size).toBe(1);
  });

  it('drops the side borders when the content is wider than the terminal, so no address is wrapped or cut', () => {
    const wide = 'To: n' + 'x'.repeat(60);
    const lines = mk({ columns: 40 }).box('Narrow', [wide]);
    expect(lines).toContain(wide);
    expect(lines.every((l) => !l.startsWith('|') && !l.startsWith('│'))).toBe(true);
  });
});

describe('end to end: what the commands print', () => {
  async function build(env: Parameters<Parameters<typeof withEnv>[0]>[0], extra: string[] = []) {
    const key = makeKey();
    env.chain.fund(key.address, 100n * DOGE);
    return env.run('build', '--from', key.address, '--to', `${makeKey().address}:5`, ...BACKEND, '--out', env.p(`u${Math.random()}.json`), ...extra);
  }

  it('piped output has no escape codes, no carriage returns and only ASCII box lines', async () => {
    await withEnv(async (env) => {
      const r = await build(env);
      expect(r.code, r.err).toBe(0);
      expect(r.out + r.err).not.toMatch(ESC);
      expect(r.out + r.err).not.toContain('\r');
      expect(r.out).toMatch(/^\+- Unsigned transaction -/m);
      // eslint-disable-next-line no-control-regex
      expect(r.out).not.toMatch(/[^\u0000-\u007f]/);
    });
  });

  it('on a UTF-8 terminal the same output is coloured, unicode and boxed', async () => {
    await withEnv(async (env) => {
      env.tty = { stdout: true, stderr: true, columns: 110 };
      env.vars.LANG = 'en_US.UTF-8';
      env.vars.TERM = 'xterm-256color';
      const r = await build(env);
      expect(r.code, r.err).toBe(0);
      expect(r.out).toContain('┌');
      expect(r.out).toContain('✓');
      expect(r.out).toMatch(ESC);
    });
  });

  it('NO_COLOR and --no-color remove colour but keep the symbols; --ascii removes the unicode', async () => {
    await withEnv(async (env) => {
      env.tty = { stdout: true, stderr: true, columns: 110 };
      env.vars.LANG = 'en_US.UTF-8';
      env.vars.NO_COLOR = '1';
      const a = await build(env);
      expect(a.out).not.toMatch(ESC);
      expect(a.out).toContain('┌');
      delete env.vars.NO_COLOR;
      const b = await build(env, ['--no-color']);
      expect(b.out).not.toMatch(ESC);
      const c = await build(env, ['--ascii']);
      expect(c.out).toMatch(ESC); // still coloured
      expect(c.out).not.toContain('┌');
      expect(c.out).toContain('[ok]');
    });
  });

  it('--json is never decorated, even on a terminal, and keeps its shape (additions only)', async () => {
    await withEnv(async (env) => {
      env.tty = { stdout: true, stderr: true, columns: 110 };
      env.vars.LANG = 'en_US.UTF-8';
      const key = makeKey();
      env.chain.fund(key.address, 100n * DOGE);
      const r = await env.run('build', '--from', key.address, '--to', `${makeKey().address}:5`, ...BACKEND, '--out', env.p('u.json'), '--json');
      expect(r.out).not.toMatch(ESC);
      expect(r.err).not.toMatch(ESC);
      expect(r.err).not.toContain('\r');
      // every key 0.1.0 printed is still there
      for (const k of ['ok', 'file', 'state', 'network', 'inputs', 'inputTotalKoinu', 'totalSentKoinu', 'outputs', 'outputCount', 'feeKoinu', 'feeRateKoinuPerKb', 'size', 'changeAddress', 'changeKoinu']) {
        expect(r.json, k).toHaveProperty(k);
      }
      expect(Object.keys(r.json).filter((k) => !['ok', 'file', 'state', 'network', 'inputs', 'inputTotalKoinu', 'totalSentKoinu', 'outputs', 'outputCount', 'feeKoinu', 'feeRateKoinuPerKb', 'size', 'changeAddress', 'changeKoinu'].includes(k)).sort())
        .toEqual(['feeCheck', 'feeMode', 'fileVersion']); // the documented additions
    });
  });

  it('errors are coloured only on a terminal', async () => {
    await withEnv(async (env) => {
      const plain = await env.run('balance', 'x');
      expect(plain.err).toBe(plain.err.replace(/\u001b\[[0-9;]*m/g, ''));
      env.tty = { stdout: true, stderr: true, columns: 80 };
      env.vars.TERM = 'xterm';
      const tty = await env.run('balance', 'x');
      expect(tty.err).toContain('\u001b[31merror:\u001b[39m');
    });
  });

  it('a narrow terminal still prints every address in full inside the summary', async () => {
    await withEnv(async (env) => {
      env.tty = { stdout: true, stderr: false, columns: 50 };
      const key = makeKey();
      const dest = makeKey();
      env.chain.fund(key.address, 100n * DOGE);
      const r = await env.run('build', '--from', key.address, '--to', `${dest.address}:5`, ...BACKEND, '--out', env.p('u.json'));
      expect(r.out).toContain(dest.address);
      expect(r.out).toContain(key.address);
    });
  });
});
