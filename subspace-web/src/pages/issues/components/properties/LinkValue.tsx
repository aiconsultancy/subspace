import { valueLinkClass } from "@/components/patterns/classes.ts";
import { Link } from "@tanstack/react-router";

import { useIssueReturnSearch } from "@/pages/issues/issue-return-search-context.ts";

import type { IssueDetail } from "@/integrations/issues/types.ts";
import type { Project } from "@/integrations/projects/types.ts";

export interface LinkValueProps {
  readonly row: "project" | "parent";
  readonly issue: IssueDetail;
  readonly project: Project | undefined;
}

/** The project, or the parent tracker, as a link. */
export function LinkValue({ row, issue, project }: LinkValueProps) {
  const search = useIssueReturnSearch();

  if (row === "project")
    return (
      <Link
        to="/projects/$projectKey"
        params={{ projectKey: issue.projectKey }}
        className={valueLinkClass}
      >
        {project ? `${issue.projectKey} · ${project.name}` : issue.projectKey}
      </Link>
    );

  const { parent } = issue;

  if (parent === null) return "—";

  return (
    <Link
      to="/issues/$issueKey"
      params={{ issueKey: parent.identifier }}
      search={search}
      title={parent.title}
      className={valueLinkClass}
    >
      {parent.identifier}
    </Link>
  );
}
