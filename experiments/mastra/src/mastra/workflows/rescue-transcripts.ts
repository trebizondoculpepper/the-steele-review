import { createWorkflow } from "@mastra/core/workflows";

import { RescueTranscriptsInput, RescueTranscriptsOutput, rescueTranscriptsStep } from "../steps/rescue-transcripts.js";

/**
 * Rescue Transcripts (#954): the rescue step run on its own. Manually
 * triggered; never part of Poll Substack Feeds. A rescued recording is a new
 * source version, which the next Poll Substack Feeds run extracts and
 * summarises.
 */
export const rescueTranscriptsWorkflow = createWorkflow({
  id: "_M_ Rescue Transcripts",
  description:
    "Rescue Transcripts: transcribe, in English, the audio of retained recordings whose supplied transcript is missing or unusable (at most 3 items and 60 minutes of audio per run). Manually triggered.",
  inputSchema: RescueTranscriptsInput,
  outputSchema: RescueTranscriptsOutput,
})
  .then(rescueTranscriptsStep)
  .commit();
