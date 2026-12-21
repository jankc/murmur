// Tests for the pure meeting-detection policy: parsing watch-mic output, classifying a mic-on edge
// against the allow/ignore lists, and the non-timing nudge guards. No subprocess/notify — these are
// the decision functions the MeetingWatcher orchestrates.
import { test, expect, describe } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseWatchLine, isMeetingEdge, shouldNudge, isHealthyRun, autoStopStep, MeetingWatcher, type AutoStopState } from "./meetwatch.ts";
import type { Config } from "./config.ts";
import type { Recorder } from "./recorder.ts";

const ALLOW = ["com.microsoft.teams2", "com.tinyspeck.slackmacgap", "us.zoom.xos"];
const VOICEINK = "com.prakashjoshipax.VoiceInk";

describe("parseWatchLine", () => {
  test("parses `mic on` with a comma-separated owner list", () => {
    expect(parseWatchLine("mic on com.microsoft.teams2,com.foo")).toEqual({
      kind: "on",
      owners: ["com.microsoft.teams2", "com.foo"],
    });
  });

  test("parses `mic on` with no owners (unknown owner → empty list)", () => {
    expect(parseWatchLine("mic on")).toEqual({ kind: "on", owners: [] });
  });

  test("trims whitespace around the marker and each owner", () => {
    expect(parseWatchLine("  mic on  com.a , com.b ")).toEqual({ kind: "on", owners: ["com.a", "com.b"] });
  });

  test("parses `mic off`", () => {
    expect(parseWatchLine("mic off")).toEqual({ kind: "off" });
  });

  test("parses the periodic `owners` report (list, empty, trimmed)", () => {
    expect(parseWatchLine("owners com.microsoft.teams2.modulehost,com.foo")).toEqual({ kind: "owners", owners: ["com.microsoft.teams2.modulehost", "com.foo"] });
    expect(parseWatchLine("owners")).toEqual({ kind: "owners", owners: [] });
    expect(parseWatchLine("owners ")).toEqual({ kind: "owners", owners: [] });
    expect(parseWatchLine("  owners  com.a , com.b ")).toEqual({ kind: "owners", owners: ["com.a", "com.b"] });
  });

  test("a lookalike prefix is not an owners line", () => {
    expect(parseWatchLine("ownersx com.a")).toBeNull();
  });

  test("returns null for unrelated lines (stderr noise / blanks)", () => {
    expect(parseWatchLine("")).toBeNull();
    expect(parseWatchLine("starting up")).toBeNull();
  });
});

describe("isMeetingEdge", () => {
  test("an allowlisted mic owner is a meeting", () => {
    expect(isMeetingEdge(["com.microsoft.teams2"], ALLOW, [])).toBe(true);
  });

  test("a helper sub-process of an allowlisted app counts (Teams opens the mic as .modulehost)", () => {
    expect(isMeetingEdge(["com.microsoft.teams2.modulehost"], ALLOW, [])).toBe(true);
  });

  test("the dot boundary prevents a lookalike id from matching", () => {
    expect(isMeetingEdge(["com.microsoft.teams2x"], ALLOW, [])).toBe(false);
  });

  test("a dictation app holding the mic (meeting app merely running, not owning) is NOT a meeting", () => {
    // VoiceInk owns the mic; Teams may be running but does not appear as a mic owner.
    expect(isMeetingEdge([VOICEINK], ALLOW, [])).toBe(false);
  });

  test("the ignore-list hard-vetoes even when an allowlisted app also holds the mic", () => {
    expect(isMeetingEdge([VOICEINK, "com.microsoft.teams2"], ALLOW, [VOICEINK])).toBe(false);
  });

  test("unknown / empty owners fail closed (no meeting)", () => {
    expect(isMeetingEdge([], ALLOW, [])).toBe(false);
    expect(isMeetingEdge(["com.unknown.app"], ALLOW, [])).toBe(false);
  });
});

describe("shouldNudge", () => {
  const base = { isRecording: false, armed: true, now: 1_000_000, lastStopAt: 0, cooldownMs: 30_000 };

  test("nudges when idle, armed, and outside any cooldown", () => {
    expect(shouldNudge(base)).toBe(true);
  });

  test("never nudges while already recording", () => {
    expect(shouldNudge({ ...base, isRecording: true })).toBe(false);
  });

  test("never nudges when disarmed (already nudged this call)", () => {
    expect(shouldNudge({ ...base, armed: false })).toBe(false);
  });

  test("suppresses a nudge within the post-stop cooldown", () => {
    expect(shouldNudge({ ...base, lastStopAt: base.now - 5_000 })).toBe(false); // 5s after stop, cooldown 30s
  });

  test("allows a nudge once the cooldown has elapsed", () => {
    expect(shouldNudge({ ...base, lastStopAt: base.now - 31_000 })).toBe(true);
  });
});

describe("autoStopStep", () => {
  const idle: AutoStopState = { armed: false, misses: 0 };
  const step = (state: AutoStopState, meetingOwner: boolean, recording = true, stopAfter = 3) =>
    autoStopStep(state, { recording, meetingOwner, stopAfter });

  test("never armed (no meeting app seen) → never stops, however long", () => {
    let st = idle;
    for (let i = 0; i < 50; i++) {
      const r = step(st, false);
      expect(r.stop).toBe(false);
      st = r.state;
    }
  });

  test("armed, then stopAfter consecutive misses → stop and reset", () => {
    let st = step(idle, true).state;
    expect(st).toEqual({ armed: true, misses: 0 });
    st = step(st, false).state;
    st = step(st, false).state;
    const r = step(st, false);
    expect(r.stop).toBe(true);
    expect(r.state).toEqual(idle);
  });

  test("misses below the threshold, then the owner returns → no stop, misses reset", () => {
    let st = step(idle, true).state;
    st = step(st, false).state;
    st = step(st, false).state;
    expect(st.misses).toBe(2);
    const r = step(st, true);
    expect(r).toEqual({ state: { armed: true, misses: 0 }, stop: false });
  });

  test("not recording → reset (e.g. the user stopped during the countdown)", () => {
    const r = step({ armed: true, misses: 2 }, false, false);
    expect(r).toEqual({ state: idle, stop: false });
  });

  test("a non-allowlisted owner beside the meeting app is still a meeting owner → no stop", () => {
    // The watcher computes meetingOwner = owners.some(matchesApp(allow)); the ignore-list is not consulted.
    const owners = [VOICEINK, "com.microsoft.teams2.modulehost"];
    const meetingOwner = owners.some((o) => ALLOW.some((a) => o === a || o.startsWith(a + ".")));
    expect(step({ armed: true, misses: 2 }, meetingOwner)).toEqual({ state: { armed: true, misses: 0 }, stop: false });
  });
});

describe("isHealthyRun", () => {
  test("a helper that exits at once without output is unhealthy; one that produced a line or ran 10 s is healthy", () => {
    expect(isHealthyRun(50, 0)).toBe(false);
    expect(isHealthyRun(9_999, 0)).toBe(false);
    expect(isHealthyRun(50, 1)).toBe(true);
    expect(isHealthyRun(10_000, 0)).toBe(true);
  });
});

describe("MeetingWatcher owners lines", () => {
  const mk = (recording: boolean, stopAfterSeconds: number) => {
    const stops: number[] = [];
    const recorder = {
      isRecording: () => recording,
      stop: async () => { stops.push(1); return { ok: false, message: "test" }; }, // ok:false → no notify
    } as unknown as Recorder;
    const cfg = { repoDir: "/x", autorecord: { apps: ALLOW, ignoreApps: [], debounceSeconds: 4, cooldownSeconds: 30, stopAfterSeconds } } as unknown as Config;
    const w = new MeetingWatcher(cfg, recorder);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return { w: w as any, stops };
  };
  const teams = { kind: "owners", owners: ["com.microsoft.teams2.modulehost"] } as const;
  const none = { kind: "owners", owners: [] } as const;

  test("an owners line with a meeting app neither nudges nor sets micOn", () => {
    const { w } = mk(false, 5);
    w.onEdge(teams);
    expect(w.micOn).toBe(false);
    expect(w.debounceTimer).toBeNull();
    expect(w.owners).toEqual([]);
  });

  test("armed by the meeting app, stops after stopAfter empty reports; no nudge cooldown (back-to-back calls)", async () => {
    const { w, stops } = mk(true, 5);
    w.onEdge(teams);
    for (let i = 0; i < 4; i++) w.onEdge(none);
    expect(stops.length).toBe(0);
    w.onEdge(none);
    expect(stops.length).toBe(1);
    expect(w.lastStopAt).toBe(0); // the next call's nudge must not be swallowed by the cooldown
    expect(w.stopping).toBe(true);
    await Bun.sleep(0);
    expect(w.stopping).toBe(false);
  });

  test("stopAfterSeconds = 0 ignores owners lines entirely", () => {
    const { w, stops } = mk(true, 0);
    w.onEdge(teams);
    for (let i = 0; i < 50; i++) w.onEdge(none);
    expect(stops.length).toBe(0);
    expect(w.autoStop).toEqual({ armed: false, misses: 0 });
  });
});

describe("MeetingWatcher recording-end detection (stop made by the CLI/menubar)", () => {
  const mk = (stopAfterSeconds: number) => {
    const dir = mkdtempSync(join(tmpdir(), "murmur-meetwatch-"));
    const meetingFile = join(dir, "meeting.json");
    writeFileSync(meetingFile, JSON.stringify({ active: true, detectedAt: Date.now() }));
    const rec = { on: true };
    const recorder = { isRecording: () => rec.on, stop: async () => { rec.on = false; return { ok: false, message: "test" }; } } as unknown as Recorder;
    const cfg = { repoDir: "/x", paths: { meetingFile }, autorecord: { apps: ALLOW, ignoreApps: [], debounceSeconds: 4, cooldownSeconds: 30, stopAfterSeconds } } as unknown as Config;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return { w: new MeetingWatcher(cfg, recorder) as any, rec, meetingFile, dir };
  };
  const teams = { kind: "owners", owners: ["com.microsoft.teams2.modulehost"] } as const;
  const none = { kind: "owners", owners: [] } as const;

  test("a recording that ends outside the daemon starts the cooldown and clears the detected-meeting flag", async () => {
    const { w, rec, meetingFile, dir } = mk(0);
    w.onEdge(none); // still recording
    expect(w.lastStopAt).toBe(0);
    rec.on = false; // `murmur stop` in the CLI process
    w.onEdge(none);
    expect(w.lastStopAt).toBeGreaterThan(0);
    await Bun.sleep(20);
    expect(JSON.parse(readFileSync(meetingFile, "utf8")).active).toBe(false);
    const stamped = w.lastStopAt;
    w.onEdge(none); // already idle: no repeated transition
    expect(w.lastStopAt).toBe(stamped);
    rmSync(dir, { recursive: true, force: true });
  });

  test("an auto-stop does not trigger the cooldown, even when the recording ends before its stop() returns", async () => {
    const { w, rec, dir } = mk(2);
    w.onEdge(teams);
    w.onEdge(none);
    w.onEdge(none); // 2nd empty report → auto-stop; recorder.stop() flips isRecording() to false
    w.onEdge(none); // observed mid-finalize (stopping)
    await Bun.sleep(5);
    w.onEdge(none); // after the stop settled
    expect(rec.on).toBe(false);
    expect(w.lastStopAt).toBe(0);
    rmSync(dir, { recursive: true, force: true });
  });
});
