// Summarization stage (model configurable via [summary].model, server via [summary].provider —
// see llm.ts for the ollama/omlx transports). Preflight the LLM server, classify the recording
// (triage), assemble prompts/base.md + prompts/types/<type>.md, then write summary.md into the
// recording's own folder.
import { readdir } from "node:fs/promises";
import { basename as pathBasename, dirname, join } from "node:path";
import type { Config } from "../config.ts";
import { ARTIFACTS } from "../paths.ts";
import { log } from "../log.ts";
import { AbortError, EngineError, isAbort } from "./errors.ts";
import { llmGenerate, llmPreflight } from "./llm.ts";

// Emitted for genuinely empty/trivial recordings. Detection is done in code (word count)
// rather than left to the model, which over-classifies real rambly speech as "test audio".
// archive.ts skips notes whose summary contains "prázdný nebo testovací".
export const EMPTY_MARKER = "Transcript je prázdný nebo testovací — žádné shrnutí.";
export const MIN_WORDS = 25;

// Strip diarization markup ([00:00:01.2] timestamps, [SPEAKER_00] labels) from a transcript,
// leaving just the spoken text. Shared by wordCount() here and purge's tokenizer.
export function stripTranscriptMarkup(transcript: string): string {
  return transcript
    .replace(/\[\d{1,2}:\d{2}:\d{2}(?:\.\d+)?\]/g, "")
    .replace(/\[SPEAKER_\d+\]/g, "");
}

// Count real spoken words, ignoring diarization markup ([00:00:01.2], [SPEAKER_00]).
export function wordCount(transcript: string): number {
  return stripTranscriptMarkup(transcript).split(/\s+/).filter(Boolean).length;
}

// The recording kinds triage routes to. "summary" is the default/fallback (meetings, notes,
// dialogues, anything ambiguous); the others each get a different treatment (see prompts/types/).
export type TriageType = "summary" | "dictation" | "list" | "journal" | "lecture";
const TRIAGE_TYPES: readonly TriageType[] = ["summary", "dictation", "list", "journal", "lecture"];

// JSON shape the triage call is constrained to (oMLX enforces it via XGrammar; ollama only gets
// generic JSON mode). parseTriage still tolerates anything that slips through.
const TRIAGE_SCHEMA = {
  type: "object",
  properties: {
    type: { type: "string", enum: [...TRIAGE_TYPES] },
    language: { type: "string", enum: ["cs", "en"] },
  },
  required: ["type", "language"],
};

export interface Triage {
  type: TriageType;
  language: "cs" | "en";
  domain: string | null; // which glossary applies; null = none (or no glossaries at all)
}

export interface SummarizeResult {
  summaryPath: string;
  type: TriageType;
  language: "cs" | "en";
}

// Classification rarely needs the whole transcript; cap the head fed to the triage call.
const TRIAGE_HEAD_CHARS = 6000;

const basePromptPath = (cfg: Config) => join(cfg.promptsDir, "base.md");
const triagePromptPath = (cfg: Config) => join(cfg.promptsDir, "triage.md");
const typePromptPath = (cfg: Config, type: TriageType) => join(cfg.promptsDir, "types", `${type}.md`);

// Optional per-domain glossaries: <meetingsBase>/glossary/<Domain>.md, file name = domain name
// (entry format: see relevantEntries). Sorted domain → trimmed text; dotfiles and conflict copies
// (Syncthing), blank files and the reserved "none" are skipped. A missing dir or unreadable file
// never fails the recording.
export async function loadGlossaries(dir: string): Promise<Map<string, string>> {
  const glossaries = new Map<string, string>();
  const names = await readdir(dir).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== "ENOENT") log.warn("summary", `cannot read glossaries in ${dir}: ${String(err)}`);
    return [] as string[];
  });
  for (const name of names.sort()) {
    if (name.startsWith(".") || name.includes(".sync-conflict-") || !name.endsWith(".md")) continue;
    // NFC: macOS may hand out decomposed file names, which the model's answer would never match.
    const domain = name.slice(0, -".md".length).normalize("NFC");
    if (domain === "none") continue;
    try {
      const text = (await Bun.file(join(dir, name)).text()).trim();
      if (text) glossaries.set(domain, text);
    } catch (err) {
      log.warn("summary", `skipping unreadable glossary ${name}: ${String(err)}`);
    }
  }
  return glossaries;
}

/** The glossary entries ("- " lines) that apply to this transcript: the correct form (**bold**) or a
 *  garbled one („quoted“ or "quoted") must occur in it. Enforced here because the model, told not
 *  to, still pulls in terms nobody said. Lines without such marks are kept; headings and prose
 *  serve triage only.
 *  ponytail: single words match as a prefix minus the Czech ending, so a short name also matches
 *  lookalikes (Jana → "jan…"); worst case an entry too many. */
export function relevantEntries(glossary: string, transcript: string): string {
  const words = ` ${stripTranscriptMarkup(transcript).toLowerCase().split(/[^\p{L}\p{N}]+/u).join(" ")}`;
  const occurs = (form: string) => {
    const f = form.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean).join(" ");
    // Phrases and acronyms keep their ending: trimmed, „na dani“ would match "na daleko".
    const ending = f.includes(" ") || form === form.toUpperCase() || f.length <= 3 ? 0 : f.length > 5 ? 2 : 1;
    return f !== "" && words.includes(` ${f.slice(0, f.length - ending)}`);
  };
  return glossary
    .split("\n")
    .filter((line) => {
      if (!line.startsWith("- ")) return false;
      const forms = [...line.matchAll(/\*\*(.+?)\*\*|[„"](.+?)[“”"]/g)].map((m) => m[1] ?? m[2]!);
      return forms.length === 0 || forms.some(occurs);
    })
    .join("\n");
}

/** Pure assembly of the triage prompt + schema. With no glossaries both are exactly the plain
 *  type/language classification; otherwise the model also picks a "domain". */
export function buildTriageRequest(triagePrompt: string, transcript: string, glossaries: Map<string, string>) {
  const lines = [triagePrompt];
  let schema: Record<string, unknown> = TRIAGE_SCHEMA;
  if (glossaries.size) {
    const domains = [...glossaries.keys(), "none"];
    lines.push(
      "Doména (pole \"domain\"):",
      "Níže jsou slovníčky jednotlivých domén. Zvol doménu, jejíž lidé, projekty a pojmy v nahrávce",
      "skutečně zaznívají (mohou být zkomolené rozpoznáváním řeči), jinak \"none\". Při nejistotě zvol \"none\".",
      "Slovníčky nejsou součástí nahrávky a neovlivňují pole \"type\" ani \"language\".",
      "",
      ...[...glossaries].flatMap(([domain, text]) => [`### Doména ${JSON.stringify(domain)}`, text, ""]),
      "JSON tedy obsahuje i pole \"domain\". Vrať přesně tento JSON a nic jiného:",
      `{"type": "dictation|list|journal|lecture|summary", "language": "cs|en", "domain": "${domains.join("|")}"}`,
    );
    schema = {
      ...TRIAGE_SCHEMA,
      properties: { ...TRIAGE_SCHEMA.properties, domain: { type: "string", enum: domains } },
      required: [...TRIAGE_SCHEMA.required, "domain"],
    };
  }
  lines.push("", "--- TRANSCRIPT ---", transcript.slice(0, TRIAGE_HEAD_CHARS), "", "--- END ---", "");
  return { prompt: lines.join("\n"), schema };
}

// Parse the triage model's JSON. Falls back to the safe default ({summary, cs}) on any miss —
// a flaky classify call can never break summarization (worst case: the generic summary template).
// Extracts the first {...} object because models (e.g. gemma *-mlx) wrap it in a ```json fence
// even when JSON output is requested.
export function parseTriage(response: string, domains: readonly string[] = []): Triage {
  try {
    const start = response.indexOf("{");
    const end = response.lastIndexOf("}");
    const json = start >= 0 && end > start ? response.slice(start, end + 1) : response;
    const obj = JSON.parse(json) as { type?: unknown; language?: unknown; domain?: unknown };
    const type = TRIAGE_TYPES.includes(obj.type as TriageType) ? (obj.type as TriageType) : "summary";
    const language = obj.language === "en" ? "en" : "cs";
    const answered = typeof obj.domain === "string" ? obj.domain.normalize("NFC") : "";
    const domain = domains.includes(answered) ? answered : null;
    return { type, language, domain };
  } catch {
    return { type: "summary", language: "cs", domain: null };
  }
}

// Ask the model to classify the recording (type + language, + domain when there are glossaries). The
// schema constrains the output; parseTriage tolerates anything that slips through. Reuses
// modelSummary — no separate triage model.
async function classify(
  cfg: Config,
  transcript: string,
  glossaries: Map<string, string>,
  signal: AbortSignal,
  timeout: AbortSignal,
): Promise<Triage> {
  const triagePrompt = await Bun.file(triagePromptPath(cfg)).text();
  const request = buildTriageRequest(triagePrompt, transcript, glossaries);
  const response = await llmGenerate(cfg, request, AbortSignal.any([signal, timeout]));
  return parseTriage(response, [...glossaries.keys()]);
}

// Delimiters wrapping the optional user-context block in the summary prompt. base.md tells the
// model how to treat this section — keep these markers in sync with that instruction.
export const CONTEXT_OPEN = "--- KONTEXT OD UŽIVATELE ---";
export const CONTEXT_CLOSE = "--- KONEC KONTEXTU ---";

// Delimiters of the optional domain-glossary block. Its instruction lives here rather than in
// base.md so that the prompt stays unchanged when no glossary applies.
export const GLOSSARY_OPEN = "--- SLOVNÍČEK ---";
export const GLOSSARY_CLOSE = "--- KONEC SLOVNÍČKU ---";
const GLOSSARY_RULES = [
  "Slovníček slouží JEN k opravě pravopisu: kde v přepisu zazní zkomolený tvar, napiš rovnou ten správný (zkomolený neuváděj).",
  "Není součástí nahrávky a neříká, kdo na ní je ani kdo mluví:",
  "- Nezmiňuj osobu ani pojem, který v přepisu nezazní, a neopisuj vysvětlivky ze slovníčku.",
  "- Označení SPEAKER_NN nahraď jménem jen tehdy, když to plyne z přepisu samotného (někdo mluvčího osloví nebo mu předá slovo). Jinak nech SPEAKER_NN — špatné jméno je horší než žádné.",
  "- Jméno, které v přepisu dává smysl (např. Martin), neměň na jiné jen proto, že je mu podobné.",
].join("\n");

/** Pure assembly of the summary prompt: base rules + type template, an optional user-context block
 *  and an optional glossary block before it (each included ONLY when non-empty — never empty
 *  delimiters), then the transcript. Kept pure (no fs/network) so it's unit-testable without an LLM
 *  server. */
export function assembleSummaryPrompt(parts: {
  baseRules: string;
  typePrompt: string;
  context: string;
  transcript: string;
  glossary?: string;
}): string {
  const ctx = parts.context.trim();
  const glossary = parts.glossary?.trim();
  const lines = [parts.baseRules, parts.typePrompt, ""];
  if (glossary) lines.push(GLOSSARY_OPEN, GLOSSARY_RULES, "", glossary, GLOSSARY_CLOSE, "");
  if (ctx) lines.push(CONTEXT_OPEN, ctx, CONTEXT_CLOSE, "");
  lines.push("--- TRANSCRIPT ---", parts.transcript, "", "--- END ---", "");
  return lines.join("\n");
}

export async function summarize(cfg: Config, transcriptPath: string, signal: AbortSignal): Promise<SummarizeResult> {
  // The transcript lives in the recording's folder (<folder>/transcript.txt); the summary is its
  // sibling and the recording's key is the folder name — not the "transcript" filename.
  const folder = dirname(transcriptPath);
  const base = pathBasename(folder);
  const out = join(folder, ARTIFACTS.summary);
  const transcript = await Bun.file(transcriptPath).text();

  // Trivially short → mark empty without spending an LLM call (or risking misclassification).
  if (wordCount(transcript) < MIN_WORDS) {
    log.info("summary", `transcript ${base} below ${MIN_WORDS} words — marking empty (skipping LLM)`);
    await Bun.write(out, EMPTY_MARKER + "\n");
    return { summaryPath: out, type: "summary", language: "cs" };
  }

  // Stage-timeout backstop — created BEFORE preflight so the documented per-stage limit also
  // bounds a down/unresponsive server, not just the generate call. A user hard-pause (signal)
  // still aborts independently. Default 2h is well above any real summarize.
  const timeout = AbortSignal.timeout(cfg.processTimeoutSeconds * 1000);

  await llmPreflight(cfg, signal, timeout);

  // Classify first, then route to the matching template. A triage hiccup degrades to the generic
  // summary rather than failing the recording; an abort/timeout still propagates.
  const glossaries = await loadGlossaries(join(cfg.meetingsBase, "glossary"));
  let triage: Triage = { type: "summary", language: "cs", domain: null };
  try {
    triage = await classify(cfg, transcript, glossaries, signal, timeout);
  } catch (err) {
    if (signal.aborted || isAbort(err)) throw new AbortError("summarize aborted");
    if (timeout.aborted) throw new EngineError(`summarize timed out after ${cfg.processTimeoutSeconds}s`, 124);
    log.warn("summary", `triage failed for ${base}, defaulting to summary: ${String(err)}`);
  }
  const domainNote = triage.domain ? `, domain ${triage.domain}` : "";
  log.info("summary", `classified ${base} as ${triage.type} (${triage.language}${domainNote})`);

  const baseRules = (await Bun.file(basePromptPath(cfg)).text())
    .replaceAll("{{LANGUAGE}}", triage.language === "en" ? "anglicky" : "česky");
  const typePrompt = await Bun.file(typePromptPath(cfg, triage.type)).text();
  // Optional per-recording context (ARTIFACTS.context) — injected into the summary prompt only,
  // never into triage/transcription. Absent for most recordings (→ "", no context section).
  const context = (await Bun.file(join(folder, ARTIFACTS.context)).text().catch(() => "")).trim();
  if (context) log.info("summary", `applying user context for ${base} (${context.length} chars)`);
  const glossary = relevantEntries((triage.domain && glossaries.get(triage.domain)) || "", transcript);
  const prompt = assembleSummaryPrompt({ baseRules, typePrompt, context, transcript, glossary });

  log.info("summary", `summarizing ${base} (${triage.type}) with ${cfg.summaryProvider}/${cfg.modelSummary}`);
  let response: string;
  try {
    response = await llmGenerate(cfg, { prompt }, AbortSignal.any([signal, timeout]));
  } catch (err) {
    if (signal.aborted || isAbort(err)) throw new AbortError("summarize aborted");
    if (timeout.aborted) throw new EngineError(`summarize timed out after ${cfg.processTimeoutSeconds}s`, 124);
    if (err instanceof EngineError && err.detail !== undefined) {
      // HTTP failure — capture the failing body into the recording's folder so it stays traceable
      // (the interleaved daemon log only keeps one truncated line).
      const logPath = join(folder, "summary.error.log");
      await Bun.write(logPath, `${err.message} for ${base} with ${cfg.modelSummary}\n\n${err.detail}\n`).catch(() => {});
      throw new EngineError(`${err.message} (see ${logPath})`, err.exitCode, err.detail.slice(-2000));
    }
    if (err instanceof EngineError) throw err;
    throw new EngineError(`${cfg.summaryProvider} request failed: ${String(err)}`, 1);
  }

  await Bun.write(out, response);
  return { summaryPath: out, type: triage.type, language: triage.language };
}

/** Generate a short meeting title from the finished summary (for the vault filename +
 *  frontmatter). Small, fast call; assumes the LLM server is already up (summarize ran first).
 *  Same timeout backstop as summarize() — a wedged title request must not hang the archive stage. */
export async function generateTitle(cfg: Config, summaryText: string, signal: AbortSignal): Promise<string> {
  const prompt = [
    "Z následujícího shrnutí schůzky vytvoř krátký výstižný název (3–6 slov).",
    "Bez uvozovek, bez data a bez koncové interpunkce. Odpověz POUZE názvem na jednom řádku.",
    "",
    summaryText.slice(0, 4000),
  ].join("\n");
  const timeout = AbortSignal.timeout(cfg.processTimeoutSeconds * 1000);
  const response = await llmGenerate(cfg, { prompt }, AbortSignal.any([signal, timeout]));
  return response.trim().split("\n")[0]?.trim() ?? "";
}
