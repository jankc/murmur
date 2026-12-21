import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "./config.ts";
import { buildPaths } from "./paths.ts";
import { MeetingRecorder } from "./recorder.ts";

let base: string;
let cfg: Config;

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "murmur-recorder-"));
  // pythonBin=false → aec.py "fails" → exercises the plain-mix fallback without the asr venv.
  // childPath has ffmpeg/ffprobe but no terminal-notifier, so recovery/failure banners don't pop up during `bun test`.
  const bin = join(base, "bin");
  mkdirSync(bin);
  for (const t of ["ffmpeg", "ffprobe"]) symlinkSync(Bun.which(t)!, join(bin, t));
  cfg = { paths: buildPaths(base), repoDir: base, pythonBin: "/usr/bin/false", childPath: bin } as unknown as Config;
  mkdirSync(cfg.paths.partialDir, { recursive: true });
  mkdirSync(join(base, "state"), { recursive: true });
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

/** A 3 s float WAV whose header claims only 4 KiB of data — what a SIGKILLed ownscribe leaves. */
function staleTrack(path: string, rate: number): void {
  Bun.spawnSync(["ffmpeg", "-y", "-loglevel", "error", "-f", "lavfi", "-i", `sine=frequency=440:sample_rate=${rate}:duration=3`, "-c:a", "pcm_f32le", path]);
  const buf = readFileSync(path);
  const data = buf.indexOf("data");
  buf.writeUInt32LE(4096, data + 4);
  buf.writeUInt32LE(4096 + data, 4);
  writeFileSync(path, buf);
}

function seconds(path: string): number {
  const out = Bun.spawnSync(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", path]);
  return Number(out.stdout.toString().trim());
}

test("ownscribe killed before merging: recovers the recording from its .tmp.wav tracks", async () => {
  const name = "meeting-2026-10-02_16-39-33";
  const capture = join(cfg.paths.partialDir, `${name}.oa.wav`);
  staleTrack(`${capture}.sys.tmp.wav`, 24000);
  staleTrack(`${capture}.mic.tmp.wav`, 48000);
  writeFileSync(cfg.paths.recordingState, JSON.stringify({ backend: "ownscribe", base: name, startedAt: Date.now(), parts: [{ pid: 2 ** 22 + 1, file: capture }] }));

  const out = await new MeetingRecorder(cfg).finalizeOrphans();

  expect(out).toBe(join(cfg.paths.inboxDir, name, "recording.flac"));
  expect(seconds(out!)).toBeGreaterThan(2.9); // the full 3 s, not the 4 KiB the header claims
  expect(readdirSync(cfg.paths.partialDir)).toEqual([]); // tracks consumed only after success
  expect(existsSync(cfg.paths.recordingState)).toBe(false);
});

test("start() refuses while a previous recording is still finalizing, leaving recording.json untouched", async () => {
  const state = JSON.stringify({ backend: "ownscribe", base: "meeting-2026-11-13_10-00-00", startedAt: Date.now(), parts: [{ pid: 2 ** 22 + 1, file: "x.oa.wav" }], stoppingPid: process.pid });
  writeFileSync(cfg.paths.recordingState, state);

  // childPath without terminal-notifier: the refusal banner must not pop up during `bun test`.
  const res = await new MeetingRecorder({ ...cfg, childPath: "/nonexistent" }).start();

  expect(res).toEqual({ ok: false, message: "previous recording is still finalizing" });
  expect(readFileSync(cfg.paths.recordingState, "utf8")).toBe(state);
});

test("orphan sweep leaves a recording alone while a live stop() is finalizing it", async () => {
  const name = "meeting-2026-10-16_14-01-27";
  const capture = join(cfg.paths.partialDir, `${name}.oa.wav`);
  staleTrack(`${capture}.mic.tmp.wav`, 48000);
  const state = { backend: "ownscribe", base: name, startedAt: Date.now(), parts: [{ pid: 2 ** 22 + 1, file: capture }] };
  writeFileSync(cfg.paths.recordingState, JSON.stringify({ ...state, stoppingPid: process.pid }));

  expect(await new MeetingRecorder(cfg).finalizeOrphans()).toBeNull();
  expect(existsSync(`${capture}.mic.tmp.wav`)).toBe(true);

  // The stopper died mid-finalize → the sweep takes over.
  writeFileSync(cfg.paths.recordingState, JSON.stringify({ ...state, stoppingPid: 2 ** 22 + 1 }));
  expect(await new MeetingRecorder(cfg).finalizeOrphans()).toBe(join(cfg.paths.inboxDir, name, "recording.flac"));
});

test("context.md saved into the stage folder by `record --context` survives finalize into inbox/<base>/", async () => {
  const name = "meeting-2026-12-01_09-00-00";
  const capture = join(cfg.paths.partialDir, `${name}.oa.wav`);
  Bun.spawnSync(["ffmpeg", "-y", "-loglevel", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=1", capture]);
  const stage = join(cfg.paths.partialDir, name);
  mkdirSync(stage, { recursive: true });
  writeFileSync(join(stage, "context.md"), "weekly sync with Acme");
  writeFileSync(join(stage, "recording.flac"), "stale"); // a stale encode must still be replaced
  writeFileSync(cfg.paths.recordingState, JSON.stringify({ backend: "ownscribe", base: name, startedAt: Date.now(), parts: [{ pid: 2 ** 22 + 1, file: capture }] }));

  const out = await new MeetingRecorder(cfg).finalizeOrphans();

  expect(out).toBe(join(cfg.paths.inboxDir, name, "recording.flac"));
  expect(readFileSync(join(cfg.paths.inboxDir, name, "context.md"), "utf8")).toBe("weekly sync with Acme");
  expect(seconds(out!)).toBeGreaterThan(0.9); // real audio, not the stale placeholder
});

test("start() with a capture that exits immediately fails and leaves no state file", async () => {
  const bin = join(base, "dead-ownscribe");
  writeFileSync(bin, "#!/bin/sh\nexit 1\n");
  chmodSync(bin, 0o755);
  const c = { ...cfg, recordBackend: "ownscribe", ownscribeBin: bin, maxDurationSeconds: 60, meetingsBase: base } as unknown as Config;

  const res = await new MeetingRecorder(c, 300).start();

  expect(res.ok).toBe(false);
  expect(res.message).toContain("murmur doctor");
  expect(existsSync(cfg.paths.recordingState)).toBe(false);
});

test("a failed recovery in the orphan sweep is flagged once (failNotified) and keeps its state for the retry", async () => {
  const name = "meeting-2026-12-02_09-00-00";
  const capture = join(cfg.paths.partialDir, `${name}.oa.wav`);
  writeFileSync(capture, "not audio"); // non-empty but untranscodable → finalize "failed"
  writeFileSync(cfg.paths.recordingState, JSON.stringify({ backend: "ownscribe", base: name, startedAt: Date.now(), parts: [{ pid: 2 ** 22 + 1, file: capture }] }));

  const rec = new MeetingRecorder(cfg);
  await rec.finalizeOrphans();
  expect(JSON.parse(readFileSync(cfg.paths.recordingState, "utf8")).failNotified).toBe(true);
  expect(existsSync(capture)).toBe(true);
  await rec.finalizeOrphans(); // the retry keeps the flag, so it does not notify again
  expect(JSON.parse(readFileSync(cfg.paths.recordingState, "utf8")).failNotified).toBe(true);
});

test("the orphan sweep leaves a recording alone while another live process holds the stoppingPid claim", async () => {
  const name = "meeting-2026-12-03_09-00-00";
  const capture = join(cfg.paths.partialDir, `${name}.oa.wav`);
  writeFileSync(capture, "not audio");
  const other = Bun.spawn(["sleep", "30"]);
  try {
    const state = JSON.stringify({ backend: "ownscribe", base: name, startedAt: Date.now(), parts: [{ pid: 2 ** 22 + 1, file: capture }], stoppingPid: other.pid });
    writeFileSync(cfg.paths.recordingState, state);

    expect(await new MeetingRecorder(cfg).finalizeOrphans()).toBeNull();

    expect(readFileSync(cfg.paths.recordingState, "utf8")).toBe(state);
    expect(existsSync(capture)).toBe(true);
  } finally {
    other.kill();
  }
});

test("a failed sweep finalize releases its stoppingPid claim; start() then gives up on it and records anyway, keeping its raw capture", async () => {
  const name = "meeting-2026-12-04_09-00-00";
  const capture = join(cfg.paths.partialDir, `${name}.oa.wav`);
  writeFileSync(capture, "not audio"); // untranscodable → finalize "failed"
  writeFileSync(cfg.paths.recordingState, JSON.stringify({ backend: "ownscribe", base: name, startedAt: Date.now(), parts: [{ pid: 2 ** 22 + 1, file: capture }] }));

  await new MeetingRecorder(cfg).finalizeOrphans();
  expect(JSON.parse(readFileSync(cfg.paths.recordingState, "utf8")).stoppingPid).toBeUndefined();

  // The new capture exits at once, so start() still fails, but for the NEW recording, not the stuck one.
  const bin = join(base, "dead-ownscribe");
  writeFileSync(bin, "#!/bin/sh\nexit 1\n");
  chmodSync(bin, 0o755);
  const c = { ...cfg, recordBackend: "ownscribe", ownscribeBin: bin, maxDurationSeconds: 60, meetingsBase: base } as unknown as Config;
  const res = await new MeetingRecorder(c, 300).start();

  expect(res.message).toContain("murmur doctor");
  expect(existsSync(capture)).toBe(true);
});

test("ownscribe merge died midway: a partial .oa.wav next to its tracks is rebuilt from the tracks, which are cleaned only after success", async () => {
  const name = "meeting-2026-12-05_09-00-00";
  const capture = join(cfg.paths.partialDir, `${name}.oa.wav`);
  Bun.spawnSync(["ffmpeg", "-y", "-loglevel", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=0.5", capture]); // the truncated merge
  staleTrack(`${capture}.sys.tmp.wav`, 24000);
  staleTrack(`${capture}.mic.tmp.wav`, 48000);
  writeFileSync(cfg.paths.recordingState, JSON.stringify({ backend: "ownscribe", base: name, startedAt: Date.now(), parts: [{ pid: 2 ** 22 + 1, file: capture }] }));

  const out = await new MeetingRecorder(cfg).finalizeOrphans();

  expect(out).toBe(join(cfg.paths.inboxDir, name, "recording.flac"));
  expect(seconds(out!)).toBeGreaterThan(2.9); // the tracks' 3 s, not the partial's 0.5 s
  expect(readdirSync(cfg.paths.partialDir)).toEqual([]);
});

test("ownscribe partial merge whose tracks cannot be recovered keeps everything and reports failed", async () => {
  const name = "meeting-2026-12-06_09-00-00";
  const capture = join(cfg.paths.partialDir, `${name}.oa.wav`);
  writeFileSync(capture, "partial");
  writeFileSync(`${capture}.mic.tmp.wav`, "not audio");
  writeFileSync(cfg.paths.recordingState, JSON.stringify({ backend: "ownscribe", base: name, startedAt: Date.now(), parts: [{ pid: 2 ** 22 + 1, file: capture }] }));

  expect(await new MeetingRecorder(cfg).finalizeOrphans()).toBeNull();

  expect(readFileSync(capture, "utf8")).toBe("partial");
  expect(existsSync(`${capture}.mic.tmp.wav`)).toBe(true);
  expect(existsSync(cfg.paths.recordingState)).toBe(true);
});

test("a normally merged ownscribe capture (no .tmp.wav tracks) finalizes as before", async () => {
  const name = "meeting-2026-12-07_09-00-00";
  const capture = join(cfg.paths.partialDir, `${name}.oa.wav`);
  Bun.spawnSync(["ffmpeg", "-y", "-loglevel", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=1", capture]);
  writeFileSync(cfg.paths.recordingState, JSON.stringify({ backend: "ownscribe", base: name, startedAt: Date.now(), parts: [{ pid: 2 ** 22 + 1, file: capture }] }));

  const out = await new MeetingRecorder(cfg).finalizeOrphans();

  expect(seconds(out!)).toBeGreaterThan(0.9);
  expect(readdirSync(cfg.paths.partialDir)).toEqual([]);
});
