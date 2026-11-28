import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { GitRepository } from "../src/common/git/index.js";
import { ModelError, type ChatModel, type Transcriber, type TranscriptionRequest } from "../src/common/model/openrouter.js";
import { rescueTranscripts, RESCUE_FILE } from "../src/content/transcript-rescue.js";
import { RAW_CONTENT_DECLARATION } from "../src/content/raw-content.js";
import type { ArticleRecord } from "../src/content/substack-article.js";
import { extractClaims } from "../src/claims/extract.js";
import { createRescueTranscriptsStep } from "../src/mastra/steps/rescue-transcripts.js";

const pinned = JSON.parse(readFileSync(fileURLToPath(new URL("./fixtures/themes/pinned-article.json", import.meta.url)), "utf8")) as ArticleRecord;
const AUDIO_URL = "https://api.substack.com/api/v1/audio/upload/up-1/src";
const CDN_URL = "https://substackcdn.com/audio/up-1.mp3";
const AUDIO = Buffer.from("ID3-fake-mp3-bytes");
const SUPPLIED = JSON.stringify([{ start: 0, end: 5, text: "Mae'r IPCC wedi llygaid ac wedi ffabrigo" }]);
const SEGMENTS = [
  { start: 0, end: 4.5, text: "Welcome back to the programme." },
  { start: 4.5, end: 12, text: "The speaker says that patent filings reveal plans long before any announcement is made." },
];

const folderOf = (item: string) => `raw_content/substack/fixturepub/${item}`;

/** A retained recording whose supplied transcript was judged garbled. */
function garbled(item: string, duration = 600): { record: ArticleRecord; post: string } {
  const record: ArticleRecord = {
    ...pinned,
    itemId: item,
    transcript: {
      status: "unusable",
      languageLabel: null,
      content: "Mae'r IPCC wedi llygaid ac wedi ffabrigo",
      original: "transcript.raw",
      check: { status: "unusable", verdict: "garbled", labelMismatch: false, model: "m", prompt: "p", textSha256: "x" },
    },
    analysis: { use: "skip", reason: "transcript-garbled" },
  };
  const post = JSON.stringify({ podcast_url: AUDIO_URL, podcast_duration: duration, podcastUpload: { id: `up-${item}`, duration } });
  return { record, post };
}

async function harness(items: Array<{ item: string; record: ArticleRecord; post: string }>) {
  const root = mkdtempSync(join(tmpdir(), "rescue-"));
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", root]);
  const repo = new GitRepository(root);
  const writes = items.flatMap(({ item, record, post }) => [
    { path: `${folderOf(item)}/article.json`, content: JSON.stringify(record) },
    { path: `${folderOf(item)}/post.raw`, content: post },
    { path: `${folderOf(item)}/transcript.raw`, content: SUPPLIED },
  ]);
  writes.push({ path: "raw_content/collection.json", content: JSON.stringify({ ...RAW_CONTENT_DECLARATION, mappingVersion: 1 }) });
  const { commit } = await repo.commit({ parent: null, writes, message: "retained" });
  return { repo, commit: commit! };
}

/** Fake audio host: the Substack link redirects to the CDN, which serves the audio. */
function audioHost(body: Buffer = AUDIO, type = "audio/mpeg") {
  const requests: string[] = [];
  const fetchImpl = (async (input: URL | string) => {
    const url = String(input);
    requests.push(url);
    if (url === AUDIO_URL) return new Response(null, { status: 302, headers: { location: CDN_URL } });
    if (url === CDN_URL) return new Response(new Uint8Array(body), { status: 200, headers: { "content-type": type, "content-length": String(body.byteLength) } });
    return new Response(null, { status: 404 });
  }) as typeof fetch;
  return { fetchImpl, requests };
}

function transcriber(replies: Array<Error | { text?: string; segments?: typeof SEGMENTS }>): Transcriber & { calls: TranscriptionRequest[] } {
  const calls: TranscriptionRequest[] = [];
  return {
    calls,
    async transcribe(request) {
      calls.push(request);
      const next = replies.shift();
      if (!next) throw new Error("unexpected transcription");
      if (next instanceof Error) throw next;
      const segments = next.segments ?? SEGMENTS;
      return { model: request.model, text: next.text ?? segments.map((s) => s.text).join(" "), segments, durationSeconds: 12, usage: { seconds: 12, costUsd: 0.0012 } };
    },
  };
}

function checker(verdicts: string[]): ChatModel & { calls: number } {
  const self = {
    calls: 0,
    async complete(request: { model: string }) {
      self.calls++;
      const verdict = verdicts.shift();
      if (!verdict) throw new Error("unexpected check");
      return { model: request.model, raw: JSON.stringify({ verdict }), provider: "fake", finishReason: "stop", usage: { promptTokens: 10, completionTokens: 5, costUsd: 0.00001 } };
    },
  };
  return self;
}

const read = async (repo: GitRepository, path: string) => JSON.parse((await repo.readText("main", path))!.text);

test("a garbled supplied transcript is rescued in English; the replacement is used and both are kept with provenance", async () => {
  const h = await harness([{ item: "ep1", ...garbled("ep1") }]);
  const host = audioHost();
  const t = transcriber([{}]);
  const r = await rescueTranscripts({ repo: h.repo, transcriber: t, model: checker(["intelligible-english"]), fetch: host.fetchImpl });
  assert.deepEqual(r.items.map((i) => [i.outcome, i.costUsd]), [["rescued", 0.0012]]);
  assert.equal(t.calls[0]!.language, "en", "English is set explicitly");
  assert.equal(t.calls[0]!.model, "openai/whisper-large-v3");
  assert.equal(t.calls[0]!.format, "mp3");
  assert.deepEqual(t.calls[0]!.audio, AUDIO);
  assert.deepEqual(host.requests, [AUDIO_URL, CDN_URL]);

  const record = (await read(h.repo, `${folderOf("ep1")}/article.json`)) as ArticleRecord;
  assert.equal(record.transcript.status, "usable");
  assert.equal(record.transcript.source, "rescue");
  assert.equal(record.transcript.content, SEGMENTS.map((s) => s.text).join("\n"));
  assert.deepEqual(record.analysis, { use: "transcript" });
  const rescue = record.transcript.rescue!;
  assert.equal(rescue.status, "rescued");
  assert.equal(rescue.language, "en");
  assert.equal(rescue.file, RESCUE_FILE);
  assert.deepEqual(rescue.supplied, { status: "unusable", verdict: "garbled" });
  assert.equal(rescue.audio.uploadId, "up-ep1");
  assert.equal(rescue.audio.bytes, AUDIO.byteLength);
  assert.match(rescue.audio.sha256!, /^[0-9a-f]{64}$/);
  assert.equal(rescue.check?.verdict, "intelligible-english");
  assert.deepEqual(rescue.usage, { seconds: 12, costUsd: 0.0012 });
  assert.equal((await h.repo.readText("main", `${folderOf("ep1")}/transcript.raw`))!.text, SUPPLIED, "the supplied original is kept");
  assert.deepEqual(await read(h.repo, `${folderOf("ep1")}/${RESCUE_FILE}`), SEGMENTS);
  assert.equal((await read(h.repo, "raw_content/collection.json")).mappingVersion, 2, "the declaration is upgraded for the new fields");

  const again = transcriber([]);
  const replay = await rescueTranscripts({ repo: h.repo, transcriber: again, model: checker([]), fetch: audioHost().fetchImpl });
  assert.deepEqual(replay.items, [], "a rescued recording is not transcribed again");
  assert.equal(again.calls.length, 0);
});

test("a usable supplied transcript is never transcribed, even when requested", async () => {
  const usable = { ...pinned, itemId: "ok" };
  const h = await harness([{ item: "ok", record: usable, post: garbled("ok").post }]);
  const t = transcriber([]);
  const host = audioHost();
  const r = await rescueTranscripts({ repo: h.repo, transcriber: t, model: checker([]), fetch: host.fetchImpl, paths: [`${folderOf("ok")}/article.json`] });
  assert.deepEqual(r.items.map((i) => [i.outcome, i.reason]), [["skipped", "supplied-transcript-usable"]]);
  assert.equal(t.calls.length, 0);
  assert.deepEqual(host.requests, []);
});

test("a rescue that is not intelligible English is recorded as skipped, keeps the evidence, and is not retried", async () => {
  const h = await harness([{ item: "ep1", ...garbled("ep1") }]);
  const r = await rescueTranscripts({ repo: h.repo, transcriber: transcriber([{}]), model: checker(["not-english"]), fetch: audioHost().fetchImpl });
  assert.deepEqual(r.items.map((i) => [i.outcome, i.reason]), [["skipped", "rescue-not-english"]]);
  const record = (await read(h.repo, `${folderOf("ep1")}/article.json`)) as ArticleRecord;
  assert.equal(record.transcript.status, "unusable");
  assert.equal(record.transcript.source, undefined);
  assert.equal(record.transcript.rescue?.status, "skipped");
  assert.ok(await h.repo.readText("main", `${folderOf("ep1")}/${RESCUE_FILE}`), "the replacement is kept for inspection");
  const t = transcriber([]);
  assert.deepEqual((await rescueTranscripts({ repo: h.repo, transcriber: t, model: checker([]), fetch: audioHost().fetchImpl })).items, []);
});

test("a provider failure is recorded and retried by later runs up to the attempt bound", async () => {
  const h = await harness([{ item: "ep1", ...garbled("ep1") }]);
  const fail = () => new ModelError("provider-error", "500");
  for (let i = 1; i <= 3; i++) {
    const r = await rescueTranscripts({ repo: h.repo, transcriber: transcriber([fail()]), model: checker([]), fetch: audioHost().fetchImpl });
    assert.deepEqual(r.items.map((x) => [x.outcome, x.reason]), [["failed", "provider-error"]]);
    assert.equal(((await read(h.repo, `${folderOf("ep1")}/article.json`)) as ArticleRecord).transcript.rescue?.attempts, i);
  }
  const t = transcriber([]);
  assert.deepEqual((await rescueTranscripts({ repo: h.repo, transcriber: t, model: checker([]), fetch: audioHost().fetchImpl })).items, []);
  assert.equal(t.calls.length, 0, "no fourth attempt");
});

test("per-run limits: at most three recordings and 60 minutes of audio; longer audio is never sent", async () => {
  const items = [
    { item: "a", ...garbled("a", 600) },
    { item: "b", ...garbled("b", 600) },
    { item: "c", ...garbled("c", 2000) },
    { item: "d", ...garbled("d", 600) },
    { item: "e", ...garbled("e", 300) },
    { item: "long", ...garbled("long", 4000) },
  ];
  const h = await harness(items);
  const t = transcriber([{}, {}, {}]);
  const r = await rescueTranscripts({ repo: h.repo, transcriber: t, model: checker(["intelligible-english", "intelligible-english", "intelligible-english"]), fetch: audioHost().fetchImpl });
  const by = Object.fromEntries(r.items.map((i) => [i.path.split("/").at(-2), [i.outcome, i.reason]]));
  assert.deepEqual(by.a, ["rescued", undefined]);
  assert.deepEqual(by.b, ["rescued", undefined]);
  assert.deepEqual(by.c, ["rescued", undefined]);
  assert.deepEqual(by.d, ["deferred", "run-item-limit"]);
  assert.deepEqual(by.e, ["deferred", "run-item-limit"]);
  assert.deepEqual(by.long, ["skipped", "audio-over-limit"]);
  assert.equal(t.calls.length, 3);
  assert.deepEqual(r.totals, { attempted: 3, audioSeconds: 3200, costUsd: 0.0036 });

  const h2 = await harness([{ item: "x", ...garbled("x", 3000) }, { item: "y", ...garbled("y", 900) }]);
  const r2 = await rescueTranscripts({ repo: h2.repo, transcriber: transcriber([{}]), model: checker(["intelligible-english"]), fetch: audioHost().fetchImpl });
  assert.deepEqual(r2.items.map((i) => [i.outcome, i.reason]), [["rescued", undefined], ["deferred", "run-audio-limit"]]);
  const r3 = await rescueTranscripts({ repo: h2.repo, transcriber: transcriber([{}]), model: checker(["intelligible-english"]), fetch: audioHost().fetchImpl });
  assert.deepEqual(r3.items.map((i) => i.outcome), ["rescued"], "a deferred recording is handled by the next run");
});

test("audio over the size limit, or from an unknown host, is skipped without a transcription", async () => {
  const h = await harness([{ item: "ep1", ...garbled("ep1") }]);
  const t = transcriber([]);
  const big = await rescueTranscripts({ repo: h.repo, transcriber: t, model: checker([]), fetch: audioHost(Buffer.alloc(64)).fetchImpl, maxBytes: 32 });
  assert.deepEqual(big.items.map((i) => [i.outcome, i.reason]), [["skipped", "audio-too-large"]]);

  const other = garbled("ep2");
  other.post = JSON.stringify({ podcast_url: "https://example.org/a.mp3", podcast_duration: 60 });
  const h2 = await harness([{ item: "ep2", ...other }]);
  const r = await rescueTranscripts({ repo: h2.repo, transcriber: t, model: checker([]), fetch: audioHost().fetchImpl });
  assert.deepEqual(r.items.map((i) => [i.outcome, i.reason]), [["skipped", "audio-host-not-allowed"]]);
  assert.equal(t.calls.length, 0);
});

test("claims from a rescued transcript take times from the replacement segments", async () => {
  const h = await harness([{ item: "ep1", ...garbled("ep1") }]);
  const r = await rescueTranscripts({ repo: h.repo, transcriber: transcriber([{}]), model: checker(["intelligible-english"]), fetch: audioHost().fetchImpl });
  const commit = r.items[0]!.commit!;
  const model: ChatModel = {
    async complete(request) {
      return {
        model: request.model,
        raw: JSON.stringify({ claims: [{ quote: "The speaker says that patent filings reveal plans long before any announcement is made.", claim: "Patent filings reveal plans early." }] }),
        provider: "fake",
        finishReason: "stop",
        usage: { promptTokens: 1, completionTokens: 1, costUsd: 0 },
      };
    },
  };
  const claims = await extractClaims({ path: `${folderOf("ep1")}/article.json`, commit }, { repo: h.repo, model });
  assert.equal(claims.outcome, "proposed");
  const saved = await read(h.repo, claims.claims[0]!.path);
  assert.equal(saved.source.textType, "transcript");
  assert.deepEqual([saved.location.segmentStart, saved.location.startSeconds, saved.location.endSeconds], [1, 4.5, 12]);
});

test("the step runs on its own and reports outcomes and cost", async () => {
  const h = await harness([{ item: "ep1", ...garbled("ep1") }]);
  const step = createRescueTranscriptsStep(() => ({ repo: h.repo, transcriber: transcriber([{}]), model: checker(["intelligible-english"]), fetch: audioHost().fetchImpl }));
  const out = await (step.execute as (a: unknown) => Promise<{ items: Array<{ outcome: string }>; totals: { attempted: number; costUsd: number } }>)({ inputData: {} });
  assert.deepEqual(out.items.map((i) => i.outcome), ["rescued"]);
  assert.deepEqual(out.totals, { attempted: 1, audioSeconds: 600, costUsd: 0.0012 });
});

test("when only the check failed, a later run re-checks the saved transcription without transcribing again (review on #979)", async () => {
  const h = await harness([{ item: "ep1", ...garbled("ep1") }]);
  const failingCheck: ChatModel = {
    async complete() {
      throw new ModelError("provider-error", "500");
    },
  };
  const first = await rescueTranscripts({ repo: h.repo, transcriber: transcriber([{}]), model: failingCheck, fetch: audioHost().fetchImpl });
  assert.deepEqual(first.items.map((i) => [i.outcome, i.reason]), [["failed", "check-failed"]]);
  const t = transcriber([]);
  const host = audioHost();
  const later = await rescueTranscripts({ repo: h.repo, transcriber: t, model: checker(["intelligible-english"]), fetch: host.fetchImpl });
  assert.deepEqual(later.items.map((i) => i.outcome), ["rescued"]);
  assert.equal(t.calls.length, 0, "no second transcription");
  assert.deepEqual(host.requests, [], "no second download");
  const record = (await read(h.repo, `${folderOf("ep1")}/article.json`)) as ArticleRecord;
  assert.equal(record.transcript.source, "rescue");
  assert.equal(record.transcript.content, SEGMENTS.map((x) => x.text).join("\n"));
  assert.deepEqual(record.transcript.rescue?.usage, { seconds: 12, costUsd: 0.0012 }, "the original transcription's usage is kept");
});

test("re-checks and failed downloads also count toward the run's item limit (review on #979)", async () => {
  const items = ["a", "b", "c", "d"].map((item) => ({ item, ...garbled(item) }));
  const h = await harness(items);
  const down = (async () => new Response(null, { status: 500 })) as unknown as typeof fetch;
  const r = await rescueTranscripts({ repo: h.repo, transcriber: transcriber([]), model: checker([]), fetch: down });
  assert.deepEqual(r.items.map((i) => i.outcome), ["error", "error", "error", "deferred"]);
  assert.equal(r.totals.attempted, 3);
});
