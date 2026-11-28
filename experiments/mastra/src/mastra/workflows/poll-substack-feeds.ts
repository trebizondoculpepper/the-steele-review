import { createWorkflow } from "@mastra/core/workflows";
import { z } from "zod";

import { extractNewContentStep } from "../steps/extract-new-content.js";
import { fetchSubstackContentStep } from "../steps/fetch-substack-content.js";
import { SummariseNewContentOutput, summariseNewContentStep } from "../steps/summarise-new-content.js";
import { pollSubstackFeedsStep } from "../steps/poll-substack-feeds.js";

/**
 * Poll Substack Feeds (#944, #953): the first workflow of the reset pilot.
 *
 * Four steps: the Substack poller (#943) commits new or changed feed records,
 * the content fetcher (#953) captures each of those items into the raw-content
 * collection, claims (#961) and themes (#960) are extracted in parallel from
 * each newly captured source version (#972), and each is then summarised from
 * its text, claims and themes (#962). Triggered manually (no schedule). It
 * returns the poller's per-source summary and committed references, and per
 * item the fetch, extraction and summary outcomes with artifact paths and cost. Publishing, messaging and scheduling stay outside it.
 */
export const pollSubstackFeedsWorkflow = createWorkflow({
  id: "Poll Substack Feeds",
  description:
    "Poll Substack Feeds: poll each enabled Substack RSS feed, commit new or changed discovery records, fetch each of those items into the raw-content collection, extract claims and propose themes for each, then summarise it. Manually triggered.",
  inputSchema: z.object({}),
  outputSchema: SummariseNewContentOutput,
})
  .then(pollSubstackFeedsStep)
  .then(fetchSubstackContentStep)
  .then(extractNewContentStep)
  .then(summariseNewContentStep)
  .commit();
