export const EXIT = {
  OK: 0,
  FAIL: 1,
  USAGE: 2,
  UNAVAILABLE: 3,
  // 128 + signal number, the shell convention for "terminated by signal".
  SIGINT: 130,
  SIGTERM: 143,
};

export class ToolError extends Error {
  constructor(code, message, exitCode = EXIT.FAIL, data) {
    super(message);
    this.name = 'ToolError';
    this.code = code;
    this.exitCode = exitCode;
    if (data !== undefined) this.data = data;
  }
}

/** Map any thrown value to the process exit code it should produce. */
export function exitCodeOf(err) {
  if (err instanceof ToolError) return err.exitCode;
  if (err?.code === 'disconnected') return EXIT.UNAVAILABLE;
  return EXIT.FAIL;
}
