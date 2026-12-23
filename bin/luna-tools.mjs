#!/usr/bin/env node
import { writeSync } from 'node:fs';
import { jsonOutput, runCli } from '../src/cli.mjs';
import { watchSignals } from '../src/signals.mjs';

const argv = process.argv.slice(2);

// A caller that goes away takes its ends of these pipes along. Without a listener the next write
// would end the process with an uncaught EPIPE, before the scratch session is cleaned up.
for (const stream of [process.stdout, process.stderr]) stream.on('error', () => undefined);

// The SDK also reads on the side, and nobody handles it when such a read fails. That must not end the
// process, with the scratch session open: whatever a command waits for reports its own errors.
process.on('unhandledRejection', (err) => process.stderr.write(`[luna] ${err?.message ?? err}\n`));

// SIGINT / SIGTERM do not kill the process: they ask the running command to stop and clean up,
// and the exit code below reports the signal once that is done. A second signal exits at once.
const interrupt = watchSignals(process, {
  exit: (code) => {
    if (argv.includes('--json')) {
      const message = 'Stopped at once by a second signal, before the cleanup had ended. Run "luna-tools clean".';
      try {
        writeSync(1, jsonOutput({ error: { code: 'interrupted', message } }));
      } catch {
        // Nobody reads it any more.
      }
    }
    process.exit(code);
  },
});

const result = await runCli(argv, { signal: interrupt.signal, watchStdin: () => interrupt.watchInput(process.stdin) });
if (result.stdout) process.stdout.write(result.stdout);
if (result.stderr) process.stderr.write(result.stderr);
interrupt.dispose();

// The command has finished and cleaned up. When a wait was abandoned (an interrupt, a lost
// connection), the SDK can still hold a timer of up to a minute; do not sit through it. Leave
// once the output has been handed to the OS.
const flushed = (stream) => new Promise((resolve) => stream.write('', resolve));
await Promise.all([flushed(process.stdout), flushed(process.stderr)]);
process.exit(result.exitCode);
