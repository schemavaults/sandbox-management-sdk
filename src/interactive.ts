import type { ProviderInteractiveOptions, ProviderSandbox } from "./provider.js";
import type { ArgvCommand, InteractiveSession, InteractiveStartMessage, NormalizedCommand } from "./types.js";

/** How a provider talks to an open terminal. See `createInteractiveSession`. */
export interface InteractiveTransport {
  /** Send input to the terminal. */
  write(data: Uint8Array): void;
  resize(cols: number, rows: number): void;
  /** Disconnect. Called at most once, and only while the session is open. */
  close(): void;
}

export interface InteractiveSessionController {
  /** The session to resolve `openInteractive` with. */
  readonly session: InteractiveSession;
  readonly ended: boolean;
  /** Deliver terminal output to `session.output`. Ignored once the session has ended. */
  output(data: Uint8Array): void;
  /**
   * End the session: resolve `exited` with `exitCode`, and close `output`, or
   * error it with `error` if one is given. Only the first call counts.
   */
  end(exitCode: number | null, error?: unknown): void;
}

/**
 * Builds an `InteractiveSession` on top of a provider's transport. The
 * provider feeds terminal output in with `output` and calls `end` when the
 * connection closes. The session handles the rest: it encodes string input,
 * ignores calls once ended, and closes on `signal` or when the reader cancels
 * `output`.
 */
export function createInteractiveSession(
  transport: InteractiveTransport,
  signal?: AbortSignal,
): InteractiveSessionController {
  const encoder = new TextEncoder();
  let ended = false;
  let readable = true;
  let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
  let resolveExited: (exitCode: number | null) => void = () => undefined;

  const exited = new Promise<number | null>((resolve) => {
    resolveExited = resolve;
  });
  const output = new ReadableStream<Uint8Array>({
    start(controller) {
      stream = controller;
    },
    cancel() {
      readable = false;
      session.close();
    },
  });

  const end = (exitCode: number | null, error?: unknown): void => {
    if (ended) return;
    ended = true;
    signal?.removeEventListener("abort", onAbort);
    if (readable) {
      readable = false;
      if (error === undefined) stream?.close();
      else stream?.error(error);
    }
    resolveExited(exitCode);
  };

  const session: InteractiveSession = {
    output,
    exited,
    write(data) {
      if (!ended) transport.write(typeof data === "string" ? encoder.encode(data) : data);
    },
    resize(cols, rows) {
      if (!ended) transport.resize(cols, rows);
    },
    close() {
      if (ended) return;
      transport.close();
      end(null);
    },
  };

  const onAbort = () => session.close();
  if (signal?.aborted) session.close();
  else signal?.addEventListener("abort", onAbort, { once: true });

  return {
    session,
    get ended() {
      return ended;
    },
    output(data) {
      if (readable && data.length > 0) stream?.enqueue(data);
    },
    end,
  };
}

/** The `start` message of a `"vercel-sandbox"` endpoint, for `command` in `sandbox`. */
export function interactiveStartMessage(
  sandbox: ProviderSandbox,
  command: NormalizedCommand,
  options: Pick<ProviderInteractiveOptions, "cols" | "rows">,
): InteractiveStartMessage {
  const env = { TERM: "xterm-256color", ...sandbox.spec.env, ...command.env };
  return {
    type: "start",
    command: command.cmd,
    args: command.args,
    env: Object.entries(env).map(([key, value]) => `${key}=${value}`),
    cwd: command.cwd,
    cols: options.cols,
    rows: options.rows,
  };
}

/**
 * Picks the user's shell as a terminal emulator would: `$SHELL`, else the
 * login shell in the passwd database, else `sh`. Not a login shell, so
 * `/etc/profile` cannot reset a `PATH` set in `spec.env`.
 */
const INTERACTIVE_SHELL_SCRIPT = `shell="\${SHELL:-}"
if [ -z "$shell" ]; then
  entry="$(getent passwd "$(id -u)" 2>/dev/null)"
  shell="\${entry##*:}"
fi
case "\${shell##*/}" in nologin|false) shell= ;; esac
[ -x "$shell" ] || shell=sh
exec "$shell" -i`;

/** What `openInteractive` runs when no `command` is given. */
export const DEFAULT_INTERACTIVE_COMMAND: ArgvCommand = { cmd: "sh", args: ["-c", INTERACTIVE_SHELL_SCRIPT] };
