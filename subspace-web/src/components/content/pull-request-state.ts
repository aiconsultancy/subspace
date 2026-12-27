import type { ResolvedPullRequest } from "@/integrations/refs/types.ts";

const states = {
  draft: { label: "Draft", colour: "text-muted-foreground" },
  open: { label: "Open", colour: "text-tone-green" },
  merged: { label: "Merged", colour: "text-tone-magenta" },
  closed: { label: "Closed", colour: "text-tone-red" },
} as const;

/** A pull request's state in GitHub's words, with the colour of its mark. */
export function pullRequestState({ state, isDraft }: ResolvedPullRequest) {
  return states[state === "open" && isDraft ? "draft" : state];
}
