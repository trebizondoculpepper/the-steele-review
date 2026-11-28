import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { GitRepository } from "../src/common/git/index.js";
import { ModelError, type ChatModel, type ChatRequest } from "../src/common/model/openrouter.js";
import { SUMMARIES_DECLARATION, summariseSource, unfinishedSummaries, type SourceSummary, type SummaryInputs } from "../src/summaries/summarise.js";
import { createSummariseNewContentStep } from "../src/mastra/steps/summarise-new-content.js";
import { createExtractNewContentStep } from "../src/mastra/steps/extract-new-content.js";

const pinned = readFileSync(fileURLToPath(new URL("./fixtures/themes/pinned-article.json", import.meta.url)), "utf8");
const PATH = "raw_content/substack/fixturepub/pinned-episode/article.json";
/** Valid empty extractions: summaries tested on their own. */
const NONE: SummaryInputs = {
  claims: { status: "available", operation: "claims-op", outcome: "none-valid", paths: [] },
  themes: { status: "available", operation: "themes-op", outcome: "none-valid", paths: [] },
};
const SUMMARY = { summary: "The speaker says public consultation on new standards is too short and claims that patent filings reveal plans before they are announced." };

function scripted(replies: Array<string | Error>): ChatModel & { calls: ChatRequest[] } {
  const calls: ChatRequest[] = [];
  return {
    calls,
    async complete(request) {
      calls.push(request);
      const next = replies.shift();
      if (next === undefined) throw new Error("unexpected model call");
      if (next instanceof Error) throw next;
      return { model: request.model, raw: next, provider: "fake", finishReason: "stop", usage: { promptTokens: 300, completionTokens: 60, costUsd: 0.00005 } };
    },
  };
}

async function harness(article = pinned, path = PATH) {
  const root = mkdtempSync(join(tmpdir(), "summaries-"));
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", root]);
  const repo = new GitRepository(root);
  const { commit } = await repo.commit({ parent: null, writes: [{ path, content: article }], message: "pinned source" });
  return { repo, ref: { path, commit: commit! } };
}

test("a usable transcript is summarised as a transcript, linked to the original URL and exact version", async () => {
  const h = await harness();
  const model = scripted([JSON.stringify(SUMMARY)]);
  const r = await summariseSource(h.ref, { repo: h.repo, inputs: NONE, model });
  assert.equal(r.outcome, "proposed");
  assert.match(model.calls[0]!.user, /Text type: transcript/);
  const saved = JSON.parse((await h.repo.readText("main", r.summary!.path))!.text) as SourceSummary;
  assert.equal(saved.summary, SUMMARY.summary);
  assert.equal(saved.url, "https://fixturepub.example.org/p/pinned-episode?utm_source=rss");
  assert.equal(saved.source.textType, "transcript");
  assert.equal(saved.source.commit, h.ref.commit);
  assert.equal(saved.source.blob, (await h.repo.readFile(h.ref.commit, PATH))!.blob);
  assert.match(saved.prompt, /^source-summary-v2@sha256:[0-9a-f]{64}$/);
  assert.deepEqual(r.usage, { promptTokens: 300, completionTokens: 60, costUsd: 0.00005 });
  assert.ok(r.timings.modelMs !== null);
});

test("a recording without a usable transcript is summarised from its description, and says so", async () => {
  const rec = JSON.parse(pinned);
  rec.transcript = { ...rec.transcript, status: "unusable" };
  rec.analysis = { use: "skip", reason: "transcript-garbled" };
  const h = await harness(JSON.stringify(rec));
  const model = scripted([JSON.stringify({ summary: "The description of this recording says it is the show notes for the pinned episode." })]);
  const r = await summariseSource(h.ref, { repo: h.repo, inputs: NONE, model });
  assert.equal(r.outcome, "proposed");
  assert.match(model.calls[0]!.user, /Text type: description/);
  const saved = JSON.parse((await h.repo.readText("main", r.summary!.path))!.text) as SourceSummary;
  assert.equal(saved.source.textType, "description");
});

test("unavailable input is recorded explicitly without a model call", async () => {
  const rec = JSON.parse(pinned);
  rec.transcript = { ...rec.transcript, status: "missing", content: null };
  rec.text = { role: "description", content: "" };
  const h = await harness(JSON.stringify(rec));
  const model = scripted([]);
  const r = await summariseSource(h.ref, { repo: h.repo, inputs: NONE, model });
  assert.equal(r.outcome, "skipped");
  assert.equal(r.reason, "no-usable-text: missing");
  assert.equal(model.calls.length, 0);
});

test("replay reuses the summary; a changed source version gets its own; a model failure is recorded then recovered", async () => {
  const h = await harness();
  const failed = await summariseSource(h.ref, { repo: h.repo, inputs: NONE, model: scripted([new ModelError("provider-error", "500")]) });
  assert.equal(failed.outcome, "model-failed");
  const first = await summariseSource(h.ref, { repo: h.repo, inputs: NONE, model: scripted([JSON.stringify(SUMMARY)]) });
  assert.equal(first.outcome, "proposed");
  const model = scripted([]);
  const replay = await summariseSource(h.ref, { repo: h.repo, inputs: NONE, model });
  assert.equal(model.calls.length, 0);
  assert.equal(replay.reused, true);
  assert.deepEqual(replay.summary, first.summary);

  const changed = JSON.parse(pinned);
  changed.title = "A revised episode";
  const { commit } = await h.repo.commit({ writes: [{ path: PATH, content: JSON.stringify(changed) }], message: "new version" });
  const second = await summariseSource({ path: PATH, commit: commit! }, { repo: h.repo, inputs: NONE, model: scripted([JSON.stringify(SUMMARY)]) });
  assert.notEqual(second.operation, first.operation);
  assert.notEqual(second.summary!.summaryId, first.summary!.summaryId);
});

const THEMES = {
  themes: [
    { title: "Consultation periods", description: "The speaker says public consultation is too short.", evidence: ["public consultation on new standards is too short for ordinary people to respond"] },
  ],
};
const CLAIMS = {
  claims: [{ quote: "He also says that patent filings reveal plans long before any announcement is made.", claim: "The speaker says patent filings reveal plans early." }],
};

type Reply = string | Error;
/** A fake model routed by prompt: claims, themes and summary each take their own scripted replies. */
function routed(script: { claims?: Reply[]; themes?: Reply[]; summary?: Reply[] }) {
  const calls: Array<{ kind: string; request: ChatRequest }> = [];
  const model: ChatModel = {
    async complete(request) {
      const kind = /extract the specific claims/.test(request.system) ? "claims" : /propose the main themes/.test(request.system) ? "themes" : "summary";
      calls.push({ kind, request });
      const next = (script[kind as keyof typeof script] ?? []).shift();
      if (next === undefined) throw new Error(`unexpected ${kind} model call`);
      if (next instanceof Error) throw next;
      return { model: request.model, raw: next, provider: "fake", finishReason: "stop", usage: { promptTokens: 300, completionTokens: 60, costUsd: 0.0001 } };
    },
  };
  return { model, calls };
}

type ChainOut = {
  extractions: Array<{ itemId: string; retried?: boolean; claims: { outcome: string; operation?: string; paths: string[] }; themes: { outcome: string; operation?: string; paths: string[] } }>;
  summaries: Array<{ itemId: string; outcome: string; reused?: boolean; retried?: boolean; path?: string; warnings?: string[]; inputs?: { claims: string; themes: string } }>;
};

/** Runs the extraction and summary steps as the workflow chains them. */
async function chain(repo: GitRepository, model: ChatModel, fetched: unknown[]): Promise<ChainOut> {
  const input = { poll: { ok: true, commit: null, sources: [], committed: [] }, fetched };
  const extract = createExtractNewContentStep(() => ({ claims: { repo, model }, themes: { repo, model } }));
  const summarise = createSummariseNewContentStep(() => ({ repo, model }));
  const extracted = await (extract.execute as (a: unknown) => Promise<unknown>)({ inputData: input });
  return (summarise.execute as (a: unknown) => Promise<ChainOut>)({ inputData: extracted });
}

const captured = (commit: string) => [{ sourceId: "fixturepub", itemId: "pinned-episode", status: "captured" as const, path: PATH, commit }];

test("after capture, claims and themes are extracted from the same revision and the summary uses them (#972)", async () => {
  const { parseDeclaration } = await import("../src/collections/declaration.js");
  assert.equal(parseDeclaration("summaries", JSON.stringify(SUMMARIES_DECLARATION)).mappingVersion, 2);
  const h = await harness();
  const { model, calls } = routed({ claims: [JSON.stringify(CLAIMS)], themes: [JSON.stringify(THEMES)], summary: [JSON.stringify(SUMMARY)] });
  const out = await chain(h.repo, model, [
    ...captured(h.ref.commit),
    { sourceId: "fixturepub", itemId: "failed-item", status: "failed" as const, error: "post-not-found" },
  ]);
  assert.deepEqual(calls.map((c) => c.kind).sort(), ["claims", "summary", "themes"]);
  assert.equal(calls.at(-1)!.kind, "summary", "the summary runs after both extractors");
  const user = calls.at(-1)!.request.user;
  assert.match(user, /Consultation periods/);
  assert.match(user, /patent filings reveal plans long before/);

  const [e] = out.extractions;
  assert.equal(out.extractions.length, 1, "only captured items");
  assert.equal(e!.claims.outcome, "proposed");
  assert.equal(e!.themes.outcome, "proposed");
  const s = out.summaries[0]!;
  assert.equal(s.outcome, "proposed");
  assert.deepEqual(s.inputs, { claims: e!.claims.operation, themes: e!.themes.operation });
  const saved = JSON.parse((await h.repo.readText("main", s.path!))!.text) as SourceSummary;
  assert.equal(saved.source.commit, h.ref.commit);
  assert.equal(saved.inputs.claims.operation, e!.claims.operation);
  assert.deepEqual(saved.inputs.claims.ids, e!.claims.paths.map((p) => p.split("/").at(-1)!.replace(/\.json$/, "")));
  assert.equal(saved.inputs.themes.status, "available");

  const replay = routed({});
  const again = await chain(h.repo, replay.model, captured(h.ref.commit));
  assert.equal(replay.calls.length, 0, "replay reuses claims, themes and summary");
  assert.equal(again.summaries[0]!.reused, true);
  assert.equal(again.summaries[0]!.path, s.path);
});

test("a failed extractor keeps the other's output; the partial summary refreshes once the missing output exists (#972)", async () => {
  const h = await harness();
  const first = routed({ claims: [JSON.stringify(CLAIMS)], themes: [new ModelError("provider-error", "500")], summary: [JSON.stringify(SUMMARY)] });
  const out = await chain(h.repo, first.model, captured(h.ref.commit));
  assert.equal(out.extractions[0]!.claims.outcome, "proposed");
  assert.equal(out.extractions[0]!.themes.outcome, "model-failed");
  const partial = out.summaries[0]!;
  assert.equal(partial.outcome, "proposed");
  assert.ok(partial.warnings?.includes("input-missing:themes"));
  assert.equal(partial.inputs!.themes, "missing");
  assert.match(first.calls.at(-1)!.request.user, /<themes>\n\(unavailable: extraction failed\)/);
  const savedPartial = JSON.parse((await h.repo.readText("main", partial.path!))!.text) as SourceSummary;
  assert.equal(savedPartial.inputs.themes.status, "missing");
  assert.equal(savedPartial.inputs.claims.status, "available");

  // A later run with nothing new captured retries the failed extractor, then refreshes the summary.
  const later = routed({ themes: [JSON.stringify(THEMES)], summary: [JSON.stringify(SUMMARY)] });
  const next = await chain(h.repo, later.model, []);
  assert.deepEqual(later.calls.map((c) => c.kind), ["themes", "summary"], "claims are reused, not re-extracted");
  assert.equal(next.extractions[0]!.retried, true);
  const fresh = next.summaries[0]!;
  assert.equal(fresh.reused, false);
  assert.notEqual(fresh.path, partial.path, "a stale partial summary is not returned");
  assert.equal(fresh.warnings, undefined);
  assert.deepEqual(await unfinishedSummaries(h.repo), []);
});

test("a valid empty extraction is available input, not a failure (#972)", async () => {
  const h = await harness();
  const { model, calls } = routed({ claims: [JSON.stringify({ claims: [] })], themes: [JSON.stringify(THEMES)], summary: [JSON.stringify(SUMMARY)] });
  const out = await chain(h.repo, model, captured(h.ref.commit));
  assert.equal(out.extractions[0]!.claims.outcome, "none-valid");
  assert.equal(out.summaries[0]!.warnings, undefined);
  assert.match(calls.at(-1)!.request.user, /<claims>\n\(none found\)/);
  assert.deepEqual(await unfinishedSummaries(h.repo), []);
});

test("an extractor out of attempts is a settled missing input: the partial summary is not retried forever (#972)", async () => {
  const h = await harness();
  const fail = () => new ModelError("provider-error", "500");
  const first = routed({ claims: [JSON.stringify(CLAIMS)], themes: [fail()], summary: [JSON.stringify(SUMMARY)] });
  await chain(h.repo, first.model, captured(h.ref.commit));
  await chain(h.repo, routed({ themes: [fail()], summary: [JSON.stringify(SUMMARY)] }).model, []);
  await chain(h.repo, routed({ themes: [fail()], summary: [JSON.stringify(SUMMARY)] }).model, []);
  assert.deepEqual(await unfinishedSummaries(h.repo), []);
  const idle = routed({});
  assert.deepEqual((await chain(h.repo, idle.model, [])).summaries, []);
  assert.equal(idle.calls.length, 0);
});

test("a technical extraction error is reported as missing input, and the summary step continues (#972)", async () => {
  const h = await harness();
  const { model } = routed({ summary: [JSON.stringify(SUMMARY)] });
  const extract = createExtractNewContentStep(() => ({ claims: { repo: h.repo, model }, themes: { repo: h.repo, model } }));
  const input = { poll: { ok: true, commit: null, sources: [], committed: [] }, fetched: [{ sourceId: "fixturepub", itemId: "gone", status: "captured" as const, path: "raw_content/substack/fixturepub/gone/article.json", commit: h.ref.commit }] };
  const out = (await (extract.execute as unknown as (a: unknown) => Promise<ChainOut>)({ inputData: input }));
  assert.equal(out.extractions[0]!.claims.outcome, "error");
  assert.equal(out.extractions[0]!.themes.outcome, "error");
  const summarised = await (createSummariseNewContentStep(() => ({ repo: h.repo, model })).execute as (a: unknown) => Promise<ChainOut>)({ inputData: out });
  assert.equal(summarised.summaries[0]!.outcome, "error");
  assert.deepEqual(summarised.summaries[0]!.inputs, { claims: "missing", themes: "missing" });
});

test("a version whose summary reservation never committed is still found and summarised later (review on #968)", async () => {
  const h = await harness();
  const commit = h.repo.commit.bind(h.repo);
  // Extractions complete; the summary's reservation commit fails.
  const first = routed({ claims: [JSON.stringify(CLAIMS)], themes: [JSON.stringify(THEMES)] });
  const extract = createExtractNewContentStep(() => ({ claims: { repo: h.repo, model: first.model }, themes: { repo: h.repo, model: first.model } }));
  const extracted = await (extract.execute as (a: unknown) => Promise<unknown>)({ inputData: { poll: { ok: true, commit: null, sources: [], committed: [] }, fetched: captured(h.ref.commit) } });
  h.repo.commit = async () => {
    throw new Error("storage unavailable");
  };
  const failed = await (createSummariseNewContentStep(() => ({ repo: h.repo, model: first.model })).execute as (a: unknown) => Promise<ChainOut>)({ inputData: extracted });
  assert.equal(failed.summaries[0]!.outcome, "error");
  h.repo.commit = commit;
  assert.equal((await unfinishedSummaries(h.repo)).length, 1);
  const later = await chain(h.repo, routed({ summary: [JSON.stringify(SUMMARY)] }).model, []);
  assert.deepEqual(later.summaries.map((s) => [s.outcome, s.retried]), [["proposed", true]]);
});

test("warnings such as source-truncated reach the workflow output (review on #968)", async () => {
  const rec = JSON.parse(pinned);
  rec.transcript.content = "Word ".repeat(16000);
  const h = await harness(JSON.stringify(rec));
  const { model } = routed({ claims: [JSON.stringify({ claims: [] })], themes: [JSON.stringify({ themes: [] })], summary: [JSON.stringify(SUMMARY)] });
  const out = await chain(h.repo, model, captured(h.ref.commit));
  assert.equal(out.summaries[0]!.outcome, "proposed");
  assert.ok(out.summaries[0]!.warnings?.includes("source-truncated"));
});

test("an existing version-1 summaries declaration is upgraded with the first new summary (review on #973)", async () => {
  const h = await harness();
  const v1 = { ...SUMMARIES_DECLARATION, mappingVersion: 1 };
  await h.repo.commit({ writes: [{ path: "summaries/collection.json", content: JSON.stringify(v1) }], message: "v1 declaration" });
  await summariseSource(h.ref, { repo: h.repo, inputs: NONE, model: scripted([JSON.stringify(SUMMARY)]) });
  const saved = JSON.parse((await h.repo.readText("main", "summaries/collection.json"))!.text);
  assert.equal(saved.mappingVersion, 2);
  assert.ok(saved.mapping.properties.inputs);
});

test("new summaries are labelled source-summary-v2; an existing v1 record with inputs is still reused unchanged (#977)", async () => {
  const h = await harness();
  const first = await summariseSource(h.ref, { repo: h.repo, inputs: NONE, model: scripted([JSON.stringify(SUMMARY)]) });
  const saved = JSON.parse((await h.repo.readText("main", first.summary!.path))!.text) as SourceSummary;
  assert.equal(saved.schema, "source-summary-v2");
  const { parseDeclaration } = await import("../src/collections/declaration.js");
  const mapping = parseDeclaration("summaries", JSON.stringify(SUMMARIES_DECLARATION)).mapping as { properties: Record<string, unknown> };
  assert.deepEqual(Object.keys(saved).filter((k) => !(k in mapping.properties)), [], "every field is in the existing mapping");

  // A record saved before the label correction: relabel it v1 in place, as on the live host.
  const v1 = { ...saved, schema: "source-summary-v1" };
  await h.repo.commit({ writes: [{ path: first.summary!.path, content: `${JSON.stringify(v1, null, 2)}\n` }], message: "legacy v1 label" });
  const model = scripted([]);
  const replay = await summariseSource(h.ref, { repo: h.repo, inputs: NONE, model });
  assert.equal(model.calls.length, 0, "no regeneration for the label");
  assert.equal(replay.reused, true);
  assert.equal(replay.summary!.text, SUMMARY.summary);
  assert.equal(JSON.parse((await h.repo.readText("main", first.summary!.path))!.text).schema, "source-summary-v1", "historical records are unchanged");
});
