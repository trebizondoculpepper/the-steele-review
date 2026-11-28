import { createStep } from "@mastra/core/workflows";
import { z } from "zod";

import { DEFAULT_CLAIM_MODEL, extractClaims, type ExtractOptions } from "../../claims/extract.js";
import { DEFAULT_THEME_MODEL, proposeThemes, type ProposeOptions } from "../../themes/propose.js";
import { DEFAULT_SUMMARY_MODEL, unfinishedSummaries } from "../../summaries/summarise.js";
import { claimOptionsFromEnv } from "./extract-claims.js";
import { FetchSubstackContentOutput } from "./fetch-substack-content.js";
import { themeOptionsFromEnv } from "./propose-themes.js";

/**
 * Extract claims and propose themes for newly retained content (#972): the
 * third step of Poll Substack Feeds. For every item the fetcher captured in
 * this run, the claim extractor (#961) and the theme proposer (#960) run in
 * parallel against that exact saved revision. Earlier sources whose chain is
 * unfinished (see unfinishedSummaries) are re-entered too, at most
 * MAX_SUMMARY_RETRIES_PER_RUN per run; completed extractions are reused
 * without a model call. Each extractor's outcome is recorded separately: a
 * failure of one never discards the other's output.
 */

const Usage = z.object({ promptTokens: z.number().nullable(), completionTokens: z.number().nullable(), costUsd: z.number().nullable() }).nullable();

export const ExtractionSummary = z.object({
  /** `error` is a technical failure before or around the model call (nothing saved). */
  outcome: z.enum(["proposed", "partial", "none-valid", "skipped", "model-failed", "error"]),
  operation: z.string().optional(),
  reused: z.boolean().optional(),
  reason: z.string().optional(),
  /** The saved items (claims or themes), as collection paths. */
  paths: z.array(z.string()),
  rejected: z.number().optional(),
  warnings: z.array(z.string()).optional(),
  usage: Usage.optional(),
  totalMs: z.number().optional(),
});
export type ExtractionSummary = z.infer<typeof ExtractionSummary>;

export const ItemExtraction = z.object({
  sourceId: z.string(),
  itemId: z.string(),
  path: z.string(),
  commit: z.string(),
  /** True when this source came from an earlier run's unfinished chain, not this run's capture. */
  retried: z.boolean().optional(),
  claims: ExtractionSummary,
  themes: ExtractionSummary,
});

export const ExtractNewContentOutput = FetchSubstackContentOutput.extend({ extractions: z.array(ItemExtraction) });

export interface ExtractNewContentOptions {
  claims: ExtractOptions;
  themes: ProposeOptions;
  summaryModel?: string;
}

export function extractionOptionsFromEnv(env: NodeJS.ProcessEnv = process.env): ExtractNewContentOptions {
  return { claims: claimOptionsFromEnv(env), themes: themeOptionsFromEnv(env), summaryModel: env.STEELE_SUMMARY_MODEL || DEFAULT_SUMMARY_MODEL };
}

async function settle(run: () => Promise<{ operation: string; outcome: ExtractionSummary["outcome"]; reused: boolean; reason?: string; rejected: unknown[]; warnings: string[]; usage: ExtractionSummary["usage"]; timings: { totalMs: number } }>, paths: (r: never) => string[]): Promise<ExtractionSummary> {
  try {
    const r = await run();
    return {
      outcome: r.outcome,
      operation: r.operation,
      reused: r.reused,
      ...(r.reason ? { reason: r.reason } : {}),
      paths: paths(r as never),
      rejected: r.rejected.length,
      ...(r.warnings.length ? { warnings: r.warnings } : {}),
      usage: r.usage,
      totalMs: r.timings.totalMs,
    };
  } catch {
    return { outcome: "error", reason: "extraction-failed", paths: [] };
  }
}

export function createExtractNewContentStep(options: () => ExtractNewContentOptions = () => extractionOptionsFromEnv()) {
  return createStep({
    id: "extract-new-content",
    description: "Extract grounded claims and propose themes, in parallel, for each newly captured source version; replays reuse saved results.",
    inputSchema: FetchSubstackContentOutput,
    outputSchema: ExtractNewContentOutput,
    execute: async ({ inputData }) => {
      const opts = options();
      const items = inputData.fetched
        .filter((f) => f.status === "captured" && f.path && f.commit)
        .map((f) => ({ sourceId: f.sourceId, itemId: f.itemId, path: f.path!, commit: f.commit!, retried: false }));
      const seen = new Set(items.map((i) => i.path));
      const pending = await unfinishedSummaries(opts.claims.repo, opts.claims.branch, undefined, {
        summary: opts.summaryModel,
        claims: opts.claims.modelId ?? DEFAULT_CLAIM_MODEL,
        themes: opts.themes.modelId ?? DEFAULT_THEME_MODEL,
      });
      for (const ref of pending) {
        if (seen.has(ref.path)) continue;
        const [, , sourceId, itemId] = ref.path.split("/");
        items.push({ sourceId: sourceId ?? "", itemId: itemId ?? "", path: ref.path, commit: ref.commit, retried: true });
      }
      const extractions: z.infer<typeof ItemExtraction>[] = [];
      for (const item of items) {
        const ref = { path: item.path, commit: item.commit };
        const [claims, themes] = await Promise.all([
          settle(() => extractClaims(ref, opts.claims), (r: { claims: Array<{ path: string }> }) => r.claims.map((c) => c.path)),
          settle(() => proposeThemes(ref, opts.themes), (r: { themes: Array<{ path: string }> }) => r.themes.map((t) => t.path)),
        ]);
        extractions.push({ sourceId: item.sourceId, itemId: item.itemId, path: item.path, commit: item.commit, ...(item.retried ? { retried: true } : {}), claims, themes });
      }
      return { ...inputData, extractions };
    },
  });
}

export const extractNewContentStep = createExtractNewContentStep();
