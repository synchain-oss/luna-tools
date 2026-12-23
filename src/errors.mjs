export const EXIT = {
  OK: 0,
  FAIL: 1,
  USAGE: 2,
  UNAVAILABLE: 3,
  // --exit-with-stdin: the caller closed standard input, or went away.
  STDIN_END: 4,
  // 128 + signal number, the shell convention for "terminated by signal".
  SIGINT: 130,
  SIGTERM: 143,
};

/**
 * Every error code luna-tools reports, with its exit codes. The table in docs/JSON.md explains
 * them; tests/json-contract.test.mjs keeps this list, that table and the code in step.
 */
export const ERROR_CODES = {
  bad_args: [EXIT.USAGE],
  sdk_missing: [EXIT.UNAVAILABLE],
  sdk_load_failed: [EXIT.UNAVAILABLE],
  not_running: [EXIT.UNAVAILABLE],
  connect_failed: [EXIT.UNAVAILABLE],
  disconnected: [EXIT.UNAVAILABLE],
  session_open: [EXIT.FAIL],
  plugin_not_listed: [EXIT.FAIL],
  plugin_load_failed: [EXIT.FAIL],
  plugin_load_timeout: [EXIT.FAIL],
  import_failed: [EXIT.FAIL],
  render_failed: [EXIT.FAIL],
  render_file_missing: [EXIT.FAIL],
  already_exists: [EXIT.FAIL],
  invalid_response: [EXIT.FAIL],
  identity_mismatch: [EXIT.FAIL],
  no_effect: [EXIT.FAIL],
  session_gone: [EXIT.FAIL],
  not_scratch: [EXIT.FAIL],
  close_failed: [EXIT.FAIL],
  delete_failed: [EXIT.FAIL],
  name_in_use: [EXIT.FAIL],
  not_listed: [EXIT.FAIL],
  cleanup_failed: [EXIT.FAIL],
  luna_error: [EXIT.FAIL],
  internal: [EXIT.FAIL],
  interrupted: [EXIT.STDIN_END, EXIT.SIGINT, EXIT.SIGTERM],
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

/**
 * Any thrown value as `{ code, message, rawCode? }`, with a code from ERROR_CODES. LUNA, the SDK
 * and Node have codes of their own: those go to `rawCode`, so that `code` stays a closed list.
 */
export function errorInfo(err) {
  const message = String(err?.message ?? err);
  if (err instanceof ToolError) {
    return { code: err.code, message, ...(err.data?.rawCode ? { rawCode: err.data.rawCode } : {}) };
  }
  const rawCode = typeof err?.code === 'string' ? err.code : undefined;
  if (rawCode === 'disconnected') return { code: 'disconnected', message };
  // Node's file and network errors name the system call. Without any code it is a bug, or unknown.
  return rawCode && !err.syscall
    ? { code: 'luna_error', message, rawCode }
    : { code: 'internal', message, ...(rawCode ? { rawCode } : {}) };
}

/** Name the step an error of LUNA or the SDK belongs to. An interrupt or a lost connection stays what it is. */
export function stepError(code, what, err) {
  if (err instanceof ToolError || err?.code === 'disconnected') return err;
  const { message, rawCode } = errorInfo(err);
  return new ToolError(code, `${what}: ${message}`, EXIT.FAIL, { rawCode });
}

/** `[code]` for people, with LUNA's own code next to it when there is one. */
export const errorTag = ({ code, rawCode }) => `[${rawCode ? `${code}, ${rawCode}` : code}]`;
