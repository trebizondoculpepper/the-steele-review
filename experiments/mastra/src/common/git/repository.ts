import { randomUUID } from "node:crypto";
import { rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";

import { executableGitRunner, GitError, GitRunFailure, type GitRunner, type GitRunOptions } from "./runner.js";

/**
 * The common Git service (#949).
 *
 * Application modules ask a GitRepository for facts and changes; they never
 * build Git arguments or start Git themselves. Policy (what a collection is,
 * which records a poller writes) stays with the callers.
 *
 * Reads always address an exact revision, never the working tree, so callers
 * see committed content only. Absence is a result (null or an empty list);
 * technical failures are GitErrors with a category.
 *
 * Commits use Git plumbing, as the earlier GitArtifactStore did: blobs and a
 * temporary index build a tree from the parent commit, `commit-tree` makes the
 * commit, and a compare-and-swap `update-ref` moves the branch only if it is
 * still at the expected parent. Repositories configured for Git’s updateInstead
 * receive policy use a local push with the same expected parent so Git also
 * updates the checkout and protects uncommitted edits. A lost race is a
 * `conflict` (never a lost commit), and a change that leaves the tree as it was
 * makes no commit at all.
 *
 * The implementation wraps the installed Git executable rather than a Git
 * library: it is what the deployment already runs, it is exactly Git's own
 * behaviour, and the earlier store proved the plumbing approach.
 */

export interface TreeEntry {
  path: string;
  /** Git object ID of the content. */
  blob: string;
}

export interface FileAtRevision {
  content: Buffer;
  blob: string;
}

export interface PathChange {
  path: string;
  change: "added" | "modified" | "deleted";
}

export interface FileWrite {
  path: string;
  content: string | Buffer;
}

export interface CommitRequest {
  /** Branch to move, default `main`. */
  branch?: string;
  /**
   * The commit the branch must still point at, or null for a branch with no
   * commits yet. Omit to use the branch's current head (a read just before
   * committing; a concurrent writer still causes a `conflict`).
   */
  parent?: string | null;
  writes?: readonly FileWrite[];
  deletes?: readonly string[];
  message: string;
  author?: { name: string; email: string };
  signal?: AbortSignal;
}

export interface CommitResult {
  /** The new commit, or the unchanged head when nothing changed. */
  commit: string | null;
  /** False when the requested writes and deletes left the tree as it was. */
  changed: boolean;
}

const DEFAULT_AUTHOR = { name: "steele-review", email: "steele-review@invalid" };
const NO_COMMIT = "0".repeat(40);
const OBJECT_ID = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/;

/** A repository-relative path: plain segments, no `..`, no `.git`, no leading slash. */
export function assertRepositoryPath(path: string, operation = "path"): string {
  const segments = path.split("/");
  if (
    !path ||
    path.startsWith("/") ||
    path.includes("\\") ||
    path.includes("\0") ||
    posix.normalize(path) !== path ||
    segments.some((s) => s === "" || s === "." || s === ".." || s.toLowerCase() === ".git")
  )
    throw new GitError("invalid-path", operation);
  return path;
}

/** A revision argument: an object ID or a plain ref name, never an option. */
function assertRevision(revision: string, operation: string): string {
  if (!revision || revision.startsWith("-") || /[\s\0:^~?*[\\]|\.\./.test(revision) || revision.length > 200)
    throw new GitError("invalid-path", operation);
  return revision;
}

export class GitRepository {
  private readonly runner: GitRunner;

  constructor(
    readonly root: string,
    options: { runner?: GitRunner } = {},
  ) {
    this.runner = options.runner ?? executableGitRunner();
  }

  private async run(operation: string, args: readonly string[], options?: GitRunOptions): Promise<string> {
    return (await this.runBytes(operation, args, options)).toString("utf8");
  }

  private async runBytes(operation: string, args: readonly string[], options?: GitRunOptions): Promise<Buffer> {
    try {
      return (await this.runner(this.root, args, options)).stdout;
    } catch (error) {
      throw classify(operation, error);
    }
  }

  /** The object a ref points at, without peeling, or null when the ref does not exist. */
  async readRef(ref: string, signal?: AbortSignal): Promise<string | null> {
    await this.check(signal);
    try {
      return (await this.run("rev-parse", ["rev-parse", "--verify", "--quiet", "--end-of-options", assertRevision(ref, "rev-parse")], { signal })).trim() || null;
    } catch (error) {
      if (error instanceof GitError && error.code === "failed" && error.exitCode === 1) return null;
      throw error;
    }
  }

  /** A blob's UTF-8 text by object ID, or null when there is no such blob. */
  async readBlob(id: string, signal?: AbortSignal): Promise<string | null> {
    if (!OBJECT_ID.test(id)) throw new GitError("invalid-path", "cat-file");
    try {
      // -e exits 1, silently, only when the object does not exist.
      await this.run("cat-file", ["cat-file", "-e", id], { signal });
    } catch (error) {
      if (error instanceof GitError && error.code === "failed" && error.exitCode === 1) return null;
      throw error;
    }
    if ((await this.run("cat-file", ["cat-file", "-t", id], { signal })).trim() !== "blob") return null;
    return (await this.runBytes("cat-file", ["cat-file", "blob", id], { signal })).toString("utf8");
  }

  /** Store bytes as a blob and return its object ID. */
  async writeBlob(content: string | Buffer, signal?: AbortSignal): Promise<string> {
    return (await this.run("hash-object", ["hash-object", "-w", "--stdin"], { input: content, signal })).trim();
  }

  /**
   * Compare-and-swap a ref: point `ref` at `value` (or delete it when `value`
   * is null) only if it currently points at `expected` (or does not exist when
   * `expected` is null). Otherwise throws GitError("conflict").
   */
  async swapRef(ref: string, value: string | null, expected: string | null, signal?: AbortSignal): Promise<void> {
    if (!/^refs\/[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/.test(ref) || ref.includes("..") || ref.endsWith(".lock")) throw new GitError("invalid-path", "update-ref");
    for (const id of [value, expected]) if (id !== null && !OBJECT_ID.test(id)) throw new GitError("invalid-path", "update-ref");
    if (value === null && expected === null) throw new GitError("invalid-path", "update-ref");
    const args =
      value === null ? ["update-ref", "-d", ref, expected!] : ["update-ref", ref, value, expected ?? NO_COMMIT];
    try {
      await this.run("update-ref", args, { signal });
    } catch (error) {
      // A missing or different current value is a lost race, never damage.
      if (error instanceof GitError && error.code === "failed" && error.exitCode === 1) throw new GitError("conflict", "update-ref", 1);
      throw error;
    }
  }

  /** Absolute path of a file in the repository's Git directory, e.g. `hooks`. */
  async gitPath(name: string, signal?: AbortSignal): Promise<string> {
    const out = (await this.run("rev-parse", ["rev-parse", "--path-format=absolute", "--git-path", assertRepositoryPath(name, "rev-parse")], { signal })).trim();
    if (!out) throw new GitError("failed", "rev-parse");
    return out;
  }

  /** Confirms the root is a readable repository; throws GitError otherwise. */
  async check(signal?: AbortSignal): Promise<void> {
    await this.run("rev-parse", ["rev-parse", "--git-dir"], { signal });
  }

  /**
   * The commit a revision names, or null when it names nothing (an unknown ref,
   * an unborn branch, or a name for something other than a commit). A name
   * that points at a missing or corrupt object is a technical failure.
   */
  async resolve(revision = "HEAD", signal?: AbortSignal): Promise<string | null> {
    await this.check(signal);
    let id: string;
    try {
      // Without peeling, so a ref to a missing object still yields its ID here.
      id = (await this.run("rev-parse", ["rev-parse", "--verify", "--quiet", "--end-of-options", assertRevision(revision, "rev-parse")], { signal })).trim();
    } catch (error) {
      // --verify --quiet exits 1, silently, for a name that resolves to nothing.
      if (error instanceof GitError && error.code === "failed" && error.exitCode === 1) return null;
      throw error;
    }
    if (!id) return null;
    // A bare object ID that is not in the repository is simply unknown. A ref
    // (or an existing object) whose content cannot be read is damage, and
    // cat-file fails for it.
    if (OBJECT_ID.test(revision)) {
      try {
        await this.run("cat-file", ["cat-file", "-e", id], { signal });
      } catch (error) {
        if (error instanceof GitError && error.code === "failed" && error.exitCode === 1) return null;
        throw error;
      }
    }
    const type = (await this.run("cat-file", ["cat-file", "-t", id], { signal })).trim();
    if (type === "commit") return id;
    if (type !== "tag") return null;
    // An existing tag that does not lead to a commit (a tag of a tree or blob) names no commit.
    try {
      return (await this.run("rev-parse", ["rev-parse", "--verify", "--quiet", `${id}^{commit}`], { signal })).trim() || null;
    } catch (error) {
      if (error instanceof GitError && error.code === "failed" && error.exitCode === 1) return null;
      throw error;
    }
  }

  /** Whether `ancestor` is reachable from `descendant`; false when either is unknown. */
  async isAncestor(ancestor: string, descendant: string, signal?: AbortSignal): Promise<boolean> {
    // An unknown name is a result (false); resolving first keeps it apart from damage.
    const [a, d] = [await this.resolve(ancestor, signal), await this.resolve(descendant, signal)];
    if (!a || !d) return false;
    try {
      await this.run("merge-base", ["merge-base", "--is-ancestor", a, d], { signal });
      return true;
    } catch (error) {
      // Exit 1 means "not an ancestor"; anything else is a technical failure.
      if (error instanceof GitError && error.code === "failed" && error.exitCode === 1) return false;
      throw error;
    }
  }

  /** Immediate child directories of `directory` (default: the root) at a revision. */
  async listDirectories(revision: string, directory = "", signal?: AbortSignal): Promise<string[]> {
    const target = directory ? `${assertRepositoryPath(directory, "ls-tree")}/` : "";
    const out = await this.run("ls-tree", ["ls-tree", "-z", "-d", "--full-tree", assertRevision(revision, "ls-tree"), "--", ...(target ? [target] : [])], { signal });
    return out
      .split("\0")
      .filter(Boolean)
      .map((line) => line.slice(line.indexOf("\t") + 1))
      .map((path) => (target ? path.slice(target.length) : path));
  }

  /** Every file at a revision, optionally only under `directory`, with blob IDs. */
  async listFiles(revision: string, directory = "", signal?: AbortSignal): Promise<TreeEntry[]> {
    const scope = directory ? [`${assertRepositoryPath(directory, "ls-tree")}/`] : [];
    const out = await this.run("ls-tree", ["ls-tree", "-r", "-z", "--full-tree", assertRevision(revision, "ls-tree"), "--", ...scope], { signal });
    const entries: TreeEntry[] = [];
    for (const line of out.split("\0")) {
      if (!line) continue;
      const tab = line.indexOf("\t");
      const [, type, blob] = line.slice(0, tab).split(" ");
      if (type === "blob" && blob) entries.push({ path: line.slice(tab + 1), blob });
    }
    return entries;
  }

  /** A file's bytes and blob ID at a revision, or null when there is no file there. */
  async readFile(revision: string, path: string, signal?: AbortSignal): Promise<FileAtRevision | null> {
    const listing = await this.run("ls-tree", ["ls-tree", "-z", "--full-tree", assertRevision(revision, "ls-tree"), "--", assertRepositoryPath(path, "ls-tree")], { signal });
    const line = listing.split("\0").find(Boolean);
    if (!line) return null;
    const [, type, blob] = line.slice(0, line.indexOf("\t")).split(" ");
    if (type !== "blob" || !blob) return null;
    return { content: await this.runBytes("cat-file", ["cat-file", "blob", blob], { signal }), blob };
  }

  /** A file's UTF-8 text at a revision, or null. */
  async readText(revision: string, path: string, signal?: AbortSignal): Promise<{ text: string; blob: string } | null> {
    const file = await this.readFile(revision, path, signal);
    return file && { text: file.content.toString("utf8"), blob: file.blob };
  }

  /**
   * Files that differ between two revisions, optionally only under `directory`.
   * Renames are reported as a deletion and an addition.
   */
  async compare(from: string, to: string, directory = "", signal?: AbortSignal): Promise<PathChange[]> {
    const scope = directory ? [`${assertRepositoryPath(directory, "diff")}/`] : [];
    const out = await this.run("diff", ["diff-tree", "-r", "-z", "--no-renames", "--name-status", assertRevision(from, "diff"), assertRevision(to, "diff"), "--", ...scope], { signal });
    const parts = out.split("\0");
    const changes: PathChange[] = [];
    for (let i = 0; i + 1 < parts.length; i += 2) {
      const status = parts[i]!;
      if (!status) break;
      changes.push({ path: parts[i + 1]!, change: status.startsWith("D") ? "deleted" : status.startsWith("A") ? "added" : "modified" });
    }
    return changes;
  }

  /**
   * Bring the checkout up to date after a commit (#974, #980), for repositories
   * marked as materialized (`receive.denyCurrentBranch=updateInstead`) whose
   * checked-out branch is `ref`, and only from a committed state of the branch
 * (staged local changes are never moved). Under a repository lock, a two-tree
   * `read-tree -m -u` moves the index and working tree from the index's tree to
   * the branch's tree. Git refuses that move if it would overwrite a local edit,
   * and it leaves untracked files alone. It is idempotent: a sync that was
   * skipped, refused or interrupted is caught up by the next commit. The commit
   * itself has already landed and is never undone by a failed sync.
   */
  private async materialize(ref: string, signal?: AbortSignal): Promise<void> {
    const marker = (await this.run("config", ["config", "--local", "--default", "refuse", "--get", "receive.denyCurrentBranch"], { signal })).trim();
    if (marker !== "updateInstead") return;
    let head: string;
    try {
      head = (await this.run("symbolic-ref", ["symbolic-ref", "-q", "HEAD"], { signal })).trim();
    } catch {
      return; // A detached checkout is never moved.
    }
    if (head !== ref) return;
    await withRepositoryLock(this.root, async () => {
      try {
        const from = (await this.run("write-tree", ["write-tree"], { signal })).trim();
        const to = (await this.run("rev-parse", ["rev-parse", `${ref}^{tree}`], { signal })).trim();
        if (from === to) return;
        // Only move a checkout that sits at a committed state of the branch: an
        // index with staged local changes matches no commit, and is left alone so
        // the staged edits are never taken as the baseline and discarded (#981).
        const recent = (await this.run("log", ["log", "--format=%T", "-n", "200", ref], { signal })).split("\n");
        const empty = (await this.run("hash-object", ["hash-object", "-t", "tree", "--stdin"], { input: "", signal })).trim();
        if (from !== empty && !recent.includes(from)) return;
        await this.run("read-tree", ["read-tree", "-m", "-u", from, to], { signal });
      } catch {
        // Local edits (or an unmerged index) block the sync, never the commit.
      }
    });
  }

  /** Commit writes and deletes as one commit on a branch, without a working tree. */
  async commit(request: CommitRequest): Promise<CommitResult> {
    const branch = request.branch ?? "main";
    if (!BRANCH.test(branch) || branch.includes("..") || branch.endsWith(".lock")) throw new GitError("invalid-path", "commit");
    const writes = request.writes ?? [];
    const deletes = request.deletes ?? [];
    const seen = new Set<string>();
    for (const path of [...writes.map((w) => w.path), ...deletes]) {
      assertRepositoryPath(path, "commit");
      if (seen.has(path)) throw new GitError("invalid-path", "commit");
      seen.add(path);
    }
    const signal = request.signal;
    const ref = `refs/heads/${branch}`;
    const parent = request.parent === undefined ? await this.resolve(ref, signal) : request.parent;
    if (parent !== null && !OBJECT_ID.test(parent)) throw new GitError("invalid-path", "commit");

    const index = join(tmpdir(), `steele-git-index-${randomUUID()}`);
    const env = { GIT_INDEX_FILE: index };
    try {
      await this.run("read-tree", parent ? ["read-tree", parent] : ["read-tree", "--empty"], { env, signal });
      for (const write of writes) {
        const blob = (await this.run("hash-object", ["hash-object", "-w", "--stdin"], { input: write.content, signal })).trim();
        await this.run("update-index", ["update-index", "--add", "--cacheinfo", `100644,${blob},${write.path}`], { env, signal });
      }
      // `--index-info` with mode 0 removes entries without needing a work tree (bare repositories).
      if (deletes.length)
        await this.run("update-index", ["update-index", "-z", "--index-info"], {
          env,
          signal,
          input: deletes.map((path) => `0 ${NO_COMMIT}\t${path}\0`).join(""),
        });
      const tree = (await this.run("write-tree", ["write-tree"], { env, signal })).trim();
      if (parent) {
        const parentTree = (await this.run("rev-parse", ["rev-parse", `${parent}^{tree}`], { signal })).trim();
        // Repeating identical content makes no commit, so a repeated poll creates
        // no duplicate history; but only if the branch is still at the expected
        // parent, otherwise the caller's view is stale.
        if (parentTree === tree) {
          if ((await this.resolve(ref, signal)) !== parent) throw new GitError("conflict", "commit");
          return { commit: parent, changed: false };
        }
      }
      const author = request.author ?? DEFAULT_AUTHOR;
      const identity = {
        GIT_AUTHOR_NAME: author.name,
        GIT_AUTHOR_EMAIL: author.email,
        GIT_COMMITTER_NAME: author.name,
        GIT_COMMITTER_EMAIL: author.email,
      };
      const commit = (
        await this.run("commit-tree", ["commit-tree", tree, ...(parent ? ["-p", parent] : []), "-F", "-"], {
          input: request.message,
          env: identity,
          signal,
        })
      ).trim();
      // Compare-and-swap: fails if the branch moved since `parent`. This is the
      // only way a commit lands, so a lost race never touches a checkout (#980).
      await this.run("update-ref", ["update-ref", "-m", "commit", ref, commit, parent ?? NO_COMMIT], { signal });
      await this.materialize(ref, signal);
      return { commit, changed: true };
    } finally {
      await rm(index, { force: true });
    }
  }
}

function classify(operation: string, error: unknown): GitError {
  if (error instanceof GitError) return error;
  if (!(error instanceof GitRunFailure)) return new GitError("failed", operation);
  if (error.reason === "cancelled") return new GitError("cancelled", operation);
  if (error.reason === "timeout") return new GitError("timeout", operation);
  if (error.reason === "spawn") return new GitError("failed", operation);
  const message = error.stderr;
  const code = error.exitCode;
  if (/not a git repository|cannot change to|No such file or directory|unsafe repository|dubious ownership/i.test(message))
    return new GitError("not-a-repository", operation, code);
  if (operation === "update-ref" && /cannot lock ref|but expected|is at |\.lock/i.test(message)) return new GitError("conflict", operation, code);
  return new GitError("failed", operation, code);
}

/** Serialises checkout updates: in this process by a queue, across processes by a lock file. */
const repositoryQueues = new Map<string, Promise<unknown>>();

async function withRepositoryLock<T>(root: string, work: () => Promise<T>): Promise<T | undefined> {
  const previous = repositoryQueues.get(root) ?? Promise.resolve();
  const run = previous.catch(() => undefined).then(() => withLockFile(join(root, ".git", "steele-materialize.lock"), work));
  repositoryQueues.set(root, run.catch(() => undefined));
  return run;
}

async function withLockFile<T>(path: string, work: () => Promise<T>): Promise<T | undefined> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    try {
      await writeFile(path, String(process.pid), { flag: "wx" });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return work(); // no .git directory (bare): nothing to lock
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      // A lock left by an interrupted process is stale after a minute.
      const age = await stat(path).then((st) => Date.now() - st.mtimeMs, () => 0);
      if (age > 60_000) await rm(path, { force: true });
      else if (Date.now() > deadline) return undefined; // skip: the sync is idempotent, the next commit catches up
      else await new Promise((r) => setTimeout(r, 50));
    }
  }
  try {
    return await work();
  } finally {
    await rm(path, { force: true });
  }
}
