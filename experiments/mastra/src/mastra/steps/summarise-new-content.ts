import { createStep } from "@mastra/core/workflows";
import { z } from "zod";

import { GitRepository } from "../../common/git/index.js";
import { OpenRouterChat } from "../../common/model/openrouter.js";
import { collectionsRoot } from "../../collections/paths.js";
import { DEFAULT_SUMMARY_MODEL, summariseSource, type ExtractionInput, type SummariseOptions } from "../../summaries/summarise.js";
import { ExtractNewContentOutput, type ExtractionSummary } from "./extract-new-content.js";

/**
 * Summarise newly retained content (#962, #972): the last step of Poll
 * Substack Feeds. For every item the extraction step handled (a newly captured
 * source version, or an earlier one whose chain was unfinished), one bounded
 * model call writes a short neutral summary from the source text and the
 * validated claims and themes of the same revision. A failed extraction is
 * passed on as a missing input (partial summary, with a warning); a valid
 * empty extraction is passed on as available and empty. Each item's outcome is recorded separately: unavailable input or a
 * model failure is reported and the other items continue. Replays reuse the
 * completed summary of the same source version without another model call.
 */

const ItemSummary = z.object({
  sourceId: z.string(),
  itemId: z.string(),
  outcome: z.enum(["proposed", "partial", "none-valid", "skipped", "model-failed", "error"]),
  reused: z.boolean().optional(),
  reason: z.string().optional(),
  summaryId: z.string().optional(),
  path: z.string().optional(),
  usage: z.object({ promptTokens: z.number().nullable(), completionTokens: z.number().nullable(), costUsd: z.number().nullable() }).nullable().optional(),
  totalMs: z.number().optional(),
  /** E.g. source-truncated (only a prefix was summarised) or summary-over-length. */
  warnings: z.array(z.string()).optional(),
  /** True when this came from an earlier run's unfinished chain, not this run's capture. */
  retried: z.boolean().optional(),
  /** Which extraction outputs the summary used: an operation, or missing. */
  inputs: z.object({ claims: z.string(), themes: z.string() }).optional(),
});

export const SummariseNewContentOutput = ExtractNewContentOutput.extend({ summaries: z.array(ItemSummary) });

/** An extraction step result as a summary input: a failure is missing, a valid empty result is available. */
export function asInput(e: ExtractionSummary): ExtractionInput {
  if (e.outcome === "error" || e.outcome === "model-failed" || !e.operation) return { status: "missing", reason: e.reason ?? e.outcome, ...(e.operation ? { operation: e.operation } : {}) };
  return { status: "available", operation: e.operation, outcome: e.outcome, paths: e.paths };
}

export function summaryOptionsFromEnv(env: NodeJS.ProcessEnv = process.env): Omit<SummariseOptions, "inputs"> {
  const root = collectionsRoot(env);
  if (!root) throw new Error("set STEELE_APP_DIR or STEELE_COLLECTIONS_ROOT");
  return {
    repo: new GitRepository(root),
    model: new OpenRouterChat(env.STEELE_EXP_MASTRA_MODEL_KEY_FILE ?? "/run/model/key.toml"),
    modelId: env.STEELE_SUMMARY_MODEL || DEFAULT_SUMMARY_MODEL,
  };
}

export function createSummariseNewContentStep(options: () => Omit<SummariseOptions, "inputs"> = () => summaryOptionsFromEnv()) {
  return createStep({
    id: "summarise-new-content",
    description: "Write a short neutral summary of each newly captured source version from its text and its validated claims and themes; replays reuse the saved summary.",
    inputSchema: ExtractNewContentOutput,
    outputSchema: SummariseNewContentOutput,
    execute: async ({ inputData }) => {
      const summaries: z.infer<typeof ItemSummary>[] = [];
      const opts = options();
      for (const item of inputData.extractions) {
        const inputs = { claims: asInput(item.claims), themes: asInput(item.themes) };
        const used = { claims: inputs.claims.status === "available" ? inputs.claims.operation : "missing", themes: inputs.themes.status === "available" ? inputs.themes.operation : "missing" };
        try {
          const r = await summariseSource({ path: item.path, commit: item.commit }, { ...opts, inputs });
          summaries.push({
            sourceId: item.sourceId,
            itemId: item.itemId,
            outcome: r.outcome,
            reused: r.reused,
            ...(r.reason ? { reason: r.reason } : {}),
            ...(r.summary ? { summaryId: r.summary.summaryId, path: r.summary.path } : {}),
            usage: r.usage,
            totalMs: r.timings.totalMs,
            ...(r.warnings.length ? { warnings: r.warnings } : {}),
            ...(item.retried ? { retried: true } : {}),
            inputs: used,
          });
        } catch {
          // A technical failure for one item is reported; the others continue.
          summaries.push({ sourceId: item.sourceId, itemId: item.itemId, outcome: "error", reason: "summary-failed", inputs: used });
        }
      }
      return { ...inputData, summaries };
    },
  });
}

export const summariseNewContentStep = createSummariseNewContentStep();
