import { useIdentity } from "@/integrations/identity/queries.ts";
import { editableProjects } from "@/integrations/issues/access.ts";
import { useReorderIssue } from "@/integrations/issues/mutations.ts";
import { useProjectDirectory } from "@/integrations/projects/directory.ts";

import type { IssueOrderScope } from "@/integrations/issues/mutations.ts";

export type IssueOrder = {
  readonly scope: IssueOrderScope;
  readonly editable: ReadonlySet<string>;
  readonly mutation: ReturnType<typeof useReorderIssue>;
  readonly userId: string;
} | null;

/** Keep one pending move for the whole list, even if a concurrent edit
 * takes the issue out of its group during the refresh. */
export function useIssueOrder(
  enabled: boolean,
  scope: IssueOrderScope,
): IssueOrder {
  const identity = useIdentity();
  const directory = useProjectDirectory();
  const mutation = useReorderIssue();

  if (!enabled) return null;

  const editable = new Set(
    editableProjects(identity, directory.data ?? []).map(
      (project) => project.key,
    ),
  );

  return editable.size === 0
    ? null
    : { scope, editable, mutation, userId: identity.me.userId };
}
