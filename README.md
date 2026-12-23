# luna-tools

[中文](README.zh-CN.md)

Small, product-agnostic CLI utilities for plugin developers using Universal Audio's **LUNA Builder SDK** against a running LUNA instance (`ws://127.0.0.1:4718`).

Also see [docs/FACTS.md](docs/FACTS.md) for behaviors observed on a real LUNA installation.

This is an independent project, not affiliated with or endorsed by Universal Audio. LUNA is a trademark of Universal Audio, Inc. The LUNA Builder SDK is not included; install it yourself under its own license.

## Requirements

- **Node.js >= 22** (zero runtime dependencies)
- A running, signed-in **Universal Audio LUNA** instance
- The **LUNA Builder SDK** (not included in this repository — obtain it directly from Universal Audio)

Point `luna-tools` at the SDK's `dist` directory using either the `LUNA_SDK` environment variable or `--sdk <dir>`:

```sh
export LUNA_SDK=/path/to/luna-sdk/dist
```

On Windows PowerShell:

```powershell
$env:LUNA_SDK = "path\to\luna-sdk\dist"
```

## Commands

Every command accepts:

- `--url <ws-url>` — LUNA WebSocket URL (default: `ws://127.0.0.1:4718`)
- `--sdk <dir>` — path to the LUNA Builder SDK `dist` directory (overrides `LUNA_SDK`)
- `--json` — emit exactly one JSON object to stdout, whatever happens; [docs/JSON.md](docs/JSON.md) describes it and lists every error code
- `--exit-with-stdin` — stop and clean up, as for `SIGINT`, when standard input ends (exit code `4`); without it, standard input is never read
- `-h`, `--help` — show help text

### `luna-tools status`

Reports LUNA's version, `io_buffer_size`, sample rate, audio engine status and type, active driver name(s), and open session count. Foreign session names are never printed.

### `luna-tools plugins <pattern> [--cache <file>]`

Searches `/plugins` (case-insensitive substring match on name or ID) and checks LUNA's VST3 plugin cache (`vst3.json`) for matching bundles.

- Default cache path on Windows: `%LOCALAPPDATA%\Universal Audio\workspace\plugin_cache\vst3.json`.
- Default cache path on macOS (**unverified guess**): `~/Library/Application Support/Universal Audio/workspace/plugin_cache/vst3.json`. Use `--cache <file>` if it differs.

Verdicts:

- `listed` — found in `/plugins` (exit `0`)
- `needs-scan` — present in cache with `scan_state: "new"`; enable VST3 and scan in LUNA Settings → Plug-Ins (exit `1`)
- `scanned-but-not-listed` — present in cache with `scan_state: "scanned"` but absent from `/plugins`; check LUNA logs (exit `1`)
- `not-found` — no match in `/plugins` or cache (exit `1`)

Example:

```sh
luna-tools plugins "My Plugin"
```

### `luna-tools devices`

Read-only listing of connected audio drivers (`/drivers`) and device outputs (`/devices/<id>/outputs`) including channel format (`mono`/`stereo`), `in_use`, and `IOType`.

### `luna-tools render`

Creates a temporary scratch session (`LunaToolsScratch-<timestamp>-<random suffix>`), imports a WAV onto a stereo track, inserts the given plugin(s) in order, bounces the main bus to a WAV file, prints size / duration / peak dBFS, and cleans up the scratch session.

```sh
luna-tools render --wav in.wav --out out.wav --insert com.example.vst3.0123456789abcdef0123456789abcdef
```

Options:

- `--wav <in.wav>` — input WAV file (required)
- `--out <out.wav>` — output WAV file (required; must not already exist)
- `--insert <pluginId>` — plugin ID to insert (repeatable, applied in order)
- `--realtime` — bounce in real time (emits sound through monitors)
- `--seconds <N>` — bounce length in seconds (default: input WAV length)
- `--plugin-timeout <N>` — seconds the plugins may take to load, all together (default: `60`)
- `--settle <N>` — seconds to wait before bouncing (default: `2`)
- `--keep` — leave the scratch session open and intact
- `--scratch-dir <dir>` — directory for scratch sessions (default: OS temp dir `/luna-tools-scratch`). `render` and `clean` create it if needed and then use its real path (links resolved): that is the path LUNA gets and the path its answers are checked against.

`--seconds`, `--plugin-timeout` and `--settle` take at most `86400` (a day). An export that has not finished after twice its length plus 60 seconds is aborted.

Plugins run with their default settings: `render` cannot set plugin parameters yet.

Before it creates anything, `render` prints one line to stderr with the scratch session's name, package UID and scratch directory, and the `clean` command to use if the run is cut short.

Safety guarantees:

- Refuses to run if any other session is open in LUNA. The tool assumes `new_session` closes the session that is open (not verified, see [FACTS entry 12](docs/FACTS.md)), so it guards against that. It looks again right before it loads the scratch session, because that closes the open one too, according to the SDK. A session you open at that very moment can still be closed, so leave LUNA alone while `render` runs.
- Only ever operates on the scratch session it created. Before it saves, closes or deletes anything, it checks both the package UID and the name. While LUNA does not name the package of the new session yet, the UID that LUNA gave the session itself takes its place.
- The same check guards closing the session, deleting its workspace entry and removing its folder, because a successful `delete_session` can remove the folder itself ([FACTS entry 7](docs/FACTS.md)): the name has exactly the format `render` generates; the path LUNA reports is exactly `<scratch dir>/<name>/<name>.luna` (for an open session, also `<scratch dir>/<name>`), compared without case and with either slash on Windows; and `<scratch dir>/<name>` on disk, if it exists, is a real directory (not a symbolic link or junction) whose real parent is the scratch directory. If any of this fails, nothing is closed or deleted, and the failure is reported.
- The workspace entry is deleted only while no other workspace entry or open session in LUNA has the same name (compared without case on Windows and macOS). If LUNA answers with a full page of matches, or an open session's name cannot be read (including one LUNA reports only as the focused session), the name counts as taken. If the connection is lost while LUNA is being asked, nothing more is deleted (exit code `3`).
- Exports nothing unless LUNA reports every requested plugin as loaded, switched on, and without an error or a license error, right before the export.
- Looks for a file at `--out` when it starts and again right before the export, and exports nothing if there is one.
- Only ever aborts the export it started itself. `/renders` is shared by all of LUNA, so exports started by anything else are left alone.
- Cleans up (closes and deletes the scratch session) after success, after a failure, and after `SIGINT` / `SIGTERM` (unless `--keep`). The first `SIGINT` / `SIGTERM` stops whatever is waiting for LUNA at once (connecting included), the cleanup runs, and the process then exits with `130` / `143`; a second signal exits immediately. If the connection to LUNA is lost, the output still names the session that may be left behind, and the exit code is `3`.
- With `--exit-with-stdin`, the same cleanup runs when the program that started `luna-tools` closes its standard input, ends, or is killed. A program on Windows needs this: it has no way to send `SIGINT`. Exception: a Node.js program on Windows that ends in any way kills `luna-tools` before it can clean up, unless it started it with `detached: true` ([details](docs/JSON.md#stopping-a-run)).
- A forcibly killed process (`kill -9`, ending the process on Windows, power loss) cannot clean up: its scratch session stays open in LUNA. Run `luna-tools clean` to remove it.
- Handles the Windows LUNA 3.1.3 quirk where `delete_session` sometimes returns `device.database_error` after removing the workspace row (see [FACTS entry 7](docs/FACTS.md)); the leftover folder is removed only if it still passes the check above and LUNA has no other entry or open session of that name.
- Deletes nothing it cannot check: if LUNA's workspace lists no entry for the scratch session (with its package UID and name), no `delete_session` is sent and its folder is left as it is. The session is still closed, and the output says "no workspace entry found, so nothing was deleted" and names the `clean` command to run (in `--json`: `cleanup.deleted: false`, `cleanup.reason: "not_listed"`). Because something is left behind, the exit code is `1`.

### `luna-tools clean [--scratch-dir <dir>]`

Finds leftover scratch sessions directly inside the scratch directory (and matching folders on disk) and removes them. Everything it closes or deletes has to pass the same check as in `render` (see its safety guarantees above).

Scratch sessions are disposable. Do not keep work in them, and do not rename them in LUNA: workspace entries can only be looked up by name, so a later `clean` may treat the folder of a renamed scratch session as a leftover and delete it.

- An open session counts as a luna-tools scratch session only if its name has exactly the format `render` generates (`LunaToolsScratch-<UTC timestamp>-<4 hex digits>`) **and** its package folder is the directory of that name directly inside the scratch directory, and that folder (if it exists) is a real directory, not a link or junction. Such a session (for example one left open by a killed `render`) is saved, closed and then deleted.
- If any other session is open in LUNA, including one that matches only the name or only the path, `clean` reports leftovers only and does not modify or delete anything.
- A workspace entry is deleted only if its name has exactly the format above and its path is exactly `<scratch dir>/<name>/<name>.luna`. Entries in the scratch directory that only look similar (a name that merely starts with `LunaToolsScratch-`, a folder nested one level deeper) are left alone and reported.
- A session's folder is dealt with only after its workspace entry is gone. A successful `delete_session` usually removes the folder itself; if it is still there (after `device.database_error`), `clean` removes it, subject to the same check. If deleting the entry fails, the folder stays and the failure is reported (exit code `1`). If LUNA lists no entry for an open scratch session that `clean` closed, nothing of it is deleted, and that is reported as a failure (exit code `1`). "Removed folders" lists only the folders `clean` removed itself.
- A folder on disk that has no workspace entry is deleted only if LUNA has no entry or open session of that name anywhere (compared without case on Windows and macOS; a full page of matches, or an open session whose name cannot be read, counts as "in use") and its name has exactly the format above. Folders that merely start with `LunaToolsScratch-`, and folders that cannot be inspected (for example for lack of permission), are left alone and reported.
- If the connection to LUNA is lost at any step, `clean` stops at once and exits with `3`. An interrupt stops it at once, also while it is still looking for leftovers or waiting for LUNA while it closes or deletes a session (exit code `130` / `143`). After an interrupt or a lost connection nothing more is saved, closed, deleted or removed, even if LUNA's answer about it came back. (`render` is different: after an interrupt it still closes and deletes its own scratch session.)

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Success |
| `1` | Command ran, but the result indicates failure (e.g. plugin not listed, foreign session open, cleanup failed) |
| `2` | Usage error (including an option whose value is empty or looks like another option, and an input WAV that is missing or unusable) |
| `3` | Cannot connect to LUNA, the connection was lost, or the SDK is missing or cannot be loaded; the [error code](docs/JSON.md#error-codes) says which |
| `4` | Standard input ended, with `--exit-with-stdin` (after cleanup) |
| `130` | Interrupted by `SIGINT` (after cleanup) |
| `143` | Interrupted by `SIGTERM` (after cleanup) |

## Tests

Tests that need no SDK run with:

```sh
node --test
```

They cover the argument parser, the WAV reader, the path and delete-safety logic (including symbolic links and, on Windows, junctions), the exit codes, the JSON output and its error codes, the signal handling, and the `render` and `clean` logic against an in-memory stand-in for LUNA.

Integration tests against the built-in fake LUNA WebSocket server (which, as LUNA does, creates the session folders on disk and removes them again when `delete_session` succeeds) run when `LUNA_SDK` is set; otherwise they are skipped:

```sh
LUNA_SDK=/path/to/luna-sdk/dist node --test
```

## Changes

### 0.2.0

For programs that call `luna-tools` and read its JSON:

- `--json` prints one object in every case, with `outputVersion`, `versions`, and the error in `error` for every command. The [error codes](docs/JSON.md#error-codes) are a fixed list; LUNA's own code is now in `error.rawCode`. `code` and `message` at the top level are still there.
- `render` reports `inserts`, `engine` (buffer size and sample rate before and after the export), `render.nonFiniteSamples`, `cleanup.removed` and `cleanup.leftBehind`. `clean` reports `leftBehind` too.
- `devices` and `status` report `null`, not an empty list, for what LUNA did not say.
- `render` waits for all plugins, up to `--plugin-timeout`. `plugin_load_failed` and `plugin_load_timeout` replace `plugin_gone`.
- `--exit-with-stdin` stops and cleans up when the calling program goes away (exit code `4`).

## License

MIT — see [LICENSE](LICENSE).
