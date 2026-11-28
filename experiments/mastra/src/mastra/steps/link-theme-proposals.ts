import { createStep } from "@mastra/core/workflows";
import { z } from "zod";

import { GitRepository } from "../../common/git/index.js";
import { collectionsRoot } from "../../collections/paths.js";
import { linkProposals, type LinkOptions } from "../../themes/shared.js";

/**
 * Link reviewed theme proposals to one shared, source-independent theme (#987).
 * No model call: an operator decides which proposals express the same theme.
 */

export const LinkThemeProposalsInput = z.object({
  themeId: z.string().regex(/^[0-9a-f]{16}$/).optional(),
  title: z.string().max(120).optional(),
  description: z.string().max(800).optional(),
  proposals: z.array(z.string()).min(1).max(50),
});

export const LinkThemeProposalsOutput = z.object({
  outcome: z.enum(["linked", "rejected"]),
  themeId: z.string().optional(),
  path: z.string().optional(),
  commit: z.string().nullable().optional(),
  added: z.array(z.string()).optional(),
  alreadyLinked: z.array(z.string()).optional(),
  reason: z.string().optional(),
  details: z.array(z.string()).optional(),
});

export function linkOptionsFromEnv(env: NodeJS.ProcessEnv = process.env): LinkOptions {
  const root = collectionsRoot(env);
  if (!root) throw new Error("set STEELE_APP_DIR or STEELE_COLLECTIONS_ROOT");
  return { repo: new GitRepository(root) };
}

export function createLinkThemeProposalsStep(options: () => LinkOptions = () => linkOptionsFromEnv()) {
  return createStep({
    id: "link-theme-proposals",
    description: "Link reviewed source theme proposals to one shared theme, creating it when no themeId is given.",
    inputSchema: LinkThemeProposalsInput,
    outputSchema: LinkThemeProposalsOutput,
    execute: async ({ inputData }) => linkProposals(inputData, options()),
  });
}

export const linkThemeProposalsStep = createLinkThemeProposalsStep();
