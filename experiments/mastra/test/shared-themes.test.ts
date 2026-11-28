import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { GitRepository } from "../src/common/git/index.js";
import type { ChatModel } from "../src/common/model/openrouter.js";
import { proposeThemes } from "../src/themes/propose.js";
import { linkProposals, linkedProposals, themePath, THEMES_DECLARATION, type SharedTheme } from "../src/themes/shared.js";
import { parseDeclaration } from "../src/collections/declaration.js";

const pinned = readFileSync(fileURLToPath(new URL("./fixtures/themes/pinned-article.json", import.meta.url)), "utf8");
const A = "raw_content/substack/fixturepub/pinned-episode/article.json";
const B = "raw_content/substack/otherpub/second-episode/article.json";

const REPLY = JSON.stringify({
  themes: [
    { title: "Consultation periods", description: "Consultation is too short.", evidence: ["public consultation on new standards is too short for ordinary people to respond"] },
    { title: "Patent filings as early signals", description: "Patents reveal plans early.", evidence: ["patent filings reveal plans long before any announcement is made"] },
  ],
});

const model: ChatModel = {
  async complete(request) {
    return { model: request.model, raw: REPLY, provider: "fake", finishReason: "stop", usage: { promptTokens: 1, completionTokens: 1, costUsd: 0 } };
  },
};

async function twoSources() {
  const root = mkdtempSync(join(tmpdir(), "shared-themes-"));
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", root]);
  const repo = new GitRepository(root);
  const second = pinned.replace(/A pinned episode for fixtures|"title":\s*"[^"]*"/, '"title": "Second source"');
  const { commit } = await repo.commit({ parent: null, writes: [{ path: A, content: pinned }, { path: B, content: second }], message: "two sources" });
  const a = await proposeThemes({ path: A, commit: commit! }, { repo, model });
  const b = await proposeThemes({ path: B, commit: commit! }, { repo, model });
  return { repo, a, b };
}

test("proposals are source-derived records in theme-proposals, separate from shared themes", async () => {
  const { repo, a } = await twoSources();
  assert.ok(a.themes.every((t) => t.path.startsWith("theme-proposals/substack/fixturepub/pinned-episode/")));
  const head = (await repo.resolve("main"))!;
  assert.deepEqual(await repo.listDirectories(head, "themes").catch(() => []), [], "no shared theme exists until one is linked");
  assert.equal((await linkedProposals(repo, head)).size, 0, "proposals start unmapped");
});

test("reviewed proposals from two sources link to one shared theme with a source-independent ID", async () => {
  const { repo, a, b } = await twoSources();
  const pa = a.themes.find((t) => t.title === "Consultation periods")!.path;
  const pb = b.themes.find((t) => t.title === "Consultation periods")!.path;
  assert.notEqual(pa, pb);
  const first = await linkProposals({ title: "Short public consultation", description: "Sources say consultation windows are too short.", proposals: [pa] }, { repo, newId: () => "0123456789abcdef" });
  assert.equal(first.outcome, "linked");
  const second = await linkProposals({ themeId: "0123456789abcdef", proposals: [pb, pa] }, { repo });
  assert.equal(second.outcome, "linked");
  if (second.outcome !== "linked") return;
  assert.deepEqual(second.added, [pb]);
  assert.deepEqual(second.alreadyLinked, [pa]);
  const theme = JSON.parse((await repo.readText("main", themePath("0123456789abcdef")))!.text) as SharedTheme;
  assert.equal(theme.schema, "theme-v1");
  assert.deepEqual(theme.proposals.map((p) => p.sourceId).sort(), ["fixturepub", "otherpub"]);
  assert.ok(theme.proposals.every((p) => /^[0-9a-f]{40}/.test(p.commit) && p.blob && p.operation));
  const declaration = parseDeclaration("themes", (await repo.readText("main", "themes/collection.json"))!.text);
  assert.equal(declaration.mappingVersion, THEMES_DECLARATION.mappingVersion);
  // The other proposal stays unmapped.
  const linked = await linkedProposals(repo, (await repo.resolve("main"))!);
  assert.equal(linked.size, 2);
});

test("linking refuses invalid, missing or already-linked proposals and never merges by title", async () => {
  const { repo, a, b } = await twoSources();
  const pa = a.themes[0]!.path;
  assert.deepEqual(await linkProposals({ title: "T", description: "D", proposals: ["themes/x.json"] }, { repo }).then((r) => r.outcome === "rejected" && r.reason), "invalid-proposal-path");
  assert.equal((await linkProposals({ title: "T", description: "D", proposals: [pa.replace(/[0-9a-f]{16}\.json$/, "ffffffffffffffff.json")] }, { repo })).outcome, "rejected");
  assert.equal((await linkProposals({ proposals: [pa] }, { repo })).outcome, "rejected", "a new theme needs wording");
  assert.equal((await linkProposals({ themeId: "aaaaaaaaaaaaaaaa", proposals: [pa] }, { repo })).outcome, "rejected", "unknown theme");
  await linkProposals({ title: "One", description: "First.", proposals: [pa] }, { repo, newId: () => "1111111111111111" });
  const again = await linkProposals({ title: "Two", description: "Second.", proposals: [pa] }, { repo, newId: () => "2222222222222222" });
  assert.equal(again.outcome === "rejected" && again.reason, "linked-to-another-theme");
  // Same title in source B is not linked automatically.
  const linked = await linkedProposals(repo, (await repo.resolve("main"))!);
  assert.ok(!linked.has(b.themes[0]!.path));
});

test("linking refuses while legacy per-source records remain under themes/", async () => {
  const { repo, a } = await twoSources();
  await repo.commit({ writes: [{ path: "themes/substack/x/y/op/abcdefabcdefabcd.json", content: "{}" }], message: "legacy" });
  const r = await linkProposals({ title: "T", description: "D", proposals: [a.themes[0]!.path] }, { repo });
  assert.equal(r.outcome === "rejected" && r.reason, "legacy-theme-records-present");
});
