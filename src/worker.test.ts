// Worker: an external file whose stem equals a managed recording's basename must never relocate
// that managed recording (move() resolves by basename). Failure path needs no mocks: a missing asr
// venv python makes transcribe() throw immediately. runOne's LLM preflight is answered by a stub
// server (any 2xx on /models); the outage test points omlxBaseUrl at a closed port instead.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "./config.ts";
import { buildPaths } from "./paths.ts";
import { Queue } from "./queue.ts";
import { Worker } from "./worker.ts";

let base: string;
let cfg: Config;
let llm: ReturnType<typeof Bun.serve>;

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "murmur-worker-"));
  llm = Bun.serve({ port: 0, fetch: () => new Response("{}") });
  // childPath without terminal-notifier: the failure banner must not pop up during `bun test`.
  cfg = {
    paths: buildPaths(base), repoDir: base, trimSilence: false, pythonBin: join(base, "no-python"), childPath: "/nonexistent",
    summaryProvider: "omlx", omlxBaseUrl: `http://127.0.0.1:${llm.port}`, omlxApiKey: "", processTimeoutSeconds: 60,
  } as unknown as Config;
});
afterEach(() => {
  llm.stop(true);
  rmSync(base, { recursive: true, force: true });
});

const runOne = (w: Worker, wavPath: string, basename: string) =>
  (w as unknown as { runOne(j: object): Promise<boolean> }).runOne({ basename, wavPath, enqueuedAt: 0, attempts: 0 });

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

test("LLM server down: the job stays queued in inbox/ before any ASR, nothing goes to failed/", async () => {
  const closed = Bun.serve({ port: 0, fetch: () => new Response("") });
  cfg.omlxBaseUrl = `http://127.0.0.1:${closed.port}`;
  closed.stop(true); // nothing listens on this port any more
  const name = "meeting-2026-12-03_12-00-00";
  const managed = join(cfg.paths.inboxDir, name);
  mkdirSync(managed, { recursive: true });
  const wav = join(managed, "recording.flac");
  writeFileSync(wav, "audio");

  const queue = await Queue.load(cfg);
  await queue.enqueue(wav);
  const worker = new Worker(cfg, queue, {} as never, {} as never);
  const attempts = queue.peek()!.attempts;

  expect(await runOne(worker, wav, name)).toBe(true); // deferred
  expect(await runOne(worker, wav, name)).toBe(true); // still deferred on the next pass

  expect(queue.size()).toBe(1);
  expect(queue.peek()!.basename).toBe(name);
  expect(queue.peek()!.attempts).toBeGreaterThan(attempts);
  expect(readdirSync(managed)).toEqual(["recording.flac"]); // no transcript → transcribe never ran
  expect(existsSync(cfg.paths.failedDir)).toBe(false);
  expect(existsSync(managed)).toBe(true);
});
