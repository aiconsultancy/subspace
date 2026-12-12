import { DateText } from "@/components/patterns/DateText.tsx";
import { issueEvidencePullRequestUrl } from "@/integrations/issues/evidence-fields.ts";

import type { IssueEvidence } from "@/integrations/issues/types.ts";

function pullRequestLabel(url: URL) {
  const match = /^\/([^/]+\/[^/]+)\/pull\/(\d+)\/?$/u.exec(url.pathname);

  return match ? `${match[1]}#${match[2]}` : `${url.host}${url.pathname}`;
}

/** Who added the evidence and when, with its pull request and commit. */
export function IssueEvidenceByline({
  entry,
}: {
  readonly entry: IssueEvidence;
}) {
  const pull =
    entry.pullRequestUrl === null
      ? null
      : issueEvidencePullRequestUrl(entry.pullRequestUrl);

  return (
    <p className="flex flex-wrap items-baseline gap-x-2 gap-y-1 text-xs wrap-anywhere text-muted-foreground">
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
            className="text-primary underline focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring"
          >
            {pullRequestLabel(pull)}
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
