import { readFileSync } from 'node:fs';
import { helpText, parseArgs } from './args.mjs';
import { formatClean, runClean } from './commands/clean.mjs';
import { formatDevices, runDevices } from './commands/devices.mjs';
import { formatPlugins, runPlugins } from './commands/plugins.mjs';
import { formatRender, runRender } from './commands/render.mjs';
import { formatStatus, runStatus } from './commands/status.mjs';
import { EXIT, errorInfo, errorTag, exitCodeOf } from './errors.mjs';

const COMMANDS = {
  status: { run: runStatus, format: formatStatus },
  plugins: { run: runPlugins, format: formatPlugins },
  devices: { run: runDevices, format: formatDevices },
  render: { run: runRender, format: formatRender },
  clean: { run: runClean, format: formatClean },
};

/** Goes up when a caller that reads the JSON would have to change (docs/JSON.md). */
export const OUTPUT_VERSION = 1;
const TOOL_VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

/** The one JSON object a run prints with --json. Nothing else may write to stdout. */
export function jsonOutput({ command = null, versions = {}, data, error = null }) {
  return `${JSON.stringify({
    outputVersion: OUTPUT_VERSION,
    ok: !error,
    command,
    versions: { lunaTools: TOOL_VERSION, luna: versions.luna ?? null, sdk: versions.sdk ?? null },
    ...data,
    error,
  })}\n`;
}

/**
 * Run one command line. `ctx.signal` is an AbortSignal that aborts on SIGINT/SIGTERM (see
 * signals.mjs); `ctx.notice` receives progress notes meant for stderr while the command runs;
 * `ctx.watchStdin` is called only with --exit-with-stdin, and only then may stdin be touched.
 */
export async function runCli(argv, ctx = {}) {
  const json = argv.includes('--json');
  // withLuna() fills in what it learns, so that a failure can still say what it was talking to.
  const versions = {};
  let opts;
  let data;
  let error;
  let exitCode;
  try {
    opts = parseArgs(argv);
    if (opts.help) {
      const help = helpText();
      return { exitCode: EXIT.OK, stdout: json ? jsonOutput({ data: { help } }) : help, stderr: '' };
    }
    if (opts.exitWithStdin) ctx.watchStdin?.();
    ({ exitCode, data } = await COMMANDS[opts.command].run({ ...opts, versions, signal: ctx.signal, notice: ctx.notice }));
    error = data.error;
  } catch (err) {
    exitCode = exitCodeOf(err);
    error = errorInfo(err);
  }

  // Asked to stop: the exit code says so even if the command had already ended or failed by then,
  // and the JSON has to agree with the exit code.
  if (opts && ctx.signal?.aborted && error?.code !== 'interrupted') {
    const stop = errorInfo(ctx.signal.reason);
    if (error) stop.message += ` Before that: ${errorTag(error)} ${error.message}`;
    error = stop;
    exitCode = exitCodeOf(ctx.signal.reason);
  }

  if (json) {
    // 0.1.0 had the code and message of a command without a result at the top level; still there.
    const body = data ?? { code: error.code, message: error.message };
    return { exitCode, stdout: jsonOutput({ command: opts?.command, versions, data: body, error }), stderr: '' };
  }
  if (data) return { exitCode, stdout: `${COMMANDS[opts.command].format(data)}\n`, stderr: '' };
  return { exitCode, stdout: '', stderr: `Error ${errorTag(error)}: ${error.message}\n` };
}
