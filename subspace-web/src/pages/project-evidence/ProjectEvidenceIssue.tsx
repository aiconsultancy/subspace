import { Link } from "@tanstack/react-router";
import { useMemo, useRef } from "react";

import { FileTiles } from "@/components/content/FileTiles.tsx";
import { evidenceScreenshotFile } from "@/components/content/types.ts";
import { Icon } from "@/components/patterns/Icon.tsx";
import { StatusLozenge } from "@/components/patterns/StatusLozenge.tsx";
import { IssueEvidenceByline } from "@/pages/issues/components/detail/IssueEvidenceByline.tsx";

import type { ProjectEvidenceRow } from "@/integrations/project-evidence/types.ts";

import type { IssueReturnSearch } from "@/pages/issues/issue-search.ts";

/** One issue and its latest evidence, with a viewer scoped to its screenshots. */
export function ProjectEvidenceIssue({
  row,
  search,
}: {
  readonly row: ProjectEvidenceRow;
  readonly search: IssueReturnSearch;
}) {
  const { identifier, title, state, evidence, evidenceCount } = row;
  const issueLink = useRef<HTMLAnchorElement>(null);
  const latest = evidence[0];

  const tiles = useMemo(
    () =>
      evidence.flatMap(({ media }) =>
        media.map((image) => ({
          file: evidenceScreenshotFile(image),
        })),
      ),
    [evidence],
  );

  return (
    <article className="relative isolate grid min-w-0 gap-x-4 gap-y-1 px-4 py-3 hover:bg-pane/50 lg:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)]">
      <div className="flex min-w-0 flex-col gap-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-mono text-xs text-muted-foreground">
            {identifier}
          </span>
          <StatusLozenge kind="issue" value={state.type} label={state.name} />
        </div>
        <h2 className="font-semibold wrap-anywhere text-strong">
          <Link
            ref={issueLink}
            to="/issues/$issueKey"
            params={{ issueKey: identifier }}
            hash="issue-evidence"
            search={search}
            aria-label={`${identifier} ${title}`}
            className="text-inherit no-underline after:absolute after:inset-0 hover:underline focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring"
          >
            {title}
          </Link>
        </h2>
        <ul
          aria-label="Evidence entries"
          className="text-[13px] text-muted-foreground"
        >
          {evidence.map((entry) => (
            <li key={entry.id} className="flex items-start gap-2 wrap-anywhere">
              <Icon
                name="check"
                size={14}
                className="mt-0.5 shrink-0 text-success"
              />
              {entry.title}
            </li>
          ))}
        </ul>
        {latest === undefined ? null : (
          <div className="[&_a]:relative [&_a]:z-1">
            <IssueEvidenceByline
              entry={latest}
              prefix={
                <span>
                  {evidenceCount} {evidenceCount === 1 ? "item" : "items"} ·
                </span>
              }
            />
          </div>
        )}
      </div>
      <div className="pointer-events-none relative z-1 min-w-0 self-center [&_button]:pointer-events-auto">
        <FileTiles
          compact
          label={`Screenshots for ${identifier}`}
          tiles={tiles}
          viewerFallback={issueLink}
        />
      </div>
    </article>
  );
}
