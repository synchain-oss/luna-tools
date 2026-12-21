import { helpText, parseArgs } from './args.mjs';
import { formatClean, runClean } from './commands/clean.mjs';
import { formatDevices, runDevices } from './commands/devices.mjs';
import { formatPlugins, runPlugins } from './commands/plugins.mjs';
import { formatRender, runRender } from './commands/render.mjs';
import { formatStatus, runStatus } from './commands/status.mjs';
import { EXIT, ToolError, exitCodeOf } from './errors.mjs';

const COMMANDS = {
  status: { run: runStatus, format: formatStatus },
  plugins: { run: runPlugins, format: formatPlugins },
  devices: { run: runDevices, format: formatDevices },
  render: { run: runRender, format: formatRender },
  clean: { run: runClean, format: formatClean },
};

/**
 * Run one command line. `ctx.signal` is an AbortSignal that aborts on SIGINT/SIGTERM (see
 * signals.mjs); `ctx.notice` receives progress notes meant for stderr while the command runs.
 */
export async function runCli(argv, ctx = {}) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    const exitCode = err instanceof ToolError ? err.exitCode : EXIT.USAGE;
    const code = err?.code ?? 'bad_args';
    const message = String(err?.message ?? err);
    if (argv.includes('--json')) {
      return { exitCode, stdout: `${JSON.stringify({ ok: false, code, message })}\n`, stderr: '' };
    }
    return { exitCode, stdout: '', stderr: `Error [${code}]: ${message}\n` };
  }

  if (opts.help) {
    return { exitCode: EXIT.OK, stdout: helpText(), stderr: '' };
  }

  const handler = COMMANDS[opts.command];
  try {
    const { exitCode, data } = await handler.run({ ...opts, signal: ctx.signal, notice: ctx.notice });
    const ok = exitCode === EXIT.OK;
    if (opts.json) {
      return {
        exitCode,
        stdout: `${JSON.stringify({ ok, command: opts.command, ...data })}\n`,
        stderr: '',
      };
    }
    return { exitCode, stdout: `${handler.format(data)}\n`, stderr: '' };
  } catch (err) {
    const exitCode = exitCodeOf(err);
    const code = String(err?.code ?? 'internal');
    const message = String(err?.message ?? err);
    if (opts.json) {
      return {
        exitCode,
        stdout: `${JSON.stringify({ ok: false, command: opts.command, code, message })}\n`,
        stderr: '',
      };
    }
    return { exitCode, stdout: '', stderr: `Error [${code}]: ${message}\n` };
  }
}
