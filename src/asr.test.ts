// Tests for the chunk↔turn merge — the deterministic core of diarization.
import { test, expect, describe } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "./config.ts";
import { probeDurationSeconds } from "./ffprobe.ts";
import { assignSpeakers, trimSilence, trimWindow, type Chunk, type Turn } from "./engines/asr.ts";

const chunk = (start: number, end: number, text: string): Chunk => ({ start, end, text });
const turn = (start: number, end: number, speaker: string): Turn => ({ start, end, speaker });

describe("assignSpeakers", () => {
  test("assigns each chunk to the max-overlap speaker", () => {
    const chunks = [chunk(0, 2, "hi"), chunk(2, 4, "there")];
    const turns = [turn(0, 2, "SPEAKER_00"), turn(2, 4, "SPEAKER_01")];
    const out = assignSpeakers(chunks, turns);
    expect(out).toContain("[SPEAKER_00] hi");
    expect(out).toContain("[SPEAKER_01] there");
  });

  test("groups consecutive same-speaker chunks into one line", () => {
    const chunks = [chunk(0, 2, "one"), chunk(2, 4, "two"), chunk(4, 6, "three")];
    const turns = [turn(0, 6, "SPEAKER_00")];
    const out = assignSpeakers(chunks, turns).trim();
    expect(out.split("\n")).toHaveLength(1);
    expect(out).toContain("[SPEAKER_00] one two three");
  });

  test("formats the timestamp as HH:MM:SS.mmm from the group's first chunk", () => {
    const out = assignSpeakers([chunk(6.9, 8.4, "x")], [turn(6.9, 8.4, "SPEAKER_00")]);
    expect(out).toContain("[00:00:06.900] [SPEAKER_00] x");
  });

  test("a chunk with no overlapping turn inherits the previous speaker", () => {
    const chunks = [chunk(0, 2, "a"), chunk(2, 4, "b")]; // 2nd chunk overlaps no turn
    const turns = [turn(0, 2, "SPEAKER_01")];
    const out = assignSpeakers(chunks, turns).trim();
    expect(out.split("\n")).toHaveLength(1); // both attributed to SPEAKER_01, grouped
    expect(out).toContain("[SPEAKER_01] a b");
  });

  test("partial overlap picks the dominant speaker", () => {
    // chunk 0–10 overlaps SPEAKER_00 for 2s, SPEAKER_01 for 8s → SPEAKER_01 wins
    const out = assignSpeakers([chunk(0, 10, "hello")], [turn(0, 2, "SPEAKER_00"), turn(2, 10, "SPEAKER_01")]);
    expect(out).toContain("[SPEAKER_01] hello");
  });

  test("skips empty/whitespace chunks and collapses inner whitespace", () => {
    const chunks = [chunk(0, 1, "  hi  "), chunk(1, 2, "   "), chunk(2, 3, "you")];
    const turns = [turn(0, 3, "SPEAKER_00")];
    const out = assignSpeakers(chunks, turns).trim();
    expect(out).toBe("[00:00:00.000] [SPEAKER_00] hi you");
  });

  test("no turns at all → everything falls back to SPEAKER_00", () => {
    const out = assignSpeakers([chunk(0, 2, "alone")], []);
    expect(out).toContain("[SPEAKER_00] alone");
  });
});

describe("trimSilence", () => {
  const hasFfmpeg = !!Bun.which("ffmpeg");
  const run = async (args: string[]) => {
    const p = Bun.spawn(["ffmpeg", "-hide_banner", "-loglevel", "error", "-nostdin", "-y", ...args], { stdout: "ignore", stderr: "ignore" });
    await p.exited;
  };
  const cfg = { childPath: process.env.PATH, trimThresholdDb: -30 } as unknown as Config;

  test("trimWindow adds the confirming sound back to each measured cut", () => {
    // 3s silence + 17s speech + 3s silence = 23s; each silenceremove pass overshoots by 2s.
    expect(trimWindow(23, 18, 18)).toEqual({ start: 3, end: 20 });
    expect(trimWindow(3, 1, 1)).toEqual({ start: 0, end: 3 }); // a 3s memo is kept whole
  });

  test.skipIf(!hasFfmpeg)("keeps the speech at both ends: ~17s out, offset ~3s", async () => {
    const dir = mkdtempSync(join(tmpdir(), "murmur-trim-test-"));
    try {
      const sil = ["-f", "lavfi", "-i", "anullsrc=r=16000:cl=mono"];
      const tone = ["-f", "lavfi", "-i", "sine=f=440:r=16000"];
      await run([...sil, "-t", "3", join(dir, "sil.wav")]);
      await run([...tone, "-t", "17", join(dir, "tone.wav")]);
      await run([...tone, "-t", "3", join(dir, "memo.wav")]);
      const sil_ = join(dir, "sil.wav"), tone_ = join(dir, "tone.wav");
      await run(["-i", sil_, "-i", tone_, "-i", sil_, "-filter_complex", "[0][1][2]concat=n=3:v=0:a=1", join(dir, "full.wav")]);
      const ac = new AbortController();

      const t = await trimSilence(cfg, join(dir, "full.wav"), "t", join(dir, "asr.log"), ac.signal);
      try {
        expect(t.path).not.toBe(join(dir, "full.wav"));
        expect(t.offset).toBeGreaterThan(2.7);
        expect(t.offset).toBeLessThan(3.3);
        expect(Math.abs((await probeDurationSeconds(cfg, t.path))! - 17)).toBeLessThan(0.3);
      } finally {
        await t.cleanup();
      }

      const m = await trimSilence(cfg, join(dir, "memo.wav"), "m", join(dir, "asr.log"), ac.signal);
      try {
        expect(m.offset).toBeLessThan(0.3);
        expect(Math.abs((await probeDurationSeconds(cfg, m.path))! - 3)).toBeLessThan(0.3);
      } finally {
        await m.cleanup();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
