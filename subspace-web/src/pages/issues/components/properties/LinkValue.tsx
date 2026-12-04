import { valueLinkClass } from "@/components/patterns/classes.ts";
import { Link } from "@tanstack/react-router";

import type { IssueDetail } from "@/integrations/issues/types.ts";
import type { Project } from "@/integrations/projects/types.ts";

export interface LinkValueProps {
  readonly row: "project" | "parent";
  readonly issue: IssueDetail;
  readonly project: Project | undefined;
}

/** The project, or the parent tracker, as a link. */
export function LinkValue({ row, issue, project }: LinkValueProps) {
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
      title={parent.title}
      className={valueLinkClass}
    >
      {parent.identifier}
    </Link>
  );
}
