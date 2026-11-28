import { createStep } from "@mastra/core/workflows";
import { z } from "zod";

import { GitRepository } from "../../common/git/index.js";
import { OpenRouterChat, OpenRouterTranscriber } from "../../common/model/openrouter.js";
import { collectionsRoot } from "../../collections/paths.js";
import { DEFAULT_CHECK_MODEL } from "../../content/intelligibility.js";
import { DEFAULT_MAX_ITEMS, DEFAULT_MAX_SECONDS, DEFAULT_TRANSCRIPTION_MODEL, rescueTranscripts, type RescueOptions } from "../../content/transcript-rescue.js";

/**
 * Rescue unusable transcripts (#954), as its own manually invoked step. With no
 * input it considers every retained recording whose supplied transcript is
 * missing or unusable; `paths` limits it to named raw-content records. At most
 * STEELE_RESCUE_MAX_ITEMS recordings (default 3) and STEELE_RESCUE_MAX_SECONDS
 * of audio (default 3600) per run. Transcription uses STEELE_TRANSCRIPTION_MODEL
 * (default openai/whisper-large-v3) with English set explicitly, through the
 * canonical mounted OpenRouter key.
 */

export const RescueTranscriptsInput = z.object({ paths: z.array(z.string()).optional() });

export const RescueTranscriptsOutput = z.object({
  items: z.array(
    z.object({
      path: z.string(),
      outcome: z.enum(["rescued", "failed", "skipped", "deferred", "error"]),
      reason: z.string().optional(),
      durationSeconds: z.number().nullable().optional(),
      costUsd: z.number().nullable().optional(),
      commit: z.string().optional(),
    }),
  ),
  totals: z.object({ attempted: z.number(), audioSeconds: z.number(), costUsd: z.number() }),
});

const positive = (v: string | undefined, fallback: number) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

export function rescueOptionsFromEnv(env: NodeJS.ProcessEnv = process.env): RescueOptions {
  const root = collectionsRoot(env);
  if (!root) throw new Error("set STEELE_APP_DIR or STEELE_COLLECTIONS_ROOT");
  const keyFile = env.STEELE_EXP_MASTRA_MODEL_KEY_FILE ?? "/run/model/key.toml";
  return {
    repo: new GitRepository(root),
    transcriber: new OpenRouterTranscriber(keyFile),
    model: new OpenRouterChat(keyFile),
    checkModelId: env.STEELE_TRANSCRIPT_CHECK_MODEL || DEFAULT_CHECK_MODEL,
    transcriptionModel: env.STEELE_TRANSCRIPTION_MODEL || DEFAULT_TRANSCRIPTION_MODEL,
    // The owner's limits are the ceiling: configuration may only tighten them.
    maxItems: Math.min(positive(env.STEELE_RESCUE_MAX_ITEMS, DEFAULT_MAX_ITEMS), DEFAULT_MAX_ITEMS),
    maxSeconds: Math.min(positive(env.STEELE_RESCUE_MAX_SECONDS, DEFAULT_MAX_SECONDS), DEFAULT_MAX_SECONDS),
  };
}

export function createRescueTranscriptsStep(options: () => RescueOptions = () => rescueOptionsFromEnv()) {
  return createStep({
    id: "rescue-transcripts",
    description: "Transcribe the audio of retained recordings whose supplied transcript is missing or unusable, in English, and use the result when it is intelligible.",
    inputSchema: RescueTranscriptsInput,
    outputSchema: RescueTranscriptsOutput,
    execute: async ({ inputData }) => rescueTranscripts({ ...options(), ...(inputData.paths?.length ? { paths: inputData.paths } : {}) }),
  });
}

export const rescueTranscriptsStep = createRescueTranscriptsStep();
