// archiveSummary against a throwaway vault: a reprocess replaces the old note, but never before
// the new one is safely written.
import { test, expect, beforeEach, afterEach } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { archiveSummary } from "./archive.ts";
import type { Config } from "./config.ts";

const BASE = "meeting-2026-06-18_10-00-00";
const OLD = "2026-06-18 10-00-00 Old title.md";
const NEW = "2026-06-18 10-00-00 New title.md";
let dir: string;
let folder: string;
let month: string;
let cfg: Config;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "murmur-archive-"));
  folder = join(dir, "rec", BASE);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "summary.md"), "# New title\n\nbody\n");
  month = join(dir, "vault", "Meetings", "2026-06");
  mkdirSync(month, { recursive: true });
  writeFileSync(join(month, OLD), "old note");
  cfg = { vaultRoot: join(dir, "vault"), vaultFolder: "Meetings" } as unknown as Config;
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const run = () => archiveSummary(cfg, folder, BASE, new AbortController().signal, { type: "summary", language: "en" });

test("a reprocess with a new title writes the new note and removes the old one", async () => {
  await run();
  expect(readdirSync(month)).toEqual([NEW]);
});

test("a failed write leaves the old note in place", async () => {
  mkdirSync(join(month, NEW)); // a directory where the new note must go → the write fails
  await expect(run()).rejects.toThrow();
  expect(existsSync(join(month, OLD))).toBe(true);
});
