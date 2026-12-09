## Why

A meeting recording keeps running after the call ends until the user remembers to stop it, which
leaves long silent tails and sometimes hours of capture. murmur already knows which meeting app
holds the microphone (mur003), but it cannot see the call end. While murmur records, its own
capture helper holds the microphone. The device therefore stays "running", and `watch-mic` never
emits `mic off` when Teams hangs up.

Measured on 2026-11-13 with a per-process CoreAudio probe across two solo Teams calls:

- Teams call audio lives in `com.microsoft.teams2.modulehost`. Its **input** is 1 only during a
  call, including while muted, and drops to 0 within 1 s of hang-up.
- The `…helper` processes only produce output for ~10 s around join/leave chimes, and never input.

The per-process input set is therefore a clean, permission-free end-of-call signal. It is the same
signal mur003 already uses for owner attribution.

LokalBot v0.12.3 is a cautionary counter-example. It treats `modulehost` as "always open" and
reads input on the main `MSTeams` PID, which has no CoreAudio process object. As a result its
Teams sessions survive only on a 180 s calendar grace and end about 3 minutes in. This change
keys on the process that actually carries the call.

## What Changes

- **`watch-mic` reports mic owners every second.**
  - Besides the unchanged `mic on` / `mic off` edges, the helper prints `owners <bundleid,…>` once
    per second. The value comes from the same input-only, permission-free read as mur003's owner
    attribution.
  - The read is independent of the default input device.
- **Auto-stop policy in `src/meetwatch.ts`.**
  - While murmur is recording, the watcher arms once an `owners` line contains an allowlisted
    meeting app (prefix-aware).
  - After arming, `stop_after_seconds` consecutive `owners` lines without one stop the recording
    and post a notification.
  - Missing lines (sensor hung or restarting) never advance the countdown.
  - Recordings during which no meeting app held the mic never auto-stop.
- **Config.** New `[autorecord].stop_after_seconds` (env `AUTORECORD_STOP_AFTER_SECONDS`).
  - Default `0` means off; values from 1 to 4 are raised to 5.
  - It only has an effect when meeting detection runs.
  - It is reported by `murmur print-env`.
  - `murmur doctor` warns if it is enabled but the installed helper lacks `owners` output.
- **Recorder guard.** `start()` refuses while a previous recording is still finalizing. An
  auto-stop followed by a quick nudge click would otherwise overwrite the in-flight recording's
  state. This is a pre-existing race that auto-stop makes likelier.

Out of scope: browser meetings / Accessibility, calendar heuristics, trimming the trailing silence
(`trim_silence` covers that), and apps that never release the mic (auto-stop then never fires,
which is the safe failure).

## Capabilities

### New Capabilities
<!-- none -->

### Modified Capabilities
- `meeting-detection`:
  - Adds the periodic mic-owner report to the watcher sensor.
  - Adds a requirement that the daemon auto-stops a recording once the meeting app that held the
    mic during it has released it for a configurable interval.
  - Opt-in, and never for recordings without a meeting app.

## Impact

- `capture/Sources/AudioCapture.swift`: `watchMic()` gets a 1 s timer printing `owners …`, and the
  usage text and header comment are updated (LOCAL PATCH). The helper must be rebuilt. An old
  helper never prints `owners`, so auto-stop stays inactive and doctor warns.
- `src/meetwatch.ts`: parse `owners`, pure `autoStopStep()`, and the stop call.
- `src/recorder.ts`: refuse `start()` while finalizing.
- `src/config.ts`, `src/health.ts`, `murmur.toml.example`, `README.md`, `capture/README.md`.
- Tests: `src/meetwatch.test.ts`, `src/config.test.ts`, `src/recorder.test.ts`.

## Dependencies

- **Order:** mur004, after mur003.
- **Depends on:** mur003-meeting-autodetect (archived): `watch-mic`, the allowlist and `matchesApp`.
- **Blocks:** none.
- **Status:** proposed; reviewed by Fable on 2026-11-13, with its findings incorporated.
