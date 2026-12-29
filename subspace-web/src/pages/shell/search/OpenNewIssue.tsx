import { useNavigate } from "@tanstack/react-router";
import { useRef, useState } from "react";

import { editableProjects } from "@/integrations/issues/access.ts";
import { useProjectDirectory } from "@/integrations/projects/directory.ts";
import { useOpenProjectIssueSearch } from "@/pages/issues/use-issue-return.ts";
import { NewIssueDrawer } from "@/pages/issues/components/editor/NewIssueDrawer.tsx";

import { useAddressProject } from "./use-address-project.ts";
import { useOnLeave } from "./use-on-leave.ts";

import type { Identity } from "@/integrations/identity/identity.ts";

interface OpenNewIssueProps {
  readonly identity: Identity;
  /** The project search names, or empty. */
  readonly project: string;
  /** Runs once the drawer has closed, so that it can go. */
  readonly onClosed: () => void;
  /** Takes the key of an issue that the person may not have been taken to. */
  readonly onUnopened: (issueKey: string) => void;
}

/**
 * One opening of the New issue drawer, starting in the project search names,
 * else the one the address does, else the first the person can edit. Leaving
 * the page closes it, and so does a change of access.
 */
export function OpenNewIssue({
  identity,
  project,
  onClosed,
  onUnopened,
}: OpenNewIssueProps) {
  const navigate = useNavigate();
  const directory = useProjectDirectory();
  const addressProject = useAddressProject();
  const search = useOpenProjectIssueSearch();
  const [open, setOpen] = useState(true);
  // The answer to a save can come after the drawer has closed, or gone.
  const closed = useRef(false);
  const created = useRef<string>(undefined);

  const close = () => {
    closed.current = true;
    setOpen(false);
  };

  useOnLeave(close);

  return (
    <NewIssueDrawer
      open={open}
      onOpenChange={close}
      projects={editableProjects(identity, directory.data ?? [])}
      projectKey={(project || addressProject)?.toUpperCase() ?? null}
      onCreated={(issueKey) => {
        // Closed while it saved, so the person has gone on: only tell them.
        if (closed.current) onUnopened(issueKey);
        else created.current = issueKey;
      }}
      onCloseAutoFocus={() => {
        onClosed();

        const issueKey = created.current;

        if (issueKey === undefined) return;

        // An unsaved draft can keep the person on the page, away from it.
        onUnopened(issueKey);
        void navigate({
          to: "/issues/$issueKey",
          params: { issueKey },
          search,
        });
      }}
    />
  );
}
