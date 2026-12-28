import { Link, useNavigate, useRouter } from "@tanstack/react-router";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { toast } from "sonner";

import { textLinkClass } from "@/components/patterns/classes.ts";
import { editableProjects } from "@/integrations/issues/access.ts";
import { useOnAccessChange } from "@/integrations/live/hooks.ts";
import { useProjectDirectory } from "@/integrations/projects/directory.ts";
import { NewIssueDrawer } from "@/pages/issues/components/editor/NewIssueDrawer.tsx";

import { useAddressProject } from "./use-address-project.ts";

import type { Identity } from "@/integrations/identity/identity.ts";

interface NewIssueProps {
  readonly identity: Identity;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  /** The project search names, or empty. */
  readonly project: string;
  readonly restoreFocus: (event: Event) => void;
}

/**
 * The New issue drawer over whichever page the person is on, starting in the
 * project search names, else the one the address does. It outlives the
 * page, so leaving the page closes it, and so does a change of access.
 */
export function NewIssue({
  identity,
  open,
  onOpenChange,
  project,
  restoreFocus,
}: NewIssueProps) {
  const router = useRouter();
  const navigate = useNavigate();
  const directory = useProjectDirectory();
  const addressProject = useAddressProject();
  const created = useRef<string>(undefined);
  const [unopened, setUnopened] = useState<string | null>(null);

  const leave = () => {
    onOpenChange(false);
    setUnopened(null);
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

  // An unsaved draft can keep the person on the page, away from the issue.
  useEffect(() => {
    if (unopened === null) return;

    const notice = toast.success(
      <>
        Created{" "}
        <Link
          to="/issues/$issueKey"
          params={{ issueKey: unopened }}
          className={textLinkClass}
        >
          {unopened}
        </Link>
      </>,
      { duration: Infinity, closeButton: true },
    );

    return () => {
      toast.dismiss(notice);
    };
  }, [unopened]);

  return (
    <NewIssueDrawer
      open={open}
      onOpenChange={onOpenChange}
      projects={editableProjects(identity, directory.data ?? [])}
      projectKey={(project || addressProject)?.toUpperCase() ?? null}
      onCreated={(issueKey) => {
        created.current = issueKey;
      }}
      onCloseAutoFocus={(event) => {
        // Focus first, so that a question about a draft gives it back there.
        restoreFocus(event);

        const issueKey = created.current;

        if (issueKey === undefined) return;

        created.current = undefined;
        setUnopened(issueKey);
        void navigate({ to: "/issues/$issueKey", params: { issueKey } });
      }}
    />
  );
}
