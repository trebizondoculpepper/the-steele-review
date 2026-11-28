import { randomBytes } from "node:crypto";
import type { GitRepository } from "../common/git/index.js";
import { declarationOutdated } from "../extraction/operation.js";
import { PROPOSALS, type ThemeProposal } from "./propose.js";

/**
 * Shared themes (#987): one source-independent record per theme, linking the
 * reviewed source proposals that express it.
 *
 *   themes/<themeId>/theme.json   (indexed)
 *
 * A theme ID is random and assigned once, so it never depends on a source or
 * a title. Linking is an explicit, reviewed decision: similar titles alone
 * never merge proposals. A proposal belongs to at most one theme, and a
 * proposal no theme links stays unmapped.
 */

export const THEMES = "themes";
export const THEME_ID = /^[0-9a-f]{16}$/;

export const THEMES_DECLARATION = {
  mappingVersion: 2,
  mapping: {
    dynamic: "strict",
    properties: {
      schema: { type: "keyword" },
      themeId: { type: "keyword" },
      title: { type: "text" },
      description: { type: "text" },
      proposals: {
        type: "object",
        properties: {
          path: { type: "keyword" },
          proposalId: { type: "keyword" },
          title: { type: "text" },
          operation: { type: "keyword" },
          commit: { type: "keyword" },
          blob: { type: "keyword" },
          sourceId: { type: "keyword" },
          itemId: { type: "keyword" },
          url: { type: "keyword" },
          linkedAt: { type: "date" },
        },
      },
      createdAt: { type: "date" },
      updatedAt: { type: "date" },
    },
  },
} as const;

export interface LinkedProposal {
  path: string;
  proposalId: string;
  title: string;
  operation: string;
  commit: string;
  blob: string;
  sourceId: string;
  itemId: string;
  url: string;
  linkedAt: string;
}

export interface SharedTheme {
  schema: "theme-v1";
  themeId: string;
  title: string;
  description: string;
  proposals: LinkedProposal[];
  createdAt: string;
  updatedAt: string;
}

export interface LinkRequest {
  /** An existing theme to add to; omit to create a new theme. */
  themeId?: string;
  /** Required for a new theme; replaces the wording of an existing one when given. */
  title?: string;
  description?: string;
  /** Committed proposal paths, `theme-proposals/.../<proposalId>.json`. */
  proposals: string[];
}

export interface LinkOptions {
  repo: GitRepository;
  branch?: string;
  now?: () => Date;
  newId?: () => string;
}

export type LinkResult =
  | { outcome: "linked"; themeId: string; path: string; commit: string | null; added: string[]; alreadyLinked: string[] }
  | { outcome: "rejected"; reason: string; details?: string[] };

const PROPOSAL_PATH = /^theme-proposals\/[^/]+\/[^/]+\/[^/]+\/[^/]+\/[0-9a-f]{16}\.json$/;

export function themePath(themeId: string): string {
  return `${THEMES}/${themeId}/theme.json`;
}

async function readTheme(repo: GitRepository, head: string, themeId: string): Promise<SharedTheme | null> {
  const file = await repo.readText(head, themePath(themeId));
  return file ? (JSON.parse(file.text) as SharedTheme) : null;
}

/** Every proposal path currently linked to some theme, mapped to its theme. */
export async function linkedProposals(repo: GitRepository, head: string): Promise<Map<string, string>> {
  const linked = new Map<string, string>();
  for (const id of await repo.listDirectories(head, THEMES)) {
    const themeId = id.split("/").pop()!;
    if (!THEME_ID.test(themeId)) continue;
    const theme = await readTheme(repo, head, themeId);
    for (const p of theme?.proposals ?? []) linked.set(p.path, themeId);
  }
  return linked;
}

/** Link reviewed proposals to one shared theme, creating it if needed, in one commit. */
export async function linkProposals(request: LinkRequest, options: LinkOptions, retries = 0): Promise<LinkResult> {
  const { repo } = options;
  const branch = options.branch ?? "main";
  const now = (options.now ?? (() => new Date()))().toISOString();
  const head = await repo.resolve(branch);
  if (!head) return { outcome: "rejected", reason: "empty-repository" };
  // Old per-source theme records under themes/ would fail the new strict mapping
  // and block the index rebuild; they must be replaced by a commit first (#987).
  const legacy = (await repo.listFiles(head, THEMES).catch(() => []))
    .map((f) => f.path)
    .filter((p) => p !== `${THEMES}/collection.json` && !/^themes\/[0-9a-f]{16}\/theme\.json$/.test(p));
  if (legacy.length) return { outcome: "rejected", reason: "legacy-theme-records-present", details: legacy.slice(0, 20) };
  const paths = [...new Set(request.proposals)];
  if (paths.length === 0) return { outcome: "rejected", reason: "no-proposals" };
  const bad = paths.filter((p) => !PROPOSAL_PATH.test(p));
  if (bad.length) return { outcome: "rejected", reason: "invalid-proposal-path", details: bad };

  let theme: SharedTheme;
  if (request.themeId !== undefined) {
    if (!THEME_ID.test(request.themeId)) return { outcome: "rejected", reason: "invalid-theme-id" };
    const existing = await readTheme(repo, head, request.themeId);
    if (!existing) return { outcome: "rejected", reason: "unknown-theme", details: [request.themeId] };
    theme = { ...existing, proposals: [...existing.proposals] };
  } else {
    if (!request.title?.trim() || !request.description?.trim()) return { outcome: "rejected", reason: "new-theme-needs-title-and-description" };
    const themeId = (options.newId ?? (() => randomBytes(8).toString("hex")))();
    if (await readTheme(repo, head, themeId)) return { outcome: "rejected", reason: "theme-id-collision" };
    theme = { schema: "theme-v1", themeId, title: "", description: "", proposals: [], createdAt: now, updatedAt: now };
  }
  if (request.title?.trim()) theme.title = request.title.trim();
  if (request.description?.trim()) theme.description = request.description.trim();

  const linked = await linkedProposals(repo, head);
  const elsewhere = paths.filter((p) => linked.has(p) && linked.get(p) !== theme.themeId);
  if (elsewhere.length) return { outcome: "rejected", reason: "linked-to-another-theme", details: elsewhere.map((p) => `${p} -> ${linked.get(p)}`) };

  const added: string[] = [];
  const alreadyLinked: string[] = [];
  const missing: string[] = [];
  for (const path of paths) {
    if (theme.proposals.some((p) => p.path === path)) {
      alreadyLinked.push(path);
      continue;
    }
    const file = await repo.readText(head, path);
    const doc = file ? (JSON.parse(file.text) as Partial<ThemeProposal>) : null;
    if (!doc || doc.schema !== "theme-proposal-v2" || !doc.proposalId || !doc.source) {
      missing.push(path);
      continue;
    }
    theme.proposals.push({
      path,
      proposalId: doc.proposalId,
      title: doc.title ?? "",
      operation: doc.operation ?? "",
      commit: doc.source.commit,
      blob: doc.source.blob,
      sourceId: doc.source.sourceId,
      itemId: doc.source.itemId,
      url: doc.source.url ?? "",
      linkedAt: now,
    });
    added.push(path);
  }
  if (missing.length) return { outcome: "rejected", reason: "proposal-not-found", details: missing };
  theme.updatedAt = now;

  const writes = [{ path: themePath(theme.themeId), content: `${JSON.stringify(theme, null, 2)}\n` }];
  if (await declarationOutdated(repo, head, THEMES, THEMES_DECLARATION))
    writes.push({ path: `${THEMES}/collection.json`, content: `${JSON.stringify(THEMES_DECLARATION, null, 2)}\n` });
  const result = await repo.commit({ branch, parent: head, writes, message: `Link ${added.length} proposal(s) to theme ${theme.themeId}` }).catch((e: unknown) => e);
  if (result instanceof Error) {
    if ((result as { code?: string }).code === "conflict" && retries < 3) return linkProposals(request, options, retries + 1);
    throw result;
  }
  return { outcome: "linked", themeId: theme.themeId, path: themePath(theme.themeId), commit: (result as { commit: string | null }).commit, added, alreadyLinked };
}

export { PROPOSALS };
