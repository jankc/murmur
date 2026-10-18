import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
  cfg = { paths: buildPaths(base), repoDir: base, pythonBin: "/usr/bin/false", childPath: process.env.PATH } as unknown as Config;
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
