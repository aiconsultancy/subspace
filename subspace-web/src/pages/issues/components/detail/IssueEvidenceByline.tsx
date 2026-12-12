import { DateText } from "@/components/patterns/DateText.tsx";
import { issueEvidencePullRequestUrl } from "@/integrations/issues/evidence-fields.ts";

import type { ReactNode } from "react";
import type {
  IssueEvidence,
  IssuePullRequest,
} from "@/integrations/issues/types.ts";

/** Who added the evidence and when, with its pull request and commit. */
export function IssueEvidenceByline({
  entry,
  linkedPull,
  prefix,
}: {
  readonly entry: IssueEvidence;
  readonly linkedPull?: IssuePullRequest | undefined;
  readonly prefix?: ReactNode;
}) {
  const pull =
    entry.pullRequestUrl === null
      ? null
      : issueEvidencePullRequestUrl(entry.pullRequestUrl);

  return (
    <p className="flex flex-wrap items-baseline gap-x-2 gap-y-1 text-xs wrap-anywhere text-muted-foreground">
      {prefix}
      <span>
        {entry.relayedCrew?.name ?? entry.createdBy.displayName}
        {entry.relayedCrew !== null || entry.createdBy.kind === "agent"
          ? " (agent)"
          : ""}
      </span>
      <span>
        · <DateText value={entry.createdAt} />
      </span>
      {pull === null ? null : (
        <span>
          ·{" "}
          <a
            href={pull.href}
            target="_blank"
            rel="noopener noreferrer"
            className="relative z-10 text-primary underline focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring"
          >
            {linkedPull === undefined
              ? `${pull.host}${pull.pathname}`
              : `${linkedPull.repository.fullName}#${linkedPull.number}`}
          </a>
        </span>
      )}
      {entry.commitSha === null ? null : (
        <span>
          · commit <code className="font-mono">{entry.commitSha}</code>
        </span>
      )}
    </p>
  );
}
