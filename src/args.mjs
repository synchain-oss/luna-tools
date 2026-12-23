import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EXIT, ToolError } from './errors.mjs';

export const DEFAULT_URL = 'ws://127.0.0.1:4718';
export const DEFAULT_SETTLE_SEC = 2;
export const DEFAULT_PLUGIN_TIMEOUT_SEC = 60;
// Timers of more than 2^31 ms fire at once. A day leaves room for sums, and for twice --seconds.
const MAX_SEC = 86_400;
export const DEFAULT_SCRATCH_DIR = () => join(tmpdir(), 'luna-tools-scratch');

export function helpText() {
  return `Usage: luna-tools <command> [options]

Commands:
  status                 Show LUNA version, buffer size, audio engine, active driver, and open session count
  plugins <pattern>      Search /plugins and check LUNA's VST3 plugin cache for matching entries
  devices                List connected audio drivers and device outputs (read-only)
  render                 Render a WAV through plugin insert(s) in a temporary scratch session
  clean                  Remove leftover scratch sessions and folders created by luna-tools

Global options:
  --url <ws-url>         LUNA WebSocket URL (default: ${DEFAULT_URL})
  --sdk <dir>            Path to LUNA Builder SDK dist directory (or set LUNA_SDK env var)
  --json                 Print a single JSON object to stdout, whatever happens (docs/JSON.md)
  --exit-with-stdin      Stop and clean up, as for SIGINT, when standard input ends (exit code ${EXIT.STDIN_END})
  -h, --help             Show this help message

plugins options:
  --cache <file>         Override the VST3 plugin cache JSON file path

render options:
  --wav <in.wav>         Input WAV file (required)
  --out <out.wav>        Output WAV file (required; must not already exist)
  --insert <pluginId>    Plugin ID to insert on the track (repeatable, applied in order)
  --realtime             Bounce in real time instead of offline
  --seconds <N>          Bounce duration in seconds (default: input WAV duration)
  --plugin-timeout <N>   Seconds the plugins may take to load, all together (default: ${DEFAULT_PLUGIN_TIMEOUT_SEC})
  --settle <N>           Seconds to wait before bouncing (default: ${DEFAULT_SETTLE_SEC})
  --keep                 Keep the scratch session instead of closing and deleting it
  --scratch-dir <dir>    Directory for scratch sessions (default: OS temp dir / luna-tools-scratch)

clean options:
  --scratch-dir <dir>    Directory to check for scratch sessions (default: OS temp dir / luna-tools-scratch)

Exit codes:
  0    Success
  1    Command ran, but the result indicates failure (e.g. plugin not listed, foreign session open, cleanup failed)
  2    Usage error
  3    Cannot connect to LUNA, lost the connection, or SDK missing or unloadable
  4    Standard input ended, with --exit-with-stdin (cleanup runs first)
  130  Interrupted by SIGINT (cleanup runs first; a second signal exits immediately)
  143  Interrupted by SIGTERM (same)
`;
}

function takeValue(argv, index, flag) {
  const value = argv[index + 1];
  if (value === undefined) {
    throw new ToolError('bad_args', `Missing value for ${flag}`, EXIT.USAGE);
  }
  // An empty value (say, an unset shell variable) must not turn into "the current directory",
  // and a following option must not be swallowed as this option's value.
  if (value.trim() === '') {
    throw new ToolError('bad_args', `Missing value for ${flag}: the value is empty`, EXIT.USAGE);
  }
  if (value.startsWith('--')) {
    throw new ToolError('bad_args', `Missing value for ${flag}: the next argument is the option "${value}"`, EXIT.USAGE);
  }
  return value;
}

function refuseHuge(num, raw, flag) {
  if (num > MAX_SEC) throw new ToolError('bad_args', `${flag} must be at most ${MAX_SEC}, got "${raw}"`, EXIT.USAGE);
  return num;
}

function parsePositiveNumber(raw, flag) {
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) {
    throw new ToolError('bad_args', `${flag} must be a positive number, got "${raw}"`, EXIT.USAGE);
  }
  return refuseHuge(num, raw, flag);
}

function parseNonNegativeNumber(raw, flag) {
  const num = Number(raw);
  if (!Number.isFinite(num) || num < 0) {
    throw new ToolError('bad_args', `${flag} must be a non-negative number, got "${raw}"`, EXIT.USAGE);
  }
  return refuseHuge(num, raw, flag);
}

export function parseArgs(argv) {
  const opts = {
    command: null,
    url: DEFAULT_URL,
    sdk: undefined,
    json: false,
    exitWithStdin: false,
    help: false,
    positionals: [],
    cache: undefined,
    wav: undefined,
    out: undefined,
    inserts: [],
    realtime: false,
    seconds: undefined,
    settleSec: DEFAULT_SETTLE_SEC,
    pluginTimeoutSec: DEFAULT_PLUGIN_TIMEOUT_SEC,
    keep: false,
    scratchDir: undefined,
  };

  let i = 0;
  while (i < argv.length) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
      i += 1;
      continue;
    }
    if (arg === '--json') {
      opts.json = true;
      i += 1;
      continue;
    }
    if (arg === '--exit-with-stdin') {
      opts.exitWithStdin = true;
      i += 1;
      continue;
    }
    if (arg === '--url') {
      opts.url = takeValue(argv, i, arg);
      i += 2;
      continue;
    }
    if (arg === '--sdk') {
      opts.sdk = takeValue(argv, i, arg);
      i += 2;
      continue;
    }
    if (arg === '--cache') {
      opts.cache = takeValue(argv, i, arg);
      i += 2;
      continue;
    }
    if (arg === '--wav') {
      opts.wav = takeValue(argv, i, arg);
      i += 2;
      continue;
    }
    if (arg === '--out') {
      opts.out = takeValue(argv, i, arg);
      i += 2;
      continue;
    }
    if (arg === '--insert') {
      opts.inserts.push(takeValue(argv, i, arg));
      i += 2;
      continue;
    }
    if (arg === '--realtime') {
      opts.realtime = true;
      i += 1;
      continue;
    }
    if (arg === '--seconds') {
      opts.seconds = parsePositiveNumber(takeValue(argv, i, arg), arg);
      i += 2;
      continue;
    }
    if (arg === '--plugin-timeout') {
      opts.pluginTimeoutSec = parsePositiveNumber(takeValue(argv, i, arg), arg);
      i += 2;
      continue;
    }
    if (arg === '--settle') {
      opts.settleSec = parseNonNegativeNumber(takeValue(argv, i, arg), arg);
      i += 2;
      continue;
    }
    if (arg === '--keep') {
      opts.keep = true;
      i += 1;
      continue;
    }
    if (arg === '--scratch-dir') {
      opts.scratchDir = takeValue(argv, i, arg);
      i += 2;
      continue;
    }
    if (arg.startsWith('-')) {
      throw new ToolError('bad_args', `Unknown option: ${arg}`, EXIT.USAGE);
    }
    if (!opts.command) {
      opts.command = arg;
    } else {
      opts.positionals.push(arg);
    }
    i += 1;
  }

  if (opts.help) return opts;

  if (!opts.command) {
    throw new ToolError('bad_args', 'Missing command. Use --help for usage.', EXIT.USAGE);
  }

  switch (opts.command) {
    case 'status':
    case 'devices':
      if (opts.positionals.length > 0) {
        throw new ToolError('bad_args', `${opts.command} does not take positional arguments`, EXIT.USAGE);
      }
      break;
    case 'plugins':
      if (opts.positionals.length !== 1 || !opts.positionals[0].trim()) {
        throw new ToolError('bad_args', 'plugins requires exactly one <pattern> argument', EXIT.USAGE);
      }
      opts.pattern = opts.positionals[0];
      break;
    case 'render':
      if (opts.positionals.length > 0) {
        throw new ToolError('bad_args', 'render does not take positional arguments', EXIT.USAGE);
      }
      if (!opts.wav) {
        throw new ToolError('bad_args', 'render requires --wav <in.wav>', EXIT.USAGE);
      }
      if (!opts.out) {
        throw new ToolError('bad_args', 'render requires --out <out.wav>', EXIT.USAGE);
      }
      break;
    case 'clean':
      if (opts.positionals.length > 0) {
        throw new ToolError('bad_args', 'clean does not take positional arguments', EXIT.USAGE);
      }
      break;
    default:
      throw new ToolError('bad_args', `Unknown command: ${opts.command}. Use --help for usage.`, EXIT.USAGE);
  }

  return opts;
}
