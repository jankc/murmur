// Worker: an external file whose stem equals a managed recording's basename must never relocate
// that managed recording (move() resolves by basename). Failure path needs no mocks: a missing asr
// venv python makes transcribe() throw immediately.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "./config.ts";
import { buildPaths } from "./paths.ts";
import { Queue } from "./queue.ts";
import { Worker } from "./worker.ts";

let base: string;
let cfg: Config;

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "murmur-worker-"));
  // childPath without terminal-notifier: the failure banner must not pop up during `bun test`.
  cfg = { paths: buildPaths(base), repoDir: base, trimSilence: false, pythonBin: join(base, "no-python"), childPath: "/nonexistent" } as unknown as Config;
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

const runOne = (w: Worker, wavPath: string, basename: string) =>
  (w as unknown as { runOne(j: object): Promise<void> }).runOne({ basename, wavPath, enqueuedAt: 0, attempts: 0 });

test("a failing external job leaves a same-named managed recording in inbox/", async () => {
  const name = "meeting-2026-12-03_10-00-00";
  const managed = join(cfg.paths.inboxDir, name);
  mkdirSync(managed, { recursive: true });
  writeFileSync(join(managed, "recording.flac"), "audio");
  const extDir = join(base, "elsewhere");
  mkdirSync(extDir);
  const external = join(extDir, `${name}.flac`);
  writeFileSync(external, "other audio");

  const queue = await Queue.load(cfg);
  const worker = new Worker(cfg, queue, {} as never, {} as never);
  await runOne(worker, external, name);

  expect(existsSync(join(managed, "recording.flac"))).toBe(true);
  expect(existsSync(join(cfg.paths.failedDir, name))).toBe(false);
});

test("a failing managed job still moves to failed/", async () => {
  const name = "meeting-2026-12-03_11-00-00";
  const managed = join(cfg.paths.inboxDir, name);
  mkdirSync(managed, { recursive: true });
  writeFileSync(join(managed, "recording.flac"), "audio");

  const worker = new Worker(cfg, await Queue.load(cfg), {} as never, {} as never);
  await runOne(worker, join(managed, "recording.flac"), name);

  expect(existsSync(join(cfg.paths.failedDir, name, "recording.flac"))).toBe(true);
  expect(existsSync(managed)).toBe(false);
});
