// Meeting auto-detection (mur003). Spawns the ownscribe helper's `watch-mic` (a permission-free
// CoreAudio sensor that emits `mic on <bundleid,…>` / `mic off` as the mic goes live), classifies
// the mic owner against the meeting allowlist / ignore-list, and — subject to debounce, an
// already-recording guard, and a post-stop cooldown — nudges a one-click recording via notify().
//
// mur004 auto-stop: the sensor also prints `owners <bundleid,…>` once per second (input-only mic owners).
// While murmur records, its own capture keeps the mic device running, so hang-up never yields a `mic
// off`; the per-process owner set is the end-of-call signal. Counting those lines is the clock.
//
// The helper is a dumb sensor; ALL policy lives here in TypeScript so it's unit-testable (see the
// exported pure helpers below). Detection runs only inside the daemon (the long-lived LaunchAgent),
// only when [autorecord].mode !== "off" and the backend is ownscribe.
import { join } from "node:path";
import type { Subprocess } from "bun";
import type { Config } from "./config.ts";
import type { Recorder } from "./recorder.ts";
import { notify, shq } from "./notify.ts";
import { setMeetingDetected, clearMeetingDetected } from "./jobstate.ts";
import { log } from "./log.ts";
import { sleep } from "./util.ts";

// ── Pure helpers (unit-tested) ──────────────────────────────────────────────────────────────────

export type MicEdge = { kind: "on"; owners: string[] } | { kind: "off" } | { kind: "owners"; owners: string[] };

const splitOwners = (rest: string): string[] => (rest ? rest.split(",").map((s) => s.trim()).filter(Boolean) : []);

/** Parse one line of `watch-mic` output. `mic on a,b` → owners ["a","b"]; `mic on` → []; `mic off`
 *  → off; `owners a,b` / bare `owners` → the periodic owner report (mur004); anything else (blank,
 *  stderr noise) → null. */
export function parseWatchLine(line: string): MicEdge | null {
  const t = line.trim();
  if (t === "mic off") return { kind: "off" };
  if (t === "owners" || t.startsWith("owners ")) return { kind: "owners", owners: splitOwners(t.slice("owners".length).trim()) };
  if (t === "mic on" || t.startsWith("mic on ")) {
    return { kind: "on", owners: splitOwners(t.slice("mic on".length).trim()) };
  }
  return null;
}

/** Does `owner` match a configured bundle id — exactly, or as a helper sub-process of it? Electron/
 *  WebView meeting apps open the mic from a helper whose bundle id is the app's id plus a dotted
 *  suffix (e.g. `com.microsoft.teams2` → `com.microsoft.teams2.modulehost`), so we match on the
 *  dot-delimited prefix. The `+ "."` boundary keeps `com.microsoft.teams2x` from matching. */
export function matchesApp(owner: string, ids: string[]): boolean {
  return ids.some((id) => owner === id || owner.startsWith(id + "."));
}

/** Whether a mic-on edge looks like a meeting: at least one owner matches the allowlist AND none
 *  matches the ignore-list (a hard veto). Empty/unknown owners → false (fail closed — never nudge
 *  on a guess). Matching is prefix-aware so an app's helper processes count (see matchesApp). */
export function isMeetingEdge(owners: string[], allow: string[], ignore: string[]): boolean {
  if (owners.some((o) => matchesApp(o, ignore))) return false;
  return owners.some((o) => matchesApp(o, allow));
}

/** The non-timing guards, as a pure predicate so they're testable without real clocks/timers.
 *  Debounce is handled by the caller (it schedules this check after the debounce window). */
export function shouldNudge(args: {
  isRecording: boolean;
  armed: boolean; // false once we've nudged for the current call; re-armed on mic-off
  now: number;
  lastStopAt: number; // epoch ms of the last recording stop (0 = never)
  cooldownMs: number;
}): boolean {
  if (args.isRecording) return false; // already capturing — nothing to nudge
  if (!args.armed) return false; // at most one nudge per call
  if (args.lastStopAt && args.now - args.lastStopAt < args.cooldownMs) return false; // post-stop cooldown
  return true;
}

/** Did a sensor run look healthy (so the respawn backoff may reset)? One that exits at once without
 *  a single parsed line is a broken helper — it keeps the grown backoff instead of respawning every 1 s. */
export function isHealthyRun(ranMs: number, lines: number): boolean {
  return lines > 0 || ranMs >= 10_000;
}

export type AutoStopState = { armed: boolean; misses: number };

/** One step of the auto-stop countdown, per `owners` line (mur004). `meetingOwner` = some owner
 *  matches the allowlist (prefix-aware); the ignore-list is deliberately NOT consulted — a dictation
 *  tool holding the mic must not read as "meeting gone". Arms once a meeting app is seen during the
 *  recording, then stops after `stopAfter` consecutive lines without one. Not recording → reset, so
 *  a recording that never had a meeting app (or a user stop mid-countdown) never auto-stops. */
export function autoStopStep(
  state: AutoStopState,
  args: { recording: boolean; meetingOwner: boolean; stopAfter: number },
): { state: AutoStopState; stop: boolean } {
  const reset = { armed: false, misses: 0 };
  if (!args.recording) return { state: reset, stop: false };
  if (args.meetingOwner) return { state: { armed: true, misses: 0 }, stop: false };
  if (!state.armed) return { state, stop: false };
  const misses = state.misses + 1;
  return misses >= args.stopAfter ? { state: reset, stop: true } : { state: { armed: true, misses }, stop: false };
}

// ── Watcher ─────────────────────────────────────────────────────────────────────────────────────

export class MeetingWatcher {
  private proc: Subprocess<"ignore", "pipe", "ignore"> | null = null;
  private stopped = false;
  private micOn = false;
  private owners: string[] = [];
  private armed = true; // may nudge for the current call
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private lastStopAt = 0;
  private autoStop: AutoStopState = { armed: false, misses: 0 }; // mur004 countdown state
  private wasRecording = false; // last isRecording() read, to catch a stop made by the CLI/menubar (see noteRecording)
  private stopping = false; // an auto-stop is awaiting recorder.stop() (which blocks through finalize)
  private readonly executeCmd: string;

  constructor(private cfg: Config, private recorder: Recorder) {
    // The one-click action terminal-notifier runs when the banner is clicked. Use THIS daemon's own
    // bun + the repo's cli.ts (both absolute) so it doesn't depend on PATH at click time.
    const cli = join(cfg.repoDir, "src", "cli.ts");
    this.executeCmd = `${shq(process.execPath)} ${shq(cli)} record`;
  }

  /** Start the watcher loop (auto-respawns the sensor with backoff until stop()). */
  start(): void {
    this.stopped = false;
    void this.runLoop();
    log.info("meetwatch", `meeting detection on — mode=notify allow=[${this.cfg.autorecord.apps.join(", ")}]${this.cfg.autorecord.ignoreApps.length ? ` ignore=[${this.cfg.autorecord.ignoreApps.join(", ")}]` : ""} stop_after=${this.cfg.autorecord.stopAfterSeconds}`);
  }

  /** Stop the watcher and tear down the sensor process + any pending timer. */
  stop(): void {
    this.stopped = true;
    this.clearDebounce();
    try { this.proc?.kill(); } catch {}
    this.proc = null;
  }

  /** Tell the watcher a recording just stopped, so the cooldown suppresses an immediate re-nudge.
   *  Called by noteRecording() when it sees a recording end, and by the control API on /record/stop. */
  markRecordingStopped(): void {
    this.lastStopAt = Date.now();
  }

  /** `murmur record`/`stop` run in the CLI process, not the daemon, so nothing tells the watcher a
   *  recording ended; notice it from the periodic isRecording() read instead. Start the cooldown and
   *  drop the detected-meeting flag. Not for an auto-stop in flight: that path deliberately skips the
   *  cooldown (back-to-back calls) and clears the flag itself. */
  private noteRecording(recording: boolean): void {
    if (this.wasRecording && !recording && !this.stopping) {
      this.markRecordingStopped();
      void clearMeetingDetected(this.cfg).catch(() => {});
    }
    this.wasRecording = recording;
  }

  /** Respawn the sensor on unexpected exit, with bounded backoff — a dead sensor must never crash
   *  the daemon or busy-loop. */
  private async runLoop(): Promise<void> {
    let backoffMs = 1000;
    while (!this.stopped) {
      const startedAt = Date.now();
      try {
        const lines = await this.runOnce();
        if (isHealthyRun(Date.now() - startedAt, lines)) backoffMs = 1000; // it ran → reset backoff
      } catch (err) {
        log.warn("meetwatch", `watch-mic error: ${String(err)}`);
      }
      this.autoStop = { ...this.autoStop, misses: 0 }; // no owner lines while the sensor is down → restart absence counting (armed is kept)
      if (this.stopped) break;
      log.warn("meetwatch", `watch-mic exited — restarting in ${backoffMs}ms`);
      await sleep(backoffMs);
      backoffMs = Math.min(backoffMs * 2, 30_000);
    }
  }

  /** Spawn one sensor process and consume its stdout until it exits; returns how many lines parsed. */
  private async runOnce(): Promise<number> {
    const proc = Bun.spawn([this.cfg.ownscribeBin, "watch-mic"], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
      env: { ...process.env, PATH: this.cfg.childPath },
    });
    this.proc = proc;
    const decoder = new TextDecoder();
    let buf = "";
    let lines = 0;
    for await (const chunk of proc.stdout) {
      buf += decoder.decode(chunk, { stream: true });
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        const edge = parseWatchLine(line);
        if (edge) { lines++; this.onEdge(edge); }
      }
    }
    await proc.exited;
    return lines;
  }

  private onEdge(edge: MicEdge): void {
    if (edge.kind === "owners") { // periodic report: recording-end tracking + auto-stop — never reaches the mic on/off + nudge logic
      const recording = this.recorder.isRecording();
      this.noteRecording(recording);
      if (this.cfg.autorecord.stopAfterSeconds > 0) this.onOwners(edge.owners, recording);
      return;
    }
    if (edge.kind === "off") {
      this.micOn = false;
      this.owners = [];
      this.clearDebounce();
      this.armed = true; // re-arm: the next call may nudge again
      void clearMeetingDetected(this.cfg).catch(() => {});
      return;
    }
    // Rising edge (or owner refresh while on).
    this.micOn = true;
    this.owners = edge.owners;
    const { apps, ignoreApps } = this.cfg.autorecord;
    if (!this.armed) return; // already nudged for this call
    if (!isMeetingEdge(edge.owners, apps, ignoreApps)) return; // not a meeting (e.g. dictation) → ignore
    // Debounce: only nudge if the mic is still live after the window (filters dings / quick blips).
    this.clearDebounce();
    this.debounceTimer = setTimeout(() => this.maybeNudge(), this.cfg.autorecord.debounceSeconds * 1000);
  }

  private onOwners(owners: string[], recording: boolean): void {
    if (this.stopping) return; // a previous auto-stop is still finalizing
    const meetingOwner = owners.some((o) => matchesApp(o, this.cfg.autorecord.apps));
    const wasArmed = this.autoStop.armed;
    const step = autoStopStep(this.autoStop, {
      recording,
      meetingOwner,
      stopAfter: this.cfg.autorecord.stopAfterSeconds,
    });
    this.autoStop = step.state;
    if (step.state.armed && !wasArmed) log.info("meetwatch", "auto-stop armed — meeting app holds the mic during this recording");
    if (step.stop) void this.autoStopRecording();
  }

  /** Stop the recording because its meeting app released the mic. recorder.stop() blocks through
   *  finalize (minutes) and can throw, so: guard against re-entry and only announce a stop that
   *  happened. Deliberately NO lastStopAt/cooldown: the call has ended, so the next call's nudge
   *  (back-to-back meetings) must not be swallowed; a click during finalize is refused by
   *  recorder.start() with a banner rather than clobbering the finalizing recording. */
  private async autoStopRecording(): Promise<void> {
    this.stopping = true;
    log.info("meetwatch", `meeting app released the mic for ${this.cfg.autorecord.stopAfterSeconds}s — auto-stopping recording`);
    void clearMeetingDetected(this.cfg).catch(() => {});
    try {
      const res = await this.recorder.stop();
      if (res.ok) notify(this.cfg, "Meeting ended — recording stopped");
      else log.info("meetwatch", `auto-stop: ${res.message}`);
    } catch (err) {
      log.warn("meetwatch", `auto-stop failed: ${String(err)}`);
    } finally {
      this.stopping = false;
      this.wasRecording = false; // the stop is accounted for — don't read its tail as a CLI stop
    }
  }

  private maybeNudge(): void {
    this.debounceTimer = null;
    if (!this.micOn) return; // mic went off during the debounce window
    const ok = shouldNudge({
      isRecording: this.recorder.isRecording(),
      armed: this.armed,
      now: Date.now(),
      lastStopAt: this.lastStopAt,
      cooldownMs: this.cfg.autorecord.cooldownSeconds * 1000,
    });
    if (!ok) return;
    this.armed = false; // one nudge per call
    const meetingApp = this.owners.find((o) => this.cfg.autorecord.apps.includes(o));
    log.info("meetwatch", `meeting detected (${meetingApp ?? this.owners.join(",")}) — nudging`);
    notify(this.cfg, "Click to record — ignore to skip", { subtitle: "Meeting detected", execute: this.executeCmd });
    void setMeetingDetected(this.cfg, meetingApp).catch(() => {});
  }

  private clearDebounce(): void {
    if (this.debounceTimer) { clearTimeout(this.debounceTimer); this.debounceTimer = null; }
  }
}
