import { EXIT, ToolError } from './errors.mjs';

export const SIGNAL_EXIT = { SIGINT: EXIT.SIGINT, SIGTERM: EXIT.SIGTERM };

/**
 * Turn SIGINT / SIGTERM into a cooperative abort instead of an immediate exit.
 *
 * The first signal aborts `state.signal` (its reason is a ToolError with code `interrupted`), so
 * whatever the command is waiting on throws, runs its cleanup, and returns normally. The run then
 * ends with `state.exitCode` (130 / 143). A second signal exits at once.
 *
 * `state.watchInput(stream)` makes the end of a stream such a request too (--exit-with-stdin).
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
    watchInput: () => undefined,
    dispose: () => undefined,
  };
  const handlers = new Map();
  let signalled = false;
  let disposed = false;

  const stop = (what, code) => {
    state.received = what;
    state.exitCode = code;
    controller.abort(new ToolError('interrupted', `Interrupted by ${what}.`, code));
  };

  for (const [name, code] of Object.entries(SIGNAL_EXIT)) {
    const handler = () => {
      if (signalled) {
        write(`Received ${name} again; exiting now. Run "luna-tools clean" to remove any leftover scratch session.\n`);
        exit(code);
        return;
      }
      signalled = true;
      write(`Received ${name}; cleaning up before exit (send it again to exit immediately).\n`);
      if (!state.received) stop(name, code);
    };
    handlers.set(name, handler);
    proc.on(name, handler);
  }

  // The end of the input never forces an exit, before or after a signal: Ctrl+C reaches the caller
  // as well, and a caller that then exits also ends this input while the cleanup is running.
  state.watchInput = (input) => {
    const onEnd = () => {
      if (state.received || disposed) return;
      write('Standard input ended; cleaning up before exit.\n');
      stop('the end of standard input', EXIT.STDIN_END);
    };
    // A caller that was killed can show up as a read error instead of an end.
    for (const event of ['end', 'close', 'error']) input.on(event, onEnd);
    input.resume();
  };

  state.dispose = () => {
    disposed = true;
    for (const [name, handler] of handlers) proc.off(name, handler);
  };
  return state;
}
