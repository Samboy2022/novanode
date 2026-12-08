/**
 * Serialised form of a {@link NovaError} (03 §1.3). Safe to send across `postMessage`.
 */
export interface NovaErrorJSON {
  /** Node code (`ENOENT`) or NovaNode code (`ERR_…`). */
  code: string;
  /** One sentence. Node codes keep Node's exact wording. */
  message: string;
  /** What to do next, one sentence. */
  hint?: string;
  pid?: number;
  path?: string;
  syscall?: string;
  details?: Record<string, unknown>;
  /** Link to the error's docs page. */
  docs?: string;
}

/**
 * The single error type thrown by NovaNode's public API (03 §1 "Errors are data").
 * The full catalogue and Node error factories are added by S1.4.
 */
export class NovaError extends Error {
  readonly code: string;
  readonly hint: string | undefined;
  readonly pid: number | undefined;
  readonly path: string | undefined;
  readonly syscall: string | undefined;
  readonly details: Record<string, unknown> | undefined;
  readonly docs: string | undefined;

  constructor(init: NovaErrorJSON, options?: { cause?: unknown }) {
    super(init.message, options);
    this.name = 'NovaError';
    this.code = init.code;
    this.hint = init.hint;
    this.pid = init.pid;
    this.path = init.path;
    this.syscall = init.syscall;
    this.details = init.details;
    this.docs = init.docs;
  }

  /** Lossless serialisation to {@link NovaErrorJSON}. */
  toJSON(): NovaErrorJSON {
    const out: NovaErrorJSON = { code: this.code, message: this.message };
    if (this.hint !== undefined) out.hint = this.hint;
    if (this.pid !== undefined) out.pid = this.pid;
    if (this.path !== undefined) out.path = this.path;
    if (this.syscall !== undefined) out.syscall = this.syscall;
    if (this.details !== undefined) out.details = this.details;
    if (this.docs !== undefined) out.docs = this.docs;
    return out;
  }

  /** Rebuilds a {@link NovaError} from its JSON form. */
  static fromJSON(json: NovaErrorJSON): NovaError {
    return new NovaError(json);
  }
}
