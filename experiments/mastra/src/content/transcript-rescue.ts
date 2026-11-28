import { createHash } from "node:crypto";

import { GitError, type GitRepository } from "../common/git/index.js";
import { ModelError, type ChatModel, type Transcriber } from "../common/model/openrouter.js";
import { declarationOutdated } from "../extraction/operation.js";
import { checkTranscript, DEFAULT_CHECK_MODEL } from "./intelligibility.js";
import { RAW_CONTENT, RAW_CONTENT_DECLARATION } from "./raw-content.js";
import { audioUploadId, type ArticleRecord, type TranscriptRescue } from "./substack-article.js";

/**
 * Transcript rescue (#954): a separately invoked step for retained recordings
 * whose publisher-supplied transcript is missing or unusable (for example
 * garbled, or English speech mis-transcribed as Welsh).
 *
 * The publisher transcript stays the first choice: a recording whose supplied
 * transcript is usable is never transcribed. For an eligible recording the step
 * downloads the post's audio into memory (never to disk; it is released when
 * the item is done), asks the transcription model for English explicitly, and
 * runs the same intelligibility check as capture on the result.
 *
 * - Intelligible English: article.json switches to the replacement
 *   (`transcript.source: "rescue"`, analysis uses the transcript), with the
 *   provenance in `transcript.rescue`. The replacement segments are saved as
 *   `transcript.rescue.raw`; the supplied original stays in `transcript.raw`.
 * - Not intelligible: recorded as `skipped` (with the replacement kept for
 *   inspection) and never retried.
 * - A provider failure: recorded as `failed`, retried by later runs up to
 *   MAX_RESCUE_ATTEMPTS.
 * - Over a limit: no audio over MAX_AUDIO_SECONDS or MAX_AUDIO_BYTES is sent
 *   (recorded as `skipped`). Each run handles at most `maxItems` recordings and
 *   `maxSeconds` of audio in total; the rest wait for a later run.
 *
 * The changed article.json is a new source version, so the summary chain
 * (#972) picks it up on its next run without any further step.
 */

export const DEFAULT_TRANSCRIPTION_MODEL = "openai/whisper-large-v3";
export const RESCUE_LANGUAGE = "en";
export const RESCUE_FILE = "transcript.rescue.raw";
export const MAX_RESCUE_ATTEMPTS = 3;
/** Owner's initial per-run limits (#954). */
export const DEFAULT_MAX_ITEMS = 3;
export const DEFAULT_MAX_SECONDS = 60 * 60;
/** A single recording is never longer than a whole run's allowance. */
export const MAX_AUDIO_SECONDS = DEFAULT_MAX_SECONDS;
/** Inline audio is sent base64-encoded in one request: keep it well inside provider limits. */
export const MAX_AUDIO_BYTES = 25 * 1024 * 1024;

const AUDIO_HOSTS = /(^|\.)substack\.com$|(^|\.)substackcdn\.com$|(^|\.)amazonaws\.com$|(^|\.)cloudfront\.net$/;
const FORMATS = new Map([
  ["audio/mpeg", "mp3"],
  ["audio/mp3", "mp3"],
  ["audio/mp4", "m4a"],
  ["audio/x-m4a", "m4a"],
  ["audio/wav", "wav"],
  ["audio/x-wav", "wav"],
  ["audio/flac", "flac"],
  ["audio/ogg", "ogg"],
]);

export interface RescueOptions {
  repo: GitRepository;
  transcriber: Transcriber;
  /** The intelligibility check model (the same check as capture). */
  model: ChatModel;
  checkModelId?: string;
  transcriptionModel?: string;
  branch?: string;
  /** Only these raw-content article.json paths; otherwise every retained recording. */
  paths?: string[];
  maxItems?: number;
  maxSeconds?: number;
  maxBytes?: number;
  fetch?: typeof fetch;
  now?: () => Date;
}

export interface RescueItem {
  path: string;
  outcome: "rescued" | "failed" | "skipped" | "deferred" | "error";
  reason?: string;
  durationSeconds?: number | null;
  costUsd?: number | null;
  commit?: string;
}

export interface RescueResult {
  items: RescueItem[];
  totals: { attempted: number; audioSeconds: number; costUsd: number };
}

/** Whether a retained record needs (or may still get) a rescue. */
export function rescueEligible(record: ArticleRecord): boolean {
  if (record.representation !== "recording") return false;
  if (record.transcript.status !== "missing" && record.transcript.status !== "unusable") return false;
  const r = record.transcript.rescue;
  return !r || (r.status === "failed" && r.attempts < MAX_RESCUE_ATTEMPTS);
}

interface PostAudio {
  url: string | null;
  durationSeconds: number | null;
  uploadId: string | null;
}

function postAudio(raw: string | null): PostAudio {
  if (!raw) return { url: null, durationSeconds: null, uploadId: null };
  try {
    const post = JSON.parse(raw) as { podcast_url?: unknown; podcast_duration?: unknown; podcastUpload?: { id?: string; duration?: unknown } | null; podcast_upload_id?: string | null };
    const duration = typeof post.podcast_duration === "number" ? post.podcast_duration : typeof post.podcastUpload?.duration === "number" ? post.podcastUpload.duration : null;
    return { url: typeof post.podcast_url === "string" ? post.podcast_url : null, durationSeconds: duration, uploadId: audioUploadId(post) };
  } catch {
    return { url: null, durationSeconds: null, uploadId: null };
  }
}

/** Downloads audio into memory, following redirects only to known media hosts, never past `maxBytes`. */
async function downloadAudio(url: string, maxBytes: number, fetchImpl: typeof fetch): Promise<{ audio: Buffer; format: string } | { skip: string }> {
  let current = new URL(url);
  for (let hop = 0; hop < 5; hop++) {
    if (current.protocol !== "https:" || !AUDIO_HOSTS.test(current.hostname)) return { skip: "audio-host-not-allowed" };
    const res = await fetchImpl(current, { redirect: "manual", signal: AbortSignal.timeout(300_000) });
    if (res.status >= 300 && res.status < 400) {
      const next = res.headers.get("location");
      if (!next) return { skip: "audio-redirect-invalid" };
      current = new URL(next, current);
      continue;
    }
    if (!res.ok || !res.body) throw new Error(`audio-http-${res.status}`);
    const type = (res.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
    const format = FORMATS.get(type) ?? (/\.mp3$/i.test(current.pathname) ? "mp3" : null);
    if (!format) return { skip: `audio-type-unsupported` };
    const declared = Number(res.headers.get("content-length") ?? "0");
    if (declared > maxBytes) return { skip: "audio-too-large" };
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      size += chunk.byteLength;
      if (size > maxBytes) return { skip: "audio-too-large" };
      chunks.push(Buffer.from(chunk));
    }
    return { audio: Buffer.concat(chunks), format };
  }
  return { skip: "audio-redirect-loop" };
}

export async function rescueTranscripts(options: RescueOptions): Promise<RescueResult> {
  const branch = options.branch ?? "main";
  const now = options.now ?? (() => new Date());
  const maxItems = options.maxItems ?? DEFAULT_MAX_ITEMS;
  const maxSeconds = options.maxSeconds ?? DEFAULT_MAX_SECONDS;
  const maxBytes = Math.min(options.maxBytes ?? MAX_AUDIO_BYTES, MAX_AUDIO_BYTES);
  const model = options.transcriptionModel ?? DEFAULT_TRANSCRIPTION_MODEL;
  const fetchImpl = options.fetch ?? fetch;
  const items: RescueItem[] = [];
  const totals = { attempted: 0, audioSeconds: 0, costUsd: 0 };

  const head = await options.repo.resolve(`refs/heads/${branch}`);
  if (!head) return { items, totals };
  const pattern = /^raw_content\/[a-z0-9-]+\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\/article\.json$/;
  const paths = options.paths ?? (await options.repo.listFiles(head, RAW_CONTENT)).map((e) => e.path).filter((p) => pattern.test(p));

  for (const path of paths) {
    if (!pattern.test(path)) {
      items.push({ path, outcome: "error", reason: "not-a-raw-content-record" });
      continue;
    }
    const tip = (await options.repo.resolve(`refs/heads/${branch}`))!;
    const file = await options.repo.readText(tip, path);
    if (!file) {
      items.push({ path, outcome: "error", reason: "not-found" });
      continue;
    }
    const record = JSON.parse(file.text) as ArticleRecord;
    if (!rescueEligible(record)) {
      // Requested explicitly but not eligible: say why. Otherwise just not listed.
      if (options.paths)
        items.push({ path, outcome: "skipped", reason: record.transcript.status === "usable" ? "supplied-transcript-usable" : record.transcript.rescue ? `already-${record.transcript.rescue.status}` : "not-eligible" });
      continue;
    }
    const folder = path.replace(/\/article\.json$/, "");
    const audio = postAudio((await options.repo.readText(tip, `${folder}/post.raw`))?.text ?? null);
    const previous = record.transcript.rescue;
    const base: Omit<TranscriptRescue, "status" | "createdAt"> = {
      attempts: previous?.attempts ?? 0,
      model,
      language: RESCUE_LANGUAGE,
      audio: { uploadId: audio.uploadId, durationSeconds: audio.durationSeconds, bytes: null, sha256: null },
      file: null,
      check: null,
      usage: null,
      supplied: { status: record.transcript.status, verdict: record.transcript.check?.verdict ?? null },
    };
    const save = async (rescue: TranscriptRescue, writes: Array<{ path: string; content: string }> = [], replacement?: string) => {
      const updated: ArticleRecord = { ...record, transcript: { ...record.transcript, rescue } };
      if (replacement !== undefined) {
        updated.transcript = { ...updated.transcript, status: "usable", source: "rescue", content: replacement };
        updated.analysis = { use: "transcript" };
      }
      const all = [...writes, { path, content: `${JSON.stringify(updated, null, 2)}\n` }];
      if (await declarationOutdated(options.repo, tip, RAW_CONTENT, RAW_CONTENT_DECLARATION))
        all.push({ path: `${RAW_CONTENT}/collection.json`, content: `${JSON.stringify(RAW_CONTENT_DECLARATION, null, 2)}\n` });
      // Another writer may commit meanwhile (the summary chain, say). Retry on the new
      // head as long as this record itself is unchanged, so a paid result is kept.
      let parent = tip;
      for (let attempt = 0; ; attempt++) {
        try {
          const { commit } = await options.repo.commit({ branch, parent, writes: all, message: `Transcript rescue (${rescue.status}) for ${record.sourceId}/${record.itemId}` });
          return commit ?? undefined;
        } catch (error) {
          if (!(error instanceof GitError && error.code === "conflict") || attempt >= 5) throw error;
          parent = (await options.repo.resolve(`refs/heads/${branch}`))!;
          if ((await options.repo.readText(parent, path))?.blob !== file.blob) throw error;
        }
      }
    };
    const skip = async (reason: string) => {
      const commit = await save({ ...base, status: "skipped", reason, createdAt: now().toISOString() });
      items.push({ path, outcome: "skipped", reason, durationSeconds: audio.durationSeconds, commit });
    };

    try {
      if (!audio.url) {
        await skip("no-audio");
        continue;
      }
      if (audio.durationSeconds === null) {
        await skip("audio-duration-unknown");
        continue;
      }
      if (audio.durationSeconds > MAX_AUDIO_SECONDS) {
        await skip("audio-over-limit");
        continue;
      }
      // Run limits: the rest wait for a later run (nothing is recorded).
      if (totals.attempted >= maxItems) {
        items.push({ path, outcome: "deferred", reason: "run-item-limit", durationSeconds: audio.durationSeconds });
        continue;
      }
      if (totals.audioSeconds + audio.durationSeconds > maxSeconds) {
        items.push({ path, outcome: "deferred", reason: "run-audio-limit", durationSeconds: audio.durationSeconds });
        continue;
      }

      // Every item that goes on to a paid call or a download takes a slot of the
      // run's item allowance first, whatever happens next.
      totals.attempted += 1;

      // Only the check failed last time: re-check the saved transcription instead
      // of paying for the same transcription again.
      if (previous?.status === "failed" && previous.reason === "check-failed" && previous.file) {
        const saved = await options.repo.readText(tip, `${folder}/${previous.file}`);
        const savedSegments = saved ? (JSON.parse(saved.text) as Array<{ text: string }>) : null;
        if (savedSegments) {
          const text = savedSegments.map((x) => String(x.text ?? "").replace(/\s+/g, " ").trim()).filter(Boolean).join("\n");
          const check = text ? await checkTranscript(text, RESCUE_LANGUAGE, options.model, options.checkModelId ?? DEFAULT_CHECK_MODEL) : null;
          const { languageLabel: _c, ...stored } = check ?? { languageLabel: null };
          const redo: Omit<TranscriptRescue, "status"> = { ...previous, attempts: previous.attempts + 1, check: check ? (stored as TranscriptRescue["check"]) : null, createdAt: now().toISOString() };
          delete (redo as { reason?: string }).reason;
          const outcome = check?.status === "check-failed" ? "failed" : check?.status === "usable" ? "rescued" : "skipped";
          const reason = outcome === "failed" ? "check-failed" : outcome === "skipped" ? (!text ? "rescue-no-speech" : `rescue-${check?.verdict ?? "unusable"}`) : undefined;
          const commit = await save({ ...redo, status: outcome, ...(reason ? { reason } : {}) }, [], outcome === "rescued" ? text : undefined);
          items.push({ path, outcome, ...(reason ? { reason } : {}), durationSeconds: audio.durationSeconds, costUsd: 0, commit });
          continue;
        }
      }

      const got = await downloadAudio(audio.url, maxBytes, fetchImpl);
      if ("skip" in got) {
        await skip(got.skip);
        continue;
      }
      const audioInfo = { ...base.audio, bytes: got.audio.byteLength, sha256: createHash("sha256").update(got.audio).digest("hex") };
      totals.audioSeconds += audio.durationSeconds;
      let result;
      try {
        result = await options.transcriber.transcribe({ model, audio: got.audio, format: got.format, language: RESCUE_LANGUAGE });
      } catch (error) {
        const reason = error instanceof ModelError ? error.code : "provider-error";
        const attempts = base.attempts + 1;
        const commit = await save({ ...base, audio: audioInfo, attempts, status: "failed", reason, createdAt: now().toISOString() });
        items.push({ path, outcome: "failed", reason, durationSeconds: audio.durationSeconds, commit });
        continue;
      }
      totals.costUsd += result.usage.costUsd ?? 0;
      const segments = result.segments.length ? result.segments : [{ start: 0, end: result.durationSeconds ?? audio.durationSeconds, text: result.text }];
      // As capture does for a supplied transcript: one line per segment, so claim
      // locations map onto the saved segments.
      const text = segments.map((x) => x.text.replace(/\s+/g, " ").trim()).filter(Boolean).join("\n");
      const check = text ? await checkTranscript(text, RESCUE_LANGUAGE, options.model, options.checkModelId ?? DEFAULT_CHECK_MODEL) : null;
      const { languageLabel: _l, ...storedCheck } = check ?? { languageLabel: null };
      const done: Omit<TranscriptRescue, "status"> = {
        ...base,
        audio: audioInfo,
        model: result.model,
        attempts: base.attempts + 1,
        file: RESCUE_FILE,
        check: check ? (storedCheck as TranscriptRescue["check"]) : null,
        usage: result.usage,
        createdAt: now().toISOString(),
      };
      const writes = [{ path: `${folder}/${RESCUE_FILE}`, content: `${JSON.stringify(segments, null, 2)}\n` }];
      if (check?.status === "check-failed") {
        // The check itself failed (technical): keep the transcription, retry the item later.
        const commit = await save({ ...done, status: "failed", reason: "check-failed" }, writes);
        items.push({ path, outcome: "failed", reason: "check-failed", durationSeconds: audio.durationSeconds, costUsd: result.usage.costUsd, commit });
        continue;
      }
      if (!check || check.status !== "usable") {
        const reason = !text ? "rescue-no-speech" : `rescue-${check?.verdict ?? "unusable"}`;
        const commit = await save({ ...done, status: "skipped", reason }, writes);
        items.push({ path, outcome: "skipped", reason, durationSeconds: audio.durationSeconds, costUsd: result.usage.costUsd, commit });
        continue;
      }
      const commit = await save({ ...done, status: "rescued" }, writes, text);
      items.push({ path, outcome: "rescued", durationSeconds: audio.durationSeconds, costUsd: result.usage.costUsd, commit });
    } catch {
      // A technical failure (download, storage) for one item: reported, nothing recorded, the others continue.
      items.push({ path, outcome: "error", reason: "rescue-failed", durationSeconds: audio.durationSeconds });
    }
  }
  return { items, totals };
}
