# Tasks

## 1. Periodic owner report in `watch-mic`

- [x] 1.1 In `capture/Sources/AudioCapture.swift` `watchMic()`, add a 1 s `DispatchSourceTimer` on the existing serial `queue` that prints `owners \(micOwnerBundleIDs().joined(separator: ","))` and flushes on every tick, for the whole run.
  - Retain the timer in the never-returning frame like the signal sources.
  - `mic on` / `mic off` stay untouched.
  - Mark it `LOCAL PATCH (mur004)`.
  - Update the header comment (the "Watch mic" MARK block) and the `watch-mic` usage line so `--help` contains the word `owners`.
  - Verify: `bash capture/build.sh` succeeds, and `capture/bin/ownscribe-audio watch-mic` prints `owners` each second (`owners com.microsoft.teams2.modulehost` while in a Teams call).
- [x] 1.2 Update `capture/README.md` (LOCAL PATCH list, `watch-mic` entry) and the `scripts/sync-capture.sh` re-apply checklist to mention the `owners` line. Verify: `grep -n owners capture/README.md scripts/sync-capture.sh` matches both.
- [x] 1.3 Deploy the helper with `install -m755 capture/bin/ownscribe-audio ~/.local/bin/`. Never `cp` over it: an in-place overwrite gets the signed binary SIGKILLed (see capture/README.md). Verify: `murmur doctor` shows `meeting detection: ok` and `meeting auto-stop: ok`.

## 2. Configuration and doctor

- [x] 2.1 Add `stopAfterSeconds` to `Config.autorecord` in `src/config.ts`:
  - `AUTORECORD_STOP_AFTER_SECONDS` in `KEYS`;
  - `stop_after_seconds` in `tomlToRawEnv`;
  - default 0, with values from 1 to 4 raised to 5;
  - included in `configAsEnv`.
  - Verify: `src/config.test.ts` cases for the default 0, the toml value, env-over-toml precedence and the clamp (1 → 5) pass.
- [x] 2.2 Add a commented `stop_after_seconds` line with a one-line explanation to `[autorecord]` in `murmur.toml.example`, and document auto-stop in the `README.md` autorecord section. Verify: `murmur print-env` lists `AUTORECORD_STOP_AFTER_SECONDS`.
- [x] 2.3 In `src/health.ts`, generalise `helperHasWatchMic` into a `--help` token probe. Add a warn-level check that fires when `autorecord.mode !== "off"`, `stopAfterSeconds > 0` and the helper's help lacks `owners`. Verify: `murmur doctor` shows the warning with an old helper and not with the rebuilt one.

## 3. Auto-stop policy (`src/meetwatch.ts`)

- [x] 3.1 Extend `parseWatchLine` / `MicEdge` with `{ kind: "owners", owners }` for `owners a,b` and `owners` (empty). Verify: new `src/meetwatch.test.ts` cases pass, and existing `mic on`/`mic off` cases are unchanged.
- [x] 3.2 Add the pure `autoStopStep(state, { recording, meetingOwner, stopAfter })` per design decision 3. Verify with unit tests for:
  - never armed → no stop;
  - armed then `stopAfter` misses → stop and reset;
  - misses below the threshold then the owner returns → no stop and misses reset;
  - not recording → reset;
  - a non-allowlisted owner beside the meeting app → still a meeting owner, no stop.
- [x] 3.3 Wire it into `MeetingWatcher`:
  - in `onEdge`, handle `owners` first and return, so it never reaches the nudge logic, and only when `cfg.autorecord.stopAfterSeconds > 0`;
  - reset `misses` when the sensor process exits (in `runLoop`/`runOnce`);
  - on `stop`, follow design decision 4 (`stopping` guard, deliberately no `lastStopAt`, `clearMeetingDetected`, try/catch around `recorder.stop()`, notify only on `ok`);
  - log arm and stop at info level and include `stop_after=<n>` in the start log line.
  - Verify: `bun test` passes, and a unit test proves an `owners` line with a meeting app does not trigger a nudge or set `micOn`.

## 4. Recorder finalize guard

- [x] 4.1 In `src/recorder.ts` `start()`, return `{ ok:false, message:"previous recording is still finalizing" }` when the state's `stoppingPid` is alive. Verify: a `src/recorder.test.ts` case where state holds a live `stoppingPid` (e.g. `process.pid`) makes `start()` refuse without touching `recording.json`.

## 5. End-to-end check

- [x] 5.1 Set `[autorecord].mode = "notify"` and `stop_after_seconds = 20`, then restart the daemon. Verify each case:
  - **Muted call:** in a Teams Meet now, start recording, mute and unmute (the recording continues), hang up → the recording stops ~20 s later, the banner appears, the recording is processed, and the log shows arm and stop.
  - **Chime only:** start a recording with no call and trigger a Teams/Slack notification sound → no arm and no stop after > 1 min.
  - **Manual stop during the countdown:** hang up, run `murmur stop` within 20 s → no second stop and no "meeting ended" banner.
  - **Back-to-back:** hang up, then join another Meet now 30–60 s later → the second call is nudged. If its click lands during finalize, a "still finalizing" banner appears instead of a silent failure.
  - **Device switch / dictation mid-call:** switch the input device (e.g. AirPods) and dictate with VoiceInk during a call → the recording continues.
  - Verified in daily use 2026-12-01 – 12-08 with `stop_after_seconds = 60`: 9 Teams calls armed and auto-stopped ~60 s after hang-up, 2 manual stops were clean, no errors in `daemon.out.log`, no false mid-call stops. The back-to-back "still finalizing" path has not occurred yet.

## Workflow follow-up

- Archive the change after review and sync the `meeting-detection` spec.
