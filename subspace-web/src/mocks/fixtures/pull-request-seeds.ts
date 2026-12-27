/** What a sample pull request holds, and the helpers that build one. */
import type { IssuePullRequest } from "@/integrations/issues/types.ts";

/** One of Marsh's repositories. */
export function repository(name: string) {
  return {
    owner: "marsh",
    name,
    fullName: `marsh/${name}`,
    url: `https://example.com/marsh/${name}`,
  };
}

export function pullRequest(
  {
    at,
    author = "perseus",
    completion = "none",
    isDraft = false,
    ...fields
  }: Pick<
    IssuePullRequest,
    "id" | "number" | "title" | "headBranch" | "state"
  > & {
    readonly at: string;
    readonly author?: string;
    readonly completion?: string;
    readonly isDraft?: boolean;
  },
  home: ReturnType<typeof repository>,
): IssuePullRequest {
  return {
    ...fields,
    repository: home,
    url: `${home.url}/pull/${fields.number}`,
    authorLogin: author,
    isDraft,
    baseBranch: "main",
    referenceKind: "closes",
    referenceSources: ["body"],
    referenceActive: true,
    completion,
    mergedAt: fields.state === "merged" ? at : null,
    closedAt: fields.state === "open" ? null : at,
    githubUpdatedAt: at,
    lastObservedAt: at,
  };
}
