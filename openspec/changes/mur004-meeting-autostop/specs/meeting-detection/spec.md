# Spec Delta

## ADDED Requirements

### Requirement: Report microphone owners periodically

While running, the watcher SHALL report about once per second the set of applications that currently hold audio input, by bundle identifier. It SHALL use the same permission-free reading as mic-owner attribution. The report MUST NOT depend on which device is the default input, and MUST NOT change the existing mic-on/mic-off reporting.

#### Scenario: Meeting app holding the mic is reported
- **WHEN** a meeting app is in a call
- **THEN** each periodic report includes that app's bundle identifier

#### Scenario: Hang-up is visible while another process holds the mic
- **WHEN** murmur's own capture keeps the input device running and the meeting app releases its input at hang-up
- **THEN** the next periodic report no longer includes that app, even though no mic-off event occurs

#### Scenario: Start detection unchanged
- **WHEN** the microphone goes live or goes off
- **THEN** mic-on/mic-off events, their owner attribution and the meeting nudge behave exactly as before this change

### Requirement: Auto-stop a recording when its meeting app releases the microphone

When `[autorecord].stop_after_seconds` is greater than 0 and the watcher runs, the daemon SHALL stop an in-progress recording after that many consecutive owner reports without an allowlisted meeting app (prefix-aware). It MUST only stop after such an app was reported as a mic owner during that recording. Owners not on the allowlist MUST NOT affect this. The daemon SHALL notify the user only when the stop succeeded.

#### Scenario: Call ends during a recording
- **WHEN** a recording is running, Teams was reported as a mic owner, and Teams is then absent from `stop_after_seconds` consecutive reports
- **THEN** the recording is stopped and finalized as with `murmur stop`, and a notification says it was stopped because the meeting ended

#### Scenario: Muting does not stop the recording
- **WHEN** the user mutes and unmutes in the meeting app while the call continues
- **THEN** the meeting app stays reported as a mic owner and the recording continues

#### Scenario: Notification chime does not arm auto-stop
- **WHEN** a recording runs without a call and a meeting app only plays a sound (output, no input)
- **THEN** auto-stop does not arm and the recording is never stopped automatically

#### Scenario: Dictation during a call does not stop the recording
- **WHEN** a non-allowlisted app (e.g. a dictation tool) holds the mic during a call while the meeting app keeps it too
- **THEN** the recording continues

#### Scenario: Brief absence shorter than the threshold
- **WHEN** the meeting app is absent from fewer than `stop_after_seconds` consecutive reports and then reappears
- **THEN** the recording continues

#### Scenario: Recording without a meeting app never auto-stops
- **WHEN** a recording runs and no allowlisted meeting app is reported as a mic owner at any point during it
- **THEN** the recording is never stopped automatically

#### Scenario: Recording started before joining the call
- **WHEN** the user starts recording first and joins the meeting later
- **THEN** auto-stop arms only once the meeting app is reported, and fires only after it is absent for `stop_after_seconds` consecutive reports

#### Scenario: User stops during the countdown
- **WHEN** the user stops the recording while the auto-stop countdown is running
- **THEN** no second stop and no "meeting ended" notification occur

#### Scenario: Next call after an auto-stop is still nudged
- **WHEN** a recording is auto-stopped and the user joins the next meeting shortly after
- **THEN** the detected-meeting indication clears at the stop, and the next call's mic-on is nudged as usual (no post-stop cooldown applies to an auto-stop)

### Requirement: Missing owner reports never advance the auto-stop countdown

If owner reports stop arriving (sensor hung, exited or restarting), the countdown MUST NOT advance, and consecutive-absence counting SHALL restart from zero with the next report.

#### Scenario: Sensor restarts mid-call
- **WHEN** the watcher's sensor exits and is restarted with backoff during a call
- **THEN** the recording is not auto-stopped during the gap, and absence counting starts from zero with the next report

### Requirement: No new recording while the previous one is finalizing

The recorder SHALL refuse to start a recording while a previous recording is still being stopped and finalized. It SHALL tell the user so with a notification, because a start triggered by a nudge has no visible output.

#### Scenario: Nudge clicked right after an auto-stop
- **WHEN** a recording was just auto-stopped and is still finalizing, and the user starts a new recording
- **THEN** the start is refused, a "still finalizing — try again" notification is shown, and the finalizing recording is published intact

### Requirement: Auto-stop is opt-in and configurable

Auto-stop SHALL be controlled by `[autorecord].stop_after_seconds` (env `AUTORECORD_STOP_AFTER_SECONDS`), default `0` (off). Positive values below 5 SHALL be treated as 5. It MUST follow `env > murmur.toml > defaults`, be reported by `murmur print-env`, and not run when meeting detection is off.

#### Scenario: Default is off
- **WHEN** `stop_after_seconds` is not configured
- **THEN** no recording is ever stopped automatically

#### Scenario: Enabled via murmur.toml
- **WHEN** the user sets `[autorecord].mode = "notify"` and `[autorecord].stop_after_seconds = 20` and restarts the daemon
- **THEN** recordings are auto-stopped after 20 consecutive owner reports without the meeting app

#### Scenario: Too-small value is raised
- **WHEN** the user sets `stop_after_seconds = 1`
- **THEN** the resolved value is 5

#### Scenario: Configuration is reported
- **WHEN** the user runs `murmur print-env`
- **THEN** `AUTORECORD_STOP_AFTER_SECONDS` appears with its resolved value

### Requirement: Doctor flags a helper without owner reporting

When auto-stop is enabled and the installed capture helper does not support periodic owner reporting, the shared health check SHALL warn (not error). Recording and meeting detection MUST keep working, and auto-stop stays inactive.

#### Scenario: Older helper installed
- **WHEN** `stop_after_seconds` is greater than 0 and the installed helper predates owner reporting
- **THEN** `murmur doctor` shows a warning to rebuild the helper, and no recording is auto-stopped
