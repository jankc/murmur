# Design

## Context

Motivation and measurements are in proposal.md. Constraints from the code:

- `watchMic()` (`capture/Sources/AudioCapture.swift`) is driven only by the device-level
  `kAudioDevicePropertyDeviceIsRunningSomewhere` listener. During a recording, murmur's own
  capture keeps the device running, so hang-up produces no edge. Per-process listeners are
  documented there as unreliable.
- `micOwnerBundleIDs()` already does the permission-free, input-only, device-independent process
  read we need.
- `MeetingWatcher.onEdge` (`src/meetwatch.ts`) treats every non-`off` edge as a rising edge. A new
  line kind needs its own branch.
- User stops (`murmur stop`, SwiftBar) run `new MeetingRecorder(cfg).stop()` in the CLI process.
  The daemon's `POST /record/stop` has no caller, so the watcher must stop the recording itself.
- `recorder.stop()` blocks through finalize (it can take minutes) and can throw. It returns
  `ok:false` for "not recording" or "already stopping". `start()` only checks `isRecording()`
  (capture pids alive), so during a finalize it would overwrite `recording.json`.

## Goals / Non-Goals

**Goals:**
- Stop a Teams recording ~`stop_after_seconds` after hang-up.
- Never stop a live call, and never stop a recording that had no meeting app.

**Non-Goals:**
- Per-app tuning tables (LokalBot's `alwaysOpenAudioBundles`).
- Output-based signals.
- Fixing the CLI stop path's own cooldown handling, which is pre-existing and unchanged.

## Decisions

1. **Input only, reusing `micOwnerBundleIDs()`.**
   - `modulehost` input is 1 for the whole call (including mute) and drops at hang-up.
   - `helper` output chimes would arm auto-stop during non-meeting recordings (Teams and Slack are
     in the default allowlist), so output is excluded.
   - Alternative rejected: input or output. It is wrong for the chime case, and it would need a new
     Swift read.

2. **Unconditional 1 s timer, one `owners` line per tick.**
   - A `DispatchSourceTimer` on the existing serial queue prints `owners <ids>` every second for
     the helper's whole lifetime. No dedupe, no start/stop tied to device state.
   - Process-object reads do not depend on the default device, so a device switch cannot blind the
     sensor.
   - Printing every tick makes the line count the clock. If no lines arrive, the countdown does not
     advance, so no wall-clock or "unknown" state is needed in TypeScript.
   - Cost: ~1 short line per second over a pipe. Negligible.

3. **Pure step per `owners` line.**
   - The function is `autoStopStep(state, { recording, meetingOwner, stopAfter }) → { state, stop }`
     with `state = { armed, misses }` and `meetingOwner = owners.some(o => matchesApp(o, apps))`.
   - The ignore-list is deliberately not applied. mur003's `isMeetingEdge` vetoes on any ignored
     owner, which would turn "dictating during a call" into "meeting gone".
   - Rules:
     - not recording → reset;
     - `meetingOwner` → `armed = true`, `misses = 0`;
     - armed → `misses++`, and when `misses ≥ stopAfter` → `stop = true` and reset.
   - The watcher resets `misses` to 0 when the sensor process exits (backoff gap). `armed` is kept.
   - `parseWatchLine` gains `{ kind: "owners", owners }`.
   - `onEdge` dispatches it to the auto-stop path **before** the mic-on/off logic, so it can never
     reach the nudge.
   - The dispatch is only active when `stopAfterSeconds > 0`.

4. **Stop inside the watcher.**
   - On `stop`, the watcher:
     1. sets `stopping = true` (guards against a duplicate banner while `stop()` runs);
     2. deliberately does **not** set `lastStopAt`. The call has ended, so a back-to-back meeting's
        nudge must not be swallowed by the cooldown (`maybeNudge` never retries). A click during
        finalize is refused by decision 5 instead;
     3. calls `clearMeetingDetected`;
     4. calls `recorder.stop()` inside try/catch, logging failures;
     5. calls `notify(cfg, "Meeting ended — recording stopped")` only if `ok`;
     6. clears `stopping` in `finally`.
   - A user stop during the countdown makes the next step see `recording = false` and reset. If it
     races exactly, `stop()` returns `ok:false` ("already stopping") and no banner is shown.
   - The inbox watcher already wakes the worker, so no `notifyChange` wiring is needed.

5. **Recorder finalize guard.** In `start()`, if `recording.json` has a live `stoppingPid`, notify
   and return `{ ok:false, message:"previous recording is still finalizing" }`. This also covers
   manual stop + quick record.
   - The banner is needed because the nudge runs `murmur record` detached, so the message would
     otherwise reach nobody.
   - Known limit: a call joined during the finalize window (seconds to minutes) is not recorded
     until the user retries. The menubar keeps offering "Record this meeting". If back-to-back
     meetings matter, a larger `stop_after_seconds` (e.g. 60–90) bridges the gap and keeps them as
     one recording.

6. **Config + doctor.**
   - Add `stopAfterSeconds` with key `AUTORECORD_STOP_AFTER_SECONDS` and TOML `stop_after_seconds`.
     Default 0; values from 1 to 4 become 5.
   - Generalise `helperHasWatchMic` into a probe for a token in `--help`. The Swift usage line
     advertises `owners`. When `stopAfterSeconds > 0` and the token is missing, show a warn-level
     check: "rebuild the helper for auto-stop".

## Risks / Trade-offs

- [Zoom/Slack unmeasured] → They could release input mid-call (lobby, hold, screen-share) and
  cause a false stop. Probe them before relying on auto-stop with those apps; `stop_after_seconds`
  is the knob.
- [A meeting app never releases input] → Auto-stop never fires and the user stops manually, which
  is the status quo.
- [Hang-up followed by joining the next call within the window] → It stays one recording.
  Acceptable for back-to-back meetings.
- [Two "stopped" banners: the recorder's and the watcher's] → Accepted. Revisit if it is annoying.

## Migration Plan

1. Rebuild and install the helper (`capture/build.sh`).
2. Set `[autorecord].stop_after_seconds` (e.g. 20).
3. Restart the daemon.

Rollback: set it to 0.
