#!/usr/bin/env node
import { runCli } from '../src/cli.mjs';
import { watchSignals } from '../src/signals.mjs';

// SIGINT / SIGTERM do not kill the process: they ask the running command to stop and clean up,
// and the exit code below reports the signal once that is done. A second signal exits at once.
const interrupt = watchSignals(process);

const result = await runCli(process.argv.slice(2), { signal: interrupt.signal });
if (result.stdout) process.stdout.write(result.stdout);
if (result.stderr) process.stderr.write(result.stderr);
interrupt.dispose();

// The command has finished and cleaned up. When a wait was abandoned (an interrupt, a lost
// connection), the SDK can still hold a timer of up to a minute; do not sit through it. Leave
// once the output has been handed to the OS.
const flushed = (stream) => new Promise((resolve) => stream.write('', resolve));
await Promise.all([flushed(process.stdout), flushed(process.stderr)]);
process.exit(interrupt.exitCode ?? result.exitCode);
