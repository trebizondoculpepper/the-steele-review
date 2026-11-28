import { Mastra } from "@mastra/core/mastra";
import { LibSQLStore } from "@mastra/libsql";
import { PinoLogger } from "@mastra/loggers";
import { MastraStorageExporter, Observability } from "@mastra/observability";

import { pollSubstackFeedsWorkflow } from "./workflows/poll-substack-feeds.js";
import { proposeThemesWorkflow } from "./workflows/propose-themes.js";
import { extractClaimsWorkflow } from "./workflows/extract-claims.js";
import { rescueTranscriptsWorkflow } from "./workflows/rescue-transcripts.js";
import { linkThemeProposalsWorkflow } from "./workflows/link-theme-proposals.js";
/**
 * Mastra track of the n8n versus Mastra experiment (#911, #918).
 *
 * Access: by owner decision (#930), Studio and the API need no login. The
 * only access control is the deployment's network boundary: the server is
 * published on the private network interface only (deploy/compose.yaml).
 * Never publish this port on a LAN, public or tunnelled interface.
 *
 * Configuration comes from the environment, which the private deployment
 * supplies. No values are baked into the image:
 * - STEELE_EXP_MASTRA_DB: LibSQL URL of the persistent store (default: a local
 *   file for development). Workflow snapshots, run history and traces live here.
 */

export const mastra = new Mastra({
  // The reset pilot's workflows, added deliberately: intake (#944, #953) and
  // the independently runnable extraction steps (#960, #961) and transcript rescue (#954).
  workflows: {
    pollSubstackFeeds: pollSubstackFeedsWorkflow,
    proposeThemes: proposeThemesWorkflow,
    extractClaims: extractClaimsWorkflow,
    rescueTranscripts: rescueTranscriptsWorkflow,
    linkThemeProposals: linkThemeProposalsWorkflow,
  },
  storage: new LibSQLStore({
    id: "steele-exp-mastra",
    url: process.env.STEELE_EXP_MASTRA_DB ?? "file:./.data/mastra.db",
  }),
  logger: new PinoLogger({ name: "steele-exp-mastra", level: "info" }),
  observability: new Observability({
    configs: {
      default: { serviceName: "steele-exp-mastra", exporters: [new MastraStorageExporter()] },
    },
  }),
  server: {
    host: process.env.HOST ?? "127.0.0.1",
    port: Number(process.env.PORT ?? 4111),
  },
});
