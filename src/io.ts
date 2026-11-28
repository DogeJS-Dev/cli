/** Node implementations of the injected interfaces, output helpers, redaction and safe file writing. */
import { randomBytes } from 'node:crypto';
import * as nfs from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';
import type { ParsedArgs } from './args.js';
import { Progress, Ui } from './ui.js';
import { type Ctx, type FsLike, type PromptLike, type RunCtx, type StdinLike, type Writer, invalidInput, refused } from './types.js';

export const nodeFs: FsLike = {
  readFile: (p) => nfs.readFile(p, 'utf8'),
  async writeFile(p, data, o) {
    await nfs.writeFile(p, data, { encoding: 'utf8', mode: o.mode, flag: o.exclusive ? 'wx' : 'w' });
  },
  rename: (a, b) => nfs.rename(a, b),
  async stat(p) {
    try {
      const s = await nfs.stat(p);
      return { mode: s.mode, isFile: s.isFile() };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw e;
    }
  },
  unlink: (p) => nfs.unlink(p),
};

export function nodeStdin(): StdinLike {
  return {
    isTTY: Boolean(process.stdin.isTTY),
    async readAll() {
      const chunks: Buffer[] = [];
      for await (const c of process.stdin) chunks.push(c as Buffer);
      return Buffer.concat(chunks).toString('utf8');
    },
  };
}

/** Prompts go to stderr so that stdout stays clean for `--json`. Hidden answers are never echoed. */
export function nodePrompt(): PromptLike {
  return {
    ask(question, opts = {}) {
      if (!process.stdin.isTTY) return Promise.resolve(null);
      return new Promise((resolve) => {
        process.stderr.write(question);
        const muted = new Writable({ write: (_c, _e, cb) => cb() });
        const rl = createInterface({ input: process.stdin, output: opts.hidden ? muted : process.stderr, terminal: true });
        let answered = false;
        rl.on('close', () => {
          if (!answered) resolve(null);
        });
        rl.question('', (a) => {
          answered = true;
          rl.close();
          if (opts.hidden) process.stderr.write('\n');
          resolve(a);
        });
      });
    },
  };
}

// ---------------------------------------------------------------------------
// Redaction: every byte written to stdout/stderr passes through here. Anything that was ever
// registered as a secret (key text, WIFs, seed phrases, RPC passwords) is replaced.

export function redact(text: string, secrets: Iterable<string>): string {
  let out = text;
  for (const s of secrets) {
    if (s.length >= 6 && out.includes(s)) out = out.split(s).join('[redacted]');
  }
  return out;
}

export function redactingWriter(w: Writer, secrets: Set<string>): Writer {
  return { write: (chunk) => w.write(redact(chunk, secrets)) };
}

export function registerSecret(ctx: RunCtx, ...values: (string | undefined)[]): void {
  for (const v of values) {
    if (!v) continue;
    ctx.secrets.add(v);
    // Multi-line secret files: also register each line, so a partial leak is still caught.
    for (const line of v.split(/\r?\n/)) {
      const t = line.trim();
      if (t.length >= 6) ctx.secrets.add(t);
    }
  }
}

export function makeRunCtx(ctx: Ctx): RunCtx {
  const secrets = new Set<string>();
  return { ...ctx, secrets, stdout: redactingWriter(ctx.stdout, secrets), stderr: redactingWriter(ctx.stderr, secrets) };
}

// ---------------------------------------------------------------------------
// Output

export const jsonText = (v: unknown): string => JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x), 2);

export class Out {
  readonly warnings: string[] = [];
  readonly json: boolean;
  readonly ui: Ui;
  readonly progress: Progress;
  constructor(
    private readonly ctx: RunCtx,
    args: ParsedArgs | boolean,
  ) {
    const a = typeof args === 'boolean' ? undefined : args;
    this.json = typeof args === 'boolean' ? args : a?.values.json === true;
    this.ui = new Ui({
      env: ctx.env,
      stdoutTTY: ctx.stdoutTTY === true,
      stderrTTY: ctx.stderrTTY === true,
      columns: ctx.columns,
      noColorFlag: a?.values['no-color'] === true,
      asciiFlag: a?.values.ascii === true,
    });
    this.progress = new Progress(this.ui, (t) => ctx.stderr.write(t), !this.json);
  }
  /** Lines of a table or box, printed in human mode. */
  lines(lines: readonly string[]): void {
    for (const l of lines) this.info(l);
  }
  /** Human-readable line (suppressed with --json). */
  info(line = ''): void {
    if (!this.json) this.ctx.stdout.write(line + '\n');
  }
  /** Always goes to stderr; also reported in the JSON result. */
  warn(line: string): void {
    this.warnings.push(line);
    this.progress.clear();
    this.ctx.stderr.write(`${this.ui.paint('warn', 'warning:')} ${line}\n`);
  }
  /** Diagnostic progress on stderr (human mode only). */
  note(line: string): void {
    if (!this.json) {
      this.progress.clear();
      this.ctx.stderr.write(line + '\n');
    }
  }
  /** Final machine-readable result (only with --json). */
  done(data: Record<string, unknown>): void {
    if (this.json) {
      this.ctx.stdout.write(jsonText({ ok: true, ...data, ...(this.warnings.length ? { warnings: this.warnings } : {}) }) + '\n');
    }
  }
  /** One JSON object per line (watch). */
  event(data: Record<string, unknown>): void {
    this.ctx.stdout.write(JSON.stringify(data, (_k, x) => (typeof x === 'bigint' ? x.toString() : x)) + '\n');
  }
}

// ---------------------------------------------------------------------------
// Files

const FILE_MODE = 0o600;

export async function readTextFile(ctx: Ctx, path: string, what = 'file'): Promise<string> {
  try {
    return await ctx.fs.readFile(path);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    throw invalidInput('FILE_READ', `Cannot read ${what} "${path}"${code ? ` (${code})` : ''}.`);
  }
}

/**
 * Writes an output file with mode 0600, atomically (temp file, then rename), and never over an
 * existing file unless `force` is set.
 */
export async function writeOutputFile(ctx: Ctx, path: string, data: string, opts: { force?: boolean } = {}): Promise<void> {
  const existing = await ctx.fs.stat(path);
  if (existing && !opts.force) throw refused('EXISTS', `"${path}" already exists. Choose another name, or pass --force to overwrite it.`);
  await replaceFile(ctx, path, data);
}

/** Atomic replace (temp + rename), used for files this tool owns, such as the payout report. */
export async function replaceFile(ctx: Ctx, path: string, data: string): Promise<void> {
  const tmp = `${path}.tmp-${randomBytes(6).toString('hex')}`;
  await ctx.fs.writeFile(tmp, data, { mode: FILE_MODE, exclusive: true });
  try {
    await ctx.fs.rename(tmp, path);
  } catch (e) {
    await ctx.fs.unlink(tmp).catch(() => undefined);
    throw e;
  }
}

/** Default output name like `dogejs-build-20260101-120000.json`, from the injected clock. */
export function defaultName(ctx: Ctx, stem: string, ext = 'json'): string {
  const d = new Date(ctx.now()).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, '').replace('T', '-');
  return `dogejs-${stem}-${d}.${ext}`;
}
