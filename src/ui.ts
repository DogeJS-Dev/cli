/**
 * Terminal output helpers with zero dependencies: colour, symbols, aligned tables, boxes and a
 * one-line progress display.
 *
 * Rules, so that piped output is stable and plain:
 *   - Colour is on only when stdout is a terminal, TERM is not "dumb", NO_COLOR is unset or empty
 *     and --no-color was not given.
 *   - Unicode symbols and box lines are on only when stdout is a terminal, the locale says UTF-8
 *     and --ascii was not given. Otherwise every symbol has a plain ASCII form.
 *   - Width comes from the terminal (clamped to 40..120). Without a terminal there is no width limit: piped output
 *     is never shortened, so ids and addresses can always be copied from it.
 *   - The progress line is written to stderr, and only on a terminal. It never touches stdout.
 */

export interface UiEnv {
  env: Record<string, string | undefined>;
  stdoutTTY: boolean;
  stderrTTY: boolean;
  columns: number | undefined;
  noColorFlag: boolean;
  asciiFlag: boolean;
}

export type Tone = 'ok' | 'warn' | 'bad' | 'dim' | 'bold' | 'plain';

const CODES: Record<Exclude<Tone, 'plain'>, [string, string]> = {
  ok: ['\u001b[32m', '\u001b[39m'],
  warn: ['\u001b[33m', '\u001b[39m'],
  bad: ['\u001b[31m', '\u001b[39m'],
  dim: ['\u001b[2m', '\u001b[22m'],
  bold: ['\u001b[1m', '\u001b[22m'],
};

/** Words that get a colour wherever they are shown as a status. */
const STATUS_TONE: Record<string, Tone> = {
  signed: 'ok', sent: 'ok', confirmed: 'ok', accepted: 'ok', ok: 'ok', yes: 'ok', complete: 'ok', paid: 'ok', unspent: 'ok',
  partial: 'warn', planned: 'warn', broadcasting: 'warn', unsigned: 'warn', pending: 'warn', unconfirmed: 'warn', blocked: 'warn',
  failed: 'bad', invalid: 'bad', refused: 'bad', rejected: 'bad', no: 'bad', spent: 'bad', timeout: 'bad',
};

/** Display width of a string without ANSI colour codes. Symbols used here are one column wide. */
export function visibleLength(s: string): number {
  // eslint-disable-next-line no-control-regex
  return s.replace(/\u001b\[[0-9;]*m/g, '').length;
}

export type Align = 'left' | 'right';

export interface Column {
  header: string;
  align?: Align;
  /** Never shortened (amounts, statuses). Columns without it can be cut with an ellipsis when the terminal is narrow. */
  fixed?: boolean;
  /** Hard minimum width when shrinking (default 8). */
  min?: number;
  /** Colour a cell by its status word. */
  status?: boolean;
}

export class Ui {
  readonly color: boolean;
  readonly unicode: boolean;
  readonly width: number;
  readonly progressEnabled: boolean;

  constructor(u: UiEnv) {
    const noColorEnv = u.env.NO_COLOR !== undefined && u.env.NO_COLOR !== '';
    this.color = u.stdoutTTY && !noColorEnv && !u.noColorFlag && u.env.TERM !== 'dumb';
    const locale = `${u.env.LC_ALL ?? ''}${u.env.LC_CTYPE ?? ''}${u.env.LANG ?? ''}`;
    this.unicode = u.stdoutTTY && !u.asciiFlag && /utf-?8/i.test(locale) && u.env.TERM !== 'dumb' && u.env.DOGEJS_ASCII !== '1';
    this.width = u.stdoutTTY ? Math.max(40, Math.min(120, u.columns ?? 80)) : Number.POSITIVE_INFINITY;
    this.progressEnabled = u.stderrTTY && u.env.TERM !== 'dumb';
  }

  // Colour -----------------------------------------------------------------------

  paint(tone: Tone, text: string): string {
    if (!this.color || tone === 'plain') return text;
    const [a, b] = CODES[tone];
    return a + text + b;
  }

  /** A status word in its colour (signed, partial, failed, ...). Unknown words stay plain. */
  status(word: string): string {
    return this.paint(STATUS_TONE[word.toLowerCase()] ?? 'plain', word);
  }

  // Symbols ----------------------------------------------------------------------

  get sym(): { ok: string; warn: string; bad: string; arrow: string; bullet: string; ellipsis: string; dash: string } {
    return this.unicode
      ? { ok: '✓', warn: '!', bad: '✗', arrow: '→', bullet: '•', ellipsis: '…', dash: '─' }
      : { ok: '[ok]', warn: '[!]', bad: '[x]', arrow: '->', bullet: '*', ellipsis: '...', dash: '-' };
  }

  /** A marker such as "ok", "warn" or "bad", coloured. */
  mark(kind: 'ok' | 'warn' | 'bad'): string {
    return this.paint(kind, this.sym[kind]);
  }

  /** Shortens `s` to `max` columns with an ellipsis in the middle (for transaction ids and addresses). */
  middle(s: string, max: number): string {
    if (s.length <= max) return s;
    const e = this.sym.ellipsis;
    const keep = Math.max(2, max - e.length);
    const head = Math.ceil(keep / 2);
    return s.slice(0, head) + e + s.slice(s.length - (keep - head));
  }

  // Tables -----------------------------------------------------------------------

  /**
   * Aligned table. Column widths come from the content; when the table is wider than the terminal the
   * widest shrinkable column is cut in the middle with an ellipsis, down to its minimum. Nothing else is cut.
   * `indent` spaces are added in front of each line.
   */
  table(cols: readonly Column[], rows: readonly (readonly string[])[], opts: { indent?: number; gap?: number; maxWidth?: number } = {}): string[] {
    const indent = opts.indent ?? 0;
    const gap = opts.gap ?? 2;
    const limit = (opts.maxWidth ?? this.width) - indent;
    const widths = cols.map((c, i) => Math.max(visibleLength(c.header), ...rows.map((r) => visibleLength(r[i] ?? ''))));
    const total = (): number => widths.reduce((s, w) => s + w, 0) + gap * (cols.length - 1);
    while (total() > limit) {
      let best = -1;
      for (let i = 0; i < cols.length; i++) {
        const c = cols[i] as Column;
        if (c.fixed) continue;
        if ((widths[i] as number) > (c.min ?? 8) && (best === -1 || (widths[i] as number) > (widths[best] as number))) best = i;
      }
      if (best === -1) break;
      widths[best] = (widths[best] as number) - 1;
    }
    const cell = (c: Column, i: number, raw: string, header: boolean): string => {
      const w = widths[i] as number;
      let text = raw;
      if (visibleLength(text) > w) text = this.middle(text, w);
      const pad = ' '.repeat(Math.max(0, w - visibleLength(text)));
      const painted = header ? this.paint('bold', text) : c.status ? this.status(text) : text;
      return c.align === 'right' ? pad + painted : painted + pad;
    };
    const line = (cells: readonly string[], header: boolean): string =>
      (' '.repeat(indent) + cols.map((c, i) => cell(c, i, cells[i] ?? '', header)).join(' '.repeat(gap))).replace(/\s+$/, '');
    const out = [line(cols.map((c) => c.header), true)];
    out.push(' '.repeat(indent) + widths.map((w) => this.sym.dash.repeat(w)).join(' '.repeat(gap)).replace(/\s+$/, ''));
    for (const r of rows) out.push(line(r, false));
    return out;
  }

  // Boxes ------------------------------------------------------------------------

  /**
   * A box with a title. Lines are never cut: the box grows to the longest line. If the terminal is
   * narrower than the content, side borders are dropped (top and bottom rules only) so that
   * nothing wraps in the middle of an address.
   */
  box(title: string, lines: readonly string[]): string[] {
    const inner = Math.max(visibleLength(title) + 4, ...lines.map((l) => visibleLength(l)));
    const u = this.unicode;
    const h = u ? '─' : '-';
    if (inner + 4 > this.width) {
      return [this.paint('bold', `${h}${h} ${title} ${h.repeat(Math.max(2, Math.min(this.width, inner) - visibleLength(title) - 4))}`), ...lines, h.repeat(Math.min(this.width, Math.max(visibleLength(title) + 6, 20)))];
    }
    const c = u ? { tl: '┌', tr: '┐', bl: '└', br: '┘', v: '│' } : { tl: '+', tr: '+', bl: '+', br: '+', v: '|' };
    const top = `${c.tl}${h} ${this.paint('bold', title)} ${h.repeat(inner - visibleLength(title) - 1)}${c.tr}`;
    const body = lines.map((l) => `${c.v} ${l}${' '.repeat(inner - visibleLength(l))} ${c.v}`);
    return [top, ...body, `${c.bl}${h.repeat(inner + 2)}${c.br}`];
  }

  /** `label` padded to a fixed column, for the "Label:   value" rows inside boxes. */
  kv(label: string, value: string, labelWidth = 12): string {
    return `${this.paint('dim', label.padEnd(labelWidth))}${value}`;
  }

  /**
   * `label` and a value that may be long: the value is wrapped at word breaks so that the whole line fits the
   * terminal (at most 100 columns when piped), continuation lines are indented under the value.
   */
  kvWrap(label: string, value: string, labelWidth = 15): string[] {
    const total = Math.min(this.width === Number.POSITIVE_INFINITY ? 100 : this.width - 4, 100);
    const room = Math.max(24, total - labelWidth);
    const words = value.split(' ');
    const lines: string[] = [];
    let cur = '';
    for (const w of words) {
      if (cur !== '' && visibleLength(cur) + 1 + visibleLength(w) > room) {
        lines.push(cur);
        cur = w;
      } else cur = cur === '' ? w : `${cur} ${w}`;
    }
    lines.push(cur);
    return lines.map((l, i) => (i === 0 ? this.kv(label, l, labelWidth) : ' '.repeat(labelWidth) + l));
  }

  /** A text progress bar such as `[#####-----] 2/4`. */
  bar(done: number, total: number, width = 20): string {
    const fill = total <= 0 ? 0 : Math.round((Math.min(done, total) / total) * width);
    const on = this.unicode ? '█' : '#';
    const off = this.unicode ? '░' : '-';
    return `[${on.repeat(fill)}${off.repeat(width - fill)}] ${done}/${total}`;
  }
}

/** One status line on stderr, replaced in place on a terminal. Silent when stderr is not a terminal or with --json. */
export class Progress {
  private shown = false;
  constructor(
    private readonly ui: Ui,
    private readonly write: (s: string) => void,
    private readonly enabled: boolean,
  ) {}
  update(text: string): void {
    if (!this.enabled || !this.ui.progressEnabled) return;
    const cut = this.ui.width !== Infinity && text.length > this.ui.width - 1 ? text.slice(0, this.ui.width - 2) + this.ui.sym.ellipsis : text;
    this.write(`\r\u001b[K${cut}`);
    this.shown = true;
  }
  /** Removes the line, so that the next normal line starts clean. */
  clear(): void {
    if (this.shown) this.write('\r\u001b[K');
    this.shown = false;
  }
}
