# Observed LUNA Behavior

These notes record behavior observed against a real LUNA installation. They are **not** Universal Audio documentation, and behavior may change in future LUNA releases. Each entry states the version, platform, and date on which it was verified.

Unless otherwise noted, all facts below were verified on **LUNA 3.1.3.4723, Windows 10, 2026-12-20**.

---

## 1. Local WebSocket endpoint requires a running, signed-in LUNA

- **Observation:** The LUNA Builder SDK connects to a running, signed-in LUNA at `ws://127.0.0.1:4718`.
- **How observed:** Every command in these notes was run that way. **Not verified:** what happens while LUNA is running but signed out.
- **Verified on:** LUNA 3.1.3.4723, Windows 10, 2026-12-20.
- **Impact on tools:** All commands connect to `--url` (default `ws://127.0.0.1:4718`) and exit with code `3` when LUNA is unreachable.

## 2. Windows VST3 discovery path

- **Observation:** On Windows, LUNA only discovers VST3 bundles in the system VST3 directory (`C:\Program Files\Common Files\VST3`).
- **How observed:** LUNA's log lists the locations it scans at startup: the system VST3 directory, LUNA's own `System Plug-Ins` folder and UA's plug-in folder. No per-user VST3 directory appears.
- **Verified on:** LUNA 3.1.3.4723, Windows 10, 2026-12-20.
- **Impact on tools:** Developers testing VST3 plugins on Windows must install or deploy their bundle under `C:\Program Files\Common Files\VST3`.

## 3. New VST3 bundles require a manual scan in Settings

- **Observation:** When a new VST3 bundle is placed in the system VST3 directory, LUNA records it on startup in its plugin cache (`%LOCALAPPDATA%\Universal Audio\workspace\plugin_cache\vst3.json`) with `scan_state: "new"` and no `plugins` array. Until the user opens LUNA Settings → Plug-Ins and performs a VST3 scan, the plugin does not appear in `/plugins`.
- **How observed:** Inspecting `vst3.json` and LUNA's log (`%LOCALAPPDATA%\Universal Audio\Logs\LUNA_<date>.txt`), which logs one line per bundle: `VST3Scan(uncached(new)) <path>` or `VST3Scan(cached) <path>`.
- **Verified on:** LUNA 3.1.3.4723, Windows 10, 2026-12-20.
- **Impact on tools:** `luna-tools plugins <pattern>` reads `vst3.json` and reports `needs-scan` when a matching bundle has `scan_state: "new"`, instructing the user to scan manually in Settings → Plug-Ins.

## 4. `post /plugins/rescan` does not scan new VST3 bundles

- **Observation:** Calling `post /plugins/rescan` (with no arguments, or with `plugin_path` listing bundles) returns `null` immediately and does not scan newly added VST3 bundles. There is also no toggle in `/preferences` to trigger a VST3 scan.
- **How observed:** Invoking `post /plugins/rescan` and checking the LUNA log, which only showed a rescan of UA's own plugin directory.
- **Verified on:** LUNA 3.1.3.4723, Windows 10, 2026-12-20.
- **Impact on tools:** Enabling and scanning new VST3 plugins must be done manually in the LUNA UI; `luna-tools` does not call `rescan`.

## 5. VST3 plugin ID format

- **Observation:** VST3 plugin IDs follow the pattern `com.<vendor>.vst3.<32-hex-uid>`.
- **How observed:** Reading plugin entries from `/plugins` and `vst3.json`.
- **Verified on:** LUNA 3.1.3.4723, Windows 10, 2026-12-20.
- **Impact on tools:** `luna-tools plugins` derives the format hint from ID segments such as `.vst3.` and `.au.`.

## 6. ASIO buffer size cannot be changed via the SDK

- **Observation:** When using an ASIO driver, writing `/preferences/io_buffer_size` via the SDK has no effect; reading it back returns the original value. The buffer size is controlled by the driver's own control panel.
- **How observed:** Setting `/preferences/io_buffer_size` to 64, 512 and 2048 and reading it back. **Not verified:** whether the value follows a change made in the driver's control panel.
- **Verified on:** LUNA 3.1.3.4723, Windows 10, 2026-12-20.
- **Impact on tools:** `luna-tools` only reports `io_buffer_size` (in `status` and `render`) and never tries to modify it.

## 7. `post /sessions/delete_session` can return `device.database_error` on Windows

- **Observation:** For some sessions, `post /sessions/delete_session` returns `device.database_error` even though the session entry is actually removed from the workspace database, and the session folder remains on disk. For other sessions it succeeds and LUNA removes the folder itself. We do not know what makes the difference: the sessions that failed had several tracks, plugin inserts and track bounces; the ones that succeeded were `luna-tools render` scratch sessions (one imported file, an offline bounce of the main bus).
- **How observed:** Calling `delete_session` on each session, checking the error response, re-querying `/workspace/query`, and inspecting the session directory on disk.
- **Verified on:** LUNA 3.1.3.4723, Windows 10, 2026-12-20.
- **Impact on tools:** Since a successful `delete_session` can remove the folder, `luna-tools` checks a scratch session before sending `delete_session` exactly as strictly as before it removes a folder itself: generated name format, a workspace path of exactly `<scratch dir>/<name>/<name>.luna`, a folder on disk (if present) that is a real directory directly inside the scratch directory and not a link, and no other workspace entry or open session of that name. If the workspace lists no entry for the package, `delete_session` is not sent at all. After receiving `device.database_error`, or no answer in time, it re-queries the workspace. If the row is gone, deletion is treated as successful with a warning, and the folder is removed only if it still passes that check.

## 8. Mixed path separators in returned session paths

- **Observation:** Session paths returned by LUNA combine the directory passed to `new_session` verbatim with backslash-joined child segments, producing mixed forward and backward slashes.
- **How observed:** Passing a forward-slash directory path to `new_session` on Windows and inspecting the path returned by the workspace query.
- **Verified on:** LUNA 3.1.3.4723, Windows 10, 2026-12-20.
- **Impact on tools:** On Windows, path comparisons normalize `\` to `/` and lowercase both sides before comparing.

## 9. Implicit master bus monitoring route

- **Observation:** The master bus's `main` output has no `assignments`. Routing to the audio interface is implicit through the device output whose `IOType` is `CtrlRoom` (`in_use: true`). The SDK exposes no monitor volume or monitor mute control.
- **How observed:** Inspecting the master bus `main` output node and `/devices/<id>/outputs`.
- **Verified on:** LUNA 3.1.3.4723, Windows 10, 2026-12-20.
- **Impact on tools:** `luna-tools devices` exposes `IOType` and `in_use` so developers can identify the active monitor output.

## 10. Unassigning a track's main output silences bounces

- **Observation:** Unassigning a test track's `main` output causes both offline master-bus bounces and offline track bounces to produce complete silence. A realtime track bounce fails immediately (the render node is removed).
- **How observed:** Unassigning `main` on a track with an audio clip and running offline master bounce, offline track bounce, and realtime track bounce.
- **Verified on:** LUNA 3.1.3.4723, Windows 10, 2026-12-20.
- **Impact on tools:** There is no way inside the session to keep audio muted on monitors while still bouncing the processed signal. Only `--realtime` emits sound through the monitors during render.

## 11. Bounce speed: offline vs. realtime

- **Observation:** Offline master-bus bounce of 9 seconds of audio completes in about 0.5 seconds. Offline track bounce takes about 0.9 seconds. Realtime bounce takes real wall-clock duration and plays audio through the monitor output.
- **How observed:** Timing one bounce of each kind of a 9-second WAV clip.
- **Verified on:** LUNA 3.1.3.4723, Windows 10, 2026-12-20.
- **Impact on tools:** `luna-tools render` defaults to offline bouncing; `--realtime` is opt-in.

## 12. `new_session` accepts `add_default_extensions: false`; its effect on an already-open session is not verified

- **Observation:** `new_session` accepts `add_default_extensions: false`. **Not verified by us:** that creating a new session closes whatever session is currently open; the tools assume it might, and so refuse to run while any other session is open. **Not verified either:** that loading a session closes the one that is open. The SDK's interface says so.
- **How observed:** Calling `post /sessions/new_session` with `add_default_extensions: false` while no other session was open.
- **Verified on:** LUNA 3.1.3.4723, Windows 10, 2026-12-20.
- **Impact on tools:** `luna-tools render` always verifies no other session is open before calling `new_session`, and again before it loads the new session, and falls back to omitting `add_default_extensions` if an older LUNA rejects it.

## 13. When a plugin counts as loaded

- **Observation:** For each insert, the SDK shows a plugin ID, whether the plugin has an instance ("loaded"), and an error code. `render` takes a plugin as loaded when its slot shows the requested ID, an instance and no error.
- **How observed:** `render` with two VST3 plugins that work, and with a plugin ID LUNA does not know, where the slot shows the error `mixer.missing_plug-in`. In a session kept with `--keep`, the slot was also read directly: for the plugin that works, LUNA reports an instance, no error, no license error and `plugin_power: true`. A read of a session that does not exist was answered with an empty object, not with an error. In the first session after LUNA's start, on a busy computer, the first plugin once was not loaded within 20 seconds; in the next session of the same LUNA the same plugin loaded in time. The rest is from the SDK's interface and its mock engine. **Not verified on a real LUNA:** how long larger plugins take to load, and so whether the default of 60 seconds is always enough; what LUNA reports for a slot while its plugin is still loading; whether it answers requests at all during that time; which other error codes appear; whether a loaded plugin can lose its instance again before the export; when LUNA reports a license error or a plugin as switched off, and whether either always means that the audio is not processed; whether a request for a slot that does not exist is answered with an empty object, too; and whether an instance means that the plugin processes audio. Only the exported audio can show the last one.
- **Verified on:** LUNA 3.1.4.4731, Windows 10, 2026-12-23, for what is described as seen above.
- **Impact on tools:** after each insert, `luna-tools render` 0.2.0 asks LUNA for the state of that slot until the plugin is loaded, and right before the export it does the same for all slots, up to `--plugin-timeout` in total. An error or a license error is final; a plugin that is switched off and a request LUNA does not answer count as "not loaded yet". Nothing is exported otherwise.

## 14. Where the sample rate comes from

- **Observation:** The SDK has a sample rate on each `/devices/<id>` entry, and none on the audio engine.
- **How observed:** `status` right after LUNA had started, before any session was opened: no device showed a rate, so the answer is `null`. With a session open, and after it was closed, the devices showed 48000, which was also the rate of the exported file. **Not verified:** other rates, and more than one device online.
- **Verified on:** LUNA 3.1.4.4731, Windows 10, 2026-12-23.
- **Impact on tools:** `status` and `render` report the rate that the online devices agree on, and `null` if there is none, if they differ, or if LUNA did not answer about one of its devices. `render.sampleRate` is read from the exported file and does not depend on this.

## 15. The first session after LUNA's start can keep it busy

- **Observation:** While LUNA creates the first session after its start, it may leave requests unanswered for longer than 15 seconds.
- **How observed:** `render` right after LUNA had shown its Start page. Once, `get /sessions` was not answered within 15 seconds; after another start it took 2 seconds. Later sessions of the same LUNA did not show it. In a similar program, `load_session` was not answered within 15 seconds either, and neither was a `get /sessions` right after the first session had loaded; there, creating and loading that session took between 5 and 38 seconds.
- **Verified on:** LUNA 3.1.4.4731, Windows 10, 2026-12-23.
- **Impact on tools:** `render` lets the SDK wait up to a minute for each answer (the other commands: 15 seconds), because a request that creates or loads a session cannot be sent again. Until it has found its loaded session, it also repeats each of its looks at the open sessions and at the workspace that LUNA does not answer, for up to a minute, and so it does with the first look of its cleanup (not with `--keep`). It only repeats requests that change nothing.
