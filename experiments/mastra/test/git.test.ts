import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { executableGitRunner, GitError, GitRepository, sanitisedGitEnvironment, type GitRunner } from "../src/common/git/index.js";

function repo(bare = false) {
  const root = mkdtempSync(join(tmpdir(), "git-service-"));
  const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main", ...(bare ? ["--bare"] : []));
  return { root, git, repo: new GitRepository(root) };
}

async function gitError(work: Promise<unknown>): Promise<GitError> {
  try {
    await work;
  } catch (error) {
    assert.ok(error instanceof GitError, `expected GitError, got ${String(error)}`);
    return error;
  }
  assert.fail("expected a GitError");
}

test("commits records without a working tree, and reads them back at the exact revision", async () => {
  const { repo: r, git } = repo(true);
  assert.equal(await r.resolve("main"), null, "an unborn branch resolves to nothing");

  const first = await r.commit({
    parent: null,
    writes: [
      { path: "feeds/saveusnow/a.json", content: '{"title":"A"}' },
      { path: "feeds/saveusnow/b.json", content: '{"title":"B"}' },
      { path: "research/collection.json", content: "{}" },
    ],
    message: "First poll",
  });
  assert.equal(first.changed, true);
  assert.equal(await r.resolve("main"), first.commit);
  assert.equal(git("log", "--format=%an <%ae>|%s", "main"), "steele-review <steele-review@invalid>|First poll");

  const second = await r.commit({ writes: [{ path: "feeds/saveusnow/a.json", content: '{"title":"A2"}' }], deletes: ["feeds/saveusnow/b.json"], message: "Second poll" });
  assert.equal(second.changed, true);

  assert.deepEqual(await r.listDirectories(second.commit!), ["feeds", "research"]);
  assert.deepEqual(await r.listDirectories(second.commit!, "feeds"), ["saveusnow"]);
  assert.deepEqual((await r.listFiles(first.commit!, "feeds")).map((e) => e.path), ["feeds/saveusnow/a.json", "feeds/saveusnow/b.json"]);
  assert.deepEqual((await r.listFiles(second.commit!)).map((e) => e.path), ["feeds/saveusnow/a.json", "research/collection.json"]);
  assert.equal((await r.readText(first.commit!, "feeds/saveusnow/a.json"))!.text, '{"title":"A"}');
  assert.equal((await r.readText(second.commit!, "feeds/saveusnow/a.json"))!.text, '{"title":"A2"}');
  assert.equal(await r.readFile(second.commit!, "feeds/saveusnow/b.json"), null, "absence is a result");
  assert.equal(await r.readFile(second.commit!, "feeds"), null, "a directory is not a file");
  const read = await r.readFile(first.commit!, "feeds/saveusnow/a.json");
  assert.equal(read!.blob, git("rev-parse", `${first.commit}:feeds/saveusnow/a.json`));

  assert.deepEqual(await r.compare(first.commit!, second.commit!), [
    { path: "feeds/saveusnow/a.json", change: "modified" },
    { path: "feeds/saveusnow/b.json", change: "deleted" },
  ]);
  assert.deepEqual(await r.compare(first.commit!, second.commit!, "research"), []);
  assert.equal(await r.isAncestor(first.commit!, second.commit!), true);
  assert.equal(await r.isAncestor(second.commit!, first.commit!), false);
  assert.equal(await r.isAncestor("0".repeat(40), second.commit!), false, "an unknown commit is not an ancestor");
});

test("repeating identical content makes no commit", async () => {
  const { repo: r, git } = repo(true);
  const first = await r.commit({ parent: null, writes: [{ path: "feeds/a.json", content: "x" }], message: "one" });
  const again = await r.commit({ writes: [{ path: "feeds/a.json", content: "x" }], message: "again" });
  assert.deepEqual(again, { commit: first.commit, changed: false });
  assert.equal(git("rev-list", "--count", "main"), "1");
});

test("a commit on a stale parent is a conflict and never loses the other writer's commit", async () => {
  const { repo: r } = repo(true);
  const base = await r.commit({ parent: null, writes: [{ path: "a.json", content: "1" }], message: "base" });
  const winner = await r.commit({ parent: base.commit, writes: [{ path: "b.json", content: "2" }], message: "winner" });
  const lost = await gitError(r.commit({ parent: base.commit, writes: [{ path: "c.json", content: "3" }], message: "loser" }));
  assert.equal(lost.code, "conflict");
  assert.equal(await r.resolve("main"), winner.commit);
  const fresh = await gitError(r.commit({ parent: null, writes: [{ path: "d.json", content: "4" }], message: "pretends empty" }));
  assert.equal(fresh.code, "conflict");
});

test("works on a non-bare repository and leaves its working tree alone", async () => {
  const { root, repo: r, git } = repo();
  mkdirSync(join(root, "feeds"));
  writeFileSync(join(root, "feeds", "draft.json"), "uncommitted");
  const result = await r.commit({ parent: null, writes: [{ path: "feeds/a.json", content: "{}" }], message: "add" });
  const { readFileSync, existsSync } = await import("node:fs");
  assert.equal(readFileSync(join(root, "feeds", "draft.json"), "utf8"), "uncommitted", "an uncommitted file is untouched");
  assert.equal(existsSync(join(root, "feeds", "a.json")), false, "the commit is not checked out into the working tree");
  assert.equal(git("rev-parse", "main"), result.commit);
  assert.deepEqual((await r.listFiles(result.commit!)).map((e) => e.path), ["feeds/a.json"], "uncommitted files are invisible");
});

test("paths and revisions that could escape the repository or act as options are refused", async () => {
  const { repo: r } = repo(true);
  for (const path of ["../x", "/etc/passwd", "a/../b", ".git/config", "a/.GIT/x", "a//b", "a\\b", "", "./a"])
    assert.equal((await gitError(r.commit({ parent: null, writes: [{ path, content: "" }], message: "m" }))).code, "invalid-path", path);
  assert.equal((await gitError(r.commit({ parent: null, writes: [{ path: "a", content: "" }], deletes: ["a"], message: "m" }))).code, "invalid-path");
  assert.equal((await gitError(r.commit({ branch: "-x", parent: null, message: "m" }))).code, "invalid-path");
  assert.equal((await gitError(r.readFile("--output=/tmp/x", "a"))).code, "invalid-path");
  assert.equal((await gitError(r.compare("HEAD", "main:a"))).code, "invalid-path");
});

test("a missing directory or a plain directory is not-a-repository, without the path in the message", async () => {
  const missing = join(tmpdir(), `no-such-repository-${process.pid}`);
  for (const root of [missing, mkdtempSync(join(tmpdir(), "plain-"))]) {
    const error = await gitError(new GitRepository(root).resolve());
    assert.equal(error.code, "not-a-repository");
    assert.doesNotMatch(error.message, /no-such-repository|plain-/);
  }
});

test("inherited Git location variables cannot redirect a call to another repository", async () => {
  const a = repo(true);
  const b = repo(true);
  await a.repo.commit({ parent: null, writes: [{ path: "a.json", content: "a" }], message: "a" });
  const saved = process.env.GIT_DIR;
  process.env.GIT_DIR = a.root;
  try {
    assert.equal(await b.repo.resolve("main"), null, "B is still read, not the repository GIT_DIR names");
  } finally {
    if (saved === undefined) delete process.env.GIT_DIR;
    else process.env.GIT_DIR = saved;
  }
  const env = sanitisedGitEnvironment({ GIT_DIR: "/x", GIT_INDEX_FILE: "/y", GIT_CONFIG_KEY_0: "k", GIT_CONFIG_VALUE_0: "v", PATH: "/bin" });
  assert.deepEqual(Object.keys(env).sort(), ["GIT_CONFIG_NOSYSTEM", "GIT_TERMINAL_PROMPT", "LC_ALL", "PATH"]);
});

test("cancellation and timeouts are reported as such", async () => {
  const { root } = repo(true);
  const controller = new AbortController();
  controller.abort();
  assert.equal((await gitError(new GitRepository(root).resolve("main", controller.signal))).code, "cancelled");
  // A stand-in executable that ignores Git's arguments and keeps running.
  const fixture = join(mkdtempSync(join(tmpdir(), "slow-git-")), "slow-git");
  writeFileSync(fixture, "#!/bin/sh\nexec sleep 30\n", { mode: 0o755 });
  const slow = executableGitRunner({ timeoutMs: 300, binary: fixture });
  assert.equal((await gitError(new GitRepository(root, { runner: slow }).check())).code, "timeout");
});

test("callers depend only on typed operations: an injected runner sees every Git invocation", async () => {
  const { root } = repo(true);
  const seen: string[] = [];
  const real = executableGitRunner();
  const observing: GitRunner = (r, args, options) => {
    seen.push(args[0]!);
    return real(r, args, options);
  };
  const r = new GitRepository(root, { runner: observing });
  await r.commit({ parent: null, writes: [{ path: "a.json", content: "{}" }], message: "m" });
  assert.deepEqual(seen, ["read-tree", "hash-object", "update-index", "write-tree", "commit-tree", "update-ref", "config"]);
});

test("a corrupt object is a technical failure, not absence (review on #950)", async () => {
  const { root, repo: r, git } = repo(true);
  const { commit } = await r.commit({ parent: null, writes: [{ path: "a.json", content: "{}" }], message: "m" });
  const { rmSync } = await import("node:fs");
  rmSync(join(root, "objects", commit!.slice(0, 2), commit!.slice(2)), { force: true });
  assert.equal(git("rev-parse", "main"), commit, "the ref still names the commit");
  assert.equal((await gitError(r.resolve("main"))).code, "failed");
  await gitError(r.isAncestor(commit!, "main"));
  assert.equal(await r.resolve("no-such-branch"), null, "an unknown name is still absence");
  assert.equal(await r.isAncestor("no-such-branch", "main").catch(() => "threw"), "threw", "a corrupt side still fails");
});

test("a no-op commit on a stale parent is a conflict (review on #950)", async () => {
  const { repo: r } = repo(true);
  const a = await r.commit({ parent: null, writes: [{ path: "a", content: "1" }], message: "A" });
  await r.commit({ writes: [{ path: "a", content: "2" }], message: "B" });
  assert.equal((await gitError(r.commit({ parent: a.commit, writes: [{ path: "a", content: "1" }], message: "stale" }))).code, "conflict");
});

test("an annotated tag of a non-commit names no commit (review on #951)", async () => {
  const { repo: r, git } = repo(true);
  const { commit } = await r.commit({ parent: null, writes: [{ path: "a.json", content: "{}" }], message: "m" });
  const blob = git("rev-parse", `${commit}:a.json`);
  execFileSync("git", ["-C", r.root, "-c", "user.name=t", "-c", "user.email=t@e", "tag", "-a", "-m", "blob tag", "blobtag", blob]);
  execFileSync("git", ["-C", r.root, "-c", "user.name=t", "-c", "user.email=t@e", "tag", "-a", "-m", "commit tag", "committag", commit!]);
  assert.equal(await r.resolve("blobtag"), null);
  assert.equal(await r.isAncestor("blobtag", "main"), false);
  assert.equal(await r.resolve("committag"), commit);
});

test("only src/common/git starts Git: application modules use its typed interface (#949)", async () => {
  const { readdirSync, readFileSync, statSync } = await import("node:fs");
  const { fileURLToPath } = await import("node:url");
  const src = fileURLToPath(new URL("../src/", import.meta.url));
  const offenders: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) walk(full);
      else if (name.endsWith(".ts") && !full.includes(join("src", "common", "git"))) {
        const text = readFileSync(full, "utf8");
        if (/node:child_process|["'](isomorphic-git|simple-git|nodegit)["']/.test(text)) offenders.push(full.slice(src.length));
      }
    }
  };
  walk(src);
  assert.deepEqual(offenders, []);
  const indexer = readFileSync(join(src, "collections", "reconcile.ts"), "utf8");
  assert.match(indexer, /from "\.\.\/common\/git\/index\.js"/, "the collection indexer imports the shared service");
});

test("materializes committed records; a local edit is preserved without blocking commits (#974, #980)", async () => {
  const { root, git, repo: repository } = repo();
  git("config", "receive.denyCurrentBranch", "updateInstead");
  await repository.commit({ writes: [{ path: "record.json", content: "one" }], message: "First record" });
  assert.equal(readFileSync(join(root, "record.json"), "utf8"), "one");
  assert.equal(git("status", "--porcelain"), "");

  writeFileSync(join(root, "record.json"), "local edit");
  const second = await repository.commit({ writes: [{ path: "record.json", content: "two" }], message: "Second record" });
  assert.equal(await repository.resolve("main"), second.commit, "the commit lands");
  assert.equal(readFileSync(join(root, "record.json"), "utf8"), "local edit", "the local edit is never overwritten");

  git("checkout", "--", "record.json"); // the edit is reverted (back to the index's version)
  await repository.commit({ writes: [{ path: "other.json", content: "x" }], message: "Third record" });
  assert.equal(readFileSync(join(root, "record.json"), "utf8"), "two", "the next commit catches the checkout up");
  assert.equal(readFileSync(join(root, "other.json"), "utf8"), "x");
  assert.equal(git("status", "--porcelain"), "");
});

test("in a materialized repository a lost race is still a conflict, never a lost commit (#974)", async () => {
  const { root, git, repo: repository } = repo();
  git("config", "receive.denyCurrentBranch", "updateInstead");
  const first = await repository.commit({ writes: [{ path: "a.json", content: "1" }], message: "first" });
  const second = await repository.commit({ parent: first.commit, writes: [{ path: "a.json", content: "2" }], message: "second" });
  const stale = await gitError(repository.commit({ parent: first.commit, writes: [{ path: "b.json", content: "x" }], message: "stale" }));
  assert.equal(stale.code, "conflict");
  assert.equal(await repository.resolve("main"), second.commit);
  assert.equal(readFileSync(join(root, "a.json"), "utf8"), "2");
});

test("in a materialized repository the reference-transaction hook still runs after each commit (#974)", async () => {
  const { root, git, repo: repository } = repo();
  git("config", "receive.denyCurrentBranch", "updateInstead");
  const marker = join(root, ".git", "hook-ran");
  writeFileSync(join(root, ".git", "hooks", "reference-transaction"), `#!/bin/sh\n[ "$1" = committed ] && cat >> "${marker}"\nexit 0\n`, { mode: 0o755 });
  const r = await repository.commit({ writes: [{ path: "a.json", content: "1" }], message: "first" });
  assert.match(readFileSync(marker, "utf8"), new RegExp(`${r.commit} refs/heads/main`));
  assert.equal(git("status", "--porcelain"), "", "the hook's own files stay out of the tree");
});

test("parallel commits to a materialized repository all land, and the checkout ends clean at the branch head (#980)", async () => {
  const { root, git, repo: repository } = repo();
  git("config", "receive.denyCurrentBranch", "updateInstead");
  await repository.commit({ writes: [{ path: "seed.json", content: "0" }], message: "seed" });
  // Each writer retries from the new head on a conflict, as the extraction engine does.
  const writer = async (n: number) => {
    for (;;) {
      const parent = await repository.resolve("main");
      try {
        return await repository.commit({ parent, writes: [{ path: `w/${n}.json`, content: String(n) }], message: `writer ${n}` });
      } catch (error) {
        if (!(error instanceof GitError && error.code === "conflict")) throw error;
      }
    }
  };
  await Promise.all(Array.from({ length: 8 }, (_, n) => writer(n)));
  assert.equal(git("status", "--porcelain"), "", "no race residue in the index or working tree");
  for (let n = 0; n < 8; n++) assert.equal(readFileSync(join(root, "w", `${n}.json`), "utf8"), String(n));
  assert.equal(git("rev-parse", "HEAD"), await repository.resolve("main"));
});

test("staged local changes are never discarded by a checkout sync (review on #981)", async () => {
  const { root, git, repo: repository } = repo();
  git("config", "receive.denyCurrentBranch", "updateInstead");
  await repository.commit({ writes: [{ path: "record.json", content: "one" }], message: "first" });
  writeFileSync(join(root, "record.json"), "staged edit");
  git("add", "record.json");
  const second = await repository.commit({ writes: [{ path: "other.json", content: "x" }], message: "second" });
  assert.equal(await repository.resolve("main"), second.commit, "the commit lands");
  assert.equal(readFileSync(join(root, "record.json"), "utf8"), "staged edit");
  assert.match(git("diff", "--cached", "--name-only"), /record\.json/, "the edit is still staged");
});
