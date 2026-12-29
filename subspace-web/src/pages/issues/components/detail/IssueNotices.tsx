import { linkOptions } from "@tanstack/react-router";

import { Breadcrumbs } from "@/components/patterns/Breadcrumbs.tsx";
import { Callout } from "@/components/patterns/Callout.tsx";
import { ReadOnlyNotice } from "@/components/patterns/ReadOnlyNotice.tsx";

import { useIssueReturnSearch } from "@/pages/issues/issue-return-search-context.ts";
import {
  useIssueOrigin,
  useProjectIssueReturn,
} from "@/pages/issues/use-issue-return.ts";

import type { IssueDetail } from "@/integrations/issues/types.ts";
import type { Project } from "@/integrations/projects/types.ts";

export interface IssueNoticesProps {
  readonly issue: IssueDetail;
  readonly project: Project | undefined;
  readonly viewer: boolean;
  /** A failed follow or unfollow. */
  readonly notice: string | null;
}

/** Breadcrumbs, then the read-only, archived and failure notices. */
export function IssueNotices({
  issue,
  project,
  viewer,
  notice,
}: IssueNoticesProps) {
  const search = useIssueReturnSearch();
  const origin = useIssueOrigin(search);
  const saved = useProjectIssueReturn(issue.projectKey);
  const globalView = saved?.to === "/issues" ? saved : undefined;

  const showProjectView =
    origin &&
    saved &&
    origin.params?.["projectKey"] !== issue.projectKey &&
    (origin.to !== "/issues" ||
      origin.search?.["project"] !== issue.projectKey);

  const what = issue.type === "tracker" ? "tracker" : "issue";

  return (
    <div className="flex flex-col gap-3">
      <Breadcrumbs
        items={[
          origin ??
            globalView ?? {
              label: "Issues",
              to: "/issues",
              search: { project: issue.projectKey },
            },
          {
            label: project
              ? `${issue.projectKey} · ${project.name}`
              : issue.projectKey,
            to: `/projects/${issue.projectKey}`,
          },
          ...(showProjectView
            ? [
                {
                  ...saved,
                  label:
                    saved.search?.["layout"] === "board"
                      ? "Issue board"
                      : "Issue list",
                },
              ]
            : []),
          ...(issue.parent
            ? [
                {
                  label: issue.parent.identifier,
                  ...linkOptions({
                    to: "/issues/$issueKey",
                    params: { issueKey: issue.parent.identifier },
                    search: { ...search },
                  }),
                },
              ]
            : []),
          { label: issue.identifier },
        ]}
      />
      {viewer ? <ReadOnlyNotice initiative={project?.name ?? null} /> : null}
      {issue.archivedAt === null ? null : (
        <Callout tone="info" role="note">
          {`This ${what} is archived. It can be read but not changed.`}
        </Callout>
      )}
      {notice === null ? null : <Callout tone="warning">{notice}</Callout>}
    </div>
  );
}
