// Preloaded (`node --import`) into a child running bin/luna-tools.mjs, so a test can deliver
// SIGINT / SIGTERM to the real entry point on every platform, Windows included, where
// child.kill('SIGINT') would simply terminate the process.
//
// A byte on stdin makes the process emit the signal to its own handlers: "I" is SIGINT, "T" SIGTERM.
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  for (const ch of chunk) {
    if (ch === 'I') process.emit('SIGINT');
    if (ch === 'T') process.emit('SIGTERM');
  }
});
process.stdin.unref?.();
