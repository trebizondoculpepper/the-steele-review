import type { GitRepository } from "../common/git/index.js";
import type { ChatModel } from "../common/model/openrouter.js";
import type { ArticleRecord } from "../content/substack-article.js";
import { claimOperation, DEFAULT_CLAIM_MODEL, type ClaimUtterance } from "../claims/extract.js";
import { DEFAULT_THEME_MODEL, themeOperation, type ThemeProposal } from "../themes/propose.js";
import {
  expectedOperation,
  normalise,
  operationState,
  type Outcome,
  runOperation,
  sha256,
  type OperationMeta,
  type Rejection,
  type SourceInfo,
  type SourceRef,
  type Timings,
  type Usage,
} from "../extraction/operation.js";

/**
 * A short, neutral summary of one retained source version (#962), on the shared
 * extraction operation (src/extraction/operation.ts).
 *
 * Since #972 the summary also reads the validated claims (#961) and themes
 * (#960) extracted from the same source version. Their operation IDs are part
 * of the summary's operation identity, and each saved summary records which
 * extraction outputs it used. A failed extraction is recorded as a missing
 * input (the summary is partial, with a warning); once that extraction
 * completes, the identity changes and a fresh summary is written.
 *
 * Text provenance: a usable transcript is summarised as a transcript; a
 * recording without one is summarised from its description (and the summary
 * says so); a written post from its article text. A source with no text at all
 * is recorded as skipped. Assertions are attributed to the source.
 *
 *   summaries/<platform>/<source>/<item>/<operation>/<summaryId>.json   (indexed)
 *   summaries/<platform>/<source>/<item>/<operation>/operation.meta     (not indexed)
 *
 * The operation ID hashes the exact source blob, prompt and model, so repeating
 * intake or recovering from an interruption reuses the completed summary, and a
 * changed source version gets its own summary.
 */

export const SUMMARIES = "summaries";
export const PROMPT_NAME = "source-summary-v2";
export const DEFAULT_SUMMARY_MODEL = "deepseek/deepseek-v4.1-flash";
export const MAX_SUMMARY_WORDS = 150;

export const SUMMARIES_DECLARATION = {
  mappingVersion: 2,
  mapping: {
    dynamic: "strict",
    properties: {
      schema: { type: "keyword" },
      summaryId: { type: "keyword" },
      operation: { type: "keyword" },
      summary: { type: "text" },
      title: { type: "text" },
      url: { type: "keyword" },
      publishedAt: { type: "date" },
      source: {
        type: "object",
        properties: {
          path: { type: "keyword" },
          commit: { type: "keyword" },
          blob: { type: "keyword" },
          sourceId: { type: "keyword" },
          itemId: { type: "keyword" },
          url: { type: "keyword" },
          textType: { type: "keyword" },
        },
      },
      inputs: {
        type: "object",
        properties: {
          claims: { type: "object", properties: { status: { type: "keyword" }, operation: { type: "keyword" }, outcome: { type: "keyword" }, ids: { type: "keyword" } } },
          themes: { type: "object", properties: { status: { type: "keyword" }, operation: { type: "keyword" }, outcome: { type: "keyword" }, ids: { type: "keyword" } } },
        },
      },
      prompt: { type: "keyword" },
      model: { type: "keyword" },
      createdAt: { type: "date" },
    },
  },
} as const;

/**
 * One extraction's output as a summary input. `available` covers a valid empty
 * result too (none-valid, or a skipped source); `missing` is a failed
 * extraction (model failure or technical error), never an empty one.
 */
export type ExtractionInput =
  | { status: "available"; operation: string; outcome: Outcome; paths: string[] }
  | { status: "missing"; reason: string; operation?: string };

export interface SummaryInputs {
  claims: ExtractionInput;
  themes: ExtractionInput;
}

/** What a saved summary records about each extraction it used. */
interface InputRecord {
  status: "available" | "missing";
  operation: string | null;
  outcome: Outcome | null;
  ids: string[];
}

/** The summary identity's extra inputs: each extraction's operation, or `missing`. */
export function inputsIdentity(inputs: SummaryInputs): string {
  const one = (i: ExtractionInput) => (i.status === "available" ? i.operation : "missing");
  return `claims:${one(inputs.claims)}\nthemes:${one(inputs.themes)}`;
}

export interface SourceSummary {
  /**
   * `source-summary-v2` for summaries written from claim and theme inputs (#972,
   * #977). Earlier records keep `source-summary-v1`, including the few written
   * with `inputs` before this label was corrected; both are read alike.
   */
  schema: "source-summary-v1" | "source-summary-v2";
  summaryId: string;
  operation: string;
  summary: string;
  title: string;
  /** The item's original URL, as the feed gave it. */
  url: string;
  publishedAt: string | null;
  source: SourceInfo;
  /** The extraction outputs this summary used. */
  inputs: { claims: InputRecord; themes: InputRecord };
  prompt: string;
  model: string;
  createdAt: string;
}

export interface SummariseResult {
  operation: string;
  outcome: OperationMeta["outcome"];
  reused: boolean;
  summary: { summaryId: string; text: string; path: string } | null;
  rejected: Rejection[];
  warnings: string[];
  usage: Usage;
  timings: Timings;
  reason?: string;
  commit?: string;
}

export interface SummariseOptions {
  repo: GitRepository;
  model: ChatModel;
  modelId?: string;
  branch?: string;
  now?: () => Date;
  /** The claim and theme outputs for the same source version. */
  inputs: SummaryInputs;
}

const escapeTag = (s: string, tag: string) => s.replaceAll(`</${tag}>`, `&lt;/${tag}>`);

/** Reads the saved extraction docs an input points at (at the branch head, where they were committed). */
async function loadInput<Doc>(repo: GitRepository, head: string | null, input: ExtractionInput): Promise<{ record: InputRecord; docs: Doc[] }> {
  if (input.status === "missing") return { record: { status: "missing", operation: input.operation ?? null, outcome: null, ids: [] }, docs: [] };
  const docs: Doc[] = [];
  const ids: string[] = [];
  for (const path of input.paths) {
    const file = head ? await repo.readText(head, path) : null;
    if (!file) throw new Error(`extraction output ${path} is not in the repository`);
    docs.push(JSON.parse(file.text) as Doc);
    ids.push(path.split("/").at(-1)!.replace(/\.json$/, ""));
  }
  return { record: { status: "available", operation: input.operation, outcome: input.outcome, ids }, docs };
}

/** Which text to summarise, and what kind it is. */
export function selectSummaryText(record: ArticleRecord): { text: string; textType: SourceInfo["textType"] } | { skip: string } {
  if (record.transcript?.status === "usable" && record.transcript.content?.trim()) return { text: record.transcript.content, textType: "transcript" };
  if (record.text?.content?.trim()) return { text: record.text.content, textType: record.text.role === "description" ? "description" : "article" };
  return { skip: record.representation === "recording" ? `no-usable-text: ${record.transcript?.status ?? "missing"}` : "no-article-text" };
}

export async function summariseSource(ref: SourceRef, options: SummariseOptions): Promise<SummariseResult> {
  const head = await options.repo.resolve(`refs/heads/${options.branch ?? "main"}`);
  const claims = await loadInput<ClaimUtterance>(options.repo, head, options.inputs.claims);
  const themes = await loadInput<ThemeProposal>(options.repo, head, options.inputs.themes);
  const inputWarnings = [
    ...(claims.record.status === "missing" ? ["input-missing:claims"] : []),
    ...(themes.record.status === "missing" ? ["input-missing:themes"] : []),
  ];
  const list = (record: InputRecord, lines: string[]) =>
    record.status === "missing" ? "(unavailable: extraction failed)" : lines.length ? lines.join("\n") : "(none found)";
  const themesText = escapeTag(list(themes.record, themes.docs.map((t) => `- ${t.title}: ${t.description}`)), "themes");
  const claimsText = escapeTag(list(claims.record, claims.docs.map((c) => `- "${c.quote}" (${c.claim})`)), "claims");
  const result = await runOperation<SourceSummary>(
    {
      collection: SUMMARIES,
      declaration: SUMMARIES_DECLARATION,
      metaSchema: "summary-operation-v1",
      promptName: PROMPT_NAME,
      maxTokens: 600,
      temperature: 0.2,
      select: selectSummaryText,
      buildUser: (prompt, record, input, textType) =>
        prompt.userTemplate
          .replace("{{source.title}}", () => record.title ?? "")
          .replace("{{source.medium}}", () => record.medium ?? "unknown")
          .replace("{{source.textType}}", () => textType)
          .replace("{{source.themes}}", () => themesText)
          .replace("{{source.claims}}", () => claimsText)
          .replace("{{source.text}}", () => input.replaceAll("</source>", "&lt;/source>")),
      validate: (parsed, ctx) => {
        const value = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as { summary?: unknown }).summary : undefined;
        if (typeof value !== "string" || !normalise(value)) return { docs: [], rejected: [{ rank: 1, reason: "no-summary" }] };
        const text = normalise(value);
        const words = text.split(" ").length;
        if (words < 10) return { docs: [], rejected: [{ rank: 1, reason: "summary-too-short" }] };
        // One summary per operation: the ID covers the source and the extraction inputs.
        const summaryId = sha256(`${ctx.source.blob}\nsummary\n${ctx.operation}`).slice(0, 16);
        return {
          rejected: [],
          warnings: [...inputWarnings, ...(words > MAX_SUMMARY_WORDS ? ["summary-over-length"] : [])],
          docs: [
            {
              id: summaryId,
              doc: {
                schema: "source-summary-v2",
                summaryId,
                operation: ctx.operation,
                summary: text,
                title: ctx.record.title,
                url: ctx.record.url,
                publishedAt: ctx.record.publishedAt ?? null,
                source: ctx.source,
                inputs: { claims: claims.record, themes: themes.record },
                prompt: ctx.prompt,
                model: ctx.model,
                createdAt: ctx.createdAt,
              },
            },
          ],
        };
      },
      label: (doc) => doc.summary,
    },
    ref,
    {
      repo: options.repo,
      model: options.model,
      modelId: options.modelId ?? DEFAULT_SUMMARY_MODEL,
      branch: options.branch,
      now: options.now,
      identityExtra: inputsIdentity(options.inputs),
    },
  );
  const { items, ...rest } = result;
  const item = items[0];
  return { ...rest, summary: item ? { summaryId: item.id, text: item.label, path: item.path } : null };
}

/** At most this many retained sources are re-entered into the chain per workflow run. */
export const MAX_SUMMARY_RETRIES_PER_RUN = 10;

export interface ChainModels {
  summary?: string;
  claims?: string;
  themes?: string;
}

/**
 * Retained source versions whose post-capture chain (claims, themes, summary)
 * is unfinished, as references at the branch head: an extraction that is absent
 * or failed with attempts left, or a summary that is absent or failed with
 * attempts left for the identity the current extraction state gives. A failed
 * extraction with no attempts left counts as a settled missing input, so a
 * partial summary is not retried forever; when a missing extraction later
 * completes, the summary identity changes and the source is queued again.
 * The queue is derived from the retained sources, so it also covers an attempt
 * reservation that never committed.
 */
export async function unfinishedSummaries(
  repo: GitRepository,
  branch = "main",
  limit = MAX_SUMMARY_RETRIES_PER_RUN,
  models: ChainModels = {},
): Promise<SourceRef[]> {
  const head = await repo.resolve(`refs/heads/${branch}`);
  if (!head) return [];
  const articles = (await repo.listFiles(head, "raw_content")).filter((e) =>
    /^raw_content\/[a-z0-9-]+\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\/article\.json$/.test(e.path),
  );
  const refs: SourceRef[] = [];
  for (const entry of articles) {
    if (refs.length >= limit) break;
    const ref = { path: entry.path, commit: head };
    const claims = await claimOperation(repo, ref, models.claims ?? DEFAULT_CLAIM_MODEL);
    const themes = await themeOperation(repo, ref, models.themes ?? DEFAULT_THEME_MODEL);
    if (!claims || !themes) continue;
    const claimState = await operationState(repo, head, claims.metaPath);
    const themeState = await operationState(repo, head, themes.metaPath);
    if (claimState !== "settled" || themeState !== "settled") {
      refs.push(ref);
      continue;
    }
    const inputs = {
      claims: await settledInput(repo, head, claims),
      themes: await settledInput(repo, head, themes),
    };
    const summary = await expectedOperation(repo, ref, SUMMARIES, PROMPT_NAME, models.summary ?? DEFAULT_SUMMARY_MODEL, inputsIdentity(inputs));
    if (summary && (await operationState(repo, head, summary.metaPath)) !== "settled") refs.push(ref);
  }
  return refs;
}

/** A settled extraction as a summary input: completed is available, an exhausted failure is missing. */
async function settledInput(repo: GitRepository, head: string, op: { operation: string; metaPath: string }): Promise<ExtractionInput> {
  const text = await repo.readText(head, op.metaPath);
  const meta = text ? (JSON.parse(text.text) as OperationMeta) : null;
  if (!meta || meta.outcome === "model-failed") return { status: "missing", reason: meta?.reason ?? "absent", operation: op.operation };
  return { status: "available", operation: op.operation, outcome: meta.outcome, paths: [] };
}
