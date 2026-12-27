import { useParams, useRouter, useSearch } from "@tanstack/react-router";
import { useEffect, useEffectEvent } from "react";

import { useIdentity } from "@/integrations/identity/queries.ts";
import { editableProjects } from "@/integrations/issues/access.ts";
import { useOnAccessChange } from "@/integrations/live/hooks.ts";
import { useProjectDirectory } from "@/integrations/projects/directory.ts";
import { NewIssueDrawer } from "@/pages/issues/components/editor/NewIssueDrawer.tsx";

interface NewIssueProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}

/**
 * The New issue drawer over whichever page the person is on, starting in the
 * project the address names, if any. It outlives the page, so leaving the
 * page closes it, and so does a change of access.
 */
export function NewIssue({ open, onOpenChange }: NewIssueProps) {
  const router = useRouter();
  const identity = useIdentity();
  const directory = useProjectDirectory();
  const { projectKey } = useParams({ strict: false });
  const { project } = useSearch({ strict: false });

  const close = useEffectEvent(() => {
    onOpenChange(false);
  });

  useOnAccessChange(() => {
    onOpenChange(false);
  });

  useEffect(
    () =>
      router.subscribe("onBeforeNavigate", ({ pathChanged }) => {
        if (pathChanged) close();
      }),
    [router],
  );

  return (
    <NewIssueDrawer
      open={open}
      onOpenChange={onOpenChange}
      projects={editableProjects(identity, directory.data ?? [])}
      projectKey={(projectKey ?? project)?.toUpperCase() ?? null}
    />
  );
}
