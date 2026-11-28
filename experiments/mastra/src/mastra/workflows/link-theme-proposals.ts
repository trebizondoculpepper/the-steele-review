import { createWorkflow } from "@mastra/core/workflows";

import { LinkThemeProposalsInput, LinkThemeProposalsOutput, linkThemeProposalsStep } from "../steps/link-theme-proposals.js";

/** Link Theme Proposals (#987): manual, reviewed linking of proposals to a shared theme. */
export const linkThemeProposalsWorkflow = createWorkflow({
  id: "_M_ Link Theme Proposals",
  description: "Link reviewed source theme proposals (theme-proposals/...) to one shared theme at themes/<themeId>/. Similar titles alone never establish equivalence. Manually triggered.",
  inputSchema: LinkThemeProposalsInput,
  outputSchema: LinkThemeProposalsOutput,
})
  .then(linkThemeProposalsStep)
  .commit();
