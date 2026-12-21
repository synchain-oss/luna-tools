import { EXIT, ToolError } from './errors.mjs';

export const SIGNAL_EXIT = { SIGINT: EXIT.SIGINT, SIGTERM: EXIT.SIGTERM };

/**
 * Turn SIGINT / SIGTERM into a cooperative abort instead of an immediate exit.
 *
 * The first signal aborts `state.signal` (its reason is a ToolError with code `interrupted`), so
 * whatever the command is waiting on throws, runs its cleanup, and returns normally. The caller
 * then exits with `state.exitCode` (130 / 143). A second signal exits at once.
 *
 * `proc`, `write` and `exit` are injectable so tests do not have to signal a real process.
 */
export function watchSignals(
  proc = process,
  { write = (text) => process.stderr.write(text), exit = (code) => process.exit(code) } = {},
) {
  const controller = new AbortController();
  const state = {
    signal: controller.signal,
    received: null,
    exitCode: null,
    dispose: () => undefined,
  };
  const handlers = new Map();

  for (const [name, code] of Object.entries(SIGNAL_EXIT)) {
    const handler = () => {
      if (state.received) {
        write(`Received ${name} again; exiting now. Run "luna-tools clean" to remove any leftover scratch session.\n`);
        exit(code);
        return;
      }
      state.received = name;
      state.exitCode = code;
      write(`Received ${name}; cleaning up before exit (send it again to exit immediately).\n`);
      controller.abort(new ToolError('interrupted', `Interrupted by ${name}.`, code));
    };
    handlers.set(name, handler);
    proc.on(name, handler);
  }

  state.dispose = () => {
    for (const [name, handler] of handlers) proc.off(name, handler);
  };
  return state;
}
