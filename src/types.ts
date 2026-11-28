/** Shared types: the injected context, exit codes and the CLI error class. */

export interface Writer {
  write(chunk: string): void;
}

export interface FileStat {
  /** Full st_mode (permission bits in the low 9 bits). */
  mode: number;
  isFile: boolean;
}

export interface FsLike {
  readFile(path: string): Promise<string>;
  /** `exclusive: true` fails if the file exists (O_EXCL). `mode` is applied at creation. */
  writeFile(path: string, data: string, opts: { mode: number; exclusive: boolean }): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  /** Null when the path does not exist. */
  stat(path: string): Promise<FileStat | null>;
  unlink(path: string): Promise<void>;
}

export interface PromptLike {
  /** Ask one line. `hidden` must not echo the answer. Null: no answer possible (EOF, no terminal). */
  ask(question: string, opts?: { hidden?: boolean }): Promise<string | null>;
}

export interface StdinLike {
  isTTY: boolean;
  readAll(): Promise<string>;
}

export type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

/** Everything a command may touch. Nothing else (no process, no globals) is used by the commands. */
export interface Ctx {
  argv: string[];
  stdin: StdinLike;
  stdout: Writer;
  stderr: Writer;
  env: Record<string, string | undefined>;
  fs: FsLike;
  fetch: FetchFn;
  now: () => number;
  prompt: PromptLike;
  /** Optional abort (Ctrl-C) for long-running commands such as `watch`. */
  signal?: AbortSignal;
  /** Is stdout a terminal? Decides colour, symbols and box lines. Default false (plain text). */
  stdoutTTY?: boolean;
  /** Is stderr a terminal? Decides whether the progress line is shown. Default false. */
  stderrTTY?: boolean;
  /** Terminal width in columns, if known. */
  columns?: number;
}

/** Context handed to commands: the injected one plus the per-run secret registry used for redaction. */
export interface RunCtx extends Ctx {
  secrets: Set<string>;
}

export const EXIT = {
  OK: 0,
  /** Runtime failure: backend unreachable, broadcast rejected, invalid address in `address check`, signature invalid. */
  FAILURE: 1,
  /** Bad command line. */
  USAGE: 2,
  /** A safety rule or fee guard refused the operation. Nothing was sent or written. */
  REFUSED: 3,
  /** An input file or CSV is malformed, tampered with or inconsistent. */
  INVALID_INPUT: 4,
  /** `watch` timed out. */
  TIMEOUT: 5,
  /** `payout` finished with some rows unpaid. */
  PARTIAL: 6,
} as const;

export class CliError extends Error {
  readonly exitCode: number;
  readonly code: string;
  constructor(exitCode: number, code: string, message: string) {
    super(message);
    this.name = 'CliError';
    this.exitCode = exitCode;
    this.code = code;
  }
}

export const usageError = (message: string): CliError => new CliError(EXIT.USAGE, 'USAGE', message);
export const refused = (code: string, message: string): CliError => new CliError(EXIT.REFUSED, code, message);
export const invalidInput = (code: string, message: string): CliError => new CliError(EXIT.INVALID_INPUT, code, message);
