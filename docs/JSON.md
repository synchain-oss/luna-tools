# JSON output

For programs that start `luna-tools` as a child process with `--json` and read its answer.

## The object

With `--json`, stdout gets exactly one JSON object, on one line, whatever happens: success, a failure, a usage error, `--help`, an interrupt, even a second signal. Everything else goes to stderr. Only a process that is killed hard, or that crashes, prints no object.

| Field | Content |
| --- | --- |
| `outputVersion` | `1`. It goes up when a field changes its meaning or goes away. New fields can appear without that, so ignore what you do not know. |
| `ok` | `true` exactly when the exit code is `0` |
| `command` | The command, or `null` if the command line was not understood, for `--help`, and after a second signal |
| `versions` | `lunaTools`, `luna` and `sdk`; the last two are `null` while they are not known |
| `error` | `null`, or `{ code, message, rawCode? }`. Every command puts its error here, also when it has a result as well (a plugin that is not listed, a cleanup that failed). `code` is one of the codes below. `rawCode` is the original code of LUNA, the SDK or Node, if there was one; it is for people, and no list of them exists. |

The rest belongs to the command. A command that failed before it had a result also repeats `code` and `message` at the top level, where 0.1.0 had them; use `error`.

Local paths can appear in `message`, `warnings`, `session.scratchDir`, `render.out`, `cleanup.error`, `cleanup.folder` and in the results of `plugins` and `clean`. The other fields of `render` and `status` hold none. The name of an open session that is not a `luna-tools` one is never printed, with one exception: `clean` names folders and workspace entries in the scratch directory whose name starts with `LunaToolsScratch-`, and somebody else's session can have such a name too.

In the results of `devices` and `status`, `null` means that LUNA did not say (for `sampleRate` see [below](#what-render-reports)). An empty list means that LUNA answered and named nothing.

`leftBehind`, in the result of `clean` and in `cleanup` of `render`, is `true` if something of `luna-tools` is still there, or may be. For `clean`, that is something in the given scratch directory or an open session; it does not report closed scratch sessions of other scratch directories, so give it the `--scratch-dir` of the run. `ok` can be `true` at the same time, when nothing failed but a folder or an entry had to stay (`warnings` says why). So check both.

Do not start `clean` while a `render` may be running: it cannot tell the session of that run from a leftover, and closes and deletes it.

## What `render` reports

If `render` fails before it is connected to LUNA, these fields are missing and no scratch session was created.

| Field | Content |
| --- | --- |
| `session.created` | `true` once LUNA was asked to create the scratch session, whose name is `session.name` |
| `session.kept` | `true` if `created` is `true` and `--keep` was given: `luna-tools` neither closed nor deleted the session |
| `inserts` | One entry per `--insert`, in order: `slot`, `pluginId`, `loaded`, and `error` (LUNA's code for an error or a license error, or `null`), as last seen before the export. `loaded` is `false` also if the plugin is switched off, or if LUNA was asked and did not answer in time. Nothing is exported unless every entry is loaded and without an error. A plugin that fails during the export is not noticed. |
| `engine.before`, `engine.after` | `bufferSize` and `sampleRate` right before and right after the export; `null` if the run did not get there. A change that came with the scratch session or a plugin is in both; to see it, run `status` before and after `render` (`status` calls them `ioBufferSize` and `sampleRate`). `bufferSize` is LUNA's preference ([FACTS entry 6](FACTS.md)), or `null` if LUNA did not say. `sampleRate` is the rate of LUNA's devices that are online ([FACTS entry 14](FACTS.md)). It is `null` if none of them reports one, if they differ, or if LUNA did not answer about one of its devices. |
| `render` | The exported file (size, duration, sample rate as written in the file, peak), or `null`. It is there even if the cleanup failed after the export. `nonFiniteSamples` counts the samples that are NaN or infinite; the peak leaves them out. `peakDbfs` is `null` if all other samples are zero (digital silence). |
| `cleanup.removed` | `true` if LUNA closed and deleted the scratch session, and its entry was seen to be gone |
| `cleanup.leftBehind` | `true` if something of this run is still there, or may be: the session (also with `--keep`), its entry, or its folder. Run `luna-tools clean`. |

Of `cleanup`, only these two count; `cleanup.ok` just says that no step failed, which is also so when there was nothing LUNA could delete (`not_listed`).

If `render` is `null` after an export had started, an incomplete file may be at `--out`. `luna-tools` leaves it there, and a second run with the same `--out` ends with `bad_args`, so remove it first.

`luna-tools` does not judge the audio, and a changed buffer size or sample rate is not an error.

## What the other commands report

| Command | Fields |
| --- | --- |
| `status` | `luna` (`name`, `version`), `ioBufferSize`, `sampleRate`, `audioEngine` (`enabled`, `type`, `drivers`), and `openSessions`: `count` (what LUNA lists, without its own background sessions), `scratchCount` (those with a name as `render` generates it) and `otherCount` (all others, and one that LUNA names only as the focused session) |
| `devices` | `drivers` (`id`, `name`, `type`, `numInputs`, `numOutputs`) and `devices` (`id`, `name`, `outputs`); each output has `id`, `name`, `stemFormat`, `inUse` and `ioType`. A device that has neither a name nor outputs is left out. |
| `plugins` | `pattern`, `verdict`, `hint`, `listed` (`id`, `name`, `version`, `format`), and `cache`: `path`, `guessed` (the path is a guess), `found`, `error`, `note` and `matches` |
| `clean` | `scratchDir`; `reportOnly` (another session is open, so nothing was changed) and `foreignOpen` (how many are); what was found: `workspaceSessions` and `diskFolders`; what was done: `closedSessions`, `removedSessions`, `removedFolders` (only those `clean` removed itself) and `failed` (`kind`, `name`, `error`); `leftBehind` and `warnings` |

## Error codes

| Code | Exit code | Meaning |
| --- | --- | --- |
| `bad_args` | 2 | The command line is wrong, the input WAV is missing or unusable, or the output file exists. If it appeared during a `render`, it was not touched, and nothing was exported. |
| `sdk_missing` | 3 | No SDK is configured, or there is none in that directory |
| `sdk_load_failed` | 3 | The SDK was found but could not be loaded |
| `not_running` | 3 | Nothing answers at `--url`: LUNA is not running |
| `connect_failed` | 3 | Something answers at `--url` but no connection came up (LUNA hangs or is still starting, or it is another program), or the SDK could not try, for example because the URL is wrong |
| `disconnected` | 3 | The connection was there and got lost |
| `session_open` | 1 | A session that is not ours is open in LUNA. If it was open before the command started, nothing was changed. If it was opened during a `render`, the scratch session may still be there, because it is not closed while another session is open: see `cleanup.leftBehind`. The export may be done (`render`). |
| `plugin_not_listed` | 1 | `plugins`: LUNA does not list the plugin; `verdict` and `hint` say more |
| `plugin_load_failed` | 1 | LUNA did not take a requested plugin, or reports an error or a license error for it; nothing was exported |
| `plugin_load_timeout` | 1 | LUNA did not report a requested plugin as loaded and switched on within `--plugin-timeout`, or did not answer in that time; nothing was exported |
| `import_failed` | 1 | LUNA did not import the input WAV |
| `render_failed` | 1 | The export failed, was aborted, or did not finish in time (twice its length plus 60 seconds), or its file cannot be read, is empty, or was not complete 15 seconds after the export |
| `render_file_missing` | 1 | LUNA reported the export as finished, but 15 seconds later there is no file |
| `already_exists` | 1 | A session with the new scratch session's UID exists already |
| `invalid_response` | 1 | LUNA's answer to creating the session makes no sense |
| `identity_mismatch` | 1 | A session or entry has our UID but another name, or the other way round; it was left alone |
| `no_effect` | 1 | LUNA accepted the request for an audio track but made none |
| `session_gone` | 1 | The scratch session was closed by somebody else during the run. That is noticed when the next step fails; during an export this can take until its time limit (see `render_failed`). |
| `not_scratch` | 1 | Cleanup: the session, its path or its folder does not pass the safety check; it was left alone |
| `close_failed` | 1 | Cleanup: the scratch session is still open after it was closed |
| `delete_failed` | 1 | Cleanup: LUNA refused to delete the scratch session, or still lists its entry afterwards |
| `name_in_use` | 1 | Cleanup: something else in LUNA has the same name, so nothing was deleted |
| `not_listed` | 1 | Cleanup: LUNA lists no entry for the scratch session, so it was closed but not deleted |
| `cleanup_failed` | 1 | Cleanup failed in another way; for `clean`, some leftovers could not be removed (`failed` says which) |
| `luna_error` | 1 | LUNA or the SDK refused or did not answer some other request; see `rawCode` |
| `internal` | 1 | Anything else: a file system error (see `rawCode`) or a bug |
| `interrupted` | 4, 130, 143 | Asked to stop: standard input ended, `SIGINT`, `SIGTERM`. If something else had failed before, `message` says what. |

If the export succeeded but the cleanup did not, `error` holds the cleanup's code and `render` the result.

## Stopping a run

Windows has no way for a parent to send `SIGINT` to a child: ending the process there is a hard kill. Use `--exit-with-stdin` on every system:

1. Start `luna-tools` with `--exit-with-stdin` and a pipe as its standard input, and keep the pipe open. What is written to it is ignored. An empty or closed standard input ends the run at once.
2. Close the pipe to stop the run. The scratch session is closed and removed as after `SIGINT`, the JSON is printed, and the exit code is `4`. The same happens when the calling program ends or is killed, because that closes the pipe too, but not if it is a Node.js program on Windows (see below).
3. Wait until the process has ended. Two minutes are normally plenty, but that is no limit, and there is none: LUNA has to answer about 20 requests one after the other, each of which may take up to a minute, and while a plugin keeps LUNA too busy to answer at all, the cleanup waits for up to a minute first. If you have to end the process hard at some point, do not do it before ten minutes have passed, and run `luna-tools clean` afterwards.

Without the option, standard input is never read.

**Node.js on Windows** takes its child processes down with it, hard, however it ends: a normal exit, an uncaught error, or a kill. The scratch session then stays open and no JSON is printed. So either close the pipe and wait for the child's `close` event before you exit, or start `luna-tools` with `detached: true`. Only the second also covers a crash or a kill of your program.

A hard kill (`TerminateProcess`, `kill -9`, power loss) cannot be cleaned up after: the scratch session stays open in LUNA, and `render` then refuses to run with `session_open`. Run `luna-tools clean` with the same `--scratch-dir`.
