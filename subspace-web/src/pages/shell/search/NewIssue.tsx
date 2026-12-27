import { useParams, useRouter, useSearch } from "@tanstack/react-router";
import { useEffect, useEffectEvent } from "react";

import { useIdentity } from "@/integrations/identity/queries.ts";
import { editableProjects } from "@/integrations/issues/access.ts";
import { useOnAccessChange } from "@/integrations/live/hooks.ts";
import { useProjectDirectory } from "@/integrations/projects/directory.ts";
import { readString } from "@/lib/search-params.ts";
import { NewIssueDrawer } from "@/pages/issues/components/editor/NewIssueDrawer.tsx";

interface NewIssueProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  /** The project chosen in search, or empty. */
  readonly project: string;
}

/**
 * The New issue drawer over whichever page the person is on, starting in the
 * project chosen in search, else the one the address names. It outlives the
 * page, so leaving the page closes it, and so does a change of access.
 */
export function NewIssue({ open, onOpenChange, project }: NewIssueProps) {
  const router = useRouter();
  const identity = useIdentity();
  const directory = useProjectDirectory();
  const { projectKey } = useParams({ strict: false });
  const search: Record<string, unknown> = useSearch({ strict: false });

  // Not every page's route reads `project`, so it may be of any type here.
  const preselected = project || (projectKey ?? readString(search["project"]));

  const leave = () => {
    onOpenChange(false);
  };

  const handleLeave = useEffectEvent(leave);

  useOnAccessChange(leave);

  useEffect(
    () =>
      router.subscribe("onBeforeNavigate", ({ pathChanged }) => {
        if (pathChanged) handleLeave();
      }),
    [router],
  );

  return (
    <NewIssueDrawer
      open={open}
      onOpenChange={onOpenChange}
      projects={editableProjects(identity, directory.data ?? [])}
      projectKey={preselected?.toUpperCase() ?? null}
    />
  );
}
