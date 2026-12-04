import { useServices } from "@/app/services-context.ts";
import { accessFor } from "@/integrations/identity/identity.ts";
import { useIdentity } from "@/integrations/identity/queries.ts";
import { canEditProject } from "@/integrations/issues/access.ts";
import { issueKeys } from "@/integrations/issues/keys.ts";
import { useIssue, useWorkflow } from "@/integrations/issues/queries.ts";
import { projectByKey } from "@/integrations/projects/directory.ts";
import { useProjectDirectory } from "@/integrations/projects/queries.ts";
import { toApiError } from "@/lib/api/errors.ts";

import { useIssueLive } from "./use-issue-live.ts";

/**
 * Everything the issue page needs to decide what to show: the issue (gone
 * after a 404 or 403, even when an older copy is cached), its project, and
 * what the person may do with it.
 */
export function useIssuePage(key: string, onAccessChange: () => void) {
  const { queryClient } = useServices();
  const identity = useIdentity();
  const directory = useProjectDirectory();
  const query = useIssue(key);
  const failure = query.error === null ? null : toApiError(query.error);

  const gone =
    failure !== null &&
    (failure.kind === "notFound" || failure.kind === "forbidden");

  const issue = gone ? undefined : query.data;

  const project = issue
    ? projectByKey(directory.data ?? [], issue.projectKey)
    : undefined;

  const workflow = useWorkflow(issue?.projectKey ?? null);

  useIssueLive(key, issue, onAccessChange);

  const rights = project
    ? accessFor(identity, project.initiativeId)?.canEditWork === true
    : true;

  return {
    issue,
    /** Why there is no issue to show (null while it loads). */
    failure: issue ? null : failure,
    /** A refresh failed while the issue is on screen. */
    refreshFailed: issue !== undefined && query.isRefetchError,
    project,
    /** The person may change the issue: edit rights, project and issue not archived. */
    canEdit:
      issue !== undefined &&
      canEditProject(identity, project) &&
      issue.archivedAt === null,
    /** The person views the project without edit rights. */
    viewer: !rights,
    states: workflow.data,
    userId: identity.me.userId,
    handleRetry: () => {
      void queryClient.invalidateQueries({ queryKey: issueKeys.detail(key) });
    },
  };
}
