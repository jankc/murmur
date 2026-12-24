// Tests for the pure summary-prompt assembly: the optional user-context section is injected only
// when context is non-empty, sits between the type prompt and the transcript, and never leaves
// empty delimiters when absent. Same for the per-domain glossaries (loader, triage request, parsing).
// No Ollama/network.
import { test, expect, describe, afterAll } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assembleSummaryPrompt,
  buildTriageRequest,
  loadGlossaries,
  relevantEntries,
  parseTriage,
  CONTEXT_OPEN,
  CONTEXT_CLOSE,
  GLOSSARY_OPEN,
  GLOSSARY_CLOSE,
} from "./engines/summary.ts";

const PARTS = {
  baseRules: "BASE RULES",
  typePrompt: "TYPE PROMPT",
  transcript: "the spoken words",
};

describe("assembleSummaryPrompt", () => {
  test("injects a delimited context section before the transcript when context is present", () => {
    const prompt = assembleSummaryPrompt({ ...PARTS, context: "SPEAKER_00 = Petr" });
    expect(prompt).toContain(CONTEXT_OPEN);
    expect(prompt).toContain("SPEAKER_00 = Petr");
    expect(prompt).toContain(CONTEXT_CLOSE);
    // The context block precedes the transcript block.
    expect(prompt.indexOf(CONTEXT_OPEN)).toBeLessThan(prompt.indexOf("--- TRANSCRIPT ---"));
    expect(prompt.indexOf(CONTEXT_CLOSE)).toBeLessThan(prompt.indexOf("--- TRANSCRIPT ---"));
    // And after the type prompt (between type prompt and transcript).
    expect(prompt.indexOf("TYPE PROMPT")).toBeLessThan(prompt.indexOf(CONTEXT_OPEN));
  });

  test("omits the context section entirely when context is absent (no empty delimiters)", () => {
    const prompt = assembleSummaryPrompt({ ...PARTS, context: "" });
    expect(prompt).not.toContain(CONTEXT_OPEN);
    expect(prompt).not.toContain(CONTEXT_CLOSE);
    expect(prompt).toContain("--- TRANSCRIPT ---");
    expect(prompt).toContain("the spoken words");
  });

  test("whitespace-only context is treated as absent", () => {
    const prompt = assembleSummaryPrompt({ ...PARTS, context: "   \n\t  " });
    expect(prompt).not.toContain(CONTEXT_OPEN);
  });
});

describe("glossaries", () => {
  const dir = mkdtempSync(join(tmpdir(), "murmur-glossary-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const two = new Map([
    ["Acme", "Zorblat — projekt"],
    ["Globex", "QXR — zkratka"],
  ]);

  test("loader: a missing dir yields nothing", async () => {
    expect((await loadGlossaries(join(dir, "nope"))).size).toBe(0);
  });

  test("loader: sorted non-empty *.md files only; blank, dotfile, Syncthing conflict, none.md and unreadable are skipped", async () => {
    writeFileSync(join(dir, "Globex.md"), "QXR — zkratka\n");
    writeFileSync(join(dir, "Acme.md"), "\nZorblat — projekt\n");
    writeFileSync(join(dir, "Blank.md"), "  \n\t\n");
    writeFileSync(join(dir, ".syncthing.Acme.md.tmp.md"), "partial");
    writeFileSync(join(dir, "Acme.sync-conflict-20260101-120000-ABCDEFG.md"), "stale copy");
    writeFileSync(join(dir, "none.md"), "reserved");
    writeFileSync(join(dir, "notes.txt"), "not markdown");
    mkdirSync(join(dir, "Folder.md"));
    expect([...(await loadGlossaries(dir))]).toEqual([...two]);
  });

  test("only entries whose correct or garbled form occurs in the transcript reach the summary", () => {
    const g = [
      "Intro prose.", "## Lidé", "- **Zdeňka** — vede projekt", "- **Kolibřík** — portál; přepis „Kolibr“",
      "- **QXR** — uzávěrka; přepis „kvikser“", "- **HOOLI** — klient; přepis „na hůlce“", "- volný řádek", '- **Initech** — přepis "inytek"',
    ].join("\n");
    const t = "[00:00:01.0] [SPEAKER_00] volal jsem Zdeňce, Kolibříkem to nejde a kvikseru taky ne, na hůlkách, hool, inyteku";
    expect(relevantEntries(g, t).split("\n").map((l) => l.slice(2, 11))).toEqual([
      "**Zdeňka*", "**Kolibří", "**QXR** —", "volný řád", "**Initech",
    ]);
    expect(relevantEntries("", t)).toBe("");
  });

  test("triage request without glossaries is the plain type/language one", () => {
    const { prompt, schema } = buildTriageRequest("TRIAGE", "words", new Map());
    expect(prompt).toBe("TRIAGE\n\n--- TRANSCRIPT ---\nwords\n\n--- END ---\n");
    expect(schema).toEqual({
      type: "object",
      properties: {
        type: { type: "string", enum: ["summary", "dictation", "list", "journal", "lecture"] },
        language: { type: "string", enum: ["cs", "en"] },
      },
      required: ["type", "language"],
    });
  });

  test("triage request with glossaries lists each domain before the transcript and requires one", () => {
    const { prompt, schema } = buildTriageRequest("TRIAGE", "words", two);
    for (const part of ["Acme", "Zorblat — projekt", "Globex", "QXR — zkratka", '"domain": "Acme|Globex|none"']) {
      expect(prompt.indexOf(part)).toBeGreaterThan(-1);
      expect(prompt.indexOf(part)).toBeLessThan(prompt.indexOf("--- TRANSCRIPT ---"));
    }
    expect(schema).toMatchObject({
      properties: { domain: { type: "string", enum: ["Acme", "Globex", "none"] } },
      required: ["type", "language", "domain"],
    });
  });

  test("parseTriage keeps only a known domain", () => {
    const parse = (extra: string) => parseTriage(`{"type":"summary","language":"cs"${extra}}`, [...two.keys()]).domain;
    expect(parse(',"domain":"Globex"')).toBe("Globex");
    expect(parse(',"domain":"Initech"')).toBeNull();
    expect(parse(',"domain":"none"')).toBeNull();
    expect(parse("")).toBeNull();
    expect(parseTriage("garbage", [...two.keys()]).domain).toBeNull();
  });

  test("summary prompt: no glossary leaves it unchanged, a glossary precedes the user context", () => {
    const plain = "BASE RULES\nTYPE PROMPT\n\n--- TRANSCRIPT ---\nthe spoken words\n\n--- END ---\n";
    expect(assembleSummaryPrompt({ ...PARTS, context: "" })).toBe(plain);
    expect(assembleSummaryPrompt({ ...PARTS, context: "", glossary: "  \n" })).toBe(plain);

    const prompt = assembleSummaryPrompt({ ...PARTS, context: "téma", glossary: "Zorblat" });
    const order = ["TYPE PROMPT", GLOSSARY_OPEN, "Zorblat", GLOSSARY_CLOSE, CONTEXT_OPEN, "--- TRANSCRIPT ---"];
    const at = order.map((s) => prompt.indexOf(s));
    expect(at).not.toContain(-1);
    expect(at).toEqual([...at].sort((a, b) => a - b));
  });
});
